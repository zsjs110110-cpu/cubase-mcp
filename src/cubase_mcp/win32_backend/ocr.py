"""Local Windows WinRT OCR bridge for reading cropped Cubase UI regions (zh-Hans-CN / en-US).

Uses a tiny PowerShell WinRT call (no network, no third-party OCR binary required).
"""

from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from PIL import Image


_PS_OCR_SCRIPT = r"""
param([string]$ImagePath, [string]$Lang)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
[void][Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
[void][Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

function Await($WinRtTask, $ResultType) {
    $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
    $netTask = $asTask.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ImagePath)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$langObj = [Windows.Globalization.Language]::new($Lang)
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langObj)
if (-not $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$stream.Dispose()
$lines = @()
foreach ($ln in $result.Lines) {
    $words = @()
    foreach ($wd in $ln.Words) {
        $r = $wd.BoundingRect
        $words += @{ text=$wd.Text; x=[int]$r.X; y=[int]$r.Y; w=[int]$r.Width; h=[int]$r.Height }
    }
    $lines += @{ text=$ln.Text; words=$words }
}
@{ text=$result.Text; lines=$lines; language=$engine.RecognizerLanguage.LanguageTag } | ConvertTo-Json -Depth 5 -Compress
"""


def ocr_image_file(image_path: Path, language: str = "zh-Hans-CN") -> dict[str, Any]:
    ps = subprocess.run(
        [
            "powershell",
            "-NoProfile",
            "-Command",
            _PS_OCR_SCRIPT,
            "-ImagePath",
            str(image_path.resolve()),
            "-Lang",
            language,
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if ps.returncode != 0:
        raise RuntimeError(f"WinRT OCR failed: {ps.stderr.strip()}")
    out = ps.stdout.strip()
    if not out:
        return {"text": "", "lines": [], "language": language}
    return json.loads(out)


def ocr_pil_image(img: Image.Image, language: str = "zh-Hans-CN", upscale: float = 2.0, scratch_dir: Path | None = None) -> dict[str, Any]:
    if upscale != 1.0:
        w, h = img.size
        img = img.resize((max(1, int(w * upscale)), max(1, int(h * upscale))), Image.Resampling.LANCZOS)
    if scratch_dir is not None:
        scratch_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = scratch_dir / "ocr_crop_tmp.png"
        img.save(tmp_path)
        res = ocr_image_file(tmp_path, language=language)
    else:
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tf:
            tmp_path = Path(tf.name)
        img.save(tmp_path)
        res = ocr_image_file(tmp_path, language=language)
    if upscale != 1.0:
        for ln in res.get("lines", []):
            for wd in ln.get("words", []):
                wd["x"] = int(round(wd["x"] / upscale))
                wd["y"] = int(round(wd["y"] / upscale))
                wd["w"] = int(round(wd["w"] / upscale))
                wd["h"] = int(round(wd["h"] / upscale))
    return res
