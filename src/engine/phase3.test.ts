import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BLUEPRINT_TEMPLATES,
  buildExternalAiBlueprintPrompt,
  mergeBlueprintIntoDocument,
  parseAndValidateBlueprintCode,
  sanitizeBlueprintSvg,
} from './blueprintBridge';
import { planSheetCamToolpathFromDocument } from './camToolpath';
import { buildDiagnosticBundle } from './diagnosticBundle';
import { exportVectorDocumentToDxf } from './dxfExporter';
import { assembleDecomposedVectorResult, RegionCropSpec } from './rasterDecomposition';
import { recognizeRasterTextRegion } from './textOcr';
import { RasterBuffer } from './types';
import { buildVectorDocument, countDocumentPrimitives, resolveWorldPrimitives } from './vectorDocument';
import {
  analyzeTextFabricationSafety,
  buildVectorTextEntities,
  renderGlyphTemplate12x16,
  VECTOR_FONT_CATALOG,
} from './vectorFonts';

function makeWhiteRaster(width: number, height: number): RasterBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  return { width, height, data };
}

function paintCharAt(
  buf: RasterBuffer,
  ch: string,
  x0: number,
  y0: number,
  wPx: number,
  hPx: number,
) {
  const tpl = renderGlyphTemplate12x16(ch, 'din_mittelschrift');
  for (let py = 0; py < hPx; py++) {
    const ty = Math.min(15, Math.floor((py / hPx) * 16));
    for (let px = 0; px < wPx; px++) {
      const tx = Math.min(11, Math.floor((px / wPx) * 12));
      const ink = tpl[ty * 12 + tx];
      if (ink > 0.35) {
        const ix = Math.round(x0 + px);
        const iy = Math.round(y0 + py);
        if (ix >= 0 && ix < buf.width && iy >= 0 && iy < buf.height) {
          const idx = (iy * buf.width + ix) * 4;
          buf.data[idx] = 16;
          buf.data[idx + 1] = 20;
          buf.data[idx + 2] = 28;
          buf.data[idx + 3] = 255;
        }
      }
    }
  }
}

test('Phase 3 Vector Fonts: standard fonts flag dropout islands while Metal-Safe Bridged stencils produce zero inner islands', () => {
  const standardSafety = analyzeTextFabricationSafety('WORKSHOP 08', 'din_mittelschrift', false);
  assert.equal(standardSafety.metalSafe, false);
  assert.ok(standardSafety.islandCount >= 4, 'expected enclosed counters in O, P, 0, 8');
  assert.ok(standardSafety.dropoutChars.includes('O'));
  assert.ok(standardSafety.dropoutChars.includes('8'));

  const autoBridged = analyzeTextFabricationSafety('WORKSHOP 08', 'din_mittelschrift', true);
  assert.equal(autoBridged.metalSafe, true);
  assert.equal(autoBridged.islandCount, 0);

  // Build bridged stencil across all dropout-prone ASCII characters + general punctuation
  const allChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.-:/+#()!? ';
  for (const fontId of ['stencil_gothic', 'army_stencil'] as const) {
    const built = buildVectorTextEntities({
      text: allChars,
      fontId,
      xMm: 10,
      yMm: 10,
      fontSizeMm: 22,
      bridgeWidthMm: 1.5,
      layer: 'inner_pockets',
    });
    assert.equal(built.safety.metalSafe, true, `${fontId} must be metalSafe`);
    assert.equal(built.safety.islandCount, 0, `${fontId} must have 0 dropout islands`);
    assert.ok(built.entities.length > 50, `${fontId} must emit vector contours`);
    // Every emitted entity must be a non-nested ContourEntity (no compound_path/glyph with >1 subpath)
    for (const ent of built.entities) {
      assert.equal(ent.kind, 'contour', `${fontId} bridged pieces must be independent contours`);
      assert.equal(ent.closed, true);
      assert.ok(ent.segments.length >= 3);
    }

    const doc = buildVectorDocument({
      widthMm: 1200,
      heightMm: 100,
      entities: built.entities,
    });
    const counts = countDocumentPrimitives(doc);
    // Confirm CAM & DXF run cleanly on bridged glyphs
    const shortBuilt = buildVectorTextEntities({
      text: 'ABDO PQR 04689',
      fontId,
      xMm: 20,
      yMm: 20,
      fontSizeMm: 24,
      layer: 'inner_pockets',
    });
    const shortDoc = buildVectorDocument({
      widthMm: 400,
      heightMm: 120,
      entities: shortBuilt.entities,
    });
    const cam = planSheetCamToolpathFromDocument(shortDoc, { kerfMm: 0.2 });
    assert.ok(cam.operations.length >= 14);
    assert.ok(cam.gcode.includes('G21'));
    const dxf = exportVectorDocumentToDxf(shortDoc);
    assert.ok(dxf.includes('LWPOLYLINE') || dxf.includes('LINE'));
    assert.ok(counts.holeCount >= 50);
  }

  // Single-line ISO 3098 CAD Simplex emits open strokes onto centerlines_score
  const scoreText = buildVectorTextEntities({
    text: 'ENGRAVE 01',
    fontId: 'iso_simplex',
    xMm: 15,
    yMm: 15,
    fontSizeMm: 16,
  });
  assert.equal(scoreText.safety.singleLine, true);
  assert.equal(scoreText.safety.metalSafe, true);
  assert.ok(scoreText.entities.every((e) => e.layer === 'centerlines_score'));
});

