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
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
}

function formatTimeRange(startedAt?: string | null, endedAt?: string | null): string {
  const opts: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' }
  const startStr = startedAt ? new Date(startedAt).toLocaleTimeString('id-ID', opts) : '-'
  const endStr = endedAt ? new Date(endedAt).toLocaleTimeString('id-ID', opts) : '-'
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
  const [isDragging, setIsDragging] = useState(false)
  const [lastAudio, setLastAudio] = useState<LastAudioPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<RecordingResult | null>(null)
  const [activeTab, setActiveTab] = useState<'summary' | 'concepts' | 'transcript'>('summary')
  const [meetingTitle, setMeetingTitle] = useState('')
  const [history, setHistory] = useState<RecordingResult[]>([])
  const [expanded, setExpanded] = useState<Record<number, string>>({})
  const [expandingIdx, setExpandingIdx] = useState<number | null>(null)

  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null)
  const wakeLockRef = useRef<WakeLockSentinel | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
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

  const switchLiveLanguage = (nextLang: 'id-ID' | 'en-US') => {
    setLiveLang(nextLang)
    if (recognitionRef.current && isRecordingRef.current) {
      recognitionRef.current.lang = nextLang
      recognitionRef.current.stop()
    }
  }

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
      setActiveTab('summary')
      setMeetingTitle(draft.title.replace(/\.[^.]+$/, ''))
      setSelectedFile(null)
      setLastAudio(null)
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

  const showLivePanel = isRecording || Boolean(liveFinal) || Boolean(liveInterim)

  return (
    <main className="page">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="9" y="2" width="6" height="12" rx="3" />
              <path d="M5 10a7 7 0 0 0 14 0" />
              <line x1="12" y1="17" x2="12" y2="21" />
            </svg>
          </div>
          <div>
            <h1 className="brand-title">Speech Summarizer</h1>
            <p className="brand-subtitle">Notulen rapat &amp; kuliah otomatis</p>
          </div>
        </div>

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
      </header>

      <section className={`studio-stage ${result || showLivePanel ? 'compact' : ''}`}>
        <div className="studio-toolbar">
          <div className="segmented" role="group" aria-label="Sumber audio">
            {(
              [
                ['mic', 'Mikrofon'],
                ['system_mic', 'Zoom / Meet'],
                ['system', 'Audio Layar'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                disabled={isRecording || loading}
                className={`seg-btn ${audioSource === val ? 'active' : ''}`}
                onClick={() => setAudioSource(val)}
              >
                {label}
              </button>
            ))}
          </div>

          {audioSource !== 'system' && (
            <div className="segmented" role="group" aria-label="Bahasa live preview">
              {(
                [
                  ['id-ID', 'ID'],
                  ['en-US', 'EN'],
                ] as const
              ).map(([code, label]) => (
                <button
                  key={code}
                  type="button"
                  disabled={loading}
                  className={`seg-btn ${liveLang === code ? 'active' : ''}`}
                  onClick={() => switchLiveLanguage(code)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="studio-center">
          <div className="orb-wrapper">
            {isRecording && <span className="orb-ripple" />}
            <button
              type="button"
              className={`mic-orb ${isRecording ? 'recording' : ''}`}
              disabled={loading}
              aria-label={isRecording ? 'Hentikan rekaman' : 'Mulai merekam'}
              onClick={() => {
                if (isRecording) stopRecording()
                else void startRecording()
              }}
            >
              {isRecording ? (
                <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <rect x="6" y="6" width="12" height="12" rx="2.5" />
                </svg>
              ) : (
                <svg
                  width="26"
                  height="26"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="9" y="2" width="6" height="12" rx="3" />
                  <path d="M5 10a7 7 0 0 0 14 0" />
                  <line x1="12" y1="17" x2="12" y2="21" />
                  <line x1="8" y1="21" x2="16" y2="21" />
                </svg>
              )}
            </button>
          </div>

          {isRecording ? (
            <div className="stage-status">
              <div className="timer-readout">
                <span className="dot pulse" />
                {formatDuration(elapsedSec)}
              </div>
              <p className="muted">Klik tombol merah di atas saat rapat selesai untuk menyusun notulen</p>
            </div>
          ) : loading ? (
            <div className="inline-loader">
              <span className="spinner" />
              <span>Memproses transkrip Whisper &amp; menyusun notulen rapat...</span>
            </div>
          ) : (
            <div className="stage-status">
              <p className="stage-prompt">Ketuk mikrofon untuk mulai merekam</p>
              <p className="muted">
                {audioSource === 'mic'
                  ? 'Mendukung pencampuran Bahasa Indonesia & English secara otomatis'
                  : 'Pilih Tab Browser (Meet) atau Entire Screen (Zoom) lalu centang "Also share system/tab audio"'}
              </p>
            </div>
          )}
        </div>

        {showLivePanel ? (
          <div className="live-panel">
            <div className="panel-head">
              <span className="section-label">Live Transcript</span>
              {isRecording && <span className="live-badge">Merekam</span>}
            </div>
            <div className="live-scroll">
              {!liveSupported && audioSource !== 'system' && (
                <p className="muted">Gunakan Chrome/Edge untuk pratinjau langsung. Audio tetap direkam penuh untuk Whisper.</p>
              )}
              {audioSource === 'system' ? (
                <p className="muted">
                  Menangkap seluruh audio dari layar laptop... Transkrip lengkap akan diproses oleh Whisper setelah rekaman dihentikan.
                </p>
              ) : liveFinal || liveInterim ? (
                <p>
                  <span>{liveFinal}</span>
                  <span className="interim">{liveInterim}</span>
                </p>
              ) : (
                <p className="muted">Silakan mulai berbicara, teks langsung akan tampil di sini...</p>
              )}
            </div>
          </div>
        ) : (
          !loading && (
            <div className="upload-block">
              <div className="stage-divider">
                <span>atau unggah berkas</span>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*"
                hidden
                onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
              />

              {!selectedFile ? (
                <button
                  type="button"
                  className={`dropzone-card ${isDragging ? 'dragging' : ''}`}
                  onClick={() => fileInputRef.current?.click()}
                  onDragOver={(e) => {
                    e.preventDefault()
                    setIsDragging(true)
                  }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault()
                    setIsDragging(false)
                    const dropped = e.dataTransfer.files?.[0]
                    if (dropped) setSelectedFile(dropped)
                  }}
                >
                  <span className="dropzone-icon" aria-hidden="true">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                      <polyline points="17 8 12 3 7 8" />
                      <line x1="12" y1="3" x2="12" y2="15" />
                    </svg>
                  </span>
                  <span className="dropzone-body">
                    <span className="dropzone-title">Tarik berkas audio ke sini, atau klik untuk memilih</span>
                    <span className="dropzone-formats">Mendukung WAV · MP3 · M4A · WEBM</span>
                  </span>
                </button>
              ) : (
                <div className="selected-file-card">
                  <span className="dropzone-icon active" aria-hidden="true">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M9 18V5l12-2v13" />
                      <circle cx="6" cy="18" r="3" />
                      <circle cx="18" cy="16" r="3" />
                    </svg>
                  </span>
                  <div className="selected-file-info">
                    <span className="file-name">{selectedFile.name}</span>
                    <span className="dropzone-formats">{(selectedFile.size / (1024 * 1024)).toFixed(2)} MB · Siap diproses</span>
                  </div>
                  <div className="controls-row">
                    <button type="button" className="btn primary small" onClick={handleUploadSubmit}>
                      Buat Notulen
                    </button>
                    <button type="button" className="btn small" aria-label="Batalkan berkas" onClick={() => setSelectedFile(null)}>
                      ✕
                    </button>
                  </div>
                </div>
              )}
            </div>
          )
        )}
      </section>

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
        <section className="card doc-card">
          <div className="doc-header">
            {!result.db_saved ? (
              <div className="save-row">
                <input
                  type="text"
                  className="title-input"
                  placeholder="Beri judul rapat atau mata kuliah..."
                  value={meetingTitle}
                  onChange={(e) => setMeetingTitle(e.target.value)}
                />
                <div className="controls-row">
                  <button
                    type="button"
                    className="btn primary"
                    disabled={saving}
                    onClick={() => void handleSaveRecording()}
                  >
                    {saving ? 'Menyimpan...' : 'Simpan Notulen'}
                  </button>
                  <button type="button" className="btn" disabled={saving} onClick={handleDiscardRecording}>
                    Buang
                  </button>
                </div>
              </div>
            ) : (
              <div className="panel-head">
                <div>
                  <span className="section-label">Arsip Notulen</span>
                  <h2 className="doc-title">{result.title}</h2>
                </div>
                <span className="tag saved">Tersimpan</span>
              </div>
            )}
          </div>

          <div className="stats-grid">
            <div className="stat-cell">
              <span className="stat-label">Tanggal</span>
              <strong className="stat-value">{formatDateOnly(result.started_at ?? result.ended_at)}</strong>
            </div>
            <div className="stat-cell">
              <span className="stat-label">Waktu</span>
              <strong className="stat-value">{formatTimeRange(result.started_at, result.ended_at)}</strong>
            </div>
            <div className="stat-cell">
              <span className="stat-label">Durasi</span>
              <strong className="stat-value">{formatDuration(Math.round(result.duration_seconds ?? 0))}</strong>
            </div>
            <div className="stat-cell">
              <span className="stat-label">Bahasa</span>
              <strong className="stat-value">{(result.language ?? '-').toUpperCase()}</strong>
            </div>
          </div>

          <div className="doc-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'summary'}
              className={`tab-btn ${activeTab === 'summary' ? 'active' : ''}`}
              onClick={() => setActiveTab('summary')}
            >
              Ringkasan &amp; Poin ({result.key_points.length})
            </button>
            {result.key_concepts.length > 0 && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'concepts'}
                className={`tab-btn ${activeTab === 'concepts' ? 'active' : ''}`}
                onClick={() => setActiveTab('concepts')}
              >
                Konsep Penting ({result.key_concepts.length})
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'transcript'}
              className={`tab-btn ${activeTab === 'transcript' ? 'active' : ''}`}
              onClick={() => setActiveTab('transcript')}
            >
              Transkrip Lengkap
            </button>
          </div>

          {activeTab === 'summary' && (
            <div className="doc-body">
              <div className="doc-block">
                <span className="section-label">Ringkasan Eksekutif</span>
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

              {result.key_points.length > 0 && (
                <div className="doc-block">
                  <span className="section-label">Butir Pembahasan Utama</span>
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
              )}
            </div>
          )}

          {activeTab === 'concepts' && (
            <div className="concepts-grid">
              {result.key_concepts.map((c, idx) => (
                <div key={idx} className="concept-item">
                  <strong>{c.concept}</strong>
                  <p>{c.explanation}</p>
                </div>
              ))}
            </div>
          )}

          {activeTab === 'transcript' && (
            <div className="doc-block">
              <div className="panel-head">
                <span className="section-label">Hasil Audio-to-Text Whisper</span>
                <button type="button" className="btn small" onClick={() => void handleCopyTranscript()}>
                  {copied ? 'Tersalin' : 'Salin Teks'}
                </button>
              </div>
              <div className="transcript">{result.transcript_text}</div>
            </div>
          )}
        </section>
      )}

      {history.length > 0 && (
        <section className="card">
          <span className="section-label">Riwayat Tersimpan</span>
          <div className="history-list">
            {history.map((item) => (
              <button
                key={item.id ?? item.title}
                type="button"
                className="history-item"
                onClick={() => {
                  setResult({ ...item, db_saved: true })
                  setActiveTab('summary')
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
