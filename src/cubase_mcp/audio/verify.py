"""Audio analysis, bit-exact PCM sum verification, LUFS/dBTP, lag checks, and A/B clip builder.

Generalizes verification logic cleanly without hardcoded project paths or auto-normalization.
"""

from __future__ import annotations

import hashlib
import math
from pathlib import Path
from typing import Any

import numpy as np
import pyloudnorm as pyln
import soundfile as sf
from scipy import signal as ss


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def db(x: float | np.ndarray) -> float | np.ndarray:
    arr = np.maximum(1e-12, np.abs(x))
    res = 20.0 * np.log10(arr)
    return float(res) if np.ndim(res) == 0 else res


def lin(db_val: float) -> float:
    return float(10.0 ** (db_val / 20.0))


def rms(x: np.ndarray) -> float:
    if x.size == 0:
        return 0.0
    return float(np.sqrt(np.mean(np.square(x.astype(np.float64)))))


def subtype_bit_depth(subtype: str) -> int | None:
    mapping = {
        "PCM_16": 16,
        "PCM_24": 24,
        "PCM_32": 32,
        "FLOAT": 32,
        "DOUBLE": 64,
    }
    return mapping.get(subtype)


def read_audio_float(path: Path) -> tuple[np.ndarray, int]:
    data, fs = sf.read(str(path), dtype="float64", always_2d=True)
    return data, int(fs)


def read_audio_pcm24_int(path: Path) -> tuple[np.ndarray, int]:
    info = sf.info(str(path))
    if info.subtype != "PCM_24":
        raise ValueError(f"Expected PCM_24 WAV for exact integer comparison, got {info.subtype}: {path}")
    data, fs = sf.read(str(path), dtype="int32", always_2d=True)
    # soundfile left-aligns 24-bit PCM samples into 32-bit signed integers
    return data // 256, int(fs)


def integrated_lufs(audio: np.ndarray, fs: int) -> float | None:
    if audio.shape[0] < int(0.4 * fs):
        return None
    try:
        meter = pyln.Meter(fs)
        val = float(meter.integrated_loudness(audio.astype(np.float64)))
        if math.isfinite(val):
            return val
        return None
    except Exception:
        return None


def true_peak_dbtp(audio: np.ndarray, fs: int) -> float:
    """4x Kaiser-windowed polyphase oversampled True Peak estimate in dBTP."""
    if audio.size == 0:
        return -120.0
    peak_lin = 0.0
    chunk = max(fs, 441000)
    pad = 128
    n = audio.shape[0]
    for start in range(0, n, chunk):
        end = min(n, start + chunk)
        lo = max(0, start - pad)
        hi = min(n, end + pad)
        seg = audio[lo:hi].astype(np.float64)
        up = ss.resample_poly(seg, up=4, down=1, axis=0, window=("kaiser", 8.0))
        sl_lo = (start - lo) * 4
        sl_hi = sl_lo + (end - start) * 4
        seg_peak = float(np.max(np.abs(up[sl_lo:sl_hi])))
        if seg_peak > peak_lin:
            peak_lin = seg_peak
    return float(db(peak_lin))


def measure_lag_samples(ref: np.ndarray, cand: np.ndarray, fs: int, at_sec: float, window_sec: float = 1.0, max_search_samples: int = 44100) -> dict[str, Any]:
    i = int(round(at_sec * fs))
    win = int(round(window_sec * fs))
    if i < 0 or i + win > ref.shape[0]:
        return {"at_sec": at_sec, "skipped": True, "reason": "window outside reference bounds"}
    lo = max(0, i - max_search_samples)
    hi = min(cand.shape[0], i + win + max_search_samples)
    if hi - lo < win:
        return {"at_sec": at_sec, "skipped": True, "reason": "window outside candidate bounds"}
    r_mono = ref[i : i + win].mean(axis=1)
    c_mono = cand[lo:hi].mean(axis=1)
    if rms(r_mono) < 1e-6 or rms(c_mono) < 1e-6:
        return {"at_sec": at_sec, "skipped": True, "reason": "near-silent window"}
    corr = ss.correlate(c_mono, r_mono, mode="valid")
    best_idx = int(np.argmax(corr))
    lag = (lo + best_idx) - i
    aligned = cand[i + lag : i + lag + win]
    diff_rms = float(db(rms(aligned - ref[i : i + win])))
    return {
        "at_sec": at_sec,
        "lag_samples": lag,
        "lag_ms": round(lag * 1000.0 / fs, 4),
        "aligned_diff_rms_dbfs": round(diff_rms, 3),
    }