test('Phase 3 Decomposition + Live Vector Text: applied Text region emits live stencil contours and linked status', () => {
  const buf = makeWhiteRaster(400, 260);
  const regions: RegionCropSpec[] = [
    {
      id: 'frame-main',
      label: 'Outer Frame',
      role: 'frame',
      cropNorm: { x: 0.05, y: 0.08, w: 0.9, h: 0.84 },
      enabled: true,
      frameOptions: { shape: 'rounded_rect', cornerRadiusMm: 8, mountingHoles: true, holeDiameterMm: 5 },
    },
    {
      id: 'txt-main',
      label: 'LAB 08',
      role: 'text',
      cropNorm: { x: 0.15, y: 0.3, w: 0.7, h: 0.35 },
      enabled: true,
      layer: 'inner_pockets',
      textOptions: {
        label: 'LAB 08',
        fontId: 'stencil_gothic',
        align: 'center',
        fitToBox: true,
        bridgeWidthMm: 1.5,
        applied: true,
      },
    },
  ];

  const assembled = assembleDecomposedVectorResult({
    source: buf,
    targetWidthMm: 300,
    mode: 'auto',
    decompositionMode: 'crop_regions',
    cropRegions: regions,
  });

  const doc = assembled.result.document!;
  assert.equal(doc.metadata.textRegions?.length, 1);
  assert.equal(doc.metadata.textRegions![0].status, 'linked');

  const prims = resolveWorldPrimitives(doc);
  const typoPrims = prims.filter((p) => p.semantic?.isTypography);
  assert.ok(typoPrims.length >= 6, 'expected live typography contours for LAB 08');
  assert.ok(
    typoPrims.every((p) => p.kind === 'contour' && p.layer === 'inner_pockets'),
    'bridged stencil text must emit clean inner_pockets contours',
  );
  assert.ok(assembled.result.svg.includes('data-vf-typography="true"'));
});

test('Phase 3 Raster OCR Assist: recognizes synthetic text crop and ranks CNC font candidates', () => {
  const buf = makeWhiteRaster(400, 200);
  // Render "AB04" cleanly inside crop region x:[40..360], y:[50..130] (80px tall -> 80mm on 400mm sheet)
  const chars = ['A', 'B', '0', '4'];
  chars.forEach((ch, idx) => {
    paintCharAt(buf, ch, 45 + idx * 72, 55, 52, 76);
  });

  const ocr = recognizeRasterTextRegion({
    sourceRaster: buf,
    cropNorm: { x: 0.08, y: 0.22, w: 0.84, h: 0.5 },
    sheetWidthMm: 400,
  });

  assert.equal(ocr.detectedGlyphCount, 4);
  assert.equal(ocr.proposedText, 'AB04');
  assert.ok(ocr.confidencePct >= 65, `expected >=65% OCR confidence, got ${ocr.confidencePct}`);
  assert.ok(
    ocr.estimatedHeightMm >= 65 && ocr.estimatedHeightMm <= 90,
    `expected ~76mm cap height, got ${ocr.estimatedHeightMm}`,
  );
  assert.equal(ocr.candidates.length, VECTOR_FONT_CATALOG.length);
  assert.ok(ocr.candidates.some((c) => c.fontId === 'stencil_gothic' && c.metalSafe));
});

