import JSZip from 'jszip';
import { SheetCamPlan } from './camToolpath';
import { CncVectorResult } from './types';
import { resolveWorldPrimitives } from './vectorDocument';

export interface DiagnosticBundleInput {
  theme: 'light' | 'dark';
  viewport?: { width: number; height: number };
  devicePixelRatio?: number;
  userAgent?: string;
  preset: {
    materialId: string;
    materialName: string;
    thicknessMm: number;
    machineId: string;
    machineLabel: string;
    postProcessor: string;
    kerfMm: number;
    feedRateMmMin: number;
    pierceDelayS: number;
    leadInType: string;
    leadInLengthMm: number;
    leadOutLengthMm: number;
    cutOrder: string;
    minHoleMm: number;
    minBridgeMm: number;
    tabsEnabled: boolean;
    tabWidthMm: number;
    sheetWidthMm: number;
    sheetHeightMm: number;
  };
  inputSummary: {
    sourceName: string;
    sourceKind: string;
    isVectorPassThrough: boolean;
    targetWidthMm: number;
    decompositionMode: string;
    dualViewMode: string;
    exportView: string;
  };
  featuresUsed: {
    preCleanupApplied: boolean;
    repeatMotifActive: boolean;
    cropRegionsCount: number;
    linkedTextCount: number;
    blueprintApplied: boolean;
    lastPipelineAction: string;
  };
  timingsMs: {
    preprocessMs?: number | null;
    detectModeMs?: number | null;
    traceMs?: number | null;
    postprocessMs?: number | null;
    vectorizeMs: number;
    ocrMs: number | null;
    camPlanMs: number | null;
  };
  result: CncVectorResult | null;
  camPlan: SheetCamPlan | null;
  activeSvg: string;
  referenceThumbnailDataUrl?: string | null;
}

export interface DiagnosticBundleReport {
  schemaVersion: 'vectorforge-diagnostic-v3';
  generatedAt: string;
  environment: {
    theme: 'light' | 'dark';
    viewport: { width: number; height: number };
    devicePixelRatio: number;
    userAgent: string;
  };
  preset: DiagnosticBundleInput['preset'];
  inputSummary: DiagnosticBundleInput['inputSummary'] & {
    pixelWidth: number;
    pixelHeight: number;
    computedWidthMm: number;
    computedHeightMm: number;
  };
  featuresUsed: DiagnosticBundleInput['featuresUsed'];
  timingsMs: {
    preprocessMs: number | null;
    detectModeMs: number | null;
    traceMs: number | null;
    postprocessMs: number | null;
    vectorizeMs: number;
    ocrMs: number | null;
    camPlanMs: number | null;
  };
  geometrySummary: {
    resolvedMode: string | null;
    outerCount: number;
    holeCount: number;
    featureCount: number;
    nodeCount: number;
    lineCount: number;
    circleCount: number;
    arcCount: number;
    bezierCount: number;
    motifDefinitions: number;
    motifInstances: number;
    textRegions: Array<{
      id: string;
      label: string;
      status: string;
      fontId?: string;
      metalSafe?: boolean;
    }>;
    decompositionSummary: CncVectorResult['decompositionSummary'] | null;
    sourceDiagnostic: CncVectorResult['sourceDiagnostic'] | null;
    patternStats: CncVectorResult['patternReport'] | null;
  };
  camPreflight: {
    status: string;
    statusLabel: string;
    pierceCount: number;
    operationCount: number;
    totalCutLengthMm: number;
    totalRapidLengthMm: number;
    estimatedTimeS: number;
    checks: Array<{
      id: string;
      category: string;
      severity: string;
      title: string;
      detail: string;
    }>;
    validationWarnings: Array<{
      id: string;
      kind: string;
      severity: string;
      message: string;
      xMm: number;
      yMm: number;
    }>;
  };
  activeSvg: string;
  activeSvgTruncated: boolean;
  referenceThumbnailDataUrl: string | null;
}

const MAX_DIAG_SVG_CHARS = 900_000;

