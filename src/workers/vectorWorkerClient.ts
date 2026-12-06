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
  stripPreprocessedBuffers,
} from '../engine/vectorCache';
import { VectorDocument } from '../engine/vectorDocument';
import type { WorkerRequest, WorkerResponse } from './vectorEngine.worker';

export class SupersededJobError extends Error {
  readonly superseded = true;
  constructor(message = 'Job superseded by newer request') {
    super(message);
    this.name = 'SupersededJobError';
  }
}

interface PendingJob<T> {
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

class VectorEngineWorkerClient {
  private worker: Worker | null = null;
  private nextRequestId = 1;
  private latestVectorRequestId = 0;
  private latestCamRequestId = 0;
  private latestOcrRequestId = 0;
  private latestDetectRequestId = 0;
  private lastRasterSignature = '';
  private pendingVector = new Map<
    number,
    PendingJob<{ result: CncVectorResult; action: 'vectorize_worker' | 'scale_transform' }>
  >();
  private pendingDetect = new Map<number, PendingJob<RepeatMotifDetectionReport>>();
  private pendingDecompose = new Map<
    number,
    PendingJob<{ result: CncVectorResult; detectionReport: RepeatMotifDetectionReport | null }>
  >();
  private pendingCam = new Map<number, PendingJob<SheetCamPlan>>();
  private pendingOcr = new Map<number, PendingJob<TextRegionOcrReport>>();

  private ensureWorker(): Worker | null {
    if (typeof Worker === 'undefined') return null;
    if (this.worker) return this.worker;
    try {
      const w = new Worker(new URL('./vectorEngine.worker.ts', import.meta.url), {
        type: 'module',
      });
      w.onmessage = (ev: MessageEvent<WorkerResponse>) => {
        this.handleMessage(ev.data);
      };
      w.onerror = (err) => {
        const message = err instanceof ErrorEvent ? err.message : 'Worker runtime error';
        this.rejectAllPending(new Error(message));
        this.disposeWorker();
      };
      this.worker = w;
      return w;
    } catch {
      return null;
    }
  }

  private rejectAllPending(err: unknown): void {
    for (const [, p] of this.pendingVector) p.reject(err);
    this.pendingVector.clear();
    for (const [, p] of this.pendingDetect) p.reject(err);
    this.pendingDetect.clear();
    for (const [, p] of this.pendingDecompose) p.reject(err);
    this.pendingDecompose.clear();
    for (const [, p] of this.pendingCam) p.reject(err);
    this.pendingCam.clear();
    for (const [, p] of this.pendingOcr) p.reject(err);
    this.pendingOcr.clear();
  }

