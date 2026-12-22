from __future__ import annotations

from cubase_mcp.config import AppConfig
from cubase_mcp.domain.state import SessionStore


def test_state_revision_duplicates_snapshot_and_idempotency(tmp_path):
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
    cpr = proj_dir / "test.cpr"
    cpr.write_bytes(b"fake-cpr-v1")
    audio_dir = proj_dir / "Audio"
    audio_dir.mkdir()
    (audio_dir / "stem.wav").write_bytes(b"fake-wav")

    rec = store.register_project(cpr, project_id="copy-001", sample_rate_hz=44100, bit_depth=24)
    assert rec["revision"] == "r1"
    ok, cur = store.check_revision("copy-001", "r1")
    assert ok is True and cur == "r1"

    tracks = store.sync_track_ids(
        "copy-001",
        [
            {"index": 1, "name": "Vocal"},
            {"index": 2, "name": "Vocal"},
            {"index": 3, "name": "Inst"},
        ],
    )
    assert tracks[0]["track_id"] != tracks[1]["track_id"]
    assert tracks[0]["duplicate_count"] == 2
    assert tracks[1]["duplicate_index"] == 1

    snap = store.create_snapshot("copy-001", label="before_edit")
    cpr.write_bytes(b"fake-cpr-v2")
    new_rev = store.bump_revision("copy-001")
    assert new_rev == "r2"

    restored = store.restore_snapshot_to_new_copy(snap["snapshot_id"])
    assert (tmp_path / "runs").exists()
    assert open(restored["restored_cpr"], "rb").read() == b"fake-cpr-v1"

    # Idempotency check
    store.record_operation("verse-lift-01", {"delta_db": 0.3})
    assert store.get_operation("verse-lift-01")["delta_db"] == 0.3

    # Job cancel check
    jid = store.create_job("mixdown", "export test")
    assert store.is_cancelled(jid) is False
    store.request_cancel(jid)
    assert store.is_cancelled(jid) is True
