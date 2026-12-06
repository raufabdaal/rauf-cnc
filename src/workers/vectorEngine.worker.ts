import {
  planSheetCamToolpath,
  SheetCamOptions,
  SheetCamPlan,
} from '../engine/camToolpath';
import {
  assembleDecomposedVectorResult,
  cropRasterBuffer,
  detectRepeatMotifInstances,
  NormalizedRect,
  RegionCropSpec,
  RepeatMotifDetectionReport,
  RepeatMotifOverrides,
} from '../engine/rasterDecomposition';
import {
  CncVectorResult,
  EngineMode,
  Point,
  RasterBuffer,
  VectorizeOptions,
} from '../engine/types';
import {
  recognizeRasterTextRegion,
  TextRegionOcrReport,
} from '../engine/textOcr';
import {
  getCachedSheetCamPlan,
  getCachedVectorize,
  hashRasterBuffer,
  normalizeWorkingRaster,
  scaleCncVectorResult,
  stripPreprocessedBuffers,
} from '../engine/vectorCache';
import { VectorDocument } from '../engine/vectorDocument';

export type WorkerRequest =
  | {
      type: 'VECTORIZE_RASTER';
      requestId: number;
      source: RasterBuffer;
      targetWidthMm: number;
      mode: EngineMode;
      options: VectorizeOptions;
    }
  | {
      type: 'DETECT_REPEAT_MOTIF';
      requestId: number;
      source: RasterBuffer;
      targetWidthMm: number;
      maxWorkingPx?: number;
      masterCropNorm?: NormalizedRect | null;
      masterPolygonNorm?: Point[] | null;
      separateTileRaster?: RasterBuffer | null;
    }
  | {
      type: 'DECOMPOSE_ASSEMBLE';
      requestId: number;
      source: RasterBuffer;
      targetWidthMm: number;
      mode: EngineMode;
      options: VectorizeOptions;
      decompositionMode: 'repeat_motif' | 'crop_regions';
      repeatConfig?: {
        masterCropNorm?: NormalizedRect | null;
        masterPolygonNorm?: Point[] | null;
        separateTileRaster?: RasterBuffer | null;
        overrides: RepeatMotifOverrides;
      };
      cropRegions?: RegionCropSpec[];
      includeOuterBorderFromFull?: boolean;
    }
  | {
      type: 'PLAN_CAM';
      requestId: number;
      document: VectorDocument | null;
      fallbackSvg?: string;
      options: SheetCamOptions;
    }
  | {
      type: 'OCR_TEXT_REGION';
      requestId: number;
      source: RasterBuffer;
      cropNorm: NormalizedRect;
      sheetWidthMm: number;
      fallbackLabel?: string;
    };

export type WorkerResponse =
  | {
      type: 'VECTORIZE_RESULT';
      requestId: number;
      result: CncVectorResult;
      action: 'vectorize_worker' | 'scale_transform';
    }
  | {
      type: 'DETECT_REPEAT_RESULT';
      requestId: number;
      report: RepeatMotifDetectionReport;
    }
  | {
      type: 'DECOMPOSE_RESULT';
      requestId: number;
      result: CncVectorResult;
      detectionReport: RepeatMotifDetectionReport | null;
    }
  | {
      type: 'CAM_PLAN_RESULT';
      requestId: number;
      plan: SheetCamPlan;
    }
  | {
      type: 'OCR_RESULT';
      requestId: number;
      report: TextRegionOcrReport;
    }
  | {
      type: 'ERROR';
      requestId: number;
      kind: 'vectorize' | 'cam' | 'ocr';
      error: string;
    };

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (msg: WorkerResponse) => void;
};

let lastBaseKey = '';
let lastBaseResult: CncVectorResult | null = null;
let lastDetectKey = '';
let lastDetectionReport: RepeatMotifDetectionReport | null = null;

function buildBaseKey(
  source: RasterBuffer,
  mode: EngineMode,
  options: VectorizeOptions,
): string {
  const cleanOpts: Record<string, unknown> = {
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
  };
  const keys = Object.keys(cleanOpts).sort();
  return `${hashRasterBuffer(source)}|${mode}|${keys.map((k) => `${k}=${JSON.stringify(cleanOpts[k])}`).join('&')}`;
}

