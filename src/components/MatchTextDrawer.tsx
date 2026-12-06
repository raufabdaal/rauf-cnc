import { CheckCircle2, Loader2, Plus, RefreshCw, ShieldAlert, Sparkles, Type, X } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import { cropRasterBuffer, RegionCropSpec } from '../engine/rasterDecomposition';
import { scoreFontCandidates, TextRegionOcrReport } from '../engine/textOcr';
import { CncLayerName, RasterBuffer } from '../engine/types';
import {
  analyzeTextFabricationSafety,
  renderTextPreviewSvg,
  VECTOR_FONT_CATALOG,
  VectorFontId,
} from '../engine/vectorFonts';

interface MatchTextDrawerProps {
  open: boolean;
  onClose: () => void;
  sourceRaster: RasterBuffer;
  targetWidthMm: number;
  computedHeightMm: number;
  minBridgeMm: number;
  cropRegions: RegionCropSpec[];
  selectedRegionId: string | null;
  onSelectRegion: (id: string) => void;
  onAddTextBox: () => void;
  onUpdateRegion: (id: string, patch: Partial<RegionCropSpec>) => void;
  ocrReport: TextRegionOcrReport | null;
  isRunningOcr: boolean;
  onRunOcrForRegion: (reg: RegionCropSpec) => void;
}

function CroppedRasterCanvas({
  sourceRaster,
  reg,
}: {
  sourceRaster: RasterBuffer;
  reg: RegionCropSpec;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { cropped } = cropRasterBuffer(sourceRaster, reg.cropNorm, 2);
    canvas.width = Math.max(1, cropped.width);
    canvas.height = Math.max(1, cropped.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const img = new ImageData(new Uint8ClampedArray(cropped.data), cropped.width, cropped.height);
    ctx.putImageData(img, 0, 0);
  }, [sourceRaster, reg.cropNorm]);

  return (
    <canvas
      ref={canvasRef}
      data-testid="vf-match-text-crop-canvas"
      className="max-h-10 max-w-full w-auto h-auto object-contain self-start rounded border border-[#E5E7EB] dark:border-[#232C3B] bg-white"
    />
  );
}

