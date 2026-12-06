import { cropRasterBuffer, NormalizedRect } from './rasterDecomposition';
import { RasterBuffer } from './types';
import {
  analyzeTextFabricationSafety,
  renderGlyphTemplate12x16,
  renderTextPreviewSvg,
  TextFabricationSafetyReport,
  VECTOR_FONT_CATALOG,
  VectorFontId,
} from './vectorFonts';

export interface FontMatchCandidateCard {
  fontId: VectorFontId;
  name: string;
  styleTag: string;
  confidencePct: number;
  metalSafe: boolean;
  singleLine: boolean;
  islandCount: number;
  dropoutChars: string[];
  safetySummary: string;
  previewSvg: string;
}

export interface TextRegionOcrReport {
  proposedText: string;
  confidencePct: number;
  estimatedHeightMm: number;
  estimatedRotationDeg: number;
  measuredAspectRatio: number;
  measuredStrokeRatio: number;
  detectedGlyphCount: number;
  cropWidthPx: number;
  cropHeightPx: number;
  elapsedMs: number;
  hollowDetected?: boolean;
  sourceHasStencilGaps?: boolean;
  fontVisualScores?: Partial<Record<VectorFontId, number>>;
  candidates: FontMatchCandidateCard[];
  cropPreviewDataUrl: string | null;
}

const OCR_CHARSET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-/.' as const;
const LOWER_SHORT_SET = new Set('acemnorsuvwxz'.split(''));
const LOWER_DESC_SET = new Set('gpqy'.split(''));

interface OcrTemplateEntry {
  ch: string;
  vec: Float32Array;
  mean: number;
  norm: number;
  aspect: number;
  isLower: boolean;
  isLowerShort: boolean;
  isLowerDesc: boolean;
}

let cachedTemplates: OcrTemplateEntry[] | null = null;

function tightenTemplateTo12x16(raw: Float32Array): Float32Array {
  const W = 12;
  const H = 16;
  let x0 = W - 1;
  let x1 = 0;
  let y0 = H - 1;
  let y1 = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (raw[y * W + x] > 0.14) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 <= x0 || y1 <= y0) return raw;
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  const out = new Float32Array(W * H);
  for (let py = 0; py < H; py++) {
    const sy = y0 + ((py + 0.5) / H) * bh;
    const iy = Math.max(y0, Math.min(y1, Math.floor(sy)));
    for (let px = 0; px < W; px++) {
      const sx = x0 + ((px + 0.5) / W) * bw;
      const ix = Math.max(x0, Math.min(x1, Math.floor(sx)));
      out[py * W + px] = raw[iy * W + ix];
    }
  }
  return out;
}

function getOcrTemplates(): OcrTemplateEntry[] {
  if (cachedTemplates) return cachedTemplates;
  const list: OcrTemplateEntry[] = [];

  for (const ch of OCR_CHARSET) {
    const tDin = renderGlyphTemplate12x16(ch, 'din_mittelschrift');
    const tSten = renderGlyphTemplate12x16(ch, 'stencil_gothic');
    const blended = new Float32Array(tDin.length);
    for (let i = 0; i < blended.length; i++) {
      blended[i] = tDin[i] * 0.65 + tSten[i] * 0.35;
    }
    const vec = tightenTemplateTo12x16(blended);
    let sum = 0;
    for (let i = 0; i < vec.length; i++) sum += vec[i];
    const mean = sum / vec.length;
    let sq = 0;
    for (let i = 0; i < vec.length; i++) {
      const d = vec[i] - mean;
      sq += d * d;
    }
    const norm = Math.sqrt(Math.max(1e-6, sq));
    const isLower = ch >= 'a' && ch <= 'z';
    const isLowerShort = LOWER_SHORT_SET.has(ch);
    const isLowerDesc = LOWER_DESC_SET.has(ch);
    const baseAspect =
      ch === 'I' || ch === '1' || ch === 'i' || ch === 'l' || ch === 'j'
        ? 0.36
        : ch === 'M' || ch === 'W' || ch === 'm' || ch === 'w'
          ? 0.96
          : ch === '-' || ch === '.'
            ? 0.5
            : isLowerShort
              ? 0.88
              : 0.72;
    list.push({
      ch,
      vec,
      mean,
      norm,
      aspect: baseAspect,
      isLower,
      isLowerShort,
      isLowerDesc,
    });
  }
  cachedTemplates = list;
  return list;
}

