import { validateCamManufacturabilityFromDocument } from './camValidator';
import { computeSourceQualityDiagnostic } from './sourcePipeline';
import {
  CncLayerName,
  CncPreprocessResult,
  CncVectorResult,
  EngineMode,
  Point,
  RasterBuffer,
  ResolvedMode,
  VectorizeOptions,
} from './types';
import { normalizeWorkingRaster } from './vectorCache';
import {
  buildCircularArcSegment,
  buildContourFromPoints,
  buildVectorDocument,
  CircleEntity,
  computePrimitiveBoundsMm,
  ContourEntity,
  ContourSegment,
  countDocumentPrimitives,
  DecompositionSummary,
  GeometryEntity,
  layerToOperationType,
  MotifDefinition,
  MotifInstanceRef,
  offsetPrimitiveEntity,
  PrimitiveGeometryEntity,
  resolveWorldPrimitives,
  serializeVectorDocumentToSvg,
  TextRegionHook,
  VectorDocument,
} from './vectorDocument';
import { buildVectorTextEntities, VectorFontId } from './vectorFonts';
import { vectorizeCncRaster } from './vectorizer';

export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type MotifMatchRelation =
  | 'exact'
  | 'translated'
  | 'overlapped'
  | 'staggered'
  | 'mirrored'
  | 'rotated'
  | 'scaled'
  | 'partial_clipped'
  | 'unmatched_variant';

export type MirrorAlternationMode = 'auto' | 'none' | 'alternate_x' | 'alternate_y' | 'quad';

export interface RepeatMotifMatch {
  id: string;
  tileRow: number;
  tileCol: number;
  normRect: NormalizedRect;
  pixelRect: PixelRect;
  boundsMm: { x: number; y: number; width: number; height: number };
  relation: MotifMatchRelation;
  score: number;
  scaleX: number;
  scaleY: number;
  rotationDeg: number;
  mirrorX: boolean;
  mirrorY: boolean;
  clipped: boolean;
  visibleFraction: number;
  matched: boolean;
}

export interface RepeatMotifDetectionReport {
  masterNormRect: NormalizedRect | null;
  masterPixelRect: PixelRect;
  masterSizeMm: { width: number; height: number };
  cols: number;
  rows: number;
  pitchXMm: number;
  pitchYMm: number;
  overlapXPct: number;
  overlapYPct: number;
  overlapPct: number;
  overlapMm: number;
  rowOffsetPct: number;
  mirrorMode: Exclude<MirrorAlternationMode, 'auto'>;
  detectedAnglesDeg?: number[];
  matchedCount: number;
  clippedCount: number;
  variantCount: number;
  unmatchedCount: number;
  matches: RepeatMotifMatch[];
}

export interface RepeatMotifOverrides {
  enabled: boolean;
  groupEnabled: boolean;
  cols?: number;
  rows?: number;
  pitchXMm?: number;
  pitchYMm?: number;
  overlapPct?: number;
  rowOffsetPct?: number;
  mirrorMode?: MirrorAlternationMode;
  includeOuterBorder?: boolean;
  dedupeSharedEdges?: boolean;
}

export type RegionRole = 'artwork' | 'frame' | 'text';

export interface FrameRegionOptions {
  shape: 'rect' | 'rounded_rect' | 'circle';
  cornerRadiusMm: number;
  wallThicknessMm?: number;
  mountingHoles?: boolean;
  holeDiameterMm?: number;
  holeInsetMm?: number;
}

export interface TextRegionOptions {
  label: string;
  hint?: string;
  fontId?: VectorFontId;
  fontSizeMm?: number;
  letterSpacingPct?: number;
  align?: 'left' | 'center' | 'right';
  bridged?: boolean;
  bridgeWidthMm?: number;
  fitToBox?: boolean;
  applied?: boolean;
  ocrProposedText?: string;
}

export interface RegionCropSpec {
  id: string;
  label: string;
  role: RegionRole;
  cropNorm: NormalizedRect;
  polygonNorm?: Point[];
  enabled: boolean;
  layer?: CncLayerName;
  frameOptions?: FrameRegionOptions;
  textOptions?: TextRegionOptions;
}

// ============================================================================
// Coordinate & Cropping Helpers
// ============================================================================

export function clampNormRect(r: NormalizedRect): NormalizedRect {
  const x = Math.max(0, Math.min(0.98, Number.isFinite(r.x) ? r.x : 0));
  const y = Math.max(0, Math.min(0.98, Number.isFinite(r.y) ? r.y : 0));
  const w = Math.max(0.02, Math.min(1 - x, Number.isFinite(r.w) ? r.w : 0.2));
  const h = Math.max(0.02, Math.min(1 - y, Number.isFinite(r.h) ? r.h : 0.2));
  return { x, y, w, h };
}

export function normRectToPixelRect(
  norm: NormalizedRect,
  widthPx: number,
  heightPx: number,
): PixelRect {
  const clamped = clampNormRect(norm);
  const x = Math.max(0, Math.min(widthPx - 2, Math.round(clamped.x * widthPx)));
  const y = Math.max(0, Math.min(heightPx - 2, Math.round(clamped.y * heightPx)));
  const w = Math.max(4, Math.min(widthPx - x, Math.round(clamped.w * widthPx)));
  const h = Math.max(4, Math.min(heightPx - y, Math.round(clamped.h * heightPx)));
  return { x, y, w, h };
}

export function cropRasterBuffer(
  raster: RasterBuffer,
  normRect: NormalizedRect,
  padPx = 6,
  padVal?: number,
): { cropped: RasterBuffer; pixelRect: PixelRect; padPx: number } {
  const pixelRect = normRectToPixelRect(normRect, raster.width, raster.height);
  const safePad = Math.max(0, Math.round(padPx));
  const outW = pixelRect.w + safePad * 2;
  const outH = pixelRect.h + safePad * 2;
  const outData = new Uint8ClampedArray(outW * outH * 4);
  const resolvedPad =
    padVal !== undefined ? padVal : detectRasterPolarity(raster) ? 0 : 255;
  for (let i = 0; i < outData.length; i += 4) {
    outData[i] = resolvedPad;
    outData[i + 1] = resolvedPad;
    outData[i + 2] = resolvedPad;
    outData[i + 3] = 255;
  }

  for (let sy = 0; sy < pixelRect.h; sy++) {
    const srcRow = (pixelRect.y + sy) * raster.width;
    const dstRow = (sy + safePad) * outW;
    for (let sx = 0; sx < pixelRect.w; sx++) {
      const sIdx = (srcRow + pixelRect.x + sx) * 4;
      const dIdx = (dstRow + sx + safePad) * 4;
      outData[dIdx] = raster.data[sIdx];
      outData[dIdx + 1] = raster.data[sIdx + 1];
      outData[dIdx + 2] = raster.data[sIdx + 2];
      outData[dIdx + 3] = raster.data[sIdx + 3];
    }
  }

  return {
    cropped: { width: outW, height: outH, data: outData },
    pixelRect,
    padPx: safePad,
  };
}

function pointInPolyLocal(x: number, y: number, poly: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Isolates the primary centered foreground motif inside a cropped tile buffer:
 * 1) Clips pixels outside `localPolygon` (if a freehand/polygon lasso was drawn).
 * 2) Runs 8-connected component labeling and removes stray corner/edge fragments from
 *    neighboring tiles that poke into the crop corners without touching the primary centered motif.
 */
export function isolateForegroundCrop(
  cropped: RasterBuffer,
  options?: {
    localPolygon?: Point[] | null;
    padPx?: number;
    inverted?: boolean;
  },
): RasterBuffer {
  const { width, height, data } = cropped;
  const n = width * height;
  const out = new Uint8ClampedArray(data);

  let pSum = 0;
  let pCnt = 0;
  for (let x = 0; x < width; x++) {
    pSum += data[x * 4] + data[((height - 1) * width + x) * 4];
    pCnt += 2;
  }
  const inverted =
    options?.inverted !== undefined
      ? options.inverted
      : pCnt > 0 && pSum / pCnt < 115;
  const ink = computeInkMap({ width, height, data: out }, inverted);
  const bgVal = inverted ? 0 : 255;
  const pad = Math.max(0, options?.padPx ?? 0);
  const innerX0 = pad;
  const innerY0 = pad;
  const innerW = Math.max(1, width - pad * 2);
  const innerH = Math.max(1, height - pad * 2);

  // Step 1: Optional polygon/lasso clip
  const poly = options?.localPolygon;
  if (poly && poly.length >= 3) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!pointInPolyLocal(x + 0.5, y + 0.5, poly)) {
          const di = (y * width + x) * 4;
          out[di] = bgVal;
          out[di + 1] = bgVal;
          out[di + 2] = bgVal;
          out[di + 3] = 255;
          ink[y * width + x] = 0;
        }
      }
    }
  }

  // Step 2: Connected-component corner fragment cleanup
  const fg = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (ink[i] > 0.22) fg[i] = 1;
  }

  const labels = new Int32Array(n);
  interface CompStats {
    area: number;
    innerOverlap: number;
    touchesEdge: boolean;
    sumDistCenter: number;
  }
  const comps: CompStats[] = [{ area: 0, innerOverlap: 0, touchesEdge: false, sumDistCenter: 0 }]; // 1-indexed
  const queue = new Int32Array(n);

  const cxMin = innerX0 + innerW * 0.22;
  const cxMax = innerX0 + innerW * 0.78;
  const cyMin = innerY0 + innerH * 0.22;
  const cyMax = innerY0 + innerH * 0.78;
  const midX = innerX0 + innerW * 0.5;
  const midY = innerY0 + innerH * 0.5;
  const edgeMargin = Math.max(2, Math.round(Math.min(innerW, innerH) * 0.03));

  for (let i = 0; i < n; i++) {
    if (!fg[i] || labels[i] !== 0) continue;
    const cid = comps.length;
    const st: CompStats = { area: 0, innerOverlap: 0, touchesEdge: false, sumDistCenter: 0 };
    comps.push(st);
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = i;
    labels[i] = cid;

    while (qHead < qTail) {
      const idx = queue[qHead++];
      const y = Math.floor(idx / width);
      const x = idx - y * width;
      st.area++;
      st.sumDistCenter += Math.hypot(x - midX, y - midY);
      if (x >= cxMin && x <= cxMax && y >= cyMin && y <= cyMax) {
        st.innerOverlap++;
      }
      if (
        x <= innerX0 + edgeMargin ||
        x >= innerX0 + innerW - 1 - edgeMargin ||
        y <= innerY0 + edgeMargin ||
        y >= innerY0 + innerH - 1 - edgeMargin
      ) {
        st.touchesEdge = true;
      }

      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const ni = ny * width + nx;
          if (fg[ni] && labels[ni] === 0) {
            labels[ni] = cid;
            queue[qTail++] = ni;
          }
        }
      }
    }
  }

  if (comps.length <= 2) {
    return { width, height, data: out };
  }

  let primaryId = 1;
  let bestScore = -Infinity;
  let maxArea = 1;
  for (let cid = 1; cid < comps.length; cid++) {
    const c = comps[cid];
    if (c.area > maxArea) maxArea = c.area;
    const avgDist = c.sumDistCenter / Math.max(1, c.area);
    const sc = c.innerOverlap * 3 + c.area - avgDist * 2 - (c.touchesEdge && c.innerOverlap === 0 ? c.area * 2 : 0);
    if (sc > bestScore) {
      bestScore = sc;
      primaryId = cid;
    }
  }

  const removeComp = new Uint8Array(comps.length);
  for (let cid = 1; cid < comps.length; cid++) {
    if (cid === primaryId) continue;
    const c = comps[cid];
    const innerFrac = c.innerOverlap / Math.max(1, c.area);
    // Discard disconnected edge/corner intruding fragments that lack strong center presence
    if (c.touchesEdge && (c.innerOverlap === 0 || (innerFrac < 0.25 && c.area < maxArea * 0.5))) {
      removeComp[cid] = 1;
    }
  }

  // Dilate removal mask by 1px to erase anti-aliased corner halos cleanly without touching kept comps
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const cid = labels[idx];
      let erase = cid > 0 && removeComp[cid] === 1;
      if (!erase && cid === 0) {
        for (let dy = -1; dy <= 1 && !erase; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= width) continue;
            const ncid = labels[ny * width + nx];
            if (ncid > 0 && removeComp[ncid] === 1) {
              erase = true;
              break;
            }
          }
        }
      }
      if (erase) {
        const di = idx * 4;
        out[di] = bgVal;
        out[di + 1] = bgVal;
        out[di + 2] = bgVal;
        out[di + 3] = 255;
      }
    }
  }

  return { width, height, data: out };
}

// ============================================================================
// Ink Field & Coarse-to-Fine Multi-Variant NCC Detector
// ============================================================================

