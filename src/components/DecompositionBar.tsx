import { Check, Eye, EyeOff, Grid, Lasso, Layers, Loader2, Plus, RotateCcw, Scissors, SlidersHorizontal, Sparkles, Square, Trash2, Type, Upload } from 'lucide-react';
import { ChangeEvent, useRef, useState } from 'react';
import {
  MirrorAlternationMode,
  RegionCropSpec,
  RegionRole,
  RepeatMotifDetectionReport,
  RepeatMotifOverrides,
} from '../engine/rasterDecomposition';
import { RasterBuffer } from '../engine/types';

interface DecompositionBarProps {
  decompositionMode: 'full_auto' | 'repeat_motif' | 'crop_regions';
  onChangeMode: (mode: 'full_auto' | 'repeat_motif' | 'crop_regions') => void;
  cropToolMode?: 'box' | 'lasso';
  onChangeCropToolMode?: (mode: 'box' | 'lasso') => void;
  hasMasterCrop: boolean;
  separateTileName: string | null;
  onUploadMasterTile: (file: File) => void;
  onClearMasterTile: () => void;
  onClearMasterCrop: () => void;
  detectionReport: RepeatMotifDetectionReport | null;
  isDetectingMatches?: boolean;
  onAutoDetectMatches?: () => void;
  onApplyRepeat?: () => void;
  repeatApplied?: boolean;
  repeatOverrides: RepeatMotifOverrides;
  onChangeRepeatOverrides: (next: RepeatMotifOverrides) => void;
  showMatchOverlays: boolean;
  onToggleMatchOverlays: () => void;
  cropRegions: RegionCropSpec[];
  activeDrawRole: RegionRole;
  onChangeDrawRole: (role: RegionRole) => void;
  onUpdateRegion: (id: string, patch: Partial<RegionCropSpec>) => void;
  onDeleteRegion: (id: string) => void;
  onClearRegions: () => void;
  onAddFullFrameRegion: () => void;
  onOpenMatchTextForRegion?: (reg: RegionCropSpec) => void;
  summaryInfo?: {
    cols?: number;
    rows?: number;
    pitchXMm?: number;
    pitchYMm?: number;
    overlapPct?: number;
    overlapMm?: number;
    rowOffsetPct?: number;
    instanceCount?: number;
    dedupedSharedEdges?: number;
  } | null;
}

