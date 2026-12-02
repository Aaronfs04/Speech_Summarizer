import { useEffect, useRef, useState } from 'react'
import './App.css'

const API_BASE = 'http://127.0.0.1:8000'

interface KeyConcept {
  concept: string
  explanation: string
}

interface RecordingResult {
  id: string | null
  title: string
  language?: string
  duration_seconds?: number
  transcript_text: string
  summary: string
  key_points: string[]
  keywords: string[]
  key_concepts: KeyConcept[]
  db_saved?: boolean
  created_at?: string
}

interface SpeechRecognitionAlternative {
  transcript: string
}

interface SpeechRecognitionResultItem {
  isFinal: boolean
  0: SpeechRecognitionAlternative
}

interface SpeechRecognitionEvent {
  resultIndex: number
  results: ArrayLike<SpeechRecognitionResultItem>
}

interface BrowserSpeechRecognition {
  continuous: boolean
  interimResults: boolean
  lang: string
  onresult: ((event: SpeechRecognitionEvent) => void) | null
  onerror: (() => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition

function getSpeechRecognition(): SpeechRecognitionCtor | null {
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor
    webkitSpeechRecognition?: SpeechRecognitionCtor
  }
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null
}

export default function App() {
  const [isRecording, setIsRecording] = useState(false)
  const [audioSource, setAudioSource] = useState<'mic' | 'system_mic' | 'system'>('mic')
  const [liveLang, setLiveLang] = useState<'id-ID' | 'en-US'>('id-ID')
  const [liveFinal, setLiveFinal] = useState('')
  const [liveInterim, setLiveInterim] = useState('')
  const [liveSupported, setLiveSupported] = useState(true)

  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [lastAudio, setLastAudio] = useState<{ blob: Blob; filename: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<RecordingResult | null>(null)
  const [history, setHistory] = useState<RecordingResult[]>([])
  const [backendStatus, setBackendStatus] = useState<'checking' | 'online' | 'offline'>('checking')
  const [dbReady, setDbReady] = useState(false)
  const [expanded, setExpanded] = useState<Record<number, string>>({})
  const [expandingIdx, setExpandingIdx] = useState<number | null>(null)

  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null)
  const isRecordingRef = useRef(false)
  const chunksRef = useRef<Blob[]>([])

  const loadHistory = async () => {
    try {
      const res = await fetch(`${API_BASE}/recordings`)
      if (res.ok) setHistory(await res.json())
    } catch {
      // Backend belum nyala saat halaman pertama dibuka
    }
  }

  useEffect(() => {
    let active = true
    fetch(`${API_BASE}/`)
      .then((res) => (res.ok ? res.json() : Promise.reject()))
      .then((info: { db_configured?: boolean }) => {
        if (active) {
          setBackendStatus('online')
          setDbReady(Boolean(info.db_configured))
        }
      })
      .catch(() => {
        if (active) setBackendStatus('offline')
      })
    fetch(`${API_BASE}/recordings`)
      .then((res) => (res.ok ? res.json() : []))
      .then((data: RecordingResult[]) => {
        if (active) setHistory(data)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  const sendAudioToBackend = async (blob: Blob, filename: string) => {
    setLastAudio({ blob, filename })
    setLoading(true)
    setError('')
    setExpanded({})
    try {
      const formData = new FormData()
      formData.append('file', blob, filename)
      const res = await fetch(`${API_BASE}/summarize`, {
        method: 'POST',
        body: formData,
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || 'Gagal memproses audio.')
      setResult(data as RecordingResult)
      setLastAudio(null)
      setBackendStatus('online')
      void loadHistory()
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      setError(
        msg === 'Failed to fetch'
          ? 'Gagal terhubung ke FastAPI (port 8000). Pastikan server backend menyala, lalu klik Kirim Ulang.'
          : msg || 'Gagal memproses audio.'
      )
    } finally {
      setLoading(false)
    }
  }

  const stopRecording = () => {
    isRecordingRef.current = false
    setIsRecording(false)
    setLiveInterim('')
    recognitionRef.current?.stop()
    recognitionRef.current = null
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop()
    }
  }

  const startRecording = async () => {
    setError('')
    setLiveFinal('')
    setLiveInterim('')
    chunksRef.current = []

    let displayStream: MediaStream | null = null
    let micStream: MediaStream | null = null
    let audioCtx: AudioContext | null = null

    const cleanupStreams = () => {
      displayStream?.getTracks().forEach((t) => t.stop())
      micStream?.getTracks().forEach((t) => t.stop())
      if (audioCtx && audioCtx.state !== 'closed') void audioCtx.close()
    }

    try {
      if (audioSource === 'system' || audioSource === 'system_mic') {
        displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
        if (displayStream.getAudioTracks().length === 0) {
          cleanupStreams()
          setError('Suara layar belum ikut dibagikan! Pilih Tab (Meet) atau Entire Screen (Zoom) lalu centang "Also share tab/system audio".')
          return
        }
        displayStream.getVideoTracks()[0]?.addEventListener('ended', stopRecording)
      }

      if (audioSource === 'mic' || audioSource === 'system_mic') {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true })
      }

      let recordStream: MediaStream
      if (displayStream) {
        audioCtx = new AudioContext()
        await audioCtx.resume()
        const dest = audioCtx.createMediaStreamDestination()
        audioCtx.createMediaStreamSource(displayStream).connect(dest)
        if (micStream) audioCtx.createMediaStreamSource(micStream).connect(dest)
        recordStream = dest.stream
      } else {
        recordStream = micStream!
      }

      const recorder = new MediaRecorder(recordStream)
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data)
      }
      recorder.onstop = () => {
        cleanupStreams()
        const audioBlob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
        if (audioBlob.size > 0) {
          const timestamp = new Date().toLocaleTimeString('id-ID').replace(/[:.]/g, '-')
          void sendAudioToBackend(audioBlob, `rekaman-${audioSource}-${timestamp}.webm`)
        }
      }

      recorder.start()
      mediaRecorderRef.current = recorder
      isRecordingRef.current = true
      setIsRecording(true)

      if (audioSource === 'system') return

      // shortcut: Web Speech API hanya mendengar mikrofon; suara peserta Zoom/Meet tetap terekam penuh untuk Whisper
      const Recognition = getSpeechRecognition()
      if (!Recognition) {
        setLiveSupported(false)
        return
      }
      setLiveSupported(true)
      const recognition = new Recognition()
      recognition.continuous = true
      recognition.interimResults = true
      recognition.lang = liveLang
      recognition.onresult = (event) => {
        let finalChunk = ''
        let interimChunk = ''
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const item = event.results[i]
          if (item.isFinal) finalChunk += item[0].transcript + ' '
          else interimChunk += item[0].transcript
        }
        if (finalChunk) setLiveFinal((prev) => prev + finalChunk)
        setLiveInterim(interimChunk)
      }
      recognition.onerror = () => {}
      recognition.onend = () => {
        if (isRecordingRef.current) {
          try {
            recognition.start()
          } catch {
            // Abaikan bila sudah berjalan
          }
        }
      }
      recognition.start()
      recognitionRef.current = recognition
    } catch {
      cleanupStreams()
      setError('Rekaman dibatalkan atau izin layar/mikrofon ditolak.')
    }
  }