def analyze_audio(
    path: Path,
    reference_path: Path | None = None,
    stem_paths: list[Path] | None = None,
    lag_timestamps_sec: list[float] | None = None,
) -> dict[str, Any]:
    """Inspect a WAV file and optionally compare to a reference or integer PCM sum of stems."""
    p = Path(path)
    if not p.exists():
        return {"path": str(p), "exists": False, "decodable": False, "notes": ["file does not exist"]}
    try:
        info = sf.info(str(p))
        audio, fs = read_audio_float(p)
    except Exception as exc:
        return {"path": str(p), "exists": True, "decodable": False, "notes": [f"decode failed: {exc}"]}

    sample_peak_lin = float(np.max(np.abs(audio))) if audio.size else 0.0
    clipping_samples = int(np.count_nonzero(np.abs(audio) >= 0.999999))
    lr_corr: float | None = None
    if audio.shape[1] >= 2:
        l_std = float(np.std(audio[:, 0]))
        r_std = float(np.std(audio[:, 1]))
        if l_std > 1e-9 and r_std > 1e-9:
            lr_corr = round(float(np.corrcoef(audio[:, 0], audio[:, 1])[0, 1]), 6)

    active = np.flatnonzero(np.max(np.abs(audio), axis=1) > 1e-5)
    tail_end_sec = round(float(active[-1] / fs), 4) if active.size else 0.0
    lufs = integrated_lufs(audio, fs)
    tp_db = true_peak_dbtp(audio, fs)

    report: dict[str, Any] = {
        "path": str(p),
        "exists": True,
        "decodable": True,
        "sha256": sha256_file(p),
        "sample_rate_hz": int(info.samplerate),
        "channels": int(info.channels),
        "bit_depth": subtype_bit_depth(info.subtype),
        "subtype": info.subtype,
        "frame_count_samples": int(info.frames),
        "duration_sec": round(float(info.duration), 6),
        "integrated_lufs": round(lufs, 3) if lufs is not None else None,
        "true_peak_dbtp": round(tp_db, 3),
        "sample_peak_dbfs": round(float(db(sample_peak_lin)), 3),
        "clipping_samples": clipping_samples,
        "rms_dbfs": round(float(db(rms(audio))), 3),
        "lr_correlation": lr_corr,
        "tail_end_sec": tail_end_sec,
        "bit_exact_match": None,
        "max_abs_residual": None,
        "max_int_residual": None,
        "rms_diff_dbfs": None,
        "lag_checks": [],
        "notes": [],
    }

    if stem_paths:
        stems_int: list[np.ndarray] = []
        stem_fs_set: set[int] = set()
        shapes: set[tuple[int, ...]] = set()
        for sp in stem_paths:
            arr_i, s_fs = read_audio_pcm24_int(Path(sp))
            stems_int.append(arr_i)
            stem_fs_set.add(s_fs)
            shapes.add(arr_i.shape)
        if len(stem_fs_set) != 1 or fs not in stem_fs_set:
            report["notes"].append(f"sample rate mismatch: export={fs}, stems={sorted(stem_fs_set)}")
        elif len(shapes) != 1:
            report["notes"].append(f"stem shape mismatch: {sorted(shapes)}")
        else:
            ref_sum = np.zeros(stems_int[0].shape, dtype=np.int64)
            for arr_i in stems_int:
                ref_sum += arr_i.astype(np.int64)
            cand_int, _ = read_audio_pcm24_int(p)
            if cand_int.shape != ref_sum.shape:
                report["bit_exact_match"] = False
                report["notes"].append(f"frame count mismatch: export={cand_int.shape}, stem_sum={ref_sum.shape}")
                n = min(cand_int.shape[0], ref_sum.shape[0])
                diff_i = cand_int[:n].astype(np.int64) - ref_sum[:n]
                report["max_int_residual"] = int(np.max(np.abs(diff_i))) if n else None
                ref_f = ref_sum.astype(np.float64) / (2**23)
                cand_f = cand_int.astype(np.float64) / (2**23)
                report["rms_diff_dbfs"] = round(float(db(rms(cand_f[:n] - ref_f[:n]))), 3) if n else None
                ts = lag_timestamps_sec or [1.0, ref_f.shape[0] / (2.0 * fs), max(1.0, ref_f.shape[0] / fs - 5.0)]
                report["lag_checks"] = [measure_lag_samples(ref_f, cand_f, fs, t) for t in ts]
            else:
                diff_i = cand_int.astype(np.int64) - ref_sum
                max_i = int(np.max(np.abs(diff_i)))
                exact = max_i == 0
                report["bit_exact_match"] = exact
                report["max_int_residual"] = max_i
                report["max_abs_residual"] = float(max_i / (2**23))
                report["rms_diff_dbfs"] = -120.0 if exact else round(float(db(rms(diff_i.astype(np.float64) / (2**23)))), 3)
                ref_f = ref_sum.astype(np.float64) / (2**23)
                ts = lag_timestamps_sec or [1.0, ref_f.shape[0] / (2.0 * fs), max(1.0, ref_f.shape[0] / fs - 5.0)]
                report["lag_checks"] = [measure_lag_samples(ref_f, audio, fs, t) for t in ts]
                if exact:
                    report["notes"].append("bit-exact 24-bit integer PCM match against sum of stems")

    elif reference_path is not None:
        ref_p = Path(reference_path)
        ref_audio, ref_fs = read_audio_float(ref_p)
        if ref_fs != fs:
            report["notes"].append(f"sample rate mismatch: export={fs}, reference={ref_fs}")
        else:
            n = min(audio.shape[0], ref_audio.shape[0])
            ch = min(audio.shape[1], ref_audio.shape[1])
            diff = audio[:n, :ch] - ref_audio[:n, :ch]
            report["max_abs_residual"] = round(float(np.max(np.abs(diff))), 8) if n else None
            report["rms_diff_dbfs"] = round(float(db(rms(diff))), 3) if n else None
            ref_lufs = integrated_lufs(ref_audio, ref_fs)
            if lufs is not None and ref_lufs is not None:
                report["reference_lufs"] = round(ref_lufs, 3)
                report["delta_lufs"] = round(lufs - ref_lufs, 3)
            if audio.shape[0] != ref_audio.shape[0]:
                report["notes"].append(f"length mismatch: export={audio.shape[0]}, ref={ref_audio.shape[0]}")
            ts = lag_timestamps_sec or [1.0, ref_audio.shape[0] / (2.0 * fs), max(1.0, ref_audio.shape[0] / fs - 5.0)]
            report["lag_checks"] = [measure_lag_samples(ref_audio[:, :ch], audio[:, :ch], fs, t) for t in ts]

    return report