/**
 * Extracts normalized foreground ink AND detects hollow double-walled outline glyphs via
 * alternating topological BFS waves from a 1px virtual background ring:
 * - wave 0 = outside background
 * - wave 1 = outer outline wall (fg)
 * - wave 2 = depth-1 enclosed pocket (body of hollow stroke, OR counter of solid 'O')
 * - wave 3 = inner counter wall (fg)
 * - wave 4 = depth-2 counter hole inside hollow stroke (e.g. hollow O/D/A/e/0/8/9!)
 * When hollow double-walled outlines are detected, fills wave 2 (keeping wave 4 open)
 * so 12x16 solid-glyph template matching recognizes outlined typography cleanly.
 */
function extractCropInkGrid(raster: RasterBuffer): {
  ink: Float32Array;
  width: number;
  height: number;
  hollowDetected: boolean;
  hasEnclosedCounters: boolean;
} {
  const { width, height, data } = raster;
  const n = width * height;
  const lum = new Float32Array(n);
  let borderSum = 0;
  let borderCount = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const idx = i * 4;
      const a = data[idx + 3] / 255;
      const l = (0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2]) / 255;
      const v = 1 * (1 - a) + l * a;
      lum[i] = v;
      if (x === 0 || x === width - 1 || y === 0 || y === height - 1) {
        borderSum += v;
        borderCount++;
      }
    }
  }

  const inverted = borderCount > 0 && borderSum / borderCount < 0.45;
  const ink = new Float32Array(n);
  let maxInk = 0;
  for (let i = 0; i < n; i++) {
    const val = inverted ? lum[i] : 1 - lum[i];
    ink[i] = val > 0.16 ? val : 0;
    if (ink[i] > maxInk) maxInk = ink[i];
  }
  if (maxInk > 0.05 && maxInk < 0.95) {
    const inv = 1 / maxInk;
    for (let i = 0; i < n; i++) {
      ink[i] = Math.min(1, ink[i] * inv);
    }
  }

  // Padded topological wave BFS (width+2 x height+2) so outside ring always reaches border pixels
  const pw = width + 2;
  const ph = height + 2;
  const pn = pw * ph;
  const fgPad = new Uint8Array(pn);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (ink[y * width + x] > 0.22) {
        fgPad[(y + 1) * pw + (x + 1)] = 1;
      }
    }
  }

  const wave = new Int16Array(pn).fill(-1);
  let frontier: number[] = [];
  for (let x = 0; x < pw; x++) {
    frontier.push(x);
    wave[x] = 0;
    const bIdx = (ph - 1) * pw + x;
    if (wave[bIdx] === -1) {
      frontier.push(bIdx);
      wave[bIdx] = 0;
    }
  }
  for (let y = 1; y < ph - 1; y++) {
    const lIdx = y * pw;
    if (wave[lIdx] === -1) {
      frontier.push(lIdx);
      wave[lIdx] = 0;
    }
    const rIdx = y * pw + (pw - 1);
    if (wave[rIdx] === -1) {
      frontier.push(rIdx);
      wave[rIdx] = 0;
    }
  }

  let curWave = 0;
  let wave1Count = 0;
  let wave2Count = 0;
  let wave4Count = 0;
  let wave2MinX = width;
  let wave2MaxX = 0;
  let wave2MinY = height;
  let wave2MaxY = 0;
  const dirs = [-1, 1, -pw, pw];

  while (frontier.length > 0 && curWave <= 6) {
    const wantFg = curWave % 2 === 0 ? 0 : 1;
    const nextWaveSeeds: number[] = [];
    let qHead = 0;
    while (qHead < frontier.length) {
      const idx = frontier[qHead++];
      const wy = Math.floor(idx / pw);
      const wx = idx - wy * pw;
      if (curWave === 1) wave1Count++;
      if (curWave === 2) {
        wave2Count++;
        const ox = wx - 1;
        const oy = wy - 1;
        if (ox >= 0 && ox < width && oy >= 0 && oy < height) {
          if (ox < wave2MinX) wave2MinX = ox;
          if (ox > wave2MaxX) wave2MaxX = ox;
          if (oy < wave2MinY) wave2MinY = oy;
          if (oy > wave2MaxY) wave2MaxY = oy;
        }
      }
      if (curWave === 4) wave4Count++;

      for (let d = 0; d < 4; d++) {
        const nb = idx + dirs[d];
        if (nb < 0 || nb >= pn) continue;
        const ny = Math.floor(nb / pw);
        const nx = nb - ny * pw;
        if (Math.abs(nx - wx) + Math.abs(ny - wy) !== 1) continue;
        if (wave[nb] !== -1) continue;
        if (fgPad[nb] === wantFg) {
          wave[nb] = curWave;
          frontier.push(nb);
        } else {
          wave[nb] = curWave + 1;
          nextWaveSeeds.push(nb);
        }
      }
    }
    frontier = nextWaveSeeds;
    curWave++;
  }

  // Analyze individual wave-2 pockets (in original raster) to avoid mistaking solid 'O' counter for hollow text
  const hasEnclosedCounters = wave2Count >= 4;
  let hollowDetected = wave4Count >= 2;
  if (!hollowDetected && wave2Count >= 6 && wave1Count > 0) {
    // Check 4-connected components of wave==2 pockets
    const seen = new Uint8Array(n);
    const q = new Int32Array(n);
    let concaveLargePockets = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (seen[i]) continue;
        const wv = wave[(y + 1) * pw + (x + 1)];
        if (wv !== 2) continue;
        let head = 0;
        let tail = 0;
        q[tail++] = i;
        seen[i] = 1;
        let minX = x;
        let maxX = x;
        let minY = y;
        let maxY = y;
        while (head < tail) {
          const ci = q[head++];
          const cy = Math.floor(ci / width);
          const cx = ci - cy * width;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;
          const nbs = [
            cx > 0 ? ci - 1 : -1,
            cx < width - 1 ? ci + 1 : -1,
            cy > 0 ? ci - width : -1,
            cy < height - 1 ? ci + width : -1,
          ];
          for (const ni of nbs) {
            if (ni < 0 || seen[ni]) continue;
            const ny = Math.floor(ni / width);
            const nx = ni - ny * width;
            if (wave[(ny + 1) * pw + (nx + 1)] === 2) {
              seen[ni] = 1;
              q[tail++] = ni;
            }
          }
        }
        const pW = maxX - minX + 1;
        const pH = maxY - minY + 1;
        const bboxFill = tail / Math.max(1, pW * pH);
        // Concave/branched wave-2 cavity (e.g. hollow E, C, S, T, H, 3) cannot be a solid letter counter hole
        if (tail >= 8 && pW >= 4 && pH >= 5 && bboxFill < 0.56) {
          concaveLargePockets++;
        }
      }
    }
    if (concaveLargePockets >= 1 || (wave2Count > wave1Count * 0.85 && wave1Count / Math.max(1, wave2Count) < 1.15 && wave2MaxX > wave2MinX)) {
      hollowDetected = true;
    }
  }

  if (hollowDetected) {
    // Solidify depth-1 hollow stroke bodies (wave === 2) while leaving depth-2 true counter holes (wave === 4) open
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const wv = wave[(y + 1) * pw + (x + 1)];
        if (wv === 2 || wv === 6) {
          ink[y * width + x] = 0.95;
        }
      }
    }
  }

  return { ink, width, height, hollowDetected, hasEnclosedCounters };
}