export function MatchTextDrawer({
  open,
  onClose,
  sourceRaster,
  targetWidthMm,
  computedHeightMm,
  minBridgeMm,
  cropRegions,
  selectedRegionId,
  onSelectRegion,
  onAddTextBox,
  onUpdateRegion,
  ocrReport,
  isRunningOcr,
  onRunOcrForRegion,
}: MatchTextDrawerProps) {
  const textRegions = useMemo(
    () => cropRegions.filter((r) => r.role === 'text'),
    [cropRegions],
  );

  const activeRegion = useMemo(() => {
    if (textRegions.length === 0) return null;
    return textRegions.find((r) => r.id === selectedRegionId) ?? textRegions[0];
  }, [textRegions, selectedRegionId]);

  const activeText = activeRegion?.textOptions?.label ?? activeRegion?.label ?? 'WORKSHOP 01';
  const activeFontId: VectorFontId =
    activeRegion?.textOptions?.fontId ??
    ocrReport?.candidates[0]?.fontId ??
    'din_mittelschrift';
  const activeBridged = activeRegion?.textOptions?.bridged ?? false;
  const activeBridgeMm = activeRegion?.textOptions?.bridgeWidthMm ?? Math.max(1.2, minBridgeMm);
  const activeFitBox = activeRegion?.textOptions?.fitToBox !== false;
  const activeAlign = activeRegion?.textOptions?.align ?? 'center';
  const activeTracking = activeRegion?.textOptions?.letterSpacingPct ?? 0;
  const activeLayer: CncLayerName = activeRegion?.layer ?? 'inner_pockets';
  const regionBoxHeightMm = activeRegion
    ? Math.max(4, Number((activeRegion.cropNorm.h * computedHeightMm).toFixed(1)))
    : 20;
  const activeFontSizeMm =
    activeRegion?.textOptions?.fontSizeMm ??
    ocrReport?.estimatedHeightMm ??
    Number((regionBoxHeightMm * 0.72).toFixed(1));

  const isInherentlyStencil =
    activeFontId === 'stencil_gothic' ||
    activeFontId === 'army_stencil' ||
    activeFontId === 'iso_simplex';
  const showBridgeGap = activeBridged || activeFontId === 'stencil_gothic' || activeFontId === 'army_stencil';

  const safety = useMemo(
    () => analyzeTextFabricationSafety(activeText, activeFontId, activeBridged),
    [activeText, activeFontId, activeBridged],
  );

  const livePreviewSvg = useMemo(
    () => renderTextPreviewSvg(activeText, activeFontId, activeBridged, activeBridgeMm),
    [activeText, activeFontId, activeBridged, activeBridgeMm],
  );

  const candidateCards = useMemo(() => {
    if (ocrReport && ocrReport.candidates.length > 0) {
      return scoreFontCandidates({
        text: activeText,
        measuredAspectRatio: ocrReport.measuredAspectRatio,
        measuredStrokeRatio: ocrReport.measuredStrokeRatio,
        hasEnclosedCounters: true,
        hollowDetected: ocrReport.hollowDetected,
        sourceHasStencilGaps: ocrReport.sourceHasStencilGaps,
        fontVisualScores: ocrReport.fontVisualScores,
        bridgeWidthMm: activeBridgeMm,
      });
    }
    return scoreFontCandidates({
      text: activeText,
      measuredAspectRatio: 0.72,
      measuredStrokeRatio: 0.16,
      hasEnclosedCounters: true,
      bridgeWidthMm: activeBridgeMm,
    });
  }, [ocrReport, activeText, activeBridgeMm]);

  if (!open) return null;

  const patchActiveTextOpts = (
    patch: Partial<NonNullable<RegionCropSpec['textOptions']>>,
    extraRegPatch?: Partial<RegionCropSpec>,
  ) => {
    if (!activeRegion) return;
    onUpdateRegion(activeRegion.id, {
      ...extraRegPatch,
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      textOptions: {
        ...(activeRegion.textOptions ?? { label: activeText }),
        ...patch,
      },
    });
  };

  return (
    <div
      data-testid="vf-match-text-drawer"
      className="px-3 py-2 bg-[#FFFFFF] dark:bg-[#121824] border-b border-[#E5E7EB] dark:border-[#232C3B] flex flex-col gap-1.5 text-[11px] shrink-0 max-h-[34vh] overflow-y-auto"
    >
      {/* Compact Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 font-mono text-[10.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
            <Type className="w-3.5 h-3.5 text-[#7C3AED]" />
            <span>FONT MATCHER</span>
          </span>

          {textRegions.length > 0 && (
            <select
              aria-label="Active text region"
              data-testid="vf-match-text-region-select"
              value={activeRegion?.id ?? ''}
              onChange={(e) => onSelectRegion(e.target.value)}
              className="h-6 px-1.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[10px]"
            >
              {textRegions.map((r, i) => (
                <option key={r.id} value={r.id}>
                  Text #{i + 1}: {(r.textOptions?.label || r.label || 'Untitled').slice(0, 16)}
                  {r.textOptions?.applied ? ' · Live' : ''}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            data-testid="vf-match-text-add-box"
            onClick={onAddTextBox}
            className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[10px] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            <span>Add Box</span>
          </button>

          {activeRegion && (
            <span
              data-testid="vf-match-text-safety"
              title={safety.summary}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-mono text-[9.5px] ${
                safety.metalSafe
                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                  : 'bg-[#F7F7F8] dark:bg-[#1B2230] text-[#4B5563] dark:text-[#9CA3AF] border border-[#E5E7EB] dark:border-[#2A3342]'
              }`}
            >
              {safety.metalSafe ? (
                <CheckCircle2 className="w-2.5 h-2.5" />
              ) : (
                <ShieldAlert className="w-2.5 h-2.5 text-[#6B7280]" />
              )}
              <span>{safety.metalSafe ? 'Cut-Ready' : 'Standard Outline'}</span>
            </span>
          )}
        </div>

        <button
          type="button"
          aria-label="Close Match Text drawer"
          onClick={onClose}
          className="p-0.5 rounded text-[#6B7280] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {!activeRegion ? (
        <div className="py-2 px-3 rounded-lg bg-[#F7F7F8] dark:bg-[#0D121B] border border-[#E5E7EB] dark:border-[#232C3B] flex items-center justify-between gap-3 font-mono text-[10.5px] text-[#4B5563] dark:text-[#9CA3AF]">
          <span>
            No Text region selected. Add a Text box (or draw one in Crop Regions) to recognize text, match fonts visually, and optionally bridge letters.
          </span>
          <button
            type="button"
            onClick={onAddTextBox}
            className="inline-flex items-center gap-1 h-6 px-2.5 rounded bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold shrink-0 cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            <span>Add Box</span>
          </button>
        </div>
      ) : (
        <>
          {/* Compact Before (Crop + OCR) vs Live Vector Preview */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-2">
            <div className="lg:col-span-5 rounded-md bg-[#F7F7F8] dark:bg-[#0D121B] border border-[#E5E7EB] dark:border-[#232C3B] px-2 py-1.5 flex items-center gap-2 min-w-0">
              <CroppedRasterCanvas sourceRaster={sourceRaster} reg={activeRegion} />
              <div className="flex flex-col gap-0.5 min-w-0 flex-1 font-mono text-[10px]">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-[#111827] dark:text-[#F3F4F6] font-semibold truncate">
                    {isRunningOcr
                      ? 'Scanning text...'
                      : ocrReport
                        ? `OCR "${ocrReport.proposedText}" (${ocrReport.confidencePct}%)`
                        : 'Ready to inspect'}
                  </span>
                  <button
                    type="button"
                    data-testid="vf-match-text-run-ocr"
                    onClick={() => onRunOcrForRegion(activeRegion)}
                    disabled={isRunningOcr}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] cursor-pointer shrink-0"
                  >
                    {isRunningOcr ? (
                      <Loader2 className="w-2.5 h-2.5 animate-spin" />
                    ) : (
                      <RefreshCw className="w-2.5 h-2.5" />
                    )}
                    <span>Scan</span>
                  </button>
                </div>
                <div className="flex items-center justify-between gap-1.5 text-[#6B7280] dark:text-[#9CA3AF] tabular-nums">
                  <span className="truncate">
                    {(activeRegion.cropNorm.w * targetWidthMm).toFixed(0)}×{regionBoxHeightMm.toFixed(0)}mm
                    {ocrReport ? ` · ${ocrReport.estimatedHeightMm.toFixed(1)}mm cap` : ''}
                  </span>
                  {ocrReport && ocrReport.proposedText !== activeText && (
                    <button
                      type="button"
                      data-testid="vf-match-text-use-ocr"
                      onClick={() =>
                        patchActiveTextOpts({
                          label: ocrReport.proposedText,
                          ocrProposedText: ocrReport.proposedText,
                          fontSizeMm: ocrReport.estimatedHeightMm,
                        })
                      }
                      className="px-1.5 py-0.2 rounded bg-[#EEF2FF] dark:bg-[#1E293B] text-[#3730A3] dark:text-[#93C5FD] cursor-pointer whitespace-nowrap"
                    >
                      Use OCR
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="lg:col-span-7 rounded-md bg-[#F7F7F8] dark:bg-[#0D121B] border border-[#E5E7EB] dark:border-[#232C3B] px-2 py-1.5 flex flex-col justify-center gap-1">
              <div className="flex items-center justify-between gap-2 font-mono text-[9.5px] text-[#6B7280] dark:text-[#9CA3AF]">
                <span className="truncate">
                  PREVIEW · {VECTOR_FONT_CATALOG.find((f) => f.id === activeFontId)?.name}
                </span>
                {activeBridged && !isInherentlyStencil && (
                  <span className="text-emerald-700 dark:text-emerald-400">
                    Bridged {activeBridgeMm.toFixed(1)} mm
                  </span>
                )}
              </div>
              <div
                className="h-9 px-2 rounded bg-white border border-[#E5E7EB] dark:border-[#232C3B] flex items-center"
                dangerouslySetInnerHTML={{ __html: livePreviewSvg }}
              />
            </div>
          </div>

          {/* Compact Controls Row */}
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
            <label className="inline-flex items-center gap-1 flex-1 min-w-[165px]">
              <span className="text-[#6B7280]">Text</span>
              <textarea
                rows={1}
                data-testid="vf-match-text-input"
                value={activeText}
                onChange={(e) => patchActiveTextOpts({ label: e.target.value })}
                placeholder="Edit recognized text..."
                className="w-full h-7 min-h-7 py-1 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#111827] dark:text-[#F3F4F6] resize-y leading-tight"
              />
            </label>

            <label className="inline-flex items-center gap-1">
              <span className="text-[#6B7280]">Font</span>
              <select
                data-testid="vf-match-text-font"
                value={activeFontId}
                onChange={(e) => patchActiveTextOpts({ fontId: e.target.value as VectorFontId })}
                className="h-7 px-1.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
              >
                {VECTOR_FONT_CATALOG.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="inline-flex items-center gap-1">
              <span className="text-[#6B7280]">H</span>
              <input
                type="number"
                min={4}
                step="1"
                value={activeFontSizeMm}
                onChange={(e) =>
                  patchActiveTextOpts({
                    fontSizeMm: Math.max(4, parseFloat(e.target.value) || 12),
                    fitToBox: false,
                  })
                }
                className="w-12 h-7 px-1 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
              />
              <span className="text-[#6B7280]">mm</span>
            </label>

            <label className="inline-flex items-center gap-1 cursor-pointer">
              <input
                type="checkbox"
                checked={activeFitBox}
                onChange={(e) => patchActiveTextOpts({ fitToBox: e.target.checked })}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Fit</span>
            </label>

            <label className="inline-flex items-center gap-1">
              <span className="text-[#6B7280]">Track</span>
              <input
                type="number"
                step="5"
                min={-30}
                max={120}
                value={activeTracking}
                onChange={(e) =>
                  patchActiveTextOpts({ letterSpacingPct: parseFloat(e.target.value) || 0 })
                }
                className="w-11 h-7 px-1 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
              />
            </label>

            <select
              aria-label="Text alignment"
              value={activeAlign}
              onChange={(e) =>
                patchActiveTextOpts({ align: e.target.value as 'left' | 'center' | 'right' })
              }
              className="h-7 px-1 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
            >
              <option value="left">Left</option>
              <option value="center">Center</option>
              <option value="right">Right</option>
            </select>

            <select
              aria-label="Text CAM Layer"
              data-testid="vf-match-text-layer"
              value={activeLayer}
              onChange={(e) =>
                patchActiveTextOpts({}, { layer: e.target.value as CncLayerName })
              }
              className="h-7 px-1.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
            >
              <option value="inner_pockets">Inner Cut</option>
              <option value="outer_perimeter">Outer Cut</option>
              <option value="centerlines_score">Score</option>
            </select>

            <label
              className="inline-flex items-center gap-1 px-1.5 h-7 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] cursor-pointer"
              title="Optional post-match stencil bridges to hold enclosed letter islands"
            >
              <input
                type="checkbox"
                data-testid="vf-match-text-bridge"
                checked={
                  activeFontId === 'stencil_gothic' ||
                  activeFontId === 'army_stencil' ||
                  activeBridged
                }
                disabled={isInherentlyStencil}
                onChange={(e) => patchActiveTextOpts({ bridged: e.target.checked })}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Auto-Bridge</span>
            </label>

            {showBridgeGap && (
              <label className="inline-flex items-center gap-1">
                <span className="text-[#6B7280]">Gap</span>
                <input
                  type="number"
                  step="0.2"
                  min={0.5}
                  value={activeBridgeMm}
                  onChange={(e) =>
                    patchActiveTextOpts({ bridgeWidthMm: Math.max(0.5, parseFloat(e.target.value) || 1.2) })
                  }
                  className="w-11 h-7 px-1 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
              </label>
            )}

            <button
              type="button"
              data-testid="vf-match-text-apply"
              onClick={() =>
                patchActiveTextOpts(
                  {
                    label: activeText,
                    fontId: activeFontId,
                    bridged: activeBridged,
                    bridgeWidthMm: activeBridgeMm,
                    fitToBox: activeFitBox,
                    align: activeAlign,
                    letterSpacingPct: activeTracking,
                    applied: true,
                  },
                  { layer: activeLayer, enabled: true },
                )
              }
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold hover:opacity-90 cursor-pointer"
            >
              <Sparkles className="w-3 h-3" />
              <span>
                {activeRegion.textOptions?.applied ? 'Update Text' : 'Apply Vector Text'}
              </span>
            </button>
          </div>

          {/* Visual-First Font Candidate Strip (CAM cut warnings live in CAM/Toolpath views) */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-1.5">
            {candidateCards.map((cand) => {
              const selected = cand.fontId === activeFontId;
              return (
                <button
                  key={cand.fontId}
                  type="button"
                  data-testid={`vf-font-card-${cand.fontId}`}
                  onClick={() =>
                    patchActiveTextOpts({
                      fontId: cand.fontId,
                      applied: true,
                    })
                  }
                  className={`p-1.5 rounded-md border text-left flex flex-col gap-0.5 transition-colors cursor-pointer ${
                    selected
                      ? 'bg-[#EEF2FF] dark:bg-[#1E293B] border-[#4F46E5] dark:border-[#6366F1]'
                      : 'bg-[#F7F7F8] dark:bg-[#0D121B] border-[#E5E7EB] dark:border-[#232C3B] hover:border-[#9CA3AF]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1 font-mono text-[9.5px]">
                    <span className="font-semibold text-[#111827] dark:text-[#F3F4F6] truncate">
                      {cand.name.replace(' (Bridged)', '')}
                    </span>
                    <span className="text-[#4F46E5] dark:text-[#93C5FD] font-semibold tabular-nums shrink-0">
                      {cand.confidencePct}%
                    </span>
                  </div>
                  <div
                    className="h-6 px-1 rounded bg-white border border-[#E5E7EB] flex items-center"
                    dangerouslySetInnerHTML={{ __html: cand.previewSvg }}
                  />
                  <div className="flex items-center justify-between gap-1 font-mono text-[8.5px] text-[#6B7280] dark:text-[#9CA3AF]">
                    <span className="truncate">{cand.styleTag}</span>
                    <span>{cand.singleLine ? 'Score' : 'Cut'}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
