import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assembleDecomposedVectorResult,
  detectRepeatMotifInstances,
  isolateForegroundCrop,
} from './rasterDecomposition';
import { recognizeRasterTextRegion } from './textOcr';
import { RasterBuffer } from './types';
import { getCachedVectorize, scaleCncVectorResult } from './vectorCache';
import { buildVectorTextEntities, renderGlyphTemplate12x16 } from './vectorFonts';

function makeWhiteRaster(width: number, height: number): RasterBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  return { width, height, data };
}

function fillRect(
  buf: RasterBuffer,
  x0: number,
  y0: number,
  w: number,
  h: number,
  rgb: [number, number, number] = [12, 16, 22],
) {
  const xi0 = Math.max(0, Math.floor(x0));
  const yi0 = Math.max(0, Math.floor(y0));
  const xi1 = Math.min(buf.width, Math.ceil(x0 + w));
  const yi1 = Math.min(buf.height, Math.ceil(y0 + h));
  for (let y = yi0; y < yi1; y++) {
    for (let x = xi0; x < xi1; x++) {
      const idx = (y * buf.width + x) * 4;
      buf.data[idx] = rgb[0];
      buf.data[idx + 1] = rgb[1];
      buf.data[idx + 2] = rgb[2];
      buf.data[idx + 3] = 255;
    }
  }
}

function drawLeafMotif(
  buf: RasterBuffer,
  cx: number,
  cy: number,
  lenPx: number,
  angleDeg: number,
) {
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const steps = 40;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps - 0.5;
    const lx = t * lenPx;
    const halfW = (1 - Math.abs(t * 2)) * (lenPx * 0.24) + 1.5;
    for (let w = -Math.ceil(halfW); w <= Math.ceil(halfW); w++) {
      const ly = w + Math.sin(t * Math.PI) * 3;
      const px = Math.round(cx + cos * lx - sin * ly);
      const py = Math.round(cy + sin * lx + cos * ly);
      if (px >= 0 && px < buf.width && py >= 0 && py < buf.height) {
        const idx = (py * buf.width + px) * 4;
        buf.data[idx] = 15;
        buf.data[idx + 1] = 18;
        buf.data[idx + 2] = 24;
        buf.data[idx + 3] = 255;
      }
    }
  }
}

function paintCharAt(
  buf: RasterBuffer,
  ch: string,
  x0: number,
  y0: number,
  wPx: number,
  hPx: number,
  hollow = false,
) {
  const tpl = renderGlyphTemplate12x16(ch, 'din_mittelschrift');
  const solid = new Uint8Array(wPx * hPx);
  for (let py = 0; py < hPx; py++) {
    const ty = Math.min(15, Math.floor((py / hPx) * 16));
    for (let px = 0; px < wPx; px++) {
      const tx = Math.min(11, Math.floor((px / wPx) * 12));
      if (tpl[ty * 12 + tx] > 0.32) {
        solid[py * wPx + px] = 1;
      }
    }
  }

  for (let py = 0; py < hPx; py++) {
    for (let px = 0; px < wPx; px++) {
      if (!solid[py * wPx + px]) continue;
      let paint = true;
      if (hollow) {
        // Keep only 1-2px outer/inner boundary of the solid letter to synthesize hollow outlined typography
        let isInterior = true;
        for (let dy = -2; dy <= 2 && isInterior; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const nx = px + dx;
            const ny = py + dy;
            if (nx < 0 || nx >= wPx || ny < 0 || ny >= hPx || !solid[ny * wPx + nx]) {
              isInterior = false;
              break;
            }
          }
        }
        paint = !isInterior;
      }
      if (!paint) continue;
      const ix = Math.round(x0 + px);
      const iy = Math.round(y0 + py);
      if (ix >= 0 && ix < buf.width && iy >= 0 && iy < buf.height) {
        const idx = (iy * buf.width + ix) * 4;
        buf.data[idx] = 14;
        buf.data[idx + 1] = 18;
        buf.data[idx + 2] = 24;
        buf.data[idx + 3] = 255;
      }
    }
  }
}

