# Acoustic → Electric (project brief for Claude Code)

Student: Khuldoon Ahmed (SP22-BDS-022). Semester project, Speech Processing course.
Goal: a web app that works like a guitar pedal. An acoustic guitar is played into the laptop
microphone and the user hears it as an electric guitar in real time (wired headphones).

The student is a guitarist, new to audio programming and to hardware. Explain what you build in
plain language, build in small steps, and make sure each step runs before moving on.

## Core idea (keep this at the centre of the project)
Source–filter model from speech processing: the string is the source, the guitar body is the filter.
1. Estimate the guitar body's resonances with LPC (the "guitar fingerprint").
2. Remove them with an inverse/peaking-cut filter.
3. Turn the cleaned signal into an electric tone (gain → distortion → tone EQ → speaker cabinet).

## Hard rules
- Real-time audio is processed locally in the browser (Web Audio API + AudioWorklet). Never send
  live audio to the server; network delay makes it unplayable.
- getUserMedia must disable echoCancellation, noiseSuppression and autoGainControl.
- Remind the user to use wired headphones (laptop speakers cause feedback).
- Target total delay: as low as the laptop allows (~20–40 ms with built-in mic).
- No paid services. Everything runs on localhost.

## Existing prototype
`prototype/acoustic-to-electric.html` is a working single-file version (made in a Claude chat).
It already contains: mic input, noise gate worklet, 3 body-cut filters, compressor, waveshaper
distortion, tone stack, cabinet filters, reverb, 4 presets (Clean/Crunch/Overdrive/Metal),
A/B compare, YIN note detection, spectrum, meters, output recording, and LPC calibration
(decimate to ~2 kHz, order 20, average envelope 60–700 Hz, pick 3 peaks).
Port its DSP and behaviour into the new structure instead of rewriting from scratch.

## Architecture
| Layer | Tech | Responsibility |
|---|---|---|
| Front end | React + Vite (JavaScript) | Pedal UI: presets, knobs, A/B, calibration, recordings, results |
| Audio engine | Web Audio API + AudioWorklet | Real-time chain: input → gate → high-pass → body cuts → compressor → drive → EQ → cabinet → reverb → output |
| Backend API | Python + FastAPI | Guitar profiles, presets, recording uploads, offline LPC fingerprint, MFCC "electric score" |
| Data layer | SQLite (SQLAlchemy) + files on disk | Metadata in DB, audio/models in `storage/` |
| ML (later) | PyTorch on Google Colab → ONNX/WASM | Body-remover model trained on synthetic pairs; pretrained NAM amp models |

## Folder structure
```
acoustic-to-electric/
├── CLAUDE.md
├── prototype/acoustic-to-electric.html
├── frontend/            React + Vite app (src/audio/ holds the engine and worklets)
├── backend/             FastAPI app: main.py, routes/, services/ (lpc.py, scoring.py), db.py, models.py
├── ml/                  notebooks and scripts (later)
├── storage/             raw/, processed/, models/, datasets/ (not committed)
└── docs/
```

## Database tables
- guitars(id, name, fingerprint_freqs JSON, lpc_coeffs JSON, created_at)
- presets(id, name, gain, bass, mid, treble, body_cut, gate, reverb)
- recordings(id, guitar_id, preset_id, file_path, duration, created_at)
- evaluations(id, recording_id, mfcc_distance, electric_score, model_version)

## API (first version)
- GET/POST /api/presets
- GET/POST /api/guitars                 (save a calibrated fingerprint)
- POST /api/fingerprint                 (upload a WAV, return LPC resonances; librosa + scipy)
- POST /api/recordings                  (upload recorded output, save file + row)
- GET  /api/recordings/{id}/score       (MFCC distance to reference electric clips → 0–100 score)

## Localhost
- Front end: `cd frontend && npm run dev` → http://localhost:5173
- Backend: `cd backend && uvicorn main:app --reload --port 8000` → http://localhost:8000/docs
- Vite proxies `/api` to port 8000.

## Session behaviour (what the user expects)
- One big Record button. Pressing it starts the mic and live processing: every pluck is heard
  immediately as electric guitar in the selected mode, through whatever output is connected.
- While recording, the app saves BOTH the raw acoustic input and the electric output.
- Pressing Stop ends the session: save both files (upload to backend), show them in the recordings
  list with play buttons and the electric score. Mode can be switched while playing.
- A separate "Monitor only" toggle lets the user play live without saving.

## Reusing open-source code
Allowed and encouraged, with credit in README (name, link, license). Prefer MIT/BSD/Apache.
Useful: Tone.js (effects), Meyda (MFCC/features in JS), pitchy (pitch detection), librosa (Python),
Neural Amp Modeler + web/WASM ports (amp tone), free cabinet impulse responses.
Check each repo's license before copying. The LPC guitar fingerprint stays the student's own work.

## Deadline: presentation on 27 November 2026
## Phase 1 — running sample (Nov 19 → Nov 26)
1. Nov 19: create folders, Vite React app, FastAPI app with /health, both running on localhost.
2. Nov 20: port the audio engine from the prototype into `frontend/src/audio/` (worklet for the gate).
3. Nov 21: React UI: Record/Stop session, presets, knobs, A/B, meters, note display, spectrum.
4. Nov 22: calibration in the browser + save guitar profile to the backend (SQLite).
5. Nov 23: session recording (raw + electric) → upload → disk + DB; recordings list in the UI.
6. Nov 24: MFCC electric score endpoint (a few reference electric WAVs in storage/reference/).
7. Nov 25: test with the real guitar, tune presets, README with run steps.
8. Nov 26: buffer day: fix bugs, record backup demo video, rehearse. No new features.

## Later phases
- Phase 2: better LPC fingerprint offline in Python; results page with before/after graphs.
- Phase 3 (ML): synthetic pairs = clean electric (IDMT-SMT-Guitar / EGFxSet) convolved with acoustic
  body responses (from GuitarSet via LPC); train a small real-time 1D CNN body remover; compare
  baseline distortion vs DSP vs ML using MFCC distance and a listening test.
- Phase 4: pretrained Neural Amp Modeler (NAM) tone, hosting, then hardware (Raspberry Pi → Daisy Seed).
