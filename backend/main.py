"""FastAPI backend for Easy Rockstar (acoustic → electric guitar).

Run from the backend folder:
    uvicorn main:app --reload --port 8000
Then open http://localhost:8000/docs to see and try every endpoint.

Live audio never comes here: the browser does all real-time processing.
The backend only stores things (profiles, presets, recordings) and does offline analysis.
"""
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

VERSION = "0.1.0"

# storage/ sits next to backend/ (see CLAUDE.md folder structure)
STORAGE = Path(__file__).resolve().parent.parent / "storage"
for sub in ("raw", "processed", "models", "datasets", "reference"):
    (STORAGE / sub).mkdir(parents=True, exist_ok=True)

app = FastAPI(title="Easy Rockstar API", version=VERSION)

# Vite proxies /api in development, but allow the dev origin directly too (handy for testing).
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/health")
def health():
    """Simple 'is the server alive?' check used by the front end."""
    return {"status": "ok", "service": "easy-rockstar", "version": VERSION}
