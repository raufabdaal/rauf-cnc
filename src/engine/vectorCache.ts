import {
  planSheetCamToolpathFromDocument,
  SheetCamOptions,
  SheetCamPlan,
} from './camToolpath';
import { validateCamManufacturabilityFromDocument } from './camValidator';
import { preprocessForCnc, PreprocessCncOptions } from './preprocessor';
import {
  CncPreprocessResult,
  CncVectorResult,
  EngineMode,
  RasterBuffer,
  VectorizeOptions,
} from './types';
import { buildVectorDocument, scaleVectorDocument, serializeVectorDocumentToSvg, VectorDocument } from './vectorDocument';
import { vectorizeCncRaster } from './vectorizer';

const rasterHashCache = new WeakMap<Uint8ClampedArray, string>();
const preprocessCache = new Map<string, CncPreprocessResult>();
const baseVectorCache = new Map<string, CncVectorResult>();
const vectorResultCache = new Map<string, CncVectorResult>();
const camPlanCache = new Map<string, SheetCamPlan>();
const docHashCache = new WeakMap<VectorDocument, string>();

const MAX_PREPROCESS_CACHE = 6;
const MAX_BASE_VECTOR_CACHE = 8;
const MAX_VECTOR_CACHE = 12;
const MAX_CAM_PLAN_CACHE = 16;

function lruSet<K, V>(map: Map<K, V>, key: K, val: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
    else break;
  }
}

export function hashRasterBuffer(source: RasterBuffer): string {
  const hit = rasterHashCache.get(source.data);
  if (hit) return `${source.width}x${source.height}:${hit}`;

  let h = 2166136261 >>> 0;
  const len = source.data.length;
  const stride = Math.max(4, Math.floor(len / 4096) & ~3);
  for (let i = 0; i < len; i += stride) {
    h ^= source.data[i];
    h = Math.imul(h, 16777619) >>> 0;
    h ^= source.data[i + 1] ?? 0;
    h = Math.imul(h, 16777619) >>> 0;
    h ^= source.data[i + 2] ?? 0;
    h = Math.imul(h, 16777619) >>> 0;
    h ^= source.data[i + 3] ?? 0;
    h = Math.imul(h, 16777619) >>> 0;
  }
  const digest = `${len}:${h.toString(36)}`;
  rasterHashCache.set(source.data, digest);
  return `${source.width}x${source.height}:${digest}`;
}

function stableJson(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val !== 'object') return String(val);
  if (Array.isArray(val)) return `[${val.map(stableJson).join(',')}]`;
  const entries = Object.entries(val as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${k}:${stableJson(v)}`).join(',')}}`;
}

export function getCachedPreprocessed(
  source: RasterBuffer,
  options: PreprocessCncOptions = {},
): CncPreprocessResult {
  const key = [
    hashRasterBuffer(source),
    options.smoothingRadiusPx ?? 'auto',
    options.preserveNativeResolution ?? true,
    options.skipResampling ?? false,
    options.sharpenMode ?? 'off',
    options.sharpenAmount ?? 'auto',
  ].join('|');

  const hit = preprocessCache.get(key);
  if (hit) {
    lruSet(preprocessCache, key, hit, MAX_PREPROCESS_CACHE);
    return hit;
  }
  const tPre = performance.now();
  const computed = preprocessForCnc(source, options);
  computed.preprocessMs = Number((performance.now() - tPre).toFixed(2));
  lruSet(preprocessCache, key, computed, MAX_PREPROCESS_CACHE);
  return computed;
}

export function revalidateVectorResultCam(
  result: CncVectorResult,
  params: { kerfMm: number; minBridgeMm: number; minHoleMm: number },
): CncVectorResult {
  const kerfMm = Math.max(0.05, params.kerfMm);
  const minBridgeMm = Math.max(0.1, params.minBridgeMm);
  const minHoleMm = Math.max(0.1, params.minHoleMm);

  if (
    Math.abs(result.validation.kerfMm - kerfMm) < 1e-4 &&
    Math.abs(result.validation.minBridgeMm - minBridgeMm) < 1e-4 &&
    Math.abs(result.validation.minHoleMm - minHoleMm) < 1e-4
  ) {
    return result;
  }

  const doc =
    result.document ??
    buildVectorDocument({
      widthMm: result.widthMm,
      heightMm: result.heightMm,
      entities: [],
    });

  const validation = validateCamManufacturabilityFromDocument({
    document: doc,
    kerfMm,
    minBridgeMm,
    minHoleMm,
    isFilledGraphicMode: result.resolvedMode === 'contour_logo',
  });

  return {
    ...result,
    validation,
  };
}

