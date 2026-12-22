# Implementation plan: Acoustic → Electric

Deadline: presentation on **27 Nov 2026**. This plan covers what to build, in what order, and why.

## 1. The key decision: DSP first, ML later (not "train a model first")

**Do not start by collecting data and training a model.** Here's why:

| | DSP pipeline (LPC + filters + distortion) | ML model (acoustic → electric) |
|---|---|---|
| Training data needed | None | Thousands of *paired* clips: the same performance recorded on an acoustic AND an electric. Real paired data does not exist; it has to be synthesised. |
| Time to first sound | Hours (the prototype already works) | Weeks (data prep + Colab training + export + real-time port) |
| Real-time in browser | Yes, ~20–40 ms | Hard: model must be tiny, exported to ONNX/WASM, run inside an AudioWorklet |
| Explainable in a Speech Processing presentation | Yes: source–filter model, LPC, inverse filtering, the exact theory from the course | Partly (a "black box") |
| Risk for a 9-day deadline | Low | High |

So the order is:
1. **Phase 1 (now → 26 Nov):** working real-time DSP app. This is what you present.
2. **Phase 3 (after the deadline, or as a stretch):** train a small ML "body remover" and compare it against the DSP version. The ML part only replaces **one block** (body removal); it doesn't replace the whole chain.