// Valid 1x1 transparent PNG fallback when no raster image is provided
const FALLBACK_1X1_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function countDocumentNodes(result: CncVectorResult | null): number {
  const doc = result?.document;
  if (!doc) {
    return (
      (result?.lineCount ?? 0) +
      (result?.circleCount ?? 0) +
      (result?.arcCount ?? 0) +
      (result?.bezierCount ?? 0)
    );
  }
  let nodes = 0;
  for (const prim of resolveWorldPrimitives(doc)) {
    if (prim.kind === 'contour') {
      nodes += prim.segments.length + (prim.closed ? 0 : 1);
    } else if (prim.kind === 'compound_path' || prim.kind === 'glyph') {
      for (const sp of prim.subpaths) {
        nodes += sp.segments.length + (sp.closed ? 0 : 1);
      }
    } else {
      nodes += 1;
    }
  }
  return nodes;
}

export function slugifyDiagnosticDesignName(name: string): string {
  const clean = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (clean || 'design').slice(0, 48);
}

export function buildDiagnosticBundle(input: DiagnosticBundleInput): DiagnosticBundleReport {
  const { result, camPlan } = input;
  const rawSvg = input.activeSvg || result?.svg || '';
  const activeSvgTruncated = rawSvg.length > MAX_DIAG_SVG_CHARS;
  const activeSvg = activeSvgTruncated ? rawSvg.slice(0, MAX_DIAG_SVG_CHARS) : rawSvg;

  const textRegions =
    result?.textRegions ?? result?.document?.metadata?.textRegions ?? [];

  const safeTextRegions = textRegions.map((tr) => ({
    id: tr.id,
    label: tr.label,
    status: tr.status,
  }));

  const safeThumb =
    input.referenceThumbnailDataUrl &&
    input.referenceThumbnailDataUrl.startsWith('data:image/') &&
    input.referenceThumbnailDataUrl.length < 250_000
      ? input.referenceThumbnailDataUrl
      : null;

  const stageTimings = result?.stageTimingsMs;

  return {
    schemaVersion: 'vectorforge-diagnostic-v3',
    generatedAt: new Date().toISOString(),
    environment: {
      theme: input.theme,
      viewport: input.viewport ?? { width: 1440, height: 900 },
      devicePixelRatio: input.devicePixelRatio ?? 1,
      userAgent: (input.userAgent ?? 'node/headless').slice(0, 200),
    },
    preset: { ...input.preset },
    inputSummary: {
      ...input.inputSummary,
      pixelWidth: result?.pixelWidth ?? 0,
      pixelHeight: result?.pixelHeight ?? 0,
      computedWidthMm: result?.widthMm ?? 0,
      computedHeightMm: result?.heightMm ?? 0,
    },
    featuresUsed: { ...input.featuresUsed },
    timingsMs: {
      preprocessMs: input.timingsMs.preprocessMs ?? stageTimings?.preprocessMs ?? null,
      detectModeMs: input.timingsMs.detectModeMs ?? stageTimings?.detectModeMs ?? null,
      traceMs: input.timingsMs.traceMs ?? stageTimings?.traceMs ?? null,
      postprocessMs: input.timingsMs.postprocessMs ?? stageTimings?.postprocessMs ?? null,
      vectorizeMs: input.timingsMs.vectorizeMs,
      ocrMs: input.timingsMs.ocrMs,
      camPlanMs: input.timingsMs.camPlanMs,
    },
    geometrySummary: {
      resolvedMode: result?.resolvedMode ?? null,
      outerCount: result?.outerCount ?? 0,
      holeCount: result?.holeCount ?? 0,
      featureCount: result?.featureCount ?? 0,
      nodeCount: countDocumentNodes(result),
      lineCount: result?.lineCount ?? 0,
      circleCount: result?.circleCount ?? 0,
      arcCount: result?.arcCount ?? 0,
      bezierCount: result?.bezierCount ?? 0,
      motifDefinitions: result?.document?.motifDefinitions?.length ?? 0,
      motifInstances: result?.document?.motifInstances?.length ?? 0,
      textRegions: safeTextRegions,
      decompositionSummary: result?.decompositionSummary ?? null,
      sourceDiagnostic: result?.sourceDiagnostic ?? null,
      patternStats: result?.patternReport ?? null,
    },
    camPreflight: {
      status: camPlan?.status ?? ((result?.validation.warnings.length ?? 0) === 0 ? 'ready' : 'warning'),
      statusLabel: camPlan?.statusLabel ?? 'No CAM plan yet',
      pierceCount: camPlan?.pierceCount ?? 0,
      operationCount: camPlan?.operations.length ?? 0,
      totalCutLengthMm: camPlan?.totalCutLengthMm ?? 0,
      totalRapidLengthMm: camPlan?.totalRapidLengthMm ?? 0,
      estimatedTimeS: camPlan?.estimatedTimeS ?? 0,
      checks: (camPlan?.checks ?? []).map((c) => ({
        id: c.id,
        category: c.category,
        severity: c.severity,
        title: c.title,
        detail: c.detail,
      })),
      validationWarnings: (result?.validation.warnings ?? []).map((w) => ({
        id: w.id,
        kind: w.kind,
        severity: w.severity,
        message: `${w.title}: ${w.detail}`,
        xMm: w.xMm,
        yMm: w.yMm,
      })),
    },
    activeSvg,
    activeSvgTruncated,
    referenceThumbnailDataUrl: safeThumb,
  };
}