/**
 * Strips heavy pixel typed arrays (`binaryMask`, `edt`, `inkField`, `smoothedRgb`) when returning
 * results across Web Worker `postMessage` boundaries without mutating the worker's internal cached object.
 */
export function stripPreprocessedBuffers(result: CncVectorResult): CncVectorResult {
  return {
    ...result,
    preprocessed: {
      ...result.preprocessed,
      binaryMask: new Uint8Array(0),
      edt: new Float32Array(0),
      inkField: new Float32Array(0),
      smoothedRgb: null,
    },
  };
}

/**
 * Instant pure affine width scaling on an already-computed `CncVectorResult` (<5 ms).
 * Scales canonical `VectorDocument`s (`document`, `centerlineDocument`, `contourDocument`),
 * re-serializes output SVGs cleanly, and re-runs CAM validation without re-tracing raster pixels.
 */
export function scaleCncVectorResult(
  result: CncVectorResult,
  nextWidthMm: number,
  camParams?: { kerfMm: number; minBridgeMm: number; minHoleMm: number },
): CncVectorResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const safeTargetW = Math.max(1, nextWidthMm);
  const curW = Math.max(1e-4, result.widthMm);
  const s = safeTargetW / curW;

  const kerfMm = Math.max(0.05, camParams?.kerfMm ?? result.validation.kerfMm);
  const minBridgeMm = Math.max(0.1, camParams?.minBridgeMm ?? result.validation.minBridgeMm);
  const minHoleMm = Math.max(0.1, camParams?.minHoleMm ?? result.validation.minHoleMm);

  if (Math.abs(s - 1) <= 1e-5) {
    return revalidateVectorResultCam(result, { kerfMm, minBridgeMm, minHoleMm });
  }

  const baseDoc =
    result.document ??
    buildVectorDocument({
      widthMm: result.widthMm,
      heightMm: result.heightMm,
      entities: [],
    });
  const scaledDoc = scaleVectorDocument(baseDoc, safeTargetW);
  const scaledSvg = serializeVectorDocumentToSvg(scaledDoc);

  const scaledClDoc = result.centerlineDocument
    ? scaleVectorDocument(result.centerlineDocument, safeTargetW)
    : null;
  const scaledCtDoc = result.contourDocument
    ? scaleVectorDocument(result.contourDocument, safeTargetW)
    : null;
  const scaledClSvg = scaledClDoc ? serializeVectorDocumentToSvg(scaledClDoc) : null;
  const scaledCtSvg = scaledCtDoc ? serializeVectorDocumentToSvg(scaledCtDoc) : null;

  let scaledDualView = result.dualView;
  if (result.dualView && result.dualView.available) {
    const dvClDoc = result.dualView.centerlineDocument
      ? result.dualView.centerlineDocument === result.centerlineDocument
        ? scaledClDoc
        : scaleVectorDocument(result.dualView.centerlineDocument, safeTargetW)
      : scaledClDoc;
    const dvCtDoc = result.dualView.contourDocument
      ? result.dualView.contourDocument === result.contourDocument
        ? scaledCtDoc
        : scaleVectorDocument(result.dualView.contourDocument, safeTargetW)
      : scaledCtDoc;
    const dvClSvg = dvClDoc ? serializeVectorDocumentToSvg(dvClDoc) : result.dualView.centerlineSvg;
    const dvCtSvg = dvCtDoc ? serializeVectorDocumentToSvg(dvCtDoc) : result.dualView.contourSvg;
    scaledDualView = {
      ...result.dualView,
      centerlineSvg: dvClSvg,
      contourSvg: dvCtSvg,
      centerlineDocument: dvClDoc,
      contourDocument: dvCtDoc,
    };
  }

  const validation = validateCamManufacturabilityFromDocument({
    document: scaledDoc,
    kerfMm,
    minBridgeMm,
    minHoleMm,
    isFilledGraphicMode: result.resolvedMode === 'contour_logo',
  });

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const byteLen =
    typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(scaledSvg).length : scaledSvg.length;

  return {
    ...result,
    svg: scaledSvg,
    svgBytes: byteLen,
    widthMm: Number(scaledDoc.widthMm.toFixed(3)),
    heightMm: Number(scaledDoc.heightMm.toFixed(3)),
    estimatedStrokeWidthMm: Number((result.estimatedStrokeWidthMm * s).toFixed(4)),
    autoGridDetected: result.autoGridDetected
      ? {
          ...result.autoGridDetected,
          dxMm: Number((result.autoGridDetected.dxMm * s).toFixed(4)),
          dyMm: Number((result.autoGridDetected.dyMm * s).toFixed(4)),
        }
      : null,
    document: scaledDoc,
    centerlineDocument: scaledClDoc,
    contourDocument: scaledCtDoc,
    centerlineSvg: scaledClSvg,
    contourSvg: scaledCtSvg,
    dualView: scaledDualView,
    validation,
    decompositionSummary: scaledDoc.metadata.decompositionSummary ?? result.decompositionSummary,
    textRegions: scaledDoc.metadata.textRegions ?? result.textRegions,
    elapsedMs: Number(Math.max(0.1, t1 - t0).toFixed(2)),
  };
}