function detectRasterPolarity(raster: RasterBuffer): boolean {
  const { width, height, data } = raster;
  let borderSum = 0;
  let borderCount = 0;
  const stepX = Math.max(1, Math.floor(width / 32));
  const stepY = Math.max(1, Math.floor(height / 32));
  for (let x = 0; x < width; x += stepX) {
    const iTop = x * 4;
    const iBot = ((height - 1) * width + x) * 4;
    const lTop = (0.299 * data[iTop] + 0.587 * data[iTop + 1] + 0.114 * data[iTop + 2]) / 255;
    const lBot = (0.299 * data[iBot] + 0.587 * data[iBot + 1] + 0.114 * data[iBot + 2]) / 255;
    borderSum += lTop + lBot;
    borderCount += 2;
  }
  for (let y = 0; y < height; y += stepY) {
    const iLeft = y * width * 4;
    const iRight = (y * width + width - 1) * 4;
    const lLeft = (0.299 * data[iLeft] + 0.587 * data[iLeft + 1] + 0.114 * data[iLeft + 2]) / 255;
    const lRight = (0.299 * data[iRight] + 0.587 * data[iRight + 1] + 0.114 * data[iRight + 2]) / 255;
    borderSum += lLeft + lRight;
    borderCount += 2;
  }
  const borderAvg = borderCount > 0 ? borderSum / borderCount : 1;
  return borderAvg < 0.45;
}

function computeInkMap(raster: RasterBuffer, forcedInverted?: boolean): Float32Array {
  const { width, height, data } = raster;
  const n = width * height;
  const lum = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const idx = i * 4;
    const a = data[idx + 3] / 255;
    const luma = (0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]) / 255;
    const blended = 1 * (1 - a) + luma * a;
    lum[i] = blended;
  }

  const inverted = forcedInverted !== undefined ? forcedInverted : detectRasterPolarity(raster);

  const ink = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    ink[i] = inverted ? lum[i] : 1 - lum[i];
  }
  return ink;
}

function downsampleInkMap(
  ink: Float32Array,
  w: number,
  h: number,
  outW: number,
  outH: number,
): Float32Array {
  if (w === outW && h === outH) return ink;
  const out = new Float32Array(outW * outH);
  const sx = w / outW;
  const sy = h / outH;
  for (let oy = 0; oy < outH; oy++) {
    const y0 = Math.floor(oy * sy);
    const y1 = Math.max(y0 + 1, Math.min(h, Math.ceil((oy + 1) * sy)));
    for (let ox = 0; ox < outW; ox++) {
      const x0 = Math.floor(ox * sx);
      const x1 = Math.max(x0 + 1, Math.min(w, Math.ceil((ox + 1) * sx)));
      let sum = 0;
      let cnt = 0;
      for (let yy = y0; yy < y1; yy++) {
        const row = yy * w;
        for (let xx = x0; xx < x1; xx++) {
          sum += ink[row + xx];
          cnt++;
        }
      }
      out[oy * outW + ox] = cnt > 0 ? sum / cnt : 0;
    }
  }
  return out;
}

function blurInkMap3x3(ink: Float32Array, w: number, h: number): Float32Array {
  if (w < 3 || h < 3) return ink;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    tmp[row] = ink[row];
    for (let x = 1; x < w - 1; x++) {
      tmp[row + x] = 0.25 * ink[row + x - 1] + 0.5 * ink[row + x] + 0.25 * ink[row + x + 1];
    }
    tmp[row + w - 1] = ink[row + w - 1];
  }
  for (let x = 0; x < w; x++) {
    out[x] = tmp[x];
    for (let y = 1; y < h - 1; y++) {
      out[y * w + x] =
        0.25 * tmp[(y - 1) * w + x] + 0.5 * tmp[y * w + x] + 0.25 * tmp[(y + 1) * w + x];
    }
    out[(h - 1) * w + x] = tmp[(h - 1) * w + x];
  }
  return out;
}

interface TemplateVariant {
  id: string;
  w: number;
  h: number;
  scale: number;
  rotationDeg: number;
  mirrorX: boolean;
  mirrorY: boolean;
  data: Float32Array;
  mean: number;
  norm: number;
  sparseIdx: Int32Array;
  sparseVal: Float32Array;
}

function rotateTemplateBilinear(
  src: Float32Array,
  w: number,
  h: number,
  angleDeg: number,
  mirrorX = false,
  mirrorY = false,
): { w: number; h: number; data: Float32Array } {
  const normAngle = ((angleDeg % 360) + 360) % 360;
  if (normAngle === 0 || normAngle === 90 || normAngle === 180 || normAngle === 270) {
    return transformTemplateBuffer(src, w, h, normAngle, mirrorX, mirrorY);
  }
  const rad = (normAngle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const outW = Math.max(4, Math.round(Math.abs(w * cos) + Math.abs(h * sin)));
  const outH = Math.max(4, Math.round(Math.abs(w * sin) + Math.abs(h * cos)));
  const out = new Float32Array(outW * outH);
  const scx = (w - 1) * 0.5;
  const scy = (h - 1) * 0.5;
  const dcx = (outW - 1) * 0.5;
  const dcy = (outH - 1) * 0.5;

  for (let dy = 0; dy < outH; dy++) {
    const ry = dy - dcy;
    for (let dx = 0; dx < outW; dx++) {
      const rx = dx - dcx;
      let sx = cos * rx + sin * ry + scx;
      let sy = -sin * rx + cos * ry + scy;
      if (mirrorX) sx = w - 1 - sx;
      if (mirrorY) sy = h - 1 - sy;
      if (sx < 0 || sx >= w - 1 || sy < 0 || sy >= h - 1) {
        if (sx >= -0.5 && sx <= w - 0.5 && sy >= -0.5 && sy <= h - 0.5) {
          const ix = Math.max(0, Math.min(w - 1, Math.round(sx)));
          const iy = Math.max(0, Math.min(h - 1, Math.round(sy)));
          out[dy * outW + dx] = src[iy * w + ix];
        }
        continue;
      }
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const v00 = src[y0 * w + x0];
      const v10 = src[y0 * w + x0 + 1];
      const v01 = src[(y0 + 1) * w + x0];
      const v11 = src[(y0 + 1) * w + x0 + 1];
      out[dy * outW + dx] =
        (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
    }
  }
  return { w: outW, h: outH, data: out };
}

function transformTemplateBuffer(
  src: Float32Array,
  w: number,
  h: number,
  rot: 0 | 90 | 180 | 270,
  mirrorX: boolean,
  mirrorY: boolean,
): { w: number; h: number; data: Float32Array } {
  const outW = rot === 90 || rot === 270 ? h : w;
  const outH = rot === 90 || rot === 270 ? w : h;
  const data = new Float32Array(outW * outH);
  for (let y = 0; y < h; y++) {
    const my = mirrorY ? h - 1 - y : y;
    for (let x = 0; x < w; x++) {
      const mx = mirrorX ? w - 1 - x : x;
      let dx = mx;
      let dy = my;
      if (rot === 90) {
        dx = h - 1 - my;
        dy = mx;
      } else if (rot === 180) {
        dx = w - 1 - mx;
        dy = h - 1 - my;
      } else if (rot === 270) {
        dx = my;
        dy = w - 1 - mx;
      }
      data[dy * outW + dx] = src[y * w + x];
    }
  }
  return { w: outW, h: outH, data };
}

function buildTemplateVariant(
  id: string,
  w: number,
  h: number,
  scale: number,
  rotationDeg: number,
  mirrorX: boolean,
  mirrorY: boolean,
  data: Float32Array,
): TemplateVariant {
  const n = w * h;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += data[i];
  const mean = n > 0 ? sum / n : 0;
  let normSq = 0;
  const sparseI: number[] = [];
  const sparseV: number[] = [];
  for (let i = 0; i < n; i++) {
    const v = data[i] - mean;
    normSq += v * v;
    if (Math.abs(v) > 0.04) {
      sparseI.push(i);
      sparseV.push(v);
    }
  }
  return {
    id,
    w,
    h,
    scale,
    rotationDeg,
    mirrorX,
    mirrorY,
    data,
    mean,
    norm: Math.sqrt(normSq),
    sparseIdx: Int32Array.from(sparseI),
    sparseVal: Float32Array.from(sparseV),
  };
}

function directNcc(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const va = a[i] - ma;
    const vb = b[i] - mb;
    num += va * vb;
    da += va * va;
    db += vb * vb;
  }
  const denom = Math.sqrt(da * db);
  return denom > 1e-8 ? num / denom : 0;
}

interface SummedAreaTables {
  w: number;
  h: number;
  sat: Float64Array;
  satSq: Float64Array;
}

function buildSummedAreaTables(img: Float32Array, w: number, h: number): SummedAreaTables {
  const stride = w + 1;
  const sat = new Float64Array(stride * (h + 1));
  const satSq = new Float64Array(stride * (h + 1));
  for (let y = 1; y <= h; y++) {
    let rowSum = 0;
    let rowSumSq = 0;
    const srcRow = (y - 1) * w;
    const curRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 1; x <= w; x++) {
      const v = img[srcRow + x - 1];
      rowSum += v;
      rowSumSq += v * v;
      sat[curRow + x] = sat[prevRow + x] + rowSum;
      satSq[curRow + x] = satSq[prevRow + x] + rowSumSq;
    }
  }
  return { w, h, sat, satSq };
}

function windowEnergyNcc(
  img: Float32Array,
  tables: SummedAreaTables,
  x0: number,
  y0: number,
  variant: TemplateVariant,
): number {
  if (variant.norm <= 1e-6) return 0;
  const { w, sat, satSq } = tables;
  const stride = w + 1;
  const x1 = x0 + variant.w;
  const y1 = y0 + variant.h;
  const sum =
    sat[y1 * stride + x1] -
    sat[y0 * stride + x1] -
    sat[y1 * stride + x0] +
    sat[y0 * stride + x0];
  const sumSq =
    satSq[y1 * stride + x1] -
    satSq[y0 * stride + x1] -
    satSq[y1 * stride + x0] +
    satSq[y0 * stride + x0];
  const n = variant.w * variant.h;
  const mean = sum / n;
  const variance = Math.max(0, sumSq - (sum * sum) / n);
  const imgNorm = Math.sqrt(variance);
  if (imgNorm <= 1e-6 || imgNorm < variant.norm * 0.32 || imgNorm > variant.norm * 3.1) return 0;

  let dot = 0;
  const sIdx = variant.sparseIdx;
  const sVal = variant.sparseVal;
  const tw = variant.w;
  for (let k = 0; k < sIdx.length; k++) {
    const idx = sIdx[k];
    const ty = Math.floor(idx / tw);
    const tx = idx - ty * tw;
    const px = img[(y0 + ty) * w + (x0 + tx)] - mean;
    dot += px * sVal[k];
  }
  return dot / (imgNorm * variant.norm);
}

function partialClippedNcc(
  img: Float32Array,
  imgW: number,
  imgH: number,
  x0: number,
  y0: number,
  variant: TemplateVariant,
): { score: number; visibleFraction: number } {
  const vx0 = Math.max(0, x0);
  const vy0 = Math.max(0, y0);
  const vx1 = Math.min(imgW, x0 + variant.w);
  const vy1 = Math.min(imgH, y0 + variant.h);
  const vw = vx1 - vx0;
  const vh = vy1 - vy0;
  if (vw <= 2 || vh <= 2) return { score: 0, visibleFraction: 0 };

  const visibleCount = vw * vh;
  const visibleFraction = visibleCount / Math.max(1, variant.w * variant.h);
  if (visibleFraction < 0.25) return { score: 0, visibleFraction };

  let mi = 0;
  let mt = 0;
  for (let y = vy0; y < vy1; y++) {
    const ty = y - y0;
    for (let x = vx0; x < vx1; x++) {
      const tx = x - x0;
      mi += img[y * imgW + x];
      mt += variant.data[ty * variant.w + tx];
    }
  }
  mi /= visibleCount;
  mt /= visibleCount;

  let dot = 0;
  let di = 0;
  let dt = 0;
  for (let y = vy0; y < vy1; y++) {
    const ty = y - y0;
    for (let x = vx0; x < vx1; x++) {
      const tx = x - x0;
      const vi = img[y * imgW + x] - mi;
      const vt = variant.data[ty * variant.w + tx] - mt;
      dot += vi * vt;
      di += vi * vi;
      dt += vt * vt;
    }
  }
  const denom = Math.sqrt(di * dt);
  return {
    score: denom > 1e-6 ? dot / denom : 0,
    visibleFraction,
  };
}

function medianOf(nums: number[]): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

export interface DetectRepeatMotifOptions {
  masterCropNorm?: NormalizedRect | null;
  masterPolygonNorm?: Point[] | null;
  isSeparateTile?: boolean;
  scanScales?: boolean;
  scanOrientations?: boolean;
  minScore?: number;
}

/**
 * Coarse-to-fine deterministic repeat motif detector supporting:
 * - Translation / X & Y grid pitch
 * - Overlapping / interlocking tiles (NMS allows up to ~50% overlap)
 * - Row stagger / brick offset
 * - Reflections (mirrorX, mirrorY) & discrete / continuous diagonal rotations
 * - Discrete scale variants (0.5x - 1.6x)
 * - Edge-clipped partial motifs ('partial_clipped') & genuinely different occupied zones ('unmatched_variant')
 */
