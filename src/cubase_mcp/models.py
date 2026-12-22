"""Pydantic data models for Cubase LE 16 MCP server.

All physical quantities include explicit unit suffixes (_db, _hz, _ms, _sec, _pct, _lufs, _dbtp, _samples).
"""

from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, Field


VerificationStatus = Literal["verified", "unverified", "rejected", "failed"]


class ErrorInfo(BaseModel):
    error_code: str
    message: str
    completed_steps: list[str] = Field(default_factory=list)
    wrote_to_project: bool = False
    recovery_path: str | None = None
    details: dict[str, Any] = Field(default_factory=dict)


class WriteResult(BaseModel):
    ok: bool
    target: dict[str, Any]
    before: dict[str, Any] | None = None
    requested: dict[str, Any]
    observed: dict[str, Any] | None = None
    verified: bool = False
    status: VerificationStatus = "unverified"
    verification_method: str = ""
    precision_note: str | None = None
    revision: str | None = None
    operation_id: str | None = None
    snapshot_path: str | None = None
    error: ErrorInfo | None = None


class TrackInfo(BaseModel):
    track_id: str
    index: int
    name: str
    duplicate_index: int = 0
    duplicate_count: int = 1
    track_type: str = "audio"
    selected: bool = False
    mute: bool | None = None
    solo: bool | None = None
    volume_db: float | None = None
    pan_pct: float | None = None
    automation_read: bool | None = None
    automation_write: bool | None = None
    automation_expanded: bool | None = None
    raw_label: str | None = None


class EQBandState(BaseModel):
    band: int = Field(ge=1, le=4)
    enabled: bool | None = None
    gain_db: float | None = None
    freq_hz: float | None = None
    q_factor: float | None = None
    filter_type: str | None = None


class EQBandUpdate(BaseModel):
    band: int = Field(ge=1, le=4)
    enabled: bool | None = None
    gain_db: float | None = Field(default=None, ge=-24.0, le=24.0)
    freq_hz: float | None = Field(default=None, ge=20.0, le=20000.0)
    q_factor: float | None = Field(default=None, ge=0.1, le=16.0)


class FXInstanceInfo(BaseModel):
    slot_kind: Literal["channel_strip", "insert"]
    slot_index: int
    plugin_name: str
    bypassed: bool | None = None
    params: dict[str, Any] = Field(default_factory=dict)
    param_units: dict[str, str] = Field(default_factory=dict)
    param_ranges: dict[str, list[Any]] = Field(default_factory=dict)
    read_support: Literal["full", "partial", "write_only"] = "partial"


class AutomationPoint(BaseModel):
    time_sec: float = Field(ge=0.0)
    value_db: float = Field(ge=-120.0, le=12.0)
    source: Literal["existing", "added", "modified", "interpolated_boundary"] = "existing"


class AutomationPreviewRequest(BaseModel):
    project_id: str
    track_id: str
    revision: str
    lane: Literal["volume"] = "volume"
    mode: Literal["relative_db", "absolute_db"] = "relative_db"
    start_sec: float = Field(ge=0.0)
    end_sec: float = Field(gt=0.0)
    delta_db: float | None = None
    target_db: float | None = None
    fade_in_sec: float = Field(default=0.0, ge=0.0)
    fade_out_sec: float = Field(default=0.0, ge=0.0)
    preserve_existing: bool = True
    operation_id: str
    dry_run: bool = True


class AudioVerifyReport(BaseModel):
    path: str
    exists: bool
    decodable: bool
    sample_rate_hz: int | None = None
    channels: int | None = None
    bit_depth: int | None = None
    subtype: str | None = None
    frame_count_samples: int | None = None
    duration_sec: float | None = None
    integrated_lufs: float | None = None
    true_peak_dbtp: float | None = None
    sample_peak_dbfs: float | None = None
    clipping_samples: int | None = None
    rms_dbfs: float | None = None
    lr_correlation: float | None = None
    tail_end_sec: float | None = None
    # Comparison against reference or PCM sum
    bit_exact_match: bool | None = None
    max_abs_residual: float | None = None
    max_int_residual: int | None = None
    rms_diff_dbfs: float | None = None
    lag_checks: list[dict[str, Any]] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)
