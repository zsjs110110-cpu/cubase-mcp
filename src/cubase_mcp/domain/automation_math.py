"""Pure mathematical planner for Cubase volume automation edits.

Supports:
- Piecewise-linear interpolation of existing curves.
- relative_db edits with preserve_existing=True (exact ramp boundaries, exterior untouched).
- absolute_db flat/ramped edits.
- Conflict detection (duplicate timestamps, overlapping boundary clamps, range violations).
- Minimal diff output for preview & verified writeback.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

EPS_T = 1e-4  # 0.1 ms tolerance for matching point timestamps


@dataclass(frozen=True)
class Point:
    time_sec: float
    value_db: float
    source: str = "existing"


def sort_and_dedupe(points: list[Point], tol_sec: float = EPS_T) -> tuple[list[Point], list[str]]:
    conflicts: list[str] = []
    if not points:
        return [], conflicts
    ordered = sorted(points, key=lambda p: p.time_sec)
    out: list[Point] = [ordered[0]]
    for p in ordered[1:]:
        if abs(p.time_sec - out[-1].time_sec) <= tol_sec:
            conflicts.append(
                f"duplicate timestamp near {p.time_sec:.4f}s ({out[-1].value_db:.2f} vs {p.value_db:.2f} dB)"
            )
            # Keep the later point when identical time occurs (step transition)
            out[-1] = p
        else:
            out.append(p)
    return out, conflicts


def eval_curve(points: list[Point], t_sec: float, default_db: float = 0.0) -> float:
    if not points:
        return default_db
    if t_sec <= points[0].time_sec:
        return points[0].value_db
    if t_sec >= points[-1].time_sec:
        return points[-1].value_db
    for a, b in zip(points[:-1], points[1:]):
        if a.time_sec <= t_sec <= b.time_sec:
            span = b.time_sec - a.time_sec
            if span <= EPS_T:
                return b.value_db
            alpha = (t_sec - a.time_sec) / span
            return a.value_db + alpha * (b.value_db - a.value_db)
    return default_db


def _round_pt(p: Point) -> Point:
    return Point(round(p.time_sec, 4), round(p.value_db, 3), p.source)


def plan_automation_edit(
    existing_points: list[Point],
    *,
    mode: Literal["relative_db", "absolute_db"],
    start_sec: float,
    end_sec: float,
    delta_db: float | None = None,
    target_db: float | None = None,
    fade_in_sec: float = 0.0,
    fade_out_sec: float = 0.0,
    preserve_existing: bool = True,
    default_db: float = 0.0,
    min_db: float = -120.0,
    max_db: float = 6.02,
    duration_sec: float | None = None,
) -> dict[str, Any]:
    """Compute new automation points and detailed diff without touching Cubase."""
    conflicts: list[str] = []
    if end_sec <= start_sec:
        raise ValueError(f"end_sec ({end_sec}) must be greater than start_sec ({start_sec})")
    if fade_in_sec < 0 or fade_out_sec < 0:
        raise ValueError("fade_in_sec and fade_out_sec must be non-negative")
    if mode == "relative_db" and delta_db is None:
        raise ValueError("delta_db is required when mode='relative_db'")
    if mode == "absolute_db" and target_db is None:
        raise ValueError("target_db is required when mode='absolute_db'")

    cleaned, dup_conflicts = sort_and_dedupe(existing_points)
    conflicts.extend(dup_conflicts)

    ramp_start = max(0.0, start_sec - fade_in_sec)
    if start_sec - fade_in_sec < 0.0:
        conflicts.append(f"fade_in clamped at 0.0s (requested {start_sec - fade_in_sec:.4f}s)")
    ramp_end = end_sec + fade_out_sec
    if duration_sec is not None and ramp_end > duration_sec:
        conflicts.append(f"fade_out extends past project duration {duration_sec:.3f}s (ramp_end={ramp_end:.3f}s)")

    def _offset_at(t: float) -> float:
        if t < ramp_start - EPS_T or t > ramp_end + EPS_T:
            return 0.0
        if t < start_sec - EPS_T:
            if start_sec - ramp_start <= EPS_T:
                return float(delta_db or 0.0)
            return float(delta_db or 0.0) * max(0.0, (t - ramp_start) / (start_sec - ramp_start))
        if t <= end_sec + EPS_T:
            return float(delta_db or 0.0)
        if ramp_end - end_sec <= EPS_T:
            return 0.0
        return float(delta_db or 0.0) * max(0.0, (ramp_end - t) / (ramp_end - end_sec))

    def _clamp(v: float, t: float) -> float:
        if v > max_db:
            conflicts.append(f"value {v:.2f} dB at {t:.3f}s clamped to max {max_db:.2f} dB")
            return max_db
        if v < min_db:
            conflicts.append(f"value {v:.2f} dB at {t:.3f}s clamped to min {min_db:.2f} dB")
            return min_db
        return v

    # Candidate key timestamps (preserve exact original contour at boundaries)
    boundary_times = [ramp_start, start_sec, end_sec, ramp_end]
    result_map: dict[int, Point] = {}

    def _key(t: float) -> int:
        return int(round(t * 10000.0))

    added: list[dict[str, Any]] = []
    modified: list[dict[str, Any]] = []
    unchanged: list[dict[str, Any]] = []
    removed: list[dict[str, Any]] = []

    if mode == "relative_db":
        # Existing points: shift interior points by ramp/plateau offset, keep exterior untouched
        for p in cleaned:
            off = _offset_at(p.time_sec)
            if abs(off) > 1e-9:
                new_v = _clamp(p.value_db + off, p.time_sec)
                np_pt = _round_pt(Point(p.time_sec, new_v, "modified"))
                result_map[_key(np_pt.time_sec)] = np_pt
                modified.append({
                    "time_sec": np_pt.time_sec,
                    "before_db": round(p.value_db, 3),
                    "after_db": np_pt.value_db,
                    "delta_db": round(off, 3),
                })
            else:
                keep = _round_pt(Point(p.time_sec, p.value_db, "existing"))
                result_map[_key(keep.time_sec)] = keep
                unchanged.append({"time_sec": keep.time_sec, "value_db": keep.value_db})

        # Ensure boundary anchor points exist so exterior never bends
        for bt in boundary_times:
            # Skip duplicate boundary key if fade_in/out is 0
            existing_near = next((p for p in cleaned if abs(p.time_sec - bt) <= EPS_T), None)
            if existing_near is not None:
                continue
            k = _key(bt)
            if k in result_map:
                continue
            base_v = eval_curve(cleaned, bt, default_db=default_db)
            if (bt == ramp_start and fade_in_sec > EPS_T) or (bt == ramp_end and fade_out_sec > EPS_T):
                off = 0.0
            else:
                off = _offset_at(bt)
            new_v = _clamp(base_v + off, bt)
            pt = _round_pt(Point(bt, new_v, "interpolated_boundary"))
            result_map[k] = pt
            added.append({
                "time_sec": pt.time_sec,
                "base_db": round(base_v, 3),
                "after_db": pt.value_db,
                "delta_db": round(off, 3),
                "reason": "boundary_anchor",
            })
    else:
        # absolute_db mode
        val = float(target_db or 0.0)
        for p in cleaned:
            if ramp_start + EPS_T < p.time_sec < ramp_end - EPS_T:
                if preserve_existing:
                    # Replace interior points with explicit flat target
                    removed.append({"time_sec": round(p.time_sec, 4), "before_db": round(p.value_db, 3)})
                else:
                    removed.append({"time_sec": round(p.time_sec, 4), "before_db": round(p.value_db, 3)})
            else:
                keep = _round_pt(Point(p.time_sec, p.value_db, "existing"))
                result_map[_key(keep.time_sec)] = keep
                unchanged.append({"time_sec": keep.time_sec, "value_db": keep.value_db})

        b_in = eval_curve(cleaned, ramp_start, default_db=default_db)
        b_out = eval_curve(cleaned, ramp_end, default_db=default_db)
        targets = [
            (ramp_start, b_in),
            (start_sec, _clamp(val, start_sec)),
            (end_sec, _clamp(val, end_sec)),
            (ramp_end, b_out),
        ]
        for bt, tv in targets:
            k = _key(bt)
            existing_near = next((p for p in cleaned if abs(p.time_sec - bt) <= EPS_T), None)
            pt = _round_pt(Point(bt, tv, "modified" if existing_near else "added"))
            result_map[k] = pt
            if existing_near is not None and abs(existing_near.value_db - tv) > 1e-4:
                modified.append({
                    "time_sec": pt.time_sec,
                    "before_db": round(existing_near.value_db, 3),
                    "after_db": pt.value_db,
                    "delta_db": round(pt.value_db - existing_near.value_db, 3),
                })
            elif existing_near is None:
                added.append({"time_sec": pt.time_sec, "after_db": pt.value_db, "reason": "absolute_target"})

    final_points = sorted(result_map.values(), key=lambda p: p.time_sec)
    # Build minimal list of UI points that actually need to be written/updated
    points_to_write = [
        {"time_sec": p.time_sec, "value_db": p.value_db, "source": p.source}
        for p in final_points
        if p.source in ("added", "modified", "interpolated_boundary")
    ]
    return {
        "mode": mode,
        "window": {
            "ramp_start_sec": round(ramp_start, 4),
            "start_sec": round(start_sec, 4),
            "end_sec": round(end_sec, 4),
            "ramp_end_sec": round(ramp_end, 4),
        },
        "delta_db": delta_db,
        "target_db": target_db,
        "preserve_existing": preserve_existing,
        "before_count": len(cleaned),
        "after_count": len(final_points),
        "points_added": added,
        "points_modified": modified,
        "points_removed": removed,
        "points_unchanged_count": len(unchanged),
        "points_to_write": points_to_write,
        "resulting_curve": [
            {"time_sec": p.time_sec, "value_db": p.value_db, "source": p.source}
            for p in final_points
        ],
        "conflicts": conflicts,
    }