  private disposeWorker(): void {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore termination error
      }
      this.worker = null;
    }
  }

  private handleMessage(msg: WorkerResponse): void {
    if (!msg) return;
    if (msg.type === 'VECTORIZE_RESULT') {
      const job = this.pendingVector.get(msg.requestId);
      if (!job) return;
      this.pendingVector.delete(msg.requestId);
      if (msg.requestId !== this.latestVectorRequestId) {
        job.reject(new SupersededJobError());
        return;
      }
      job.resolve({ result: msg.result, action: msg.action });
      return;
    }

    if (msg.type === 'DETECT_REPEAT_RESULT') {
      const job = this.pendingDetect.get(msg.requestId);
      if (!job) return;
      this.pendingDetect.delete(msg.requestId);
      if (msg.requestId !== this.latestDetectRequestId) {
        job.reject(new SupersededJobError());
        return;
      }
      job.resolve(msg.report);
      return;
    }

    if (msg.type === 'DECOMPOSE_RESULT') {
      const job = this.pendingDecompose.get(msg.requestId);
      if (!job) return;
      this.pendingDecompose.delete(msg.requestId);
      if (msg.requestId !== this.latestVectorRequestId) {
        job.reject(new SupersededJobError());
        return;
      }
      job.resolve({ result: msg.result, detectionReport: msg.detectionReport });
      return;
    }

    if (msg.type === 'CAM_PLAN_RESULT') {
      const job = this.pendingCam.get(msg.requestId);
      if (!job) return;
      this.pendingCam.delete(msg.requestId);
      if (msg.requestId !== this.latestCamRequestId) {
        job.reject(new SupersededJobError());
        return;
      }
      job.resolve(msg.plan);
      return;
    }

    if (msg.type === 'OCR_RESULT') {
      const job = this.pendingOcr.get(msg.requestId);
      if (!job) return;
      this.pendingOcr.delete(msg.requestId);
      if (msg.requestId !== this.latestOcrRequestId) {
        job.reject(new SupersededJobError());
        return;
      }
      job.resolve(msg.report);
      return;
    }

    if (msg.type === 'ERROR') {
      if (msg.kind === 'vectorize') {
        const job = this.pendingVector.get(msg.requestId);
        if (job) {
          this.pendingVector.delete(msg.requestId);
          job.reject(new Error(msg.error));
        }
        const detJob = this.pendingDetect.get(msg.requestId);
        if (detJob) {
          this.pendingDetect.delete(msg.requestId);
          detJob.reject(new Error(msg.error));
        }
        const dJob = this.pendingDecompose.get(msg.requestId);
        if (dJob) {
          this.pendingDecompose.delete(msg.requestId);
          dJob.reject(new Error(msg.error));
        }
      } else if (msg.kind === 'ocr') {
        const job = this.pendingOcr.get(msg.requestId);
        if (job) {
          this.pendingOcr.delete(msg.requestId);
          job.reject(new Error(msg.error));
        }
      } else {
        const job = this.pendingCam.get(msg.requestId);
        if (job) {
          this.pendingCam.delete(msg.requestId);
          job.reject(new Error(msg.error));
        }
      }
    }
  }

  private supersedePendingVectorJobs(source: RasterBuffer): void {
    const sig = hashRasterBuffer(source);
    const rasterChangedWhileBusy =
      (this.pendingVector.size > 0 || this.pendingDecompose.size > 0) &&
      this.lastRasterSignature !== '' &&
      this.lastRasterSignature !== sig;
    this.lastRasterSignature = sig;

    for (const [oldId, job] of this.pendingVector.entries()) {
      this.pendingVector.delete(oldId);
      job.reject(new SupersededJobError());
    }
    for (const [oldId, job] of this.pendingDecompose.entries()) {
      this.pendingDecompose.delete(oldId);
      job.reject(new SupersededJobError());
    }

    if (rasterChangedWhileBusy) {
      for (const [oldCamId, camJob] of this.pendingCam.entries()) {
        this.pendingCam.delete(oldCamId);
        camJob.reject(new SupersededJobError());
      }
      this.disposeWorker();
    }
  }

  async vectorizeRaster(params: {
    source: RasterBuffer;
    targetWidthMm: number;
    mode: EngineMode;
    options: VectorizeOptions;
  }): Promise<{ result: CncVectorResult; action: 'vectorize_worker' | 'scale_transform' }> {
    this.supersedePendingVectorJobs(params.source);

    const requestId = this.nextRequestId++;
    this.latestVectorRequestId = requestId;

    const worker = this.ensureWorker();
    if (!worker) {
      const res = getCachedVectorize(
        params.source,
        params.targetWidthMm,
        params.mode,
        params.options,
      );
      return { result: stripPreprocessedBuffers(res), action: 'vectorize_worker' };
    }

    return new Promise((resolve, reject) => {
      this.pendingVector.set(requestId, { resolve, reject });
      const payload: WorkerRequest = {
        type: 'VECTORIZE_RASTER',
        requestId,
        source: params.source,
        targetWidthMm: params.targetWidthMm,
        mode: params.mode,
        options: params.options,
      };
      worker.postMessage(payload);
    });
  }

  async detectRepeatMotif(params: {
    source: RasterBuffer;
    targetWidthMm: number;
    maxWorkingPx?: number;
    masterCropNorm?: NormalizedRect | null;
    masterPolygonNorm?: Point[] | null;
    separateTileRaster?: RasterBuffer | null;
  }): Promise<RepeatMotifDetectionReport> {
    for (const [oldId, job] of this.pendingDetect.entries()) {
      this.pendingDetect.delete(oldId);
      job.reject(new SupersededJobError());
    }

    const requestId = this.nextRequestId++;
    this.latestDetectRequestId = requestId;

    const worker = this.ensureWorker();
    if (!worker) {
      const working = normalizeWorkingRaster(params.source, params.maxWorkingPx ?? 1400).working;
      const masterBuf = params.separateTileRaster
        ? params.separateTileRaster
        : cropRasterBuffer(
            working,
            params.masterCropNorm ?? { x: 0.08, y: 0.08, w: 0.24, h: 0.24 },
            0,
          ).cropped;
      return detectRepeatMotifInstances(working, masterBuf, params.targetWidthMm, {
        masterCropNorm: params.separateTileRaster
          ? null
          : params.masterCropNorm ?? { x: 0.08, y: 0.08, w: 0.24, h: 0.24 },
        masterPolygonNorm: params.separateTileRaster ? null : params.masterPolygonNorm ?? null,
        isSeparateTile: Boolean(params.separateTileRaster),
      });
    }

    return new Promise((resolve, reject) => {
      this.pendingDetect.set(requestId, { resolve, reject });
      const payload: WorkerRequest = {
        type: 'DETECT_REPEAT_MOTIF',
        requestId,
        source: params.source,
        targetWidthMm: params.targetWidthMm,
        maxWorkingPx: params.maxWorkingPx,
        masterCropNorm: params.masterCropNorm,
        masterPolygonNorm: params.masterPolygonNorm,
        separateTileRaster: params.separateTileRaster,
      };
      worker.postMessage(payload);
    });
  }

  async decomposeAssemble(params: {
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
  }): Promise<{ result: CncVectorResult; detectionReport: RepeatMotifDetectionReport | null }> {
    this.supersedePendingVectorJobs(params.source);

    const requestId = this.nextRequestId++;
    this.latestVectorRequestId = requestId;

    const worker = this.ensureWorker();
    if (!worker) {
      const out = assembleDecomposedVectorResult({
        source: params.source,
        targetWidthMm: params.targetWidthMm,
        mode: params.mode,
        vectorizeOptions: params.options,
        decompositionMode: params.decompositionMode,
        repeatConfig: params.repeatConfig,
        cropRegions: params.cropRegions,
        includeOuterBorderFromFull: params.includeOuterBorderFromFull,
      });
      return {
        result: stripPreprocessedBuffers(out.result),
        detectionReport: out.detectionReport,
      };
    }

    return new Promise((resolve, reject) => {
      this.pendingDecompose.set(requestId, { resolve, reject });
      const payload: WorkerRequest = {
        type: 'DECOMPOSE_ASSEMBLE',
        requestId,
        source: params.source,
        targetWidthMm: params.targetWidthMm,
        mode: params.mode,
        options: params.options,
        decompositionMode: params.decompositionMode,
        repeatConfig: params.repeatConfig,
        cropRegions: params.cropRegions,
        includeOuterBorderFromFull: params.includeOuterBorderFromFull,
      };
      worker.postMessage(payload);
    });
  }

  async planCam(params: {
    document: VectorDocument | null;
    fallbackSvg?: string;
    options: SheetCamOptions;
  }): Promise<SheetCamPlan> {
    for (const [oldId, job] of this.pendingCam.entries()) {
      this.pendingCam.delete(oldId);
      job.reject(new SupersededJobError());
    }

    const requestId = this.nextRequestId++;
    this.latestCamRequestId = requestId;

    const worker = this.ensureWorker();
    if (!worker) {
      return params.document
        ? getCachedSheetCamPlan(params.document, params.options)
        : planSheetCamToolpath(params.fallbackSvg ?? '', params.options);
    }

    return new Promise((resolve, reject) => {
      this.pendingCam.set(requestId, { resolve, reject });
      const payload: WorkerRequest = {
        type: 'PLAN_CAM',
        requestId,
        document: params.document,
        fallbackSvg: params.fallbackSvg,
        options: params.options,
      };
      worker.postMessage(payload);
    });
  }

  async recognizeTextRegion(params: {
    source: RasterBuffer;
    cropNorm: NormalizedRect;
    sheetWidthMm: number;
    fallbackLabel?: string;
  }): Promise<TextRegionOcrReport> {
    for (const [oldId, job] of this.pendingOcr.entries()) {
      this.pendingOcr.delete(oldId);
      job.reject(new SupersededJobError());
    }

    const requestId = this.nextRequestId++;
    this.latestOcrRequestId = requestId;

    const worker = this.ensureWorker();
    if (!worker) {
      return recognizeRasterTextRegion({
        sourceRaster: params.source,
        cropNorm: params.cropNorm,
        sheetWidthMm: params.sheetWidthMm,
        fallbackLabel: params.fallbackLabel,
      });
    }

    return new Promise((resolve, reject) => {
      this.pendingOcr.set(requestId, { resolve, reject });
      const payload: WorkerRequest = {
        type: 'OCR_TEXT_REGION',
        requestId,
        source: params.source,
        cropNorm: params.cropNorm,
        sheetWidthMm: params.sheetWidthMm,
        fallbackLabel: params.fallbackLabel,
      };
      worker.postMessage(payload);
    });
  }
}

export const vectorWorkerClient = new VectorEngineWorkerClient();
