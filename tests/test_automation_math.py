from __future__ import annotations

import pytest

from cubase_mcp.domain.automation_math import Point, eval_curve, plan_automation_edit


def test_relative_db_preserves_contour_and_ramps():
    # Base contour with variation inside 43..68s
    existing = [
        Point(0.0, 0.12),
        Point(40.0, 0.12),
        Point(50.0, 0.25),
        Point(60.0, 0.15),
        Point(70.0, 0.12),
        Point(100.0, 0.12),
    ]
    plan = plan_automation_edit(
        existing,
        mode="relative_db",
        start_sec=43.0,
        end_sec=68.0,
        delta_db=0.3,
        fade_in_sec=0.5,
        fade_out_sec=0.5,
        preserve_existing=True,
    )
    curve = [Point(p["time_sec"], p["value_db"]) for p in plan["resulting_curve"]]
    # Ramp boundaries preserve original linear contour (40s=0.12 -> 50s=0.25)
    assert eval_curve(curve, 0.0) == pytest.approx(0.12, abs=1e-3)
    assert eval_curve(curve, 42.5) == pytest.approx(eval_curve(existing, 42.5), abs=1e-3)
    assert eval_curve(curve, 68.5) == pytest.approx(eval_curve(existing, 68.5), abs=1e-3)
    assert eval_curve(curve, 100.0) == pytest.approx(0.12, abs=1e-3)
    # Ramp midpoint (+0.15 dB relative to original curve at 42.75s)
    assert eval_curve(curve, 42.75) == pytest.approx(eval_curve(existing, 42.75) + 0.15, abs=1e-2)
    # Interior preserved contour lifted by +0.3 dB
    assert eval_curve(curve, 43.0) == pytest.approx(eval_curve(existing, 43.0) + 0.3, abs=1e-3)
    assert eval_curve(curve, 50.0) == pytest.approx(0.55, abs=1e-3)
    assert eval_curve(curve, 60.0) == pytest.approx(0.45, abs=1e-3)
    assert eval_curve(curve, 68.0) == pytest.approx(eval_curve(existing, 68.0) + 0.3, abs=1e-3)


def test_relative_db_on_blank_lane():
    plan = plan_automation_edit(
        [],
        mode="relative_db",
        start_sec=4.0,
        end_sec=8.0,
        delta_db=1.5,
        fade_in_sec=0.5,
        fade_out_sec=0.5,
        default_db=0.0,
    )
    curve = [Point(p["time_sec"], p["value_db"]) for p in plan["resulting_curve"]]
    assert eval_curve(curve, 3.5) == pytest.approx(0.0, abs=1e-3)
    assert eval_curve(curve, 4.0) == pytest.approx(1.5, abs=1e-3)
    assert eval_curve(curve, 6.0) == pytest.approx(1.5, abs=1e-3)
    assert eval_curve(curve, 8.0) == pytest.approx(1.5, abs=1e-3)
    assert eval_curve(curve, 8.5) == pytest.approx(0.0, abs=1e-3)


def test_relative_db_conflict_clamp_and_negative_fade():
    plan = plan_automation_edit(
        [Point(0.2, 5.9)],
        mode="relative_db",
        start_sec=0.2,
        end_sec=1.0,
        delta_db=0.5,
        fade_in_sec=0.5,
        fade_out_sec=0.2,
        max_db=6.02,
    )
    assert any("clamped" in c for c in plan["conflicts"])
    assert any("fade_in clamped" in c for c in plan["conflicts"])
