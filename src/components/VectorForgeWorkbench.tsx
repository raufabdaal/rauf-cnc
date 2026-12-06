import {
  Archive,
  Bug,
  ChevronDown,
  ChevronUp,
  Code2,
  Cpu,
  Download,
  FileSpreadsheet,
  FileText,
  Layers,
  Loader2,
  Moon,
  PlayCircle,
  RotateCcw,
  ScrollText,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Type,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { ChangeEvent, memo, PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { triggerBlobDownload, triggerTextDownload } from '../api';
import { mergeBlueprintIntoDocument } from '../engine/blueprintBridge';
import { CutOrderMode, exportCamPlanToSvg, SheetCamPlan } from '../engine/camToolpath';
import { generateDiagnosticZipBundle } from '../engine/diagnosticBundle';
import { DxfVersion, exportCamPlanToDxf, exportCncSvgToDxf, exportVectorDocumentToDxf } from '../engine/dxfExporter';
import {
  buildExportFilename,
  ExportViewId,
  getAvailableExportViews,
  resolveExportViewPayload,
} from '../engine/exportViews';
import {
  NormalizedRect,
  RegionCropSpec,
  RegionRole,
  RepeatMotifDetectionReport,
  RepeatMotifOverrides,
} from '../engine/rasterDecomposition';
import { rasterBufferToDataUrl, SAMPLE_FIXTURES } from '../engine/samples';
import {
  DEFAULT_MACHINE_ID,
  DEFAULT_SHEET_MATERIAL_ID,
  DEFAULT_SHEET_THICKNESS_MM,
  LeadInType,
  MACHINE_PROFILES,
  MachineProfileId,
  POST_PROCESSOR_OPTIONS,
  PostProcessorId,
  resolveSheetCamPreset,
  SHEET_MATERIALS,
  SheetMaterialId,
} from '../engine/sheetMaterials';
import { buildVectorPassThroughResult, ingestUploadedFileBytes } from '../engine/smartIntake';
import { extractImageFileMetadata } from '../engine/sourcePipeline';
import { TextRegionOcrReport } from '../engine/textOcr';
import {
  CncVectorResult,
  ContourFilterMode,
  DualViewMode,
  EngineMode,
  Point,
  RasterBuffer,
  SharpenMode,
  SourceRasterMetadata,
  SymmetryMode,
} from '../engine/types';
import {
  revalidateVectorResultCam,
  scaleCncVectorResult,
} from '../engine/vectorCache';
import {
  extractAnchorNodesFromDocument,
  importSvgToVectorDocument,
  serializeVectorDocumentToSvg,
  VectorDocument,
} from '../engine/vectorDocument';
import { SupersededJobError, vectorWorkerClient } from '../workers/vectorWorkerClient';
import {
  buildVectorForgePackData,
  generateVectorForgeFullPack,
  generateVectorForgeJobSheetPdfBytes,
  generateVectorForgePdfBytes,
  VectorForgePackSpecs,
} from '../standalone/vectorForgePackBuilder';
import { BlueprintCodeDrawer } from './BlueprintCodeDrawer';
import { DecompositionBar } from './DecompositionBar';
import { MatchTextDrawer } from './MatchTextDrawer';
import { PreCleanupModal, PreCleanupModalMode } from './PreCleanupModal';
import { SourceCropOverlay } from './SourceCropOverlay';
import { ToolpathSimView } from './ToolpathSimView';

const STANDARD_FINISHES = [
  'As Cut / Mill Scale',
  '2B / Brushed Stainless',
  'As Machined / Deburred',
  'Powder Coated Matte Black',
  'Flame-Polished Laser Edge',
];

interface VectorForgeWorkbenchProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onExitToTechDraw: () => void;
}

interface DebouncedNumberInputProps {
  value: number;
  onCommit: (next: number) => void;
  min?: number;
  step?: string;
  allowZero?: boolean;
  delayMs?: number;
  className?: string;
  'aria-label'?: string;
  'data-testid'?: string;
}

function DebouncedNumberInput({
  value,
  onCommit,
  min,
  step,
  allowZero = false,
  delayMs = 180,
  className,
  'aria-label': ariaLabel,
  'data-testid': dataTestId,
}: DebouncedNumberInputProps) {
  const [draft, setDraft] = useState<string>(() => String(value));
  const focusedRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!focusedRef.current) {
      setDraft(String(value));
    }
  }, [value]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const parseValid = (raw: string): number | null => {
    const n = parseFloat(raw);
    if (!Number.isFinite(n)) return null;
    if (allowZero ? n < 0 : n <= 0) return null;
    if (min !== undefined && n < min) return null;
    return n;
  };

  const commitDraft = (raw: string) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const parsed = parseValid(raw);
    if (parsed !== null) {
      if (parsed !== value) onCommit(parsed);
    } else {
      setDraft(String(value));
    }
  };

  return (
    <input
      type="number"
      min={min !== undefined ? String(min) : undefined}
      step={step}
      value={draft}
      aria-label={ariaLabel}
      data-testid={dataTestId}
      className={className}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onChange={(e) => {
        const nextRaw = e.target.value;
        setDraft(nextRaw);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        const parsed = parseValid(nextRaw);
        if (parsed !== null) {
          timerRef.current = window.setTimeout(() => {
            onCommit(parsed);
          }, delayMs);
        }
      }}
      onBlur={() => {
        focusedRef.current = false;
        commitDraft(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commitDraft(draft);
          (e.currentTarget as HTMLInputElement).blur();
        }
      }}
    />
  );
}

const MemoizedSvgHtml = memo(function MemoizedSvgHtml({
  html,
  className,
  style,
  'data-testid': dataTestId,
}: {
  html: string;
  className?: string;
  style?: React.CSSProperties;
  'data-testid'?: string;
}) {
  return (
    <div
      data-testid={dataTestId}
      className={className}
      style={style}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

async function decodeRasterBytesInBrowser(
  bytes: Uint8Array,
  mimeType: string,
): Promise<RasterBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mimeType || 'image/png' });
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode uploaded image.'));
      el.src = url;
    });

    const w = Math.max(1, img.naturalWidth || img.width);
    const h = Math.max(1, img.naturalHeight || img.height);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not allocate native 2D canvas context for raster decode.');
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    return { width: w, height: h, data: imgData.data };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function rasterBufferToPngBlob(raster: RasterBuffer): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, raster.width);
  canvas.height = Math.max(1, raster.height);
  const ctx = canvas.getContext('2d')!;
  const imgData = new ImageData(new Uint8ClampedArray(raster.data), raster.width, raster.height);
  ctx.putImageData(imgData, 0, 0);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('PNG export failed.'));
    }, 'image/png');
  });
}

async function imageDataUrlToPngBytes(dataUrl: string): Promise<Uint8Array> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Failed to encode reference PNG for PDF.'));
    el.src = dataUrl;
  });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, img.naturalWidth || img.width);
  canvas.height = Math.max(1, img.naturalHeight || img.height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('Canvas PNG export failed.'));
    }, 'image/png');
  });
  return new Uint8Array(await blob.arrayBuffer());
}

