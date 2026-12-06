import assert from 'node:assert/strict';
import test from 'node:test';
import { planSheetCamToolpathFromDocument } from './camToolpath';
import { exportVectorDocumentToDxf } from './dxfExporter';
import {
  assembleDecomposedVectorResult,
  detectRepeatMotifInstances,
  RegionCropSpec,
} from './rasterDecomposition';
import { RasterBuffer } from './types';
import { scaleCncVectorResult } from './vectorCache';
import { resolveWorldPrimitives } from './vectorDocument';

function makeCanvas(w: number, h: number): RasterBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  data.fill(255);
  return { width: w, height: h, data };
}

function drawBox(
  buf: RasterBuffer,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  stroke = 4,
): void {
  const fillLine = (ax: number, ay: number, bx: number, by: number) => {
    const steps = Math.max(Math.abs(bx - ax), Math.abs(by - ay)) * 2;
    const rad = stroke * 0.5;
    for (let i = 0; i <= steps; i++) {
      const t = steps === 0 ? 0 : i / steps;
      const cx = ax + (bx - ax) * t;
      const cy = ay + (by - ay) * t;
      for (let dy = -Math.ceil(rad); dy <= Math.ceil(rad); dy++) {
        for (let dx = -Math.ceil(rad); dx <= Math.ceil(rad); dx++) {
          if (dx * dx + dy * dy <= rad * rad + 0.3) {
            const px = Math.round(cx + dx);
            const py = Math.round(cy + dy);
            if (px >= 0 && px < buf.width && py >= 0 && py < buf.height) {
              const idx = (py * buf.width + px) * 4;
              buf.data[idx] = 15;
              buf.data[idx + 1] = 20;
              buf.data[idx + 2] = 30;
            }
          }
        }
      }
    }
  };
  fillLine(x0, y0, x1, y0);
  fillLine(x1, y0, x1, y1);
  fillLine(x1, y1, x0, y1);
  fillLine(x0, y1, x0, y0);
}

function drawDiamond(buf: RasterBuffer, cx: number, cy: number, rx: number, ry: number, stroke = 4) {
  const pts: Array<[number, number]> = [
    [cx, cy - ry],
    [cx + rx, cy],
    [cx, cy + ry],
    [cx - rx, cy],
  ];
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[(i + 1) % 4];
    const steps = Math.max(Math.abs(bx - ax), Math.abs(by - ay)) * 2;
    const rad = stroke * 0.5;
    for (let s = 0; s <= steps; s++) {
      const t = steps === 0 ? 0 : s / steps;
      const px = ax + (bx - ax) * t;
      const py = ay + (by - ay) * t;
      for (let dy = -Math.ceil(rad); dy <= Math.ceil(rad); dy++) {
        for (let dx = -Math.ceil(rad); dx <= Math.ceil(rad); dx++) {
          if (dx * dx + dy * dy <= rad * rad + 0.3) {
            const ix = Math.round(px + dx);
            const iy = Math.round(py + dy);
            if (ix >= 0 && ix < buf.width && iy >= 0 && iy < buf.height) {
              const idx = (iy * buf.width + ix) * 4;
              buf.data[idx] = 15;
              buf.data[idx + 1] = 20;
              buf.data[idx + 2] = 30;
            }
          }
        }
      }
    }
  }
}

function drawCircle(buf: RasterBuffer, cx: number, cy: number, r: number, stroke = 4) {
  const outer = r + stroke * 0.5;
  const inner = Math.max(0, r - stroke * 0.5);
  for (let y = Math.floor(cy - outer - 2); y <= Math.ceil(cy + outer + 2); y++) {
    for (let x = Math.floor(cx - outer - 2); x <= Math.ceil(cx + outer + 2); x++) {
      if (x < 0 || x >= buf.width || y < 0 || y >= buf.height) continue;
      const d = Math.hypot(x - cx, y - cy);
      const distOut = d - outer;
      const distIn = inner - d;
      const dist = Math.max(distOut, distIn);
      if (dist <= 0.75) {
        const cov = Math.max(0, Math.min(1, 0.75 - dist));
        const idx = (y * buf.width + x) * 4;
        const val = Math.round(255 * (1 - cov) + 15 * cov);
        buf.data[idx] = Math.min(buf.data[idx], val);
        buf.data[idx + 1] = Math.min(buf.data[idx + 1], val);
        buf.data[idx + 2] = Math.min(buf.data[idx + 2], val);
      }
    }
  }
}