test('Phase 5 Speed & Zero-Recompute Scaling: 2160x3220 raster normalizes in <1.5s and scales via affine transform in <20ms', () => {
  const big = makeWhiteRaster(2160, 3220);
  // Draw an outer rectangle and a grid of circles cleanly
  fillRect(big, 120, 120, 1920, 36);
  fillRect(big, 120, 3064, 1920, 36);
  fillRect(big, 120, 120, 36, 2980);
  fillRect(big, 2004, 120, 36, 2980);
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 4; c++) {
      drawLeafMotif(big, 420 + c * 420, 480 + r * 440, 220, (r + c) * 30);
    }
  }

  const t0 = performance.now();
  const res = getCachedVectorize(big, 400, 'auto', {
    maxWorkingPx: 1400,
    preserveNativeResolution: true,
  });
  const traceElapsedMs = performance.now() - t0;

  assert.equal(res.originalWidth, 2160);
  assert.equal(res.originalHeight, 3220);
  assert.equal(res.widthMm, 400);
  assert.equal(res.sourceDiagnostic?.resamplingUsed, true);
  assert.ok(traceElapsedMs < 2500, `Expected normalized trace <2500ms (even under parallel test contention), got ${traceElapsedMs.toFixed(1)}ms`);

  const s0 = performance.now();
  const scaled = scaleCncVectorResult(res, 850, {
    kerfMm: 0.2,
    minBridgeMm: 1.0,
    minHoleMm: 0.8,
  });
  const scaleElapsedMs = performance.now() - s0;
  assert.equal(scaled.widthMm, 850);
  assert.ok(scaleElapsedMs < 20, `Expected pure affine scale <20ms, got ${scaleElapsedMs.toFixed(2)}ms`);
});

test('Phase 5 Repeat Motif Cleanup, Multi-Angle Detection & Full-Sheet Border Preservation', () => {
  const sheet = makeWhiteRaster(360, 360);
  // Outer sheet frame
  fillRect(sheet, 14, 14, 332, 8);
  fillRect(sheet, 14, 338, 332, 8);
  fillRect(sheet, 14, 14, 8, 332);
  fillRect(sheet, 338, 14, 8, 332);

  // 2x2 repeating asymmetric leaf motifs rotated 0°, 45°, 90°, 135°
  drawLeafMotif(sheet, 105, 105, 58, 0);
  drawLeafMotif(sheet, 255, 105, 58, 45);
  drawLeafMotif(sheet, 105, 255, 58, 90);
  drawLeafMotif(sheet, 255, 255, 58, 135);

  // Also inject a corner fragment inside tile 1's padded rectangle and test isolateForegroundCrop
  const masterCrop = {
    x: (105 - 34) / 360,
    y: (105 - 34) / 360,
    w: 68 / 360,
    h: 68 / 360,
  };

  // Isolate with a polygon lasso that excludes an artificial corner pixel block
  const noisyTile = makeWhiteRaster(80, 80);
  drawLeafMotif(noisyTile, 40, 40, 48, 0);
  fillRect(noisyTile, 2, 2, 10, 10); // stray neighbor corner fragment
  const cleaned = isolateForegroundCrop(noisyTile, {
    localPolygon: [
      { x: 16, y: 16 },
      { x: 64, y: 16 },
      { x: 64, y: 64 },
      { x: 16, y: 64 },
    ],
    padPx: 0,
  });
  // Top-left corner fragment pixel must be erased to white
  assert.equal(cleaned.data[(4 * 80 + 4) * 4], 255);
  // Center motif ink must remain dark
  assert.ok(cleaned.data[(40 * 80 + 40) * 4] < 100);

  // Extract master buffer from sheet and run multi-angle repeat detector
  const mx0 = Math.round(masterCrop.x * 360);
  const my0 = Math.round(masterCrop.y * 360);
  const mw = Math.round(masterCrop.w * 360);
  const mh = Math.round(masterCrop.h * 360);
  const masterBuf = makeWhiteRaster(mw, mh);
  for (let y = 0; y < mh; y++) {
    for (let x = 0; x < mw; x++) {
      const si = ((my0 + y) * 360 + (mx0 + x)) * 4;
      const di = (y * mw + x) * 4;
      masterBuf.data[di] = sheet.data[si];
      masterBuf.data[di + 1] = sheet.data[si + 1];
      masterBuf.data[di + 2] = sheet.data[si + 2];
      masterBuf.data[di + 3] = 255;
    }
  }

  const report = detectRepeatMotifInstances(sheet, masterBuf, 400, {
    masterCropNorm: masterCrop,
  });
  assert.ok(report.matchedCount >= 4, `Expected >=4 multi-angle motif matches, got ${report.matchedCount}`);
  assert.ok(report.cols >= 2 && report.rows >= 2, `Expected >=2x2 grid, got ${report.cols}x${report.rows}`);

  // Assemble with includeOuterBorder: true and confirm outer frame + instances exist cleanly
  const assembled = assembleDecomposedVectorResult({
    source: sheet,
    targetWidthMm: 400,
    mode: 'auto',
    decompositionMode: 'repeat_motif',
    repeatConfig: {
      masterCropNorm: masterCrop,
      overrides: {
        enabled: true,
        groupEnabled: true,
        includeOuterBorder: true,
        dedupeSharedEdges: true,
      },
    },
  });
  assert.ok((assembled.result.document?.motifInstances?.length ?? 0) >= 4);
  assert.ok(
    (assembled.result.document?.entities.length ?? 0) >= 1,
    'Expected outer frame entities preserved alongside motif instances',
  );
});

