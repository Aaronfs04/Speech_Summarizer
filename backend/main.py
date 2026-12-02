from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
import json
import os
import re
import shutil
import tempfile
import warnings
from pathlib import Path

import requests
import torch
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from faster_whisper import WhisperModel
from google import genai
from google.genai import types
from google.genai.errors import ServerError
from pydantic import BaseModel

load_dotenv(Path(__file__).resolve().parents[1] / ".env")
os.environ["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"
warnings.filterwarnings("ignore", message=".*IProgress not found.*")

torch_lib = os.path.join(os.path.dirname(torch.__file__), "lib")
if torch_lib not in os.environ["PATH"]:
    os.environ["PATH"] = torch_lib + os.pathsep + os.environ["PATH"]

GEMINI_API = os.getenv("GEMINI_API", "").strip()
SUPABASE_API = os.getenv("SUPABASE_API", "").rstrip("/")
SUPABASE_KEY = os.getenv("SUPABASE_KEY", "").strip()
GEMINI_MODELS = ("gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-3.6-flash", "gemini-3.7-flash")

_whisper_model: WhisperModel | None = None


def get_whisper_model() -> WhisperModel:
    global _whisper_model
    if _whisper_model is None:
        device = "cuda" if torch.cuda.is_available() else "cpu"
        compute_type = "float16" if device == "cuda" else "int8"
        _whisper_model = WhisperModel("large-v3-turbo", device=device, compute_type=compute_type)
    return _whisper_model


@asynccontextmanager
async def lifespan(_: FastAPI):
    get_whisper_model()
    yield


app = FastAPI(title="AI Voice Summarizer API", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"https?://(localhost|127\.0\.0\.1)(:\d+)?|https://.*\.vercel\.app",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def db_configured() -> bool:
    return bool(SUPABASE_API and SUPABASE_KEY and not SUPABASE_KEY.startswith("http"))


def supabase_headers(prefer_return: bool = False) -> dict[str, str]:
    if not db_configured():
        raise HTTPException(status_code=500, detail="SUPABASE_KEY (sb_secret_...) belum diisi di .env sehingga belum bisa menyimpan ke Supabase.")
    headers = {"apikey": SUPABASE_KEY, "Content-Type": "application/json"}
    if SUPABASE_KEY.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {SUPABASE_KEY}"
    if prefer_return:
        headers["Prefer"] = "return=representation"
    return headers


def generate_gemini(prompt: str, json_mode: bool = False) -> tuple[str, str]:
    if not GEMINI_API:
        raise HTTPException(status_code=500, detail="GEMINI_API belum diisi di .env")
    client = genai.Client(
        api_key=GEMINI_API,
        http_options=types.HttpOptions(retry_options=types.HttpRetryOptions(attempts=1)),
    )
    cfg = types.GenerateContentConfig(response_mime_type="application/json") if json_mode else None
    for model_name in GEMINI_MODELS:
        try:
            resp = client.models.generate_content(model=model_name, contents=prompt, config=cfg)
            return (resp.text or "").strip(), model_name
        except ServerError as e:
            if e.code != 503:
                raise HTTPException(status_code=502, detail=str(e)) from e
    raise HTTPException(status_code=503, detail="Semua model Gemini sedang sibuk (503). Coba lagi sebentar.")


class SaveRecordingRequest(BaseModel):
    title: str
    started_at: str | None = None
    ended_at: str | None = None
    language: str | None = None
    duration_seconds: float | None = None
    transcript_text: str
    summary: str
    key_points: list[str]
    keywords: list[str]
    key_concepts: list[dict[str, str]]
    expanded_points: dict[int, str] | None = None


class ExpandRequest(BaseModel):
    recording_id: str | None = None
    point_index: int
    point_text: str
    transcript_text: str


@app.get("/")
def read_root():
    return {"status": "ok", "db_configured": db_configured()}


@app.get("/health/db")
def check_database():
    resp = requests.get(f"{SUPABASE_API}/recordings?select=id&limit=1", headers=supabase_headers(), timeout=10)
    if not resp.ok:
        raise HTTPException(status_code=resp.status_code, detail=resp.text)
    return {"status": "connected", "supabase_api": SUPABASE_API}


@app.get("/recordings")
def list_recordings():
    if not db_configured():
        return []
    resp = requests.get(f"{SUPABASE_API}/recordings?select=*&order=created_at.desc&limit=20", headers=supabase_headers(), timeout=10)
    if not resp.ok:
        raise HTTPException(status_code=resp.status_code, detail=resp.text)
    return resp.json()


@app.post("/summarize")
def summarize_audio(
    file: UploadFile = File(...),
    started_at: str | None = Form(None),
    ended_at: str | None = Form(None),
):
    suffix = Path(file.filename or "audio.webm").suffix or ".webm"
    with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
        shutil.copyfileobj(file.file, tmp)
        tmp_path = tmp.name

    if Path(tmp_path).stat().st_size == 0:
        Path(tmp_path).unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="File audio kosong.")

    try:
        # Prompt & hotwords bilingual mencegah kata Inggris ditulis dengan ejaan fonetik Indonesia
        bilingual_hint = (
            "Transkrip meeting dan kuliah campuran Bahasa Indonesia dan English. "
            "Contoh: Today kita ada meeting project, update progress backend frontend, "
            "check deadline, timeline, issue, deployment, next step, follow up client."
        )
        segments, info = get_whisper_model().transcribe(
            tmp_path,
            beam_size=5,
            vad_filter=True,
            condition_on_previous_text=False,
            initial_prompt=bilingual_hint,
            hotwords="meeting, project, deadline, timeline, website, develop, client, update, next step, follow up, feature, backend, frontend, database",
        )
        transcript_text = " ".join(seg.text.strip() for seg in segments).strip()
    finally:
        Path(tmp_path).unlink(missing_ok=True)

    if not transcript_text:
        raise HTTPException(status_code=400, detail="Tidak ada suara percakapan yang terdeteksi pada audio.")

    now_utc = datetime.now(timezone.utc)
    resolved_end = ended_at or now_utc.isoformat()
    resolved_start = started_at or (now_utc - timedelta(seconds=info.duration)).isoformat()

    prompt = f"""Kamu adalah asisten AI perangkum kuliah dan meeting bilingual (Indonesia-Inggris).
Analisis transkrip berikut dalam bahasa Indonesia (pertahankan istilah/kalimat bahasa Inggris sebagaimana mestinya).
Hanya gunakan fakta dari transkrip. Jika tidak ada konsep teknis khusus, isi "key_concepts" dengan [].
Jika di transkrip ada kata/frasa bahasa Inggris yang salah tertulis secara fonetik Indonesia (contoh: "miting" -> "meeting", "skejul" -> "schedule", "divelop" -> "develop", "ai ting" -> "I think"), cantumkan di "spelling_fixes". Jika sudah benar semua, isi {{}}.
Berikan output JSON persis dengan struktur:
{{
  "summary": "Ringkasan menyeluruh 1-2 paragraf.",
  "key_points": ["Poin penting 1"],
  "keywords": ["kata kunci 1"],
  "key_concepts": [{{"concept": "Istilah", "explanation": "Penjelasan singkat sesuai konteks"}}],
  "spelling_fixes": {{"ejaan_fonetik_salah": "english_spelling_benar"}}
}}

Transkrip:
{transcript_text}"""

    raw_json, _ = generate_gemini(prompt, json_mode=True)
    parsed = json.loads(raw_json)

    fixes = parsed.get("spelling_fixes")
    if isinstance(fixes, dict):
        for wrong, right in fixes.items():
            if isinstance(wrong, str) and isinstance(right, str) and len(wrong.strip()) >= 3 and right.strip():
                transcript_text = re.sub(rf"\b{re.escape(wrong.strip())}\b", right.strip(), transcript_text, flags=re.IGNORECASE)

    # Hasil dikembalikan sebagai draft dulu agar user bebas memilih Simpan atau Buang
    return {
        "id": None,
        "title": file.filename or "Notulen Rapat",
        "started_at": resolved_start,
        "ended_at": resolved_end,
        "language": info.language,
        "duration_seconds": round(info.duration, 2),
        "transcript_text": transcript_text,
        "summary": parsed.get("summary", ""),
        "key_points": parsed.get("key_points", []),
        "keywords": parsed.get("keywords", []),
        "key_concepts": parsed.get("key_concepts", []),
        "db_saved": False,
    }


@app.post("/recordings")
def save_recording(req: SaveRecordingRequest):
    payload = {
        "title": req.title.strip() or "Notulen Rapat",
        "started_at": req.started_at,
        "ended_at": req.ended_at,
        "language": req.language,
        "duration_seconds": req.duration_seconds,
        "transcript_text": req.transcript_text,
        "summary": req.summary,
        "key_points": req.key_points,
        "keywords": req.keywords,
        "key_concepts": req.key_concepts,
    }
    resp = requests.post(f"{SUPABASE_API}/recordings", headers=supabase_headers(prefer_return=True), json=payload, timeout=15)
    if not resp.ok or not resp.json():
        raise HTTPException(status_code=resp.status_code, detail=resp.text or "Gagal menyimpan notulen ke Supabase.")

    saved = resp.json()[0]
    if req.expanded_points:
        rows = [
            {
                "recording_id": saved["id"],
                "point_index": idx,
                "point_text": req.key_points[idx] if idx < len(req.key_points) else "",
                "expanded_text": text,
            }
            for idx, text in req.expanded_points.items()
        ]
        if rows:
            requests.post(f"{SUPABASE_API}/expanded_summaries", headers=supabase_headers(), json=rows, timeout=10)

    return {**saved, "db_saved": True}


@app.post("/expand")
def expand_point(req: ExpandRequest):
    if req.recording_id and db_configured():
        cache_url = f"{SUPABASE_API}/expanded_summaries?recording_id=eq.{req.recording_id}&point_index=eq.{req.point_index}&select=expanded_text,model_used&limit=1"
        cached = requests.get(cache_url, headers=supabase_headers(), timeout=10)
        if cached.ok and cached.json():
            return cached.json()[0]

    prompt = f"""Jelaskan poin berikut secara lebih mendalam, terstruktur, dan mudah dipahami berdasarkan transkrip asli di bawah ini.
Jangan mengarang informasi di luar transkrip.

Poin yang diperdalam:
"{req.point_text}"

Transkrip Asli:
{req.transcript_text}"""

    expanded_text, model_used = generate_gemini(prompt)

    if req.recording_id and db_configured():
        requests.post(
            f"{SUPABASE_API}/expanded_summaries",
            headers=supabase_headers(),
            json={
                "recording_id": req.recording_id,
                "point_index": req.point_index,
                "point_text": req.point_text,
                "expanded_text": expanded_text,
                "model_used": model_used,
            },
            timeout=10,
        )

    return {"expanded_text": expanded_text, "model_used": model_used}
