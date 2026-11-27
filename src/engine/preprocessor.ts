import { CncPreprocessResult, RasterBuffer } from './types';

function compositeToGrayscale(source: RasterBuffer): Float32Array {
  const { width, height, data } = source;
  const n = width * height;
  const lum = new Float32Array(n);
  const minRgb = new Float32Array(n);
  let borderBright = 0;
  let borderTotal = 0;

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const a = data[p + 3] / 255;
    const r = data[p] * a + 255 * (1 - a);
    const g = data[p + 1] * a + 255 * (1 - a);
    const b = data[p + 2] * a + 255 * (1 - a);
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    lum[i] = l;
    minRgb[i] = Math.min(r, g, b);
    const x = i % width;
    const y = (i - x) / width;
    if (y === 0 || y === height - 1 || x === 0 || x === width - 1) {
      borderTotal++;
      if (l > 200) borderBright++;
    }
  }

  if (borderTotal > 0 && borderBright / borderTotal >= 0.5) {
    for (let i = 0; i < n; i++) {
      lum[i] = 0.65 * lum[i] + 0.35 * minRgb[i];
    }
  }
  return lum;
}

function cubicKernel(t: number): number {
  const a = -0.5;
  const x = Math.abs(t);
  if (x <= 1) return (a + 2) * x * x * x - (a + 3) * x * x + 1;
  if (x < 2) return a * x * x * x - 5 * a * x * x + 8 * a * x - 4 * a;
  return 0;
}

function resampleSeparableCubic(
  src: Float32Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const horiz = new Float32Array(dstW * srcH);
  const xScale = srcW / dstW;

  for (let x = 0; x < dstW; x++) {
    const sx = (x + 0.5) * xScale - 0.5;
    const ix = Math.floor(sx);
    const fx = sx - ix;
    const w0 = cubicKernel(fx + 1);
    const w1 = cubicKernel(fx);
    const w2 = cubicKernel(fx - 1);
    const w3 = cubicKernel(fx - 2);
    const x0 = Math.max(0, Math.min(srcW - 1, ix - 1));
    const x1 = Math.max(0, Math.min(srcW - 1, ix));
    const x2 = Math.max(0, Math.min(srcW - 1, ix + 1));
    const x3 = Math.max(0, Math.min(srcW - 1, ix + 2));

    for (let y = 0; y < srcH; y++) {
      const row = y * srcW;
      const val = src[row + x0] * w0 + src[row + x1] * w1 + src[row + x2] * w2 + src[row + x3] * w3;
      horiz[y * dstW + x] = val < 0 ? 0 : val > 255 ? 255 : val;
    }
  }

  const out = new Uint8Array(dstW * dstH);
  const yScale = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = (y + 0.5) * yScale - 0.5;
    const iy = Math.floor(sy);
    const fy = sy - iy;
    const w0 = cubicKernel(fy + 1);
    const w1 = cubicKernel(fy);
    const w2 = cubicKernel(fy - 1);
    const w3 = cubicKernel(fy - 2);
    const y0 = Math.max(0, Math.min(srcH - 1, iy - 1)) * dstW;
    const y1 = Math.max(0, Math.min(srcH - 1, iy)) * dstW;
    const y2 = Math.max(0, Math.min(srcH - 1, iy + 1)) * dstW;
    const y3 = Math.max(0, Math.min(srcH - 1, iy + 2)) * dstW;
    const dstRow = y * dstW;

    for (let x = 0; x < dstW; x++) {
      const val = horiz[y0 + x] * w0 + horiz[y1 + x] * w1 + horiz[y2 + x] * w2 + horiz[y3 + x] * w3;
      out[dstRow + x] = val < 0 ? 0 : val > 255 ? 255 : Math.round(val);
    }
  }
  return out;
}

/**
 * Edge-preserving 5x5 bilateral filter matching cv2.bilateralFilter(d=5, 35, 35).
 */
