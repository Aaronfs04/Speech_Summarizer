import { useEffect, useRef, useState } from 'react'
import './App.css'

const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/$/, '') || 'http://127.0.0.1:8000'

interface KeyConcept {
  concept: string
  explanation: string
}

interface RecordingResult {
  id: string | null
  title: string
  started_at?: string | null
  ended_at?: string | null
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

interface LastAudioPayload {
  blob: Blob
  filename: string
  startedAt?: string
  endedAt?: string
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

function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0')
  const s = String(sec % 60).padStart(2, '0')
  return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`
}

function formatDateOnly(iso?: string | null): string {
  if (!iso) return '-'
  return new Date(iso).toLocaleDateString('id-ID', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
}

function formatTimeRange(startedAt?: string | null, endedAt?: string | null): string {
  const startStr = startedAt ? new Date(startedAt).toLocaleTimeString('id-ID') : '-'
  const endStr = endedAt ? new Date(endedAt).toLocaleTimeString('id-ID') : '-'
  return `${startStr} – ${endStr}`
}

export default function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    localStorage.getItem('theme') === 'dark' ? 'dark' : 'light'
  )
  const [isRecording, setIsRecording] = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [audioSource, setAudioSource] = useState<'mic' | 'system_mic' | 'system'>('mic')
  const [liveLang, setLiveLang] = useState<'id-ID' | 'en-US'>('id-ID')
  const [liveFinal, setLiveFinal] = useState('')
  const [liveInterim, setLiveInterim] = useState('')
  const [liveSupported, setLiveSupported] = useState(true)

  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [lastAudio, setLastAudio] = useState<LastAudioPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<RecordingResult | null>(null)
  const [meetingTitle, setMeetingTitle] = useState('')
  const [history, setHistory] = useState<RecordingResult[]>([])
  const [backendStatus, setBackendStatus] = useState<'checking' | 'online' | 'offline'>('checking')
  const [dbReady, setDbReady] = useState(false)
  const [expanded, setExpanded] = useState<Record<number, string>>({})
  const [expandingIdx, setExpandingIdx] = useState<number | null>(null)

  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null)
  const wakeLockRef = useRef<WakeLockSentinel | null>(null)
  const isRecordingRef = useRef(false)
  const startedAtRef = useRef<string>('')
  const chunksRef = useRef<Blob[]>([])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('theme', theme)
  }, [theme])

  useEffect(() => {
    if (!isRecording) {
      document.title = 'Speech Summarizer — Notulen Otomatis'
      return
    }
    const startedMs = Date.now()
    const timer = window.setInterval(() => {
      const sec = Math.floor((Date.now() - startedMs) / 1000)
      setElapsedSec(sec)
      document.title = `REC ${formatDuration(sec)} — Speech Summarizer`
    }, 1000)
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('beforeunload', onBeforeUnload)
      document.title = 'Speech Summarizer — Notulen Otomatis'
    }
  }, [isRecording])

  const loadHistory = async () => {
    try {
      const res = await fetch(`${API_BASE}/recordings`)
      if (res.ok) setHistory(await res.json())
    } catch {
      // Backend belum aktif saat halaman pertama dibuka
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

  const downloadBackup = () => {
    if (!lastAudio) return
    const url = URL.createObjectURL(lastAudio.blob)
    const a = document.createElement('a')
    a.href = url
    a.download = lastAudio.filename
    a.click()
    URL.revokeObjectURL(url)
  }

  const sendAudioToBackend = async (payload: LastAudioPayload) => {
    setLastAudio(payload)
    setLoading(true)
    setError('')
    setExpanded({})
    try {
      const formData = new FormData()
      formData.append('file', payload.blob, payload.filename)
      if (payload.startedAt) formData.append('started_at', payload.startedAt)
      if (payload.endedAt) formData.append('ended_at', payload.endedAt)

      const res = await fetch(`${API_BASE}/summarize`, {
        method: 'POST',
        body: formData,
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || 'Gagal memproses audio.')
      const draft = data as RecordingResult
      setResult(draft)
      setMeetingTitle(draft.title.replace(/\.[^.]+$/, ''))
      setLastAudio(null)
      setBackendStatus('online')
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      setError(
        msg === 'Failed to fetch'
          ? 'Tidak dapat terhubung ke server AI (port 8000). Pastikan backend aktif lalu klik Kirim Ulang.'
          : msg || 'Gagal memproses audio.'
      )
    } finally {
      setLoading(false)
    }
  }

  const handleSaveRecording = async () => {
    if (!result || result.db_saved) return
    setSaving(true)
    setError('')
    try {
      const res = await fetch(`${API_BASE}/recordings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: meetingTitle.trim() || result.title,
          started_at: result.started_at,
          ended_at: result.ended_at,
          language: result.language,
          duration_seconds: result.duration_seconds,
          transcript_text: result.transcript_text,
          summary: result.summary,
          key_points: result.key_points,
          keywords: result.keywords,
          key_concepts: result.key_concepts,
          expanded_points: expanded,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || 'Gagal menyimpan notulen.')
      setResult(data as RecordingResult)
      setDbReady(true)
      void loadHistory()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan notulen ke Supabase.')
    } finally {
      setSaving(false)
    }
  }

  const handleDiscardRecording = () => {
    setResult(null)
    setExpanded({})
    setMeetingTitle('')
    setError('')
  }

  const stopRecording = () => {
    isRecordingRef.current = false
    setIsRecording(false)
    setLiveInterim('')
    void wakeLockRef.current?.release()
    wakeLockRef.current = null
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
    setElapsedSec(0)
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
          setError('Audio layar belum dicentang. Pilih Tab (Meet) atau Entire Screen (Zoom) lalu aktifkan "Also share tab/system audio".')
          return
        }
        displayStream.getVideoTracks()[0]?.addEventListener('ended', stopRecording)
      }

      if (audioSource === 'mic' || audioSource === 'system_mic') {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        })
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

      startedAtRef.current = new Date().toISOString()
      const recorder = new MediaRecorder(recordStream, { audioBitsPerSecond: 48000 })
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data)
      }
      recorder.onstop = () => {
        const endedAt = new Date().toISOString()
        cleanupStreams()
        const audioBlob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
        if (audioBlob.size > 0) {
          const defaultLabel = new Date(startedAtRef.current).toLocaleString('id-ID', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })
          void sendAudioToBackend({
            blob: audioBlob,
            filename: `Notulen Rapat — ${defaultLabel}.webm`,
            startedAt: startedAtRef.current,
            endedAt,
          })
        }
      }

      recorder.start(5000)
      navigator.wakeLock?.request('screen').then((wl) => {
        wakeLockRef.current = wl
      }).catch(() => {})
      mediaRecorderRef.current = recorder
      isRecordingRef.current = true
      setIsRecording(true)

      if (audioSource === 'system') return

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
            // Abaikan bila masih aktif
          }
        }
      }
      recognition.start()
      recognitionRef.current = recognition
    } catch {
      cleanupStreams()
      setError('Perekaman dibatalkan atau izin mikrofon/layar ditolak.')
    }
  }

  const handleUploadSubmit = () => {
    if (!selectedFile) return
    void sendAudioToBackend({
      blob: selectedFile,
      filename: selectedFile.name,
      endedAt: new Date().toISOString(),
    })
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

  const handleCopyTranscript = async () => {
    if (!result) return
    await navigator.clipboard.writeText(result.transcript_text)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1800)
  }

  return (
    <main className="page">
      <header className="topbar">
        <div>
          <h1 className="brand-title">Speech Summarizer</h1>
          <p className="brand-subtitle">Transkripsi bilingual &amp; notulen rapat terstruktur otomatis</p>
        </div>
        <div className="status-group">
          <span className="status-pill">
            <span className={`dot ${backendStatus === 'online' ? 'online' : backendStatus === 'offline' ? 'offline' : ''}`} />
            AI Engine: {backendStatus === 'online' ? 'Aktif' : backendStatus === 'offline' ? 'Offline' : 'Mengecek'}
          </span>
          <span className="status-pill">
            <span className={`dot ${dbReady ? 'online' : ''}`} />
            Database: {dbReady ? 'Terhubung' : 'Draft Lokal'}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={theme === 'dark'}
            aria-label="Toggle dark mode"
            className={`theme-switch ${theme === 'dark' ? 'is-dark' : ''}`}
            onClick={() => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))}
          >
            <span className="switch-icon">☀</span>
            <span className="switch-icon">☾</span>
            <span className="switch-thumb" />
          </button>
        </div>
      </header>

      <div className="input-grid">
        <section className="card">
          <div className="card-head">
            <div>
              <span className="section-label">Perekam Langsung</span>
              <h2>Rekam Rapat atau Kuliah</h2>
            </div>
            <div className="controls-row">
              <select
                value={audioSource}
                disabled={isRecording || loading}
                onChange={(e) => setAudioSource(e.target.value as 'mic' | 'system_mic' | 'system')}
              >
                <option value="mic">Mikrofon</option>
                <option value="system_mic">Zoom / Meet + Mic</option>
                <option value="system">Audio Layar Saja</option>
              </select>
              {audioSource !== 'system' && (
                <select
                  value={liveLang}
                  disabled={loading}
                  onChange={(e) => {
                    const nextLang = e.target.value as 'id-ID' | 'en-US'
                    setLiveLang(nextLang)
                    if (recognitionRef.current && isRecordingRef.current) {
                      recognitionRef.current.lang = nextLang
                      recognitionRef.current.stop()
                    }
                  }}
                >
                  <option value="id-ID">Preview ID</option>
                  <option value="en-US">Preview EN</option>
                </select>
              )}
            </div>
          </div>

          {audioSource !== 'mic' && (
            <div className="hint-box">
              Pilih <strong>Tab Browser</strong> untuk Google Meet, atau <strong>Entire Screen</strong> untuk aplikasi Zoom lalu centang{' '}
              <em>Also share system/tab audio</em>.
            </div>
          )}

          <div className="live-box">
            {!liveSupported && audioSource !== 'system' && (
              <p className="muted">Gunakan Chrome atau Edge untuk Live Preview. Suara tetap direkam penuh untuk Whisper.</p>
            )}
            {audioSource === 'system' ? (
              <p className="muted">
                {isRecording
                  ? 'Menangkap audio dari layar laptop... Tekan Selesai saat rapat berakhir.'
                  : 'Seluruh suara dari layar/meeting akan direkam dan dirangkum otomatis saat selesai.'}
              </p>
            ) : liveFinal || liveInterim ? (
              <p>
                <span>{liveFinal}</span>
                <span className="interim">{liveInterim}</span>
              </p>
            ) : (
              <p className="muted">
                {isRecording ? 'Mendengarkan percakapan...' : 'Pratinjau teks langsung akan tampil di area ini saat merekam.'}
              </p>
            )}
          </div>

          {!isRecording ? (
            <button type="button" className="btn primary" disabled={loading} onClick={() => void startRecording()}>
              Mulai Rekam Sesi
            </button>
          ) : (
            <button type="button" className="btn danger" onClick={stopRecording}>
              <span className="dot pulse" />
              Selesai &amp; Buat Notulen ({formatDuration(elapsedSec)})
            </button>
          )}
        </section>

        <section className="card">
          <div>
            <span className="section-label">Berkas Rekaman</span>
            <h2>Unggah File Audio</h2>
          </div>

          <label className="upload-drop">
            <input
              type="file"
              accept="audio/*"
              disabled={isRecording || loading}
              onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
            />
            {selectedFile ? (
              <>
                <span className="upload-title">{selectedFile.name}</span>
                <span className="upload-sub">{(selectedFile.size / (1024 * 1024)).toFixed(2)} MB — Klik untuk mengganti</span>
              </>
            ) : (
              <>
                <span className="upload-title">Pilih file audio dari perangkat</span>
                <span className="upload-sub">Format .wav, .mp3, .m4a, .webm (Indo &amp; English)</span>
              </>
            )}
          </label>

          <button
            type="button"
            className="btn primary"
            disabled={!selectedFile || isRecording || loading}
            onClick={handleUploadSubmit}
          >
            Proses Rekaman
          </button>
        </section>
      </div>

      {loading && (
        <div className="banner">
          <div className="banner-left">
            <span className="spinner" />
            <span>Mentranskripsi rekaman dengan Whisper &amp; menyusun notulen rapat...</span>
          </div>
        </div>
      )}

      {error && (
        <div className="banner error">
          <span>{error}</span>
          {lastAudio && !loading && (
            <div className="controls-row">
              <button type="button" className="btn small" onClick={() => void sendAudioToBackend(lastAudio)}>
                Kirim Ulang
              </button>
              <button type="button" className="btn small" onClick={downloadBackup}>
                Unduh Cadangan (.webm)
              </button>
            </div>
          )}
        </div>
      )}

      {result && (
        <section className="result-section">
          <div className="card save-bar">
            {!result.db_saved ? (
              <>
                <div className="card-head">
                  <div>
                    <span className="section-label">Konfirmasi Penyimpanan</span>
                    <h2>Simpan notulen rapat ini?</h2>
                  </div>
                  <span className="tag">Draft Belum Tersimpan</span>
                </div>
                <div className="save-controls">
                  <input
                    type="text"
                    className="title-input"
                    placeholder="Beri judul rapat atau mata kuliah..."
                    value={meetingTitle}
                    onChange={(e) => setMeetingTitle(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn primary"
                    disabled={saving}
                    onClick={() => void handleSaveRecording()}
                  >
                    {saving ? 'Menyimpan...' : 'Simpan Notulen'}
                  </button>
                  <button type="button" className="btn" disabled={saving} onClick={handleDiscardRecording}>
                    Buang Draft
                  </button>
                </div>
              </>
            ) : (
              <div className="card-head">
                <div>
                  <span className="section-label">Arsip Notulen</span>
                  <h2>{result.title}</h2>
                </div>
                <span className="tag saved">Tersimpan di Database</span>
              </div>
            )}
          </div>

          <div className="card">
            <div className="meta-strip">
              <span className="meta-chip">{formatDateOnly(result.started_at ?? result.ended_at)}</span>
              <span className="meta-chip">Waktu: {formatTimeRange(result.started_at, result.ended_at)}</span>
              <span className="meta-chip">Durasi: {formatDuration(Math.round(result.duration_seconds ?? 0))}</span>
              <span className="meta-chip">Bahasa: {(result.language ?? '-').toUpperCase()}</span>
            </div>

            <div>
              <span className="section-label">Ringkasan Eksekutif</span>
              <h2>Intisari Pembahasan</h2>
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
            <div>
              <span className="section-label">Butir Keputusan &amp; Materi</span>
              <h2>Poin Penting</h2>
            </div>
            <ul className="points-list">
              {result.key_points.map((pt, idx) => (
                <li key={idx} className="point-card">
                  <div className="point-row">
                    <div className="point-text-wrap">
                      <span className="point-num">{String(idx + 1).padStart(2, '0')}</span>
                      <span>{pt}</span>
                    </div>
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
              <div>
                <span className="section-label">Glosarium Konteks</span>
                <h2>Konsep &amp; Istilah Penting</h2>
              </div>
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
            <div className="card-head">
              <div>
                <span className="section-label">Rekaman Teks Utuh</span>
                <h2>Transkrip Lengkap</h2>
              </div>
              <button type="button" className="btn small" onClick={() => void handleCopyTranscript()}>
                {copied ? 'Tersalin' : 'Salin Transkrip'}
              </button>
            </div>
            <p className="transcript">{result.transcript_text}</p>
          </div>
        </section>
      )}

      {history.length > 0 && (
        <section className="card">
          <div>
            <span className="section-label">Riwayat Database</span>
            <h2>Notulen Tersimpan</h2>
          </div>
          <div className="history-list">
            {history.map((item) => (
              <button
                key={item.id ?? item.title}
                type="button"
                className="history-item"
                onClick={() => {
                  setResult({ ...item, db_saved: true })
                  setMeetingTitle(item.title)
                  setExpanded({})
                }}
              >
                <strong>{item.title}</strong>
                <span>
                  {formatDateOnly(item.started_at ?? item.created_at)} · {formatTimeRange(item.started_at, item.ended_at)}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
    </main>
  )
}