export function detectRepeatMotifInstances(
  fullRaster: RasterBuffer,
  masterRaster: RasterBuffer,
  targetWidthMm: number,
  options: DetectRepeatMotifOptions = {},
): RepeatMotifDetectionReport {
  const fullW = fullRaster.width;
  const fullH = fullRaster.height;
  const mmPerPx = targetWidthMm / Math.max(1, fullW);
  const sheetHeightMm = fullH * mmPerPx;

  const masterPixelRect = options.masterCropNorm
    ? normRectToPixelRect(options.masterCropNorm, fullW, fullH)
    : {
        x: 0,
        y: 0,
        w: Math.min(fullW, Math.max(8, masterRaster.width)),
        h: Math.min(fullH, Math.max(8, masterRaster.height)),
      };

  const fullInverted = detectRasterPolarity(fullRaster);
  const fullInk = computeInkMap(fullRaster, fullInverted);
  const localPolygon =
    options.masterPolygonNorm && options.masterPolygonNorm.length >= 3 && options.masterCropNorm
      ? options.masterPolygonNorm.map((p) => ({
          x: p.x * fullW - masterPixelRect.x,
          y: p.y * fullH - masterPixelRect.y,
        }))
      : null;
  const isSeparateTile =
    Boolean(options.isSeparateTile) ||
    (!options.masterCropNorm &&
      (masterRaster.width !== masterPixelRect.w || masterRaster.height !== masterPixelRect.h));
  const cleanedMaster =
    localPolygon || options.masterCropNorm
      ? isolateForegroundCrop(masterRaster, {
          localPolygon,
          padPx: 0,
          inverted: isSeparateTile ? undefined : fullInverted,
        })
      : masterRaster;
  const masterInkRaw = computeInkMap(
    cleanedMaster,
    isSeparateTile ? undefined : fullInverted,
  );
  const isSeparateLargeTile =
    !options.masterCropNorm &&
    (masterRaster.width > fullW * 0.45 || masterRaster.height > fullH * 0.45);
  const tplAspect = masterRaster.width / Math.max(1, masterRaster.height);
  const tplFullW = options.masterCropNorm
    ? masterPixelRect.w
    : isSeparateLargeTile
      ? Math.max(16, Math.round(Math.min(fullW * 0.35, fullH * 0.35 * tplAspect)))
      : Math.max(12, Math.min(Math.round(fullW * 0.75), masterRaster.width));
  const tplFullH = options.masterCropNorm
    ? masterPixelRect.h
    : isSeparateLargeTile
      ? Math.max(16, Math.round(tplFullW / Math.max(0.1, tplAspect)))
      : Math.max(12, Math.min(Math.round(fullH * 0.75), masterRaster.height));

  // Coarse pyramid scaling so base template longest side is ~30 px
  const maxTplDim = Math.max(tplFullW, tplFullH);
  const coarseScale = Math.min(1, 30 / Math.max(1, maxTplDim));
  const coarseFullW = Math.max(16, Math.round(fullW * coarseScale));
  const coarseFullH = Math.max(16, Math.round(fullH * coarseScale));
  const coarseFullRaw = downsampleInkMap(fullInk, fullW, fullH, coarseFullW, coarseFullH);
  const coarseFull = blurInkMap3x3(coarseFullRaw, coarseFullW, coarseFullH);
  const tables = buildSummedAreaTables(coarseFull, coarseFullW, coarseFullH);

  const baseTplW = Math.max(8, Math.round(tplFullW * coarseScale));
  const baseTplH = Math.max(8, Math.round(tplFullH * coarseScale));

  const scalesToScan =
    options.scanScales === false || !isSeparateTile
      ? [1.0]
      : isSeparateLargeTile
        ? [0.45, 0.65, 0.85, 1.0, 1.15, 1.35, 1.6]
        : [1.0, 0.75, 0.9, 1.12, 1.25, 1.4];
  const variants: TemplateVariant[] = [];

  const addVariantsForScale = (scale: number) => {
    const sw = Math.max(6, Math.min(coarseFullW - 2, Math.round(baseTplW * scale)));
    const sh = Math.max(6, Math.min(coarseFullH - 2, Math.round(baseTplH * scale)));
    if (sw < 6 || sh < 6 || sw >= coarseFullW || sh >= coarseFullH) return;
    const baseDown = blurInkMap3x3(
      downsampleInkMap(masterInkRaw, masterRaster.width, masterRaster.height, sw, sh),
      sw,
      sh,
    );
    const v0 = buildTemplateVariant(`s${scale}-r0`, sw, sh, scale, 0, false, false, baseDown);
    variants.push(v0);

    if (options.scanOrientations !== false && Math.abs(scale - 1) < 0.05) {
      const candidates: Array<{
        id: string;
        rot: number;
        mx: boolean;
        my: boolean;
      }> = [
        { id: 'mx', rot: 0, mx: true, my: false },
        { id: 'my', rot: 0, mx: false, my: true },
        { id: 'r180', rot: 180, mx: false, my: false },
        { id: 'r90', rot: 90, mx: false, my: false },
        { id: 'r270', rot: 270, mx: false, my: false },
        // Continuous diagonal angles for organic leaf/scrollwork/fretwork grids (30°, 45°, 60°, etc.)
        ...[30, 45, 60, 120, 135, 150, 210, 225, 240, 300, 315, 330].map((deg) => ({
          id: `r${deg}`,
          rot: deg,
          mx: false,
          my: false,
        })),
      ];
      for (const c of candidates) {
        const tx = rotateTemplateBilinear(baseDown, sw, sh, c.rot, c.mx, c.my);
        if (tx.w >= coarseFullW || tx.h >= coarseFullH) continue;
        if (tx.w === sw && tx.h === sh) {
          const selfSim = directNcc(baseDown, tx.data);
          if (selfSim > 0.96) continue; // Symmetric along this transform — avoid false mirror tags
        }
        variants.push(
          buildTemplateVariant(
            `s${scale}-${c.id}`,
            tx.w,
            tx.h,
            scale,
            c.rot,
            c.mx,
            c.my,
            tx.data,
          ),
        );
      }
    }
  };

  for (const sc of scalesToScan) addVariantsForScale(sc);

  const minScore = options.minScore ?? 0.56;
  interface RawPeak {
    cx: number;
    cy: number;
    w: number;
    h: number;
    score: number;
    variant: TemplateVariant;
  }

  const rawPeaks: RawPeak[] = [];
  for (const variant of variants) {
    const maxX = coarseFullW - variant.w;
    const maxY = coarseFullH - variant.h;
    if (maxX < 0 || maxY < 0) continue;

    // Slight preference for canonical 1.0x unrotated template on ties
    const tieBonus =
      Math.abs(variant.scale - 1) < 0.05 &&
      variant.rotationDeg === 0 &&
      !variant.mirrorX &&
      !variant.mirrorY
        ? 0.025
        : 0;

    const stride = variant.scale === 1 && variant.rotationDeg % 90 === 0 ? 1 : 2;
    for (let y = 0; y <= maxY; y += stride) {
      for (let x = 0; x <= maxX; x += stride) {
        const s = windowEnergyNcc(coarseFull, tables, x, y, variant);
        if (s + tieBonus >= minScore) {
          // If strided, refine locally by +-1
          let bestX = x;
          let bestY = y;
          let bestS = s;
          if (stride > 1) {
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                const nx = Math.max(0, Math.min(maxX, x + dx));
                const ny = Math.max(0, Math.min(maxY, y + dy));
                const ns = windowEnergyNcc(coarseFull, tables, nx, ny, variant);
                if (ns > bestS) {
                  bestS = ns;
                  bestX = nx;
                  bestY = ny;
                }
              }
            }
          }
          rawPeaks.push({
            cx: bestX + variant.w * 0.5,
            cy: bestY + variant.h * 0.5,
            w: variant.w,
            h: variant.h,
            score: Math.min(1, bestS + tieBonus),
            variant,
          });
        }
      }
    }
  }

  // NMS allowing overlapping tiles (min separation ~0.50 of max tile dimension)
  rawPeaks.sort((a, b) => b.score - a.score);
  const keptCoarse: RawPeak[] = [];
  for (const pk of rawPeaks) {
    const collides = keptCoarse.some(
      (k) =>
        Math.abs(k.cx - pk.cx) < Math.max(pk.w, k.w) * 0.5 &&
        Math.abs(k.cy - pk.cy) < Math.max(pk.h, k.h) * 0.5,
    );
    if (!collides) {
      keptCoarse.push(pk);
    }
  }

  // Refine coarse peaks into full-resolution coordinates using mid-res refinement window
  const refineScale = Math.min(1, 96 / Math.max(1, maxTplDim));
  const refFullW = Math.max(coarseFullW, Math.round(fullW * refineScale));
  const refFullH = Math.max(coarseFullH, Math.round(fullH * refineScale));
  const refFull = blurInkMap3x3(
    downsampleInkMap(fullInk, fullW, fullH, refFullW, refFullH),
    refFullW,
    refFullH,
  );
  const refTables = buildSummedAreaTables(refFull, refFullW, refFullH);
  const refStepFactor = refineScale / coarseScale;

  interface RefinedMatch {
    xPx: number;
    yPx: number;
    wPx: number;
    hPx: number;
    cxPx: number;
    cyPx: number;
    score: number;
    scale: number;
    rotationDeg: number;
    mirrorX: boolean;
    mirrorY: boolean;
    clipped: boolean;
    visibleFraction: number;
    matched: boolean;
  }

  const refTplCache = new Map<string, TemplateVariant>();
  const getRefVariant = (v: TemplateVariant): TemplateVariant => {
    const hit = refTplCache.get(v.id);
    if (hit) return hit;
    const rw = Math.max(8, Math.min(refFullW - 1, Math.round(tplFullW * v.scale * refineScale)));
    const rh = Math.max(8, Math.min(refFullH - 1, Math.round(tplFullH * v.scale * refineScale)));
    const base = blurInkMap3x3(
      downsampleInkMap(masterInkRaw, masterRaster.width, masterRaster.height, rw, rh),
      rw,
      rh,
    );
    const tx = rotateTemplateBilinear(base, rw, rh, v.rotationDeg, v.mirrorX, v.mirrorY);
    const built = buildTemplateVariant(
      v.id,
      tx.w,
      tx.h,
      v.scale,
      v.rotationDeg,
      v.mirrorX,
      v.mirrorY,
      tx.data,
    );
    refTplCache.set(v.id, built);
    return built;
  };

  const canonicalRef = getRefVariant(variants[0]);
  const refined: RefinedMatch[] = [];
  const searchRad = Math.max(2, Math.ceil(refStepFactor * 1.5));

  const searchLocalBest = (
    rv: TemplateVariant,
    approxX: number,
    approxY: number,
  ): { x: number; y: number; score: number } => {
    const maxRx = Math.max(0, refFullW - rv.w);
    const maxRy = Math.max(0, refFullH - rv.h);
    let bestRx = Math.max(0, Math.min(maxRx, approxX));
    let bestRy = Math.max(0, Math.min(maxRy, approxY));
    let bestScore = -1;
    for (let dy = -searchRad; dy <= searchRad; dy++) {
      const yy = Math.max(0, Math.min(maxRy, approxY + dy));
      for (let dx = -searchRad; dx <= searchRad; dx++) {
        const xx = Math.max(0, Math.min(maxRx, approxX + dx));
        const s = windowEnergyNcc(refFull, refTables, xx, yy, rv);
        if (s > bestScore) {
          bestScore = s;
          bestRx = xx;
          bestRy = yy;
        }
      }
    }
    return { x: bestRx, y: bestRy, score: bestScore };
  };

  const collectRefinedFromPeaks = (peaks: RawPeak[], scoreFloor: number) => {
    for (const pk of peaks) {
      let chosenRv = getRefVariant(pk.variant);
      const approxX = Math.round((pk.cx - pk.w * 0.5) * refStepFactor);
      const approxY = Math.round((pk.cy - pk.h * 0.5) * refStepFactor);
      let bestHit = searchLocalBest(chosenRv, approxX, approxY);

      const isVariant =
        chosenRv.rotationDeg !== 0 ||
        chosenRv.mirrorX ||
        chosenRv.mirrorY ||
        Math.abs(chosenRv.scale - 1) > 0.05;
      if (isVariant && !isSeparateTile) {
        const canonApproxX = Math.round(pk.cx * refStepFactor - canonicalRef.w * 0.5);
        const canonApproxY = Math.round(pk.cy * refStepFactor - canonicalRef.h * 0.5);
        const canonHit = searchLocalBest(canonicalRef, canonApproxX, canonApproxY);
        if (canonHit.score >= scoreFloor - 0.02 && bestHit.score < canonHit.score + 0.045) {
          chosenRv = canonicalRef;
          bestHit = canonHit;
        }
      }

      if (bestHit.score >= scoreFloor - 0.04) {
        const wPx = chosenRv.w / refineScale;
        const hPx = chosenRv.h / refineScale;
        const xPx = bestHit.x / refineScale;
        const yPx = bestHit.y / refineScale;
        const cxPx = xPx + wPx * 0.5;
        const cyPx = yPx + hPx * 0.5;
        const duplicateRefined = refined.some(
          (r) =>
            Math.abs(r.cxPx - cxPx) < Math.max(r.wPx, wPx) * 0.48 &&
            Math.abs(r.cyPx - cyPx) < Math.max(r.hPx, hPx) * 0.48,
        );
        if (!duplicateRefined) {
          refined.push({
            xPx,
            yPx,
            wPx,
            hPx,
            cxPx,
            cyPx,
            score: Math.min(1, bestHit.score),
            scale: chosenRv.scale,
            rotationDeg: chosenRv.rotationDeg,
            mirrorX: chosenRv.mirrorX,
            mirrorY: chosenRv.mirrorY,
            clipped: false,
            visibleFraction: 1,
            matched: true,
          });
        }
      }
    }
  };

  collectRefinedFromPeaks(keptCoarse, minScore);

  // Adaptive fallback for organic sheets whose rotated instances differ slightly in scale/curvature
  if (
    refined.length <= 1 &&
    (fullW > tplFullW * 1.45 || fullH > tplFullH * 1.45) &&
    options.scanOrientations !== false
  ) {
    const fallbackFloor = Math.max(0.46, minScore - 0.10);
    const extraScales = options.scanScales === false ? [1.0] : [0.85, 1.0, 1.15];
    const extraAngles = [0, 30, 45, 60, 90, 120, 135, 150, 180, 210, 225, 240, 270, 300, 315, 330];
    const extraPeaks: RawPeak[] = [];
    for (const sc of extraScales) {
      const sw = Math.max(6, Math.min(coarseFullW - 2, Math.round(baseTplW * sc)));
      const sh = Math.max(6, Math.min(coarseFullH - 2, Math.round(baseTplH * sc)));
      if (sw < 6 || sh < 6 || sw >= coarseFullW || sh >= coarseFullH) continue;
      const baseDown = blurInkMap3x3(
        downsampleInkMap(masterInkRaw, masterRaster.width, masterRaster.height, sw, sh),
        sw,
        sh,
      );
      for (const deg of extraAngles) {
        if (Math.abs(sc - 1) < 0.05 && deg % 30 === 0) continue; // already tested
        const tx = rotateTemplateBilinear(baseDown, sw, sh, deg, false, false);
        if (tx.w >= coarseFullW || tx.h >= coarseFullH) continue;
        const v = buildTemplateVariant(`fb-s${sc}-r${deg}`, tx.w, tx.h, sc, deg, false, false, tx.data);
        const maxX = coarseFullW - v.w;
        const maxY = coarseFullH - v.h;
        for (let y = 0; y <= maxY; y += 2) {
          for (let x = 0; x <= maxX; x += 2) {
            const s = windowEnergyNcc(coarseFull, tables, x, y, v);
            if (s >= fallbackFloor) {
              extraPeaks.push({
                cx: x + v.w * 0.5,
                cy: y + v.h * 0.5,
                w: v.w,
                h: v.h,
                score: s,
                variant: v,
              });
            }
          }
        }
      }
    }
    for (const pk of rawPeaks) {
      if (pk.score >= fallbackFloor) extraPeaks.push(pk);
    }
    extraPeaks.sort((a, b) => b.score - a.score);
    const keptExtra: RawPeak[] = [];
    for (const pk of extraPeaks) {
      const collides = keptExtra.some(
        (k) =>
          Math.abs(k.cx - pk.cx) < Math.max(pk.w, k.w) * 0.48 &&
          Math.abs(k.cy - pk.cy) < Math.max(pk.h, k.h) * 0.48,
      );
      if (!collides) keptExtra.push(pk);
    }
    collectRefinedFromPeaks(keptExtra, fallbackFloor);
  }

  // Ensure the exact user-selected master crop box is always included if it came from fullRaster
  if (options.masterCropNorm && !isSeparateTile) {
    const mCx = masterPixelRect.x + masterPixelRect.w * 0.5;
    const mCy = masterPixelRect.y + masterPixelRect.h * 0.5;
    const hasSeed = refined.some(
      (m) =>
        Math.abs(m.cxPx - mCx) < masterPixelRect.w * 0.35 &&
        Math.abs(m.cyPx - mCy) < masterPixelRect.h * 0.35,
    );
    if (!hasSeed) {
      refined.unshift({
        xPx: masterPixelRect.x,
        yPx: masterPixelRect.y,
        wPx: masterPixelRect.w,
        hPx: masterPixelRect.h,
        cxPx: mCx,
        cyPx: mCy,
        score: 1,
        scale: 1,
        rotationDeg: 0,
        mirrorX: false,
        mirrorY: false,
        clipped: false,
        visibleFraction: 1,
        matched: true,
      });
    }
  }

  // If separate tile found a dominant match scale, normalize masterSize to that scale
  let effectiveTplW = tplFullW;
  let effectiveTplH = tplFullH;
  if (isSeparateTile && refined.length > 0) {
    const domScale = medianOf(refined.map((r) => r.scale));
    if (Number.isFinite(domScale) && domScale > 0.1) {
      effectiveTplW = tplFullW * domScale;
      effectiveTplH = tplFullH * domScale;
      for (const r of refined) {
        r.scale = Number((r.scale / domScale).toFixed(3));
      }
    }
  }

  // Cluster rows & estimate pitch / overlap / row offset
  const sortedByY = [...refined].sort((a, b) => a.cyPx - b.cyPx);
  const rowClusters: RefinedMatch[][] = [];
  const rowTolY = effectiveTplH * 0.36;
  for (const m of sortedByY) {
    const existingRow = rowClusters.find((row) => Math.abs(row[0].cyPx - m.cyPx) <= rowTolY);
    if (existingRow) {
      existingRow.push(m);
    } else {
      rowClusters.push([m]);
    }
  }
  for (const row of rowClusters) {
    row.sort((a, b) => a.cxPx - b.cxPx);
  }

  const dxCandidates: number[] = [];
  for (const row of rowClusters) {
    for (let i = 1; i < row.length; i++) {
      const dx = row[i].cxPx - row[i - 1].cxPx;
      if (dx >= effectiveTplW * 0.35 && dx <= effectiveTplW * 2.5) {
        dxCandidates.push(dx);
      }
    }
  }
  const pitchXPx = dxCandidates.length > 0 ? medianOf(dxCandidates) : effectiveTplW;

  const rowMeanYs = rowClusters.map((row) => medianOf(row.map((r) => r.cyPx)));
  const dyCandidates: number[] = [];
  for (let i = 1; i < rowMeanYs.length; i++) {
    const dy = rowMeanYs[i] - rowMeanYs[i - 1];
    if (dy >= effectiveTplH * 0.35 && dy <= effectiveTplH * 2.5) {
      dyCandidates.push(dy);
    }
  }
  const pitchYPx = dyCandidates.length > 0 ? medianOf(dyCandidates) : effectiveTplH;

  // Compute row offset % (staggered brick detection)
  let rowOffsetPct = 0;
  if (rowClusters.length >= 2 && pitchXPx > 1) {
    const baseRowXs = rowClusters[0].map((r) => ((r.xPx % pitchXPx) + pitchXPx) % pitchXPx);
    const basePhase = medianOf(baseRowXs);
    const oddShifts: number[] = [];
    for (let rIdx = 1; rIdx < rowClusters.length; rIdx += 2) {
      for (const item of rowClusters[rIdx]) {
        const phase = ((item.xPx % pitchXPx) + pitchXPx) % pitchXPx;
        let diff = phase - basePhase;
        if (diff < 0) diff += pitchXPx;
        if (diff > pitchXPx * 0.14 && diff < pitchXPx * 0.86) {
          oddShifts.push((diff / pitchXPx) * 100);
        }
      }
    }
    if (oddShifts.length > 0) {
      const rawOffset = Math.round(medianOf(oddShifts));
      if (rawOffset < 8 || rawOffset > 92) rowOffsetPct = 0;
      else if (Math.abs(rawOffset - 50) <= 6) rowOffsetPct = 50;
      else if (Math.abs(rawOffset - 25) <= 4) rowOffsetPct = 25;
      else if (Math.abs(rawOffset - 33) <= 4) rowOffsetPct = 33;
      else if (Math.abs(rawOffset - 67) <= 4) rowOffsetPct = 67;
      else rowOffsetPct = rawOffset;
    }
  }

  // Probe boundary-clipped slots & missing/non-matching interior lattice slots
  const baseVariant = getRefVariant(variants[0]);
  const masterInkAvg =
    masterInkRaw.reduce((acc, v) => acc + v, 0) / Math.max(1, masterInkRaw.length);

  if (refined.length >= 2 && pitchXPx > 4 && pitchYPx > 4) {
    const existingMatched = [...refined];
    const minRowY = Math.min(...rowMeanYs);
    const maxRowY = Math.max(...rowMeanYs);
    const minRowX = Math.min(...existingMatched.map((m) => m.cxPx));
    const maxRowX = Math.max(...existingMatched.map((m) => m.cxPx));

    // Check 1 step beyond borders for partially clipped tiles + interior gaps for unmatched variants
    const probeYs: number[] = [...rowMeanYs];
    if (minRowY - pitchYPx > -effectiveTplH * 0.45 && minRowY - pitchYPx < effectiveTplH * 0.45) {
      probeYs.unshift(minRowY - pitchYPx);
    }
    if (
      maxRowY + pitchYPx < fullH + effectiveTplH * 0.45 &&
      maxRowY + pitchYPx > fullH - effectiveTplH * 0.45
    ) {
      probeYs.push(maxRowY + pitchYPx);
    }

    for (let rIdx = 0; rIdx < probeYs.length; rIdx++) {
      const cy = probeYs[rIdx];
      const rowMatches = existingMatched.filter((m) => Math.abs(m.cyPx - cy) <= rowTolY);
      const staggerShift =
        rowOffsetPct > 0 && rIdx % 2 === 1 ? (rowOffsetPct / 100) * pitchXPx : 0;
      const rowFirstX =
        rowMatches.length > 0
          ? Math.min(...rowMatches.map((m) => m.cxPx))
          : minRowX + staggerShift;
      const rowLastX =
        rowMatches.length > 0
          ? Math.max(...rowMatches.map((m) => m.cxPx))
          : maxRowX;
      const colSpan = Math.max(1, Math.round((rowLastX - rowFirstX) / pitchXPx) + 1);

      for (let cIdx = -1; cIdx <= colSpan; cIdx++) {
        const cx = rowFirstX + cIdx * pitchXPx;
        if (cIdx === -1 && cx + effectiveTplW * 0.45 <= 0) continue;
        if (cIdx === colSpan && cx - effectiveTplW * 0.45 >= fullW) continue;
        if (cx < -effectiveTplW * 0.4 || cx > fullW + effectiveTplW * 0.4) continue;
        if (cy < -effectiveTplH * 0.4 || cy > fullH + effectiveTplH * 0.4) continue;

        const alreadyCovered = refined.some(
          (m) =>
            Math.abs(m.cxPx - cx) < pitchXPx * 0.42 &&
            Math.abs(m.cyPx - cy) < pitchYPx * 0.42,
        );
        if (alreadyCovered) continue;

        const x0Px = cx - effectiveTplW * 0.5;
        const y0Px = cy - effectiveTplH * 0.5;
        const isOutside =
          x0Px < -2 ||
          y0Px < -2 ||
          x0Px + effectiveTplW > fullW + 2 ||
          y0Px + effectiveTplH > fullH + 2;

        if (isOutside) {
          const rx0 = Math.round(x0Px * refineScale);
          const ry0 = Math.round(y0Px * refineScale);
          const partial = partialClippedNcc(refFull, refFullW, refFullH, rx0, ry0, baseVariant);
          if (partial.score >= 0.6 && partial.visibleFraction >= 0.25) {
            refined.push({
              xPx: x0Px,
              yPx: y0Px,
              wPx: effectiveTplW,
              hPx: effectiveTplH,
              cxPx: cx,
              cyPx: cy,
              score: partial.score,
              scale: 1,
              rotationDeg: 0,
              mirrorX: false,
              mirrorY: false,
              clipped: true,
              visibleFraction: partial.visibleFraction,
              matched: true,
            });
          }
        } else if (
          cIdx >= 0 &&
          cIdx < colSpan &&
          cy >= minRowY - rowTolY &&
          cy <= maxRowY + rowTolY &&
          x0Px >= fullW * 0.02 &&
          y0Px >= fullH * 0.02 &&
          x0Px + effectiveTplW <= fullW * 0.98 &&
          y0Px + effectiveTplH <= fullH * 0.98
        ) {
          // Interior lattice slot missed: measure exclusive core ink ignoring all matched neighbors (+2px padding)
          const corePadX = effectiveTplW * 0.18;
          const corePadY = effectiveTplH * 0.18;
          const sx0 = Math.max(0, Math.round(x0Px + corePadX));
          const sy0 = Math.max(0, Math.round(y0Px + corePadY));
          const sx1 = Math.min(fullW, Math.round(x0Px + effectiveTplW - corePadX));
          const sy1 = Math.min(fullH, Math.round(y0Px + effectiveTplH - corePadY));
          let inkSum = 0;
          let inkCnt = 0;
          for (let yy = sy0; yy < sy1; yy += 2) {
            for (let xx = sx0; xx < sx1; xx += 2) {
              const insideMatched = refined.some(
                (m) =>
                  m.matched &&
                  xx >= m.xPx - 2 &&
                  xx <= m.xPx + m.wPx + 2 &&
                  yy >= m.yPx - 2 &&
                  yy <= m.yPx + m.hPx + 2,
              );
              if (insideMatched) continue;
              inkSum += fullInk[yy * fullW + xx];
              inkCnt++;
            }
          }
          const avgSlotInk = inkCnt > 0 ? inkSum / inkCnt : 0;
          if (inkCnt >= 16 && avgSlotInk >= masterInkAvg * 0.48 && avgSlotInk > 0.032) {
            refined.push({
              xPx: x0Px,
              yPx: y0Px,
              wPx: effectiveTplW,
              hPx: effectiveTplH,
              cxPx: cx,
              cyPx: cy,
              score: 0,
              scale: 1,
              rotationDeg: 0,
              mirrorX: false,
              mirrorY: false,
              clipped: false,
              visibleFraction: 1,
              matched: false,
            });
          }
        }
      }
    }
  }

  // Sort final matches in reading order (top-to-bottom, left-to-right) and assign row/col indices
  refined.sort((a, b) => a.cyPx - b.cyPx);
  const finalRowClusters: RefinedMatch[][] = [];
  for (const m of refined) {
    const r = finalRowClusters.find((row) => Math.abs(row[0].cyPx - m.cyPx) <= rowTolY);
    if (r) r.push(m);
    else finalRowClusters.push([m]);
  }
  for (const r of finalRowClusters) r.sort((a, b) => a.cxPx - b.cxPx);

  const overlapXPct =
    pitchXPx > 0 && pitchXPx < effectiveTplW ? ((effectiveTplW - pitchXPx) / effectiveTplW) * 100 : 0;
  const overlapYPct =
    pitchYPx > 0 && pitchYPx < effectiveTplH ? ((effectiveTplH - pitchYPx) / effectiveTplH) * 100 : 0;
  const overlapPct = Math.max(overlapXPct, overlapYPct);
  const overlapMm =
    overlapXPct >= overlapYPct
      ? Math.max(0, (effectiveTplW - pitchXPx) * mmPerPx)
      : Math.max(0, (effectiveTplH - pitchYPx) * mmPerPx);

  const seedCenter = options.masterCropNorm
    ? {
        cx: masterPixelRect.x + masterPixelRect.w * 0.5,
        cy: masterPixelRect.y + masterPixelRect.h * 0.5,
      }
    : null;

  const matches: RepeatMotifMatch[] = [];
  let seq = 1;
  let clippedCount = 0;
  let variantCount = 0;
  let unmatchedCount = 0;

  let mirrorAlternationXCount = 0;
  let mirrorAlternationYCount = 0;

  for (let rowIdx = 0; rowIdx < finalRowClusters.length; rowIdx++) {
    const row = finalRowClusters[rowIdx];
    for (let colIdx = 0; colIdx < row.length; colIdx++) {
      const m = row[colIdx];
      const isSeed =
        seedCenter !== null &&
        Math.hypot(m.cxPx - seedCenter.cx, m.cyPx - seedCenter.cy) < tplFullW * 0.25;

      let relation: MotifMatchRelation = 'translated';
      if (!m.matched) {
        relation = 'unmatched_variant';
        unmatchedCount++;
      } else if (m.clipped) {
        relation = 'partial_clipped';
        clippedCount++;
      } else if (Math.abs(m.scale - 1) > 0.08) {
        relation = 'scaled';
        variantCount++;
      } else if (m.mirrorX || m.mirrorY) {
        relation = 'mirrored';
        variantCount++;
        if (m.mirrorX && colIdx % 2 === 1) mirrorAlternationXCount++;
        if (m.mirrorY && rowIdx % 2 === 1) mirrorAlternationYCount++;
      } else if (m.rotationDeg !== 0) {
        relation = 'rotated';
        variantCount++;
      } else if (rowOffsetPct > 0 && rowIdx % 2 === 1) {
        relation = 'staggered';
      } else if (overlapPct > 1.5) {
        relation = 'overlapped';
      } else if (isSeed || (seq === 1 && !seedCenter)) {
        relation = 'exact';
      }

      matches.push({
        id: `motif-match-${seq++}`,
        tileRow: rowIdx,
        tileCol: colIdx,
        normRect: {
          x: m.xPx / fullW,
          y: m.yPx / fullH,
          w: m.wPx / fullW,
          h: m.hPx / fullH,
        },
        pixelRect: {
          x: Math.round(m.xPx),
          y: Math.round(m.yPx),
          w: Math.round(m.wPx),
          h: Math.round(m.hPx),
        },
        boundsMm: {
          x: Number((m.xPx * mmPerPx).toFixed(3)),
          y: Number((m.yPx * mmPerPx).toFixed(3)),
          width: Number((m.wPx * mmPerPx).toFixed(3)),
          height: Number((m.hPx * mmPerPx).toFixed(3)),
        },
        relation,
        score: Number(m.score.toFixed(3)),
        scaleX: m.scale,
        scaleY: m.scale,
        rotationDeg: m.rotationDeg,
        mirrorX: m.mirrorX,
        mirrorY: m.mirrorY,
        clipped: m.clipped,
        visibleFraction: Number(m.visibleFraction.toFixed(2)),
        matched: m.matched,
      });
    }
  }

  let mirrorMode: Exclude<MirrorAlternationMode, 'auto'> = 'none';
  if (mirrorAlternationXCount > 0 && mirrorAlternationYCount > 0) mirrorMode = 'quad';
  else if (mirrorAlternationXCount > 0) mirrorMode = 'alternate_x';
  else if (mirrorAlternationYCount > 0) mirrorMode = 'alternate_y';

  const cols = finalRowClusters.reduce((mx, r) => Math.max(mx, r.length), 1);
  const rows = Math.max(1, finalRowClusters.length);
  const matchedCount = matches.filter((m) => m.matched).length;

  const detectedAngles = Array.from(
    new Set(matches.filter((m) => m.matched).map((m) => Math.round(m.rotationDeg))),
  ).sort((a, b) => a - b);

  void sheetHeightMm;

  return {
    masterNormRect: options.masterCropNorm ? clampNormRect(options.masterCropNorm) : null,
    masterPixelRect,
    masterSizeMm: {
      width: Number((effectiveTplW * mmPerPx).toFixed(3)),
      height: Number((effectiveTplH * mmPerPx).toFixed(3)),
    },
    cols,
    rows,
    pitchXMm: Number((pitchXPx * mmPerPx).toFixed(3)),
    pitchYMm: Number((pitchYPx * mmPerPx).toFixed(3)),
    overlapXPct: Number(overlapXPct.toFixed(1)),
    overlapYPct: Number(overlapYPct.toFixed(1)),
    overlapPct: Number(overlapPct.toFixed(1)),
    overlapMm: Number(overlapMm.toFixed(3)),
    rowOffsetPct,
    mirrorMode,
    detectedAnglesDeg: detectedAngles,
    matchedCount,
    clippedCount,
    variantCount,
    unmatchedCount,
    matches,
  };
}