function resamplePatch12x16(
  ink: Float32Array,
  srcW: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): Float32Array {
  const W = 12;
  const H = 16;
  const out = new Float32Array(W * H);
  const bw = Math.max(1, x1 - x0 + 1);
  const bh = Math.max(1, y1 - y0 + 1);
  for (let py = 0; py < H; py++) {
    const sy = y0 + ((py + 0.5) / H) * bh;
    const iy = Math.max(y0, Math.min(y1, Math.floor(sy)));
    for (let px = 0; px < W; px++) {
      const sx = x0 + ((px + 0.5) / W) * bw;
      const ix = Math.max(x0, Math.min(x1, Math.floor(sx)));
      out[py * W + px] = ink[iy * srcW + ix];
    }
  }
  return out;
}

function encodeTinyPreviewDataUrl(raster: RasterBuffer): string | null {
  if (typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, raster.width);
    canvas.height = Math.max(1, raster.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const img = new ImageData(new Uint8ClampedArray(raster.data), raster.width, raster.height);
    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

const UNAMBIGUOUS_DIGITS = new Set(['2', '3', '4', '6', '7', '9']);
const DIGIT_CONFUSABLE_TO_DIGIT: Record<string, string> = {
  O: '0',
  o: '0',
  D: '0',
  Q: '0',
  I: '1',
  l: '1',
  i: '1',
  Z: '2',
  z: '2',
  S: '5',
  s: '5',
  B: '8',
  g: '9',
  q: '9',
};
const LETTER_CONFUSABLE_TO_ALPHA: Record<string, { upper: string; lower: string }> = {
  '0': { upper: 'O', lower: 'o' },
  '1': { upper: 'I', lower: 'l' },
  '2': { upper: 'Z', lower: 'z' },
  '5': { upper: 'S', lower: 's' },
  '8': { upper: 'B', lower: 'B' },
};

let cachedFontTplStats: Map<string, { vec: Float32Array; mean: number; norm: number }> | null = null;

function getFontGlyphStats(ch: string, fontId: VectorFontId): {
  vec: Float32Array;
  mean: number;
  norm: number;
} {
  if (!cachedFontTplStats) cachedFontTplStats = new Map();
  const key = `${fontId}:${ch}`;
  const hit = cachedFontTplStats.get(key);
  if (hit) return hit;
  const raw = renderGlyphTemplate12x16(ch, fontId);
  const vec = tightenTemplateTo12x16(raw);
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i];
  const mean = sum / vec.length;
  let sq = 0;
  for (let i = 0; i < vec.length; i++) {
    const d = vec[i] - mean;
    sq += d * d;
  }
  const entry = { vec, mean, norm: Math.sqrt(Math.max(1e-6, sq)) };
  cachedFontTplStats.set(key, entry);
  return entry;
}

export function scoreFontCandidates(params: {
  text: string;
  measuredAspectRatio: number;
  measuredStrokeRatio: number;
  hasEnclosedCounters: boolean;
  hollowDetected?: boolean;
  sourceHasStencilGaps?: boolean;
  fontVisualScores?: Partial<Record<VectorFontId, number>>;
  preferBridged?: boolean;
  bridgeWidthMm?: number;
}): FontMatchCandidateCard[] {
  const {
    text,
    measuredAspectRatio,
    measuredStrokeRatio,
    hollowDetected = false,
    sourceHasStencilGaps = false,
    fontVisualScores,
    bridgeWidthMm = 1.4,
  } = params;

  return VECTOR_FONT_CATALOG.map((spec) => {
    const aspectDiff = Math.abs(measuredAspectRatio - spec.defaultAspect);
    const strokeDiff = Math.abs(measuredStrokeRatio - spec.strokeRatio);
    let score = 94 - aspectDiff * 36 - strokeDiff * 56;

    // Incorporate per-font visual shape correlation when OCR crop patches were evaluated
    const visualCorr = fontVisualScores?.[spec.id];
    if (visualCorr !== undefined && Number.isFinite(visualCorr)) {
      score = score * 0.55 + Math.max(0, Math.min(1, visualCorr)) * 98 * 0.45;
    }

    // Visual-only stroke & continuity matching (decoupled from cut-safety/stencil boosting)
    if (spec.singleLine) {
      score += hollowDetected ? -22 : measuredStrokeRatio < 0.11 ? 9 : -16;
    } else if (spec.metalSafe) {
      // Stencil fonts only tie or lead visually if the source text actually shows stencil bridge gaps
      score += sourceHasStencilGaps ? 3 : -4.5;
    } else {
      // Continuous contour typography matches non-stenciled source text cleanly
      score += sourceHasStencilGaps ? -3 : 1.5;
    }

    const confidencePct = Math.max(40, Math.min(98, Math.round(score)));
    const safety: TextFabricationSafetyReport = analyzeTextFabricationSafety(
      text,
      spec.id,
      spec.metalSafe,
    );
    return {
      fontId: spec.id,
      name: spec.name,
      styleTag: spec.styleTag,
      confidencePct,
      metalSafe: safety.metalSafe,
      singleLine: spec.singleLine,
      islandCount: safety.islandCount,
      dropoutChars: safety.dropoutChars,
      safetySummary: safety.summary,
      previewSvg: renderTextPreviewSvg(text, spec.id, spec.metalSafe, bridgeWidthMm),
    };
  }).sort((a, b) => b.confidencePct - a.confidencePct);
}

/**
 * Deterministic client/worker OCR assist for cropped `Text` regions.
 * Handles hollow outlined typography, multi-line text row segmentation, upper/lowercase
 * disambiguation, cap-height estimation in mm, and curated CNC font ranking.
 */
export function recognizeRasterTextRegion(params: {
  sourceRaster: RasterBuffer;
  cropNorm: NormalizedRect;
  sheetWidthMm: number;
  fallbackLabel?: string;
}): TextRegionOcrReport {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const { cropped, pixelRect } = cropRasterBuffer(params.sourceRaster, params.cropNorm, 2);
  const { ink, width, height, hollowDetected, hasEnclosedCounters } = extractCropInkGrid(cropped);
  const mmPerPx = params.sheetWidthMm / Math.max(1, params.sourceRaster.width);

  // Locate separate horizontal text row bands via rowSums
  const rowSums = new Float32Array(height);
  for (let y = 0; y < height; y++) {
    let s = 0;
    for (let x = 0; x < width; x++) s += ink[y * width + x];
    rowSums[y] = s;
  }
  const maxRow = Math.max(0.01, ...rowSums);
  const rowThresh = maxRow * 0.06;

  interface RowBand {
    topRow: number;
    botRow: number;
  }
  const rawBands: RowBand[] = [];
  let inRowRun = false;
  let rowStart = 0;
  for (let y = 0; y < height; y++) {
    const active = rowSums[y] >= rowThresh;
    if (active && !inRowRun) {
      inRowRun = true;
      rowStart = y;
    } else if (!active && inRowRun) {
      inRowRun = false;
      rawBands.push({ topRow: rowStart, botRow: y - 1 });
    }
  }
  if (inRowRun) {
    rawBands.push({ topRow: rowStart, botRow: height - 1 });
  }

  // Merge tiny 1px intra-glyph splits while keeping distinct text lines separate
  const rowBands: RowBand[] = [];
  for (const band of rawBands) {
    const hBand = band.botRow - band.topRow + 1;
    if (hBand < 3 && rowBands.length > 0 && band.topRow - rowBands[rowBands.length - 1].botRow <= 2) {
      rowBands[rowBands.length - 1].botRow = band.botRow;
    } else if (hBand >= 3) {
      rowBands.push({ ...band });
    }
  }
  if (rowBands.length === 0) {
    rowBands.push({ topRow: 0, botRow: height - 1 });
  }

  interface CharBox {
    x0: number;
    x1: number;
    y0: number;
    y1: number;
  }

  interface LineGlyphRecord {
    patch: Float32Array;
    pMean: number;
    pNorm: number;
    relH: number;
    gapBefore: boolean;
    bestCh: string;
    bestScore: number;
    hypotheses: Array<{ ch: string; score: number }>;
  }

  const templates = getOcrTemplates();
  const recognizedLines: string[] = [];
  const allMatchedGlyphs: Array<{ ch: string; patch: Float32Array; pMean: number; pNorm: number }> = [];
  let totalBoxes = 0;
  let confSum = 0;
  let sumAspect = 0;
  let sumInkFill = 0;
  let sumBoxH = 0;
  let cyFirst: number | null = null;
  let cyLast: number | null = null;
  let xFirst = 0;
  let xLast = 0;

  for (const band of rowBands) {
    const activeBandH = Math.max(4, band.botRow - band.topRow + 1);
    const colSums = new Float32Array(width);
    for (let x = 0; x < width; x++) {
      let s = 0;
      for (let y = band.topRow; y <= band.botRow; y++) s += ink[y * width + x];
      colSums[x] = s;
    }
    const colThresh = Math.max(0.25, activeBandH * 0.03);
    const rawBoxes: CharBox[] = [];
    let inRun = false;
    let runStart = 0;
    for (let x = 0; x < width; x++) {
      const active = colSums[x] >= colThresh;
      if (active && !inRun) {
        inRun = true;
        runStart = x;
      } else if (!active && inRun) {
        inRun = false;
        rawBoxes.push({ x0: runStart, x1: x - 1, y0: band.topRow, y1: band.botRow });
      }
    }
    if (inRun) {
      rawBoxes.push({ x0: runStart, x1: width - 1, y0: band.topRow, y1: band.botRow });
    }

    const cleanBoxes: CharBox[] = [];
    for (const b of rawBoxes) {
      let y0 = b.y1;
      let y1 = b.y0;
      let totalInk = 0;
      for (let y = b.y0; y <= b.y1; y++) {
        for (let x = b.x0; x <= b.x1; x++) {
          const v = ink[y * width + x];
          if (v > 0.22) {
            totalInk += v;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
        }
      }
      const bw = b.x1 - b.x0 + 1;
      const bh = y1 - y0 + 1;
      if (totalInk >= 3 && bh >= Math.max(3, activeBandH * 0.25) && bw >= 1) {
        cleanBoxes.push({ x0: b.x0, x1: b.x1, y0, y1 });
      }
    }
    if (cleanBoxes.length === 0) continue;

    const heightsSorted = cleanBoxes.map((b) => b.y1 - b.y0 + 1).sort((a, b) => a - b);
    const medianH = heightsSorted[Math.floor(heightsSorted.length / 2)] || activeBandH;
    const capH = Math.max(
      medianH,
      heightsSorted[Math.max(0, heightsSorted.length - 1)] || activeBandH,
    );
    const lineHasMixedHeights =
      cleanBoxes.length >= 3 &&
      heightsSorted[0] < capH * 0.78 &&
      capH >= 8;
    const baseLineYs = cleanBoxes.map((b) => b.y1).sort((a, b) => a - b);
    const baselineY = baseLineYs[Math.floor(baseLineYs.length / 2)] || band.botRow;

    const lineRecords: LineGlyphRecord[] = [];
    for (let i = 0; i < cleanBoxes.length; i++) {
      const box = cleanBoxes[i];
      const gapBefore = i > 0 && box.x0 - cleanBoxes[i - 1].x1 > medianH * 0.42;

      const bw = box.x1 - box.x0 + 1;
      const bh = box.y1 - box.y0 + 1;
      const boxAspect = bw / Math.max(1, bh);
      const relH = bh / Math.max(1, capH);
      const isDescenderPos = box.y1 - baselineY > Math.max(1.5, capH * 0.14);

      sumAspect += boxAspect;
      sumBoxH += bh;
      totalBoxes++;

      const cy = (box.y0 + box.y1) * 0.5;
      const cx = (box.x0 + box.x1) * 0.5;
      if (cyFirst === null) {
        cyFirst = cy;
        xFirst = cx;
      }
      cyLast = cy;
      xLast = cx;

      let inkSum = 0;
      for (let y = box.y0; y <= box.y1; y++) {
        for (let x = box.x0; x <= box.x1; x++) {
          inkSum += ink[y * width + x];
        }
      }
      sumInkFill += inkSum / Math.max(1, bw * bh);

      const patch = resamplePatch12x16(ink, width, box.x0, box.y0, box.x1, box.y1);
      let pMean = 0;
      for (let k = 0; k < patch.length; k++) pMean += patch[k];
      pMean /= patch.length;
      let pSq = 0;
      for (let k = 0; k < patch.length; k++) {
        const d = patch[k] - pMean;
        pSq += d * d;
      }
      const pNorm = Math.sqrt(Math.max(1e-6, pSq));

      const hypotheses: Array<{ ch: string; score: number }> = [];
      for (const tpl of templates) {
        let dot = 0;
        for (let k = 0; k < patch.length; k++) {
          dot += (patch[k] - pMean) * (tpl.vec[k] - tpl.mean);
        }
        const ncc = dot / (pNorm * tpl.norm);
        const aspPenalty = Math.abs(boxAspect - tpl.aspect) * 0.22;
        let caseBias = 0;
        if (lineHasMixedHeights) {
          if (relH < 0.78) {
            caseBias = tpl.isLowerShort ? 0.16 : tpl.isLower ? 0.04 : -0.14;
          } else {
            caseBias = tpl.isLowerShort ? -0.16 : tpl.isLower && !tpl.isLowerDesc ? -0.03 : 0.06;
          }
          if (isDescenderPos && tpl.isLowerDesc) caseBias += 0.1;
        } else if (tpl.isLower) {
          caseBias = -0.03;
        }
        const sc = ncc - aspPenalty + caseBias;
        hypotheses.push({ ch: tpl.ch, score: sc });
      }
      hypotheses.sort((a, b) => b.score - a.score);
      const top = hypotheses[0] ?? { ch: 'A', score: 0 };
      lineRecords.push({
        patch,
        pMean,
        pNorm,
        relH,
        gapBefore,
        bestCh: top.ch,
        bestScore: top.score,
        hypotheses: hypotheses.slice(0, 6),
      });
    }

    // Contextual token cleanup for mixed words vs phone/serial digit strings (e.g. 0 vs O/o, 1 vs I/l)
    const tokenGroups: LineGlyphRecord[][] = [];
    for (const rec of lineRecords) {
      if (rec.gapBefore || tokenGroups.length === 0) {
        tokenGroups.push([rec]);
      } else {
        tokenGroups[tokenGroups.length - 1].push(rec);
      }
    }

    let lineText = '';
    for (let tIdx = 0; tIdx < tokenGroups.length; tIdx++) {
      const tok = tokenGroups[tIdx];
      if (tIdx > 0) lineText += ' ';

      let unambiguousDigitCount = 0;
      let digitLikeCount = 0;
      let unambiguousAlphaCount = 0;
      let lowerCount = 0;
      for (const r of tok) {
        if (UNAMBIGUOUS_DIGITS.has(r.bestCh)) unambiguousDigitCount++;
        if ((r.bestCh >= '0' && r.bestCh <= '9') || r.bestCh === '-' || r.bestCh === '/') {
          digitLikeCount++;
        } else if (
          ((r.bestCh >= 'A' && r.bestCh <= 'Z') || (r.bestCh >= 'a' && r.bestCh <= 'z')) &&
          !DIGIT_CONFUSABLE_TO_DIGIT[r.bestCh]
        ) {
          unambiguousAlphaCount++;
        }
        if (r.bestCh >= 'a' && r.bestCh <= 'z') lowerCount++;
      }

      const isNumericToken =
        tok.length >= 2 &&
        unambiguousAlphaCount === 0 &&
        (unambiguousDigitCount >= 2 ||
          (unambiguousDigitCount >= 1 && digitLikeCount / tok.length >= 0.45)) &&
        lowerCount <= 1;
      const isAlphaToken =
        tok.length >= 3 && unambiguousAlphaCount >= 2 && unambiguousDigitCount === 0;

      for (const r of tok) {
        let chosen = r.bestCh;
        let chosenScore = r.bestScore;
        if (isNumericToken) {
          const mappedDigit = DIGIT_CONFUSABLE_TO_DIGIT[chosen];
          if (mappedDigit) {
            const alt = r.hypotheses.find((h) => h.ch === mappedDigit);
            if (alt && r.bestScore - alt.score <= 0.18) {
              chosen = alt.ch;
              chosenScore = alt.score;
            } else if (unambiguousDigitCount >= 3 && (chosen === 'O' || chosen === 'o')) {
              chosen = '0';
            }
          }
        } else if (isAlphaToken) {
          const mappedAlpha = LETTER_CONFUSABLE_TO_ALPHA[chosen];
          if (mappedAlpha) {
            const wantCh =
              lineHasMixedHeights && r.relH < 0.78 ? mappedAlpha.lower : mappedAlpha.upper;
            const alt = r.hypotheses.find((h) => h.ch === wantCh);
            if (alt && r.bestScore - alt.score <= 0.18) {
              chosen = alt.ch;
              chosenScore = alt.score;
            }
          }
        }
        lineText += chosen;
        confSum += Math.max(0.25, Math.min(0.99, (chosenScore + 0.3) * 0.9));
        allMatchedGlyphs.push({
          ch: chosen,
          patch: r.patch,
          pMean: r.pMean,
          pNorm: r.pNorm,
        });
      }
    }

    if (lineText.trim().length > 0) {
      recognizedLines.push(lineText.trim());
    }
  }

  const joinedText = recognizedLines.join('\n').trim();
  const proposedText =
    joinedText.length > 0 ? joinedText : params.fallbackLabel?.trim() || 'WORKSHOP 01';
  const confidencePct = totalBoxes > 0 ? Math.round((confSum / totalBoxes) * 100) : 45;

  const avgBoxHPx =
    totalBoxes > 0 ? sumBoxH / totalBoxes : Math.max(10, pixelRect.h * 0.65);
  const estimatedHeightMm = Number(Math.max(4, avgBoxHPx * mmPerPx).toFixed(1));
  const measuredAspectRatio =
    totalBoxes > 0 ? Number((sumAspect / totalBoxes).toFixed(2)) : 0.72;
  const meanFill = totalBoxes > 0 ? sumInkFill / totalBoxes : 0.34;
  const measuredStrokeRatio = Number(
    Math.max(0.08, Math.min(0.24, meanFill * 0.45)).toFixed(2),
  );
  const estimatedRotationDeg =
    cyFirst !== null && cyLast !== null && xLast - xFirst > 12
      ? Number(((Math.atan2(cyLast - cyFirst, xLast - xFirst) * 180) / Math.PI).toFixed(1))
      : 0;

  // Evaluate visual similarity of each candidate font family directly against the extracted glyph patches
  const fontVisualScores: Partial<Record<VectorFontId, number>> = {};
  if (allMatchedGlyphs.length > 0) {
    for (const spec of VECTOR_FONT_CATALOG) {
      let sumCorr = 0;
      for (const g of allMatchedGlyphs) {
        const stats = getFontGlyphStats(g.ch, spec.id);
        let dot = 0;
        for (let k = 0; k < g.patch.length; k++) {
          dot += (g.patch[k] - g.pMean) * (stats.vec[k] - stats.mean);
        }
        const corr = dot / (g.pNorm * stats.norm);
        sumCorr += Math.max(0, corr);
      }
      fontVisualScores[spec.id] = Number((sumCorr / allMatchedGlyphs.length).toFixed(3));
    }
  }
  const sourceHasStencilGaps =
    !hollowDetected &&
    (fontVisualScores.stencil_gothic ?? 0) > (fontVisualScores.din_mittelschrift ?? 0) + 0.04;

  const candidates = scoreFontCandidates({
    text: proposedText,
    measuredAspectRatio,
    measuredStrokeRatio,
    hasEnclosedCounters: hasEnclosedCounters || true,
    hollowDetected,
    sourceHasStencilGaps,
    fontVisualScores,
  });

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    proposedText,
    confidencePct,
    estimatedHeightMm,
    estimatedRotationDeg,
    measuredAspectRatio,
    measuredStrokeRatio,
    detectedGlyphCount: totalBoxes,
    cropWidthPx: pixelRect.w,
    cropHeightPx: pixelRect.h,
    elapsedMs: Number(Math.max(0.2, t1 - t0).toFixed(2)),
    hollowDetected,
    sourceHasStencilGaps,
    fontVisualScores,
    candidates,
    cropPreviewDataUrl: encodeTinyPreviewDataUrl(cropped),
  };
}
