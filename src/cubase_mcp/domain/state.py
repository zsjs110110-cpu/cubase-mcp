"""Persistent session registry, revision tracking, snapshots, idempotency journal, and job tracker.

Enforces:
- Serialized writes via threading.RLock.
- Explicit revision checks before mutating state.
- Idempotent operation_id recording (prevents double-applying relative_db edits).
- Copy-based backups (CPR + Audio/) before destructive or batch operations.
- Zero file deletion (restore creates a clean copy or overwrites only inside non-protected run dirs).
"""

from __future__ import annotations

import json
import shutil
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from cubase_mcp.config import AppConfig, DEFAULT_CONFIG


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _copy_project_bundle(cpr_path: Path, dest_dir: Path) -> Path:
    dest_dir.mkdir(parents=True, exist_ok=True)
    dst_cpr = dest_dir / cpr_path.name
    shutil.copy2(cpr_path, dst_cpr)
    src_audio = cpr_path.parent / "Audio"
    if src_audio.exists() and src_audio.is_dir():
        dst_audio = dest_dir / "Audio"
        shutil.copytree(src_audio, dst_audio, dirs_exist_ok=True)
    for optional_sub in ("Images", "Track Pictures"):
        sub = cpr_path.parent / optional_sub
        if sub.exists() and sub.is_dir():
            shutil.copytree(sub, dest_dir / optional_sub, dirs_exist_ok=True)
    return dst_cpr