function drawAsymmetricL(
  buf: RasterBuffer,
  x: number,
  y: number,
  w: number,
  h: number,
  flipX = false,
) {
  const stemX = flipX ? x + w * 0.72 : x + w * 0.28;
  const footX1 = flipX ? x + w * 0.22 : x + w * 0.78;
  const topY = y + h * 0.18;
  const botY = y + h * 0.82;
  drawBox(buf, stemX - 3, topY, stemX + 3, botY, 3);
  drawBox(buf, Math.min(stemX, footX1), botY - 5, Math.max(stemX, footX1), botY + 2, 3);
  drawCircle(buf, flipX ? x + w * 0.35 : x + w * 0.65, y + h * 0.34, 6, 3);
}

test('Phase 2 Pillar A: detects 3x3 motif grid and builds canonical MotifDefinition + instances', () => {
  const w = 360;
  const h = 360;
  const buf = makeCanvas(w, h);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const cx = 65 + c * 115;
      const cy = 65 + r * 115;
      drawDiamond(buf, cx, cy, 34, 34, 4);
      drawCircle(buf, cx, cy, 12, 3);
    }
  }

  const out = assembleDecomposedVectorResult({
    source: buf,
    targetWidthMm: 360,
    mode: 'polygonal_fretwork',
    decompositionMode: 'repeat_motif',
    repeatConfig: {
      masterCropNorm: { x: 20 / w, y: 20 / h, w: 90 / w, h: 90 / h },
      overrides: { enabled: true, groupEnabled: true, includeOuterBorder: false },
    },
  });

  assert.ok(out.detectionReport);
  assert.equal(out.detectionReport!.cols, 3);
  assert.equal(out.detectionReport!.rows, 3);
  assert.equal(out.detectionReport!.matchedCount, 9);
  assert.equal(out.result.document?.motifDefinitions?.length, 1);
  assert.equal(out.result.document?.motifInstances?.length, 9);
  assert.ok(out.result.svg.includes('<svg'));

  const dxf = exportVectorDocumentToDxf(out.result.document!);
  assert.ok(dxf.includes('LWPOLYLINE') || dxf.includes('LINE'));
  assert.ok(dxf.includes('CIRCLE'));
});

test('Phase 2 Pillar A: detects overlapping interlocking tiles and reports overlap % and shared-edge dedup', () => {
  const w = 380;
  const h = 240;
  const buf = makeCanvas(w, h);
  // Tile footprint ~100x100, horizontal pitch = 74px (~26% overlap)
  const tileW = 100;
  const pitchX = 74;
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 4; c++) {
      const x0 = 22 + c * pitchX;
      const y0 = 20 + r * 100;
      drawBox(buf, x0, y0, x0 + tileW, y0 + 92, 4);
      drawDiamond(buf, x0 + tileW * 0.5, y0 + 46, 28, 28, 3);
    }
  }

  const out = assembleDecomposedVectorResult({
    source: buf,
    targetWidthMm: 380,
    mode: 'polygonal_fretwork',
    decompositionMode: 'repeat_motif',
    repeatConfig: {
      masterCropNorm: { x: 18 / w, y: 16 / h, w: 108 / w, h: 100 / h },
      overrides: { enabled: true, groupEnabled: true, dedupeSharedEdges: true },
    },
  });

  assert.ok(out.detectionReport);
  assert.ok(out.detectionReport!.overlapPct >= 15, `expected overlapPct >= 15, got ${out.detectionReport!.overlapPct}`);
  assert.ok(
    out.detectionReport!.matches.some((m) => m.relation === 'overlapped'),
    'expected at least one overlapped match label',
  );
  assert.ok((out.result.decompositionSummary?.dedupedSharedEdges ?? 0) > 0);
});