// ============================================================================
// Mathematical Frame Geometry Builder (Crisp Rect / Rounded Rect / Circle)
// ============================================================================

function buildRoundedRectContour(params: {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
  layer: CncLayerName;
  winding: 'ccw' | 'cw';
}): ContourEntity | null {
  const { id, x, y, w, h, layer, winding } = params;
  if (w <= 0.2 || h <= 0.2) return null;
  const r = Math.max(0, Math.min(params.r, w * 0.45, h * 0.45));

  if (r <= 0.05) {
    const pts: Point[] =
      winding === 'ccw'
        ? [
            { x, y },
            { x: x + w, y },
            { x: x + w, y: y + h },
            { x, y: y + h },
          ]
        : [
            { x, y },
            { x, y: y + h },
            { x: x + w, y: y + h },
            { x: x + w, y },
          ];
    return buildContourFromPoints({
      id,
      pts,
      closed: true,
      layer,
      winding,
      semantic: { role: layer === 'outer_perimeter' ? 'outer_boundary' : 'inner_pocket' },
    });
  }

  if (winding === 'cw') {
    const cwSegments: ContourSegment[] = [
      buildCircularArcSegment({
        from: { x: x + r, y },
        to: { x, y: y + r },
        r,
        largeArc: false,
        sweep: false,
        cx: x + r,
        cy: y + r,
      }),
      { kind: 'line', from: { x, y: y + r }, to: { x, y: y + h - r } },
      buildCircularArcSegment({
        from: { x, y: y + h - r },
        to: { x: x + r, y: y + h },
        r,
        largeArc: false,
        sweep: false,
        cx: x + r,
        cy: y + h - r,
      }),
      { kind: 'line', from: { x: x + r, y: y + h }, to: { x: x + w - r, y: y + h } },
      buildCircularArcSegment({
        from: { x: x + w - r, y: y + h },
        to: { x: x + w, y: y + h - r },
        r,
        largeArc: false,
        sweep: false,
        cx: x + w - r,
        cy: y + h - r,
      }),
      { kind: 'line', from: { x: x + w, y: y + h - r }, to: { x: x + w, y: y + r } },
      buildCircularArcSegment({
        from: { x: x + w, y: y + r },
        to: { x: x + w - r, y },
        r,
        largeArc: false,
        sweep: false,
        cx: x + w - r,
        cy: y + r,
      }),
      { kind: 'line', from: { x: x + w - r, y }, to: { x: x + r, y } },
    ];
    return {
      id,
      kind: 'contour',
      layer,
      closed: true,
      segments: cwSegments,
      winding: 'cw',
      semantic: { role: layer === 'outer_perimeter' ? 'outer_boundary' : 'inner_pocket' },
      manufacturing: {
        layer,
        operationType: layerToOperationType(layer),
        kerfSide: layer === 'outer_perimeter' ? 'outside' : 'inside',
      },
    };
  }

  const segments: ContourSegment[] = [
    { kind: 'line', from: { x: x + r, y }, to: { x: x + w - r, y } },
    buildCircularArcSegment({
      from: { x: x + w - r, y },
      to: { x: x + w, y: y + r },
      r,
      largeArc: false,
      sweep: true,
      cx: x + w - r,
      cy: y + r,
    }),
    { kind: 'line', from: { x: x + w, y: y + r }, to: { x: x + w, y: y + h - r } },
    buildCircularArcSegment({
      from: { x: x + w, y: y + h - r },
      to: { x: x + w - r, y: y + h },
      r,
      largeArc: false,
      sweep: true,
      cx: x + w - r,
      cy: y + h - r,
    }),
    { kind: 'line', from: { x: x + w - r, y: y + h }, to: { x: x + r, y: y + h } },
    buildCircularArcSegment({
      from: { x: x + r, y: y + h },
      to: { x, y: y + h - r },
      r,
      largeArc: false,
      sweep: true,
      cx: x + r,
      cy: y + h - r,
    }),
    { kind: 'line', from: { x, y: y + h - r }, to: { x, y: y + r } },
    buildCircularArcSegment({
      from: { x, y: y + r },
      to: { x: x + r, y },
      r,
      largeArc: false,
      sweep: true,
      cx: x + r,
      cy: y + r,
    }),
  ];

  return {
    id,
    kind: 'contour',
    layer,
    closed: true,
    segments,
    winding: 'ccw',
    semantic: { role: layer === 'outer_perimeter' ? 'outer_boundary' : 'inner_pocket' },
    manufacturing: {
      layer,
      operationType: layerToOperationType(layer),
      kerfSide: layer === 'outer_perimeter' ? 'outside' : 'inside',
    },
  };
}