workerScope.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'VECTORIZE_RASTER') {
    try {
      const baseKey = buildBaseKey(msg.source, msg.mode, msg.options);
      if (lastBaseResult && lastBaseKey === baseKey) {
        const scaled = scaleCncVectorResult(lastBaseResult, msg.targetWidthMm, {
          kerfMm: msg.options.kerfMm ?? lastBaseResult.validation.kerfMm,
          minBridgeMm: msg.options.minBridgeMm ?? lastBaseResult.validation.minBridgeMm,
          minHoleMm: msg.options.minHoleMm ?? lastBaseResult.validation.minHoleMm,
        });
        workerScope.postMessage({
          type: 'VECTORIZE_RESULT',
          requestId: msg.requestId,
          result: stripPreprocessedBuffers(scaled),
          action: 'scale_transform',
        });
        return;
      }

      const rawResult = getCachedVectorize(
        msg.source,
        msg.targetWidthMm,
        msg.mode,
        msg.options,
      );
      lastBaseKey = baseKey;
      lastBaseResult = rawResult;
      workerScope.postMessage({
        type: 'VECTORIZE_RESULT',
        requestId: msg.requestId,
        result: stripPreprocessedBuffers(rawResult),
        action: 'vectorize_worker',
      });
    } catch (err) {
      workerScope.postMessage({
        type: 'ERROR',
        requestId: msg.requestId,
        kind: 'vectorize',
        error: err instanceof Error ? err.message : 'Worker vectorization failed',
      });
    }
    return;
  }

  if (msg.type === 'DETECT_REPEAT_MOTIF') {
    try {
      const working = normalizeWorkingRaster(msg.source, msg.maxWorkingPx ?? 1400).working;
      const tileSig = msg.separateTileRaster
        ? hashRasterBuffer(msg.separateTileRaster)
        : 'crop';
      const detectKey = `${hashRasterBuffer(msg.source)}|${tileSig}|${JSON.stringify(
        msg.masterCropNorm ?? null,
      )}|${JSON.stringify(msg.masterPolygonNorm ?? null)}|w=${msg.targetWidthMm.toFixed(2)}`;
      let report: RepeatMotifDetectionReport;
      if (lastDetectionReport && lastDetectKey === detectKey) {
        report = lastDetectionReport;
      } else {
        const masterBuf = msg.separateTileRaster
          ? msg.separateTileRaster
          : cropRasterBuffer(
              working,
              msg.masterCropNorm ?? { x: 0.08, y: 0.08, w: 0.24, h: 0.24 },
              0,
            ).cropped;
        report = detectRepeatMotifInstances(working, masterBuf, msg.targetWidthMm, {
          masterCropNorm: msg.separateTileRaster ? null : msg.masterCropNorm ?? { x: 0.08, y: 0.08, w: 0.24, h: 0.24 },
          masterPolygonNorm: msg.separateTileRaster ? null : msg.masterPolygonNorm ?? null,
          isSeparateTile: Boolean(msg.separateTileRaster),
        });
        lastDetectKey = detectKey;
        lastDetectionReport = report;
      }
      workerScope.postMessage({
        type: 'DETECT_REPEAT_RESULT',
        requestId: msg.requestId,
        report,
      });
    } catch (err) {
      workerScope.postMessage({
        type: 'ERROR',
        requestId: msg.requestId,
        kind: 'vectorize',
        error: err instanceof Error ? err.message : 'Worker repeat detection failed',
      });
    }
    return;
  }

  if (msg.type === 'DECOMPOSE_ASSEMBLE') {
    try {
      let cachedDetection: RepeatMotifDetectionReport | null = null;
      if (msg.decompositionMode === 'repeat_motif' && msg.repeatConfig) {
        const tileSig = msg.repeatConfig.separateTileRaster
          ? hashRasterBuffer(msg.repeatConfig.separateTileRaster)
          : 'crop';
        const detectKey = `${hashRasterBuffer(msg.source)}|${tileSig}|${JSON.stringify(
          msg.repeatConfig.masterCropNorm ?? null,
        )}|${JSON.stringify(msg.repeatConfig.masterPolygonNorm ?? null)}|w=${msg.targetWidthMm.toFixed(2)}`;
        if (lastDetectionReport && lastDetectKey === detectKey) {
          cachedDetection = lastDetectionReport;
        }
      }

      const assembled = assembleDecomposedVectorResult({
        source: msg.source,
        targetWidthMm: msg.targetWidthMm,
        mode: msg.mode,
        vectorizeOptions: msg.options,
        decompositionMode: msg.decompositionMode,
        repeatConfig: msg.repeatConfig
          ? {
              ...msg.repeatConfig,
              cachedDetection,
            }
          : undefined,
        cropRegions: msg.cropRegions,
        includeOuterBorderFromFull: msg.includeOuterBorderFromFull,
      });

      if (msg.decompositionMode === 'repeat_motif' && assembled.detectionReport && msg.repeatConfig) {
        const tileSig = msg.repeatConfig.separateTileRaster
          ? hashRasterBuffer(msg.repeatConfig.separateTileRaster)
          : 'crop';
        lastDetectKey = `${hashRasterBuffer(msg.source)}|${tileSig}|${JSON.stringify(
          msg.repeatConfig.masterCropNorm ?? null,
        )}|${JSON.stringify(msg.repeatConfig.masterPolygonNorm ?? null)}|w=${msg.targetWidthMm.toFixed(2)}`;
        lastDetectionReport = assembled.detectionReport;
      }

      workerScope.postMessage({
        type: 'DECOMPOSE_RESULT',
        requestId: msg.requestId,
        result: stripPreprocessedBuffers(assembled.result),
        detectionReport: assembled.detectionReport,
      });
    } catch (err) {
      workerScope.postMessage({
        type: 'ERROR',
        requestId: msg.requestId,
        kind: 'vectorize',
        error: err instanceof Error ? err.message : 'Worker decomposition failed',
      });
    }
    return;
  }

  if (msg.type === 'PLAN_CAM') {
    try {
      const plan = msg.document
        ? getCachedSheetCamPlan(msg.document, msg.options)
        : planSheetCamToolpath(msg.fallbackSvg ?? '', msg.options);
      workerScope.postMessage({
        type: 'CAM_PLAN_RESULT',
        requestId: msg.requestId,
        plan,
      });
    } catch (err) {
      workerScope.postMessage({
        type: 'ERROR',
        requestId: msg.requestId,
        kind: 'cam',
        error: err instanceof Error ? err.message : 'Worker CAM planning failed',
      });
    }
    return;
  }

  if (msg.type === 'OCR_TEXT_REGION') {
    try {
      const report = recognizeRasterTextRegion({
        sourceRaster: msg.source,
        cropNorm: msg.cropNorm,
        sheetWidthMm: msg.sheetWidthMm,
        fallbackLabel: msg.fallbackLabel,
      });
      workerScope.postMessage({
        type: 'OCR_RESULT',
        requestId: msg.requestId,
        report,
      });
    } catch (err) {
      workerScope.postMessage({
        type: 'ERROR',
        requestId: msg.requestId,
        kind: 'ocr',
        error: err instanceof Error ? err.message : 'Worker OCR failed',
      });
    }
  }
};
