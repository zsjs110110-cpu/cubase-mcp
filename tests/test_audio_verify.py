from __future__ import annotations

import numpy as np
import soundfile as sf

from cubase_mcp.audio.verify import (
    analyze_audio,
    build_ab_comparisons,
    generate_synthetic_test_tone,
    measure_gain_envelope_db,
)


def test_bit_exact_pcm24_sum_pass_and_fail(tmp_path):
    fs = 44100
    n = fs * 2
    rng = np.random.default_rng(42)
    s1 = (0.1 * rng.standard_normal(n)).astype(np.float64)
    s2 = (0.08 * rng.standard_normal(n)).astype(np.float64)
    p1 = tmp_path / "stem1.wav"
    p2 = tmp_path / "stem2.wav"
    sf.write(p1, np.column_stack([s1, s1]), fs, subtype="PCM_24")
    sf.write(p2, np.column_stack([s2, s2]), fs, subtype="PCM_24")

    # Build exact integer sum
    a1, _ = sf.read(p1, dtype="int32", always_2d=True)
    a2, _ = sf.read(p2, dtype="int32", always_2d=True)
    exact_sum = ((a1 // 256) + (a2 // 256)) * 256
    p_exact = tmp_path / "mix_exact.wav"
    sf.write(p_exact, exact_sum, fs, subtype="PCM_24")

    rep_ok = analyze_audio(p_exact, stem_paths=[p1, p2], lag_timestamps_sec=[0.2])
    assert rep_ok["decodable"] is True
    assert rep_ok["bit_exact_match"] is True
    assert rep_ok["max_int_residual"] == 0
    assert rep_ok["clipping_samples"] == 0
    assert rep_ok["lag_checks"][0]["lag_samples"] == 0

    # Introduce 1 LSB residual
    bad_sum = exact_sum.copy()
    bad_sum[100, 0] += 256
    p_bad = tmp_path / "mix_bad.wav"
    sf.write(p_bad, bad_sum, fs, subtype="PCM_24")
    rep_bad = analyze_audio(p_bad, stem_paths=[p1, p2], lag_timestamps_sec=[0.2])
    assert rep_bad["bit_exact_match"] is False
    assert rep_bad["max_int_residual"] == 1


def test_ab_comparison_and_gain_envelope(tmp_path):
    src = tmp_path / "tone.wav"
    ren = tmp_path / "tone_lifted.wav"
    generate_synthetic_test_tone(src, duration_sec=3.0, freq_hz=440.0, amplitude_dbfs=-18.0)
    data, fs = sf.read(src, dtype="float64", always_2d=True)
    gain = np.ones((len(data), 1))
    gain[fs : 2 * fs] = 10.0 ** (3.0 / 20.0)
    sf.write(ren, data * gain, fs, subtype="PCM_24")

    ts, gd = measure_gain_envelope_db(ren, src, window_ms=20.0, hop_ms=10.0)
    mid_mask = (ts > 1.1) & (ts < 1.9)
    assert abs(float(np.median(gd[mid_mask])) - 3.0) < 0.02

    ab = build_ab_comparisons(src, ren, tmp_path / "ab", [(0.5, 2.5)])
    assert ab["stitched_path"] is not None
    assert len(ab["segments"]) == 1
    assert abs(ab["segments"][0]["gain_a_db"] - ab["segments"][0]["gain_b_db"]) > 0.5