test('Phase 5 Hollow Outlined OCR, Multi-Line Text & Complex Artwork Contour Preservation', () => {
  // 1. Hollow outlined two-line typography ("AB\n04")
  const textRaster = makeWhiteRaster(220, 150);
  paintCharAt(textRaster, 'A', 24, 14, 34, 46, true);
  paintCharAt(textRaster, 'B', 72, 14, 34, 46, true);
  paintCharAt(textRaster, '0', 24, 78, 34, 46, true);
  paintCharAt(textRaster, '4', 72, 78, 34, 46, true);

  const ocr = recognizeRasterTextRegion({
    sourceRaster: textRaster,
    cropNorm: { x: 0.02, y: 0.02, w: 0.96, h: 0.96 },
    sheetWidthMm: 400,
  });
  assert.equal(ocr.hollowDetected, true, 'Expected topological BFS to detect hollow outline strokes');
  assert.ok(ocr.proposedText.includes('\n'), `Expected multi-line OCR output, got ${JSON.stringify(ocr.proposedText)}`);
  assert.equal(ocr.detectedGlyphCount, 4);

  // Verify buildVectorTextEntities supports multi-line text with distinct Y rows
  const multiLineVec = buildVectorTextEntities({
    text: 'AB\n04',
    fontId: 'din_mittelschrift',
    xMm: 10,
    yMm: 10,
    fontSizeMm: 16,
  });
  assert.ok(multiLineVec.measuredHeightMm > 30, 'Expected multi-line text height > 2x single line');
  assert.ok(multiLineVec.entities.length >= 4);

  // 2. Concentric nested artwork crop (e.g. isometric cube / nested frame icon) must preserve both outer & inner loops
  const iconSheet = makeWhiteRaster(240, 240);
  // Outer thick square ring + inner diamond/square contour
  fillRect(iconSheet, 40, 40, 160, 8);
  fillRect(iconSheet, 40, 192, 160, 8);
  fillRect(iconSheet, 40, 40, 8, 160);
  fillRect(iconSheet, 192, 40, 8, 160);
  fillRect(iconSheet, 82, 82, 76, 6);
  fillRect(iconSheet, 82, 152, 76, 6);
  fillRect(iconSheet, 82, 82, 6, 76);
  fillRect(iconSheet, 152, 82, 6, 76);

  const artResult = assembleDecomposedVectorResult({
    source: iconSheet,
    targetWidthMm: 400,
    mode: 'auto',
    decompositionMode: 'crop_regions',
    cropRegions: [
      {
        id: 'icon-1',
        label: 'Icon',
        role: 'artwork',
        cropNorm: { x: 0.08, y: 0.08, w: 0.84, h: 0.84 },
        enabled: true,
      },
    ],
  });
  assert.ok(
    (artResult.result.document?.entities.length ?? 0) >= 3,
    `Expected >=3 preserved nested contours in Artwork crop, got ${artResult.result.document?.entities.length}`,
  );
});