export function formatDiagnosticReportMarkdown(report: DiagnosticBundleReport): string {
  const { inputSummary, preset, timingsMs, geometrySummary, camPreflight, featuresUsed } = report;
  const fmtMs = (v: number | null) => (v !== null && Number.isFinite(v) ? `${v.toFixed(2)} ms` : 'n/a');

  const lines: string[] = [
    `# VectorForge Diagnostic Report — ${inputSummary.sourceName}`,
    '',
    `- **Generated:** ${report.generatedAt}`,
    `- **Intake Lane:** ${inputSummary.sourceKind} (${inputSummary.isVectorPassThrough ? 'Vector Pass-Through' : 'Raster Trace'}) · Action: \`${featuresUsed.lastPipelineAction}\``,
    `- **Dimensions:** ${inputSummary.computedWidthMm.toFixed(2)} × ${inputSummary.computedHeightMm.toFixed(2)} mm (target W=${inputSummary.targetWidthMm} mm, ${inputSummary.pixelWidth}×${inputSummary.pixelHeight} px)`,
    `- **Resolved Mode:** \`${geometrySummary.resolvedMode ?? 'unknown'}\` · View: \`${inputSummary.dualViewMode}\` · Decomposition: \`${inputSummary.decompositionMode}\``,
    '',
    '## Active Shop Preset & CAM Rules',
    `- **Material / Thickness:** ${preset.materialName} · ${preset.thicknessMm.toFixed(1)} mm`,
    `- **Machine / Post:** ${preset.machineLabel} (\`${preset.postProcessor}\`)`,
    `- **Kerf:** ${preset.kerfMm.toFixed(3)} mm · **Feed:** ${preset.feedRateMmMin.toFixed(0)} mm/min · **Pierce Delay:** ${preset.pierceDelayS.toFixed(2)} s`,
    `- **Lead-In / Out:** ${preset.leadInType.toUpperCase()} ${preset.leadInLengthMm.toFixed(2)} mm / ${preset.leadOutLengthMm.toFixed(2)} mm · **Order:** \`${preset.cutOrder}\``,
    `- **Rules:** Min Hole ${preset.minHoleMm.toFixed(2)} mm · Min Bridge ${preset.minBridgeMm.toFixed(2)} mm · Tabs: ${preset.tabsEnabled ? `${preset.tabWidthMm.toFixed(1)} mm` : 'Off'} · Sheet: ${preset.sheetWidthMm}×${preset.sheetHeightMm} mm`,
    '',
    '## Stage Timings',
    '| Stage | Duration |',
    '|---|---:|',
    `| Preprocess | ${fmtMs(timingsMs.preprocessMs)} |`,
    `| Mode Detect | ${fmtMs(timingsMs.detectModeMs)} |`,
    `| Trace / Reconstruct | ${fmtMs(timingsMs.traceMs)} |`,
    `| Postprocess / Serialize | ${fmtMs(timingsMs.postprocessMs)} |`,
    `| Total Vectorize | ${fmtMs(timingsMs.vectorizeMs)} |`,
    `| CAM Toolpath Plan | ${fmtMs(timingsMs.camPlanMs)} |`,
    `| Raster OCR | ${fmtMs(timingsMs.ocrMs)} |`,
    '',
    '## Geometry & Pattern Metrics',
    `- **Layers:** Outer ${geometrySummary.outerCount} · Inner Pockets ${geometrySummary.holeCount} · Score ${geometrySummary.featureCount}`,
    `- **Primitives & Nodes:** ${geometrySummary.nodeCount} nodes · ${geometrySummary.lineCount} lines · ${geometrySummary.circleCount} circles · ${geometrySummary.arcCount} arcs · ${geometrySummary.bezierCount} beziers`,
    `- **Motifs & Text:** ${geometrySummary.motifDefinitions} motif defs / ${geometrySummary.motifInstances} instances · ${geometrySummary.textRegions.length} text regions (${featuresUsed.linkedTextCount} linked)`,
  ];

  if (geometrySummary.patternStats) {
    const ps = geometrySummary.patternStats;
    lines.push(
      `- **Pattern Clustering:** ${ps.clusterCount} groups, ${ps.replacedCount} normalized contours, ${ps.rejectedCandidates.length} near-misses rejected`,
    );
  }

  lines.push(
    '',
    '## Toolpath & Pre-Flight Warnings',
    `- **Status:** ${camPreflight.statusLabel} (\`${camPreflight.status}\`)`,
    `- **Totals:** ${camPreflight.operationCount} ops · ${camPreflight.pierceCount} pierces · Cut ${camPreflight.totalCutLengthMm.toFixed(2)} mm · Rapid ${camPreflight.totalRapidLengthMm.toFixed(2)} mm · Est ${camPreflight.estimatedTimeS.toFixed(1)} s`,
  );

  if (camPreflight.checks.length > 0) {
    lines.push('', '### CAM Pre-Flight Checks');
    for (const c of camPreflight.checks) {
      lines.push(`- **[${c.severity.toUpperCase()}] ${c.title}:** ${c.detail}`);
    }
  }

  if (camPreflight.validationWarnings.length > 0) {
    lines.push('', '### Geometry Hazard Warnings');
    for (const w of camPreflight.validationWarnings) {
      lines.push(`- **[${w.severity.toUpperCase()}]** ${w.message} (@ ${w.xMm.toFixed(1)}, ${w.yMm.toFixed(1)} mm)`);
    }
  }

  lines.push(
    '',
    '## Archive Contents',
    '- `diagnostics.json` — Structured telemetry, stage timings, preset/CAM rules & warnings',
    '- `reference.png` — Exact input / pre-cleaned reference image',
    '- `output.svg` — Full generated vector output',
    '- `report.md` — This summary',
    '',
  );

  return lines.join('\n');
}