export function DecompositionBar({
  decompositionMode,
  onChangeMode,
  cropToolMode = 'box',
  onChangeCropToolMode,
  hasMasterCrop,
  separateTileName,
  onUploadMasterTile,
  onClearMasterTile,
  onClearMasterCrop,
  detectionReport,
  isDetectingMatches = false,
  onAutoDetectMatches,
  onApplyRepeat,
  repeatApplied = false,
  repeatOverrides,
  onChangeRepeatOverrides,
  showMatchOverlays,
  onToggleMatchOverlays,
  cropRegions,
  activeDrawRole,
  onChangeDrawRole,
  onUpdateRegion,
  onDeleteRegion,
  onClearRegions,
  onAddFullFrameRegion,
  onOpenMatchTextForRegion,
  summaryInfo,
}: DecompositionBarProps) {
  const tileInputRef = useRef<HTMLInputElement | null>(null);
  const [fineTuneOpen, setFineTuneOpen] = useState<boolean>(false);

  const handleTileFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) onUploadMasterTile(file);
  };

  const colsVal = repeatOverrides.cols ?? detectionReport?.cols ?? 1;
  const rowsVal = repeatOverrides.rows ?? detectionReport?.rows ?? 1;
  const pitchXVal = repeatOverrides.pitchXMm ?? detectionReport?.pitchXMm ?? 0;
  const pitchYVal = repeatOverrides.pitchYMm ?? detectionReport?.pitchYMm ?? 0;
  const overlapVal = repeatOverrides.overlapPct ?? detectionReport?.overlapPct ?? 0;
  const offsetVal = repeatOverrides.rowOffsetPct ?? detectionReport?.rowOffsetPct ?? 0;
  const mirrorVal: MirrorAlternationMode = repeatOverrides.mirrorMode ?? 'auto';

  const hasOverrides =
    repeatOverrides.cols !== undefined ||
    repeatOverrides.rows !== undefined ||
    repeatOverrides.pitchXMm !== undefined ||
    repeatOverrides.pitchYMm !== undefined ||
    repeatOverrides.overlapPct !== undefined ||
    repeatOverrides.rowOffsetPct !== undefined ||
    (repeatOverrides.mirrorMode !== undefined && repeatOverrides.mirrorMode !== 'auto');

  return (
    <div
      data-testid="vf-decomposition-bar"
      className="mb-2 pb-2 border-b border-[#E5E7EB] dark:border-[#232C3B] flex flex-col gap-2 text-[11px]"
    >
      <input
        ref={tileInputRef}
        data-testid="vf-master-tile-input"
        type="file"
        accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={handleTileFile}
      />

      {/* Mode Switcher Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] p-0.5">
          <button
            type="button"
            data-testid="vf-decomp-mode-full"
            onClick={() => onChangeMode('full_auto')}
            className={`px-2 py-0.5 rounded font-mono text-[10.5px] cursor-pointer ${
              decompositionMode === 'full_auto'
                ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold'
                : 'text-[#4B5563] dark:text-[#9CA3AF]'
            }`}
          >
            Full Auto
          </button>
          <button
            type="button"
            data-testid="vf-decomp-mode-repeat"
            onClick={() => onChangeMode('repeat_motif')}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono text-[10.5px] cursor-pointer ${
              decompositionMode === 'repeat_motif'
                ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold'
                : 'text-[#4B5563] dark:text-[#9CA3AF]'
            }`}
          >
            <Grid className="w-3 h-3" />
            <span>Repeat Motif</span>
          </button>
          <button
            type="button"
            data-testid="vf-decomp-mode-regions"
            onClick={() => onChangeMode('crop_regions')}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono text-[10.5px] cursor-pointer ${
              decompositionMode === 'crop_regions'
                ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold'
                : 'text-[#4B5563] dark:text-[#9CA3AF]'
            }`}
          >
            <Scissors className="w-3 h-3" />
            <span>Crop Regions</span>
          </button>
        </div>

        {decompositionMode === 'repeat_motif' && (
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              data-testid="vf-upload-master-tile"
              onClick={() => tileInputRef.current?.click()}
              className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[10px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
              title="Supply a separate higher-resolution image of one repeating motif"
            >
              <Upload className="w-3 h-3" />
              <span>{separateTileName ? `Tile: ${separateTileName}` : 'Upload Tile'}</span>
            </button>
            {separateTileName && (
              <button
                type="button"
                data-testid="vf-clear-master-tile"
                onClick={onClearMasterTile}
                className="h-6 px-1.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#6B7280] hover:text-red-600 cursor-pointer"
                title="Remove uploaded master tile"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            )}
            {onChangeCropToolMode && (
              <div className="inline-flex rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] p-0.5 font-mono text-[10px]">
                <button
                  type="button"
                  data-testid="vf-repeat-tool-box"
                  onClick={() => onChangeCropToolMode('box')}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded cursor-pointer ${
                    cropToolMode === 'box'
                      ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold'
                      : 'text-[#4B5563] dark:text-[#9CA3AF]'
                  }`}
                >
                  <Square className="w-2.5 h-2.5" />
                  <span>Box</span>
                </button>
                <button
                  type="button"
                  data-testid="vf-repeat-tool-lasso"
                  onClick={() => onChangeCropToolMode('lasso')}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded cursor-pointer ${
                    cropToolMode === 'lasso'
                      ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold'
                      : 'text-[#4B5563] dark:text-[#9CA3AF]'
                  }`}
                >
                  <Lasso className="w-2.5 h-2.5" />
                  <span>Lasso</span>
                </button>
              </div>
            )}
            {(hasMasterCrop || separateTileName) && onAutoDetectMatches && (
              <button
                type="button"
                data-testid="vf-repeat-auto-detect"
                onClick={onAutoDetectMatches}
                disabled={isDetectingMatches}
                title="Auto-detect matching motif instances across sheet"
                className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#EEF2FF] dark:bg-[#1E293B] border border-[#C7D2FE] dark:border-[#334155] font-mono text-[10px] font-semibold text-[#3730A3] dark:text-[#93C5FD] hover:opacity-90 disabled:opacity-50 cursor-pointer"
              >
                {isDetectingMatches ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Sparkles className="w-3 h-3" />
                )}
                <span>Detect</span>
              </button>
            )}
            {(hasMasterCrop || separateTileName) && onApplyRepeat && (
              <button
                type="button"
                data-testid="vf-repeat-apply"
                onClick={onApplyRepeat}
                title="Apply repeat motif grid to output"
                className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#111827] dark:bg-[#F3F4F6] font-mono text-[10px] font-semibold text-white dark:text-[#111827] hover:opacity-90 cursor-pointer"
              >
                {repeatApplied && <Check className="w-3 h-3" />}
                <span>{repeatApplied ? 'Update' : 'Apply'}</span>
              </button>
            )}
            {(hasMasterCrop || separateTileName) && (
              <button
                type="button"
                data-testid="vf-repeat-finetune-toggle"
                onClick={() => setFineTuneOpen((v) => !v)}
                aria-expanded={fineTuneOpen}
                className={`inline-flex items-center gap-1 h-6 px-1.5 rounded border font-mono text-[10px] cursor-pointer ${
                  fineTuneOpen
                    ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] border-[#111827]'
                    : 'bg-[#F7F7F8] dark:bg-[#1B2230] border-[#E5E7EB] dark:border-[#2A3342] text-[#4B5563] dark:text-[#9CA3AF]'
                }`}
              >
                <SlidersHorizontal className="w-3 h-3" />
                <span>Grid</span>
              </button>
            )}
            {hasMasterCrop && (
              <button
                type="button"
                data-testid="vf-clear-master-crop"
                onClick={onClearMasterCrop}
                className="h-6 px-1.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[10px] text-[#6B7280] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
              >
                Clear
              </button>
            )}
            {detectionReport && (
              <button
                type="button"
                data-testid="vf-toggle-match-overlays"
                onClick={onToggleMatchOverlays}
                className="inline-flex items-center gap-1 h-6 px-1.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[10px] text-[#4B5563] dark:text-[#9CA3AF] cursor-pointer"
                title="Toggle detected repeat highlight overlays"
              >
                {showMatchOverlays ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                <span>Boxes</span>
              </button>
            )}
          </div>
        )}

        {decompositionMode === 'crop_regions' && (
          <div className="flex items-center gap-1.5">
            <div className="inline-flex rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] p-0.5 font-mono text-[10px]">
              {(
                [
                  ['artwork', 'Artwork'],
                  ['frame', 'Frame'],
                  ['text', 'Text'],
                ] as const
              ).map(([roleId, label]) => (
                <button
                  key={roleId}
                  type="button"
                  data-testid={`vf-draw-role-${roleId}`}
                  onClick={() => onChangeDrawRole(roleId)}
                  className={`px-1.5 py-0.5 rounded cursor-pointer ${
                    activeDrawRole === roleId
                      ? 'bg-[#2563EB] text-white font-semibold'
                      : 'text-[#4B5563] dark:text-[#9CA3AF]'
                  }`}
                >
                  + {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              data-testid="vf-add-sheet-frame"
              onClick={onAddFullFrameRegion}
              className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[10px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
            >
              <Plus className="w-3 h-3" />
              <span>Outer Frame</span>
            </button>
            {cropRegions.length > 0 && (
              <button
                type="button"
                data-testid="vf-clear-regions"
                onClick={onClearRegions}
                className="h-6 px-1.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[10px] text-[#6B7280] hover:text-red-600 cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
        )}
      </div>

      {/* Repeat Motif Inline Controls + Collapsible Fine-Tune Grid Drawer */}
      {decompositionMode === 'repeat_motif' && (
        <div className="flex flex-col gap-1.5 font-mono text-[10.5px]">
          {!hasMasterCrop && !separateTileName ? (
            <div className="text-[#4B5563] dark:text-[#9CA3AF] text-[10.5px]">
              Select {cropToolMode === 'lasso' ? 'Lasso and trace around' : 'Box and drag around'} one clean motif on the image below, or click Upload Master Tile.
            </div>
          ) : (
            <>
              {fineTuneOpen && (
              <div
                data-testid="vf-repeat-finetune-panel"
                className="flex flex-wrap items-center gap-2 p-2 rounded-md bg-[#F7F7F8]/80 dark:bg-[#0D121B]/80 border border-[#E5E7EB] dark:border-[#232C3B]"
              >
                <label className="inline-flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="vf-repeat-group-toggle"
                    checked={repeatOverrides.groupEnabled}
                    onChange={(e) =>
                      onChangeRepeatOverrides({
                        ...repeatOverrides,
                        groupEnabled: e.target.checked,
                      })
                    }
                    className="accent-[#111827] dark:accent-[#F3F4F6]"
                  />
                  <span className="font-semibold text-[#111827] dark:text-[#F3F4F6]">Group</span>
                </label>

                <label className="inline-flex items-center gap-1">
                  <span className="text-[#6B7280] dark:text-[#9CA3AF]">Cols</span>
                  <input
                    type="number"
                    min={1}
                    max={40}
                    data-testid="vf-repeat-cols"
                    value={colsVal}
                    onChange={(e) => {
                      const v = parseInt(e.target.value, 10);
                      if (Number.isFinite(v) && v >= 1) {
                        onChangeRepeatOverrides({ ...repeatOverrides, cols: v });
                      }
                    }}
                    className="w-11 px-1 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                  />
                </label>

                <label className="inline-flex items-center gap-1">
                  <span className="text-[#6B7280] dark:text-[#9CA3AF]">Rows</span>
                  <input
                    type="number"
                    min={1}
                    max={40}
                    data-testid="vf-repeat-rows"
                    value={rowsVal}
                    onChange={(e) => {
                      const v = parseInt(e.target.value, 10);
                      if (Number.isFinite(v) && v >= 1) {
                        onChangeRepeatOverrides({ ...repeatOverrides, rows: v });
                      }
                    }}
                    className="w-11 px-1 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                  />
                </label>

                <label className="inline-flex items-center gap-1">
                  <span className="text-[#6B7280] dark:text-[#9CA3AF]">Pitch</span>
                  <input
                    type="number"
                    step="0.5"
                    min={1}
                    data-testid="vf-repeat-pitch-x"
                    value={Number(pitchXVal.toFixed(1))}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      if (Number.isFinite(v) && v >= 1) {
                        onChangeRepeatOverrides({
                          ...repeatOverrides,
                          pitchXMm: v,
                          overlapPct: undefined,
                        });
                      }
                    }}
                    className="w-14 px-1 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                  />
                  <span>×</span>
                  <input
                    type="number"
                    step="0.5"
                    min={1}
                    data-testid="vf-repeat-pitch-y"
                    value={Number(pitchYVal.toFixed(1))}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      if (Number.isFinite(v) && v >= 1) {
                        onChangeRepeatOverrides({
                          ...repeatOverrides,
                          pitchYMm: v,
                          overlapPct: undefined,
                        });
                      }
                    }}
                    className="w-14 px-1 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                  />
                  <span className="text-[#6B7280]">mm</span>
                </label>

                <label className="inline-flex items-center gap-1">
                  <span className="text-[#6B7280] dark:text-[#9CA3AF]">Overlap</span>
                  <input
                    type="number"
                    step="1"
                    min={0}
                    max={60}
                    data-testid="vf-repeat-overlap"
                    value={Number(overlapVal.toFixed(1))}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      if (Number.isFinite(v) && v >= 0) {
                        onChangeRepeatOverrides({
                          ...repeatOverrides,
                          overlapPct: Math.min(60, v),
                          pitchXMm: undefined,
                          pitchYMm: undefined,
                        });
                      }
                    }}
                    className="w-12 px-1 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                  />
                  <span className="text-[#6B7280]">%</span>
                </label>

                <label className="inline-flex items-center gap-1">
                  <span className="text-[#6B7280] dark:text-[#9CA3AF]">Offset</span>
                  <input
                    type="number"
                    step="5"
                    min={0}
                    max={100}
                    data-testid="vf-repeat-offset"
                    value={offsetVal}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      if (Number.isFinite(v) && v >= 0) {
                        onChangeRepeatOverrides({
                          ...repeatOverrides,
                          rowOffsetPct: Math.min(100, v),
                        });
                      }
                    }}
                    className="w-12 px-1 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                  />
                  <span className="text-[#6B7280]">%</span>
                </label>

                <select
                  aria-label="Mirror alternation"
                  data-testid="vf-repeat-mirror"
                  value={mirrorVal}
                  onChange={(e) =>
                    onChangeRepeatOverrides({
                      ...repeatOverrides,
                      mirrorMode: e.target.value as MirrorAlternationMode,
                    })
                  }
                  className="px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
                >
                  <option value="auto">Mirror: Auto</option>
                  <option value="none">Mirror: None</option>
                  <option value="alternate_x">Mirror: Alt X</option>
                  <option value="alternate_y">Mirror: Alt Y</option>
                  <option value="quad">Mirror: Quad</option>
                </select>

                <label className="inline-flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(repeatOverrides.includeOuterBorder)}
                    onChange={(e) =>
                      onChangeRepeatOverrides({
                        ...repeatOverrides,
                        includeOuterBorder: e.target.checked,
                      })
                    }
                    className="accent-[#111827] dark:accent-[#F3F4F6]"
                  />
                  <span>Border</span>
                </label>

                {hasOverrides && (
                  <button
                    type="button"
                    data-testid="vf-repeat-reset-auto"
                    onClick={() =>
                      onChangeRepeatOverrides({
                        enabled: true,
                        groupEnabled: repeatOverrides.groupEnabled,
                        includeOuterBorder: repeatOverrides.includeOuterBorder,
                        dedupeSharedEdges: true,
                      })
                    }
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Auto</span>
                  </button>
                )}
              </div>
              )}

              {detectionReport && (
                <div
                  data-testid="vf-repeat-summary-line"
                  className="text-[10.5px] text-[#4B5563] dark:text-[#9CA3AF] tabular-nums"
                >
                  {[
                    `${summaryInfo?.cols ?? detectionReport.cols}×${summaryInfo?.rows ?? detectionReport.rows} grid`,
                    `${summaryInfo?.instanceCount ?? detectionReport.matchedCount} instances`,
                    detectionReport.detectedAnglesDeg && detectionReport.detectedAnglesDeg.length > 0
                      ? `Angles ${detectionReport.detectedAnglesDeg.map((a) => `${a}°`).join('/')}`
                      : null,
                    `Pitch ${(summaryInfo?.pitchXMm ?? detectionReport.pitchXMm).toFixed(1)}×${(summaryInfo?.pitchYMm ?? detectionReport.pitchYMm).toFixed(1)} mm`,
                    (summaryInfo?.overlapPct ?? detectionReport.overlapPct) > 0.2
                      ? `Overlap ${(summaryInfo?.overlapPct ?? detectionReport.overlapPct).toFixed(1)}% (${(summaryInfo?.overlapMm ?? detectionReport.overlapMm).toFixed(1)} mm)`
                      : null,
                    (summaryInfo?.rowOffsetPct ?? detectionReport.rowOffsetPct) > 0
                      ? `Stagger ${summaryInfo?.rowOffsetPct ?? detectionReport.rowOffsetPct}%`
                      : null,
                    detectionReport.clippedCount > 0 ? `${detectionReport.clippedCount} clipped` : null,
                    detectionReport.unmatchedCount > 0 ? `${detectionReport.unmatchedCount} diff skipped` : null,
                    (summaryInfo?.dedupedSharedEdges ?? 0) > 0
                      ? `${summaryInfo?.dedupedSharedEdges} shared edges deduped`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Multi-Region List */}
      {decompositionMode === 'crop_regions' && (
        <div className="flex flex-col gap-1.5 font-mono text-[10.5px]">
          {cropRegions.length === 0 ? (
            <div className="text-[#4B5563] dark:text-[#9CA3AF]">
              Pick Artwork, Frame, or Text above, then drag boxes directly on the source image.
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-[#E5E7EB] dark:divide-[#232C3B] max-h-36 overflow-y-auto border border-[#E5E7EB] dark:border-[#232C3B] rounded-md">
              {cropRegions.map((reg, idx) => (
                <div
                  key={reg.id}
                  data-testid={`vf-region-row-${reg.id}`}
                  className="flex flex-wrap items-center gap-1.5 px-2 py-1 bg-[#F7F7F8]/60 dark:bg-[#0D121B]/60"
                >
                  <input
                    type="checkbox"
                    checked={reg.enabled}
                    onChange={(e) => onUpdateRegion(reg.id, { enabled: e.target.checked })}
                    className="accent-[#111827] dark:accent-[#F3F4F6]"
                  />
                  <span className="font-semibold text-[#6B7280] w-5">#{idx + 1}</span>
                  <select
                    aria-label="Region role"
                    value={reg.role}
                    onChange={(e) => {
                      const nextRole = e.target.value as RegionRole;
                      onUpdateRegion(reg.id, {
                        role: nextRole,
                        frameOptions:
                          nextRole === 'frame'
                            ? reg.frameOptions ?? {
                                shape: 'rounded_rect',
                                cornerRadiusMm: 6,
                                mountingHoles: false,
                                holeDiameterMm: 5,
                              }
                            : reg.frameOptions,
                        textOptions:
                          nextRole === 'text'
                            ? reg.textOptions ?? { label: reg.label || `Text ${idx + 1}` }
                            : reg.textOptions,
                      });
                    }}
                    className="px-1.5 py-0.5 rounded bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
                  >
                    <option value="artwork">Artwork</option>
                    <option value="frame">Frame / Border</option>
                    <option value="text">Text Region</option>
                  </select>

                  {reg.role === 'frame' && (
                    <>
                      <select
                        aria-label="Frame shape"
                        value={reg.frameOptions?.shape ?? 'rounded_rect'}
                        onChange={(e) =>
                          onUpdateRegion(reg.id, {
                            frameOptions: {
                              shape: e.target.value as 'rect' | 'rounded_rect' | 'circle',
                              cornerRadiusMm: reg.frameOptions?.cornerRadiusMm ?? 6,
                              wallThicknessMm: reg.frameOptions?.wallThicknessMm,
                              mountingHoles: reg.frameOptions?.mountingHoles,
                              holeDiameterMm: reg.frameOptions?.holeDiameterMm ?? 5,
                            },
                          })
                        }
                        className="px-1.5 py-0.5 rounded bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
                      >
                        <option value="rounded_rect">Rounded Rect</option>
                        <option value="rect">Sharp Rect</option>
                        <option value="circle">Circle</option>
                      </select>
                      {(reg.frameOptions?.shape ?? 'rounded_rect') === 'rounded_rect' && (
                        <label className="inline-flex items-center gap-1">
                          <span className="text-[#6B7280]">R</span>
                          <input
                            type="number"
                            min={0}
                            step="1"
                            value={reg.frameOptions?.cornerRadiusMm ?? 6}
                            onChange={(e) =>
                              onUpdateRegion(reg.id, {
                                frameOptions: {
                                  ...(reg.frameOptions ?? { shape: 'rounded_rect', cornerRadiusMm: 6 }),
                                  cornerRadiusMm: Math.max(0, parseFloat(e.target.value) || 0),
                                },
                              })
                            }
                            className="w-11 px-1 py-0.5 rounded bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                          />
                        </label>
                      )}
                      <label className="inline-flex items-center gap-1 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={Boolean(reg.frameOptions?.mountingHoles)}
                          onChange={(e) =>
                            onUpdateRegion(reg.id, {
                              frameOptions: {
                                ...(reg.frameOptions ?? { shape: 'rounded_rect', cornerRadiusMm: 6 }),
                                mountingHoles: e.target.checked,
                                holeDiameterMm: reg.frameOptions?.holeDiameterMm ?? 5,
                              },
                            })
                          }
                          className="accent-[#111827] dark:accent-[#F3F4F6]"
                        />
                        <span>Holes</span>
                      </label>
                    </>
                  )}

                  {reg.role === 'text' && (
                    <>
                      <label className="inline-flex items-center gap-1 flex-1 min-w-[110px]">
                        <Type className="w-3 h-3 text-[#7C3AED] shrink-0" />
                        <input
                          type="text"
                          value={reg.textOptions?.label ?? reg.label}
                          placeholder="Text placeholder..."
                          onChange={(e) =>
                            onUpdateRegion(reg.id, {
                              label: e.target.value,
                              textOptions: { ...reg.textOptions, label: e.target.value },
                            })
                          }
                          className="w-full px-1.5 py-0.5 rounded bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
                        />
                      </label>
                      {onOpenMatchTextForRegion && (
                        <button
                          type="button"
                          data-testid={`vf-region-match-${reg.id}`}
                          onClick={() => onOpenMatchTextForRegion(reg)}
                          className="px-2 py-0.5 rounded bg-[#EEF2FF] dark:bg-[#1E293B] border border-[#C7D2FE] dark:border-[#334155] text-[#3730A3] dark:text-[#93C5FD] font-semibold hover:opacity-90 cursor-pointer"
                          title="Inspect OCR, pick metal-safe stencil font, and apply live vector text"
                        >
                          {reg.textOptions?.applied ? 'Edit Type' : 'Match'}
                        </button>
                      )}
                    </>
                  )}

                  {reg.role === 'artwork' && (
                    <span className="inline-flex items-center gap-1 text-[#6B7280] dark:text-[#9CA3AF]">
                      <Layers className="w-3 h-3" />
                      <span>
                        {(reg.cropNorm.w * 100).toFixed(0)}%×{(reg.cropNorm.h * 100).toFixed(0)}%
                      </span>
                    </span>
                  )}

                  <button
                    type="button"
                    aria-label="Delete region"
                    onClick={() => onDeleteRegion(reg.id)}
                    className="ml-auto p-0.5 text-[#6B7280] hover:text-red-600 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export type { RasterBuffer };
