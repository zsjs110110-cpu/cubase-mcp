"""Read-only parser for Steinberg/Bitwig official DAWproject (.dawproject) archives.

Cubase LE 16 natively exports .dawproject (ZIP containing project.xml), giving us exact
double-precision readback of tracks, clips, sample rates, Channel EQ (including Enabled),
Standard Compressor, Insert plugins (RoomWorks SE + Enabled), and every volume automation
RealPoint without reverse-engineering CPR files or relying on viewport pixels/zoom/DPI.
"""

from __future__ import annotations

import math
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any


def _lin_to_db(val: float) -> float:
    if val <= 1e-6:
        return -120.0
    return round(20.0 * math.log10(val), 4)


def parse_dawproject(path: Path) -> dict[str, Any]:
    p = Path(path)
    if not p.exists():
        raise FileNotFoundError(f"DAWproject file not found: {p}")
    with zipfile.ZipFile(p, "r") as zf:
        xml_bytes = zf.read("project.xml")
    root = ET.fromstring(xml_bytes)

    app_el = root.find("./Application")
    tempo_el = root.find("./Transport/Tempo")
    ts_el = root.find("./Transport/TimeSignature")

    # Map track id -> arrangement lanes (clips + automation points)
    lanes_by_track: dict[str, dict[str, Any]] = {}
    for lane in root.findall("./Arrangement/Lanes/Lanes"):
        tid = lane.attrib.get("track")
        if not tid:
            continue
        clips = []
        for clip in lane.findall("./Clips/Clip"):
            inner_clip = clip.find("./Clips/Clip")
            audio_el = inner_clip.find("./Audio") if inner_clip is not None else None
            file_el = audio_el.find("./File") if audio_el is not None else None
            clips.append({
                "name": clip.attrib.get("name"),
                "time_sec": float(clip.attrib.get("time", "0")),
                "duration_sec": float(clip.attrib.get("duration", "0")),
                "enabled": clip.attrib.get("enable", "true").lower() == "true",
                "sample_rate_hz": int(audio_el.attrib["sampleRate"]) if audio_el is not None and "sampleRate" in audio_el.attrib else None,
                "channels": int(audio_el.attrib["channels"]) if audio_el is not None and "channels" in audio_el.attrib else None,
                "audio_duration_sec": float(audio_el.attrib["duration"]) if audio_el is not None and "duration" in audio_el.attrib else None,
                "file_path": file_el.attrib.get("path") if file_el is not None else None,
                "external": (file_el.attrib.get("external", "false").lower() == "true") if file_el is not None else None,
            })
        points_blocks = []
        for pts in lane.findall("./Points"):
            target_el = pts.find("./Target")
            param_id = target_el.attrib.get("parameter") if target_el is not None else None
            unit = pts.attrib.get("unit", "linear")
            real_pts = []
            for rp in pts.findall("./RealPoint"):
                t = float(rp.attrib["time"])
                v = float(rp.attrib["value"])
                real_pts.append({
                    "time_sec": round(t, 6),
                    "value_raw": v,
                    "value_db": _lin_to_db(v) if unit == "linear" else round(v, 4),
                    "interpolation": rp.attrib.get("interpolation", "linear"),
                })
            points_blocks.append({
                "id": pts.attrib.get("id"),
                "target_parameter_id": param_id,
                "unit": unit,
                "points": sorted(real_pts, key=lambda x: x["time_sec"]),
            })
        lanes_by_track[tid] = {"clips": clips, "points_blocks": points_blocks}

    tracks: list[dict[str, Any]] = []
    audio_idx = 0
    for tr in root.findall("./Structure/Track"):
        content_type = tr.attrib.get("contentType", "")
        if content_type != "audio":
            continue
        audio_idx += 1
        tid = tr.attrib.get("id", "")
        ch = tr.find("./Channel")
        vol_el = ch.find("./Volume") if ch is not None else None
        pan_el = ch.find("./Pan") if ch is not None else None
        mute_el = ch.find("./Mute") if ch is not None else None
        vol_lin = float(vol_el.attrib["value"]) if vol_el is not None else 1.0
        vol_param_id = vol_el.attrib.get("id") if vol_el is not None else None
        pan_norm = float(pan_el.attrib["value"]) if pan_el is not None else 0.5
        mute_val = (mute_el.attrib.get("value", "false").lower() == "true") if mute_el is not None else False

        eq_bands: list[dict[str, Any]] = []
        devices: list[dict[str, Any]] = []
        if ch is not None:
            dev_parent = ch.find("./Devices")
            if dev_parent is not None:
                for dev_idx, dev in enumerate(list(dev_parent)):
                    tag = dev.tag
                    dev_name = dev.attrib.get("deviceName", tag)
                    en_el = dev.find("./Enabled")
                    enabled = (en_el.attrib.get("value", "true").lower() == "true") if en_el is not None else True
                    if tag == "Equalizer":
                        for b in dev.findall("./Band"):
                            order = int(b.attrib.get("order", "0"))
                            f_el = b.find("./Freq")
                            g_el = b.find("./Gain")
                            q_el = b.find("./Q")
                            be_el = b.find("./Enabled")
                            eq_bands.append({
                                "band": order,
                                "filter_type": b.attrib.get("type"),
                                "freq_hz": float(f_el.attrib["value"]) if f_el is not None else None,
                                "gain_db": float(g_el.attrib["value"]) if g_el is not None else None,
                                "q_factor": float(q_el.attrib["value"]) if q_el is not None else None,
                                "enabled": (be_el.attrib.get("value", "true").lower() == "true") if be_el is not None else True,
                            })
                        eq_bands.sort(key=lambda x: x["band"])
                        devices.append({
                            "slot_kind": "channel_eq",
                            "slot_index": dev_idx,
                            "plugin_name": dev_name,
                            "enabled": enabled,
                            "bypassed": not enabled,
                        })
                    elif tag == "Compressor":
                        params = {}
                        for pname, pkey in (
                            ("Threshold", "threshold_db"),
                            ("Attack", "attack_sec"),
                            ("Release", "release_sec"),
                            ("Ratio", "ratio_pct"),
                            ("AutoMakeup", "auto_makeup"),
                        ):
                            pe = dev.find(f"./{pname}")
                            if pe is not None:
                                vraw = pe.attrib.get("value")
                                if pname == "AutoMakeup":
                                    params[pkey] = vraw.lower() == "true"
                                else:
                                    params[pkey] = float(vraw)
                        devices.append({
                            "slot_kind": "channel_strip",
                            "slot_index": dev_idx,
                            "plugin_name": dev_name,
                            "enabled": enabled,
                            "bypassed": not enabled,
                            "params": params,
                        })
                    else:
                        devices.append({
                            "slot_kind": "insert",
                            "slot_index": dev_idx,
                            "plugin_name": dev_name,
                            "device_id": dev.attrib.get("deviceID"),
                            "enabled": enabled,
                            "bypassed": not enabled,
                        })

        lane_info = lanes_by_track.get(tid, {"clips": [], "points_blocks": []})
        vol_points: list[dict[str, Any]] = []
        for pb in lane_info["points_blocks"]:
            if pb["target_parameter_id"] == vol_param_id or (vol_param_id is None and pb["unit"] == "linear"):
                vol_points = pb["points"]
                break

        tracks.append({
            "index": audio_idx,
            "dawproject_track_id": tid,
            "name": tr.attrib.get("name", ""),
            "track_type": "audio",
            "mute": mute_val,
            "pan_pct": round((pan_norm - 0.5) * 200.0, 2),
            "volume_linear": vol_lin,
            "volume_db": _lin_to_db(vol_lin),
            "channel_eq": eq_bands,
            "devices": devices,
            "clips": lane_info["clips"],
            "volume_automation": vol_points,
        })

    return {
        "source_path": str(p),
        "application": app_el.attrib.get("name") if app_el is not None else None,
        "version": app_el.attrib.get("version") if app_el is not None else None,
        "tempo_bpm": float(tempo_el.attrib["value"]) if tempo_el is not None else None,
        "time_signature": (
            f"{ts_el.attrib.get('numerator')}/{ts_el.attrib.get('denominator')}" if ts_el is not None else None
        ),
        "track_count": len(tracks),
        "tracks": tracks,
    }