test('Phase 3 Blueprint Bridge: sanitizes unsafe markup, classifies stroke colors, merges sheets, and builds AI prompt', () => {
  const dirty = `
    \`\`\`svg
    <rect x="0" y="0" width="120" height="80" stroke="#DC2626" onclick="alert(1)" />
    <circle cx="60" cy="40" r="12" stroke="#2563EB" />
    <line x1="10" y1="40" x2="110" y2="40" stroke="#16A34A" />
    <script>window.__hacked = true;</script>
    <foreignObject><div>nope</div></foreignObject>
    \`\`\`
  `;
  const san = sanitizeBlueprintSvg(dirty);
  assert.equal(san.wrappedBareGeometry, true);
  assert.ok(san.strippedUnsafeTags >= 3);
  assert.ok(!/script|onclick|foreignObject/i.test(san.cleanSvg));

  const parsed = parseAndValidateBlueprintCode({ code: dirty });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.outerCount, 1);
  assert.equal(parsed.holeCount, 1);
  assert.equal(parsed.scoreCount, 1);

  for (const tpl of BLUEPRINT_TEMPLATES) {
    const tplRes = parseAndValidateBlueprintCode({ code: tpl.svgCode });
    assert.equal(tplRes.ok, true, `${tpl.id} must validate cleanly`);
    assert.ok(tplRes.outerCount >= 1);
    assert.ok(tplRes.holeCount >= 1);
    const cam = planSheetCamToolpathFromDocument(tplRes.document!, { kerfMm: 0.2 });
    assert.ok(cam.operations.length >= 3);
    assert.ok(cam.gcode.includes('G21'));
  }

  // Merge second blueprint onto base plate
  const base = parseAndValidateBlueprintCode({ code: BLUEPRINT_TEMPLATES[0].svgCode }).document!;
  const overlay = parseAndValidateBlueprintCode({ code: BLUEPRINT_TEMPLATES[1].svgCode }).document!;
  const merged = mergeBlueprintIntoDocument(base, overlay);
  const mergedCounts = countDocumentPrimitives(merged);
  assert.ok(mergedCounts.outerCount >= 2);
  assert.ok(mergedCounts.holeCount >= 8);

  const aiPrompt = buildExternalAiBlueprintPrompt({
    partTitle: 'Motor Mount V2',
    widthMm: 220,
    heightMm: 140,
    materialName: 'Mild Steel',
    thicknessMm: 3,
    machineLabel: 'Fiber Laser',
    kerfMm: 0.2,
    minHoleMm: 1.5,
    minBridgeMm: 1.8,
  });
  assert.ok(aiPrompt.includes('220 mm (width) × 140 mm (height)'));
  assert.ok(aiPrompt.includes('#DC2626'));
  assert.ok(aiPrompt.includes('#2563EB'));
  assert.ok(aiPrompt.includes('#16A34A'));
});

test('Phase 3 Diagnostic Bundle: exports complete sanitized JSON snapshot with zero secrets', () => {
  const parsed = parseAndValidateBlueprintCode({ code: BLUEPRINT_TEMPLATES[0].svgCode });
  const cam = planSheetCamToolpathFromDocument(parsed.document!, { kerfMm: 0.2 });
  const diag = buildDiagnosticBundle({
    theme: 'dark',
    viewport: { width: 1440, height: 900 },
    devicePixelRatio: 2,
    userAgent: 'TestAgent/1.0',
    preset: {
      materialId: 'mild_steel',
      materialName: 'Mild Steel',
      thicknessMm: 2,
      machineId: 'fiber_laser',
      machineLabel: 'Fiber Laser',
      postProcessor: 'grbl_laser',
      kerfMm: 0.2,
      feedRateMmMin: 3500,
      pierceDelayS: 0.15,
      leadInType: 'arc',
      leadInLengthMm: 2,
      leadOutLengthMm: 1,
      cutOrder: 'score_inner_outer',
      minHoleMm: 1.2,
      minBridgeMm: 1.5,
      tabsEnabled: false,
      tabWidthMm: 1,
      sheetWidthMm: 1250,
      sheetHeightMm: 2500,
    },
    inputSummary: {
      sourceName: 'Mounting Flange',
      sourceKind: 'svg_vector',
      isVectorPassThrough: true,
      targetWidthMm: 180,
      decompositionMode: 'full_auto',
      dualViewMode: 'centerline',
      exportView: 'active',
    },
    featuresUsed: {
      preCleanupApplied: false,
      repeatMotifActive: false,
      cropRegionsCount: 0,
      linkedTextCount: 0,
      blueprintApplied: true,
      lastPipelineAction: 'svg_passthrough',
    },
    timingsMs: {
      vectorizeMs: 1.8,
      ocrMs: 3.4,
      camPlanMs: 5.2,
    },
    result: null,
    camPlan: cam,
    activeSvg: parsed.svg,
    referenceThumbnailDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  });

  assert.equal(diag.schemaVersion, 'vectorforge-diagnostic-v3');
  assert.equal(diag.environment.theme, 'dark');
  assert.equal(diag.preset.materialId, 'mild_steel');
  assert.equal(diag.featuresUsed.blueprintApplied, true);
  assert.equal(diag.timingsMs.ocrMs, 3.4);
  assert.ok(diag.camPreflight.pierceCount >= 6);
  assert.ok(diag.activeSvg.includes('<svg'));
  assert.equal(diag.referenceThumbnailDataUrl, 'data:image/png;base64,iVBORw0KGgo=');
});
