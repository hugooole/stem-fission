"""SoundBoost-inspired Web UI backend for Meta Stem Fission."""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import torch
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from stem_fission.audio import load_audio, save_wav
from stem_fission.models import MODELS
from stem_fission.pipeline import CHUNK_LENGTH, QUALITY, StemSeparator
from stem_fission.separator import SAMPLE_RATE

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SEPARATED_DIR = PROJECT_ROOT / "separated"
UPLOAD_DIR = PROJECT_ROOT / "input" / "uploads"
WEIGHTS_DIR = PROJECT_ROOT / "weights"
STATIC_DIR = Path(__file__).resolve().parent / "static"

SEPARATED_DIR.mkdir(parents=True, exist_ok=True)
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
WEIGHTS_DIR.mkdir(parents=True, exist_ok=True)

STEM_ORDER = ["vocals", "drums", "bass", "other", "reverb"]
PEAK_BUCKETS = 640

app = FastAPI(title="Stem Fission Studio", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@dataclass
class SeparationJob:
    job_id: str
    filename: str
    track_id: str
    model: str
    quality: str
    status: str = "queued"  # queued | converting | loading_model | separating | saving | done | error
    stage: str = "Queued..."
    progress: float = 0.0  # 0.0 to 1.0
    created_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        now = self.finished_at if self.finished_at is not None else time.time()
        return {
            "job_id": self.job_id,
            "filename": self.filename,
            "track_id": self.track_id,
            "model": self.model,
            "quality": self.quality,
            "status": self.status,
            "stage": self.stage,
            "progress": round(self.progress, 4),
            "elapsed_s": round(now - self.created_at, 1),
            "error": self.error,
        }


JOBS: dict[str, SeparationJob] = {}
JOBS_LOCK = threading.Lock()
GPU_LOCK = threading.Lock()

# Cache the most recently loaded separator to avoid reloading multi-GB weights repeatedly
_CACHED_SEPARATOR_KEY: tuple[str, str] | None = None
_CACHED_SEPARATOR: StemSeparator | None = None


def _safe_track_id(name: str) -> str:
    stem = Path(name).stem
    cleaned = re.sub(r"[^a-zA-Z0-9_\-\u4e00-\u9fff\u3040-\u30ff]+", "_", stem).strip("_")
    return cleaned[:64] or "track"


def _unique_track_id(base: str) -> str:
    candidate = base
    idx = 2
    while (SEPARATED_DIR / candidate).exists():
        candidate = f"{base}_{idx}"
        idx += 1
    return candidate


def _resolve_track_dir(track_id: str) -> Path:
    if not track_id or "/" in track_id or "\\" in track_id or track_id in (".", ".."):
        raise HTTPException(status_code=400, detail="Invalid track ID")
    track_dir = (SEPARATED_DIR / track_id).resolve()
    if track_dir.parent != SEPARATED_DIR.resolve() or not track_dir.is_dir():
        raise HTTPException(status_code=404, detail="Track not found")
    return track_dir


def _ffprobe_audio(path: Path) -> dict[str, Any]:
    try:
        out = subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration:stream=sample_rate,channels",
                "-of",
                "json",
                str(path),
            ],
            stderr=subprocess.DEVNULL,
            text=True,
        )
        data = json.loads(out)
        stream = (data.get("streams") or [{}])[0]
        fmt = data.get("format") or {}
        return {
            "duration": float(fmt.get("duration") or 0.0),
            "sample_rate": int(stream.get("sample_rate") or 44100),
            "channels": int(stream.get("channels") or 2),
        }
    except Exception:
        return {"duration": 0.0, "sample_rate": 44100, "channels": 2}


def _list_stem_files(track_dir: Path) -> list[Path]:
    wavs = [p for p in track_dir.iterdir() if p.is_file() and p.suffix.lower() == ".wav"]
    def sort_key(p: Path) -> tuple[int, str]:
        name = p.stem.lower()
        return (STEM_ORDER.index(name) if name in STEM_ORDER else 99, name)
    return sorted(wavs, key=sort_key)