export function buildFrameRegionEntities(
  spec: RegionCropSpec,
  sheetWidthMm: number,
  sheetHeightMm: number,
): PrimitiveGeometryEntity[] {
  const norm = clampNormRect(spec.cropNorm);
  const x = norm.x * sheetWidthMm;
  const y = norm.y * sheetHeightMm;
  const w = norm.w * sheetWidthMm;
  const h = norm.h * sheetHeightMm;
  const opts = spec.frameOptions ?? {
    shape: 'rounded_rect',
    cornerRadiusMm: Math.min(8, Math.min(w, h) * 0.1),
  };
  const layer = spec.layer ?? 'outer_perimeter';
  const entities: PrimitiveGeometryEntity[] = [];

  if (opts.shape === 'circle') {
    const cx = x + w * 0.5;
    const cy = y + h * 0.5;
    const r = Math.max(0.5, Math.min(w, h) * 0.5);
    entities.push({
      id: `frame-${spec.id}-outer`,
      kind: 'circle',
      layer,
      cx,
      cy,
      r,
      semantic: { role: layer === 'outer_perimeter' ? 'outer_boundary' : 'hole' },
      manufacturing: {
        layer,
        operationType: layerToOperationType(layer),
        kerfSide: layer === 'outer_perimeter' ? 'outside' : 'inside',
      },
    });
    if (opts.wallThicknessMm && opts.wallThicknessMm > 0.2 && opts.wallThicknessMm < r - 0.5) {
      entities.push({
        id: `frame-${spec.id}-inner`,
        kind: 'circle',
        layer: 'inner_pockets',
        cx,
        cy,
        r: r - opts.wallThicknessMm,
        semantic: { role: 'inner_pocket' },
        manufacturing: {
          layer: 'inner_pockets',
          operationType: 'cut_inner',
          kerfSide: 'inside',
        },
      });
    }
    return entities;
  }

  const r = opts.shape === 'rect' ? 0 : Math.max(0, opts.cornerRadiusMm ?? 4);
  const outer = buildRoundedRectContour({
    id: `frame-${spec.id}-outer`,
    x,
    y,
    w,
    h,
    r,
    layer,
    winding: 'ccw',
  });
  if (outer) entities.push(outer);

  if (
    opts.wallThicknessMm &&
    opts.wallThicknessMm > 0.2 &&
    opts.wallThicknessMm * 2 < Math.min(w, h) - 1
  ) {
    const t = opts.wallThicknessMm;
    const inner = buildRoundedRectContour({
      id: `frame-${spec.id}-inner`,
      x: x + t,
      y: y + t,
      w: w - t * 2,
      h: h - t * 2,
      r: Math.max(0, r - t),
      layer: 'inner_pockets',
      winding: 'cw',
    });
    if (inner) entities.push(inner);
  }

  if (opts.mountingHoles) {
    const holeDiam = Math.max(1.0, opts.holeDiameterMm ?? 5.0);
    const holeR = holeDiam * 0.5;
    const inset = Math.max(
      holeR + 2,
      Math.min(Math.min(w, h) * 0.25, opts.holeInsetMm ?? Math.max(8, holeDiam * 1.8)),
    );
    if (w > inset * 2 + holeDiam && h > inset * 2 + holeDiam) {
      const corners: Point[] = [
        { x: x + inset, y: y + inset },
        { x: x + w - inset, y: y + inset },
        { x: x + w - inset, y: y + h - inset },
        { x: x + inset, y: y + h - inset },
      ];
      corners.forEach((pt, idx) => {
        const hole: CircleEntity = {
          id: `frame-${spec.id}-hole-${idx + 1}`,
          kind: 'circle',
          layer: 'holes',
          cx: pt.x,
          cy: pt.y,
          r: holeR,
          semantic: { role: 'hole' },
          manufacturing: {
            layer: 'holes',
            operationType: 'cut_inner',
            kerfSide: 'inside',
          },
        };
        entities.push(hole);
      });
    }
  }

  return entities;
}

