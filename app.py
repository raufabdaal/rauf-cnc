"""FastAPI service and CAD inspection UI for deterministic CNC & Contour Image-to-SVG reconstruction."""

from __future__ import annotations

import base64
import time
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, Response

from vectorizer import EngineMode, vectorize_cnc

app = FastAPI(
    title="VectorForge CNC & Contour Reconstruction Engine",
    description="Deterministic CNC centerline (EDT ridge + tangent arcs) and Boundary Contour (find_contours + cubic Bezier) vectorizer.",
    version="3.0.0",
)

ALLOWED_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}


@app.get("/health")
def health() -> dict[str, str]:
    """Health check endpoint."""
    return {"status": "ok"}


@app.post("/vectorize")
async def vectorize_endpoint(
    file: UploadFile = File(...),
    target_width_mm: float = Form(100.0),
    mode: EngineMode = Form("auto"),
    response_format: Literal["json", "svg"] = Form("json"),
) -> Response:
    """Reconstruct single-centerline CAD or closed-cutout contour SVG geometry in millimeters."""
    filename = file.filename or "upload.png"
    suffix = Path(filename).suffix.lower()
    if suffix and suffix not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported file format '{suffix}'. Allowed: PNG, JPG, WebP.",
        )

    if target_width_mm <= 0 or target_width_mm > 10000:
        raise HTTPException(
            status_code=422,
            detail="target_width_mm must be between 0 and 10000 mm.",
        )

    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")

    started = time.perf_counter()
    try:
        result = vectorize_cnc(raw_bytes, target_width_mm=target_width_mm, mode=mode)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Vectorization failed: {exc}") from exc

    elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    stem = Path(filename).stem or "cnc-part"

    if response_format == "svg":
        return Response(
            content=result.svg,
            media_type="image/svg+xml",
            headers={
                "Content-Disposition": f'attachment; filename="{stem}.svg"',
            },
        )

    preprocessed_b64 = base64.b64encode(result.preprocessed.png_bytes).decode("ascii")
    return JSONResponse(
        content={
            "filename": f"{stem}.svg",
            "svg": result.svg,
            "width_mm": result.width_mm,
            "height_mm": result.height_mm,
            "pixel_width": result.pixel_width,
            "pixel_height": result.pixel_height,
            "original_width": result.original_width,
            "original_height": result.original_height,
            "upscale_factor": result.upscale_factor,
            "requested_mode": result.requested_mode,
            "resolved_mode": result.resolved_mode,
            "outer_count": result.outer_count,
            "hole_count": result.hole_count,
            "feature_count": result.feature_count,
            "circle_count": result.circle_count,
            "arc_count": result.arc_count,
            "bezier_count": result.bezier_count,
            "otsu_threshold": result.preprocessed.otsu_threshold,
            "svg_bytes": len(result.svg.encode("utf-8")),
            "elapsed_ms": elapsed_ms,
            "preprocessed_data_url": f"data:image/png;base64,{preprocessed_b64}",
        }
    )