def _get_track_info(track_dir: Path) -> dict[str, Any] | None:
    stems = _list_stem_files(track_dir)
    if not stems:
        return None
    meta_path = track_dir / ".meta.json"
    meta: dict[str, Any] = {}
    if meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            meta = {}

    if "duration" not in meta or not meta["duration"]:
        probe = _ffprobe_audio(stems[0])
        meta.update(probe)
        try:
            meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
        except Exception:
            pass

    return {
        "id": track_dir.name,
        "name": meta.get("original_name") or track_dir.name,
        "model": meta.get("model") or "v1-Large",
        "quality": meta.get("quality") or "highest",
        "duration": round(float(meta.get("duration") or 0.0), 3),
        "sample_rate": int(meta.get("sample_rate") or 44100),
        "channels": int(meta.get("channels") or 2),
        "updated_at": max(p.stat().st_mtime for p in stems),
        "stems": [
            {
                "name": p.stem,
                "filename": p.name,
                "size_bytes": p.stat().st_size,
            }
            for p in stems
        ],
    }


def _compute_peaks(track_dir: Path) -> dict[str, list[float]]:
    peaks_path = track_dir / ".peaks.json"
    stems = _list_stem_files(track_dir)
    if peaks_path.is_file():
        try:
            cached = json.loads(peaks_path.read_text(encoding="utf-8"))
            if all(p.stem in cached for p in stems):
                return cached
        except Exception:
            pass

    result: dict[str, list[float]] = {}
    for wav_path in stems:
        waveform, _ = load_audio(wav_path)
        mono = waveform.abs().amax(dim=0)  # [samples]
        n = mono.numel()
        if n <= 0:
            result[wav_path.stem] = [0.0] * PEAK_BUCKETS
            continue
        step = max(1, n // PEAK_BUCKETS)
        trimmed = mono[: step * PEAK_BUCKETS]
        if trimmed.numel() < step * PEAK_BUCKETS:
            # Short audio fallback
            indices = torch.linspace(0, n - 1, PEAK_BUCKETS).long()
            buckets = mono[indices]
        else:
            buckets = trimmed.view(PEAK_BUCKETS, step).amax(dim=1)
        max_val = float(buckets.max().item())
        if max_val > 1e-6:
            # Keep relative dynamics somewhat preserved while ensuring clear visibility
            scale = max(max_val, 0.35)
            buckets = (buckets / scale).clamp(0.0, 1.0)
        result[wav_path.stem] = [round(float(v), 4) for v in buckets.tolist()]

    try:
        peaks_path.write_text(json.dumps(result), encoding="utf-8")
    except Exception:
        pass
    return result


def _ensure_preview_mp3(track_dir: Path, stem: str) -> Path:
    wav_path = track_dir / f"{stem}.wav"
    if not wav_path.is_file():
        raise HTTPException(status_code=404, detail=f"Stem '{stem}' not found")
    preview_dir = track_dir / ".previews"
    preview_dir.mkdir(exist_ok=True)
    mp3_path = preview_dir / f"{stem}.mp3"
    if mp3_path.is_file() and mp3_path.stat().st_mtime >= wav_path.stat().st_mtime:
        return mp3_path

    tmp_path = preview_dir / f"{stem}.{uuid.uuid4().hex[:8]}.mp3"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(wav_path),
            "-c:a",
            "libmp3lame",
            "-b:a",
            "192k",
            str(tmp_path),
        ],
        check=True,
    )
    os.replace(tmp_path, mp3_path)
    return mp3_path


def _get_or_load_separator(model: str, quality: str) -> StemSeparator:
    global _CACHED_SEPARATOR_KEY, _CACHED_SEPARATOR
    key = (model, quality)
    if _CACHED_SEPARATOR is not None and _CACHED_SEPARATOR_KEY == key:
        return _CACHED_SEPARATOR

    # Release old model VRAM before loading another
    if _CACHED_SEPARATOR is not None:
        _CACHED_SEPARATOR = None
        _CACHED_SEPARATOR_KEY = None
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    sep = StemSeparator.from_pretrained(
        model,
        quality=quality,
        weights_dir=WEIGHTS_DIR,
    )
    _CACHED_SEPARATOR = sep
    _CACHED_SEPARATOR_KEY = key
    return sep