function bilateralFilter5x5(gray: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  const sigmaColor = 35;
  const invTwoSigmaC2 = 1 / (2 * sigmaColor * sigmaColor);
  const colorLut = new Float32Array(256);
  for (let d = 0; d < 256; d++) {
    colorLut[d] = Math.exp(-(d * d) * invTwoSigmaC2);
  }

  const sigmaSpace = 35;
  const invTwoSigmaS2 = 1 / (2 * sigmaSpace * sigmaSpace);
  const spaceW = new Float32Array(25);
  let k = 0;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      spaceW[k++] = Math.exp(-(dx * dx + dy * dy) * invTwoSigmaS2);
    }
  }

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const center = gray[row + x];
      // Fast skip for uniform flat interior regions
      if (
        x >= 2 &&
        x < width - 2 &&
        y >= 2 &&
        y < height - 2 &&
        gray[row + x - 1] === center &&
        gray[row + x + 1] === center &&
        gray[row - width + x] === center &&
        gray[row + width + x] === center &&
        gray[row - 2 * width + x - 2] === center &&
        gray[row + 2 * width + x + 2] === center
      ) {
        out[row + x] = center;
        continue;
      }

      let wSum = 0;
      let vSum = 0;
      let idxW = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const ny = y + dy;
        const cy = ny < 0 ? 0 : ny >= height ? height - 1 : ny;
        const nRow = cy * width;
        for (let dx = -2; dx <= 2; dx++) {
          const nx = x + dx;
          const cx = nx < 0 ? 0 : nx >= width ? width - 1 : nx;
          const nv = gray[nRow + cx];
          const diff = nv > center ? nv - center : center - nv;
          const w = spaceW[idxW++] * colorLut[diff];
          wSum += w;
          vSum += w * nv;
        }
      }
      out[row + x] = Math.round(vSum / wSum);
    }
  }
  return out;
}

export function computeOtsuThreshold(gray: Uint8Array): number {
  const hist = new Uint32Array(256);
  const total = gray.length;
  for (let i = 0; i < total; i++) hist[gray[i]]++;

  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * hist[t];

  let sumBg = 0;
  let weightBg = 0;
  let maxVar = -1;
  let bestThreshold = 128;

  for (let t = 0; t < 256; t++) {
    weightBg += hist[t];
    if (weightBg === 0) continue;
    const weightFg = total - weightBg;
    if (weightFg === 0) break;

    sumBg += t * hist[t];
    const meanBg = sumBg / weightBg;
    const meanFg = (sumAll - sumBg) / weightFg;
    const diff = meanBg - meanFg;
    const betweenVar = weightBg * weightFg * diff * diff;
    if (betweenVar > maxVar) {
      maxVar = betweenVar;
      bestThreshold = t;
    }
  }
  return bestThreshold;
}

function morphClose2x2(mask: Uint8Array, width: number, height: number): Uint8Array {
  const dilated = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y1 = Math.min(height - 1, y + 1);
    const row = y * width;
    const row1 = y1 * width;
    for (let x = 0; x < width; x++) {
      const x1 = x + 1 < width ? x + 1 : x;
      dilated[row + x] = mask[row + x] | mask[row + x1] | mask[row1 + x] | mask[row1 + x1];
    }
  }

  const eroded = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = y > 0 ? y - 1 : 0;
    const row = y * width;
    const row0 = y0 * width;
    for (let x = 0; x < width; x++) {
      const x0 = x > 0 ? x - 1 : 0;
      eroded[row + x] =
        dilated[row + x] & dilated[row + x0] & dilated[row0 + x] & dilated[row0 + x0];
    }
  }
  return eroded;
}

/**
 * Exact O(W * H) Squared Euclidean Distance Transform (Felzenszwalb & Huttenlocher),
 * matching scipy.ndimage.distance_transform_edt on binary foreground masks.
 */
function edt1d(
  f: Float32Array,
  n: number,
  v: Int32Array,
  z: Float32Array,
  out: Float32Array,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -1e20;
  z[1] = 1e20;

  for (let q = 1; q < n; q++) {
    const fq = f[q] + q * q;
    let s = (fq - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (fq - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = 1e20;
  }

  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const diff = q - v[k];
    out[q] = diff * diff + f[v[k]];
  }
}

export function computeEuclideanDistanceTransform(
  binaryMask: Uint8Array,
  width: number,
  height: number,
): Float32Array {
  const INF = 1e12;
  const distSq = new Float32Array(width * height);
  const maxDim = Math.max(width, height);
  const f = new Float32Array(maxDim);
  const out = new Float32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float32Array(maxDim + 1);

  // Pass 1: columns
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      f[y] = binaryMask[y * width + x] > 0 ? INF : 0;
    }
    edt1d(f, height, v, z, out);
    for (let y = 0; y < height; y++) {
      distSq[y * width + x] = out[y];
    }
  }

  // Pass 2: rows + sqrt
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      f[x] = distSq[row + x];
    }
    edt1d(f, width, v, z, out);
    for (let x = 0; x < width; x++) {
      distSq[row + x] = binaryMask[row + x] > 0 ? Math.sqrt(out[x]) : 0;
    }
  }

  return distSq;
}

