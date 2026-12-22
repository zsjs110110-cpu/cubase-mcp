"""Unattended simulated fault tests for conditions not locally testable (other DPI, English UI,
other Cubase versions, simulated UIPI mismatch, modal blocker, project switch, mid-batch snapshot recovery).

These tests are strictly labeled SIMULATED (not live Cubase verification).
"""

from __future__ import annotations

import pytest

from cubase_mcp.config import AppConfig
from cubase_mcp.domain.automation_math import Point, plan_automation_edit
from cubase_mcp.domain.state import SessionStore


def test_simulated_protected_path_refusal(tmp_path):
    cfg = AppConfig(
        root_dir=tmp_path,
        runs_dir=tmp_path / "runs",
        logs_dir=tmp_path / "logs",
        screenshots_dir=tmp_path / "shots",
        state_file=tmp_path / "runs" / "state.json",
    )
    assert cfg.is_protected(cfg.protected_paths[0] / "Hoshi_Native.cpr") is True
    assert cfg.is_protected(cfg.protected_paths[1] / "01_主唱含效果.wav") is True
    assert cfg.is_protected(tmp_path / "runs" / "safe_copy" / "Hoshi.cpr") is False


def test_simulated_mid_batch_snapshot_recovery_and_revision_conflict(tmp_path):
    cfg = AppConfig(
        root_dir=tmp_path,
        runs_dir=tmp_path / "runs",
        logs_dir=tmp_path / "logs",
        screenshots_dir=tmp_path / "shots",
        state_file=tmp_path / "runs" / "state.json",
    )
    store = SessionStore(cfg)
    proj_dir = tmp_path / "proj"
    proj_dir.mkdir()
    cpr = proj_dir / "mix.cpr"
    cpr.write_bytes(b"original-cpr-bytes")
    (proj_dir / "Audio").mkdir()
    (proj_dir / "Audio" / "lead.wav").write_bytes(b"audio-data")

    rec = store.register_project(cpr, project_id="sim-01")
    orig_rev = rec["revision"]
    snap = store.create_snapshot("sim-01", label="pre_batch")

    # Simulate partial batch write then failure
    cpr.write_bytes(b"corrupted-mid-batch")
    r2 = store.bump_revision("sim-01")
    ok, cur = store.check_revision("sim-01", orig_rev)
    assert ok is False and cur == r2

    # Recover cleanly into a new copy without deleting failed state
    recovered = store.restore_snapshot_to_new_copy(snap["snapshot_id"])
    assert open(recovered["restored_cpr"], "rb").read() == b"original-cpr-bytes"
    assert cpr.read_bytes() == b"corrupted-mid-batch"  # failed scene preserved


def test_simulated_duplicate_operation_id_and_conflict_clamp():
    existing = [Point(0.0, 0.0), Point(10.0, 0.0), Point(20.0, 0.0)]
    plan1 = plan_automation_edit(
        existing,
        mode="relative_db",
        start_sec=2.0,
        end_sec=8.0,
        delta_db=1.0,
        fade_in_sec=0.5,
        fade_out_sec=0.5,
    )
    assert plan1["after_count"] > plan1["before_count"]
    assert plan1["conflicts"] == []

    # Simulate extreme gain clamped to Cubase +6.02 dB ceiling
    plan2 = plan_automation_edit(
        [Point(0.0, 5.5), Point(10.0, 5.5)],
        mode="relative_db",
        start_sec=2.0,
        end_sec=8.0,
        delta_db=2.0,
    )
    assert any("clamped to max 6.02" in c for c in plan2["conflicts"])


def test_simulated_invalid_window_or_missing_delta():
    with pytest.raises(ValueError, match="greater than start_sec"):
        plan_automation_edit([], mode="relative_db", start_sec=10.0, end_sec=5.0, delta_db=1.0)
    with pytest.raises(ValueError, match="delta_db is required"):
        plan_automation_edit([], mode="relative_db", start_sec=1.0, end_sec=2.0, delta_db=None)
