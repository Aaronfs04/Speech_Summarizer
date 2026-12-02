# AI Voice Summarizer

Aplikasi untuk mengubah rekaman suara (seperti materi kuliah atau meeting) menjadi teks transkrip, lalu merangkumnya secara otomatis ke dalam format yang terstruktur. Dirancang agar tetap akurat meskipun pembicaraan menggunakan campuran bahasa Indonesia dan Inggris (*code-switching*).

## Fitur Utama

- **Speech-to-Text Lokal:** Transkripsi audio secara offline menggunakan `faster-whisper` (berjalan di GPU/CUDA, otomatis fallback ke CPU).
- **Structured Summarization:** Menggunakan Gemini API (`gemini-3.7-flash`) untuk menghasilkan output JSON berisi ringkasan umum, *key points*, *keywords*, dan penjelasan *key concepts*.
- **Expand Summary:** Memperdalam penjelasan dari salah satu poin penting berdasarkan konteks transkrip aslinya.
- **Input Fleksibel:** Mendukung upload file audio dan *(in progress)* rekam langsung lewat mikrofon di browser.

## Tech Stack

- **AI / ML:** `faster-whisper` (model `small`), Google GenAI SDK (`gemini-3.7-flash`)
- **Backend:** Python 3.11, FastAPI, `python-dotenv`
- **Eksperimen:** Jupyter Notebook (Anaconda)
- **Frontend:** *(Coming soon)*

## Struktur Folder

```text
.
├── backend/          # Server FastAPI dan integrasi pipeline AI
├── frontend/         # Antarmuka web (upload audio, open mic, tampilan ringkasan)
├── notebooks/        # Eksperimen dan pengujian core pipeline AI (.ipynb)
├── .gitignore
└── README.md
