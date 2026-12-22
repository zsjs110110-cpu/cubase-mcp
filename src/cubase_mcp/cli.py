"""JSON CLI exposing Python audio verification, AB comparison, tone generation,
automation math planning, and read-only source hash checks to the Node.js MCP server.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from cubase_mcp.audio.verify import (
    analyze_audio,
    build_ab_comparisons,
    generate_synthetic_test_tone,
    measure_gain_envelope_db,
    sha256_file,
)
from cubase_mcp.domain.automation_math import Point, plan_automation_edit
from cubase_mcp.domain.dawproject import parse_dawproject


def _emit(obj: dict) -> int:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="cubase-mcp-cli")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_ver = sub.add_parser("audio-verify")
    p_ver.add_argument("--path", required=True)
    p_ver.add_argument("--reference")
    p_ver.add_argument("--stems", nargs="*")
    p_ver.add_argument("--lags", nargs="*", type=float)

    p_ab = sub.add_parser("ab-compare")
    p_ab.add_argument("--reference", required=True)
    p_ab.add_argument("--candidate", required=True)
    p_ab.add_argument("--out-dir", required=True)
    p_ab.add_argument("--segments", required=True, help="JSON list of [start_sec, end_sec]")
    p_ab.add_argument("--label-a", default="A_reference")
    p_ab.add_argument("--label-b", default="B_candidate")

    p_tone = sub.add_parser("gen-tone")
    p_tone.add_argument("--path", required=True)
    p_tone.add_argument("--duration-sec", type=float, default=20.0)
    p_tone.add_argument("--freq-hz", type=float, default=440.0)
    p_tone.add_argument("--amplitude-dbfs", type=float, default=-18.0)
    p_tone.add_argument("--sample-rate-hz", type=int, default=44100)

    p_env = sub.add_parser("measure-envelope")
    p_env.add_argument("--rendered", required=True)
    p_env.add_argument("--source", required=True)
    p_env.add_argument("--window-ms", type=float, default=20.0)
    p_env.add_argument("--hop-ms", type=float, default=5.0)
    p_env.add_argument("--regions", help="Optional JSON list of {name, start_sec, end_sec, expected_db}")

    p_auto = sub.add_parser("plan-automation")
    p_auto.add_argument("--payload-json", required=True)

    p_hash = sub.add_parser("verify-hashes")
    p_hash.add_argument("--baseline", required=True)

    p_dp = sub.add_parser("parse-dawproject")
    p_dp.add_argument("--path", required=True)

    args = parser.parse_args(argv)

    if args.cmd == "audio-verify":
        stems = [Path(s) for s in args.stems] if args.stems else None
        ref = Path(args.reference) if args.reference else None
        rep = analyze_audio(Path(args.path), reference_path=ref, stem_paths=stems, lag_timestamps_sec=args.lags)
        return _emit(rep)

    if args.cmd == "ab-compare":
        segs = [tuple(map(float, pair)) for pair in json.loads(args.segments)]
        rep = build_ab_comparisons(
            Path(args.reference),
            Path(args.candidate),
            Path(args.out_dir),
            segs,
            order_labels=(args.label_a, args.label_b),
        )
        return _emit(rep)

    if args.cmd == "gen-tone":
        rep = generate_synthetic_test_tone(
            Path(args.path),
            duration_sec=args.duration_sec,
            freq_hz=args.freq_hz,
            amplitude_dbfs=args.amplitude_dbfs,
            sample_rate_hz=args.sample_rate_hz,
        )
        return _emit(rep)

    if args.cmd == "measure-envelope":
        import numpy as np

        ts, gd = measure_gain_envelope_db(
            Path(args.rendered),
            Path(args.source),
            window_ms=args.window_ms,
            hop_ms=args.hop_ms,
        )
        out: dict = {
            "window_ms": args.window_ms,
            "hop_ms": args.hop_ms,
            "samples": int(len(ts)),
            "regions": [],
        }
        if args.regions:
            regs = json.loads(args.regions)
            for r in regs:
                mask = (ts >= float(r["start_sec"])) & (ts <= float(r["end_sec"]))
                if mask.any():
                    vals = gd[mask]
                    med = float(np.median(vals))
                    mx_err = None
                    med_err = None
                    if "expected_db" in r and r["expected_db"] is not None:
                        exp = float(r["expected_db"])
                        med_err = round(med - exp, 4)
                        mx_err = round(float(np.max(np.abs(vals - exp))), 4)
                    out["regions"].append({
                        "name": r.get("name", ""),
                        "start_sec": r["start_sec"],
                        "end_sec": r["end_sec"],
                        "expected_db": r.get("expected_db"),
                        "measured_median_db": round(med, 4),
                        "measured_min_db": round(float(np.min(vals)), 4),
                        "measured_max_db": round(float(np.max(vals)), 4),
                        "median_error_db": med_err,
                        "max_abs_error_db": mx_err,
                    })
        else:
            out["times_sec"] = [round(float(t), 4) for t in ts[::4]]
            out["gains_db"] = [round(float(g), 4) for g in gd[::4]]
        return _emit(out)

    if args.cmd == "plan-automation":
        payload = json.loads(args.payload_json)
        existing = [
            Point(float(p["time_sec"]), float(p["value_db"]), p.get("source", "existing"))
            for p in payload.get("existing_points", [])
        ]
        plan = plan_automation_edit(
            existing,
            mode=payload["mode"],
            start_sec=float(payload["start_sec"]),
            end_sec=float(payload["end_sec"]),
            delta_db=payload.get("delta_db"),
            target_db=payload.get("target_db"),
            fade_in_sec=float(payload.get("fade_in_sec", 0.0)),
            fade_out_sec=float(payload.get("fade_out_sec", 0.0)),
            preserve_existing=bool(payload.get("preserve_existing", True)),
            default_db=float(payload.get("default_db", 0.0)),
            duration_sec=payload.get("duration_sec"),
        )
        return _emit(plan)

    if args.cmd == "verify-hashes":
        baseline = json.loads(Path(args.baseline).read_text(encoding="utf-8-sig"))
        checks = []
        all_ok = True
        for f in baseline.get("files", []):
            p = Path(f["path"])
            exists = p.exists()
            actual = sha256_file(p) if exists else None
            ok = exists and actual == f["sha256"]
            if not ok:
                all_ok = False
            checks.append({
                "role": f.get("role"),
                "path": str(p),
                "expected_sha256": f["sha256"],
                "actual_sha256": actual,
                "size": p.stat().st_size if exists else None,
                "match": ok,
            })
        return _emit({"all_match": all_ok, "checked_count": len(checks), "checks": checks})

    if args.cmd == "parse-dawproject":
        return _emit(parse_dawproject(Path(args.path)))

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
