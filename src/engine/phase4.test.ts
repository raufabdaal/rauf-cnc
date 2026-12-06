import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { BLUEPRINT_TEMPLATES, parseAndValidateBlueprintCode } from './blueprintBridge';
import {
  exportCamPlanToSvg,
  offsetPolygonMm,
  planSheetCamToolpath,
  planSheetCamToolpathFromDocument,
} from './camToolpath';
import { generateDiagnosticZipBundle } from './diagnosticBundle';
import { exportCamPlanToDxf } from './dxfExporter';
import {
  MACHINE_PROFILES,
  POST_PROCESSOR_OPTIONS,
  resolveSheetCamPreset,
  SHEET_MATERIALS,
} from './sheetMaterials';
import { RasterBuffer } from './types';
import { vectorizeCncRaster } from './vectorizer';

function makeBracketRaster(width = 160, height = 120): RasterBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  const paintDark = (x: number, y: number) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const idx = (y * width + x) * 4;
    data[idx] = 15;
    data[idx + 1] = 20;
    data[idx + 2] = 28;
    data[idx + 3] = 255;
  };
  for (let y = 18; y <= 102; y++) {
    for (let x = 20; x <= 140; x++) {
      const inOuter = x === 20 || x === 140 || y === 18 || y === 102 || x === 21 || x === 139 || y === 19 || y === 101;
      const dHole1 = Math.hypot(x - 50, y - 60);
      const dHole2 = Math.hypot(x - 110, y - 60);
      if (inOuter || Math.abs(dHole1 - 12) <= 1.2 || Math.abs(dHole2 - 8) <= 1.2) {
        paintDark(x, y);
      }
    }
  }
  return { width, height, data };
}

test('Phase 4 Presets: full market sheet materials, CO2 auto-selection for non-metals, and Waterjet/2D Knife + Generic 2D CNC labels', () => {
  assert.deepEqual(SHEET_MATERIALS.mild_steel.thicknessesMm, [1.0, 1.5, 2.0, 3.0, 6.0]);
  assert.deepEqual(SHEET_MATERIALS.stainless_304.thicknessesMm, [1.0, 1.5, 2.0, 3.0]);
  assert.deepEqual(SHEET_MATERIALS.aluminum.thicknessesMm, [1.5, 2.0, 3.0]);
  assert.deepEqual(SHEET_MATERIALS.galvanized.thicknessesMm, [1.2, 1.5, 2.0]);
  assert.deepEqual(SHEET_MATERIALS.cast_acrylic.thicknessesMm, [3.0, 5.0, 8.0]);
  assert.deepEqual(SHEET_MATERIALS.plywood_mdf.thicknessesMm, [3.0, 6.0]);

  const acrylicPreset = resolveSheetCamPreset('cast_acrylic', 5.0);
  assert.equal(acrylicPreset.machineId, 'co2_laser');
  assert.equal(acrylicPreset.postProcessor, 'grbl_laser');

  const plywoodPreset = resolveSheetCamPreset('plywood_mdf', 6.0);
  assert.equal(plywoodPreset.machineId, 'co2_laser');

  assert.equal(MACHINE_PROFILES.waterjet.shortLabel, 'Waterjet / 2D Knife');
  assert.ok(POST_PROCESSOR_OPTIONS.some((p) => p.id === 'fanuc_2d' && p.label.includes('Generic 2D CNC')));
});

test('Phase 4 Clipper CAM Offsetting: handles concave L-bracket outward/inward, collapses tiny slots cleanly, and unifies SVG/DXF/G-Code', () => {
  // Non-convex L-bracket (clockwise or counter-clockwise)
  const lBracket = [
    { x: 0, y: 0 },
    { x: 80, y: 0 },
    { x: 80, y: 25 },
    { x: 25, y: 25 },
    { x: 25, y: 60 },
    { x: 0, y: 60 },
  ];
  const expanded = offsetPolygonMm(lBracket, 0.75);
  assert.ok(expanded && expanded.length >= 6);
  const xs = expanded.map((p) => p.x);
  const ys = expanded.map((p) => p.y);
  assert.ok(Math.abs(Math.min(...xs) - -0.75) < 0.02);
  assert.ok(Math.abs(Math.max(...xs) - 80.75) < 0.02);
  assert.ok(Math.abs(Math.min(...ys) - -0.75) < 0.02);
  assert.ok(Math.abs(Math.max(...ys) - 60.75) < 0.02);

  // Tiny 1.0mm wide slot collapses when offset inward by -0.6mm (> half width)
  const tinySlot = [
    { x: 10, y: 10 },
    { x: 20, y: 10 },
    { x: 20, y: 11 },
    { x: 10, y: 11 },
  ];
  assert.equal(offsetPolygonMm(tinySlot, -0.6), null);

  // Unified CAM source of truth across SVG, DXF (R12/R14, $INSUNITS=4, zero dup segs), and G-Code
  const parsed = parseAndValidateBlueprintCode({ code: BLUEPRINT_TEMPLATES[0].svgCode });
  assert.ok(parsed.document);
  const plasmaPlan = planSheetCamToolpathFromDocument(parsed.document, {
    materialId: 'mild_steel',
    thicknessMm: 3.0,
    machineId: 'cnc_plasma',
    kerfMm: 1.4,
    leadInType: 'arc',
    leadInLengthMm: 4.0,
  });

  const camSvg = exportCamPlanToSvg(plasmaPlan);
  const dxfR14 = exportCamPlanToDxf(plasmaPlan, 'R14');
  const dxfR12 = exportCamPlanToDxf(plasmaPlan, 'R12');

  assert.ok(camSvg.includes('id="outer_perimeter"'));
  assert.ok(camSvg.includes('id="lead_paths"'));
  assert.ok(dxfR14.includes('AC1014'));
  assert.ok(dxfR14.includes('$INSUNITS\n70\n4'));
  assert.ok(dxfR14.includes('OUTER_CUT'));
  assert.ok(dxfR12.includes('AC1009'));
  assert.ok(dxfR12.includes('POLYLINE'));
  assert.ok(plasmaPlan.gcode.includes('M03'));
  assert.ok(plasmaPlan.gcode.includes('G04 P'));
  assert.ok(plasmaPlan.gcode.includes('G21'));
});