export function VectorForgeWorkbench({
  theme,
  onToggleTheme,
  onExitToTechDraw,
}: VectorForgeWorkbenchProps) {
  const uploadRef = useRef<HTMLInputElement | null>(null);

  const [selectedSampleId, setSelectedSampleId] = useState<string>(SAMPLE_FIXTURES[0].id);
  const [sourceName, setSourceName] = useState<string>(SAMPLE_FIXTURES[0].name);
  const [sourceRaster, setSourceRaster] = useState<RasterBuffer>(() => SAMPLE_FIXTURES[0].buildBuffer());
  const [sourcePreviewUrl, setSourcePreviewUrl] = useState<string>(() =>
    rasterBufferToDataUrl(SAMPLE_FIXTURES[0].buildBuffer()),
  );
  const [rawUneditedRaster, setRawUneditedRaster] = useState<RasterBuffer>(() =>
    SAMPLE_FIXTURES[0].buildBuffer(),
  );
  const [rawUneditedPreviewUrl, setRawUneditedPreviewUrl] = useState<string>(() =>
    rasterBufferToDataUrl(SAMPLE_FIXTURES[0].buildBuffer()),
  );

  const [vectorPassThroughSource, setVectorPassThroughSource] = useState<{
    sourceKind: 'svg_vector' | 'dxf_vector' | 'pdf_vector';
    document: VectorDocument;
  } | null>(null);
  const [baseVectorResult, setBaseVectorResult] = useState<CncVectorResult | null>(null);
  const [isComputingVector, setIsComputingVector] = useState<boolean>(true);
  const [camPlan, setCamPlan] = useState<SheetCamPlan | null>(null);
  const [isPlanningCam, setIsPlanningCam] = useState<boolean>(false);
  const [lastPipelineAction, setLastPipelineAction] = useState<
    | 'vectorize_worker'
    | 'decompose_assemble'
    | 'scale_transform'
    | 'svg_passthrough'
    | 'dxf_passthrough'
    | 'pdf_vector_passthrough'
  >('vectorize_worker');
  const lastTraceKeyRef = useRef<string>('');
  const lastRasterResultRef = useRef<CncVectorResult | null>(null);
  const targetWidthMmRef = useRef<number>(400);
  const camRulesRef = useRef<{ kerfMm: number; minBridgeMm: number; minHoleMm: number }>({
    kerfMm: 0.2,
    minBridgeMm: 1.0,
    minHoleMm: 0.8,
  });

  // Decoupled Pre-Cleanup Upload Handoff / Studio modal state
  const [cleanupModalOpen, setCleanupModalOpen] = useState<boolean>(false);
  const [cleanupModalMode, setCleanupModalMode] = useState<PreCleanupModalMode>('handoff');
  const [sourceMetadata, setSourceMetadata] = useState<Partial<SourceRasterMetadata> | undefined>(
    undefined,
  );
  const [pendingUpload, setPendingUpload] = useState<{
    fileName: string;
    raster: RasterBuffer;
    previewUrl: string;
    metadata?: Partial<SourceRasterMetadata>;
  } | null>(null);

  // Zero-guesswork Material + Thickness + Machine Preset (Default: 2.0mm Mild Steel — Fiber Laser)
  const initialCamPreset = useMemo(
    () =>
      resolveSheetCamPreset(
        DEFAULT_SHEET_MATERIAL_ID,
        DEFAULT_SHEET_THICKNESS_MM,
        DEFAULT_MACHINE_ID,
      ),
    [],
  );

  const [materialId, setMaterialId] = useState<SheetMaterialId>(DEFAULT_SHEET_MATERIAL_ID);
  const [thicknessMm, setThicknessMm] = useState<number>(DEFAULT_SHEET_THICKNESS_MM);
  const [machineId, setMachineId] = useState<MachineProfileId>(DEFAULT_MACHINE_ID);

  // Vectorizer & CAM parameters (auto-populated from Material+Thickness+Machine, editable in Advanced CAM Tuning)
  const [mode, setMode] = useState<EngineMode>('auto');
  const [targetWidthMm, setTargetWidthMm] = useState<number>(400);
  const [kerfMm, setKerfMm] = useState<number>(initialCamPreset.kerfMm);
  const [feedRateMmMin, setFeedRateMmMin] = useState<number>(initialCamPreset.feedRateMmMin);
  const [pierceDelayS, setPierceDelayS] = useState<number>(initialCamPreset.pierceDelayS);
  const [leadInType, setLeadInType] = useState<LeadInType>(initialCamPreset.leadInType);
  const [leadInLengthMm, setLeadInLengthMm] = useState<number>(initialCamPreset.leadInLengthMm);
  const [leadOutLengthMm, setLeadOutLengthMm] = useState<number>(initialCamPreset.leadOutLengthMm);
  const [cutOrder, setCutOrder] = useState<CutOrderMode>('score_inner_outer');
  const [postProcessor, setPostProcessor] = useState<PostProcessorId>(initialCamPreset.postProcessor);
  const [minBridgeMm, setMinBridgeMm] = useState<number>(initialCamPreset.minBridgeMm);
  const [minHoleMm, setMinHoleMm] = useState<number>(initialCamPreset.minHoleMm);
  const [tabsEnabled, setTabsEnabled] = useState<boolean>(false);
  const [tabWidthMm, setTabWidthMm] = useState<number>(1.0);
  const [dxfVersion, setDxfVersion] = useState<DxfVersion>('R14');
  const [sheetWidthMm, setSheetWidthMm] = useState<number>(1250);
  const [sheetHeightMm, setSheetHeightMm] = useState<number>(2500);

  const [angleSnap, setAngleSnap] = useState<boolean>(true);
  const [snapHoleDiameters, setSnapHoleDiameters] = useState<boolean>(true);
  const [autoGridSnap, setAutoGridSnap] = useState<boolean>(true);
  const [hollowStrokeDetection, setHollowStrokeDetection] = useState<boolean>(true);
  const [contourFilter, setContourFilter] = useState<ContourFilterMode>('all');
  const [skipContourView, setSkipContourView] = useState<boolean>(false);
  const [normalizeRepeatedShapes, setNormalizeRepeatedShapes] = useState<boolean>(false);
  const [fontMatchEnabled, setFontMatchEnabled] = useState<boolean>(false);
  const [symmetryMode, setSymmetryMode] = useState<SymmetryMode>('none');
  const [sharpenMode, setSharpenMode] = useState<SharpenMode>('off');

  // Inspection & export UI state (Advanced drawer closed by default)
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [exportMenuOpen, setExportMenuOpen] = useState<boolean>(false);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const [inspectTab, setInspectTab] = useState<'side_by_side' | 'overlay' | 'toolpath_sim' | 'svg_xml'>(
    'side_by_side',
  );
  const [dualViewMode, setDualViewMode] = useState<DualViewMode>('centerline');
  const [overlayOpacity, setOverlayOpacity] = useState<number>(0.85);
  const [showOuter, setShowOuter] = useState<boolean>(true);
  const [showPockets, setShowPockets] = useState<boolean>(true);
  const [showScore, setShowScore] = useState<boolean>(true);
  const [showHazards, setShowHazards] = useState<boolean>(true);
  const [showNodes, setShowNodes] = useState<boolean>(false);
  const [zoomPct, setZoomPct] = useState<number>(100);
  const [panOffset, setPanOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const panDragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  }>({ active: false, startX: 0, startY: 0, origX: 0, origY: 0 });
  const [exportView, setExportView] = useState<ExportViewId>('active');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Phase 2: Guided Raster Decomposition & Underlay Verification state
  const [decompositionMode, setDecompositionMode] = useState<
    'full_auto' | 'repeat_motif' | 'crop_regions'
  >('full_auto');
  const [cropToolMode, setCropToolMode] = useState<'box' | 'lasso'>('box');
  const [masterCropNorm, setMasterCropNorm] = useState<NormalizedRect | null>(null);
  const [masterPolygonNorm, setMasterPolygonNorm] = useState<Point[] | null>(null);
  const [separateTileRaster, setSeparateTileRaster] = useState<RasterBuffer | null>(null);
  const [separateTileName, setSeparateTileName] = useState<string | null>(null);
  const [repeatOverrides, setRepeatOverrides] = useState<RepeatMotifOverrides>({
    enabled: true,
    groupEnabled: true,
    includeOuterBorder: true,
    dedupeSharedEdges: true,
  });
  const [detectionReport, setDetectionReport] = useState<RepeatMotifDetectionReport | null>(null);
  const [isDetectingMatches, setIsDetectingMatches] = useState<boolean>(false);
  const [repeatApplied, setRepeatApplied] = useState<boolean>(false);
  const [showMatchOverlays, setShowMatchOverlays] = useState<boolean>(true);
  const [cropRegions, setCropRegions] = useState<RegionCropSpec[]>([]);
  const [activeDrawRole, setActiveDrawRole] = useState<RegionRole>('artwork');
  const [selectedRegionId, setSelectedRegionId] = useState<string | null>(null);
  const [underlayOpacity, setUnderlayOpacity] = useState<number>(0);

  // Phase 3: Match Text (OCR + Stencil), Blueprint Code & Diagnostic Bundle state
  const [matchTextOpen, setMatchTextOpen] = useState<boolean>(false);
  const [blueprintOpen, setBlueprintOpen] = useState<boolean>(false);
  const [ocrReport, setOcrReport] = useState<TextRegionOcrReport | null>(null);
  const [isRunningOcr, setIsRunningOcr] = useState<boolean>(false);
  const [lastOcrMs, setLastOcrMs] = useState<number | null>(null);
  const [lastCamPlanMs, setLastCamPlanMs] = useState<number | null>(null);
  const [blueprintApplied, setBlueprintApplied] = useState<boolean>(false);
  const [preCleanupApplied, setPreCleanupApplied] = useState<boolean>(false);

  // Pack & Job Sheet Metadata
  const [packTitle, setPackTitle] = useState<string>('');
  const [drawingNumber, setDrawingNumber] = useState<string>('VF-0001');
  const [finish, setFinish] = useState<string>(initialCamPreset.finish);
  const [tolerances, setTolerances] = useState<string>('ISO 2768-mK (±0.10 mm)');
  const [customNotes, setCustomNotes] = useState<string>('');
  const [packingStatus, setPackingStatus] = useState<'idle' | 'pdf' | 'job' | 'zip'>('idle');

  const applyMaterialMachinePreset = useCallback(
    (nextMat: SheetMaterialId, nextThk: number, nextMach?: MachineProfileId) => {
      const matSpec = SHEET_MATERIALS[nextMat];
      const validThk = matSpec.thicknessesMm.includes(nextThk)
        ? nextThk
        : matSpec.thicknessesMm.includes(2.0)
          ? 2.0
          : matSpec.thicknessesMm[0];
      const resolvedMach = nextMach ?? matSpec.recommendedMachine;
      const cfg = resolveSheetCamPreset(nextMat, validThk, resolvedMach);

      setMaterialId(cfg.materialId);
      setThicknessMm(cfg.thicknessMm);
      setMachineId(cfg.machineId);
      setKerfMm(cfg.kerfMm);
      setFeedRateMmMin(cfg.feedRateMmMin);
      setPierceDelayS(cfg.pierceDelayS);
      setLeadInType(cfg.leadInType);
      setLeadInLengthMm(cfg.leadInLengthMm);
      setLeadOutLengthMm(cfg.leadOutLengthMm);
      setPostProcessor(cfg.postProcessor);
      setMinBridgeMm(cfg.minBridgeMm);
      setMinHoleMm(cfg.minHoleMm);
      setFinish(cfg.finish);
    },
    [],
  );

  targetWidthMmRef.current = Math.max(5, targetWidthMm);
  camRulesRef.current = { kerfMm, minBridgeMm, minHoleMm };

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onDocDown = (ev: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(ev.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDocDown);
    return () => window.removeEventListener('mousedown', onDocDown);
  }, [exportMenuOpen]);

  const isDecomposeReady = useMemo(() => {
    if (vectorPassThroughSource) return false;
    if (decompositionMode === 'repeat_motif') {
      return repeatApplied && (masterCropNorm !== null || separateTileRaster !== null);
    }
    if (decompositionMode === 'crop_regions') {
      return cropRegions.some((r) => r.enabled);
    }
    return false;
  }, [vectorPassThroughSource, decompositionMode, repeatApplied, masterCropNorm, separateTileRaster, cropRegions]);

  const rasterTraceKey = useMemo(
    () =>
      JSON.stringify({
        w: sourceRaster.width,
        h: sourceRaster.height,
        len: sourceRaster.data.length,
        name: sourceName,
        mode,
        angleSnap,
        snapHoleDiameters,
        autoGridSnap,
        hollowStrokeDetection,
        contourFilter,
        skipContourView,
        normalizeRepeatedShapes,
        fontMatchEnabled,
        symmetryMode,
        sharpenMode,
        fn: sourceMetadata?.fileName,
        decomp: isDecomposeReady
          ? {
              decompositionMode,
              masterCropNorm,
              masterPolygonNorm,
              tileSig: separateTileRaster
                ? `${separateTileRaster.width}x${separateTileRaster.height}:${separateTileName}`
                : null,
              repeatOverrides,
              cropRegions,
            }
          : 'full_auto',
      }),
    [
      sourceRaster,
      sourceName,
      mode,
      angleSnap,
      snapHoleDiameters,
      autoGridSnap,
      hollowStrokeDetection,
      contourFilter,
      skipContourView,
      normalizeRepeatedShapes,
      fontMatchEnabled,
      symmetryMode,
      sharpenMode,
      sourceMetadata?.fileName,
      isDecomposeReady,
      decompositionMode,
      masterCropNorm,
      masterPolygonNorm,
      separateTileRaster,
      separateTileName,
      repeatOverrides,
      cropRegions,
    ],
  );

  // Vectorization pipeline (Worker trace / native pass-through):
  // NEVER re-runs or supersedes an in-flight worker trace when only targetWidthMm changes.
  useEffect(() => {
    const safeWidth = targetWidthMmRef.current;

    if (vectorPassThroughSource) {
      try {
        setErrorMsg(null);
        const basePass = buildVectorPassThroughResult({
          document: vectorPassThroughSource.document,
          sourceKind: vectorPassThroughSource.sourceKind,
          ...camRulesRef.current,
        });
        const finalPass =
          Math.abs(basePass.widthMm - safeWidth) > 0.05
            ? scaleCncVectorResult(basePass, safeWidth, camRulesRef.current)
            : basePass;
        setBaseVectorResult(finalPass);
        setIsComputingVector(false);
        setLastPipelineAction(
          Math.abs(basePass.widthMm - safeWidth) > 0.05
            ? 'scale_transform'
            : vectorPassThroughSource.sourceKind === 'dxf_vector'
              ? 'dxf_passthrough'
              : vectorPassThroughSource.sourceKind === 'pdf_vector'
                ? 'pdf_vector_passthrough'
                : 'svg_passthrough',
        );
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Vector intake error');
        setIsComputingVector(false);
      }
      return;
    }

    if (lastRasterResultRef.current && lastTraceKeyRef.current === rasterTraceKey) {
      const scaled = scaleCncVectorResult(lastRasterResultRef.current, safeWidth, camRulesRef.current);
      setBaseVectorResult(scaled);
      setIsComputingVector(false);
      setLastPipelineAction('scale_transform');
      return;
    }

    let cancelled = false;
    setIsComputingVector(true);
    setErrorMsg(null);

    const commonOpts = {
      angleSnap,
      snapHoleDiameters,
      autoGridSnap,
      hollowStrokeDetection,
      contourFilter,
      skipContourView,
      normalizeRepeatedShapes,
      fontMatchEnabled,
      symmetryMode,
      preserveNativeResolution: true,
      maxWorkingPx: 1400,
      sharpenMode,
      sourceMetadata,
      ...camRulesRef.current,
    };

    if (isDecomposeReady && decompositionMode !== 'full_auto') {
      vectorWorkerClient
        .decomposeAssemble({
          source: sourceRaster,
          targetWidthMm: safeWidth,
          mode,
          options: commonOpts,
          decompositionMode,
          repeatConfig:
            decompositionMode === 'repeat_motif'
              ? {
                  masterCropNorm,
                  masterPolygonNorm,
                  separateTileRaster,
                  overrides: repeatOverrides,
                }
              : undefined,
          cropRegions: decompositionMode === 'crop_regions' ? cropRegions : undefined,
        })
        .then(({ result: workerRes, detectionReport: rep }) => {
          if (cancelled) return;
          lastTraceKeyRef.current = rasterTraceKey;
          lastRasterResultRef.current = workerRes;
          const desiredW = targetWidthMmRef.current;
          const rescaled = Math.abs(workerRes.widthMm - desiredW) > 0.05;
          const finalRes = rescaled
            ? scaleCncVectorResult(workerRes, desiredW, camRulesRef.current)
            : workerRes;
          setDetectionReport(rep);
          setBaseVectorResult(finalRes);
          setLastPipelineAction(rescaled ? 'scale_transform' : 'decompose_assemble');
          setIsComputingVector(false);
        })
        .catch((err) => {
          if (cancelled || err instanceof SupersededJobError || (err as { superseded?: boolean })?.superseded) {
            return;
          }
          setErrorMsg(err instanceof Error ? err.message : 'Decomposition error');
          setIsComputingVector(false);
        });
    } else {
      vectorWorkerClient
        .vectorizeRaster({
          source: sourceRaster,
          targetWidthMm: safeWidth,
          mode,
          options: commonOpts,
        })
        .then(({ result: workerRes, action }) => {
          if (cancelled) return;
          lastTraceKeyRef.current = rasterTraceKey;
          lastRasterResultRef.current = workerRes;
          const desiredW = targetWidthMmRef.current;
          const rescaled = Math.abs(workerRes.widthMm - desiredW) > 0.05;
          const finalRes = rescaled
            ? scaleCncVectorResult(workerRes, desiredW, camRulesRef.current)
            : workerRes;
          setBaseVectorResult(finalRes);
          setLastPipelineAction(rescaled ? 'scale_transform' : action);
          setIsComputingVector(false);
        })
        .catch((err) => {
          if (cancelled || err instanceof SupersededJobError || (err as { superseded?: boolean })?.superseded) {
            return;
          }
          setErrorMsg(err instanceof Error ? err.message : 'Vectorization error');
          setIsComputingVector(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [
    vectorPassThroughSource,
    rasterTraceKey,
    sourceRaster,
    mode,
    angleSnap,
    snapHoleDiameters,
    autoGridSnap,
    hollowStrokeDetection,
    contourFilter,
    skipContourView,
    normalizeRepeatedShapes,
    fontMatchEnabled,
    symmetryMode,
    sharpenMode,
    sourceMetadata,
    isDecomposeReady,
    decompositionMode,
    masterCropNorm,
    masterPolygonNorm,
    separateTileRaster,
    repeatOverrides,
    cropRegions,
  ]);

  // True zero-recompute (<5ms) affine scaling when targetWidthMm (W: or H:) changes
  useEffect(() => {
    const safeWidth = Math.max(5, targetWidthMm);
    if (vectorPassThroughSource) {
      const basePass = buildVectorPassThroughResult({
        document: vectorPassThroughSource.document,
        sourceKind: vectorPassThroughSource.sourceKind,
        ...camRulesRef.current,
      });
      const finalPass =
        Math.abs(basePass.widthMm - safeWidth) > 0.05
          ? scaleCncVectorResult(basePass, safeWidth, camRulesRef.current)
          : basePass;
      setBaseVectorResult(finalPass);
      setLastPipelineAction('scale_transform');
      return;
    }

    if (lastRasterResultRef.current && lastTraceKeyRef.current === rasterTraceKey) {
      const scaled = scaleCncVectorResult(
        lastRasterResultRef.current,
        safeWidth,
        camRulesRef.current,
      );
      setBaseVectorResult(scaled);
      setIsComputingVector(false);
      setLastPipelineAction('scale_transform');
    }
  }, [targetWidthMm, vectorPassThroughSource, rasterTraceKey]);

  const result = useMemo(
    () =>
      baseVectorResult
        ? revalidateVectorResultCam(baseVectorResult, { kerfMm, minBridgeMm, minHoleMm })
        : null,
    [baseVectorResult, kerfMm, minBridgeMm, minHoleMm],
  );

  useEffect(() => {
    if (result) {
      const trList = result.textRegions ?? result.document?.metadata?.textRegions ?? [];
      const trCount = trList.length;
      const linkedTextCount = trList.filter((tr) => tr.status === 'linked').length;
      (window as unknown as Record<string, unknown>).__VECTORFORGE_DEBUG__ = {
        sourceDiagnostic: result.sourceDiagnostic ?? null,
        tilingSummary: result.tilingSummary ?? null,
        resolvedMode: result.resolvedMode,
        sourceKind: result.sourceKind ?? 'raster',
        isVectorPassThrough: Boolean(result.isVectorPassThrough),
        lastPipelineAction,
        decompositionMode,
        decompositionSummary: result.decompositionSummary ?? null,
        textRegionCount: trCount,
        linkedTextCount,
        blueprintApplied,
        lastOcrMs,
        lastCamPlanMs,
        activeDrawer: settingsOpen
          ? 'cam_tuning'
          : matchTextOpen
            ? 'match_text'
            : blueprintOpen
              ? 'blueprint'
              : null,
        detectionMatchedCount: detectionReport?.matchedCount ?? 0,
        motifDefinitionCount: result.document?.motifDefinitions?.length ?? 0,
        motifInstanceCount: result.document?.motifInstances?.length ?? 0,
        widthMm: result.widthMm,
        heightMm: result.heightMm,
        outerCount: result.outerCount,
        holeCount: result.holeCount,
        featureCount: result.featureCount,
        lineCount: result.lineCount,
        circleCount: result.circleCount,
        arcCount: result.arcCount,
        bezierCount: result.bezierCount,
      };
    }
  }, [
    result,
    lastPipelineAction,
    decompositionMode,
    detectionReport,
    blueprintApplied,
    lastOcrMs,
    lastCamPlanMs,
    settingsOpen,
    matchTextOpen,
    blueprintOpen,
  ]);

  useEffect(() => {
    if (result?.dualView?.available) {
      setDualViewMode(result.dualView.defaultView);
    }
  }, [result?.resolvedMode, sourceName, skipContourView]);

  const exportOptions = useMemo(
    () => getAvailableExportViews(result, dualViewMode),
    [result, dualViewMode],
  );

  useEffect(() => {
    const activeOpt = exportOptions.find((opt) => opt.id === exportView);
    if (activeOpt && !activeOpt.available) {
      setExportView('active');
    }
  }, [exportOptions, exportView]);

  const activeSvg = useMemo(() => {
    if (!result) return '';
    if (result.dualView?.available) {
      if (dualViewMode === 'centerline') return result.dualView.centerlineSvg;
      if (dualViewMode === 'contour') return result.dualView.contourSvg;
    }
    return result.svg;
  }, [result, dualViewMode]);

  const activeDocument = useMemo(() => {
    if (!result) return null;
    if (result.dualView?.available) {
      if (dualViewMode === 'centerline') {
        return result.dualView.centerlineDocument ?? result.centerlineDocument ?? result.document ?? null;
      }
      if (dualViewMode === 'contour') {
        return result.dualView.contourDocument ?? result.contourDocument ?? result.document ?? null;
      }
    }
    return result.document ?? null;
  }, [result, dualViewMode]);

  const resolvedExport = useMemo(() => {
    if (!result) return null;
    return resolveExportViewPayload({
      exportView,
      dualViewMode,
      result,
    });
  }, [exportView, dualViewMode, result]);

  useEffect(() => {
    if (!resolvedExport) {
      setCamPlan(null);
      setIsPlanningCam(false);
      return;
    }
    let cancelled = false;
    setIsPlanningCam(true);
    const camOpts = {
      materialId,
      thicknessMm,
      machineId,
      kerfMm,
      feedRateMmMin,
      pierceDelayS,
      leadInType,
      leadInLengthMm,
      leadOutLengthMm,
      cutOrder,
      minHoleMm,
      minBridgeMm,
      postProcessor,
      tabsEnabled,
      tabWidthMm,
      sheetWidthMm,
      sheetHeightMm,
    };
    const camT0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    vectorWorkerClient
      .planCam({
        document: resolvedExport.document ?? null,
        fallbackSvg: resolvedExport.svg,
        options: camOpts,
      })
      .then((plan) => {
        if (cancelled) return;
        const camT1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        setLastCamPlanMs(Number(Math.max(0.1, camT1 - camT0).toFixed(2)));
        setCamPlan(plan);
        setIsPlanningCam(false);
      })
      .catch((err) => {
        if (cancelled || err instanceof SupersededJobError || (err as { superseded?: boolean })?.superseded) {
          return;
        }
        setIsPlanningCam(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    resolvedExport,
    materialId,
    thicknessMm,
    machineId,
    kerfMm,
    feedRateMmMin,
    pierceDelayS,
    leadInType,
    leadInLengthMm,
    leadOutLengthMm,
    cutOrder,
    minHoleMm,
    minBridgeMm,
    postProcessor,
    tabsEnabled,
    tabWidthMm,
    sheetWidthMm,
    sheetHeightMm,
  ]);

  // Serialize full CAM SVG XML lazily only when inspecting SVG XML tab
  const camSvgOutput = useMemo(() => {
    if (inspectTab !== 'svg_xml') return '';
    if (camPlan) return exportCamPlanToSvg(camPlan);
    return resolvedExport?.svg ?? '';
  }, [inspectTab, camPlan, resolvedExport]);

  const resetDecompositionState = useCallback(() => {
    setDecompositionMode('full_auto');
    setCropToolMode('box');
    setMasterCropNorm(null);
    setMasterPolygonNorm(null);
    setSeparateTileRaster(null);
    setSeparateTileName(null);
    setDetectionReport(null);
    setRepeatApplied(false);
    setCropRegions([]);
    setSelectedRegionId(null);
    setMatchTextOpen(false);
    setOcrReport(null);
    setRepeatOverrides({
      enabled: true,
      groupEnabled: true,
      includeOuterBorder: true,
      dedupeSharedEdges: true,
    });
  }, []);

  const runRepeatDetection = useCallback(
    (
      cropOverride?: NormalizedRect | null,
      polyOverride?: Point[] | null,
      tileOverride?: RasterBuffer | null,
    ) => {
      if (vectorPassThroughSource) return;
      const cropToUse = cropOverride !== undefined ? cropOverride : masterCropNorm;
      const polyToUse = polyOverride !== undefined ? polyOverride : masterPolygonNorm;
      const tileToUse = tileOverride !== undefined ? tileOverride : separateTileRaster;
      if (!cropToUse && !tileToUse) return;
      setIsDetectingMatches(true);
      vectorWorkerClient
        .detectRepeatMotif({
          source: sourceRaster,
          targetWidthMm: Math.max(5, targetWidthMmRef.current),
          maxWorkingPx: 1400,
          masterCropNorm: cropToUse,
          masterPolygonNorm: polyToUse,
          separateTileRaster: tileToUse,
        })
        .then((report) => {
          setDetectionReport(report);
          setShowMatchOverlays(true);
          setIsDetectingMatches(false);
        })
        .catch((err) => {
          if (err instanceof SupersededJobError || (err as { superseded?: boolean })?.superseded) {
            return;
          }
          setIsDetectingMatches(false);
          setErrorMsg(err instanceof Error ? err.message : 'Motif detection error');
        });
    },
    [masterCropNorm, masterPolygonNorm, separateTileRaster, sourceRaster, vectorPassThroughSource],
  );

  const handleUploadMasterTile = useCallback(
    async (file: File) => {
      try {
        setErrorMsg(null);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const decoded = await decodeRasterBytesInBrowser(bytes, file.type || 'image/png');
        setSeparateTileRaster(decoded);
        setSeparateTileName(file.name.replace(/\.[^.]+$/, ''));
        setDecompositionMode('repeat_motif');
        runRepeatDetection(masterCropNorm, masterPolygonNorm, decoded);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Could not decode master tile image.');
      }
    },
    [masterCropNorm, masterPolygonNorm, runRepeatDetection],
  );

  const runOcrForRegion = useCallback(
    (reg: RegionCropSpec) => {
      if (vectorPassThroughSource) return;
      setIsRunningOcr(true);
      vectorWorkerClient
        .recognizeTextRegion({
          source: sourceRaster,
          cropNorm: reg.cropNorm,
          sheetWidthMm: Math.max(10, targetWidthMm),
          fallbackLabel: reg.textOptions?.label || reg.label,
        })
        .then((report) => {
          setOcrReport(report);
          setLastOcrMs(report.elapsedMs);
          setIsRunningOcr(false);
          setCropRegions((prev) =>
            prev.map((r) => {
              if (r.id !== reg.id) return r;
              const isGeneric =
                !r.textOptions?.label ||
                r.textOptions.label === 'Sign Text' ||
                r.textOptions.label === 'Text Region';
              const nextLabel = isGeneric ? report.proposedText : (r.textOptions?.label ?? report.proposedText);
              const topVisualFont = report.candidates[0]?.fontId;
              return {
                ...r,
                label: nextLabel,
                textOptions: {
                  ...r.textOptions,
                  label: nextLabel,
                  ocrProposedText: report.proposedText,
                  fontSizeMm: r.textOptions?.fontSizeMm ?? report.estimatedHeightMm,
                  ...(!r.textOptions?.applied && topVisualFont ? { fontId: topVisualFont } : {}),
                },
              };
            }),
          );
        })
        .catch((err) => {
          if (err instanceof SupersededJobError || (err as { superseded?: boolean })?.superseded) {
            return;
          }
          setIsRunningOcr(false);
        });
    },
    [sourceRaster, targetWidthMm, vectorPassThroughSource],
  );

  const handleAddRegion = useCallback(
    (cropNorm: NormalizedRect, role: RegionRole) => {
      const id = `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const next: RegionCropSpec = {
        id,
        label: role === 'text' ? 'Sign Text' : role === 'frame' ? 'Frame Border' : 'Artwork Region',
        role,
        cropNorm,
        enabled: true,
        ...(role === 'frame'
          ? {
              frameOptions: {
                shape: 'rounded_rect',
                cornerRadiusMm: 6,
                mountingHoles: false,
                holeDiameterMm: 5,
              },
            }
          : {}),
        ...(role === 'text'
          ? {
              textOptions: {
                label: 'Sign Text',
                fontId: 'din_mittelschrift',
                bridged: false,
                align: 'center',
                fitToBox: true,
                applied: false,
              },
            }
          : {}),
      };
      setCropRegions((prev) => [...prev, next]);
      setSelectedRegionId(id);
      if (role === 'text') {
        setSettingsOpen(false);
        setBlueprintOpen(false);
        setMatchTextOpen(true);
        runOcrForRegion(next);
      }
    },
    [runOcrForRegion],
  );

  const handleUpdateRegion = useCallback((id: string, patch: Partial<RegionCropSpec>) => {
    setCropRegions((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  }, []);

  const handleDeleteRegion = useCallback((id: string) => {
    setCropRegions((prev) => prev.filter((r) => r.id !== id));
    setSelectedRegionId((cur) => (cur === id ? null : cur));
  }, []);

  const handleAddFullFrameRegion = useCallback(() => {
    handleAddRegion({ x: 0.04, y: 0.04, w: 0.92, h: 0.92 }, 'frame');
  }, [handleAddRegion]);

  const handleAddTextBoxAndOpen = useCallback(() => {
    setDecompositionMode('crop_regions');
    setActiveDrawRole('text');
    const existingTextCount = cropRegions.filter((r) => r.role === 'text').length;
    const y = existingTextCount === 0 ? 0.36 : Math.min(0.76, 0.22 + (existingTextCount % 3) * 0.24);
    handleAddRegion({ x: 0.12, y, w: 0.76, h: 0.26 }, 'text');
  }, [cropRegions, handleAddRegion]);

  const handleOpenMatchTextForRegion = useCallback(
    (reg: RegionCropSpec) => {
      setSelectedRegionId(reg.id);
      setSettingsOpen(false);
      setBlueprintOpen(false);
      setMatchTextOpen(true);
      runOcrForRegion(reg);
    },
    [runOcrForRegion],
  );

  const handleApplyBlueprint = useCallback(
    (doc: VectorDocument, applyMode: 'replace' | 'merge', label: string) => {
      setErrorMsg(null);
      resetDecompositionState();
      setSelectedSampleId('');
      let finalDoc = doc;
      if (applyMode === 'merge' && activeDocument) {
        finalDoc = mergeBlueprintIntoDocument(activeDocument, doc);
      } else {
        setSourceName(label);
      }
      const previewSvg = serializeVectorDocumentToSvg(finalDoc);
      const previewUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(previewSvg)}`;
      setVectorPassThroughSource({
        sourceKind: 'svg_vector',
        document: finalDoc,
      });
      setSourcePreviewUrl(previewUrl);
      setTargetWidthMm(Math.max(10, Number(finalDoc.widthMm.toFixed(1))));
      setBlueprintApplied(true);
      setExportView('active');
      setPanOffset({ x: 0, y: 0 });
    },
    [activeDocument, resetDecompositionState],
  );

  const handleSampleChange = (id: string) => {
    const sample = SAMPLE_FIXTURES.find((s) => s.id === id);
    if (!sample) return;
    resetDecompositionState();
    setVectorPassThroughSource(null);
    setBlueprintApplied(false);
    setPreCleanupApplied(false);
    setOcrReport(null);
    lastTraceKeyRef.current = '';
    lastRasterResultRef.current = null;
    setSelectedSampleId(sample.id);
    setSourceName(sample.name);
    const buf = sample.buildBuffer();
    const url = rasterBufferToDataUrl(buf);
    setSourceRaster(buf);
    setSourcePreviewUrl(url);
    setRawUneditedRaster(buf);
    setRawUneditedPreviewUrl(url);
    setSourceMetadata(undefined);
    setExportView('active');
    setPanOffset({ x: 0, y: 0 });
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      setErrorMsg(null);
      const ab = await file.arrayBuffer();
      const bytes = new Uint8Array(ab);
      const intake = await ingestUploadedFileBytes({
        bytes,
        fileName: file.name,
        mimeType: file.type,
        fileSizeBytes: file.size,
        decodeRasterBytes: decodeRasterBytesInBrowser,
      });

      resetDecompositionState();
      setSelectedSampleId('');
      setSourceName(intake.baseName);
      setPendingUpload(null);
      setCleanupModalOpen(false);
      setBlueprintApplied(false);
      setPreCleanupApplied(false);
      setOcrReport(null);
      setExportView('active');
      setPanOffset({ x: 0, y: 0 });

      if (intake.kind === 'vector') {
        lastTraceKeyRef.current = '';
        lastRasterResultRef.current = null;
        setVectorPassThroughSource({
          sourceKind: intake.sourceKind,
          document: intake.document,
        });
        setSourcePreviewUrl(intake.previewUrl);
        setTargetWidthMm(Math.max(10, Number(intake.widthMm.toFixed(1))));
        setSourceMetadata(undefined);
        return;
      }

      setVectorPassThroughSource(null);
      lastTraceKeyRef.current = '';
      lastRasterResultRef.current = null;
      const meta =
        intake.sourceKind === 'pdf_raster'
          ? intake.metadata
          : {
              ...extractImageFileMetadata(bytes, file.name, file.type),
              ...intake.metadata,
            };
      const url = rasterBufferToDataUrl(intake.raster);
      // Send directly into Web Worker vectorization engine without upload auto-popup
      setSourceRaster(intake.raster);
      setSourcePreviewUrl(url);
      setRawUneditedRaster(intake.raster);
      setRawUneditedPreviewUrl(url);
      setSourceMetadata(meta);
      if (intake.widthMmHint && Number.isFinite(intake.widthMmHint)) {
        setTargetWidthMm(Math.max(10, Number(intake.widthMmHint.toFixed(1))));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not read file');
    }
  };

  const handleSendDirectFromModal = () => {
    if (pendingUpload) {
      setSelectedSampleId('');
      setSourceName(pendingUpload.fileName);
      setSourceRaster(pendingUpload.raster);
      setSourcePreviewUrl(pendingUpload.previewUrl);
      setRawUneditedRaster(pendingUpload.raster);
      setRawUneditedPreviewUrl(pendingUpload.previewUrl);
      setSourceMetadata(pendingUpload.metadata);
      setPendingUpload(null);
    } else {
      setSourceRaster(rawUneditedRaster);
      setSourcePreviewUrl(rawUneditedPreviewUrl);
    }
    setExportView('active');
    setCleanupModalOpen(false);
  };

  const handleSendCleanedFromModal = (cleanedRaster: RasterBuffer, cleanedPreviewUrl: string) => {
    if (pendingUpload) {
      setSelectedSampleId('');
      setSourceName(pendingUpload.fileName);
      setRawUneditedRaster(pendingUpload.raster);
      setRawUneditedPreviewUrl(pendingUpload.previewUrl);
      setSourceMetadata(pendingUpload.metadata);
      setPendingUpload(null);
    }
    setSourceRaster(cleanedRaster);
    setSourcePreviewUrl(cleanedPreviewUrl);
    setPreCleanupApplied(true);
    setExportView('active');
    setCleanupModalOpen(false);
  };

  const legacyPresetId =
    machineId === 'cnc_plasma' ? 'plasma' : machineId === 'waterjet' ? 'custom' : 'laser';

  const currentPackSpecs = useMemo<VectorForgePackSpecs>(
    () => ({
      partTitle: packTitle.trim() || sourceName,
      drawingNumber,
      material: SHEET_MATERIALS[materialId].name,
      thicknessMm,
      finish,
      tolerances,
      preset: legacyPresetId,
      kerfMm,
      minBridgeMm,
      minHoleMm,
      customNotes,
    }),
    [
      packTitle,
      sourceName,
      drawingNumber,
      materialId,
      thicknessMm,
      finish,
      tolerances,
      legacyPresetId,
      kerfMm,
      minBridgeMm,
      minHoleMm,
      customNotes,
    ],
  );

  const handleDownload = (ext: 'svg' | 'dxf' | 'nc') => {
    if (!result || !resolvedExport) return;
    const baseTitle = packTitle.trim() || sourceName;
    if (ext === 'nc') {
      if (!camPlan) return;
      const ncName = `${baseTitle}-${Math.round(result.widthMm)}mm-${machineId}.nc`;
      triggerTextDownload(camPlan.gcode, ncName, 'text/plain');
      return;
    }
    const filename = buildExportFilename(baseTitle, result.widthMm, resolvedExport.suffix, ext);
    if (ext === 'svg') {
      const svgOut = camPlan ? exportCamPlanToSvg(camPlan) : resolvedExport.svg;
      triggerTextDownload(svgOut, filename, 'image/svg+xml');
    } else {
      const dxf = camPlan
        ? exportCamPlanToDxf(camPlan, dxfVersion)
        : resolvedExport.document
          ? exportVectorDocumentToDxf(resolvedExport.document, dxfVersion)
          : exportCncSvgToDxf(resolvedExport.svg, dxfVersion);
      triggerTextDownload(dxf, filename, 'application/dxf');
    }
  };

  const handleDownloadBoxSvgOrDxf = (
    svgXml: string,
    suffix: string,
    ext: 'svg' | 'dxf',
    doc?: VectorDocument | null,
  ) => {
    if (!result || !svgXml) return;
    const baseTitle = packTitle.trim() || sourceName;
    const filename = buildExportFilename(baseTitle, result.widthMm, suffix, ext);
    if (ext === 'svg') {
      triggerTextDownload(svgXml, filename, 'image/svg+xml');
    } else {
      const dxf = doc
        ? exportVectorDocumentToDxf(doc, dxfVersion)
        : exportCncSvgToDxf(svgXml, dxfVersion);
      triggerTextDownload(dxf, filename, 'application/dxf');
    }
  };

  const handleDownloadSourceRasterPng = async () => {
    try {
      const pngBlob = await rasterBufferToPngBlob(sourceRaster);
      const baseTitle = (packTitle.trim() || sourceName || 'source-raster').replace(/\s+/g, '-');
      triggerBlobDownload(
        pngBlob,
        `${baseTitle}-${sourceRaster.width}x${sourceRaster.height}px.png`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Source raster download failed.');
    }
  };

  const handleDownloadSummary = () => {
    if (!result) return;
    const packData = buildVectorForgePackData({
      sourceName,
      result,
      specs: currentPackSpecs,
    });
    triggerTextDownload(
      packData.readmeTxt,
      `${packData.partSlug}-${Math.round(result.widthMm)}mm-machinist-summary.txt`,
      'text/plain',
    );
  };

  const handleDownloadJobSheetPdf = async () => {
    if (!result || !camPlan || packingStatus !== 'idle') return;
    setPackingStatus('job');
    setErrorMsg(null);
    try {
      const refBytes = await imageDataUrlToPngBytes(sourcePreviewUrl);
      const { pdfBytes, filename } = await generateVectorForgeJobSheetPdfBytes({
        sourceName,
        result,
        specs: currentPackSpecs,
        camPlan,
        referencePngBytes: refBytes,
      });
      triggerBlobDownload(
        new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
        filename,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Job Sheet PDF generation failed.');
    } finally {
      setPackingStatus('idle');
    }
  };

  const handleDownloadPdf = async () => {
    if (!result || packingStatus !== 'idle') return;
    setPackingStatus('pdf');
    setErrorMsg(null);
    try {
      const refBytes = await imageDataUrlToPngBytes(sourcePreviewUrl);
      const { pdfBytes, filename } = await generateVectorForgePdfBytes({
        sourceName,
        result,
        specs: currentPackSpecs,
        referencePngBytes: refBytes,
      });
      triggerBlobDownload(
        new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
        filename,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'PDF generation failed.');
    } finally {
      setPackingStatus('idle');
    }
  };

  const handleDownloadFullPack = async () => {
    if (!result || packingStatus !== 'idle') return;
    setPackingStatus('zip');
    setErrorMsg(null);
    try {
      const refBytes = await imageDataUrlToPngBytes(sourcePreviewUrl);
      const { zipBlob, zipFilename } = await generateVectorForgeFullPack({
        sourceName,
        result,
        specs: currentPackSpecs,
        referencePngBytes: refBytes,
        exportView,
        dualViewMode,
        camPlan: camPlan ?? undefined,
      });
      triggerBlobDownload(zipBlob, zipFilename);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Pack export failed.');
    } finally {
      setPackingStatus('idle');
    }
  };

  const handleDownloadDiagnosticBundle = async () => {
    try {
      const refPngBytes = vectorPassThroughSource
        ? await imageDataUrlToPngBytes(sourcePreviewUrl).catch(() => new Uint8Array())
        : await rasterBufferToPngBlob(sourceRaster)
            .then((blob) => blob.arrayBuffer())
            .then((buf) => new Uint8Array(buf))
            .catch(() => imageDataUrlToPngBytes(sourcePreviewUrl).catch(() => new Uint8Array()));
      const trList = result?.textRegions ?? result?.document?.metadata?.textRegions ?? [];
      const linkedTextCount = trList.filter((tr) => tr.status === 'linked').length;
      const designName = packTitle.trim() || sourceName || 'vectorforge';

      const { zipBlob, filename } = await generateDiagnosticZipBundle({
        designName,
        referencePngBytes: refPngBytes,
        input: {
          theme,
          viewport:
            typeof window !== 'undefined'
              ? { width: window.innerWidth, height: window.innerHeight }
              : { width: 1440, height: 900 },
          devicePixelRatio: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
          userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
          preset: {
            materialId,
            materialName: SHEET_MATERIALS[materialId].name,
            thicknessMm,
            machineId,
            machineLabel: MACHINE_PROFILES[machineId].label,
            postProcessor,
            kerfMm,
            feedRateMmMin,
            pierceDelayS,
            leadInType,
            leadInLengthMm,
            leadOutLengthMm,
            cutOrder,
            minHoleMm,
            minBridgeMm,
            tabsEnabled,
            tabWidthMm,
            sheetWidthMm,
            sheetHeightMm,
          },
          inputSummary: {
            sourceName,
            sourceKind: result?.sourceKind ?? 'raster',
            isVectorPassThrough: Boolean(result?.isVectorPassThrough),
            targetWidthMm,
            decompositionMode,
            dualViewMode,
            exportView,
          },
          featuresUsed: {
            preCleanupApplied,
            repeatMotifActive: decompositionMode === 'repeat_motif' && isDecomposeReady,
            cropRegionsCount: cropRegions.length,
            linkedTextCount,
            blueprintApplied,
            lastPipelineAction,
          },
          timingsMs: {
            preprocessMs: result?.stageTimingsMs?.preprocessMs ?? null,
            detectModeMs: result?.stageTimingsMs?.detectModeMs ?? null,
            traceMs: result?.stageTimingsMs?.traceMs ?? null,
            postprocessMs: result?.stageTimingsMs?.postprocessMs ?? null,
            vectorizeMs: result?.elapsedMs ?? 0,
            ocrMs: lastOcrMs,
            camPlanMs: lastCamPlanMs,
          },
          result,
          camPlan,
          activeSvg,
        },
      });
      triggerBlobDownload(zipBlob, filename);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Diagnostic bundle export failed.');
    }
  };

  const anchorNodes = useMemo(() => {
    if (!showNodes || !activeSvg) return [];
    const doc = activeDocument ?? importSvgToVectorDocument(activeSvg);
    return extractAnchorNodesFromDocument(doc, 0.04, 1200);
  }, [showNodes, activeSvg, activeDocument]);

  const layerToggleClasses = [
    !showOuter ? 'vf-hide-outer' : '',
    !showPockets ? 'vf-hide-pockets' : '',
    !showScore ? 'vf-hide-score' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const currentMaterialSpec = SHEET_MATERIALS[materialId];
  const stageTransformStyle = useMemo(
    () => ({
      transform: `translate3d(${panOffset.x}px, ${panOffset.y}px, 0) scale(${zoomPct / 100})`,
      transformOrigin: 'center center',
      willChange: 'transform',
    }),
    [panOffset.x, panOffset.y, zoomPct],
  );

  const handleResetView = useCallback(() => {
    setZoomPct(100);
    setPanOffset({ x: 0, y: 0 });
  }, []);

  const handleStagePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement).closest('button, input, select, a, summary, pre')) return;
      panDragRef.current = {
        active: true,
        startX: e.clientX,
        startY: e.clientY,
        origX: panOffset.x,
        origY: panOffset.y,
      };
      setIsPanning(true);
      e.currentTarget.setPointerCapture?.(e.pointerId);
    },
    [panOffset.x, panOffset.y],
  );

  const handleStagePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!panDragRef.current.active) return;
    const dx = e.clientX - panDragRef.current.startX;
    const dy = e.clientY - panDragRef.current.startY;
    setPanOffset({
      x: panDragRef.current.origX + dx,
      y: panDragRef.current.origY + dy,
    });
  }, []);

  const handleStagePointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!panDragRef.current.active) return;
    panDragRef.current.active = false;
    setIsPanning(false);
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore if capture already released
    }
  }, []);

  const stageRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || (inspectTab !== 'side_by_side' && inspectTab !== 'overlay')) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      const overPreview = Boolean(target?.closest('.rauf-svg-container, img'));
      if (!e.ctrlKey && !e.metaKey && !e.altKey && !overPreview) return;
      if (Math.abs(e.deltaY) < 1) return;
      e.preventDefault();
      const step = e.deltaY < 0 ? 15 : -15;
      setZoomPct((z) => Math.max(50, Math.min(400, z + step)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [inspectTab]);

  return (
    <div
      data-testid="vectorforge-original-workbench"
      className="h-screen w-screen overflow-hidden flex flex-col bg-[#F7F7F8] dark:bg-[#0B0F17] text-[#111827] dark:text-[#F3F4F6]"
    >
      <input
        ref={uploadRef}
        data-testid="vf-file-input"
        type="file"
        accept=".png,.jpg,.jpeg,.webp,.svg,.dxf,.pdf,image/png,image/jpeg,image/webp,image/svg+xml,application/pdf"
        className="hidden"
        onChange={handleFileChange}
      />

      {/* Minimal Top Workbench Bar */}
      <header className="min-h-12 px-2.5 py-1.5 bg-[#FFFFFF] dark:bg-[#121824] border-b border-[#E5E7EB] dark:border-[#232C3B] flex flex-wrap xl:flex-nowrap items-center justify-between gap-1.5 shrink-0">
        <div className="flex items-center gap-1.5 shrink-0">
          <div className="flex items-center gap-1.5">
            <span className="font-semibold text-[13px] tracking-tight">VectorForge</span>
          </div>

          <button
            type="button"
            onClick={onExitToTechDraw}
            data-testid="toggle-to-techdraw"
            className="inline-flex items-center gap-1 h-7 px-1.5 rounded-md bg-transparent border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] font-medium text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-[#F7F7F8] dark:hover:bg-[#1B2230] cursor-pointer whitespace-nowrap"
            title="Open shelved TechDraw CNC workspace"
          >
            <span>TechDraw</span>
          </button>
        </div>

        {/* Center: Source + Material/Thickness/Machine Preset + Width + Advanced Drawer Toggle */}
        <div className="flex flex-wrap xl:flex-nowrap items-center gap-1 min-w-0">
          <select
            aria-label="VectorForge sample fixture"
            value={selectedSampleId}
            onChange={(e) => handleSampleChange(e.target.value)}
            className="h-7 max-w-[112px] px-1.5 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11px] text-[#111827] dark:text-[#F3F4F6] outline-none cursor-pointer truncate"
          >
            <option value="" disabled>
              {selectedSampleId ? 'Select sample...' : `Uploaded: ${sourceName}`}
            </option>
            {SAMPLE_FIXTURES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => uploadRef.current?.click()}
            className="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] text-[11px] font-medium hover:opacity-90 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Upload className="w-3 h-3" />
            <span>Upload</span>
          </button>

          {/* One-Click Material + Thickness + Machine Presets */}
          <div className="inline-flex items-center rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] h-7 shrink-0 overflow-hidden">
            <select
              aria-label="Sheet material"
              data-testid="vf-material-select"
              value={materialId}
              onChange={(e) =>
                applyMaterialMachinePreset(e.target.value as SheetMaterialId, thicknessMm)
              }
              className="h-full max-w-[106px] px-1.5 bg-transparent text-[11px] font-medium text-[#111827] dark:text-[#F3F4F6] outline-none cursor-pointer border-r border-[#E5E7EB] dark:border-[#2A3342] truncate shrink-0"
            >
              {Object.values(SHEET_MATERIALS).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Sheet thickness"
              data-testid="vf-thickness-select"
              value={thicknessMm}
              onChange={(e) =>
                applyMaterialMachinePreset(materialId, parseFloat(e.target.value), machineId)
              }
              className="h-full px-1 bg-transparent font-mono text-[10.5px] font-semibold text-[#111827] dark:text-[#F3F4F6] outline-none cursor-pointer border-r border-[#E5E7EB] dark:border-[#2A3342] shrink-0"
            >
              {currentMaterialSpec.thicknessesMm.map((t) => (
                <option key={t} value={t}>
                  {t.toFixed(1)}mm
                </option>
              ))}
            </select>
            <select
              aria-label="Cutting machine profile"
              data-testid="vf-machine-select"
              value={machineId}
              onChange={(e) =>
                applyMaterialMachinePreset(
                  materialId,
                  thicknessMm,
                  e.target.value as MachineProfileId,
                )
              }
              className="h-full px-1.5 bg-transparent text-[11px] text-[#111827] dark:text-[#F3F4F6] outline-none cursor-pointer shrink-0"
            >
              {Object.values(MACHINE_PROFILES).map((mp) => (
                <option key={mp.id} value={mp.id}>
                  {mp.shortLabel}
                </option>
              ))}
            </select>
          </div>

          {(() => {
            const activeAspect = result
              ? result.widthMm / Math.max(0.1, result.heightMm)
              : sourceRaster.width / Math.max(1, sourceRaster.height);
            const heightMmDisplay = Number(
              (targetWidthMm / Math.max(0.05, activeAspect)).toFixed(1),
            );
            return (
              <div className="inline-flex items-center gap-1.5 h-7 px-1.5 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[10.5px] shrink-0">
                <label className="inline-flex items-center gap-0.5">
                  <span className="text-[#6B7280] dark:text-[#9CA3AF]">W:</span>
                  <DebouncedNumberInput
                    min={5}
                    step="5"
                    value={targetWidthMm}
                    onCommit={setTargetWidthMm}
                    aria-label="Target width in millimeters"
                    data-testid="vf-target-width-input"
                    className="w-11 bg-transparent text-[#111827] dark:text-[#F3F4F6] font-semibold outline-none tabular-nums"
                  />
                </label>
                <span className="text-[#9CA3AF]">×</span>
                <label className="inline-flex items-center gap-0.5">
                  <span className="text-[#6B7280] dark:text-[#9CA3AF]">H:</span>
                  <DebouncedNumberInput
                    min={5}
                    step="5"
                    value={heightMmDisplay}
                    onCommit={(nextH) =>
                      setTargetWidthMm(Math.max(5, Number((nextH * activeAspect).toFixed(1))))
                    }
                    aria-label="Target height in millimeters"
                    data-testid="vf-target-height-input"
                    className="w-11 bg-transparent text-[#111827] dark:text-[#F3F4F6] font-semibold outline-none tabular-nums"
                  />
                </label>
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">mm</span>
              </div>
            );
          })()}

          <button
            type="button"
            data-testid="vf-options-toggle"
            onClick={() => {
              setSettingsOpen((v) => !v);
              setMatchTextOpen(false);
              setBlueprintOpen(false);
            }}
            aria-expanded={settingsOpen}
            aria-label="Advanced CAM Tuning"
            title="Advanced CAM Tuning"
            className={`inline-flex items-center gap-1 h-7 px-1.5 rounded-md border text-[11px] font-medium cursor-pointer whitespace-nowrap shrink-0 ${
              settingsOpen
                ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] border-[#111827] dark:border-[#F3F4F6]'
                : 'bg-[#F7F7F8] dark:bg-[#1B2230] border-[#E5E7EB] dark:border-[#2A3342] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B]'
            }`}
          >
            <SlidersHorizontal className="w-3 h-3" />
            <span>CAM Tuning</span>
            {settingsOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>

          {!vectorPassThroughSource && (
            <button
              type="button"
              data-testid="vf-match-text-toggle"
              onClick={() => {
                const next = !matchTextOpen;
                setMatchTextOpen(next);
                setSettingsOpen(false);
                setBlueprintOpen(false);
                if (next) {
                  const firstText = cropRegions.find((r) => r.role === 'text');
                  if (firstText && !ocrReport) {
                    setSelectedRegionId(firstText.id);
                    runOcrForRegion(firstText);
                  }
                }
              }}
              aria-expanded={matchTextOpen}
              title="Inspect Text Region OCR & place Metal-Safe Stencil live vector typography"
              className={`inline-flex items-center gap-1 h-7 px-1.5 rounded-md border text-[11px] font-medium cursor-pointer whitespace-nowrap shrink-0 ${
                matchTextOpen
                  ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] border-[#111827] dark:border-[#F3F4F6]'
                  : 'bg-[#F7F7F8] dark:bg-[#1B2230] border-[#E5E7EB] dark:border-[#2A3342] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B]'
              }`}
            >
              <Type className="w-3 h-3" />
              <span>Match Text</span>
            </button>
          )}

          <button
            type="button"
            data-testid="vf-blueprint-toggle"
            onClick={() => {
              setBlueprintOpen((v) => !v);
              setSettingsOpen(false);
              setMatchTextOpen(false);
            }}
            aria-expanded={blueprintOpen}
            title="Paste parametric SVG Blueprint Code or copy AI Prompt & Sheet Specs"
            className={`inline-flex items-center gap-1 h-7 px-1.5 rounded-md border text-[11px] font-medium cursor-pointer whitespace-nowrap shrink-0 ${
              blueprintOpen
                ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] border-[#111827] dark:border-[#F3F4F6]'
                : 'bg-[#F7F7F8] dark:bg-[#1B2230] border-[#E5E7EB] dark:border-[#2A3342] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B]'
            }`}
          >
            <Code2 className="w-3 h-3" />
            <span>Blueprint</span>
          </button>
        </div>

        {/* Right: Consolidated Export Dropdown + Dark Mode */}
        <div className="flex items-center gap-1.5 shrink-0">
          <div ref={exportMenuRef} className="relative">
            <button
              type="button"
              data-testid="vf-export-menu-toggle"
              aria-expanded={exportMenuOpen}
              onClick={() => setExportMenuOpen((v) => !v)}
              disabled={!result && !camPlan}
              className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-mono text-[11px] font-semibold hover:opacity-90 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {packingStatus !== 'idle' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
              <span>Export</span>
              <ChevronDown className="w-3 h-3" />
            </button>

            {exportMenuOpen && (
              <div
                data-testid="vf-export-dropdown"
                className="absolute right-0 mt-1.5 w-52 rounded-lg bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#2A3342] shadow-lg py-1 z-40 font-mono text-[11px]"
              >
                <button
                  type="button"
                  data-testid="vf-download-pack"
                  onClick={() => {
                    setExportMenuOpen(false);
                    handleDownloadFullPack();
                  }}
                  disabled={!result || packingStatus !== 'idle'}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left font-semibold text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F7F7F8] dark:hover:bg-[#1B2230] disabled:opacity-40 cursor-pointer"
                >
                  <Archive className="w-3.5 h-3.5 text-[#2563EB]" />
                  <span>Full Pack (.zip)</span>
                </button>
                <button
                  type="button"
                  data-testid="vf-download-svg"
                  onClick={() => {
                    setExportMenuOpen(false);
                    handleDownload('svg');
                  }}
                  disabled={!result}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F7F7F8] dark:hover:bg-[#1B2230] disabled:opacity-40 cursor-pointer"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  <span>SVG Cut / Score</span>
                </button>
                <button
                  type="button"
                  data-testid="vf-download-dxf"
                  onClick={() => {
                    setExportMenuOpen(false);
                    handleDownload('dxf');
                  }}
                  disabled={!result}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F7F7F8] dark:hover:bg-[#1B2230] disabled:opacity-40 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>DXF CAD ({dxfVersion})</span>
                </button>
                <button
                  type="button"
                  data-testid="vf-download-gcode"
                  onClick={() => {
                    setExportMenuOpen(false);
                    handleDownload('nc');
                  }}
                  disabled={!camPlan}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F7F7F8] dark:hover:bg-[#1B2230] disabled:opacity-40 cursor-pointer"
                >
                  <Cpu className="w-3.5 h-3.5" />
                  <span>G-Code (.nc)</span>
                </button>
                <button
                  type="button"
                  data-testid="vf-download-job-pdf"
                  onClick={() => {
                    setExportMenuOpen(false);
                    handleDownloadJobSheetPdf();
                  }}
                  disabled={!camPlan || packingStatus !== 'idle'}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F7F7F8] dark:hover:bg-[#1B2230] disabled:opacity-40 cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>Job Sheet PDF</span>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            data-testid="vf-theme-toggle"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            title={theme === 'dark' ? 'Light Mode' : 'Dark Mode'}
            className="w-7 h-7 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] flex items-center justify-center text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
          >
            {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>
        </div>
      </header>

      {/* Collapsible Advanced CAM Tuning Drawer (Closed by Default) */}
      {settingsOpen && (
        <div
          data-testid="vf-advanced-cam-drawer"
          className="px-4 py-3 bg-[#FFFFFF] dark:bg-[#121824] border-b border-[#E5E7EB] dark:border-[#232C3B] flex flex-col gap-2.5 text-[12px] shrink-0 max-h-[42vh] overflow-y-auto"
        >
          {/* Row 1: CAM Cutting & Lead-In Tuning */}
          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
            <span className="text-[#6B7280] dark:text-[#9CA3AF] font-semibold">CAM RULES:</span>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Kerf</span>
                <DebouncedNumberInput
                  data-testid="vf-cam-kerf"
                  step="0.01"
                  min={0}
                  allowZero
                  value={kerfMm}
                  onCommit={setKerfMm}
                  className="w-16 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
                <span className="text-[#6B7280]">mm</span>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Feed</span>
                <DebouncedNumberInput
                  data-testid="vf-cam-feed"
                  step="100"
                  min={50}
                  value={feedRateMmMin}
                  onCommit={setFeedRateMmMin}
                  className="w-20 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
                <span className="text-[#6B7280]">mm/m</span>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Pierce</span>
                <DebouncedNumberInput
                  data-testid="vf-cam-pierce"
                  step="0.05"
                  min={0}
                  allowZero
                  value={pierceDelayS}
                  onCommit={setPierceDelayS}
                  className="w-16 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
                <span className="text-[#6B7280]">s</span>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Lead-In</span>
                <select
                  data-testid="vf-cam-leadin-type"
                  value={leadInType}
                  onChange={(e) => setLeadInType(e.target.value as LeadInType)}
                  className="px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
                >
                  <option value="arc">Arc</option>
                  <option value="linear">Linear</option>
                </select>
                <DebouncedNumberInput
                  data-testid="vf-cam-leadin-len"
                  step="0.2"
                  min={0}
                  allowZero
                  value={leadInLengthMm}
                  onCommit={setLeadInLengthMm}
                  className="w-16 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
                <span className="text-[#6B7280]">mm</span>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Lead-Out</span>
                <DebouncedNumberInput
                  data-testid="vf-cam-leadout-len"
                  step="0.2"
                  min={0}
                  allowZero
                  value={leadOutLengthMm}
                  onCommit={setLeadOutLengthMm}
                  className="w-16 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
                <span className="text-[#6B7280]">mm</span>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Order</span>
                <select
                  aria-label="Cut order"
                  data-testid="vf-cam-cut-order"
                  value={cutOrder}
                  onChange={(e) => setCutOrder(e.target.value as CutOrderMode)}
                  className="px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
                >
                  <option value="score_inner_outer">Score → Inner → Outer</option>
                  <option value="inner_outer_score">Inner → Outer → Score</option>
                  <option value="shortest_path">Shortest Path</option>
                </select>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Bridge</span>
                <DebouncedNumberInput
                  data-testid="vf-cam-bridge"
                  step="0.1"
                  min={0.1}
                  value={minBridgeMm}
                  onCommit={setMinBridgeMm}
                  className="w-14 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">MinØ</span>
                <DebouncedNumberInput
                  data-testid="vf-cam-minhole"
                  step="0.1"
                  min={0.1}
                  value={minHoleMm}
                  onCommit={setMinHoleMm}
                  className="w-14 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
              </label>
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={tabsEnabled}
                  onChange={(e) => setTabsEnabled(e.target.checked)}
                  className="accent-[#111827] dark:accent-[#F3F4F6]"
                />
                <span>Tabs</span>
              </label>
              {tabsEnabled && (
                <DebouncedNumberInput
                  step="0.2"
                  min={0.4}
                  value={tabWidthMm}
                  onCommit={setTabWidthMm}
                  aria-label="Tab width mm"
                  className="w-11 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
                />
              )}
              <select
                aria-label="Post-processor"
                value={postProcessor}
                onChange={(e) => setPostProcessor(e.target.value as PostProcessorId)}
                className="max-w-[190px] px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] truncate"
              >
                {POST_PROCESSOR_OPTIONS.map((pp) => (
                  <option key={pp.id} value={pp.id}>
                    {pp.label}
                  </option>
                ))}
              </select>
              <select
                aria-label="DXF Version"
                value={dxfVersion}
                onChange={(e) => setDxfVersion(e.target.value as DxfVersion)}
                className="px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
              >
                <option value="R14">DXF R14</option>
                <option value="R12">DXF R12</option>
                <option value="R2010">DXF R2010</option>
              </select>
            </div>

          {/* Row 2: Vectorizer Engine Modes & Sheet Bounds */}
          <div className="flex flex-wrap items-center gap-2 text-[11px] pt-2 border-t border-[#E5E7EB] dark:border-[#232C3B]">
            <select
              aria-label="VectorForge tracing mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as EngineMode)}
              className="px-2 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px]"
            >
              <option value="auto">Mode: Auto</option>
              <option value="cad_centerline">Mode: CAD Centerline</option>
              <option value="polygonal_fretwork">Mode: Polygonal Fretwork</option>
              <option value="organic_curve">Mode: Organic Curve</option>
              <option value="contour_logo">Mode: Contour / Fill</option>
            </select>
            <label className="inline-flex items-center gap-1 font-mono text-[11px]">
              <span className="text-[#6B7280]">Sheet:</span>
              <DebouncedNumberInput
                min={10}
                step="50"
                value={sheetWidthMm}
                onCommit={setSheetWidthMm}
                aria-label="Sheet width mm"
                className="w-14 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
              />
              <span>×</span>
              <DebouncedNumberInput
                min={10}
                step="50"
                value={sheetHeightMm}
                onCommit={setSheetHeightMm}
                aria-label="Sheet height mm"
                className="w-14 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
              />
              <span className="text-[#6B7280]">mm</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={hollowStrokeDetection}
                onChange={(e) => setHollowStrokeDetection(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Hollow Text Collapse</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={angleSnap}
                onChange={(e) => setAngleSnap(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>CAD Angle Snap</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={snapHoleDiameters}
                onChange={(e) => setSnapHoleDiameters(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Metric Hole Snap</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={autoGridSnap}
                onChange={(e) => setAutoGridSnap(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Auto-Grid Snap</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="vf-skip-contour-toggle"
                checked={skipContourView}
                onChange={(e) => setSkipContourView(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Skip Contour View</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="vf-repeat-shape-toggle"
                checked={normalizeRepeatedShapes}
                onChange={(e) => setNormalizeRepeatedShapes(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Pattern Reconstruction</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="vf-font-match-toggle"
                checked={fontMatchEnabled}
                onChange={(e) => setFontMatchEnabled(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Font Match Advisor</span>
            </label>
            <select
              aria-label="Contour filter"
              data-testid="vf-contour-filter"
              value={contourFilter}
              onChange={(e) => setContourFilter(e.target.value as ContourFilterMode)}
              className="px-2 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11px]"
            >
              <option value="all">Contours: All</option>
              <option value="outer_only">Contours: Outer Only</option>
              <option value="inner_only">Contours: Inner Pockets Only</option>
            </select>
            <select
              aria-label="Symmetry enforcement"
              value={symmetryMode}
              onChange={(e) => setSymmetryMode(e.target.value as SymmetryMode)}
              className="px-2 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11px]"
            >
              <option value="none">Symmetry: None</option>
              <option value="mirror_x">Symmetry: Mirror X</option>
              <option value="mirror_y">Symmetry: Mirror Y</option>
              <option value="quad_mirror">Symmetry: Quad</option>
            </select>
            <select
              aria-label="Edge sharpening mode"
              data-testid="vf-sharpen-mode"
              value={sharpenMode}
              onChange={(e) => setSharpenMode(e.target.value as SharpenMode)}
              className="px-2 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11px]"
            >
              <option value="off">Sharpen: Off (Native)</option>
              <option value="auto">Sharpen: Auto (Blur-Only)</option>
              <option value="force">Sharpen: Force</option>
            </select>
          </div>

          {/* Row 3: Operator Job Pack & Reference PDF Metadata */}
          <div className="w-full pt-2 border-t border-[#E5E7EB] dark:border-[#232C3B] flex flex-wrap items-center gap-2 text-[11.5px]">
            <span className="font-mono text-[10.5px] text-[#6B7280] dark:text-[#9CA3AF]">
              PACK &amp; PDF SPECS:
            </span>
            <input
              type="text"
              value={packTitle}
              onChange={(e) => setPackTitle(e.target.value)}
              placeholder={sourceName}
              aria-label="Part title"
              className="w-40 h-7 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px]"
            />
            <input
              type="text"
              value={drawingNumber}
              onChange={(e) => setDrawingNumber(e.target.value)}
              aria-label="Drawing number"
              className="w-24 h-7 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11.5px]"
            />
            <input
              list="vf-finishes-list"
              value={finish}
              onChange={(e) => setFinish(e.target.value)}
              aria-label="Surface finish"
              className="w-40 h-7 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px]"
            />
            <datalist id="vf-finishes-list">
              {STANDARD_FINISHES.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
            <input
              type="text"
              value={tolerances}
              onChange={(e) => setTolerances(e.target.value)}
              aria-label="Tolerances"
              className="w-36 h-7 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11.5px]"
            />
            <input
              type="text"
              value={customNotes}
              onChange={(e) => setCustomNotes(e.target.value)}
              placeholder="Optional shop notes for PDF & summary..."
              aria-label="Machinist notes"
              className="flex-1 min-w-[180px] h-7 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px]"
            />
            <button
              type="button"
              data-testid="vf-download-pdf"
              onClick={handleDownloadPdf}
              disabled={!result || packingStatus !== 'idle'}
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px] font-medium hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
            >
              <FileText className="w-3 h-3" />
              <span>2-Sheet PDF</span>
            </button>
            <button
              type="button"
              data-testid="vf-download-summary"
              onClick={handleDownloadSummary}
              disabled={!result}
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px] font-medium hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
            >
              <ScrollText className="w-3 h-3" />
              <span>Summary (.txt)</span>
            </button>
          </div>

          {/* Row 4: Pattern Reconstruction & Font Match Inspectors (Visible when enabled) */}
          {(normalizeRepeatedShapes || fontMatchEnabled) && (
            <div className="w-full pt-2 border-t border-[#E5E7EB] dark:border-[#232C3B] grid grid-cols-1 lg:grid-cols-2 gap-3 text-[11px]">
              {normalizeRepeatedShapes && (
                <div
                  data-testid="vf-pattern-inspector"
                  className="rounded-lg bg-[#F7F7F8] dark:bg-[#0D121B] border border-[#E5E7EB] dark:border-[#232C3B] p-2.5 flex flex-col gap-1.5"
                >
                  <div className="flex items-center justify-between font-mono text-[10.5px]">
                    <span className="font-semibold text-[#111827] dark:text-[#F3F4F6]">
                      PATTERN GROUPS &amp; EXEMPLAR INSPECTOR
                    </span>
                    <span className="text-[#4B5563] dark:text-[#9CA3AF] tabular-nums">
                      {result?.patternReport
                        ? `${result.patternReport.clusterCount} groups · ${result.patternReport.replacedCount} unified · ${result.patternReport.rejectedCandidates.length} near-miss rejected`
                        : 'Analyzing...'}
                    </span>
                  </div>
                  {result?.patternReport && result.patternReport.clusters.length > 0 ? (
                    <div className="flex flex-col gap-1 max-h-28 overflow-y-auto font-mono text-[10.5px]">
                      {result.patternReport.clusters.map((cl) => (
                        <div
                          key={cl.id}
                          className="flex items-center justify-between px-2 py-1 rounded bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] tabular-nums"
                        >
                          <span className="font-semibold text-[#111827] dark:text-[#F3F4F6]">
                            {cl.id} · {cl.memberCount}× ({cl.exemplarBboxMm.width.toFixed(1)}×{cl.exemplarBboxMm.height.toFixed(1)} mm, {cl.exemplarVertexCount} pts)
                          </span>
                          <span className="text-[#4B5563] dark:text-[#9CA3AF]">
                            {cl.avgSimilarityPct.toFixed(1)}% match · RMS {cl.meanRmsMm.toFixed(3)} mm
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-[#6B7280] dark:text-[#9CA3AF] font-mono text-[10.5px]">
                      No repeating contour clusters met strict congruence tolerances on this part.
                    </div>
                  )}
                  {result?.patternReport && result.patternReport.rejectedCandidates.length > 0 && (
                    <details className="font-mono text-[10px] text-[#6B7280] dark:text-[#9CA3AF]">
                      <summary className="cursor-pointer select-none hover:text-[#111827] dark:hover:text-[#F3F4F6]">
                        Rejected near-misses ({result.patternReport.rejectedCandidates.length})
                      </summary>
                      <div className="mt-1 flex flex-col gap-0.5 max-h-20 overflow-y-auto">
                        {result.patternReport.rejectedCandidates.slice(0, 8).map((rej, i) => (
                          <div key={`rej-${i}`} className="tabular-nums">
                            #{rej.seedIndex} vs #{rej.candidateIndex}: {rej.reason} (RMS {rej.rmsMm.toFixed(2)} mm)
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
              )}

              {fontMatchEnabled && (
                <div
                  data-testid="vf-font-match-inspector"
                  className="rounded-lg bg-[#F7F7F8] dark:bg-[#0D121B] border border-[#E5E7EB] dark:border-[#232C3B] p-2.5 flex flex-col gap-1.5"
                >
                  <div className="flex items-center justify-between font-mono text-[10.5px]">
                    <span className="font-semibold text-[#111827] dark:text-[#F3F4F6] inline-flex items-center gap-1">
                      <Type className="w-3 h-3" />
                      <span>TEXT &amp; FONT MATCH ADVISOR</span>
                    </span>
                    <span className="text-[#4B5563] dark:text-[#9CA3AF] tabular-nums">
                      {result?.fontMatches
                        ? `${result.fontMatches.regionCount} region${result.fontMatches.regionCount === 1 ? '' : 's'} · ${result.fontMatches.totalGlyphEntities} glyphs`
                        : 'Analyzing...'}
                    </span>
                  </div>
                  {result?.fontMatches && result.fontMatches.regions.length > 0 ? (
                    <div className="flex flex-col gap-1 max-h-28 overflow-y-auto font-mono text-[10.5px]">
                      {result.fontMatches.regions.map((reg) => (
                        <div
                          key={reg.id}
                          className="px-2 py-1 rounded bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] flex flex-col gap-0.5"
                        >
                          <div className="flex items-center justify-between text-[#111827] dark:text-[#F3F4F6] tabular-nums">
                            <span className="font-semibold">
                              {reg.id} · {reg.glyphCount} glyphs (~{reg.avgGlyphHeightMm.toFixed(1)} mm tall)
                            </span>
                            <span className="text-[#6B7280] dark:text-[#9CA3AF]">
                              Top: {reg.candidates[0]?.family} ({reg.candidates[0]?.confidencePct}%)
                            </span>
                          </div>
                          <div className="text-[#6B7280] dark:text-[#9CA3AF] text-[10px]">
                            {reg.candidates.slice(0, 3).map((c) => `${c.family} ${c.confidencePct}%`).join(' · ')}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-[#6B7280] dark:text-[#9CA3AF] font-mono text-[10.5px]">
                      No aligned glyph runs detected (advisory only; original contours untouched).
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <MatchTextDrawer
        open={matchTextOpen}
        onClose={() => setMatchTextOpen(false)}
        sourceRaster={sourceRaster}
        targetWidthMm={result?.widthMm ?? targetWidthMm}
        computedHeightMm={
          result?.heightMm ??
          (targetWidthMm * sourceRaster.height) / Math.max(1, sourceRaster.width)
        }
        minBridgeMm={minBridgeMm}
        cropRegions={cropRegions}
        selectedRegionId={selectedRegionId}
        onSelectRegion={(id) => {
          setSelectedRegionId(id);
          const reg = cropRegions.find((r) => r.id === id);
          if (reg) runOcrForRegion(reg);
        }}
        onAddTextBox={handleAddTextBoxAndOpen}
        onUpdateRegion={handleUpdateRegion}
        ocrReport={ocrReport}
        isRunningOcr={isRunningOcr}
        onRunOcrForRegion={runOcrForRegion}
      />

      <BlueprintCodeDrawer
        open={blueprintOpen}
        onClose={() => setBlueprintOpen(false)}
        targetWidthMm={result?.widthMm ?? targetWidthMm}
        hasActiveDocument={Boolean(activeDocument)}
        activeSvg={resolvedExport?.svg ?? activeSvg ?? ''}
        promptSpecs={{
          partTitle: packTitle.trim() || sourceName,
          widthMm: result?.widthMm ?? targetWidthMm,
          heightMm:
            result?.heightMm ??
            (targetWidthMm * sourceRaster.height) / Math.max(1, sourceRaster.width),
          materialName: SHEET_MATERIALS[materialId].name,
          thicknessMm,
          machineLabel: MACHINE_PROFILES[machineId].label,
          kerfMm,
          minHoleMm,
          minBridgeMm,
        }}
        onApplyBlueprint={handleApplyBlueprint}
        onDownloadReferencePng={handleDownloadSourceRasterPng}
      />

      {errorMsg && (
        <div className="px-4 py-2 bg-red-50 dark:bg-red-950/60 border-b border-red-200 dark:border-red-900 text-red-800 dark:text-red-200 text-[12px]">
          {errorMsg}
        </div>
      )}

      {/* Inspection Sub-Toolbar */}
      <div className="px-4 py-2 bg-[#F7F7F8] dark:bg-[#0D121B] border-b border-[#E5E7EB] dark:border-[#232C3B] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex p-0.5 rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B]">
            <button
              type="button"
              onClick={() => setInspectTab('side_by_side')}
              className={`px-3 py-1 rounded-full text-[11.5px] font-medium cursor-pointer ${
                inspectTab === 'side_by_side'
                  ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                  : 'text-[#4B5563] dark:text-[#9CA3AF]'
              }`}
            >
              Side-by-Side
            </button>
            <button
              type="button"
              onClick={() => setInspectTab('overlay')}
              className={`px-3 py-1 rounded-full text-[11.5px] font-medium cursor-pointer ${
                inspectTab === 'overlay'
                  ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                  : 'text-[#4B5563] dark:text-[#9CA3AF]'
              }`}
            >
              Overlay Diff
            </button>
            <button
              type="button"
              data-testid="vf-tab-toolpath-sim"
              onClick={() => setInspectTab('toolpath_sim')}
              className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-[11.5px] font-medium cursor-pointer ${
                inspectTab === 'toolpath_sim'
                  ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                  : 'text-[#4B5563] dark:text-[#9CA3AF]'
              }`}
            >
              <PlayCircle className="w-3.5 h-3.5" />
              <span>Toolpath Sim</span>
            </button>
            <button
              type="button"
              data-testid="vf-tab-svg-xml"
              onClick={() => setInspectTab('svg_xml')}
              className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-[11.5px] font-medium cursor-pointer ${
                inspectTab === 'svg_xml'
                  ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                  : 'text-[#4B5563] dark:text-[#9CA3AF]'
              }`}
            >
              <Code2 className="w-3.5 h-3.5" />
              <span>SVG XML</span>
            </button>
          </div>

          {result?.dualView?.available &&
            (inspectTab === 'side_by_side' || inspectTab === 'overlay') && (
              <div className="inline-flex p-0.5 rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B]">
                {(['centerline', 'contour', 'split'] as const).map((dv) => (
                  <button
                    key={dv}
                    type="button"
                    onClick={() => setDualViewMode(dv)}
                    className={`px-2.5 py-1 rounded-full font-mono text-[11px] capitalize cursor-pointer ${
                      dualViewMode === dv
                        ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                        : 'text-[#4B5563] dark:text-[#9CA3AF]'
                    }`}
                  >
                    {dv === 'split' ? 'Split View' : `${dv} View`}
                  </button>
                ))}
              </div>
            )}

          {inspectTab === 'overlay' && (
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ['Outer', showOuter, () => setShowOuter((v) => !v), '#DC2626'],
                  ['Pockets', showPockets, () => setShowPockets((v) => !v), '#2563EB'],
                  ['Score', showScore, () => setShowScore((v) => !v), '#16A34A'],
                  ['Hazards', showHazards, () => setShowHazards((v) => !v), '#D97706'],
                  ['Nodes', showNodes, () => setShowNodes((v) => !v), '#111827'],
                ] as const
              ).map(([label, active, toggle, dotColor]) => (
                <button
                  key={label}
                  type="button"
                  onClick={toggle}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-mono text-[11px] border cursor-pointer ${
                    active
                      ? 'bg-[#FFFFFF] dark:bg-[#1B2230] border-[#111827] dark:border-[#9CA3AF] text-[#111827] dark:text-[#F3F4F6]'
                      : 'bg-transparent border-[#E5E7EB] dark:border-[#232C3B] text-[#9CA3AF]'
                  }`}
                >
                  <span
                    className="w-2 h-2 rounded-full"
                    style={{ backgroundColor: dotColor }}
                  />
                  <span>{label}</span>
                </button>
              ))}

              <label className="inline-flex items-center gap-1.5 ml-1 font-mono text-[11px] text-[#4B5563] dark:text-[#9CA3AF]">
                <span>Opacity</span>
                <input
                  type="range"
                  min="0.1"
                  max="1"
                  step="0.05"
                  value={overlayOpacity}
                  onChange={(e) => setOverlayOpacity(parseFloat(e.target.value))}
                  className="w-20 accent-[#111827] dark:accent-[#F3F4F6]"
                />
              </label>
            </div>
          )}
        </div>

        {/* Export View Filter + Zoom Controls */}
        <div className="flex items-center gap-2">
          {(isComputingVector || isPlanningCam) && (
            <span
              data-testid="vf-worker-busy"
              className="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[10.5px] text-[#4B5563] dark:text-[#9CA3AF]"
            >
              <Loader2 className="w-3 h-3 animate-spin" />
              <span>{isComputingVector ? 'Processing...' : 'CAM...'}</span>
            </span>
          )}

          <select
            aria-label="Export view"
            value={exportView}
            onChange={(e) => setExportView(e.target.value as ExportViewId)}
            className="h-7 max-w-[148px] px-2 rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] font-mono text-[11px] text-[#111827] dark:text-[#F3F4F6] outline-none cursor-pointer truncate"
          >
            {exportOptions.map((opt) => (
              <option key={opt.id} value={opt.id} disabled={!opt.available}>
                {opt.label}
              </option>
            ))}
          </select>

          <div className="inline-flex items-center rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] px-1.5 h-7">
            <button
              type="button"
              aria-label="Zoom out"
              onClick={() => setZoomPct((z) => Math.max(50, z - 25))}
              className="p-1 text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-white cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleResetView}
              title="Click to reset zoom & pan"
              className="px-2 font-mono text-[11px] cursor-pointer tabular-nums"
            >
              {zoomPct}%
            </button>
            <button
              type="button"
              aria-label="Zoom in"
              onClick={() => setZoomPct((z) => Math.min(400, z + 25))}
              className="p-1 text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-white cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            {(zoomPct !== 100 || panOffset.x !== 0 || panOffset.y !== 0) && (
              <button
                type="button"
                data-testid="vf-zoom-reset"
                onClick={handleResetView}
                aria-label="Reset pan and zoom"
                title="Reset pan & zoom"
                className="p-1 text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-white cursor-pointer border-l border-[#E5E7EB] dark:border-[#232C3B] ml-0.5 pl-1.5"
              >
                <RotateCcw className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Main Workspace */}
      <main
        ref={stageRef}
        data-testid="vf-main-stage"
        onPointerDown={inspectTab === 'side_by_side' || inspectTab === 'overlay' ? handleStagePointerDown : undefined}
        onPointerMove={inspectTab === 'side_by_side' || inspectTab === 'overlay' ? handleStagePointerMove : undefined}
        onPointerUp={inspectTab === 'side_by_side' || inspectTab === 'overlay' ? handleStagePointerUp : undefined}
        onPointerCancel={inspectTab === 'side_by_side' || inspectTab === 'overlay' ? handleStagePointerUp : undefined}
        className={`flex-1 overflow-auto cad-stage-grid p-4 flex items-start justify-center ${
          inspectTab === 'side_by_side' || inspectTab === 'overlay'
            ? isPanning
              ? 'cursor-grabbing select-none'
              : 'cursor-grab'
            : ''
        }`}
      >
        {!result && (
          <div className="my-auto flex items-center gap-2 px-4 py-3 rounded-xl bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] font-mono text-[12px] text-[#4B5563] dark:text-[#9CA3AF]">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Initializing VectorForge engine...</span>
          </div>
        )}

        {result && inspectTab === 'side_by_side' && (
          <div
            style={stageTransformStyle}
            className={`w-full max-w-[1380px] grid gap-4 ${
              dualViewMode === 'split' && result.dualView?.available
                ? 'grid-cols-1 lg:grid-cols-3'
                : 'grid-cols-1 md:grid-cols-2'
            }`}
          >
            {/* Source Reference Panel */}
            <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col">
              <div className="text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mb-2 flex items-center justify-between gap-2">
                <span className="truncate">
                  {result.isVectorPassThrough
                    ? `SOURCE VECTOR · ${sourceName}`
                    : `SOURCE RASTER · ${sourceName}`}
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  {result.isVectorPassThrough ? (
                    <span
                      data-testid="vf-vector-passthrough-badge"
                      className="inline-flex items-center h-6 px-2 rounded bg-[#EEF2FF] dark:bg-[#1E293B] border border-[#C7D2FE] dark:border-[#334155] text-[10px] font-semibold text-[#3730A3] dark:text-[#93C5FD]"
                    >
                      {result.sourceKind === 'dxf_vector'
                        ? 'DXF PASS-THROUGH'
                        : result.sourceKind === 'pdf_vector'
                          ? 'PDF PASS-THROUGH'
                          : 'SVG PASS-THROUGH'}
                    </span>
                  ) : (
                    <>
                      <button
                        type="button"
                        data-testid="vf-open-precleanup"
                        onClick={() => {
                          setPendingUpload(null);
                          setCleanupModalMode('cleanup');
                          setCleanupModalOpen(true);
                        }}
                        className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                        title="Inspect and clean checkerboard or light artifacts before vectorizing"
                      >
                        <Sparkles className="w-3 h-3" />
                        <span>Pre-Cleanup</span>
                      </button>
                      <button
                        type="button"
                        data-testid="vf-box-download-source-png"
                        onClick={handleDownloadSourceRasterPng}
                        className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                        title="Download preserved native-resolution source raster as PNG"
                      >
                        <Download className="w-3 h-3" />
                        <span>PNG</span>
                      </button>
                    </>
                  )}
                  <span className="tabular-nums">
                    {result.isVectorPassThrough
                      ? `${result.widthMm.toFixed(1)}×${result.heightMm.toFixed(1)} mm`
                      : `${result.originalWidth}×${result.originalHeight} px`}
                  </span>
                </div>
              </div>
              {!result.isVectorPassThrough && (
                <DecompositionBar
                  decompositionMode={decompositionMode}
                  onChangeMode={(nextMode) => {
                    setDecompositionMode(nextMode);
                    if (nextMode !== 'repeat_motif') {
                      setRepeatApplied(false);
                    }
                  }}
                  cropToolMode={cropToolMode}
                  onChangeCropToolMode={setCropToolMode}
                  hasMasterCrop={masterCropNorm !== null}
                  separateTileName={separateTileName}
                  onUploadMasterTile={handleUploadMasterTile}
                  onClearMasterTile={() => {
                    setSeparateTileRaster(null);
                    setSeparateTileName(null);
                    setRepeatApplied(false);
                  }}
                  onClearMasterCrop={() => {
                    setMasterCropNorm(null);
                    setMasterPolygonNorm(null);
                    setDetectionReport(null);
                    setRepeatApplied(false);
                  }}
                  detectionReport={detectionReport}
                  isDetectingMatches={isDetectingMatches}
                  onAutoDetectMatches={() => runRepeatDetection()}
                  onApplyRepeat={() => setRepeatApplied(true)}
                  repeatApplied={repeatApplied}
                  repeatOverrides={repeatOverrides}
                  onChangeRepeatOverrides={setRepeatOverrides}
                  showMatchOverlays={showMatchOverlays}
                  onToggleMatchOverlays={() => setShowMatchOverlays((v) => !v)}
                  cropRegions={cropRegions}
                  activeDrawRole={activeDrawRole}
                  onChangeDrawRole={setActiveDrawRole}
                  onUpdateRegion={handleUpdateRegion}
                  onDeleteRegion={handleDeleteRegion}
                  onClearRegions={() => {
                    setCropRegions([]);
                    setSelectedRegionId(null);
                  }}
                  onAddFullFrameRegion={handleAddFullFrameRegion}
                  onOpenMatchTextForRegion={handleOpenMatchTextForRegion}
                  summaryInfo={result.decompositionSummary ?? null}
                />
              )}

              <div className="flex-1 min-h-[420px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center">
                {result.isVectorPassThrough ? (
                  <img
                    src={sourcePreviewUrl}
                    alt={sourceName}
                    className="max-h-[460px] w-auto max-w-full object-contain"
                  />
                ) : (
                  <SourceCropOverlay
                    imageUrl={sourcePreviewUrl}
                    imageAlt={sourceName}
                    decompositionMode={decompositionMode}
                    cropToolMode={cropToolMode}
                    masterCropNorm={masterCropNorm}
                    masterPolygonNorm={masterPolygonNorm}
                    onChangeMasterCrop={(rect) => {
                      setMasterCropNorm(rect);
                      setMasterPolygonNorm(null);
                      runRepeatDetection(rect, null);
                    }}
                    onChangeMasterCropAndPolygon={(rect, poly) => {
                      setMasterCropNorm(rect);
                      setMasterPolygonNorm(poly);
                      runRepeatDetection(rect, poly);
                    }}
                    detectionReport={detectionReport}
                    showMatchOverlays={showMatchOverlays}
                    cropRegions={cropRegions}
                    activeDrawRole={activeDrawRole}
                    selectedRegionId={selectedRegionId}
                    onSelectRegion={setSelectedRegionId}
                    onAddRegion={handleAddRegion}
                    onUpdateRegionCrop={(id, cropNorm) => handleUpdateRegion(id, { cropNorm })}
                  />
                )}
              </div>
            </div>

            {dualViewMode === 'split' && result.dualView?.available ? (
              <>
                <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col">
                  <div className="text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mb-2 flex items-center justify-between gap-2">
                    <span className="truncate">CENTERLINE VIEW · SINGLE-PATH</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid="vf-box-download-centerline-svg"
                        onClick={() =>
                          handleDownloadBoxSvgOrDxf(
                            result.dualView!.centerlineSvg,
                            'centerline',
                            'svg',
                            result.dualView!.centerlineDocument,
                          )
                        }
                        className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                        title="Download Centerline View SVG"
                      >
                        <Download className="w-3 h-3" />
                        <span>SVG</span>
                      </button>
                      <button
                        type="button"
                        data-testid="vf-box-download-centerline-dxf"
                        onClick={() =>
                          handleDownloadBoxSvgOrDxf(
                            result.dualView!.centerlineSvg,
                            'centerline',
                            'dxf',
                            result.dualView!.centerlineDocument,
                          )
                        }
                        className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                        title="Download Centerline View DXF"
                      >
                        <Download className="w-3 h-3" />
                        <span>DXF</span>
                      </button>
                    </div>
                  </div>
                  <MemoizedSvgHtml
                    html={result.dualView.centerlineSvg}
                    className="rauf-svg-container rauf-svg-monochrome flex-1 min-h-[420px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center"
                  />
                </div>
                <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col">
                  <div className="text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mb-2 flex items-center justify-between gap-2">
                    <span className="truncate">CONTOUR VIEW · BOUNDARY WALLS</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid="vf-box-download-contour-svg"
                        onClick={() =>
                          handleDownloadBoxSvgOrDxf(
                            result.dualView!.contourSvg,
                            'contour',
                            'svg',
                            result.dualView!.contourDocument,
                          )
                        }
                        className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                        title="Download Contour View SVG"
                      >
                        <Download className="w-3 h-3" />
                        <span>SVG</span>
                      </button>
                      <button
                        type="button"
                        data-testid="vf-box-download-contour-dxf"
                        onClick={() =>
                          handleDownloadBoxSvgOrDxf(
                            result.dualView!.contourSvg,
                            'contour',
                            'dxf',
                            result.dualView!.contourDocument,
                          )
                        }
                        className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                        title="Download Contour View DXF"
                      >
                        <Download className="w-3 h-3" />
                        <span>DXF</span>
                      </button>
                    </div>
                  </div>
                  <MemoizedSvgHtml
                    html={result.dualView.contourSvg}
                    className="rauf-svg-container rauf-svg-monochrome flex-1 min-h-[420px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center"
                  />
                </div>
              </>
            ) : (
              <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col">
                <div className="text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mb-2 flex items-center justify-between gap-2">
                  <span className="truncate">
                    VECTOR OUTPUT ·{' '}
                    {result.dualView?.available
                      ? `${dualViewMode.toUpperCase()} (0.5px B&W)`
                      : 'HAIRLINE B&W'}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!result.isVectorPassThrough && (
                      <label
                        className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10px] text-[#4B5563] dark:text-[#9CA3AF]"
                        title="Fade reference raster behind vector output to verify millimeter alignment"
                      >
                        <span>Underlay</span>
                        <input
                          type="range"
                          min="0"
                          max="1"
                          step="0.05"
                          data-testid="vf-underlay-opacity"
                          value={underlayOpacity}
                          onChange={(e) => setUnderlayOpacity(parseFloat(e.target.value))}
                          className="w-14 accent-[#111827] dark:accent-[#F3F4F6] cursor-pointer"
                        />
                        <span className="w-7 text-right tabular-nums">
                          {Math.round(underlayOpacity * 100)}%
                        </span>
                      </label>
                    )}
                    <button
                      type="button"
                      data-testid="vf-box-download-vector-svg"
                      onClick={() =>
                        handleDownloadBoxSvgOrDxf(
                          activeSvg,
                          result.dualView?.available ? dualViewMode : 'vector',
                          'svg',
                          activeDocument,
                        )
                      }
                      className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                      title="Download this Vector Output as SVG"
                    >
                      <Download className="w-3 h-3" />
                      <span>SVG</span>
                    </button>
                    <button
                      type="button"
                      data-testid="vf-box-download-vector-dxf"
                      onClick={() =>
                        handleDownloadBoxSvgOrDxf(
                          activeSvg,
                          result.dualView?.available ? dualViewMode : 'vector',
                          'dxf',
                          activeDocument,
                        )
                      }
                      className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                      title="Download this Vector Output as DXF"
                    >
                      <Download className="w-3 h-3" />
                      <span>DXF</span>
                    </button>
                    <span className="tabular-nums">
                      {result.widthMm.toFixed(1)} × {result.heightMm.toFixed(1)} mm
                    </span>
                  </div>
                </div>
                <div className="flex-1 min-h-[420px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center">
                  <div
                    className="relative"
                    style={{
                      aspectRatio: `${result.widthMm} / ${result.heightMm}`,
                      width: result.widthMm >= result.heightMm ? '100%' : 'auto',
                      height: result.widthMm >= result.heightMm ? 'auto' : '440px',
                      maxWidth: '100%',
                      maxHeight: '440px',
                    }}
                  >
                    {underlayOpacity > 0 && !result.isVectorPassThrough && (
                      <img
                        src={sourcePreviewUrl}
                        alt=""
                        data-testid="vf-underlay-image"
                        style={{ opacity: underlayOpacity }}
                        className="absolute inset-0 w-full h-full object-contain pointer-events-none select-none"
                      />
                    )}
                    <MemoizedSvgHtml
                      data-testid="vf-direct-svg-preview"
                      html={activeSvg}
                      className="rauf-svg-container rauf-svg-monochrome relative w-full h-full flex items-center justify-center"
                    />
                    {(result.textRegions?.filter((tr) => tr.status !== 'linked').length ?? 0) > 0 && (
                      <svg
                        viewBox={`0 0 ${result.widthMm} ${result.heightMm}`}
                        className="absolute inset-0 w-full h-full pointer-events-none"
                      >
                        {result
                          .textRegions!.filter((tr) => tr.status !== 'linked')
                          .map((tr) => (
                            <g key={tr.id} data-testid="vf-text-region-hook-overlay">
                              <rect
                                x={tr.boundsMm.x}
                                y={tr.boundsMm.y}
                                width={tr.boundsMm.width}
                                height={tr.boundsMm.height}
                                fill="rgba(124, 58, 237, 0.08)"
                                stroke="#7C3AED"
                                strokeWidth={Math.max(0.4, result.widthMm * 0.0025)}
                                strokeDasharray="3 2"
                              />
                              <text
                                x={tr.boundsMm.x + 2}
                                y={Math.max(6, tr.boundsMm.y - 1.5)}
                                fill="#6D28D9"
                                fontSize={Math.max(5, Math.min(12, tr.boundsMm.height * 0.28))}
                                fontFamily="monospace"
                              >
                                {tr.label}
                              </text>
                            </g>
                          ))}
                      </svg>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {result && inspectTab === 'overlay' && (
          <div
            style={stageTransformStyle}
            className="w-full max-w-[920px] bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-4 flex flex-col"
          >
            <div className="relative w-full aspect-[4/3] max-h-[540px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] overflow-hidden flex items-center justify-center">
              <div
                className="relative"
                style={{
                  aspectRatio: `${result.widthMm} / ${result.heightMm}`,
                  maxWidth: '100%',
                  maxHeight: '100%',
                  height: '100%',
                }}
              >
                <img
                  src={sourcePreviewUrl}
                  alt={sourceName}
                  className="w-full h-full object-contain opacity-45"
                />
                <MemoizedSvgHtml
                  html={activeSvg}
                  style={{ opacity: overlayOpacity }}
                  className={`rauf-svg-container rauf-svg-cam absolute inset-0 ${layerToggleClasses}`}
                />

                {(showHazards || showNodes) && (
                  <svg
                    viewBox={`0 0 ${result.widthMm} ${result.heightMm}`}
                    className="absolute inset-0 w-full h-full pointer-events-none"
                  >
                    {showHazards &&
                      result.validation.warnings.map((w) => (
                        <circle
                          key={w.id}
                          cx={w.xMm}
                          cy={w.yMm}
                          r={Math.max(1.8, result.widthMm * 0.015)}
                          fill="rgba(245, 158, 11, 0.25)"
                          stroke="#D97706"
                          strokeWidth={Math.max(0.3, result.widthMm * 0.003)}
                        />
                      ))}
                    {showNodes &&
                      anchorNodes.map((n, idx) => (
                        <circle
                          key={`nd-${idx}`}
                          cx={n.x}
                          cy={n.y}
                          r={Math.max(0.4, result.widthMm * 0.0035)}
                          fill="#111827"
                        />
                      ))}
                  </svg>
                )}
              </div>
            </div>
          </div>
        )}

        {camPlan && inspectTab === 'toolpath_sim' && (
          <ToolpathSimView plan={camPlan} zoomPct={zoomPct} />
        )}

        {resolvedExport && inspectTab === 'svg_xml' && (
          <div
            data-testid="vf-svg-xml-panel"
            className="w-full max-w-[1100px] flex flex-col gap-3 max-h-[680px]"
          >
            {result?.sourceDiagnostic && (
              <details
                data-testid="vf-source-diagnostic-debug"
                className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 font-mono text-[11px]"
              >
                <summary className="cursor-pointer select-none font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  Source Quality Diagnostic · {result.sourceDiagnostic.sourceResolution.width}×
                  {result.sourceDiagnostic.sourceResolution.height}px · Resample:{' '}
                  {result.sourceDiagnostic.resamplingUsed
                    ? `${result.sourceDiagnostic.resamplingFactor}x`
                    : '1:1 Native'}
                  {result.sourceDiagnostic.tilingUsed
                    ? ` · Tiled (${result.sourceDiagnostic.tileCount} active)`
                    : ''}
                </summary>
                <pre className="mt-2 overflow-auto max-h-56 p-2.5 rounded-lg bg-[#F7F7F8] dark:bg-[#0B0F17] text-[10.5px] leading-relaxed text-[#111827] dark:text-[#E5E7EB]">
                  {JSON.stringify(result.sourceDiagnostic, null, 2)}
                </pre>
              </details>
            )}
            <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-4 flex flex-col flex-1 min-h-0 max-h-[560px]">
              <div className="flex items-center justify-between pb-2 mb-2 border-b border-[#E5E7EB] dark:border-[#232C3B] font-mono text-[11px] text-[#6B7280] dark:text-[#9CA3AF]">
                <span>
                  CAM SVG XML (KERF-COMPENSATED) · {resolvedExport.label}
                </span>
                <span className="tabular-nums">{(camSvgOutput.length / 1024).toFixed(1)} KB</span>
              </div>
              <pre className="flex-1 overflow-auto p-3 rounded-lg bg-[#F7F7F8] dark:bg-[#0B0F17] font-mono text-[11px] leading-relaxed text-[#111827] dark:text-[#E5E7EB]">
                {camSvgOutput}
              </pre>
            </div>
          </div>
        )}
      </main>

      <PreCleanupModal
        open={cleanupModalOpen}
        mode={cleanupModalMode}
        fileName={pendingUpload ? pendingUpload.fileName : sourceName}
        rawRaster={pendingUpload ? pendingUpload.raster : rawUneditedRaster}
        rawPreviewUrl={pendingUpload ? pendingUpload.previewUrl : rawUneditedPreviewUrl}
        onSendDirect={handleSendDirectFromModal}
        onSwitchToCleanup={() => setCleanupModalMode('cleanup')}
        onSendCleaned={handleSendCleanedFromModal}
        onClose={() => {
          setPendingUpload(null);
          setCleanupModalOpen(false);
        }}
      />

      {/* Bottom Engine & CAM Diagnostics Bar */}
      {result && (
        <footer className="px-4 py-2 bg-[#FFFFFF] dark:bg-[#121824] border-t border-[#E5E7EB] dark:border-[#232C3B] flex flex-wrap items-center justify-between gap-3 text-[11px] font-mono shrink-0">
          <div className="flex flex-wrap items-center gap-3 text-[#4B5563] dark:text-[#9CA3AF]">
            <span>
              PRESET:{' '}
              <strong className="text-[#111827] dark:text-[#F3F4F6]">
                {camPlan?.preset.presetLabel ?? `${thicknessMm}mm ${currentMaterialSpec.name}`}
              </strong>
            </span>
            <span>
              MODE: <strong className="text-[#111827] dark:text-[#F3F4F6]">{result.resolvedMode}</strong>
            </span>
            <span>
              LAYERS:{' '}
              <strong className="text-[#111827] dark:text-[#F3F4F6]">
                Outer {result.outerCount} · Pockets {result.holeCount} · Score {result.featureCount}
              </strong>
            </span>
            {camPlan && (
              <span>
                CAM:{' '}
                <strong className="text-[#111827] dark:text-[#F3F4F6]">
                  {camPlan.pierceCount} pierces · {camPlan.estimatedTimeS.toFixed(1)}s
                </strong>
              </span>
            )}
          </div>

          <div className="flex items-center gap-3">
            {camPlan && camPlan.status !== 'ready' && (
              <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400">
                <ShieldAlert className="w-3.5 h-3.5" />
                <span>{camPlan.statusLabel}</span>
              </span>
            )}
            <span className="inline-flex items-center gap-1 text-[#6B7280] dark:text-[#9CA3AF]">
              <Layers className="w-3.5 h-3.5" />
              <span>{result.elapsedMs.toFixed(0)} ms</span>
            </span>
            <span className="inline-flex items-center gap-1 text-[#6B7280] dark:text-[#9CA3AF]">
              <Download className="w-3.5 h-3.5" />
              <span>{(result.svgBytes / 1024).toFixed(1)} KB</span>
            </span>
            <button
              type="button"
              data-testid="vf-download-diagnostic-bundle"
              onClick={handleDownloadDiagnosticBundle}
              title="Download 4-file diagnostic ZIP (diagnostics.json, reference.png, output.svg, report.md)"
              className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
            >
              <Bug className="w-3 h-3" />
              <span>Diag ZIP</span>
            </button>
          </div>
        </footer>
      )}
    </div>
  );
}