The core idea, from speech processing:
- Acoustic sound = **string vibration (source)** × **guitar body resonances (filter)**, just like voice = glottis × vocal tract.
- **LPC** estimates the filter (the body's resonant peaks), which is the guitar's "fingerprint".
- **Inverse / notch filtering** removes those peaks → roughly the "bare string" signal.
- An electric guitar *is* roughly a bare string signal (magnetic pickup, solid body), so you then add **gain → distortion → tone EQ → speaker cabinet** to make it sound like an amp.

## 2. How the whole system fits together

```
 ┌──────────────────────────── BROWSER (your laptop) ────────────────────────────┐
 │                                                                               │
 │  Mic ─► getUserMedia (echoCancel/noiseSupp/AGC OFF)                           │
 │          │                                                                    │
 │          ▼          AUDIO ENGINE  (frontend/src/audio/, Web Audio API)        │
 │   [Noise gate worklet] ► [High-pass] ► [Body cuts ×3 ◄── LPC fingerprint]     │
 │      ► [Compressor] ► [Gain] ► [Distortion] ► [Bass/Mid/Treble]               │
 │      ► [Cabinet filters] ► [Reverb] ► Headphones                              │
 │          │                                  │                                 │
 │   raw recorder (acoustic)          electric recorder (output)                 │
 │          │                                  │                                 │
 │  REACT UI: Record/Stop · Presets · Knobs · A/B · Meters · Note · Spectrum     │
 │            Calibrate · Recordings list + score                                │
 └──────────┬────────────────────────────────────────────────────────────────────┘
            │  fetch('/api/...')   (Vite proxies /api → :8000)
            │  ONLY files & settings travel here, never live audio
            ▼
 ┌──────────────────────── BACKEND (FastAPI, localhost:8000) ────────────────────┐
 │ routes/presets.py      GET/POST /api/presets                                  │
 │ routes/guitars.py      GET/POST /api/guitars        (saved fingerprints)      │
 │ routes/fingerprint.py  POST /api/fingerprint        → services/lpc.py         │
 │ routes/recordings.py   POST /api/recordings, GET /api/recordings/{id}/score   │
 │                                                     → services/scoring.py     │
 │ db.py + models.py  (SQLAlchemy)                                               │
 └──────────┬───────────────────────────────────┬────────────────────────────────┘
            ▼                                   ▼
   SQLite: guitars, presets,           storage/: raw/ processed/ reference/
   recordings, evaluations             models/ datasets/
```

**The one rule:** live sound is processed only in the browser. The backend is only for *saving* and *analysing afterwards*.

## 3. Day-by-day build order

Each day ends with something you can run and hear/see.

| Day | Build | Front end | Back end | Done when… |
|---|---|---|---|---|
| **18 Nov ✅** | Skeleton | Vite + React, system check | FastAPI `/api/health` | Two green dots at localhost:5173 |
| **19 Nov** | Audio engine | Port prototype DSP into `src/audio/engine.js`, `dsp.js`, `gate-worklet.js`. Temporary Start/Stop button. | none | You play guitar and hear Crunch preset in headphones |
| **20 Nov** | Pedal UI | `components/`: RecordButton, Presets, Knobs, ABSwitch, Meters, NoteDisplay, Spectrum | `db.py`, `models.py`, `/api/presets` (seed the 4 presets) | All controls change the sound live; presets load from the DB |
| **21 Nov** | Calibration (core idea) | Calibrate panel: 6 s capture → LPC → 3 peaks → body cuts; envelope graph | `/api/guitars` save/load fingerprint | Fingerprint saved, reloads after refresh, cut frequencies visible |
| **22 Nov** | Session recording | Record = start mic + 2 recorders (raw + electric); Stop = upload both; RecordingsList with play buttons. "Monitor only" toggle. | `/api/recordings` (save files to `storage/raw`, `storage/processed` + DB row) | Record → Stop → both files appear in the list and play back |
| **23 Nov** | Scoring + offline LPC | Score badge in list; before/after spectrum | `services/scoring.py` (librosa MFCC distance to 3–5 reference electric WAVs → 0–100), `services/lpc.py` + `/api/fingerprint` | Electric output scores clearly higher than raw acoustic |
| **24 Nov** | Real-guitar tuning | Tune presets, gate, body-cut depth; measure delay | — | Sounds convincing on all 4 presets; delay number recorded |
| **25 Nov** | Docs + results | Results/about page with the diagram | — | README run steps, credits, screenshots, results table |
| **26 Nov** | Buffer | No new features. Fix bugs, record a backup demo video, rehearse. | | |

## 4. Front-end file layout (target)

```
frontend/src/
├── audio/
│   ├── engine.js          builds the Web Audio graph, start/stop, setParams, A/B
│   ├── dsp.js             pure functions: lpc, levinson, yin, makeCurve, pickPeaks…
│   ├── gate-worklet.js    AudioWorkletProcessor (noise gate)
│   ├── recorder.js        records raw + electric streams, returns WAV blobs
│   └── calibrate.js       6-second LPC fingerprint capture
├── api/client.js          fetch wrappers for /api/*
├── components/            RecordButton, Presets, Knobs, ABSwitch, Meters, NoteDisplay,
│                          Spectrum, Calibration, RecordingsList
├── hooks/useEngine.js     React ↔ engine glue (engine lives outside React state)
└── App.jsx
```

Why `engine.js` lives outside React: audio must never wait on React re-renders. React only *calls* `engine.setParam('gain', 6)`; the engine updates the audio nodes directly.

## 5. How the pieces link (data flow)

1. **Knob turned** → React state → `engine.setParam()` → AudioParam updated (audio thread, instant).
2. **Calibrate** → `calibrate.js` reads 6 s from an AnalyserNode → LPC (`dsp.js`) → 3 peaks → `engine.setBodyCuts(peaks)` → `POST /api/guitars` saves them.
3. **Record → Stop** → `recorder.js` gives two WAV blobs → `POST /api/recordings` (multipart) → backend writes files to `storage/` + row in `recordings` → front end refreshes list.
4. **Score** → `GET /api/recordings/{id}/score` → librosa MFCCs of the electric file vs reference electric clips → distance → 0–100 → saved in `evaluations` → shown as a badge.

## 6. Later phases (after a working demo)

- **Phase 2:** better LPC fingerprint in Python (frame-wise, pre-emphasis, formant tracking); results page with before/after graphs.
- **Phase 3 (ML):** make synthetic pairs: clean electric DI clips (IDMT-SMT-Guitar / EGFxSet) convolved with acoustic body responses estimated by LPC from GuitarSet → train a small 1D CNN on Colab to undo the body → export ONNX → run in the browser → compare *baseline vs DSP vs ML* with MFCC distance + a listening test.
- **Phase 4:** pretrained Neural Amp Modeler (NAM) for a more realistic amp tone; hosting; hardware (Raspberry Pi → Daisy Seed).

## 7. What data you actually need for Phase 1

Very little:
- **Your own guitar**, recorded through the app (it saves raw + electric itself).
- **3–5 short reference electric-guitar clips** (WAV) in `storage/reference/`, used only for the MFCC score. Use free/CC-licensed clips or record a friend's electric; note the source in the README.