class SessionStore:
    def __init__(self, config: AppConfig = DEFAULT_CONFIG) -> None:
        self.config = config
        self.config.ensure_dirs()
        self.write_lock = threading.RLock()
        self._cancel_flags: dict[str, threading.Event] = {}
        self._data: dict[str, Any] = {
            "projects": {},
            "active_project_id": None,
            "operations": {},
            "snapshots": {},
            "jobs": {},
        }
        self._load()

    def _load(self) -> None:
        if self.config.state_file.exists():
            try:
                loaded = json.loads(self.config.state_file.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    self._data.update(loaded)
            except Exception:
                pass

    def _save(self) -> None:
        self.config.state_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.config.state_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.config.state_file)

    def register_project(
        self,
        cpr_path: Path,
        *,
        project_id: str | None = None,
        source_cpr: Path | None = None,
        sample_rate_hz: int | None = None,
        bit_depth: int | None = None,
        hwnd: int | None = None,
        pid: int | None = None,
    ) -> dict[str, Any]:
        with self.write_lock:
            pid_str = project_id or f"proj-{uuid.uuid4().hex[:8]}"
            rev = "r1"
            rec = {
                "project_id": pid_str,
                "cpr_path": str(cpr_path.resolve()),
                "work_dir": str(cpr_path.resolve().parent),
                "source_cpr": str(source_cpr.resolve()) if source_cpr else None,
                "revision_num": 1,
                "revision": rev,
                "sample_rate_hz": sample_rate_hz,
                "bit_depth": bit_depth,
                "hwnd": hwnd,
                "pid": pid,
                "tracks": {},
                "created_at": _utc_now(),
                "updated_at": _utc_now(),
            }
            self._data["projects"][pid_str] = rec
            self._data["active_project_id"] = pid_str
            self._save()
            return rec

    def get_project(self, project_id: str | None = None) -> dict[str, Any] | None:
        key = project_id or self._data.get("active_project_id")
        if not key:
            return None
        return self._data["projects"].get(key)

    def update_project_binding(self, project_id: str, *, hwnd: int | None = None, pid: int | None = None, sample_rate_hz: int | None = None, bit_depth: int | None = None) -> dict[str, Any]:
        with self.write_lock:
            rec = self._data["projects"][project_id]
            if hwnd is not None:
                rec["hwnd"] = hwnd
            if pid is not None:
                rec["pid"] = pid
            if sample_rate_hz is not None:
                rec["sample_rate_hz"] = sample_rate_hz
            if bit_depth is not None:
                rec["bit_depth"] = bit_depth
            rec["updated_at"] = _utc_now()
            self._data["active_project_id"] = project_id
            self._save()
            return rec

    def bump_revision(self, project_id: str) -> str:
        with self.write_lock:
            rec = self._data["projects"][project_id]
            rec["revision_num"] = int(rec.get("revision_num", 1)) + 1
            rec["revision"] = f"r{rec['revision_num']}"
            rec["updated_at"] = _utc_now()
            self._save()
            return rec["revision"]

    def check_revision(self, project_id: str, expected_revision: str) -> tuple[bool, str | None]:
        rec = self.get_project(project_id)
        if not rec:
            return False, None
        current = rec.get("revision")
        return current == expected_revision, current

    def sync_track_ids(self, project_id: str, raw_tracks: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Assign stable track_id per (index, name, duplicate_index) inside a project."""
        with self.write_lock:
            rec = self._data["projects"][project_id]
            existing: dict[str, dict[str, Any]] = rec.setdefault("tracks", {})
            # Count duplicates by display name
            counts: dict[str, int] = {}
            for t in raw_tracks:
                nm = t["name"]
                counts[nm] = counts.get(nm, 0) + 1
            seen: dict[str, int] = {}
            result = []
            for t in raw_tracks:
                nm = t["name"]
                dup_idx = seen.get(nm, 0)
                seen[nm] = dup_idx + 1
                idx = int(t["index"])
                sig = f"{nm}#{dup_idx}"
                matched_id = None
                for tid, meta in existing.items():
                    if meta.get("sig") == sig:
                        matched_id = tid
                        break
                if matched_id is None:
                    matched_id = f"track-{idx:02d}"
                    if matched_id in existing:
                        matched_id = f"track-{idx:02d}-{uuid.uuid4().hex[:4]}"
                existing[matched_id] = {
                    "track_id": matched_id,
                    "sig": sig,
                    "name": nm,
                    "index": idx,
                    "duplicate_index": dup_idx,
                    "duplicate_count": counts[nm],
                    "track_type": t.get("track_type", "audio"),
                }
                enriched = dict(t)
                enriched.update(
                    {
                        "track_id": matched_id,
                        "duplicate_index": dup_idx,
                        "duplicate_count": counts[nm],
                    }
                )
                result.append(enriched)
            rec["updated_at"] = _utc_now()
            self._save()
            return result

    def create_snapshot(self, project_id: str, label: str = "auto") -> dict[str, Any]:
        with self.write_lock:
            rec = self.get_project(project_id)
            if not rec:
                raise KeyError(f"Unknown project_id: {project_id}")
            cpr = Path(rec["cpr_path"])
            if not cpr.exists():
                raise FileNotFoundError(f"Project CPR not found: {cpr}")
            snap_id = f"snap-{uuid.uuid4().hex[:8]}"
            ts = datetime.now().strftime("%Y%m%d_%H%M%S")
            snap_dir = self.config.runs_dir / "snapshots" / f"{project_id}_{ts}_{label}_{snap_id}"
            snap_cpr = _copy_project_bundle(cpr, snap_dir)
            entry = {
                "snapshot_id": snap_id,
                "project_id": project_id,
                "label": label,
                "revision": rec["revision"],
                "snapshot_dir": str(snap_dir),
                "cpr_path": str(snap_cpr),
                "created_at": _utc_now(),
            }
            self._data["snapshots"][snap_id] = entry
            self._save()
            return entry

    def get_snapshot(self, snapshot_id: str) -> dict[str, Any] | None:
        return self._data["snapshots"].get(snapshot_id)

    def list_snapshots(self, project_id: str | None = None) -> list[dict[str, Any]]:
        snaps = list(self._data["snapshots"].values())
        if project_id:
            snaps = [s for s in snaps if s.get("project_id") == project_id]
        return sorted(snaps, key=lambda s: s.get("created_at", ""), reverse=True)

    def restore_snapshot_to_new_copy(self, snapshot_id: str, label: str = "restored") -> dict[str, Any]:
        """Restore a snapshot into a new isolated working copy (never deletes existing files)."""
        with self.write_lock:
            snap = self.get_snapshot(snapshot_id)
            if not snap:
                raise KeyError(f"Unknown snapshot_id: {snapshot_id}")
            snap_cpr = Path(snap["cpr_path"])
            if not snap_cpr.exists():
                raise FileNotFoundError(f"Snapshot CPR missing: {snap_cpr}")
            ts = datetime.now().strftime("%Y%m%d_%H%M%S")
            restored_dir = self.config.runs_dir / f"{label}_{snap['project_id']}_{ts}"
            restored_cpr = _copy_project_bundle(snap_cpr, restored_dir)
            return {
                "snapshot_id": snapshot_id,
                "source_project_id": snap["project_id"],
                "restored_dir": str(restored_dir),
                "restored_cpr": str(restored_cpr),
                "restored_from_revision": snap.get("revision"),
            }

    def get_operation(self, operation_id: str) -> dict[str, Any] | None:
        return self._data["operations"].get(operation_id)

    def record_operation(self, operation_id: str, payload: dict[str, Any]) -> None:
        with self.write_lock:
            entry = dict(payload)
            entry["operation_id"] = operation_id
            entry["recorded_at"] = _utc_now()
            self._data["operations"][operation_id] = entry
            self._save()

    def create_job(self, kind: str, description: str) -> str:
        with self.write_lock:
            job_id = f"job-{uuid.uuid4().hex[:8]}"
            self._cancel_flags[job_id] = threading.Event()
            self._data["jobs"][job_id] = {
                "job_id": job_id,
                "kind": kind,
                "description": description,
                "status": "running",
                "progress_pct": 0.0,
                "message": "started",
                "created_at": _utc_now(),
                "updated_at": _utc_now(),
            }
            self._save()
            return job_id

    def update_job(self, job_id: str, *, status: str | None = None, progress_pct: float | None = None, message: str | None = None, result: dict[str, Any] | None = None) -> None:
        with self.write_lock:
            job = self._data["jobs"].get(job_id)
            if not job:
                return
            if status is not None:
                job["status"] = status
            if progress_pct is not None:
                job["progress_pct"] = round(float(progress_pct), 2)
            if message is not None:
                job["message"] = message
            if result is not None:
                job["result"] = result
            job["updated_at"] = _utc_now()
            self._save()

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        return self._data["jobs"].get(job_id)

    def request_cancel(self, job_id: str) -> dict[str, Any]:
        with self.write_lock:
            job = self._data["jobs"].get(job_id)
            if not job:
                return {"ok": False, "error": f"Unknown job_id: {job_id}"}
            ev = self._cancel_flags.get(job_id)
            if ev:
                ev.set()
            if job["status"] == "running":
                job["status"] = "cancel_requested"
                job["updated_at"] = _utc_now()
                self._save()
            return {"ok": True, "job": job}

    def is_cancelled(self, job_id: str | None) -> bool:
        if not job_id:
            return False
        ev = self._cancel_flags.get(job_id)
        return bool(ev and ev.is_set())