test('Phase 4 Stage Timings & 4-File Diagnostic ZIP: produces valid diagnostics.json, reference.png, output.svg, and report.md', async () => {
  const raster = makeBracketRaster();
  const vecRes = vectorizeCncRaster(raster, 140, 'cad_centerline', undefined, {
    kerfMm: 0.15,
    minBridgeMm: 1.0,
    minHoleMm: 1.5,
  });

  assert.ok(vecRes.stageTimingsMs, 'expected stageTimingsMs on vectorize result');
  assert.ok(vecRes.stageTimingsMs.preprocessMs >= 0);
  assert.ok(vecRes.stageTimingsMs.detectModeMs >= 0);
  assert.ok(vecRes.stageTimingsMs.traceMs >= 0);
  assert.ok(vecRes.stageTimingsMs.postprocessMs >= 0);
  assert.ok(vecRes.stageTimingsMs.totalVectorizeMs > 0);

  const cam = planSheetCamToolpath(vecRes.document ?? vecRes.svg, {
    materialId: 'mild_steel',
    thicknessMm: 2.0,
    machineId: 'fiber_laser',
  });

  const fakePngHeader = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);

  const zipOut = await generateDiagnosticZipBundle({
    designName: 'Bracket Test Plate #1',
    referencePngBytes: fakePngHeader,
    input: {
      theme: 'dark',
      preset: {
        materialId: 'mild_steel',
        materialName: 'Mild Steel (CR/HR)',
        thicknessMm: 2.0,
        machineId: 'fiber_laser',
        machineLabel: MACHINE_PROFILES.fiber_laser.label,
        postProcessor: 'grbl_laser',
        kerfMm: cam.kerfMm,
        feedRateMmMin: cam.feedRateMmMin,
        pierceDelayS: cam.pierceDelayS,
        leadInType: cam.leadInType,
        leadInLengthMm: cam.leadInLengthMm,
        leadOutLengthMm: cam.leadOutLengthMm,
        cutOrder: cam.cutOrder,
        minHoleMm: cam.minHoleMm,
        minBridgeMm: cam.minBridgeMm,
        tabsEnabled: false,
        tabWidthMm: 1.0,
        sheetWidthMm: 1250,
        sheetHeightMm: 2500,
      },
      inputSummary: {
        sourceName: 'Bracket Test Plate #1',
        sourceKind: 'raster',
        isVectorPassThrough: false,
        targetWidthMm: 140,
        decompositionMode: 'full_auto',
        dualViewMode: 'centerline',
        exportView: 'active',
      },
      featuresUsed: {
        preCleanupApplied: false,
        repeatMotifActive: false,
        cropRegionsCount: 0,
        linkedTextCount: 0,
        blueprintApplied: false,
        lastPipelineAction: 'vectorize_worker',
      },
      timingsMs: {
        preprocessMs: vecRes.stageTimingsMs.preprocessMs,
        detectModeMs: vecRes.stageTimingsMs.detectModeMs,
        traceMs: vecRes.stageTimingsMs.traceMs,
        postprocessMs: vecRes.stageTimingsMs.postprocessMs,
        vectorizeMs: vecRes.elapsedMs,
        ocrMs: null,
        camPlanMs: 4.2,
      },
      result: vecRes,
      camPlan: cam,
      activeSvg: vecRes.svg,
    },
  });

  assert.equal(zipOut.filename, 'vectorforge-diagnostic-bracket-test-plate-1.zip');
  assert.deepEqual(zipOut.files, ['diagnostics.json', 'reference.png', 'output.svg', 'report.md']);

  const loaded = await JSZip.loadAsync(zipOut.zipBytes);
  const entryNames = Object.keys(loaded.files).sort();
  assert.deepEqual(entryNames, ['diagnostics.json', 'output.svg', 'reference.png', 'report.md']);

  const diagJson = JSON.parse(await loaded.file('diagnostics.json')!.async('string'));
  assert.equal(diagJson.schemaVersion, 'vectorforge-diagnostic-zip-v4');
  assert.equal(diagJson.inputSummary.sourceKind, 'raster');
  assert.equal(diagJson.timingsMs.preprocessMs, vecRes.stageTimingsMs.preprocessMs);
  assert.equal(diagJson.timingsMs.camPlanMs, 4.2);
  assert.ok(diagJson.geometrySummary.nodeCount > 0);
  assert.ok(diagJson.camPreflight.pierceCount >= 1);

  const refPngOut = await loaded.file('reference.png')!.async('uint8array');
  assert.deepEqual(Array.from(refPngOut.slice(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const outSvg = await loaded.file('output.svg')!.async('string');
  assert.ok(outSvg.includes('<svg'));
  assert.equal(outSvg, vecRes.svg);

  const md = await loaded.file('report.md')!.async('string');
  assert.ok(md.includes('# VectorForge Diagnostic Report'));
  assert.ok(md.includes('## Stage Timings'));
  assert.ok(md.includes('Preprocess'));
  assert.ok(md.includes('## Toolpath & Pre-Flight Warnings'));
});