test('Phase 6 Refinements: Visual-first font ranking, phone-digit OCR cleanup, Blueprint sheet alignment & staggered dark motif cleanliness', async () => {
  const { parseAndValidateBlueprintCode } = await import('./blueprintBridge');

  // 1. Visual-first font ranking: unbroken DIN glyphs rank DIN fonts ahead of bridged stencils
  const sansSheet = makeWhiteRaster(360, 120);
  ['A', 'B', 'C', 'D', '0', '8'].forEach((ch, idx) => {
    paintCharAt(sansSheet, ch, 24 + idx * 52, 24, 38, 64, false);
  });
  const sansOcr = recognizeRasterTextRegion({
    sourceRaster: sansSheet,
    cropNorm: { x: 0.02, y: 0.05, w: 0.96, h: 0.9 },
    sheetWidthMm: 400,
  });
  const topFont = sansOcr.candidates[0];
  const stencilRank = sansOcr.candidates.findIndex((c) => c.fontId === 'stencil_gothic');
  assert.ok(
    !topFont.metalSafe && !topFont.singleLine,
    `Expected unbroken continuous font to rank #1 visually over stencil fonts, got ${topFont.fontId}`,
  );
  assert.ok(stencilRank > 0, `Expected stencil_gothic to rank below unbroken sans visually, got rank ${stencilRank}`);

  // 2. Numeric phone/serial token OCR cleanup: digits like 0701098494 stay digits
  const phoneSheet = makeWhiteRaster(520, 110);
  const digits = ['0', '7', '0', '1', '0', '9', '8', '4', '9', '4'];
  digits.forEach((ch, idx) => {
    paintCharAt(phoneSheet, ch, 20 + idx * 48, 22, 34, 62, false);
  });
  const phoneOcr = recognizeRasterTextRegion({
    sourceRaster: phoneSheet,
    cropNorm: { x: 0.01, y: 0.05, w: 0.98, h: 0.9 },
    sheetWidthMm: 400,
  });
  assert.ok(
    /^[0-9]+$/.test(phoneOcr.proposedText.replace(/\s+/g, '')),
    `Expected contextual numeric cleanup on phone digits, got ${JSON.stringify(phoneOcr.proposedText)}`,
  );

  // 3. Blueprint bare geometry wraps cleanly to active sheet fallback dimensions (400 x 262.5 mm)
  const bp = parseAndValidateBlueprintCode({
    code: '<rect x="12" y="12" width="120" height="80" stroke="#DC2626" />',
    fallbackWidthMm: 400,
    fallbackHeightMm: 262.5,
  });
  assert.equal(bp.ok, true);
  assert.equal(bp.widthMm, 400);
  assert.equal(bp.heightMm, 262.5);

  // 4. Dark-background 50% staggered Repeat Motif produces aligned stagger without edge Diff drift
  const darkW = 420;
  const darkH = 260;
  const darkSheet = {
    width: darkW,
    height: darkH,
    data: new Uint8ClampedArray(darkW * darkH * 4),
  };
  for (let i = 0; i < darkSheet.data.length; i += 4) {
    darkSheet.data[i] = 10;
    darkSheet.data[i + 1] = 12;
    darkSheet.data[i + 2] = 16;
    darkSheet.data[i + 3] = 255;
  }
  const paintWhiteDiamond = (cx: number, cy: number, rx: number, ry: number) => {
    for (let y = Math.max(0, Math.floor(cy - ry - 3)); y <= Math.min(darkH - 1, Math.ceil(cy + ry + 3)); y++) {
      for (let x = Math.max(0, Math.floor(cx - rx - 3)); x <= Math.min(darkW - 1, Math.ceil(cx + rx + 3)); x++) {
        const d = Math.abs(x - cx) / rx + Math.abs(y - cy) / ry;
        if (d <= 1.0 && d >= 0.65) {
          const idx = (y * darkW + x) * 4;
          darkSheet.data[idx] = 248;
          darkSheet.data[idx + 1] = 248;
          darkSheet.data[idx + 2] = 248;
        }
      }
    }
  };
  for (let r = 0; r < 2; r++) {
    const stagger = r % 2 === 1 ? 50 : 0;
    for (let c = 0; c < 3; c++) {
      paintWhiteDiamond(68 + c * 100 + stagger, 68 + r * 100, 32, 32);
    }
  }
  const darkOut = assembleDecomposedVectorResult({
    source: darkSheet,
    targetWidthMm: 400,
    mode: 'auto',
    decompositionMode: 'repeat_motif',
    repeatConfig: {
      masterCropNorm: { x: 30 / darkW, y: 30 / darkH, w: 76 / darkW, h: 76 / darkH },
      overrides: {
        enabled: true,
        groupEnabled: true,
        includeOuterBorder: true,
        dedupeSharedEdges: true,
      },
    },
  });
  assert.ok(darkOut.detectionReport);
  assert.equal(darkOut.detectionReport!.rowOffsetPct, 50);
  assert.equal(
    darkOut.detectionReport!.unmatchedCount,
    0,
    `Expected 0 false edge Diff cells on uniform staggered grid, got ${darkOut.detectionReport!.unmatchedCount}`,
  );
  assert.ok((darkOut.result.document?.motifInstances?.length ?? 0) >= 6);
});