def _fade_edges(x: np.ndarray, fs: int, fade_in_ms: float = 30.0, fade_out_ms: float = 80.0) -> np.ndarray:
    y = x.copy()
    n_in = min(y.shape[0] // 2, int(round(fs * fade_in_ms / 1000.0)))
    n_out = min(y.shape[0] // 2, int(round(fs * fade_out_ms / 1000.0)))
    if n_in > 0:
        w = np.sin(np.linspace(0.0, math.pi / 2.0, n_in)) ** 2
        y[:n_in] *= w[:, None]
    if n_out > 0:
        w = np.sin(np.linspace(0.0, math.pi / 2.0, n_out)) ** 2
        y[-n_out:] *= w[::-1, None]
    return y


def build_ab_comparisons(
    reference_wav: Path,
    candidate_wav: Path,
    out_dir: Path,
    segments: list[tuple[float, float]],
    gap_sec: float = 0.28,
    stitch_gap_sec: float = 0.62,
    order_labels: tuple[str, str] = ("A_reference", "B_candidate"),
) -> dict[str, Any]:
    """Build LUFS-matched A/B comparison clips and a stitched full comparison WAV."""
    out_dir.mkdir(parents=True, exist_ok=True)
    ref, ref_fs = read_audio_float(reference_wav)
    cand, cand_fs = read_audio_float(candidate_wav)
    if ref_fs != cand_fs:
        raise ValueError(f"Sample rate mismatch: ref={ref_fs}, cand={cand_fs}")
    fs = ref_fs

    results = []
    stitched: list[np.ndarray] = []
    for idx, (start_s, end_s) in enumerate(segments):
        s_i = max(0, int(round(start_s * fs)))
        e_i = min(min(ref.shape[0], cand.shape[0]), int(round(end_s * fs)))
        if e_i <= s_i + int(0.4 * fs):
            results.append({"index": idx, "start_sec": start_s, "end_sec": end_s, "skipped": True})
            continue
        clip_a = _fade_edges(ref[s_i:e_i], fs)
        clip_b = _fade_edges(cand[s_i:e_i], fs)
        lu_a = integrated_lufs(clip_a, fs)
        lu_b = integrated_lufs(clip_b, fs)
        if lu_a is None or lu_b is None:
            results.append({"index": idx, "start_sec": start_s, "end_sec": end_s, "skipped": True, "reason": "lufs unavailable"})
            continue
        target_lu = min(lu_a, lu_b)
        gain_a_db = target_lu - lu_a
        gain_b_db = target_lu - lu_b
        clip_a_m = clip_a * lin(gain_a_db)
        clip_b_m = clip_b * lin(gain_b_db)
        gap = np.zeros((int(round(gap_sec * fs)), 2), dtype=np.float64)
        pair = np.vstack([clip_a_m, gap, clip_b_m])
        pair_path = out_dir / f"ab_{idx:02d}_{int(round(start_s))}s.wav"
        sf.write(str(pair_path), pair, fs, subtype="PCM_24")
        stitched.append(pair)
        lag = measure_lag_samples(ref, cand, fs, start_s, window_sec=min(2.0, end_s - start_s))
        results.append({
            "index": idx,
            "start_sec": start_s,
            "end_sec": end_s,
            "order": list(order_labels),
            "target_lufs": round(target_lu, 3),
            "gain_a_db": round(gain_a_db, 4),
            "gain_b_db": round(gain_b_db, 4),
            "raw_lufs_diff_lu": round(lu_b - lu_a, 4),
            "lag": lag,
            "clip_path": str(pair_path),
        })

    stitched_path: str | None = None
    if stitched:
        inter = np.zeros((int(round(stitch_gap_sec * fs)), 2), dtype=np.float64)
        pieces: list[np.ndarray] = []
        for i, p in enumerate(stitched):
            if i > 0:
                pieces.append(inter)
            pieces.append(p)
        full_ab = np.vstack(pieces)
        sp = out_dir / "AB_all_segments.wav"
        sf.write(str(sp), full_ab, fs, subtype="PCM_24")
        stitched_path = str(sp)

    return {
        "reference": str(reference_wav),
        "candidate": str(candidate_wav),
        "order": list(order_labels),
        "stitched_path": stitched_path,
        "segments": results,
    }


def generate_synthetic_test_tone(
    path: Path,
    duration_sec: float = 20.0,
    freq_hz: float = 440.0,
    amplitude_dbfs: float = -18.0,
    sample_rate_hz: int = 44100,
) -> dict[str, Any]:
    """Generate a constant stereo sine tone WAV for automation precision tests."""
    path.parent.mkdir(parents=True, exist_ok=True)
    n = int(round(duration_sec * sample_rate_hz))
    t = np.arange(n, dtype=np.float64) / sample_rate_hz
    amp = lin(amplitude_dbfs)
    mono = amp * np.sin(2.0 * math.pi * freq_hz * t)
    stereo = np.column_stack([mono, mono])
    sf.write(str(path), stereo, sample_rate_hz, subtype="PCM_24")
    return {
        "path": str(path),
        "duration_sec": duration_sec,
        "freq_hz": freq_hz,
        "amplitude_dbfs": amplitude_dbfs,
        "sample_rate_hz": sample_rate_hz,
        "frame_count_samples": n,
    }


def measure_gain_envelope_db(
    rendered_wav: Path,
    source_wav: Path,
    window_ms: float = 20.0,
    hop_ms: float = 5.0,
) -> tuple[np.ndarray, np.ndarray]:
    """Measure rendered-minus-source RMS gain curve in dB over time."""
    y, fs_y = read_audio_float(rendered_wav)
    x, fs_x = read_audio_float(source_wav)
    if fs_y != fs_x:
        raise ValueError(f"Sample rate mismatch: {fs_y} vs {fs_x}")
    n = min(y.shape[0], x.shape[0])
    win = max(16, int(round(fs_y * window_ms / 1000.0)))
    hop = max(4, int(round(fs_y * hop_ms / 1000.0)))
    times = []
    gains = []
    for s in range(0, n - win + 1, hop):
        rx = rms(x[s : s + win])
        ry = rms(y[s : s + win])
        if rx > 1e-8:
            times.append((s + win / 2.0) / fs_y)
            gains.append(float(db(ry / rx)))
    return np.asarray(times, dtype=np.float64), np.asarray(gains, dtype=np.float64)
