import json
import os
import tempfile
import warnings
from pathlib import Path

import requests
import torch
from dotenv import load_dotenv
from fastapi import FastAPI, File, HTTPException, UploadFile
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
GEMINI_MODELS = (
    "gemini-3.6-flash",
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.7-flash",
)

app = FastAPI(title="AI Voice Summarizer API")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

_whisper_model: WhisperModel | None = None


def get_whisper_model() -> WhisperModel:
    global _whisper_model
    if _whisper_model is None:
        device = "cuda" if torch.cuda.is_available() else "cpu"
        compute_type = "float16" if device == "cuda" else "int8"
        _whisper_model = WhisperModel("small", device=device, compute_type=compute_type)
    return _whisper_model


def db_configured() -> bool:
    return bool(SUPABASE_API and SUPABASE_KEY and not SUPABASE_KEY.startswith("http"))


def supabase_headers(prefer_return: bool = False) -> dict[str, str]:
    if not db_configured():
        raise HTTPException(
            status_code=500,
            detail="SUPABASE_API atau SUPABASE_KEY (sb_secret_...) belum diisi dengan benar di .env",
        )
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
        http_options=types.HttpOptions(
            retry_options=types.HttpRetryOptions(attempts=1)
        ),
    )
    cfg = (
        types.GenerateContentConfig(response_mime_type="application/json")
        if json_mode
        else None
    )
    for model_name in GEMINI_MODELS:
        try:
            resp = client.models.generate_content(
                model=model_name, contents=prompt, config=cfg
            )
            return (resp.text or "").strip(), model_name
        except ServerError as e:
            if e.code != 503:
                raise HTTPException(status_code=502, detail=str(e)) from e
    raise HTTPException(
        status_code=503,
        detail="Semua model Gemini sedang sibuk (503). Coba lagi sebentar.",
    )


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
    resp = requests.get(
        f"{SUPABASE_API}/recordings?select=id&limit=1",
        headers=supabase_headers(),
        timeout=10,
    )
    if not resp.ok:
        raise HTTPException(status_code=resp.status_code, detail=resp.text)
    return {"status": "connected", "supabase_api": SUPABASE_API}


@app.get("/recordings")
def list_recordings():
    if not db_configured():
        return []
    resp = requests.get(
        f"{SUPABASE_API}/recordings?select=*&order=created_at.desc&limit=20",
        headers=supabase_headers(),
        timeout=10,
    )
    if not resp.ok:
        raise HTTPException(status_code=resp.status_code, detail=resp.text)
    return resp.json()


@app.post("/summarize")
async def summarize_audio(file: UploadFile = File(...)):
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="File audio kosong.")

    suffix = Path(file.filename or "audio.webm").suffix or ".webm"
    with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
        tmp.write(content)
        tmp_path = tmp.name

    try:
        segments, info = get_whisper_model().transcribe(
            tmp_path, beam_size=5, vad_filter=True
        )
        transcript_text = " ".join(seg.text.strip() for seg in segments).strip()
    finally:
        Path(tmp_path).unlink(missing_ok=True)

    if not transcript_text:
        raise HTTPException(
            status_code=400,
            detail="Tidak ada suara percakapan yang terdeteksi pada audio.",
        )

    prompt = f"""Kamu adalah asisten AI perangkum kuliah dan meeting.
Analisis transkrip berikut dalam bahasa Indonesia (pertahankan istilah teknis bahasa Inggris bila memang dipakai).
Hanya gunakan fakta dari transkrip. Jika tidak ada konsep teknis khusus, isi "key_concepts" dengan [].
Berikan output JSON persis dengan struktur:
{{
  "summary": "Ringkasan menyeluruh 1-2 paragraf.",
  "key_points": ["Poin penting 1"],
  "keywords": ["kata kunci 1"],
  "key_concepts": [{{"concept": "Istilah", "explanation": "Penjelasan singkat sesuai konteks"}}]
}}

Transkrip:
{transcript_text}"""

    raw_json, _ = generate_gemini(prompt, json_mode=True)
    parsed = json.loads(raw_json)

    record = {
        "title": file.filename or "Rekaman Suara",
        "language": info.language,
        "duration_seconds": round(info.duration, 2),
        "transcript_text": transcript_text,
        "summary": parsed.get("summary", ""),
        "key_points": parsed.get("key_points", []),
        "keywords": parsed.get("keywords", []),
        "key_concepts": parsed.get("key_concepts", []),
    }

    if db_configured():
        resp = requests.post(
            f"{SUPABASE_API}/recordings",
            headers=supabase_headers(prefer_return=True),
            json=record,
            timeout=10,
        )
        if resp.ok and resp.json():
            return {**resp.json()[0], "db_saved": True}

    return {"id": None, **record, "db_saved": False}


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