export async function generateDiagnosticZipBundle(params: {
  input: DiagnosticBundleInput;
  referencePngBytes?: Uint8Array | null;
  designName?: string;
}): Promise<{
  zipBlob: Blob;
  zipBytes: Uint8Array;
  filename: string;
  report: DiagnosticBundleReport;
  markdownReport: string;
  files: ['diagnostics.json', 'reference.png', 'output.svg', 'report.md'];
}> {
  const { input, referencePngBytes } = params;
  const fullSvg = input.activeSvg || input.result?.svg || '';
  const report = buildDiagnosticBundle(input);
  const markdownReport = formatDiagnosticReportMarkdown(report);

  // Keep diagnostics.json focused (full SVG and PNG live in output.svg and reference.png)
  const diagnosticsPayload = {
    schemaVersion: 'vectorforge-diagnostic-zip-v4',
    generatedAt: report.generatedAt,
    artifacts: {
      diagnostics: 'diagnostics.json',
      referenceImage: 'reference.png',
      vectorSvg: 'output.svg',
      summaryReport: 'report.md',
    },
    environment: report.environment,
    preset: report.preset,
    inputSummary: report.inputSummary,
    featuresUsed: report.featuresUsed,
    timingsMs: report.timingsMs,
    geometrySummary: report.geometrySummary,
    camPreflight: report.camPreflight,
    svgBytes: fullSvg.length,
  };

  const pngBytes =
    referencePngBytes && referencePngBytes.length >= 8 ? referencePngBytes : FALLBACK_1X1_PNG;

  const zip = new JSZip();
  zip.file('diagnostics.json', JSON.stringify(diagnosticsPayload, null, 2));
  zip.file('reference.png', pngBytes);
  zip.file('output.svg', fullSvg);
  zip.file('report.md', markdownReport);

  const zipBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const zipBlob = new Blob([zipBytes.buffer as ArrayBuffer], { type: 'application/zip' });
  const designSlug = slugifyDiagnosticDesignName(params.designName || input.inputSummary.sourceName);

  return {
    zipBlob,
    zipBytes,
    filename: `vectorforge-diagnostic-${designSlug}.zip`,
    report,
    markdownReport,
    files: ['diagnostics.json', 'reference.png', 'output.svg', 'report.md'],
  };
}
