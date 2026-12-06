import { PointerEvent as ReactPointerEvent, useCallback, useRef, useState } from 'react';
import {
  clampNormRect,
  MotifMatchRelation,
  NormalizedRect,
  RegionCropSpec,
  RegionRole,
  RepeatMotifDetectionReport,
} from '../engine/rasterDecomposition';
import { Point } from '../engine/types';

interface SourceCropOverlayProps {
  imageUrl: string;
  imageAlt: string;
  decompositionMode: 'full_auto' | 'repeat_motif' | 'crop_regions';
  cropToolMode?: 'box' | 'lasso';
  masterCropNorm: NormalizedRect | null;
  masterPolygonNorm?: Point[] | null;
  onChangeMasterCrop: (next: NormalizedRect) => void;
  onChangeMasterCropAndPolygon?: (next: NormalizedRect, poly: Point[] | null) => void;
  detectionReport: RepeatMotifDetectionReport | null;
  showMatchOverlays: boolean;
  cropRegions: RegionCropSpec[];
  activeDrawRole: RegionRole;
  selectedRegionId: string | null;
  onSelectRegion: (id: string | null) => void;
  onAddRegion: (cropNorm: NormalizedRect, role: RegionRole) => void;
  onUpdateRegionCrop: (id: string, cropNorm: NormalizedRect) => void;
}

const RELATION_STYLE: Record<
  MotifMatchRelation,
  { border: string; bg: string; badgeBg: string; label: string }
> = {
  exact: {
    border: '#059669',
    bg: 'rgba(5, 150, 105, 0.10)',
    badgeBg: '#059669',
    label: 'Exact',
  },
  translated: {
    border: '#2563EB',
    bg: 'rgba(37, 99, 235, 0.08)',
    badgeBg: '#2563EB',
    label: 'Tile',
  },
  overlapped: {
    border: '#0284C7',
    bg: 'rgba(2, 132, 199, 0.10)',
    badgeBg: '#0284C7',
    label: 'Overlap',
  },
  staggered: {
    border: '#7C3AED',
    bg: 'rgba(124, 58, 237, 0.10)',
    badgeBg: '#7C3AED',
    label: 'Stagger',
  },
  mirrored: {
    border: '#D97706',
    bg: 'rgba(217, 119, 6, 0.11)',
    badgeBg: '#D97706',
    label: 'Mirror',
  },
  rotated: {
    border: '#D97706',
    bg: 'rgba(217, 119, 6, 0.11)',
    badgeBg: '#D97706',
    label: 'Rotate',
  },
  scaled: {
    border: '#EA580C',
    bg: 'rgba(234, 88, 12, 0.11)',
    badgeBg: '#EA580C',
    label: 'Scaled',
  },
  partial_clipped: {
    border: '#DC2626',
    bg: 'rgba(220, 38, 38, 0.10)',
    badgeBg: '#DC2626',
    label: 'Clipped',
  },
  unmatched_variant: {
    border: '#6B7280',
    bg: 'rgba(107, 114, 128, 0.12)',
    badgeBg: '#4B5563',
    label: 'Diff',
  },
};

const REGION_STYLE: Record<RegionRole, { border: string; badgeBg: string; label: string }> = {
  artwork: { border: '#2563EB', badgeBg: '#2563EB', label: 'Artwork' },
  frame: { border: '#059669', badgeBg: '#059669', label: 'Frame' },
  text: { border: '#7C3AED', badgeBg: '#7C3AED', label: 'Text' },
};

type DragState =
  | { kind: 'draw'; startX: number; startY: number; curX: number; curY: number }
  | { kind: 'lasso'; points: Point[] }
  | {
      kind: 'move_region';
      regionId: string;
      startX: number;
      startY: number;
      orig: NormalizedRect;
    }
  | {
      kind: 'resize_region';
      regionId: string;
      startX: number;
      startY: number;
      orig: NormalizedRect;
    }
  | {
      kind: 'resize_master';
      startX: number;
      startY: number;
      orig: NormalizedRect;
    };