test('Phase 2 Pillar A: detects half-step staggered brick row offset (~50%)', () => {
  const w = 420;
  const h = 260;
  const buf = makeCanvas(w, h);
  const pitchX = 100;
  const pitchY = 100;
  for (let r = 0; r < 2; r++) {
    const stagger = r % 2 === 1 ? pitchX * 0.5 : 0;
    for (let c = 0; c < 3; c++) {
      const cx = 65 + c * pitchX + stagger;
      const cy = 70 + r * pitchY;
      drawDiamond(buf, cx, cy, 30, 30, 4);
      drawCircle(buf, cx, cy, 10, 3);
    }
  }

  const master = makeCanvas(80, 80);
  drawDiamond(master, 40, 40, 30, 30, 4);
  drawCircle(master, 40, 40, 10, 3);

  const report = detectRepeatMotifInstances(buf, master, 420, {
    masterCropNorm: { x: 25 / w, y: 30 / h, w: 80 / w, h: 80 / h },
  });

  assert.ok(
    report.rowOffsetPct >= 40 && report.rowOffsetPct <= 60,
    `expected rowOffsetPct near 50%, got ${report.rowOffsetPct}`,
  );
  assert.ok(report.matches.some((m) => m.relation === 'staggered'));
});

test('Phase 2 Pillar A: detects mirrored alternation, clipped border tiles, and preserves unmatched differences', () => {
  const w = 360;
  const h = 240;
  const buf = makeCanvas(w, h);
  const tileW = 90;
  const tileH = 90;
  // Row 0: normal, mirrorX, normal, PLUS partially clipped right-border tile
  drawAsymmetricL(buf, 20, 20, tileW, tileH, false);
  drawAsymmetricL(buf, 115, 20, tileW, tileH, true);
  drawAsymmetricL(buf, 210, 20, tileW, tileH, false);
  drawAsymmetricL(buf, 305, 20, tileW, tileH, true); // Clipped at right edge (305+90 = 395 > 360)

  // Row 1: normal, GENUINELY DIFFERENT concentric rings, normal
  drawAsymmetricL(buf, 20, 125, tileW, tileH, false);
  drawCircle(buf, 160, 170, 32, 5);
  drawCircle(buf, 160, 170, 14, 4);
  drawAsymmetricL(buf, 210, 125, tileW, tileH, false);

  const master = makeCanvas(tileW, tileH);
  drawAsymmetricL(master, 0, 0, tileW, tileH, false);

  const report = detectRepeatMotifInstances(buf, master, 360, {
    masterCropNorm: { x: 20 / w, y: 20 / h, w: tileW / w, h: tileH / h },
  });

  assert.ok(report.matches.some((m) => m.relation === 'mirrored'), 'expected mirrored tile detection');
  assert.ok(report.unmatchedCount >= 1, 'expected genuinely different interior cell flagged as unmatched');
  assert.ok(report.matches.some((m) => m.relation === 'unmatched_variant' && !m.matched));
});

test('Phase 2 Pillar A: supports separate higher-res Master Tile raster against layout sheet', () => {
  const layout = makeCanvas(320, 320);
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 2; c++) {
      drawDiamond(layout, 85 + c * 145, 85 + r * 145, 42, 42, 4);
    }
  }
  const hiResTile = makeCanvas(200, 200);
  drawDiamond(hiResTile, 100, 100, 74, 74, 6);

  const out = assembleDecomposedVectorResult({
    source: layout,
    targetWidthMm: 400,
    mode: 'polygonal_fretwork',
    decompositionMode: 'repeat_motif',
    repeatConfig: {
      separateTileRaster: hiResTile,
      masterCropNorm: { x: 35 / 320, y: 35 / 320, w: 100 / 320, h: 100 / 320 },
      overrides: { enabled: true, groupEnabled: true },
    },
  });

  assert.ok(out.detectionReport);
  assert.equal(out.detectionReport!.matchedCount, 4);
  assert.equal(out.result.document?.motifDefinitions?.length, 1);
  assert.equal(out.result.document?.motifInstances?.length, 4);
});

