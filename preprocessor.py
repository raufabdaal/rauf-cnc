"""Deterministic CNC image preprocessing using Pillow and OpenCV.

Loads PNG/JPG/WebP inputs, normalizes EXIF orientation, composites alpha onto
white stock, upscales inputs smaller than 2400px by 3x-4x using ``cv2.INTER_CUBIC``,
applies edge-preserving smoothing (``cv2.bilateralFilter``), and runs automatic
Otsu binarization (``cv2.THRESH_OTSU``) with polarity normalization.
"""

from __future__ import annotations

from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import Union

import cv2
import numpy as np
from PIL import Image, ImageOps

ImageSource = Union[str, Path, bytes]


@dataclass(frozen=True)
class PreprocessResult:
    """Upscaled, edge-smoothed, and Otsu-binarized raster ready for CAD reconstruction."""

    binary_mask: np.ndarray  # uint8 array of {0, 1} where 1 = foreground stroke/shape
    grayscale: np.ndarray    # uint8 grayscale array after upscale + bilateral smoothing
    ink_field: np.ndarray    # uint8 array (0=background, 255=foreground ink)
    iso_level: float         # threshold level on ink_field separating background from ink
    png_bytes: bytes         # preview PNG of normalized binary image
    width: int
    height: int
    original_width: int
    original_height: int
    upscale_factor: float
    otsu_threshold: float


def load_image(source: ImageSource) -> Image.Image:
    """Load a PNG, JPG, or WebP image from a file path or raw bytes."""
    if isinstance(source, (str, Path)):
        path = Path(source)
        if not path.is_file():
            raise FileNotFoundError(f"Input image not found: {path}")
        raw_bytes = path.read_bytes()
    elif isinstance(source, (bytes, bytearray)):
        raw_bytes = bytes(source)
    else:
        raise TypeError(
            f"source must be a file path or bytes, got {type(source).__name__}."
        )

    if not raw_bytes:
        raise ValueError("Input image bytes are empty.")

    with Image.open(BytesIO(raw_bytes)) as img:
        normalized = ImageOps.exif_transpose(img)
        if normalized.mode in ("RGBA", "LA") or (
            normalized.mode == "P" and "transparency" in normalized.info
        ):
            rgba = normalized.convert("RGBA")
            canvas = Image.new("RGB", rgba.size, (255, 255, 255))
            canvas.paste(rgba, mask=rgba.split()[3])
            return canvas
        return normalized.convert("RGB")


def _rgb_to_ink_gray(rgb: np.ndarray) -> np.ndarray:
    """Convert RGB to grayscale, preserving vivid colored logo strokes on light paper."""
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    h, w = gray.shape
    border_samples = np.concatenate([gray[0, :], gray[-1, :], gray[:, 0], gray[:, -1]])
    if float(np.median(border_samples)) > 200.0:
        min_rgb = np.min(rgb, axis=2)
        blended = 0.65 * gray.astype(np.float32) + 0.35 * min_rgb.astype(np.float32)
        return np.clip(np.rint(blended), 0, 255).astype(np.uint8)
    return gray


def preprocess_for_cnc(
    source: ImageSource,
    target_longest_px: int = 2400,
    max_upscaled_px: int = 3600,
) -> PreprocessResult:
    """Upscale (<2400px by 3x-4x INTER_CUBIC), bilateral-smooth, and Otsu-binarize."""
    pil_img = load_image(source)
    rgb = np.array(pil_img)

    orig_h, orig_w = rgb.shape[:2]
    longest = max(orig_w, orig_h)
    upscale_factor = 1.0

    if longest < target_longest_px:
        raw_factor = 4.0 if longest <= 750 else 3.0
        upscale_factor = min(raw_factor, float(max_upscaled_px) / float(longest))
        upscale_factor = max(1.0, upscale_factor)
        new_w = max(1, int(round(orig_w * upscale_factor)))
        new_h = max(1, int(round(orig_h * upscale_factor)))
        rgb = cv2.resize(rgb, (new_w, new_h), interpolation=cv2.INTER_CUBIC)
    elif longest > max_upscaled_px:
        upscale_factor = float(max_upscaled_px) / float(longest)
        new_w = max(1, int(round(orig_w * upscale_factor)))
        new_h = max(1, int(round(orig_h * upscale_factor)))
        rgb = cv2.resize(rgb, (new_w, new_h), interpolation=cv2.INTER_AREA)

    height, width = rgb.shape[:2]
    gray = _rgb_to_ink_gray(rgb)

    # Edge-preserving smoothing prior to Otsu thresholding to prevent lattice ringing/blobs.
    smoothed = cv2.bilateralFilter(gray, d=5, sigmaColor=35, sigmaSpace=35)

    # Automatic Otsu thresholding: INV makes dark strokes -> 255, paper -> 0.
    otsu_val, thresh_inv = cv2.threshold(
        smoothed, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU
    )

    # Normalize polarity if input was light linework on dark background.
    fg_ratio = float(np.count_nonzero(thresh_inv)) / float(width * height)
    inverted = fg_ratio > 0.55
    if inverted:
        thresh_inv = cv2.bitwise_not(thresh_inv)
        ink_field = smoothed.copy()
        iso_level = float(otsu_val)
    else:
        ink_field = (255 - smoothed).astype(np.uint8)
        iso_level = float(255.0 - float(otsu_val))

    kernel = np.ones((2, 2), dtype=np.uint8)
    cleaned = cv2.morphologyEx(thresh_inv, cv2.MORPH_CLOSE, kernel, iterations=1)
    binary_mask = (cleaned > 0).astype(np.uint8)

    preview_rgb = cv2.cvtColor(
        np.where(binary_mask > 0, 0, 255).astype(np.uint8), cv2.COLOR_GRAY2RGB
    )
    buf = BytesIO()
    Image.fromarray(preview_rgb, mode="RGB").save(buf, format="PNG", optimize=True)

    return PreprocessResult(
        binary_mask=binary_mask,
        grayscale=smoothed,
        ink_field=ink_field,
        iso_level=iso_level,
        png_bytes=buf.getvalue(),
        width=width,
        height=height,
        original_width=orig_w,
        original_height=orig_h,
        upscale_factor=float(upscale_factor),
        otsu_threshold=float(otsu_val),
    )