export function SourceCropOverlay({
  imageUrl,
  imageAlt,
  decompositionMode,
  cropToolMode = 'box',
  masterCropNorm,
  masterPolygonNorm = null,
  onChangeMasterCrop,
  onChangeMasterCropAndPolygon,
  detectionReport,
  showMatchOverlays,
  cropRegions,
  activeDrawRole,
  selectedRegionId,
  onSelectRegion,
  onAddRegion,
  onUpdateRegionCrop,
}: SourceCropOverlayProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);

  const isInteractive = decompositionMode !== 'full_auto';

  const getNormPoint = useCallback((clientX: number, clientY: number) => {
    const el = wrapperRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(1, rect.height)));
    return { x, y };
  }, []);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!isInteractive || e.button !== 0) return;
    if ((e.target as HTMLElement).dataset.cropHandle) return;
    e.stopPropagation();
    const pt = getNormPoint(e.clientX, e.clientY);
    const next: DragState =
      decompositionMode === 'repeat_motif' && cropToolMode === 'lasso'
        ? { kind: 'lasso', points: [pt] }
        : { kind: 'draw', startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y };
    dragRef.current = next;
    setDrag(next);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const cur = dragRef.current;
    if (!cur) return;
    e.stopPropagation();
    const pt = getNormPoint(e.clientX, e.clientY);
    if (cur.kind === 'draw') {
      const updated: DragState = { ...cur, curX: pt.x, curY: pt.y };
      dragRef.current = updated;
      setDrag(updated);
    } else if (cur.kind === 'lasso') {
      const last = cur.points[cur.points.length - 1];
      if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 0.008) {
        const updated: DragState = { kind: 'lasso', points: [...cur.points, pt] };
        dragRef.current = updated;
        setDrag(updated);
      }
    } else if (cur.kind === 'move_region') {
      const dx = pt.x - cur.startX;
      const dy = pt.y - cur.startY;
      const nx = Math.max(0, Math.min(1 - cur.orig.w, cur.orig.x + dx));
      const ny = Math.max(0, Math.min(1 - cur.orig.h, cur.orig.y + dy));
      onUpdateRegionCrop(cur.regionId, { ...cur.orig, x: nx, y: ny });
    } else if (cur.kind === 'resize_region') {
      const nw = Math.max(0.03, Math.min(1 - cur.orig.x, cur.orig.w + (pt.x - cur.startX)));
      const nh = Math.max(0.03, Math.min(1 - cur.orig.y, cur.orig.h + (pt.y - cur.startY)));
      const nextRect = { ...cur.orig, w: nw, h: nh };
      dragRef.current = { ...cur, startX: pt.x, startY: pt.y, orig: nextRect };
      onUpdateRegionCrop(cur.regionId, nextRect);
    } else if (cur.kind === 'resize_master') {
      const nw = Math.max(0.03, Math.min(1 - cur.orig.x, cur.orig.w + (pt.x - cur.startX)));
      const nh = Math.max(0.03, Math.min(1 - cur.orig.y, cur.orig.h + (pt.y - cur.startY)));
      const nextRect = { ...cur.orig, w: nw, h: nh };
      dragRef.current = { ...cur, startX: pt.x, startY: pt.y, orig: nextRect };
      if (onChangeMasterCropAndPolygon) {
        onChangeMasterCropAndPolygon(nextRect, null);
      } else {
        onChangeMasterCrop(nextRect);
      }
    }
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const cur = dragRef.current;
    if (!cur) return;
    e.stopPropagation();
    dragRef.current = null;
    setDrag(null);
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // ignore
    }

    if (cur.kind === 'draw') {
      const x = Math.min(cur.startX, cur.curX);
      const y = Math.min(cur.startY, cur.curY);
      const w = Math.abs(cur.curX - cur.startX);
      const h = Math.abs(cur.curY - cur.startY);
      if (w >= 0.025 && h >= 0.025) {
        const clamped = clampNormRect({ x, y, w, h });
        if (decompositionMode === 'repeat_motif') {
          if (onChangeMasterCropAndPolygon) {
            onChangeMasterCropAndPolygon(clamped, null);
          } else {
            onChangeMasterCrop(clamped);
          }
        } else if (decompositionMode === 'crop_regions') {
          onAddRegion(clamped, activeDrawRole);
        }
      }
    } else if (cur.kind === 'lasso' && cur.points.length >= 3) {
      let minX = 1;
      let minY = 1;
      let maxX = 0;
      let maxY = 0;
      for (const p of cur.points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      const w = maxX - minX;
      const h = maxY - minY;
      if (w >= 0.025 && h >= 0.025) {
        const clamped = clampNormRect({ x: minX, y: minY, w, h });
        if (onChangeMasterCropAndPolygon) {
          onChangeMasterCropAndPolygon(clamped, cur.points);
        } else {
          onChangeMasterCrop(clamped);
        }
      }
    }
  };

  const drawRect =
    drag?.kind === 'draw'
      ? {
          x: Math.min(drag.startX, drag.curX),
          y: Math.min(drag.startY, drag.curY),
          w: Math.abs(drag.curX - drag.startX),
          h: Math.abs(drag.curY - drag.startY),
        }
      : null;

  return (
    <div
      ref={wrapperRef}
      data-testid="vf-source-crop-surface"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      className={`relative inline-block select-none max-w-full ${
        isInteractive ? 'cursor-crosshair' : ''
      }`}
    >
      <img
        src={imageUrl}
        alt={imageAlt}
        draggable={false}
        className="max-h-[440px] w-auto max-w-full object-contain block pointer-events-none select-none"
      />

      {/* Repeat Motif Detected Match Overlays */}
      {decompositionMode === 'repeat_motif' && showMatchOverlays && detectionReport && (
        <div
          data-testid="vf-repeat-match-overlays"
          className="absolute inset-0 overflow-hidden pointer-events-none"
        >
          {detectionReport.matches.map((m) => {
            const st = RELATION_STYLE[m.relation];
            const clampedLeft = Math.max(0, m.normRect.x * 100);
            const clampedTop = Math.max(0, m.normRect.y * 100);
            const clampedW = Math.min(100 - clampedLeft, (m.normRect.w + Math.min(0, m.normRect.x)) * 100);
            const clampedH = Math.min(100 - clampedTop, (m.normRect.h + Math.min(0, m.normRect.y)) * 100);
            if (clampedW <= 0 || clampedH <= 0) return null;
            return (
              <div
                key={m.id}
                data-testid="vf-motif-match-box"
                data-relation={m.relation}
                style={{
                  left: `${clampedLeft}%`,
                  top: `${clampedTop}%`,
                  width: `${clampedW}%`,
                  height: `${clampedH}%`,
                  borderColor: st.border,
                  backgroundColor: st.bg,
                  borderStyle: m.relation === 'unmatched_variant' || m.clipped ? 'dashed' : 'solid',
                }}
                className="absolute border-[1.5px]"
              >
                <span
                  style={{ backgroundColor: st.badgeBg }}
                  className="absolute top-0 left-0 px-1 py-0.5 text-[9px] font-mono font-semibold text-white leading-none tracking-tight"
                >
                  {st.label}
                  {m.rotationDeg ? ` ${m.rotationDeg}°` : ''}
                  {Math.abs(m.scaleX - 1) > 0.08 ? ` ${m.scaleX.toFixed(1)}×` : ''}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {/* Active Master Tile Selection Box */}
      {decompositionMode === 'repeat_motif' && masterCropNorm && (
        <div
          data-testid="vf-master-crop-box"
          style={{
            left: `${masterCropNorm.x * 100}%`,
            top: `${masterCropNorm.y * 100}%`,
            width: `${masterCropNorm.w * 100}%`,
            height: `${masterCropNorm.h * 100}%`,
          }}
          className="absolute border-2 border-[#111827] dark:border-[#F8FAFC] bg-sky-500/10 pointer-events-none"
        >
          <span className="absolute -top-4 left-0 px-1.5 py-0.5 bg-[#111827] text-white text-[9px] font-mono font-semibold leading-none whitespace-nowrap">
            MASTER TILE
          </span>
          <div
            data-crop-handle="master"
            onPointerDown={(e) => {
              e.stopPropagation();
              const pt = getNormPoint(e.clientX, e.clientY);
              const next: DragState = {
                kind: 'resize_master',
                startX: pt.x,
                startY: pt.y,
                orig: masterCropNorm,
              };
              dragRef.current = next;
              setDrag(next);
              wrapperRef.current?.setPointerCapture?.(e.pointerId);
            }}
            className="absolute -right-1.5 -bottom-1.5 w-3 h-3 bg-[#111827] border border-white cursor-nwse-resize pointer-events-auto"
          />
        </div>
      )}

      {/* Crop Regions Boxes */}
      {decompositionMode === 'crop_regions' &&
        cropRegions.map((reg, idx) => {
          const st = REGION_STYLE[reg.role];
          const isSelected = selectedRegionId === reg.id;
          return (
            <div
              key={reg.id}
              data-testid={`vf-region-box-${reg.id}`}
              style={{
                left: `${reg.cropNorm.x * 100}%`,
                top: `${reg.cropNorm.y * 100}%`,
                width: `${reg.cropNorm.w * 100}%`,
                height: `${reg.cropNorm.h * 100}%`,
                borderColor: st.border,
                borderStyle: reg.enabled ? 'solid' : 'dashed',
                opacity: reg.enabled ? 1 : 0.45,
              }}
              className={`absolute pointer-events-none ${isSelected ? 'border-2 bg-blue-500/10' : 'border-[1.5px] bg-blue-500/5'}`}
            >
              <span
                data-crop-handle="region-move"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onSelectRegion(reg.id);
                  const pt = getNormPoint(e.clientX, e.clientY);
                  const next: DragState = {
                    kind: 'move_region',
                    regionId: reg.id,
                    startX: pt.x,
                    startY: pt.y,
                    orig: reg.cropNorm,
                  };
                  dragRef.current = next;
                  setDrag(next);
                  wrapperRef.current?.setPointerCapture?.(e.pointerId);
                }}
                style={{ backgroundColor: st.badgeBg }}
                className="absolute -top-4 left-0 px-1.5 py-0.5 text-[9px] font-mono font-semibold text-white leading-none whitespace-nowrap cursor-move pointer-events-auto"
              >
                #{idx + 1} {st.label}
              </span>
              <div
                data-crop-handle="region-resize"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onSelectRegion(reg.id);
                  const pt = getNormPoint(e.clientX, e.clientY);
                  const next: DragState = {
                    kind: 'resize_region',
                    regionId: reg.id,
                    startX: pt.x,
                    startY: pt.y,
                    orig: reg.cropNorm,
                  };
                  dragRef.current = next;
                  setDrag(next);
                  wrapperRef.current?.setPointerCapture?.(e.pointerId);
                }}
                style={{ backgroundColor: st.badgeBg }}
                className="absolute -right-1.5 -bottom-1.5 w-3 h-3 border border-white cursor-nwse-resize pointer-events-auto"
              />
            </div>
          );
        })}

      {/* Committed Lasso Polygon Overlay */}
      {decompositionMode === 'repeat_motif' && masterPolygonNorm && masterPolygonNorm.length >= 3 && (
        <svg
          data-testid="vf-master-lasso-poly"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 w-full h-full pointer-events-none"
        >
          <polygon
            points={masterPolygonNorm
              .map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`)
              .join(' ')}
            fill="rgba(14, 165, 233, 0.16)"
            stroke="#0284C7"
            strokeWidth="0.6"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      )}

      {/* Live Rubber-Band Draw Box or Lasso */}
      {drawRect && drawRect.w > 0.005 && drawRect.h > 0.005 && (
        <div
          style={{
            left: `${drawRect.x * 100}%`,
            top: `${drawRect.y * 100}%`,
            width: `${drawRect.w * 100}%`,
            height: `${drawRect.h * 100}%`,
          }}
          className="absolute border-2 border-dashed border-[#2563EB] bg-blue-500/15 pointer-events-none"
        />
      )}
      {drag?.kind === 'lasso' && drag.points.length >= 2 && (
        <svg
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 w-full h-full pointer-events-none"
        >
          <polyline
            points={drag.points
              .map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`)
              .join(' ')}
            fill="rgba(37, 99, 235, 0.12)"
            stroke="#2563EB"
            strokeWidth="0.8"
            strokeDasharray="2 1"
          />
        </svg>
      )}
    </div>
  );
}