test('Phase 2 Pillar B: Multi-Region Crop & Assembly produces mathematical Frame + Artwork + TextRegionHook and scales cleanly', () => {
  const w = 400;
  const h = 300;
  const buf = makeCanvas(w, h);
  // Outer border + central circle/diamond artwork
  drawBox(buf, 16, 16, 384, 284, 4);
  drawDiamond(buf, 200, 120, 45, 45, 5);
  drawCircle(buf, 200, 120, 16, 4);

  const regions: RegionCropSpec[] = [
    {
      id: 'frame-1',
      label: 'Outer Plaque',
      role: 'frame',
      cropNorm: { x: 0.04, y: 0.05, w: 0.92, h: 0.9 },
      enabled: true,
      frameOptions: {
        shape: 'rounded_rect',
        cornerRadiusMm: 10,
        mountingHoles: true,
        holeDiameterMm: 6,
      },
    },
    {
      id: 'art-1',
      label: 'Emblem',
      role: 'artwork',
      cropNorm: { x: 0.34, y: 0.2, w: 0.32, h: 0.42 },
      enabled: true,
      layer: 'inner_pockets',
    },
    {
      id: 'txt-1',
      label: 'Workshop Sign',
      role: 'text',
      cropNorm: { x: 0.2, y: 0.72, w: 0.6, h: 0.14 },
      enabled: true,
      textOptions: { label: 'WORKSHOP 01' },
    },
  ];

  const out = assembleDecomposedVectorResult({
    source: buf,
    targetWidthMm: 400,
    mode: 'polygonal_fretwork',
    decompositionMode: 'crop_regions',
    cropRegions: regions,
  });

  const doc = out.result.document!;
  assert.ok(doc);
  assert.equal(out.result.decompositionSummary?.frameCount, 1);
  assert.equal(out.result.decompositionSummary?.textRegionCount, 1);
  assert.equal(doc.metadata.textRegions?.length, 1);
  assert.equal(doc.metadata.textRegions![0].status, 'pending_phase3');
  assert.equal(doc.metadata.textRegions![0].label, 'WORKSHOP 01');

  const prims = resolveWorldPrimitives(doc);
  // Mathematical rounded-rect frame has circular_arc corner segments + 4 mounting holes
  const frameContour = prims.find((p) => p.id === 'frame-frame-1-outer');
  assert.ok(frameContour && frameContour.kind === 'contour');
  assert.ok(
    frameContour.segments.some((s) => s.kind === 'circular_arc'),
    'expected exact circular_arc corner fillets on mathematical rounded_rect frame',
  );
  const holes = prims.filter((p) => p.layer === 'holes' && p.kind === 'circle');
  assert.equal(holes.length, 4);

  // Verify affine scaling preserves proportions of frames & TextRegionHooks
  const scaled = scaleCncVectorResult(out.result, 800);
  assert.equal(scaled.widthMm, 800);
  assert.equal(scaled.textRegions?.[0].boundsMm.width, Number((doc.metadata.textRegions![0].boundsMm.width * 2).toFixed(3)));

  // Verify CAM planning & DXF export work cleanly on unified decomposed document
  const camPlan = planSheetCamToolpathFromDocument(doc, { kerfMm: 0.2 });
  assert.ok(camPlan.operations.length >= 5);
  assert.ok(camPlan.gcode.includes('G21'));

  const dxf = exportVectorDocumentToDxf(doc);
  assert.ok(dxf.includes('ARC'));
  assert.ok(dxf.includes('CIRCLE'));
});