function isSimple8Pixel(skel: Uint8Array, idx: number, width: number): boolean {
  const p2 = skel[idx - width];
  const p3 = skel[idx - width + 1];
  const p4 = skel[idx + 1];
  const p5 = skel[idx + width + 1];
  const p6 = skel[idx + width];
  const p7 = skel[idx + width - 1];
  const p8 = skel[idx - 1];
  const p9 = skel[idx - width - 1];

  const fg = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
  if (fg < 2 || fg > 6) return false;

  const trans =
    (p2 === 0 && p3 === 1 ? 1 : 0) +
    (p3 === 0 && p4 === 1 ? 1 : 0) +
    (p4 === 0 && p5 === 1 ? 1 : 0) +
    (p5 === 0 && p6 === 1 ? 1 : 0) +
    (p6 === 0 && p7 === 1 ? 1 : 0) +
    (p7 === 0 && p8 === 1 ? 1 : 0) +
    (p8 === 0 && p9 === 1 ? 1 : 0) +
    (p9 === 0 && p2 === 1 ? 1 : 0);

  return trans === 1;
}

/**
 * Distance-transform ridge-ordered homotopic thinning (bucketed priority queue).
 * Peels boundary pixels in ascending Euclidean distance order so T-junctions
 * meet cleanly without flaring and obround slots never bulge or pinch.
 */
export function extractEdtRidgeSkeleton(
  binaryMask: Uint8Array,
  edt: Float32Array,
  width: number,
  height: number,
): Uint8Array {
  const skel = new Uint8Array(binaryMask.length);
  skel.set(binaryMask);
  if (width < 3 || height < 3) return skel;

  // Clear 1px perimeter border for safe unguarded 8-neighbor lookups
  for (let x = 0; x < width; x++) {
    skel[x] = 0;
    skel[(height - 1) * width + x] = 0;
  }
  for (let y = 0; y < height; y++) {
    skel[y * width] = 0;
    skel[y * width + (width - 1)] = 0;
  }

  // Smooth EDT slightly with 3x3 Gaussian to break ties cleanly on even-width strokes
  const smoothEdt = new Float32Array(width * height);
  let maxEdt = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      if (skel[idx] === 0) continue;
      const val =
        (edt[idx - width - 1] +
          2 * edt[idx - width] +
          edt[idx - width + 1] +
          2 * edt[idx - 1] +
          4 * edt[idx] +
          2 * edt[idx + 1] +
          edt[idx + width - 1] +
          2 * edt[idx + width] +
          edt[idx + width + 1]) /
        16;
      smoothEdt[idx] = val;
      if (val > maxEdt) maxEdt = val;
    }
  }

  const MAX_BUCKET = 512;
  const scaleBucket = maxEdt > 0 ? (MAX_BUCKET - 1) / maxEdt : 1;
  const bucketHead = new Int32Array(MAX_BUCKET).fill(-1);
  const nextNode = new Int32Array(width * height).fill(-1);
  const inQueue = new Uint8Array(width * height);

  const enqueue = (idx: number) => {
    inQueue[idx] = 1;
    let b = Math.floor(smoothEdt[idx] * scaleBucket);
    if (b < 0) b = 0;
    if (b >= MAX_BUCKET) b = MAX_BUCKET - 1;
    nextNode[idx] = bucketHead[b];
    bucketHead[b] = idx;
  };

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      if (
        skel[idx] === 1 &&
        (skel[idx - width] === 0 ||
          skel[idx + width] === 0 ||
          skel[idx - 1] === 0 ||
          skel[idx + 1] === 0)
      ) {
        enqueue(idx);
      }
    }
  }

  let curBucket = 0;
  while (curBucket < MAX_BUCKET) {
    const idx = bucketHead[curBucket];
    if (idx === -1) {
      curBucket++;
      continue;
    }
    bucketHead[curBucket] = nextNode[idx];
    inQueue[idx] = 0;
    if (skel[idx] === 0) continue;
    if (!isSimple8Pixel(skel, idx, width)) continue;

    skel[idx] = 0;
    const nbrs = [idx - width, idx + 1, idx + width, idx - 1];
    for (let k = 0; k < 4; k++) {
      const nIdx = nbrs[k];
      const nx = nIdx % width;
      const ny = (nIdx - nx) / width;
      if (nx >= 1 && nx < width - 1 && ny >= 1 && ny < height - 1) {
        if (skel[nIdx] === 1 && inQueue[nIdx] === 0) {
          enqueue(nIdx);
          const nb = Math.min(MAX_BUCKET - 1, Math.max(0, Math.floor(smoothEdt[nIdx] * scaleBucket)));
          if (nb < curBucket) curBucket = nb;
        }
      }
    }
  }

  return skel;
}