/**
 * Fast area/bilinear working-resolution downsampler for oversized raster inputs (e.g. 2160x3220 -> ~1006x1500).
 * Preserves aspect ratio cleanly and records native dimensions separately for diagnostics.
 */
export function normalizeWorkingRaster(
  source: RasterBuffer,
  maxWorkingPx = 1400,
): { working: RasterBuffer; downsampled: boolean; scaleFactor: number } {
  const safeMax = Math.max(256, Math.round(maxWorkingPx));
  const longest = Math.max(source.width, source.height);
  if (longest <= safeMax) {
    return { working: source, downsampled: false, scaleFactor: 1 };
  }

  const ratio = safeMax / longest;
  const outW = Math.max(16, Math.round(source.width * ratio));
  const outH = Math.max(16, Math.round(source.height * ratio));
  const out = new Uint8ClampedArray(outW * outH * 4);
  const sx = source.width / outW;
  const sy = source.height / outH;
  const srcData = source.data;
  const srcW = source.width;
  const srcH = source.height;

  const x0Arr = new Int32Array(outW);
  const x1Arr = new Int32Array(outW);
  for (let ox = 0; ox < outW; ox++) {
    const x0 = Math.floor(ox * sx);
    x0Arr[ox] = x0;
    x1Arr[ox] = Math.max(x0 + 1, Math.min(srcW, Math.ceil((ox + 1) * sx)));
  }

  for (let oy = 0; oy < outH; oy++) {
    const y0 = Math.floor(oy * sy);
    const y1 = Math.max(y0 + 1, Math.min(srcH, Math.ceil((oy + 1) * sy)));
    const ySpan = y1 - y0;
    const outRow = oy * outW;
    for (let ox = 0; ox < outW; ox++) {
      const x0 = x0Arr[ox];
      const x1 = x1Arr[ox];
      const cnt = ySpan * (x1 - x0);
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      for (let yy = y0; yy < y1; yy++) {
        let si = (yy * srcW + x0) * 4;
        const endSi = (yy * srcW + x1) * 4;
        for (; si < endSi; si += 4) {
          rSum += srcData[si];
          gSum += srcData[si + 1];
          bSum += srcData[si + 2];
          aSum += srcData[si + 3];
        }
      }
      const di = (outRow + ox) * 4;
      const half = cnt >> 1;
      out[di] = ((rSum + half) / cnt) | 0;
      out[di + 1] = ((gSum + half) / cnt) | 0;
      out[di + 2] = ((bSum + half) / cnt) | 0;
      out[di + 3] = ((aSum + half) / cnt) | 0;
    }
  }

  return {
    working: { width: outW, height: outH, data: out },
    downsampled: true,
    scaleFactor: outW / Math.max(1, srcW),
  };
}