def _separate_with_progress(
    separator: StemSeparator,
    waveform: torch.Tensor,
    sample_rate: int,
    on_progress: Any,
) -> dict[str, torch.Tensor]:
    """Wraps separator._separate_chunk to report chunk-level progress."""
    # Estimate total chunks matching StemSeparator._separate_song
    resampled_len = int(round(waveform.shape[-1] * SAMPLE_RATE / sample_rate))
    hop = CHUNK_LENGTH // separator.overlap
    margin = CHUNK_LENGTH - hop
    padding = margin if separator.extend_edges and resampled_len > 2 * margin else 0
    if separator.extend_edges:
        total_chunks = len(range(0, padding + resampled_len, hop))
    else:
        last = max(0, resampled_len - CHUNK_LENGTH)
        total_chunks = len(range(0, last, hop)) + 1
    total_chunks = max(1, total_chunks)

    orig_chunk = separator._separate_chunk
    done_chunks = 0

    def tracked_chunk(chunk: torch.Tensor) -> torch.Tensor:
        nonlocal done_chunks
        out = orig_chunk(chunk)
        done_chunks += 1
        on_progress(done_chunks, total_chunks)
        return out

    separator._separate_chunk = tracked_chunk  # type: ignore[method-assign]
    try:
        return separator.separate(waveform, sample_rate)
    finally:
        separator._separate_chunk = orig_chunk  # type: ignore[method-assign]