export function preprocessForCnc(
  source: RasterBuffer,
  targetLongestPx = 2400,
  maxUpscaledPx = 2600,
): CncPreprocessResult {
  const origW = source.width;
  const origH = source.height;
  const longest = Math.max(origW, origH);
  const rawGray = compositeToGrayscale(source);

  let upscaleFactor = 1;
  let width = origW;
  let height = origH;
  let grayBytes: Uint8Array;

  if (longest < targetLongestPx) {
    const factor = longest <= 750 ? 4 : 3;
    upscaleFactor = Math.max(1, Math.min(factor, maxUpscaledPx / longest));
    width = Math.max(1, Math.round(origW * upscaleFactor));
    height = Math.max(1, Math.round(origH * upscaleFactor));
    grayBytes = resampleSeparableCubic(rawGray, origW, origH, width, height);
  } else if (longest > maxUpscaledPx) {
    upscaleFactor = maxUpscaledPx / longest;
    width = Math.max(1, Math.round(origW * upscaleFactor));
    height = Math.max(1, Math.round(origH * upscaleFactor));
    grayBytes = resampleSeparableCubic(rawGray, origW, origH, width, height);
  } else {
    grayBytes = new Uint8Array(rawGray.length);
    for (let i = 0; i < rawGray.length; i++) grayBytes[i] = Math.round(rawGray[i]);
  }

  const smoothed = bilateralFilter5x5(grayBytes, width, height);
  const otsuThreshold = computeOtsuThreshold(smoothed);

  const rawMask = new Uint8Array(width * height);
  let fgCount = 0;
  for (let i = 0; i < smoothed.length; i++) {
    if (smoothed[i] <= otsuThreshold) {
      rawMask[i] = 1;
      fgCount++;
    }
  }

  const inverted = fgCount / rawMask.length > 0.55;
  const inkField = new Uint8Array(smoothed.length);
  let isoLevel: number;
  if (inverted) {
    for (let i = 0; i < rawMask.length; i++) {
      rawMask[i] = rawMask[i] === 1 ? 0 : 1;
      inkField[i] = smoothed[i];
    }
    isoLevel = otsuThreshold;
  } else {
    for (let i = 0; i < smoothed.length; i++) {
      inkField[i] = 255 - smoothed[i];
    }
    isoLevel = 255 - otsuThreshold;
  }

  const binaryMask = morphClose2x2(rawMask, width, height);
  const edt = computeEuclideanDistanceTransform(binaryMask, width, height);

  return {
    binaryMask,
    edt,
    inkField,
    isoLevel,
    width,
    height,
    originalWidth: origW,
    originalHeight: origH,
    upscaleFactor,
    otsuThreshold,
  };
}

export function buildRedDiffRasterBuffer(source: RasterBuffer): RasterBuffer {
  const out = new Uint8ClampedArray(source.data.length);
  for (let i = 0; i < source.data.length; i += 4) {
    const a = source.data[i + 3] / 255;
    const r = source.data[i] * a + 255 * (1 - a);
    const g = source.data[i + 1] * a + 255 * (1 - a);
    const b = source.data[i + 2] * a + 255 * (1 - a);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const ink = Math.max(0, 255 - lum) / 255;
    out[i] = Math.round(15 + ink * 235);
    out[i + 1] = Math.round(23 + ink * 40);
    out[i + 2] = Math.round(42 + ink * 25);
    out[i + 3] = 255;
  }
  return {
    width: source.width,
    height: source.height,
    data: out,
  };
}