// ============================================================================
// Motif Normalization, Shared-Edge Deduplication & Assembly
// ============================================================================

function prefixEntityIds<T extends PrimitiveGeometryEntity>(
  ent: T,
  prefix: string,
): T {
  const newId = `${prefix}-${ent.id}`;
  if (ent.kind === 'compound_path' || ent.kind === 'glyph') {
    return {
      ...ent,
      id: newId,
      subpaths: ent.subpaths.map((sp, idx) => ({
        ...sp,
        id: `${newId}-sp${idx + 1}`,
        parentId: newId,
      })),
    };
  }
  return { ...ent, id: newId };
}

function normalizeEntitiesIntoLocalTile(
  entities: PrimitiveGeometryEntity[],
  srcX0: number,
  srcY0: number,
  motifId: string,
): PrimitiveGeometryEntity[] {
  return entities.map((ent, idx) => {
    const shifted = offsetPrimitiveEntity(ent, -srcX0, -srcY0, `${motifId}-p${idx + 1}`);
    return {
      ...shifted,
      semantic: { ...shifted.semantic, role: 'motif_master' },
    };
  });
}

function buildInstancesFromReportAndOverrides(params: {
  motifDef: MotifDefinition;
  report: RepeatMotifDetectionReport;
  overrides: RepeatMotifOverrides;
  sheetWidthMm: number;
  sheetHeightMm: number;
}): {
  instances: MotifInstanceRef[];
  effectiveCols: number;
  effectiveRows: number;
  effectivePitchXMm: number;
  effectivePitchYMm: number;
  effectiveOverlapPct: number;
  effectiveOverlapMm: number;
  effectiveRowOffsetPct: number;
  effectiveMirrorMode: Exclude<MirrorAlternationMode, 'auto'>;
  dedupedSharedEdges: number;
} {
  const { motifDef, report, overrides } = params;
  if (!overrides.groupEnabled) {
    return {
      instances: [],
      effectiveCols: report.cols,
      effectiveRows: report.rows,
      effectivePitchXMm: report.pitchXMm,
      effectivePitchYMm: report.pitchYMm,
      effectiveOverlapPct: report.overlapPct,
      effectiveOverlapMm: report.overlapMm,
      effectiveRowOffsetPct: report.rowOffsetPct,
      effectiveMirrorMode: report.mirrorMode,
      dedupedSharedEdges: 0,
    };
  }

  const tileW = Math.max(0.5, motifDef.widthMm || report.masterSizeMm.width);
  const tileH = Math.max(0.5, motifDef.heightMm || report.masterSizeMm.height);

  const hasExplicitGridOverrides =
    overrides.cols !== undefined ||
    overrides.rows !== undefined ||
    overrides.pitchXMm !== undefined ||
    overrides.pitchYMm !== undefined ||
    overrides.overlapPct !== undefined ||
    overrides.rowOffsetPct !== undefined ||
    (overrides.mirrorMode !== undefined && overrides.mirrorMode !== 'auto');

  let effectivePitchXMm = overrides.pitchXMm ?? report.pitchXMm;
  let effectivePitchYMm = overrides.pitchYMm ?? report.pitchYMm;
  if (overrides.overlapPct !== undefined) {
    const clampedOverlap = Math.max(0, Math.min(60, overrides.overlapPct));
    effectivePitchXMm = Number((tileW * (1 - clampedOverlap / 100)).toFixed(3));
    if (report.overlapYPct > 0) {
      effectivePitchYMm = Number((tileH * (1 - clampedOverlap / 100)).toFixed(3));
    }
  }

  const effectiveCols = Math.max(1, Math.min(40, Math.round(overrides.cols ?? report.cols)));
  const effectiveRows = Math.max(1, Math.min(40, Math.round(overrides.rows ?? report.rows)));
  const effectiveRowOffsetPct = Math.max(
    0,
    Math.min(100, overrides.rowOffsetPct ?? report.rowOffsetPct),
  );
  const effectiveMirrorMode: Exclude<MirrorAlternationMode, 'auto'> =
    overrides.mirrorMode && overrides.mirrorMode !== 'auto'
      ? overrides.mirrorMode
      : report.mirrorMode;

  const overlapXPct =
    effectivePitchXMm > 0 && effectivePitchXMm < tileW
      ? ((tileW - effectivePitchXMm) / tileW) * 100
      : 0;
  const overlapYPct =
    effectivePitchYMm > 0 && effectivePitchYMm < tileH
      ? ((tileH - effectivePitchYMm) / tileH) * 100
      : 0;
  const effectiveOverlapPct = Number(Math.max(overlapXPct, overlapYPct).toFixed(1));
  const effectiveOverlapMm = Number(
    (
      overlapXPct >= overlapYPct
        ? Math.max(0, tileW - effectivePitchXMm)
        : Math.max(0, tileH - effectivePitchYMm)
    ).toFixed(3),
  );

  const matchedSlots = report.matches.filter((m) => m.matched);
  const rawInstances: MotifInstanceRef[] = [];

  // Use detected positions when user hasn't forced grid overrides, gently snapping jitter onto clean lattice rows/stagger
  if (!hasExplicitGridOverrides && matchedSlots.length > 0) {
    const rowYMedians = new Map<number, number>();
    const rowIds = Array.from(new Set(matchedSlots.map((m) => m.tileRow)));
    for (const rid of rowIds) {
      const ys = matchedSlots.filter((m) => m.tileRow === rid).map((m) => m.boundsMm.y);
      if (ys.length > 0) rowYMedians.set(rid, medianOf(ys));
    }

    matchedSlots.forEach((m, idx) => {
      const mW = m.boundsMm.width;
      const mH = m.boundsMm.height;
      const sx = m.scaleX;
      const sy = m.scaleY;
      const rowMedY = rowYMedians.get(m.tileRow);
      const snappedTopY =
        rowMedY !== undefined && Math.abs(m.boundsMm.y - rowMedY) <= tileH * 0.03
          ? rowMedY
          : m.boundsMm.y;
      const cx = m.boundsMm.x + mW * 0.5;
      const cy = snappedTopY + mH * 0.5;

      // Compute origin translation taking mirror/rotation around center into account
      const rad = (m.rotationDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const fsx = sx * (m.mirrorX ? -1 : 1);
      const fsy = sy * (m.mirrorY ? -1 : 1);
      const localMidX = tileW * 0.5;
      const localMidY = tileH * 0.5;
      const rotMidX = cos * fsx * localMidX - sin * fsy * localMidY;
      const rotMidY = sin * fsx * localMidX + cos * fsy * localMidY;

      rawInstances.push({
        id: `motif-inst-${idx + 1}`,
        motifId: motifDef.id,
        layer: motifDef.layer,
        tileRow: m.tileRow,
        tileCol: m.tileCol,
        transform: {
          x: Number((cx - rotMidX).toFixed(3)),
          y: Number((cy - rotMidY).toFixed(3)),
          scaleX: sx,
          scaleY: sy,
          rotationDeg: m.rotationDeg,
          mirrorX: m.mirrorX,
          mirrorY: m.mirrorY,
        },
      });
    });
  } else {
    // Parametric grid synthesis anchored at top-left matched slot (or master crop)
    const originX =
      matchedSlots.length > 0
        ? Math.min(...matchedSlots.map((m) => m.boundsMm.x))
        : report.masterNormRect
          ? report.masterNormRect.x * params.sheetWidthMm
          : 10;
    const originY =
      matchedSlots.length > 0
        ? Math.min(...matchedSlots.map((m) => m.boundsMm.y))
        : report.masterNormRect
          ? report.masterNormRect.y * params.sheetHeightMm
          : 10;
    const safeOrigX = Number.isFinite(originX) ? originX : 10;
    const safeOrigY = Number.isFinite(originY) ? originY : 10;

    let seq = 1;
    for (let r = 0; r < effectiveRows; r++) {
      const staggerX = r % 2 === 1 ? (effectiveRowOffsetPct / 100) * effectivePitchXMm : 0;
      const flipY =
        (effectiveMirrorMode === 'alternate_y' || effectiveMirrorMode === 'quad') && r % 2 === 1;
      for (let c = 0; c < effectiveCols; c++) {
        const flipX =
          (effectiveMirrorMode === 'alternate_x' || effectiveMirrorMode === 'quad') && c % 2 === 1;
        const x = safeOrigX + c * effectivePitchXMm + staggerX + (flipX ? tileW : 0);
        const y = safeOrigY + r * effectivePitchYMm + (flipY ? tileH : 0);
        rawInstances.push({
          id: `motif-inst-${seq++}`,
          motifId: motifDef.id,
          layer: motifDef.layer,
          tileRow: r,
          tileCol: c,
          transform: {
            x: Number(x.toFixed(3)),
            y: Number(y.toFixed(3)),
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            mirrorX: flipX,
            mirrorY: flipY,
          },
        });
      }
    }
  }

  // Detect & deduplicate overlapping identical closed shapes or exact coincident world instances
  let dedupedSharedEdges = 0;
  const instances: MotifInstanceRef[] = [];
  const seenCenters: Array<{ x: number; y: number }> = [];
  for (const inst of rawInstances) {
    const cx = inst.transform.x + (inst.transform.mirrorX ? -tileW * 0.5 : tileW * 0.5);
    const cy = inst.transform.y + (inst.transform.mirrorY ? -tileH * 0.5 : tileH * 0.5);
    const duplicate = seenCenters.some((p) => Math.hypot(p.x - cx, p.y - cy) < Math.min(tileW, tileH) * 0.2);
    if (duplicate) {
      dedupedSharedEdges++;
      continue;
    }
    seenCenters.push({ x: cx, y: cy });
    instances.push(inst);
  }

  // Also count overlapping tile boundary pairs when overlap > 0 so shared boundary inspection is explicit
  if (overrides.dedupeSharedEdges !== false && (effectiveOverlapPct > 0.2 || instances.length > 1)) {
    const tol = Math.max(0.25, effectiveOverlapMm + 0.2);
    for (let i = 0; i < instances.length; i++) {
      for (let j = i + 1; j < instances.length; j++) {
        const a = instances[i].transform;
        const b = instances[j].transform;
        const dx = Math.abs(a.x - b.x);
        const dy = Math.abs(a.y - b.y);
        if (
          (dx <= tileW + 0.1 && dx >= tileW - tol && dy < tileH * 0.5) ||
          (dy <= tileH + 0.1 && dy >= tileH - tol && dx < tileW * 0.5)
        ) {
          dedupedSharedEdges++;
        }
      }
    }
  }

  return {
    instances,
    effectiveCols,
    effectiveRows,
    effectivePitchXMm,
    effectivePitchYMm,
    effectiveOverlapPct,
    effectiveOverlapMm,
    effectiveRowOffsetPct,
    effectiveMirrorMode,
    dedupedSharedEdges,
  };
}

function deduplicateWorldOpenSegments(
  primitives: PrimitiveGeometryEntity[],
  tolMm = 0.08,
): { entities: PrimitiveGeometryEntity[]; removedCount: number } {
  const seenOpenLines: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const out: PrimitiveGeometryEntity[] = [];
  let removedCount = 0;

  const sameSeg = (
    a: { x1: number; y1: number; x2: number; y2: number },
    b: { x1: number; y1: number; x2: number; y2: number },
  ) =>
    (Math.hypot(a.x1 - b.x1, a.y1 - b.y1) <= tolMm &&
      Math.hypot(a.x2 - b.x2, a.y2 - b.y2) <= tolMm) ||
    (Math.hypot(a.x1 - b.x2, a.y1 - b.y2) <= tolMm &&
      Math.hypot(a.x2 - b.x1, a.y2 - b.y1) <= tolMm);

  for (const ent of primitives) {
    if (ent.kind === 'line') {
      const seg = { x1: ent.from.x, y1: ent.from.y, x2: ent.to.x, y2: ent.to.y };
      if (seenOpenLines.some((s) => sameSeg(s, seg))) {
        removedCount++;
        continue;
      }
      seenOpenLines.push(seg);
    } else if (ent.kind === 'contour' && !ent.closed && ent.segments.length === 1 && ent.segments[0].kind === 'line') {
      const l = ent.segments[0];
      const seg = { x1: l.from.x, y1: l.from.y, x2: l.to.x, y2: l.to.y };
      if (seenOpenLines.some((s) => sameSeg(s, seg))) {
        removedCount++;
        continue;
      }
      seenOpenLines.push(seg);
    }
    out.push(ent);
  }
  return { entities: out, removedCount };
}

// ============================================================================
// High-Level Worker / Engine Entrypoint: Assemble Decomposed VectorResult
// ============================================================================

export interface DecomposeAssembleParams {
  source: RasterBuffer;
  targetWidthMm: number;
  mode: EngineMode;
  vectorizeOptions?: VectorizeOptions;
  decompositionMode: 'repeat_motif' | 'crop_regions';
  repeatConfig?: {
    masterCropNorm?: NormalizedRect | null;
    masterPolygonNorm?: Point[] | null;
    separateTileRaster?: RasterBuffer | null;
    cachedDetection?: RepeatMotifDetectionReport | null;
    overrides: RepeatMotifOverrides;
  };
  cropRegions?: RegionCropSpec[];
  includeOuterBorderFromFull?: boolean;
}

export interface DecomposeAssembleOutput {
  result: CncVectorResult;
  detectionReport: RepeatMotifDetectionReport | null;
}

function buildSyntheticPreprocessStub(
  raster: RasterBuffer,
  options: VectorizeOptions = {},
): CncPreprocessResult {
  const diag = computeSourceQualityDiagnostic(raster, {
    metadataOverride: options.sourceMetadata,
    resamplingUsed: false,
    resamplingFactor: 1,
    sharpening: false,
    sharpeningAmount: 0,
    smoothing: false,
    smoothingRadiusPx: 0,
    shadingNormalized: false,
    polarityInverted: false,
  });
  return {
    binaryMask: new Uint8Array(0),
    edt: new Float32Array(0),
    inkField: new Float32Array(0),
    smoothedRgb: null,
    isColorImage: false,
    shadingNormalized: false,
    isoLevel: 0.5,
    width: raster.width,
    height: raster.height,
    originalWidth: raster.width,
    originalHeight: raster.height,
    upscaleFactor: 1,
    otsuThreshold: 128,
    smoothingRadiusPx: 0.5,
    sourceDiagnostic: diag,
  };
}

/**
 * Masks out matched motif instances from a cloned working raster using the master motif's
 * foreground ink footprint so outer frames, corner flourishes, and non-repeating geometry
 * around the grid remain completely intact without double-tracing the matched tiles.
 */
function maskMatchedInstancesFromRemainderRaster(params: {
  source: RasterBuffer;
  masterTile: RasterBuffer;
  originOffsetPx: { x: number; y: number };
  matches: RepeatMotifMatch[];
  mmPerPx: number;
  inverted?: boolean;
}): RasterBuffer {
  const { source, masterTile, originOffsetPx, matches, mmPerPx } = params;
  const out = new Uint8ClampedArray(source.data);
  const sw = source.width;
  const sh = source.height;
  const mw = masterTile.width;
  const mh = masterTile.height;
  const fullInverted = params.inverted ?? detectRasterPolarity(source);
  const bgVal = fullInverted ? 0 : 255;
  const tileInk = computeInkMap(masterTile, fullInverted);

  // Build foreground pixel list of master tile (relative to tile center)
  const fgOffsets: Array<{ dx: number; dy: number }> = [];
  const halfW = (mw - originOffsetPx.x * 2) * 0.5;
  const halfH = (mh - originOffsetPx.y * 2) * 0.5;
  for (let y = 0; y < mh; y++) {
    for (let x = 0; x < mw; x++) {
      if (tileInk[y * mw + x] > 0.14) {
        fgOffsets.push({
          dx: x - originOffsetPx.x - halfW,
          dy: y - originOffsetPx.y - halfH,
        });
      }
    }
  }

  for (const m of matches) {
    if (!m.matched) continue;
    const rad = (m.rotationDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const sx = (m.mirrorX ? -1 : 1) * m.scaleX;
    const sy = (m.mirrorY ? -1 : 1) * m.scaleY;
    const cxPx = (m.boundsMm.x + m.boundsMm.width * 0.5) / Math.max(1e-6, mmPerPx);
    const cyPx = (m.boundsMm.y + m.boundsMm.height * 0.5) / Math.max(1e-6, mmPerPx);

    for (const pt of fgOffsets) {
      const lx = pt.dx * sx;
      const ly = pt.dy * sy;
      const wx = Math.round(cxPx + cos * lx - sin * ly);
      const wy = Math.round(cyPx + sin * lx + cos * ly);
      for (let oy = -2; oy <= 2; oy++) {
        const py = wy + oy;
        if (py < 0 || py >= sh) continue;
        for (let ox = -2; ox <= 2; ox++) {
          const px = wx + ox;
          if (px < 0 || px >= sw) continue;
          const di = (py * sw + px) * 4;
          out[di] = bgVal;
          out[di + 1] = bgVal;
          out[di + 2] = bgVal;
          out[di + 3] = 255;
        }
      }
    }
  }

  return { width: sw, height: sh, data: out };
}

/**
 * Traces isolated high-clarity crops/tiles and assembles everything into a unified
 * millimeter `VectorDocument` + `CncVectorResult` with canonical `MotifDefinition` +
 * `MotifInstanceRef[]`, mathematical frames, and `TextRegionHook[]` metadata.
 */
export function assembleDecomposedVectorResult(
  params: DecomposeAssembleParams,
): DecomposeAssembleOutput {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const opts: VectorizeOptions = {
    preserveNativeResolution: true,
    _skipDualView: true,
    ...params.vectorizeOptions,
  };
  const safeWidthMm = Math.max(5, params.targetWidthMm);
  const normalizedFull =
    opts.maxWorkingPx && opts.maxWorkingPx > 0
      ? normalizeWorkingRaster(params.source, opts.maxWorkingPx)
      : { working: params.source, downsampled: false, scaleFactor: 1 };
  const workingSource = normalizedFull.working;
  const mmPerPx = safeWidthMm / Math.max(1, params.source.width);
  const workingMmPerPx = safeWidthMm / Math.max(1, workingSource.width);
  const sheetHeightMm = Number((params.source.height * mmPerPx).toFixed(3));
  const kerfMm = Math.max(0.05, opts.kerfMm ?? 0.2);
  const minBridgeMm = Math.max(0.1, opts.minBridgeMm ?? 1.0);
  const minHoleMm = Math.max(0.1, opts.minHoleMm ?? 0.8);

  const standaloneEntities: GeometryEntity[] = [];
  const motifDefinitions: MotifDefinition[] = [];
  const motifInstances: MotifInstanceRef[] = [];
  const textRegions: TextRegionHook[] = [];
  let detectionReport: RepeatMotifDetectionReport | null = null;
  let resolvedMode: ResolvedMode = 'polygonal_fretwork';
  let summary: DecompositionSummary = {
    mode: params.decompositionMode,
    motifCount: 0,
    instanceCount: 0,
  };

  if (params.decompositionMode === 'repeat_motif' && params.repeatConfig) {
    const rc = params.repeatConfig;
    const cropPad = 6;
    let tileBuffer: RasterBuffer;
    let originOffsetXMm = 0;
    let originOffsetYMm = 0;
    let originOffsetPx = { x: 0, y: 0 };
    let tileWidthMmForTrace = safeWidthMm * 0.25;
    let tileSizeW = 10;
    let tileSizeH = 10;

    const workingInverted = detectRasterPolarity(workingSource);
    const bgPadVal = workingInverted ? 0 : 255;

    if (rc.separateTileRaster) {
      tileBuffer = isolateForegroundCrop(rc.separateTileRaster, { padPx: 0 });
      const report =
        rc.cachedDetection ??
        detectRepeatMotifInstances(workingSource, tileBuffer, safeWidthMm, {
          masterCropNorm: rc.masterCropNorm ?? null,
          isSeparateTile: true,
        });
      detectionReport = report;
      tileSizeW = report.masterSizeMm.width;
      tileSizeH = report.masterSizeMm.height;
      tileWidthMmForTrace = tileSizeW;
    } else {
      const cropNorm = clampNormRect(
        rc.masterCropNorm ?? { x: 0.08, y: 0.08, w: 0.24, h: 0.24 },
      );
      const paddedTraceCrop = cropRasterBuffer(workingSource, cropNorm, cropPad, bgPadVal);
      const localPoly =
        rc.masterPolygonNorm && rc.masterPolygonNorm.length >= 3
          ? rc.masterPolygonNorm.map((p) => ({
              x: p.x * workingSource.width - paddedTraceCrop.pixelRect.x + cropPad,
              y: p.y * workingSource.height - paddedTraceCrop.pixelRect.y + cropPad,
            }))
          : null;
      tileBuffer = isolateForegroundCrop(paddedTraceCrop.cropped, {
        localPolygon: localPoly,
        padPx: cropPad,
        inverted: workingInverted,
      });
      const exactDetectCrop = cropRasterBuffer(
        tileBuffer,
        {
          x: cropPad / tileBuffer.width,
          y: cropPad / tileBuffer.height,
          w: paddedTraceCrop.pixelRect.w / tileBuffer.width,
          h: paddedTraceCrop.pixelRect.h / tileBuffer.height,
        },
        0,
        bgPadVal,
      );
      const report =
        rc.cachedDetection ??
        detectRepeatMotifInstances(workingSource, exactDetectCrop.cropped, safeWidthMm, {
          masterCropNorm: cropNorm,
        });
      detectionReport = report;
      tileWidthMmForTrace = tileBuffer.width * workingMmPerPx;
      originOffsetXMm = cropPad * workingMmPerPx;
      originOffsetYMm = cropPad * workingMmPerPx;
      originOffsetPx = { x: cropPad, y: cropPad };
      tileSizeW = paddedTraceCrop.pixelRect.w * workingMmPerPx;
      tileSizeH = paddedTraceCrop.pixelRect.h * workingMmPerPx;
    }

    const tracedMaster = vectorizeCncRaster(tileBuffer, tileWidthMmForTrace, params.mode, undefined, {
      ...opts,
      maxWorkingPx: undefined,
      autoGridSnap: false,
      normalizeRepeatedShapes: false,
      _skipDualView: true,
    });
    resolvedMode = tracedMaster.resolvedMode;

    const rawMasterPrims = tracedMaster.document
      ? resolveWorldPrimitives(tracedMaster.document)
      : [];
    // Guard against crop-box frame leakage on tight crops: never keep an artificial box hugging >=95% of crop border
    const masterPrims =
      !rc.separateTileRaster && rawMasterPrims.length > 1
        ? rawMasterPrims.filter((p) => {
            if (p.layer !== 'outer_perimeter') return true;
            const b = computePrimitiveBoundsMm(p);
            const bw = b.maxX - b.minX;
            const bh = b.maxY - b.minY;
            const hugsCrop =
              b.minX <= originOffsetXMm + 0.35 &&
              b.minY <= originOffsetYMm + 0.35 &&
              bw >= tileSizeW * 0.955 &&
              bh >= tileSizeH * 0.955;
            return !hugsCrop;
          })
        : rawMasterPrims;

    const localDedup = deduplicateWorldOpenSegments(
      normalizeEntitiesIntoLocalTile(
        masterPrims.map((p, i) => prefixEntityIds(p, `tile-m-${i + 1}`)),
        originOffsetXMm,
        originOffsetYMm,
        'motif-master-1',
      ),
      0.1,
    );
    const localPrims = localDedup.entities;

    let maxLx = tileSizeW;
    let maxLy = tileSizeH;
    let minLx = 0;
    let minLy = 0;
    if (localPrims.length > 0) {
      let bMinX = Infinity;
      let bMinY = Infinity;
      let bMaxX = -Infinity;
      let bMaxY = -Infinity;
      for (const lp of localPrims) {
        const b = computePrimitiveBoundsMm(lp);
        if (b.minX < bMinX) bMinX = b.minX;
        if (b.minY < bMinY) bMinY = b.minY;
        if (b.maxX > bMaxX) bMaxX = b.maxX;
        if (b.maxY > bMaxY) bMaxY = b.maxY;
      }
      if (Number.isFinite(bMinX) && Number.isFinite(bMaxX)) {
        minLx = Math.min(0, bMinX);
        maxLx = Math.max(tileSizeW, bMaxX - minLx);
        minLy = Math.min(0, bMinY);
        maxLy = Math.max(tileSizeH, bMaxY - minLy);
      }
    }

    const primaryLayer: CncLayerName =
      localPrims.some((p) => p.layer === 'inner_pockets' || p.layer === 'holes')
        ? 'inner_pockets'
        : localPrims[0]?.layer ?? 'inner_pockets';

    const motifDef: MotifDefinition = {
      id: 'motif-master-1',
      name: 'Master Tile',
      layer: primaryLayer,
      origin: { x: 0, y: 0 },
      widthMm: Number(maxLx.toFixed(3)),
      heightMm: Number(maxLy.toFixed(3)),
      entities: localPrims,
    };

    const instAssembly = buildInstancesFromReportAndOverrides({
      motifDef,
      report: detectionReport,
      overrides: rc.overrides,
      sheetWidthMm: safeWidthMm,
      sheetHeightMm,
    });

    if (localPrims.length > 0 && instAssembly.instances.length > 0) {
      motifDefinitions.push(motifDef);
      motifInstances.push(...instAssembly.instances);
    }

    // Full-sheet preservation: mask matched tile ink footprints using true sheet polarity and filter masking specks
    if (rc.overrides.includeOuterBorder || params.includeOuterBorderFromFull) {
      const matchedForMask = detectionReport.matches.filter((m) => m.matched);
      const remainderRaster =
        matchedForMask.length > 0
          ? maskMatchedInstancesFromRemainderRaster({
              source: workingSource,
              masterTile: tileBuffer,
              originOffsetPx,
              matches: matchedForMask,
              mmPerPx: workingMmPerPx,
              inverted: workingInverted,
            })
          : workingSource;
      const remainderRes = vectorizeCncRaster(remainderRaster, safeWidthMm, params.mode, undefined, {
        ...opts,
        maxWorkingPx: undefined,
        contourFilter: 'all',
        autoGridSnap: false,
        normalizeRepeatedShapes: false,
        hollowStrokeDetection: false,
        _skipDualView: true,
      });
      if (remainderRes.document) {
        const remPrims = resolveWorldPrimitives(remainderRes.document);
        const keptRem: PrimitiveGeometryEntity[] = [];
        for (const fp of remPrims) {
          const b = computePrimitiveBoundsMm(fp);
          const bw = b.maxX - b.minX;
          const bh = b.maxY - b.minY;
          const cx = (b.minX + b.maxX) * 0.5;
          const cy = (b.minY + b.maxY) * 0.5;
          const insideMatchedMask = matchedForMask.some(
            (m) =>
              cx >= m.boundsMm.x - 1 &&
              cx <= m.boundsMm.x + m.boundsMm.width + 1 &&
              cy >= m.boundsMm.y - 1 &&
              cy <= m.boundsMm.y + m.boundsMm.height + 1,
          );
          if (insideMatchedMask && Math.max(bw, bh) < 2.2) {
            continue;
          }
          keptRem.push(prefixEntityIds(fp, 'sheet-rem'));
        }
        const remDedup = deduplicateWorldOpenSegments(keptRem, 0.14);
        standaloneEntities.push(...remDedup.entities);
      }
    }

    // Deduplicate overlapping open-line segments across world geometry if tiles overlap / share edges
    let extraRemoved = localDedup.removedCount;
    if (rc.overrides.dedupeSharedEdges !== false && instAssembly.effectiveOverlapPct > 0.2) {
      const tempDoc = buildVectorDocument({
        widthMm: safeWidthMm,
        heightMm: sheetHeightMm,
        entities: standaloneEntities,
        motifDefinitions,
        motifInstances,
      });
      const resolved = resolveWorldPrimitives(tempDoc);
      const dedup = deduplicateWorldOpenSegments(resolved, 0.14);
      extraRemoved += dedup.removedCount;
    }

    summary = {
      mode: 'repeat_motif',
      motifCount: motifDefinitions.length,
      instanceCount: motifInstances.length,
      cols: instAssembly.effectiveCols,
      rows: instAssembly.effectiveRows,
      pitchXMm: instAssembly.effectivePitchXMm,
      pitchYMm: instAssembly.effectivePitchYMm,
      overlapPct: instAssembly.effectiveOverlapPct,
      overlapMm: instAssembly.effectiveOverlapMm,
      rowOffsetPct: instAssembly.effectiveRowOffsetPct,
      mirrorMode: instAssembly.effectiveMirrorMode,
      clippedCount: detectionReport.clippedCount,
      variantCount: detectionReport.variantCount,
      dedupedSharedEdges: instAssembly.dedupedSharedEdges + extraRemoved,
    };
  } else {
    // Pillar B: Multi-Region Crop & Independent Component Assembly
    const regions = (params.cropRegions ?? []).filter((r) => r.enabled);
    let frameCount = 0;
    let artworkSeq = 1;

    for (const reg of regions) {
      if (reg.role === 'frame') {
        const framePrims = buildFrameRegionEntities(reg, safeWidthMm, sheetHeightMm);
        standaloneEntities.push(...framePrims);
        frameCount++;
      } else if (reg.role === 'text') {
        const norm = clampNormRect(reg.cropNorm);
        const bx = Number((norm.x * safeWidthMm).toFixed(3));
        const by = Number((norm.y * sheetHeightMm).toFixed(3));
        const bw = Number((norm.w * safeWidthMm).toFixed(3));
        const bh = Number((norm.h * sheetHeightMm).toFixed(3));
        const label = reg.textOptions?.label?.trim() || reg.label || `Text ${textRegions.length + 1}`;
        const tOpts = reg.textOptions;

        if (tOpts?.applied) {
          const fontId: VectorFontId = tOpts.fontId ?? 'stencil_gothic';
          const fitBox = tOpts.fitToBox !== false;
          const requestedH = Math.max(4, tOpts.fontSizeMm ?? bh * 0.72);
          const layer: CncLayerName = reg.layer ?? 'inner_pockets';
          const probe = buildVectorTextEntities({
            text: label,
            fontId,
            xMm: bx,
            yMm: by,
            fontSizeMm: requestedH,
            letterSpacingPct: tOpts.letterSpacingPct ?? 0,
            align: tOpts.align ?? 'center',
            boxWidthMm: bw,
            bridged: tOpts.bridged,
            bridgeWidthMm: tOpts.bridgeWidthMm ?? minBridgeMm,
            layer,
            idPrefix: `vtxt-${reg.id}`,
          });

          let finalSize = requestedH;
          if (fitBox && probe.measuredWidthMm > bw * 0.96 && probe.measuredWidthMm > 1) {
            finalSize = Math.max(4, requestedH * ((bw * 0.94) / probe.measuredWidthMm));
          }
          if (fitBox && finalSize > bh * 0.92) {
            finalSize = Math.max(4, bh * 0.86);
          }

          const yCentered = by + Math.max(0, (bh - finalSize) * 0.5);
          const built =
            Math.abs(finalSize - requestedH) > 0.1 || Math.abs(yCentered - by) > 0.05
              ? buildVectorTextEntities({
                  text: label,
                  fontId,
                  xMm: bx,
                  yMm: yCentered,
                  fontSizeMm: finalSize,
                  letterSpacingPct: tOpts.letterSpacingPct ?? 0,
                  align: tOpts.align ?? 'center',
                  boxWidthMm: bw,
                  bridged: tOpts.bridged,
                  bridgeWidthMm: tOpts.bridgeWidthMm ?? minBridgeMm,
                  layer,
                  idPrefix: `vtxt-${reg.id}`,
                })
              : probe;

          standaloneEntities.push(...built.entities);
          textRegions.push({
            id: `txt-${reg.id}`,
            label,
            boundsMm: { x: bx, y: by, width: bw, height: bh },
            boundsNorm: norm,
            recognizedHint: tOpts.hint ?? tOpts.ocrProposedText,
            layer,
            status: 'linked',
          });
        } else {
          textRegions.push({
            id: `txt-${reg.id}`,
            label,
            boundsMm: { x: bx, y: by, width: bw, height: bh },
            boundsNorm: norm,
            recognizedHint: tOpts?.hint,
            layer: reg.layer ?? 'centerlines_score',
            status: 'pending_phase3',
          });
        }
      } else {
        // Artwork / Motif crop traced with full inner & outer contour fidelity (no double-wall/hull collapse)
        const padPx = 8;
        const cropped = cropRasterBuffer(params.source, reg.cropNorm, padPx);
        const cropNormResult = normalizeWorkingRaster(cropped.cropped, 1200);
        const cropTraceSrc = cropNormResult.working;
        const cropWmm = cropped.cropped.width * mmPerPx;
        const offsetX = (cropped.pixelRect.x - padPx) * mmPerPx;
        const offsetY = (cropped.pixelRect.y - padPx) * mmPerPx;

        const traced = vectorizeCncRaster(cropTraceSrc, cropWmm, params.mode, undefined, {
          ...opts,
          maxWorkingPx: undefined,
          hollowStrokeDetection: false,
          autoGridSnap: false,
          normalizeRepeatedShapes: false,
          contourFilter: 'all',
          minAreaPx2: opts.minAreaPx2 ?? 4,
          _skipDualView: true,
        });
        resolvedMode = traced.resolvedMode;
        if (traced.document) {
          const prims = resolveWorldPrimitives(traced.document);
          for (let i = 0; i < prims.length; i++) {
            const shifted = offsetPrimitiveEntity(
              prefixEntityIds(prims[i], `reg${artworkSeq}-${i + 1}`),
              offsetX,
              offsetY,
            );
            const targetLayer = reg.layer ?? shifted.layer;
            standaloneEntities.push({
              ...shifted,
              layer: targetLayer,
              manufacturing: {
                ...shifted.manufacturing,
                layer: targetLayer,
                operationType: layerToOperationType(targetLayer),
              },
            });
          }
        }
        artworkSeq++;
      }
    }

    summary = {
      mode: 'crop_regions',
      motifCount: 0,
      instanceCount: 0,
      regionCount: regions.length,
      frameCount,
      textRegionCount: textRegions.length,
    };
  }

  const document = buildVectorDocument({
    widthMm: Number(safeWidthMm.toFixed(3)),
    heightMm: sheetHeightMm,
    decimals: 3,
    solidContour: false,
    entities: standaloneEntities,
    motifDefinitions: motifDefinitions.length > 0 ? motifDefinitions : undefined,
    motifInstances: motifInstances.length > 0 ? motifInstances : undefined,
    metadata: {
      resolvedMode,
      isLineArt: true,
      sourceKind: 'raster',
      textRegions: textRegions.length > 0 ? textRegions : undefined,
      decompositionSummary: summary,
    },
  });

  const validation = validateCamManufacturabilityFromDocument({
    document,
    kerfMm,
    minBridgeMm,
    minHoleMm,
    isFilledGraphicMode: false,
  });

  const counts = countDocumentPrimitives(document);
  const svg = serializeVectorDocumentToSvg(document);
  const preprocessed = buildSyntheticPreprocessStub(params.source, opts);
  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const svgBytes =
    typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(svg).length : svg.length;

  const result: CncVectorResult = {
    svg,
    document,
    widthMm: Number(safeWidthMm.toFixed(3)),
    heightMm: sheetHeightMm,
    pixelWidth: params.source.width,
    pixelHeight: params.source.height,
    originalWidth: params.source.width,
    originalHeight: params.source.height,
    upscaleFactor: 1,
    requestedMode: params.mode,
    resolvedMode,
    outerCount: counts.outerCount,
    holeCount: counts.holeCount,
    featureCount: counts.featureCount,
    centerlineCount: counts.centerlineCount,
    lineCount: counts.lineCount,
    circleCount: counts.circleCount,
    arcCount: counts.arcCount,
    bezierCount: counts.bezierCount,
    dedupedSegments: summary.dedupedSharedEdges ?? 0,
    filteredNoiseCount: 0,
    paletteColors: ['#111111'],
    otsuThreshold: 128,
    smoothingRadiusPx: 0.5,
    minAreaPx2: 4,
    symmetryMode: 'none',
    tileRepeatApplied: motifInstances.length > 0,
    autoGridDetected:
      summary.cols && summary.rows
        ? {
            cols: summary.cols,
            rows: summary.rows,
            dxMm: summary.pitchXMm ?? 0,
            dyMm: summary.pitchYMm ?? 0,
          }
        : null,
    validation,
    svgBytes,
    elapsedMs: Number(Math.max(0.2, t1 - t0).toFixed(2)),
    preprocessed,
    isLineArt: true,
    hollowTextDetected: false,
    perimeterAreaRatio: 20,
    estimatedStrokeWidthMm: 0.8,
    centerlineSvg: null,
    contourSvg: null,
    centerlineDocument: null,
    contourDocument: null,
    dualView: null,
    sourceDiagnostic: preprocessed.sourceDiagnostic,
    sourceKind: 'raster',
    decompositionSummary: summary,
    textRegions: textRegions.length > 0 ? textRegions : undefined,
  };

  return { result, detectionReport };
}