def _run_separation_job(job_id: str, uploaded_path: Path) -> None:
    with JOBS_LOCK:
        job = JOBS[job_id]

    wav_input: Path | None = None
    try:
        with GPU_LOCK:
            job.status = "converting"
            job.stage = "Decoding & preparing audio..."
            job.progress = 0.04

            if uploaded_path.suffix.lower() == ".wav":
                wav_input = uploaded_path
            else:
                wav_input = uploaded_path.with_suffix(".converted.wav")
                subprocess.run(
                    [
                        "ffmpeg",
                        "-y",
                        "-v",
                        "error",
                        "-i",
                        str(uploaded_path),
                        "-c:a",
                        "pcm_f32le",
                        str(wav_input),
                    ],
                    check=True,
                )

            job.status = "loading_model"
            job.stage = f"Loading {job.model} ({job.quality}) on GPU..."
            job.progress = 0.08

            separator = _get_or_load_separator(job.model, job.quality)

            job.status = "separating"
            job.stage = "Separating stems..."
            job.progress = 0.12

            waveform, sample_rate = load_audio(wav_input)

            def on_chunk(done: int, total: int) -> None:
                frac = min(1.0, done / total)
                job.progress = 0.12 + frac * 0.78
                job.stage = f"Separating stems ({done}/{total} chunks)..."

            stems = _separate_with_progress(separator, waveform, sample_rate, on_chunk)

            job.status = "saving"
            job.stage = "Writing 32-bit WAV stems & generating previews..."
            job.progress = 0.92

            out_dir = SEPARATED_DIR / job.track_id
            out_dir.mkdir(parents=True, exist_ok=True)
            for stem_name, tensor in stems.items():
                save_wav(out_dir / f"{stem_name}.wav", tensor, sample_rate)

            duration = waveform.shape[-1] / float(sample_rate)
            meta = {
                "original_name": Path(job.filename).stem,
                "model": job.model,
                "quality": job.quality,
                "duration": duration,
                "sample_rate": sample_rate,
                "channels": int(waveform.shape[0]),
            }
            (out_dir / ".meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

            # Pre-compute peaks & MP3 previews so the studio loads instantly
            _compute_peaks(out_dir)
            for stem_name in stems:
                _ensure_preview_mp3(out_dir, stem_name)

            job.status = "done"
            job.stage = "Separation complete!"
            job.progress = 1.0
            job.finished_at = time.time()
    except Exception as exc:
        job.status = "error"
        job.stage = f"Error: {exc}"
        job.error = str(exc)
        job.finished_at = time.time()
    finally:
        # Clean up temporary upload files
        try:
            if wav_input and wav_input != uploaded_path and wav_input.exists():
                wav_input.unlink()
            if uploaded_path.exists():
                uploaded_path.unlink()
        except Exception:
            pass


@app.get("/api/info")
def api_info() -> dict[str, Any]:
    cuda_ok = torch.cuda.is_available()
    device_name = torch.cuda.get_device_name(0) if cuda_ok else "CPU"
    downloaded = []
    for model_name, spec in MODELS.items():
        needed = [spec.encoder_weights, *spec.separator_weights.values()]
        if all((WEIGHTS_DIR / w).is_file() for w in needed):
            downloaded.append(model_name)

    return {
        "cuda_available": cuda_ok,
        "device_name": device_name,
        "models": [
            {
                "id": name,
                "stems": list(spec.stems),
                "default_quality": spec.default_quality,
                "downloaded": name in downloaded,
            }
            for name, spec in MODELS.items()
        ],
        "qualities": list(QUALITY.keys()),
    }


@app.get("/api/tracks")
def api_tracks() -> list[dict[str, Any]]:
    tracks: list[dict[str, Any]] = []
    if SEPARATED_DIR.is_dir():
        for entry in SEPARATED_DIR.iterdir():
            if entry.is_dir() and not entry.name.startswith("."):
                info = _get_track_info(entry)
                if info:
                    tracks.append(info)
    tracks.sort(key=lambda t: t["updated_at"], reverse=True)
    return tracks


@app.get("/api/tracks/{track_id}/peaks")
def api_track_peaks(track_id: str) -> dict[str, list[float]]:
    track_dir = _resolve_track_dir(track_id)
    return _compute_peaks(track_dir)


@app.get("/api/tracks/{track_id}/preview/{stem}")
def api_track_preview(track_id: str, stem: str) -> FileResponse:
    track_dir = _resolve_track_dir(track_id)
    mp3_path = _ensure_preview_mp3(track_dir, stem)
    return FileResponse(mp3_path, media_type="audio/mpeg", filename=f"{track_id}_{stem}.mp3")


@app.get("/api/tracks/{track_id}/stems/{stem}.wav")
def api_download_stem(track_id: str, stem: str) -> FileResponse:
    track_dir = _resolve_track_dir(track_id)
    wav_path = track_dir / f"{stem}.wav"
    if not wav_path.is_file():
        raise HTTPException(status_code=404, detail="Stem not found")
    return FileResponse(
        wav_path,
        media_type="audio/wav",
        filename=f"{track_id}_{stem}.wav",
    )


@app.get("/api/tracks/{track_id}/download-all")
def api_download_all(track_id: str) -> StreamingResponse:
    track_dir = _resolve_track_dir(track_id)
    stems = _list_stem_files(track_dir)
    if not stems:
        raise HTTPException(status_code=404, detail="No stems found")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as zf:
        for wav in stems:
            zf.write(wav, arcname=f"{track_id}/{wav.name}")
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{track_id}_stems.zip"'},
    )


class StemMixSetting(BaseModel):
    gain: float = 1.0
    muted: bool = False
    pan: float = 0.0  # -1.0 (L) to +1.0 (R)


class ExportMixRequest(BaseModel):
    stems: dict[str, StemMixSetting]
    format: str = "wav"  # wav | mp3
    master_gain: float = 1.0