_INDEX_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>VectorForge — CNC & Contour Vectorizer</title>
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #e2e8f0;
      --ink: #0f172a;
      --muted: #475569;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); }
    header { display: flex; align-items: center; justify-content: space-between; padding: 14px 24px; background: var(--surface); border-bottom: 1px solid var(--border); }
    header h1 { margin: 0; font-size: 17px; font-weight: 600; }
    .layout { display: grid; grid-template-columns: 300px 1fr; min-height: calc(100vh - 55px); }
    aside { background: var(--surface); border-right: 1px solid var(--border); padding: 20px; display: flex; flex-direction: column; gap: 16px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    input[type="file"], input[type="number"], select {
      width: 100%; padding: 8px 10px; border: 1px solid var(--border); border-radius: 6px; font-size: 13px; background: var(--surface); font-variant-numeric: tabular-nums;
    }
    .btn { padding: 10px 14px; border-radius: 6px; border: 1px solid transparent; font-size: 13px; font-weight: 600; cursor: pointer; }
    .btn-primary { background: var(--accent); color: #fff; }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    main { padding: 20px 24px; display: flex; flex-direction: column; gap: 14px; }
    .tabs { display: inline-flex; gap: 4px; background: #e2e8f0; padding: 4px; border-radius: 6px; align-self: flex-start; }
    .tab-btn { border: none; background: transparent; padding: 6px 12px; font-size: 12px; font-weight: 600; color: var(--muted); border-radius: 4px; cursor: pointer; }
    .tab-btn.active { background: var(--surface); color: var(--ink); box-shadow: 0 1px 2px rgba(15,23,42,0.08); }
    .metrics { display: flex; flex-wrap: wrap; gap: 18px; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 10px 16px; }
    .metrics strong { color: var(--ink); }
    .compare { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; flex: 1; }
    .pane { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; overflow: hidden; min-height: 460px; }
    .pane-head { padding: 10px 14px; border-bottom: 1px solid var(--border); font-size: 12px; font-weight: 600; display: flex; justify-content: space-between; }
    .pane-body { flex: 1; display: flex; align-items: center; justify-content: center; padding: 16px; background-color: #f8fafc; overflow: auto; }
    .pane-body img, .pane-body svg { max-width: 100%; max-height: 64vh; height: auto; background: #fff; border: 1px solid var(--border); }
    .overlay-stage { position: relative; display: inline-block; background: #fff; border: 1px solid var(--border); }
    .overlay-stage canvas { display: block; max-width: 100%; max-height: 64vh; height: auto; }
    .overlay-stage svg { position: absolute; inset: 0; width: 100%; height: 100%; background: transparent; border: none; pointer-events: none; }
    pre { margin: 0; padding: 16px; font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #f8fafc; overflow: auto; flex: 1; white-space: pre-wrap; word-break: break-all; }
    .error { color: #b91c1c; font-size: 13px; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <header>
    <h1>VectorForge CNC & Contour Engine</h1>
    <button id="downloadBtn" class="btn btn-primary" disabled>Download SVG</button>
  </header>
  <div class="layout">
    <aside>
      <div>
        <label for="fileInput">Source Drawing / Logo (PNG / JPG / WebP)</label>
        <input id="fileInput" type="file" accept=".png,.jpg,.jpeg,.webp" />
      </div>
      <div>
        <label for="modeSelect">Reconstruction Mode</label>
        <select id="modeSelect">
          <option value="auto" selected>Auto (Detect via Stroke Variance)</option>
          <option value="cad_centerline">CAD Centerline (Single Stroke)</option>
          <option value="contour_logo">Contour / Logo (Closed Cutout)</option>
        </select>
      </div>
      <div>
        <label for="widthMmInput">Target Physical Width (mm)</label>
        <input id="widthMmInput" type="number" min="1" max="5000" step="1" value="100" />
      </div>
      <button id="runBtn" class="btn btn-primary" disabled>Reconstruct Vector SVG</button>
      <div id="errorBox" class="error"></div>
    </aside>
    <main>
      <div class="tabs" role="tablist">
        <button class="tab-btn active" data-view="side-by-side" type="button">Side-by-Side</button>
        <button class="tab-btn" data-view="overlay" type="button">Overlay Diff</button>
        <button class="tab-btn" data-view="xml" type="button">SVG XML</button>
      </div>
      <div class="metrics" id="metricsBar">
        <span>Mode: <strong>—</strong></span>
        <span>Physical Size: <strong>—</strong></span>
        <span>Outer / Holes / Features: <strong>—</strong></span>
        <span>Circles / Arcs / Beziers: <strong>—</strong></span>
        <span>Time: <strong>—</strong></span>
      </div>
      <div id="sideView" class="compare">
        <div class="pane">
          <div class="pane-head"><span>Original Raster</span><span id="origMeta"></span></div>
          <div class="pane-body" id="origPane">Upload an image to begin.</div>
        </div>
        <div class="pane">
          <div class="pane-head"><span>Reconstructed CAD SVG (mm)</span><span id="svgMeta"></span></div>
          <div class="pane-body" id="svgPane">No SVG generated yet.</div>
        </div>
      </div>
      <div id="overlayView" class="pane hidden">
        <div class="pane-head"><span>Overlay Diff (Red: Original Raster · Cyan: Vector Paths)</span></div>
        <div class="pane-body" style="background:#0f172a;">
          <div class="overlay-stage" id="overlayStage">Upload an image to inspect alignment.</div>
        </div>
      </div>
      <div id="xmlView" class="pane hidden">
        <div class="pane-head"><span>CAD-Ready SVG XML (Millimeter Units)</span></div>
        <pre id="xmlCode">No SVG generated yet.</pre>
      </div>
    </main>
  </div>
  <script>
    const fileInput = document.getElementById("fileInput");
    const modeSelect = document.getElementById("modeSelect");
    const widthMmInput = document.getElementById("widthMmInput");
    const runBtn = document.getElementById("runBtn");
    const downloadBtn = document.getElementById("downloadBtn");
    const errorBox = document.getElementById("errorBox");
    const origPane = document.getElementById("origPane");
    const svgPane = document.getElementById("svgPane");
    const overlayStage = document.getElementById("overlayStage");
    const xmlCode = document.getElementById("xmlCode");
    const metricsBar = document.getElementById("metricsBar");

    let currentSvg = "";
    let currentFilename = "cnc-part.svg";
    let currentImgUrl = "";

    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const mode = btn.dataset.view;
        document.getElementById("sideView").classList.toggle("hidden", mode !== "side-by-side");
        document.getElementById("overlayView").classList.toggle("hidden", mode !== "overlay");
        document.getElementById("xmlView").classList.toggle("hidden", mode !== "xml");
      };
    });

    function buildRedRasterCanvas(imgUrl) {
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          const c = document.createElement("canvas");
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          const ctx = c.getContext("2d");
          ctx.drawImage(img, 0, 0);
          const idata = ctx.getImageData(0, 0, c.width, c.height);
          const d = idata.data;
          for (let i = 0; i < d.length; i += 4) {
            const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
            const ink = Math.max(0, 255 - lum) / 255;
            d[i] = Math.round(15 + ink * 235);
            d[i + 1] = Math.round(23 + ink * 40);
            d[i + 2] = Math.round(42 + ink * 25);
            d[i + 3] = 255;
          }
          ctx.putImageData(idata, 0, 0);
          resolve(c);
        };
        img.src = imgUrl;
      });
    }

    function stylizeSvgForDisplay(svgXml, strokeColor) {
      const parser = new DOMParser();
      const doc = parser.parseFromString(svgXml, "image/svg+xml");
      const svg = doc.querySelector("svg");
      if (!svg) return null;
      svg.querySelectorAll("g, path, circle").forEach((el) => {
        if (el.tagName === "g") el.setAttribute("stroke", strokeColor);
        if (el.tagName === "path" || el.tagName === "circle") {
          el.setAttribute("vector-effect", "non-scaling-stroke");
          el.setAttribute("stroke-width", "1.75");
        }
      });
      return svg;
    }

    fileInput.onchange = () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      runBtn.disabled = false;
      currentImgUrl = URL.createObjectURL(file);
      origPane.innerHTML = `<img src="${currentImgUrl}" alt="Original raster" />`;
      runVectorize();
    };

    modeSelect.onchange = () => { if (fileInput.files && fileInput.files[0]) runVectorize(); };
    widthMmInput.onchange = () => { if (fileInput.files && fileInput.files[0]) runVectorize(); };

    async function runVectorize() {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      errorBox.textContent = "";
      runBtn.disabled = true;
      runBtn.textContent = "Reconstructing...";

      const form = new FormData();
      form.append("file", file);
      form.append("target_width_mm", widthMmInput.value || "100");
      form.append("mode", modeSelect.value);
      form.append("response_format", "json");

      try {
        const res = await fetch("/vectorize", { method: "POST", body: form });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Vectorization failed.");

        currentSvg = data.svg;
        currentFilename = data.filename;
        downloadBtn.disabled = false;

        svgPane.innerHTML = "";
        const previewSvg = stylizeSvgForDisplay(data.svg, "#0f172a");
        if (previewSvg) svgPane.appendChild(previewSvg);

        overlayStage.innerHTML = "";
        const redCanvas = await buildRedRasterCanvas(currentImgUrl);
        overlayStage.appendChild(redCanvas);
        const cyanSvg = stylizeSvgForDisplay(data.svg, "#22d3ee");
        if (cyanSvg) overlayStage.appendChild(cyanSvg);

        xmlCode.textContent = data.svg;
        document.getElementById("svgMeta").textContent = `${data.width_mm} x ${data.height_mm} mm`;
        metricsBar.innerHTML = `
          <span>Mode: <strong>${data.resolved_mode}</strong></span>
          <span>Physical Size: <strong>${data.width_mm} x ${data.height_mm} mm</strong></span>
          <span>Outer / Holes / Features: <strong>${data.outer_count} / ${data.hole_count} / ${data.feature_count}</strong></span>
          <span>Circles / Arcs / Beziers: <strong>${data.circle_count} / ${data.arc_count} / ${data.bezier_count}</strong></span>
          <span>Time: <strong>${data.elapsed_ms} ms</strong></span>
        `;
      } catch (err) {
        errorBox.textContent = err.message;
      } finally {
        runBtn.disabled = false;
        runBtn.textContent = "Reconstruct Vector SVG";
      }
    }

    runBtn.onclick = runVectorize;
    downloadBtn.onclick = () => {
      if (!currentSvg) return;
      const blob = new Blob([currentSvg], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = currentFilename;
      a.click();
      URL.revokeObjectURL(url);
    };
  </script>
</body>
</html>
"""


@app.get("/", response_class=HTMLResponse)
def index() -> HTMLResponse:
    """Serve the CNC & Contour inspection web interface."""
    return HTMLResponse(content=_INDEX_HTML)
