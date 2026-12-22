"""Absolute-path-safe configuration for cubase-mcp.

Works regardless of the current working directory used by the MCP client.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

PACKAGE_ROOT = Path(__file__).resolve().parents[2]


def _default_cubase_exe() -> Path:
    env_val = os.environ.get("CUBASE_EXE")
    if env_val:
        return Path(env_val)
    return Path(r"C:\Program Files\Steinberg\Cubase 16\Cubase 16.exe")


def _default_cubase_appdata() -> Path:
    appdata = os.environ.get("APPDATA", "")
    return Path(appdata) / "Steinberg" / "Cubase 16_64"


def _default_midi_remote_dir() -> Path:
    profile = os.environ.get("USERPROFILE", "")
    return Path(profile) / "Documents" / "Steinberg" / "Cubase" / "MIDI Remote"


@dataclass(frozen=True)
class AppConfig:
    root_dir: Path = PACKAGE_ROOT
    cubase_exe: Path = field(default_factory=_default_cubase_exe)
    cubase_appdata: Path = field(default_factory=_default_cubase_appdata)
    midi_remote_dir: Path = field(default_factory=_default_midi_remote_dir)
    runs_dir: Path = field(default_factory=lambda: PACKAGE_ROOT / "runs")
    logs_dir: Path = field(default_factory=lambda: PACKAGE_ROOT / "logs")
    screenshots_dir: Path = field(default_factory=lambda: PACKAGE_ROOT / "screenshots")
    state_file: Path = field(default_factory=lambda: PACKAGE_ROOT / "runs" / "state.json")
    default_sample_rate_hz: int = 44100
    default_bit_depth: int = 24
    # Known read-only reference directories (mutations are strictly refused)
    protected_paths: tuple[Path, ...] = (
        Path(r"G:\术力口\星が瞬くこんな夜に_v15_Cubase_LE实验\Native"),
        Path(r"G:\术力口\星が瞬くこんな夜に_游戏版_v15_呼吸与颤音\混音分轨"),
    )

    def ensure_dirs(self) -> None:
        self.runs_dir.mkdir(parents=True, exist_ok=True)
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        self.screenshots_dir.mkdir(parents=True, exist_ok=True)

    def is_protected(self, target: Path) -> bool:
        try:
            resolved = target.resolve()
        except OSError:
            resolved = target.absolute()
        for protected in self.protected_paths:
            try:
                p_resolved = protected.resolve()
            except OSError:
                p_resolved = protected.absolute()
            if resolved == p_resolved or p_resolved in resolved.parents:
                return True
        return False


DEFAULT_CONFIG = AppConfig()