  const handleUploadSubmit = () => {
    if (!selectedFile) return
    void sendAudioToBackend(selectedFile, selectedFile.name)
  }

  const handleExpand = async (idx: number, pointText: string) => {
    if (!result || expanded[idx]) return
    setExpandingIdx(idx)
    try {
      const res = await fetch(`${API_BASE}/expand`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recording_id: result.id,
          point_index: idx,
          point_text: pointText,
          transcript_text: result.transcript_text,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || 'Gagal memperdalam poin.')
      setExpanded((prev) => ({ ...prev, [idx]: data.expanded_text as string }))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memanggil Expand Summary.')
    } finally {
      setExpandingIdx(null)
    }
  }

  return (
    <main className="container">
      <header className="header">
        <div className="card-head">
          <h1>AI Speech Summarizer</h1>
          <span className="tag">
            FastAPI: {backendStatus} | Supabase: {dbReady ? 'aktif' : 'belum ada key'}
          </span>
        </div>
        <p>Rekam kuliah/meeting dengan Live Text atau upload audio, lalu rangkum otomatis via Whisper &amp; Gemini.</p>
      </header>

      <div className="input-grid">
        <section className="card">
          <div className="card-head">
            <h2>1. Rekam Suara / Meeting</h2>
            <div className="tags">
              <select
                value={audioSource}
                disabled={isRecording || loading}
                onChange={(e) => setAudioSource(e.target.value as 'mic' | 'system_mic' | 'system')}
              >
                <option value="mic">Mikrofon Saja</option>
                <option value="system_mic">Zoom / Meet (Layar + Mic)</option>
                <option value="system">Suara Layar / Laptop Saja</option>
              </select>
              {audioSource !== 'system' && (
                <select
                  value={liveLang}
                  disabled={isRecording || loading}
                  onChange={(e) => setLiveLang(e.target.value as 'id-ID' | 'en-US')}
                >
                  <option value="id-ID">Live: Indonesia</option>
                  <option value="en-US">Live: English</option>
                </select>
              )}
            </div>
          </div>

          {audioSource !== 'mic' && (
            <p className="muted">
              Tips: Untuk <strong>Google Meet</strong> pilih Tab browsernya; untuk aplikasi <strong>Zoom</strong> pilih <strong>Entire Screen</strong> lalu wajib centang <em>Also share system/tab audio</em>.
            </p>
          )}

          <div className="live-box">
            {!liveSupported && audioSource !== 'system' && (
              <p className="muted">Browser ini belum mendukung Live Preview (gunakan Chrome/Edge), namun suara tetap direkam untuk Whisper.</p>
            )}
            {audioSource === 'system' ? (
              <p className="muted">
                {isRecording
                  ? 'Merekam suara dari layar/laptop... Klik Stop selesai meeting agar Whisper mentranskripsi seluruh percakapan.'
                  : 'Mode Suara Layar: seluruh audio yang keluar dari laptop akan direkam dan ditranskripsi Whisper saat selesai.'}
              </p>
            ) : liveFinal || liveInterim ? (
              <p>
                <span>{liveFinal}</span>
                <span className="interim">{liveInterim}</span>
              </p>
            ) : (
              <p className="muted">
                {isRecording ? 'Mendengarkan... silakan mulai berbicara.' : 'Teks live mikrofon akan muncul di sini saat merekam.'}
              </p>
            )}
          </div>

          {!isRecording ? (
            <button type="button" className="btn primary" disabled={loading} onClick={() => void startRecording()}>
              Mulai Rekam
            </button>
          ) : (
            <button type="button" className="btn danger" onClick={stopRecording}>
              Stop &amp; Buat Ringkasan
            </button>
          )}
        </section>

        <section className="card">
          <h2>2. Upload File Audio</h2>
          <p className="muted">Mendukung .wav, .mp3, .m4a, atau .webm (campur Indo–Inggris otomatis).</p>
          <input
            type="file"
            accept="audio/*"
            disabled={isRecording || loading}
            onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
          />
          <button
            type="button"
            className="btn primary"
            disabled={!selectedFile || isRecording || loading}
            onClick={handleUploadSubmit}
          >
            Proses File Audio
          </button>
        </section>
      </div>

      {loading && <div className="banner">Memproses transkrip Whisper (GPU) &amp; menyusun ringkasan Gemini...</div>}
      {error && (
        <div className="banner error card-head">
          <span>{error}</span>
          {lastAudio && !loading && (
            <button
              type="button"
              className="btn small"
              onClick={() => void sendAudioToBackend(lastAudio.blob, lastAudio.filename)}
            >
              Kirim Ulang Rekaman
            </button>
          )}
        </div>
      )}

      {result && (
        <section className="result-section">
          <div className="card">
            <div className="card-head">
              <h2>Ringkasan</h2>
              <span className="meta">
                Bahasa: {result.language ?? '-'} | Durasi: {result.duration_seconds ?? 0}s |{' '}
                {result.db_saved ? 'Tersimpan di Supabase' : 'Belum tersimpan ke DB (cek SUPABASE_KEY)'}
              </span>
            </div>
            <p className="prose">{result.summary}</p>

            {result.keywords.length > 0 && (
              <div className="tags">
                {result.keywords.map((kw, i) => (
                  <span key={i} className="tag">
                    {kw}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="card">
            <h2>Poin Penting (Klik Perdalam untuk Detail)</h2>
            <ul className="points-list">
              {result.key_points.map((pt, idx) => (
                <li key={idx}>
                  <div className="point-row">
                    <span>{pt}</span>
                    {!expanded[idx] && (
                      <button
                        type="button"
                        className="btn small"
                        disabled={expandingIdx === idx}
                        onClick={() => void handleExpand(idx, pt)}
                      >
                        {expandingIdx === idx ? 'Memuat...' : 'Perdalam'}
                      </button>
                    )}
                  </div>
                  {expanded[idx] && <div className="expanded-box">{expanded[idx]}</div>}
                </li>
              ))}
            </ul>
          </div>

          {result.key_concepts.length > 0 && (
            <div className="card">
              <h2>Konsep &amp; Istilah Penting</h2>
              <div className="concepts-grid">
                {result.key_concepts.map((c, idx) => (
                  <div key={idx} className="concept-item">
                    <strong>{c.concept}</strong>
                    <p>{c.explanation}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="card">
            <h2>Transkrip Final (Whisper)</h2>
            <p className="prose transcript">{result.transcript_text}</p>
          </div>
        </section>
      )}

      {history.length > 0 && (
        <section className="card history-card">
          <h2>Riwayat Rekaman (Supabase)</h2>
          <div className="history-list">
            {history.map((item) => (
              <button
                key={item.id ?? item.title}
                type="button"
                className="history-item"
                onClick={() => {
                  setResult({ ...item, db_saved: true })
                  setExpanded({})
                }}
              >
                <strong>{item.title}</strong>
                <span>{item.created_at ? new Date(item.created_at).toLocaleString('id-ID') : ''}</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </main>
  )
}