@app.post("/api/tracks/{track_id}/export")
def api_export_mix(track_id: str, req: ExportMixRequest) -> FileResponse:
    track_dir = _resolve_track_dir(track_id)
    fmt = req.format.lower()
    if fmt not in ("wav", "mp3"):
        raise HTTPException(status_code=400, detail="Unsupported format")

    active: list[tuple[Path, StemMixSetting]] = []
    for wav in _list_stem_files(track_dir):
        cfg = req.stems.get(wav.stem, StemMixSetting())
        if not cfg.muted and cfg.gain > 1e-4:
            active.append((wav, cfg))

    if not active:
        raise HTTPException(status_code=400, detail="At least one unmuted stem is required")

    # Mix in float32 using PyTorch for exact parity with Web Audio gain/pan
    mixed: torch.Tensor | None = None
    sample_rate = 44100
    for wav, cfg in active:
        wf, sr = load_audio(wav)
        sample_rate = sr
        if wf.shape[0] == 1:
            wf = wf.expand(2, -1).clone()
        # Equal-power pan law
        pan = max(-1.0, min(1.0, float(cfg.pan)))
        left_gain = float(cfg.gain) * min(1.0, 1.0 - pan)
        right_gain = float(cfg.gain) * min(1.0, 1.0 + pan)
        wf[0] *= left_gain
        wf[1] *= right_gain
        if mixed is None:
            mixed = wf
        else:
            min_len = min(mixed.shape[1], wf.shape[1])
            mixed[:, :min_len] += wf[:, :min_len]

    assert mixed is not None
    mixed *= float(req.master_gain)
    # Soft clip safety if user boosted gains > 1.0
    peak = float(mixed.abs().max().item())
    if peak > 0.99:
        mixed = mixed / peak * 0.99

    tmp_dir = Path(tempfile.mkdtemp(prefix="stem_fission_export_"))
    wav_out = tmp_dir / f"{track_id}_custom_mix.wav"
    save_wav(wav_out, mixed, sample_rate)

    if fmt == "wav":
        return FileResponse(
            wav_out,
            media_type="audio/wav",
            filename=f"{track_id}_custom_mix.wav",
        )

    mp3_out = tmp_dir / f"{track_id}_custom_mix.mp3"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(wav_out),
            "-c:a",
            "libmp3lame",
            "-b:a",
            "320k",
            str(mp3_out),
        ],
        check=True,
    )
    return FileResponse(
        mp3_out,
        media_type="audio/mpeg",
        filename=f"{track_id}_custom_mix.mp3",
    )


@app.delete("/api/tracks/{track_id}")
def api_delete_track(track_id: str) -> dict[str, str]:
    track_dir = _resolve_track_dir(track_id)
    shutil.rmtree(track_dir)
    return {"status": "deleted", "track_id": track_id}


@app.post("/api/separate")
async def api_separate(
    file: UploadFile = File(...),
    model: str = Form("v1-Large"),
    quality: str = Form("highest"),
) -> JSONResponse:
    if model not in MODELS:
        raise HTTPException(status_code=400, detail=f"Unknown model: {model}")
    if quality not in QUALITY:
        raise HTTPException(status_code=400, detail=f"Unknown quality: {quality}")
    if not file.filename:
        raise HTTPException(status_code=400, detail="Missing filename")

    job_id = uuid.uuid4().hex[:12]
    track_id = _unique_track_id(_safe_track_id(file.filename))
    ext = Path(file.filename).suffix.lower() or ".audio"
    upload_path = UPLOAD_DIR / f"{job_id}_{track_id}{ext}"

    with upload_path.open("wb") as out:
        while chunk := await file.read(1024 * 1024):
            out.write(chunk)

    job = SeparationJob(
        job_id=job_id,
        filename=file.filename,
        track_id=track_id,
        model=model,
        quality=quality,
    )
    with JOBS_LOCK:
        JOBS[job_id] = job

    thread = threading.Thread(
        target=_run_separation_job,
        args=(job_id, upload_path),
        daemon=True,
    )
    thread.start()
    return JSONResponse(job.to_dict())


@app.get("/api/jobs/{job_id}")
def api_job_status(job_id: str) -> dict[str, Any]:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return job.to_dict()


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")