export function getCachedVectorize(
  source: RasterBuffer,
  targetWidthMm = 400,
  mode: EngineMode = 'auto',
  options: VectorizeOptions = {},
): CncVectorResult {
  const kerfMm = Math.max(0.05, options.kerfMm ?? 0.2);
  const minBridgeMm = Math.max(0.1, options.minBridgeMm ?? 1.0);
  const minHoleMm = Math.max(0.1, options.minHoleMm ?? 0.8);

  const baseKey = [
    hashRasterBuffer(source),
    mode,
    stableJson({
      ...options,
      kerfMm: undefined,
      minBridgeMm: undefined,
      minHoleMm: undefined,
      sourceMetadata: options.sourceMetadata
        ? {
            fileName: options.sourceMetadata.fileName,
            originalWidth: options.sourceMetadata.originalWidth,
            originalHeight: options.sourceMetadata.originalHeight,
          }
        : undefined,
    }),
  ].join('|');

  const geomKey = `${baseKey}|w=${Number(targetWidthMm.toFixed(3))}`;

  const hit = vectorResultCache.get(geomKey);
  if (hit) {
    lruSet(vectorResultCache, geomKey, hit, MAX_VECTOR_CACHE);
    return revalidateVectorResultCam(hit, { kerfMm, minBridgeMm, minHoleMm });
  }

  // If geometry was already traced for this raster + options at another width,
  // perform exact pure affine transform without re-tracing pixels.
  const baseHit = baseVectorCache.get(baseKey);
  if (baseHit) {
    const scaled = scaleCncVectorResult(baseHit, targetWidthMm, {
      kerfMm,
      minBridgeMm,
      minHoleMm,
    });
    lruSet(vectorResultCache, geomKey, scaled, MAX_VECTOR_CACHE);
    return scaled;
  }

  const normalized =
    options.maxWorkingPx && options.maxWorkingPx > 0
      ? normalizeWorkingRaster(source, options.maxWorkingPx)
      : { working: source, downsampled: false, scaleFactor: 1 };
  const traceSource = normalized.working;
  const preserveNativeResolution = options.preserveNativeResolution ?? true;
  const maxDirectPx = Math.max(1024, options.maxDirectPx ?? 2800);
  const enableTiling = options.enableTiling ?? true;
  const longestTrace = Math.max(traceSource.width, traceSource.height);

  const effectiveSourceMetadata = normalized.downsampled
    ? {
        ...options.sourceMetadata,
        originalWidth: options.sourceMetadata?.originalWidth ?? source.width,
        originalHeight: options.sourceMetadata?.originalHeight ?? source.height,
      }
    : options.sourceMetadata;

  const traceOptions: VectorizeOptions = {
    ...options,
    sourceMetadata: effectiveSourceMetadata,
  };

  const cachedPre =
    preserveNativeResolution && enableTiling && longestTrace > maxDirectPx
      ? undefined
      : getCachedPreprocessed(traceSource, {
          targetLongestPx: 900,
          maxUpscaledPx: 2000,
          smoothingRadiusPx: options.smoothingRadiusPx,
          preserveNativeResolution,
          skipResampling: options.skipResampling ?? false,
          sharpenMode: options.sharpenMode ?? 'off',
          sharpenAmount: options.sharpenAmount,
          sourceMetadata: effectiveSourceMetadata,
        });

  const baseRaw = vectorizeCncRaster(traceSource, targetWidthMm, mode, cachedPre, traceOptions);
  const base: CncVectorResult = normalized.downsampled
    ? {
        ...baseRaw,
        originalWidth: source.width,
        originalHeight: source.height,
        sourceDiagnostic: baseRaw.sourceDiagnostic
          ? {
              ...baseRaw.sourceDiagnostic,
              sourceResolution: {
                width: source.width,
                height: source.height,
                megapixels: Number(((source.width * source.height) / 1_000_000).toFixed(2)),
              },
              resamplingUsed: true,
              resamplingReason: `Working-resolution normalization (${source.width}x${source.height} -> ${traceSource.width}x${traceSource.height})`,
              resamplingFactor: Number(normalized.scaleFactor.toFixed(3)),
            }
          : baseRaw.sourceDiagnostic,
      }
    : baseRaw;

  lruSet(baseVectorCache, baseKey, base, MAX_BASE_VECTOR_CACHE);
  lruSet(vectorResultCache, geomKey, base, MAX_VECTOR_CACHE);
  return revalidateVectorResultCam(base, { kerfMm, minBridgeMm, minHoleMm });
}

function getDocCacheId(doc: VectorDocument): string {
  let id = docHashCache.get(doc);
  if (!id) {
    id = `doc:${doc.widthMm.toFixed(2)}x${doc.heightMm.toFixed(2)}:${doc.entities.length}:${Math.random().toString(36).slice(2, 9)}`;
    docHashCache.set(doc, id);
  }
  return id;
}

export function getCachedSheetCamPlan(
  doc: VectorDocument,
  options: SheetCamOptions = {},
): SheetCamPlan {
  const key = `${getDocCacheId(doc)}|${stableJson(options)}`;
  const hit = camPlanCache.get(key);
  if (hit) {
    lruSet(camPlanCache, key, hit, MAX_CAM_PLAN_CACHE);
    return hit;
  }
  const plan = planSheetCamToolpathFromDocument(doc, options);
  lruSet(camPlanCache, key, plan, MAX_CAM_PLAN_CACHE);
  return plan;
}

export function clearVectorCache(): void {
  preprocessCache.clear();
  baseVectorCache.clear();
  vectorResultCache.clear();
  camPlanCache.clear();
}
