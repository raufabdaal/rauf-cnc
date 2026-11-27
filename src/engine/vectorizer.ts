import { extractEdtRidgeSkeleton, preprocessForCnc } from './preprocessor';
import { formatCoord, serializeCncSvg } from './svgPostprocess';
import {
  CncCircle,
  CncLayerName,
  CncPath,
  CncPreprocessResult,
  CncVectorResult,
  EngineMode,
  Point,
  RasterBuffer,
  ResolvedMode,
} from './types';

const NEIGHBORS_8: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
];

export function polygonArea(pts: Point[]): number {
  if (pts.length < 3) return 0;
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const p1 = pts[i];
    const p2 = pts[(i + 1) % pts.length];
    area += p1.x * p2.y - p2.x * p1.y;
  }
  return Math.abs(area) * 0.5;
}

export function perimeter(pts: Point[], closed: boolean): number {
  if (pts.length < 2) return 0;
  let total = 0;
  const limit = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < limit; i++) {
    const p1 = pts[i];
    const p2 = pts[(i + 1) % pts.length];
    total += Math.hypot(p2.x - p1.x, p2.y - p1.y);
  }
  return total;
}

function perpendicularDistance(pt: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return Math.hypot(pt.x - a.x, pt.y - a.y);
  return Math.abs(dy * pt.x - dx * pt.y + b.x * a.y - b.y * a.x) / Math.sqrt(lenSq);
}

function pointToSegmentDist(pt: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return Math.hypot(pt.x - a.x, pt.y - a.y);
  const t = Math.max(0, Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq));
  return Math.hypot(pt.x - (a.x + t * dx), pt.y - (a.y + t * dy));
}

function maxPolylineDeviation(pts: Point[], poly: Point[]): number {
  if (poly.length < 2) return Infinity;
  let maxErr = 0;
  for (let i = 0; i < pts.length; i++) {
    let best = Infinity;
    for (let j = 0; j < poly.length - 1; j++) {
      const d = pointToSegmentDist(pts[i], poly[j], poly[j + 1]);
      if (d < best) best = d;
    }
    if (best > maxErr) maxErr = best;
  }
  return maxErr;
}

function solve3x3(mat: number[][], rhs: number[]): [number, number, number] | null {
  const a = mat.map((row, r) => [...row, rhs[r]]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let r = col + 1; r < 3; r++) {
      if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    }
    if (Math.abs(a[pivot][col]) < 1e-10) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    const div = a[col][col];
    for (let j = col; j < 4; j++) a[col][j] /= div;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const factor = a[r][col];
      for (let j = col; j < 4; j++) a[r][j] -= factor * a[col][j];
    }
  }
  return [a[0][3], a[1][3], a[2][3]];
}

export function fitCircleKasa(
  pts: Point[],
): { cx: number; cy: number; r: number; maxError: number } | null {
  const n = pts.length;
  if (n < 6) return null;
  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < n; i++) {
    meanX += pts[i].x;
    meanY += pts[i].y;
  }
  meanX /= n;
  meanY /= n;

  let sxx = 0;
  let sxy = 0;
  let sx1 = 0;
  let syy = 0;
  let sy1 = 0;
  let bx = 0;
  let by = 0;
  let b1 = 0;
  for (let i = 0; i < n; i++) {
    const ux = pts[i].x - meanX;
    const uy = pts[i].y - meanY;
    const r2 = -(ux * ux + uy * uy);
    sxx += ux * ux;
    sxy += ux * uy;
    sx1 += ux;
    syy += uy * uy;
    sy1 += uy;
    bx += ux * r2;
    by += uy * r2;
    b1 += r2;
  }

  const sol = solve3x3(
    [
      [sxx, sxy, sx1],
      [sxy, syy, sy1],
      [sx1, sy1, n],
    ],
    [bx, by, b1],
  );
  if (!sol) return null;
  const ucx = -0.5 * sol[0];
  const ucy = -0.5 * sol[1];
  const radSq = ucx * ucx + ucy * ucy - sol[2];
  if (radSq <= 0) return null;

  const r = Math.sqrt(radSq);
  const cx = ucx + meanX;
  const cy = ucy + meanY;
  let maxError = 0;
  for (let i = 0; i < n; i++) {
    const err = Math.abs(Math.hypot(pts[i].x - cx, pts[i].y - cy) - r);
    if (err > maxError) maxError = err;
  }
  return { cx, cy, r, maxError };
}

export function detectEngineMode(
  binaryMask: Uint8Array,
  edt: Float32Array,
  width: number,
  height: number,
): ResolvedMode {
  const minDim = Math.max(1, Math.min(width, height));
  let fgCount = 0;
  let maxEdt = 0;
  for (let i = 0; i < binaryMask.length; i++) {
    if (binaryMask[i] > 0) {
      fgCount++;
      if (edt[i] > maxEdt) maxEdt = edt[i];
    }
  }
  if (fgCount === 0) return 'cad_centerline';

  const fgRatio = fgCount / (width * height);
  const maxEdtRatio = maxEdt / minDim;

  const ridgeVals: number[] = [];
  const filteredRidgeVals: number[] = [];
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      if (binaryMask[idx] === 0) continue;
      const e = edt[idx];
      const vPeak =
        (e > edt[idx - width] && e >= edt[idx + width]) ||
        (e >= edt[idx - width] && e > edt[idx + width]);
      const hPeak =
        (e > edt[idx - 1] && e >= edt[idx + 1]) ||
        (e >= edt[idx - 1] && e > edt[idx + 1]);
      if (vPeak || hPeak) {
        ridgeVals.push(e);
        if (e >= 2.2) filteredRidgeVals.push(e);
      }
    }
  }

  let samples = filteredRidgeVals.length >= 12 ? filteredRidgeVals : ridgeVals;
  if (samples.length < 12) {
    samples = [];
    for (let i = 0; i < binaryMask.length; i++) {
      if (binaryMask[i] > 0) samples.push(edt[i]);
    }
  }
  samples.sort((a, b) => a - b);

  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i];
  const mean = sum / samples.length;
  let sq = 0;
  for (let i = 0; i < samples.length; i++) {
    const d = samples[i] - mean;
    sq += d * d;
  }
  const cvW = Math.sqrt(sq / samples.length) / Math.max(1e-4, mean);
  const p25 = samples[Math.floor(samples.length * 0.25)];
  const p90 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.9))];
  const ratio90_25 = p90 / Math.max(1, p25);

  // Connected-component inspection to reliably classify logos, wordmarks, and multi-line text.
  const totalPixels = width * height;
  const visited = new Uint8Array(totalPixels);
  const queue = new Int32Array(totalPixels);
  let totalComps = 0;
  let nonDashComps = 0;
  let nonRingGlyphComps = 0;
  let solidLargeComps = 0;

  for (let start = 0; start < totalPixels; start++) {
    if (binaryMask[start] === 0 || visited[start] === 1) continue;
    visited[start] = 1;
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = start;

    let minX = start % width;
    let maxX = minX;
    let minY = (start - minX) / width;
    let maxY = minY;
    let area = 0;

    while (qHead < qTail) {
      const idx = queue[qHead++];
      area++;
      const cx = idx % width;
      const cy = (idx - cx) / width;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      for (let k = 0; k < 8; k++) {
        const nx = cx + NEIGHBORS_8[k][0];
        const ny = cy + NEIGHBORS_8[k][1];
        if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
          const nIdx = ny * width + nx;
          if (binaryMask[nIdx] > 0 && visited[nIdx] === 0) {
            visited[nIdx] = 1;
            queue[qTail++] = nIdx;
          }
        }
      }
    }

    if (area < 16) continue;
    totalComps++;
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const fill = area / Math.max(1, bw * bh);
    const isTinyDash =
      Math.min(bw, bh) <= 0.02 * minDim &&
      Math.max(bw, bh) <= 0.05 * minDim &&
      fill >= 0.7;
    const isHollowFrame = Math.max(bw, bh) >= 0.25 * minDim && fill < 0.22;
    const isSmallRing =
      bw <= 0.14 * minDim &&
      bh <= 0.14 * minDim &&
      Math.abs(bw - bh) <= 0.2 * Math.max(bw, bh) &&
      fill >= 0.28 &&
      fill <= 0.58;

    if (!isTinyDash) nonDashComps++;
    if (!isTinyDash && !isHollowFrame && (area >= 48 || Math.max(bw, bh) >= 14) && !isSmallRing) {
      nonRingGlyphComps++;
    }
    if (!isTinyDash && !isSmallRing && area >= 0.003 * totalPixels && fill >= 0.42) {
      solidLargeComps++;
    }
  }

  if (
    maxEdtRatio > 0.0145 ||
    fgRatio > 0.135 ||
    (cvW > 0.44 && ratio90_25 > 2.4) ||
    solidLargeComps >= 2 ||
    nonRingGlyphComps >= 8 ||
    (totalComps >= 18 && nonDashComps >= 10)
  ) {
    return 'contour_logo';
  }
  return 'cad_centerline';
}

export function extractSkeletonChains(
  skel: Uint8Array,
  width: number,
  height: number,
): Array<{ points: Point[]; closed: boolean }> {
  const fg = new Set<number>();
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (skel[row + x] > 0) fg.add(row + x);
    }
  }
  if (fg.size === 0) return [];

  const adj = new Map<number, Set<number>>();
  for (const key of fg) {
    const x = key % width;
    const y = (key - x) / width;
    const nbrs = new Set<number>();
    for (const [dx, dy] of NEIGHBORS_8) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
        const nKey = ny * width + nx;
        if (fg.has(nKey)) nbrs.add(nKey);
      }
    }
    adj.set(key, nbrs);
  }

  for (const key of fg) {
    const x = key % width;
    const y = (key - x) / width;
    const nKey = y > 0 ? (y - 1) * width + x : -1;
    const sKey = y + 1 < height ? (y + 1) * width + x : -1;
    const wKey = x > 0 ? y * width + (x - 1) : -1;
    const eKey = x + 1 < width ? y * width + (x + 1) : -1;
    const pairs: Array<[boolean, number, number]> = [
      [fg.has(nKey) && fg.has(eKey), nKey, eKey],
      [fg.has(nKey) && fg.has(wKey), nKey, wKey],
      [fg.has(sKey) && fg.has(eKey), sKey, eKey],
      [fg.has(sKey) && fg.has(wKey), sKey, wKey],
    ];
    for (const [cond, a, b] of pairs) {
      if (cond) {
        adj.get(a)?.delete(b);
        adj.get(b)?.delete(a);
      }
    }
  }

  const adjList = new Map<number, number[]>();
  for (const [k, set] of adj.entries()) {
    adjList.set(k, Array.from(set).sort((a, b) => a - b));
  }

  const visitedEdges = new Set<string>();
  const edgeKey = (a: number, b: number) => (a <= b ? `${a}:${b}` : `${b}:${a}`);
  const toPoint = (k: number): Point => {
    const x = k % width;
    return { x, y: (k - x) / width };
  };

  const chains: Array<{ points: Point[]; closed: boolean }> = [];
  const nodes: number[] = [];
  for (const [k, nbrs] of adjList.entries()) {
    if (nbrs.length !== 2) nodes.push(k);
  }

  for (const start of nodes) {
    for (const nxt of adjList.get(start) || []) {
      const ek = edgeKey(start, nxt);
      if (visitedEdges.has(ek)) continue;
      visitedEdges.add(ek);
      const chain: Point[] = [toPoint(start), toPoint(nxt)];
      let prev = start;
      let curr = nxt;
      while ((adjList.get(curr)?.length ?? 0) === 2) {
        const [n0, n1] = adjList.get(curr)!;
        const cand = n0 === prev ? n1 : n0;
        const ek2 = edgeKey(curr, cand);
        if (visitedEdges.has(ek2)) break;
        visitedEdges.add(ek2);
        chain.push(toPoint(cand));
        prev = curr;
        curr = cand;
      }
      const closed = curr === start && chain.length >= 4;
      if (closed) chain.pop();
      if (chain.length >= 3) chains.push({ points: chain, closed });
    }
  }

  for (const [start, nbrs] of adjList.entries()) {
    if (nbrs.length !== 2) continue;
    for (const nxt of nbrs) {
      const ek = edgeKey(start, nxt);
      if (visitedEdges.has(ek)) continue;
      visitedEdges.add(ek);
      const chain: Point[] = [toPoint(start), toPoint(nxt)];
      let prev = start;
      let curr = nxt;
      while (true) {
        const curNbrs = adjList.get(curr);
        if (!curNbrs || curNbrs.length !== 2) break;
        const cand = curNbrs[0] === prev ? curNbrs[1] : curNbrs[0];
        if (cand === start) {
          visitedEdges.add(edgeKey(curr, cand));
          break;
        }
        const ek2 = edgeKey(curr, cand);
        if (visitedEdges.has(ek2)) break;
        visitedEdges.add(ek2);
        chain.push(toPoint(cand));
        prev = curr;
        curr = cand;
      }
      if (chain.length >= 4) chains.push({ points: chain, closed: true });
    }
  }
  return chains;
}

function rdpOpen(pts: Point[], epsilon: number): Point[] {
  if (pts.length <= 2) return pts;
  let maxDist = -1;
  let splitIdx = 0;
  const first = pts[0];
  const last = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = perpendicularDistance(pts[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }
  if (maxDist > epsilon) {
    const left = rdpOpen(pts.slice(0, splitIdx + 1), epsilon);
    const right = rdpOpen(pts.slice(splitIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

export function approxPolyDp(pts: Point[], closed: boolean, epsilon: number): Point[] {
  if (pts.length < 3) return pts;
  if (!closed) return rdpOpen(pts, epsilon);
  let maxDist = -1;
  let splitA = 0;
  let splitB = Math.floor(pts.length / 2);
  for (let i = 0; i < pts.length; i++) {
    const opp = (i + Math.floor(pts.length / 2)) % pts.length;
    const d = Math.hypot(pts[opp].x - pts[i].x, pts[opp].y - pts[i].y);
    if (d > maxDist) {
      maxDist = d;
      splitA = i;
      splitB = opp;
    }
  }
  const rotated = [...pts.slice(splitA), ...pts.slice(0, splitA)];
  const bIdx = (splitB - splitA + pts.length) % pts.length;
  const half1 = rdpOpen(rotated.slice(0, bIdx + 1), epsilon);
  const half2 = rdpOpen([...rotated.slice(bIdx), rotated[0]], epsilon);
  const combined = [...half1.slice(0, -1), ...half2.slice(0, -1)];
  return combined.length >= 3 ? combined : pts.slice(0, 3);
}

export function snapOrthogonal45(
  pts: Point[],
  closed: boolean,
  tolDeg = 5.0,
): Point[] {
  if (pts.length < 2) return pts;
  const snapped = pts.map((p) => ({ x: p.x, y: p.y }));
  const n = snapped.length;
  const segCount = closed ? n : n - 1;
  for (let i = 0; i < segCount; i++) {
    const j = (i + 1) % n;
    const p0 = snapped[i];
    const p1 = snapped[j];
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) continue;
    const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
    const nearest45 = Math.round(angleDeg / 45) * 45;
    if (Math.abs(angleDeg - nearest45) <= tolDeg) {
      const rad = (nearest45 * Math.PI) / 180;
      if (!(closed && j === 0)) {
        snapped[j].x = p0.x + len * Math.cos(rad);
        snapped[j].y = p0.y + len * Math.sin(rad);
      }
    }
  }
  return snapped;
}

function rotateClosedForArcs(pts: Point[]): Point[] {
  const n = pts.length;
  if (n < 8) return pts;
  const step = Math.max(3, Math.min(18, Math.floor(n / 18)));
  let sharpestIdx = 0;
  let sharpestDot = 2;
  let flattestIdx = 0;
  let flattestDot = -2;
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - step + n) % n];
    const curr = pts[i];
    const next = pts[(i + step) % n];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < 1e-4 || l2 < 1e-4) continue;
    const dot = (v1x * v2x + v1y * v2y) / (l1 * l2);
    if (dot < sharpestDot) {
      sharpestDot = dot;
      sharpestIdx = i;
    }
    if (dot > flattestDot) {
      flattestDot = dot;
      flattestIdx = i;
    }
  }
  const bestIdx = sharpestDot < 0.72 ? sharpestIdx : flattestIdx;
  return [...pts.slice(bestIdx), ...pts.slice(0, bestIdx)];
}

export function isSmoothCircularArc(
  segment: Point[],
  cx: number,
  cy: number,
  r: number,
  minSweepDeg = 40,
  checkPolyGate = true,
  minRadiusPx = 12,
): boolean {
  const segLen = perimeter(segment, false);
  if (segment.length < 12 || r < minRadiusPx) return false;
  if (checkPolyGate && segLen < 24) return false;

  const p0 = segment[0];
  const p1 = segment[segment.length - 1];
  const chordLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  let maxSagitta = 0;
  for (let i = 1; i < segment.length - 1; i++) {
    const d = perpendicularDistance(segment[i], p0, p1);
    if (d > maxSagitta) maxSagitta = d;
  }
  if (maxSagitta < (minSweepDeg >= 35 ? 3.0 : 0.35)) return false;

  const angles: number[] = [];
  for (let i = 0; i < segment.length; i++) {
    angles.push(Math.atan2(segment[i].y - cy, segment[i].x - cx));
  }
  let totalSweep = 0;
  let posSteps = 0;
  let negSteps = 0;
  for (let i = 1; i < angles.length; i++) {
    let da = angles[i] - angles[i - 1];
    while (da > Math.PI) da -= 2 * Math.PI;
    while (da < -Math.PI) da += 2 * Math.PI;
    totalSweep += da;
    if (da > 0.004) posSteps++;
    if (da < -0.004) negSteps++;
  }
  const absSweepDeg = (Math.abs(totalSweep) * 180) / Math.PI;
  if (absSweepDeg < minSweepDeg) return false;
  if (posSteps > 0 && negSteps > 0 && Math.min(posSteps, negSteps) > 3) return false;

  if (checkPolyGate) {
    const eps = Math.max(0.4, 0.008 * segLen);
    const poly = approxPolyDp(segment, false, eps);
    const polyErr = maxPolylineDeviation(segment, poly);
    if (polyErr <= 1.2) return false;
  }

  if (segment.length >= 16) {
    const step = Math.max(4, Math.min(12, Math.floor(segment.length / 8)));
    for (let k = step; k < segment.length - step; k++) {
      const a = segment[k - step];
      const b = segment[k];
      const c = segment[k + step];
      const v1x = b.x - a.x;
      const v1y = b.y - a.y;
      const v2x = c.x - b.x;
      const v2y = c.y - b.y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 > 2 && l2 > 2) {
        const cosT = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
        if ((Math.acos(cosT) * 180) / Math.PI > 34) return false;
      }
    }
  }

  if (minSweepDeg >= 35) {
    if (checkPolyGate && segLen < minRadiusPx * 2.4 && absSweepDeg < 75) return false;

    if (segment.length >= 24) {
      const q1 = Math.floor(segment.length * 0.25);
      const q3 = Math.ceil(segment.length * 0.75);
      let mid50Sagitta = 0;
      for (let i = q1 + 1; i < Math.min(q3, segment.length); i++) {
        mid50Sagitta = Math.max(
          mid50Sagitta,
          perpendicularDistance(segment[i], segment[q1], segment[q3]),
        );
      }
      if (mid50Sagitta < Math.max(1.2, r * 0.015)) return false;
    }

    const midIdx = Math.floor(segment.length / 2);
    let leftBulge = 0;
    for (let i = 1; i < midIdx; i++) {
      leftBulge = Math.max(leftBulge, perpendicularDistance(segment[i], p0, segment[midIdx]));
    }
    let rightBulge = 0;
    for (let i = midIdx + 1; i < segment.length - 1; i++) {
      rightBulge = Math.max(rightBulge, perpendicularDistance(segment[i], segment[midIdx], p1));
    }
    if (
      chordLen > 4 &&
      (leftBulge < Math.max(1.0, r * 0.012) || rightBulge < Math.max(1.0, r * 0.012))
    ) {
      return false;
    }
  }
  return true;
}

export function enforceSlotArcTangency(
  inSeg: Point[] | null,
  outSeg: Point[] | null,
  pStart: Point,
  pEnd: Point,
  r: number,
  arcLen?: number,
): { pStart: Point; pEnd: Point; rTan: number } {
  if (inSeg && inSeg.length >= 2 && outSeg && outSeg.length >= 2) {
    const pIn0 = inSeg[inSeg.length - 2];
    const pIn1 = inSeg[inSeg.length - 1];
    const pOut0 = outSeg[0];
    const pOut1 = outSeg[1];
    let ux1 = pIn1.x - pIn0.x;
    let uy1 = pIn1.y - pIn0.y;
    let ux2 = pOut1.x - pOut0.x;
    let uy2 = pOut1.y - pOut0.y;
    const l1 = Math.hypot(ux1, uy1);
    const l2 = Math.hypot(ux2, uy2);
    if (l1 > 2 && l2 > 2) {
      ux1 /= l1;
      uy1 /= l1;
      ux2 /= l2;
      uy2 /= l2;
      if (ux1 * ux2 + uy1 * uy2 < -0.92) {
        const nx = -uy1;
        const ny = ux1;
        const signedGap = (pOut0.x - pIn1.x) * nx + (pOut0.y - pIn1.y) * ny;
        const wallGap = Math.abs(signedGap);
        const halfGap = wallGap * 0.5;
        const isSlotSemicircle =
          wallGap > 4 &&
          Math.abs(r - halfGap) <= wallGap * 0.35 &&
          (arcLen === undefined || arcLen <= 1.25 * Math.PI * r);
        if (isSlotSemicircle) {
          const rTan = halfGap;
          const tProj = ((pOut0.x - pIn1.x) * ux1 + (pOut0.y - pIn1.y) * uy1) * 0.5;
          const newStart: Point = { x: pIn1.x + tProj * ux1, y: pIn1.y + tProj * uy1 };
          const signN = signedGap >= 0 ? 1 : -1;
          const newEnd: Point = {
            x: newStart.x + signN * wallGap * nx,
            y: newStart.y + signN * wallGap * ny,
          };
          return { pStart: newStart, pEnd: newEnd, rTan };
        }
      }
    }
  }
  const chord = Math.hypot(pEnd.x - pStart.x, pEnd.y - pStart.y);
  return { pStart, pEnd, rTan: Math.max(r, chord * 0.5 + 1e-4) };
}

function buildPathWithArcs(
  rawPts: Point[],
  closed: boolean,
  scaleMm: number,
  epsilonPx: number,
  upscaleFactor = 1,
): { d: string; arcCount: number } {
  let ptsWork = closed ? rotateClosedForArcs(rawPts) : rawPts;
  if (closed && ptsWork.length >= 3) {
    ptsWork = [...ptsWork, ptsWork[0]];
  }
  const n = ptsWork.length;
  if (n < 2) return { d: '', arcCount: 0 };

  const minRadiusPx = Math.max(12, 5 * upscaleFactor);
  const baseSeed = Math.max(24, Math.round(12 * upscaleFactor));
  const seedSpans = [baseSeed * 3, baseSeed * 2, baseSeed];

  const arcSpans: Array<{ startIdx: number; endIdx: number; cx: number; cy: number; r: number }> = [];
  let i = 0;
  while (i < n - 14) {
    const probeEnd = Math.min(n - 1, i + baseSeed);
    const pA = ptsWork[i];
    const pB = ptsWork[probeEnd];
    let probeSagitta = 0;
    for (let k = i + 1; k < probeEnd; k++) {
      probeSagitta = Math.max(probeSagitta, perpendicularDistance(ptsWork[k], pA, pB));
    }

    if (probeSagitta < 0.45 && i + baseSeed * 2 < n) {
      const pC = ptsWork[i + baseSeed * 2];
      let wideSagitta = 0;
      for (let k = i + 1; k < i + baseSeed * 2; k += 2) {
        wideSagitta = Math.max(wideSagitta, perpendicularDistance(ptsWork[k], pA, pC));
      }
      if (wideSagitta < 0.7) {
        i += baseSeed;
        continue;
      }
    }

    let wideEnd = Math.min(n, i + baseSeed);
    let initFit: { cx: number; cy: number; r: number; maxError: number } | null = null;
    for (const spanLen of seedSpans) {
      if (i + spanLen > n && spanLen > baseSeed) continue;
      const candEnd = Math.min(n, i + spanLen);
      const segCand = ptsWork.slice(i, candEnd);
      if (segCand.length < 14) continue;
      const fit = fitCircleKasa(segCand);
      if (
        fit !== null &&
        fit.r >= minRadiusPx &&
        fit.maxError <= Math.min(2.2, Math.max(1.3, fit.r * 0.02)) &&
        (probeSagitta >= 0.45 || segCand.length >= 24) &&
        isSmoothCircularArc(segCand, fit.cx, fit.cy, fit.r, 5, false, minRadiusPx)
      ) {
        wideEnd = candEnd;
        initFit = fit;
        break;
      }
    }

    if (!initFit) {
      i += probeSagitta < 0.45 ? 8 : 3;
      continue;
    }

    let bestEnd = wideEnd;
    let bestFit = initFit;
    let stepEnd = wideEnd + 12;
    while (stepEnd <= n) {
      const seg = ptsWork.slice(i, stepEnd);
      const fit = fitCircleKasa(seg);
      if (
        fit &&
        fit.r >= minRadiusPx &&
        fit.maxError <= Math.max(2.4, fit.r * 0.035) &&
        isSmoothCircularArc(seg, fit.cx, fit.cy, fit.r, 5, false, minRadiusPx)
      ) {
        bestEnd = stepEnd;
        bestFit = fit;
        if (stepEnd === n) break;
        stepEnd = Math.min(n, stepEnd + 12);
      } else {
        break;
      }
    }

    while (bestEnd < n) {
      const seg = ptsWork.slice(i, bestEnd + 1);
      const fit = fitCircleKasa(seg);
      if (
        fit &&
        fit.r >= minRadiusPx &&
        fit.maxError <= Math.max(2.4, fit.r * 0.035) &&
        isSmoothCircularArc(seg, fit.cx, fit.cy, fit.r, 5, false, minRadiusPx)
      ) {
        bestEnd += 1;
        bestFit = fit;
      } else {
        break;
      }
    }

    const finalSeg = ptsWork.slice(i, bestEnd);
    if (isSmoothCircularArc(finalSeg, bestFit.cx, bestFit.cy, bestFit.r, 40, true, minRadiusPx)) {
      arcSpans.push({
        startIdx: i,
        endIdx: bestEnd - 1,
        cx: bestFit.cx,
        cy: bestFit.cy,
        r: bestFit.r,
      });
      i = bestEnd - 1;
    } else {
      i += 3;
    }
  }

  if (arcSpans.length === 0) {
    const basePts = closed ? rawPts : ptsWork;
    const poly = snapOrthogonal45(approxPolyDp(basePts, closed, epsilonPx), closed);
    if (poly.length < 2) return { d: '', arcCount: 0 };
    const cmds = [`M${formatCoord(poly[0].x * scaleMm)} ${formatCoord(poly[0].y * scaleMm)}`];
    for (let k = 1; k < poly.length; k++) {
      cmds.push(`L${formatCoord(poly[k].x * scaleMm)} ${formatCoord(poly[k].y * scaleMm)}`);
    }
    if (closed) cmds.push('Z');
    return { d: cmds.join(''), arcCount: 0 };
  }

  const straightPieces: Point[][] = [];
  let cursor = 0;
  for (const span of arcSpans) {
    if (span.startIdx > cursor) {
      const segPoly = snapOrthogonal45(
        approxPolyDp(ptsWork.slice(cursor, span.startIdx + 1), false, epsilonPx),
        false,
      );
      straightPieces.push(segPoly);
    } else {
      straightPieces.push([ptsWork[cursor]]);
    }
    cursor = span.endIdx;
  }
  const tailPoly =
    cursor < n - 1
      ? snapOrthogonal45(approxPolyDp(ptsWork.slice(cursor), false, epsilonPx), false)
      : [ptsWork[n - 1]];

  const adjArcs: Array<{
    pStart: Point;
    pEnd: Point;
    rTan: number;
    largeFlag: number;
    sweepFlag: number;
  }> = [];

  for (let idx = 0; idx < arcSpans.length; idx++) {
    const span = arcSpans[idx];
    const inSeg = straightPieces[idx];
    const outSeg = idx + 1 < straightPieces.length ? straightPieces[idx + 1] : tailPoly;
    const arcLen = perimeter(ptsWork.slice(span.startIdx, span.endIdx + 1), false);
    const tan = enforceSlotArcTangency(
      inSeg.length >= 2 ? inSeg : null,
      outSeg.length >= 2 ? outSeg : null,
      ptsWork[span.startIdx],
      ptsWork[span.endIdx],
      span.r,
      arcLen,
    );
    if (inSeg.length >= 2) inSeg[inSeg.length - 1] = tan.pStart;
    if (outSeg.length >= 2) outSeg[0] = tan.pEnd;

    const pMid = ptsWork[Math.floor((span.startIdx + span.endIdx) / 2)];
    const v1x = pMid.x - tan.pStart.x;
    const v1y = pMid.y - tan.pStart.y;
    const v2x = tan.pEnd.x - pMid.x;
    const v2y = tan.pEnd.y - pMid.y;
    const sweepFlag = v1x * v2y - v1y * v2x > 0 ? 1 : 0;
    const largeFlag = arcLen > Math.PI * tan.rTan ? 1 : 0;
    adjArcs.push({ ...tan, largeFlag, sweepFlag });
  }

  const firstPt = straightPieces[0][0] ?? ptsWork[0];
  const cmds: string[] = [
    `M${formatCoord(firstPt.x * scaleMm)} ${formatCoord(firstPt.y * scaleMm)}`,
  ];
  for (let idx = 0; idx < adjArcs.length; idx++) {
    const segPoly = straightPieces[idx];
    for (let k = 1; k < segPoly.length; k++) {
      cmds.push(`L${formatCoord(segPoly[k].x * scaleMm)} ${formatCoord(segPoly[k].y * scaleMm)}`);
    }
    const a = adjArcs[idx];
    const rMm = formatCoord(a.rTan * scaleMm);
    cmds.push(
      `A${rMm} ${rMm} 0 ${a.largeFlag} ${a.sweepFlag} ${formatCoord(a.pEnd.x * scaleMm)} ${formatCoord(a.pEnd.y * scaleMm)}`,
    );
  }
  if (tailPoly.length >= 2) {
    const tailLimit = closed && tailPoly.length > 2 ? tailPoly.length - 1 : tailPoly.length;
    for (let k = 1; k < tailLimit; k++) {
      cmds.push(`L${formatCoord(tailPoly[k].x * scaleMm)} ${formatCoord(tailPoly[k].y * scaleMm)}`);
    }
  }
  if (closed) cmds.push('Z');
  return { d: cmds.join(''), arcCount: adjArcs.length };
}

// ==============================================================================
// Contour / Logo Mode (Sub-pixel Marching Squares -> Corner Split >38° -> C/L)
// ==============================================================================

function dedupeContour(pts: Point[], minStep = 0.28): Point[] {
  if (pts.length <= 4) return pts;
  const cleaned: Point[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = cleaned[cleaned.length - 1];
    if (Math.hypot(pts[i].x - prev.x, pts[i].y - prev.y) >= minStep) {
      cleaned.push(pts[i]);
    }
  }
  if (cleaned.length > 3) {
    const first = cleaned[0];
    const last = cleaned[cleaned.length - 1];
    if (Math.hypot(first.x - last.x, first.y - last.y) < minStep) {
      cleaned.pop();
    }
  }
  return cleaned;
}

function findSubpixelContours(
  inkField: Uint8Array,
  width: number,
  height: number,
  isoLevel: number,
): Point[][] {
  // Continuous sub-pixel Marching Squares with exact topological edge keys and +0.5 pixel-center shift.
  const val = (x: number, y: number): number => {
    if (x < 0 || x >= width || y < 0 || y >= height) return 0;
    return inkField[y * width + x];
  };

  const interp = (v0: number, v1: number): number => {
    const dv = v1 - v0;
    if (Math.abs(dv) < 1e-6) return 0.5;
    const t = (isoLevel - v0) / dv;
    return t < 0.01 ? 0.01 : t > 0.99 ? 0.99 : t;
  };

  const outMap = new Map<string, { toKey: string; pt: Point }>();

  const emit = (kA: string, kB: string, ptB: Point) => {
    outMap.set(kA, { toKey: kB, pt: ptB });
  };

  for (let y = -1; y < height; y++) {
    for (let x = -1; x < width; x++) {
      const tl = val(x, y);
      const tr = val(x + 1, y);
      const br = val(x + 1, y + 1);
      const bl = val(x, y + 1);

      const code =
        ((tl >= isoLevel ? 1 : 0) << 3) |
        ((tr >= isoLevel ? 1 : 0) << 2) |
        ((br >= isoLevel ? 1 : 0) << 1) |
        (bl >= isoLevel ? 1 : 0);

      if (code === 0 || code === 15) continue;

      const kTop = `H:${x}:${y}`;
      const kRight = `V:${x + 1}:${y}`;
      const kBottom = `H:${x}:${y + 1}`;
      const kLeft = `V:${x}:${y}`;

      const ptTop = (): Point => ({ x: x + interp(tl, tr) + 0.5, y: y + 0.5 });
      const ptRight = (): Point => ({ x: x + 1.5, y: y + interp(tr, br) + 0.5 });
      const ptBottom = (): Point => ({ x: x + interp(bl, br) + 0.5, y: y + 1.5 });
      const ptLeft = (): Point => ({ x: x + 0.5, y: y + interp(tl, bl) + 0.5 });

      switch (code) {
        case 1:
          emit(kLeft, kBottom, ptBottom());
          break;
        case 2:
          emit(kBottom, kRight, ptRight());
          break;
        case 3:
          emit(kLeft, kRight, ptRight());
          break;
        case 4:
          emit(kRight, kTop, ptTop());
          break;
        case 5: {
          const center = (tl + tr + br + bl) * 0.25;
          if (center >= isoLevel) {
            emit(kLeft, kTop, ptTop());
            emit(kRight, kBottom, ptBottom());
          } else {
            emit(kLeft, kBottom, ptBottom());
            emit(kRight, kTop, ptTop());
          }
          break;
        }
        case 6:
          emit(kBottom, kTop, ptTop());
          break;
        case 7:
          emit(kLeft, kTop, ptTop());
          break;
        case 8:
          emit(kTop, kLeft, ptLeft());
          break;
        case 9:
          emit(kTop, kBottom, ptBottom());
          break;
        case 10: {
          const center = (tl + tr + br + bl) * 0.25;
          if (center >= isoLevel) {
            emit(kTop, kRight, ptRight());
            emit(kBottom, kLeft, ptLeft());
          } else {
            emit(kTop, kLeft, ptLeft());
            emit(kBottom, kRight, ptRight());
          }
          break;
        }
        case 11:
          emit(kTop, kRight, ptRight());
          break;
        case 12:
          emit(kRight, kLeft, ptLeft());
          break;
        case 13:
          emit(kRight, kBottom, ptBottom());
          break;
        case 14:
          emit(kBottom, kLeft, ptLeft());
          break;
      }
    }
  }

  const visited = new Set<string>();
  const contours: Point[][] = [];

  for (const startKey of outMap.keys()) {
    if (visited.has(startKey)) continue;
    const loop: Point[] = [];
    let currKey = startKey;
    while (!visited.has(currKey)) {
      const edge = outMap.get(currKey);
      if (!edge) break;
      visited.add(currKey);
      loop.push(edge.pt);
      currKey = edge.toKey;
    }
    if (currKey === startKey && loop.length >= 6) {
      contours.push(dedupeContour(loop));
    }
  }
  return contours;
}

function pointInPolygon(pt: Point, poly: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    if (yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

export function findSharpCorners(pts: Point[], angleThresholdDeg = 38): number[] {
  const n = pts.length;
  if (n < 8) return [];
  const totalPerim = perimeter(pts, true);
  const windowPx = Math.max(3.5, Math.min(10.0, totalPerim * 0.045));
  const angles = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    let acc = 0;
    let idxB = i;
    let steps = 0;
    while (acc < windowPx && steps < n / 3) {
      const nxtB = (idxB - 1 + n) % n;
      acc += Math.hypot(pts[idxB].x - pts[nxtB].x, pts[idxB].y - pts[nxtB].y);
      idxB = nxtB;
      steps++;
    }

    acc = 0;
    let idxF = i;
    steps = 0;
    while (acc < windowPx && steps < n / 3) {
      const nxtF = (idxF + 1) % n;
      acc += Math.hypot(pts[nxtF].x - pts[idxF].x, pts[nxtF].y - pts[idxF].y);
      idxF = nxtF;
      steps++;
    }

    const prev = pts[idxB];
    const curr = pts[i];
    const next = pts[idxF];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 > 1e-4 && l2 > 1e-4) {
      const cosT = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
      angles[i] = (Math.acos(cosT) * 180) / Math.PI;
    }
  }

  const corners: number[] = [];
  const nmsPx = windowPx * 0.65;
  for (let i = 0; i < n; i++) {
    if (angles[i] <= angleThresholdDeg) continue;
    let isPeak = true;
    for (const dir of [-1, 1] as const) {
      let acc = 0;
      let j = i;
      let steps = 0;
      while (acc < nmsPx && steps < n / 3) {
        const nj = (j + dir + n) % n;
        acc += Math.hypot(pts[nj].x - pts[j].x, pts[nj].y - pts[j].y);
        j = nj;
        steps++;
        if (j === i) break;
        if (angles[j] > angles[i] || (angles[j] === angles[i] && dir < 0)) {
          isPeak = false;
          break;
        }
      }
      if (!isPeak) break;
    }
    if (isPeak) corners.push(i);
  }
  return corners;
}

function unitVec(dx: number, dy: number): Point {
  const mag = Math.hypot(dx, dy);
  return mag < 1e-8 ? { x: 1, y: 0 } : { x: dx / mag, y: dy / mag };
}

function evalCubic(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t2 * t * p3.x,
    y: mt2 * mt * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t2 * t * p3.y,
  };
}

function evalCubicD1(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const mt = 1 - t;
  return {
    x: 3 * mt * mt * (p1.x - p0.x) + 6 * mt * t * (p2.x - p1.x) + 3 * t * t * (p3.x - p2.x),
    y: 3 * mt * mt * (p1.y - p0.y) + 6 * mt * t * (p2.y - p1.y) + 3 * t * t * (p3.y - p2.y),
  };
}

function evalCubicD2(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const mt = 1 - t;
  return {
    x: 6 * mt * (p2.x - 2 * p1.x + p0.x) + 6 * t * (p3.x - 2 * p2.x + p1.x),
    y: 6 * mt * (p2.y - 2 * p1.y + p0.y) + 6 * t * (p3.y - 2 * p2.y + p1.y),
  };
}

function chordParams(seg: Point[]): Float64Array {
  const n = seg.length;
  const u = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    u[i] = u[i - 1] + Math.hypot(seg[i].x - seg[i - 1].x, seg[i].y - seg[i - 1].y);
  }
  const totalLen = u[n - 1];
  if (totalLen < 1e-6) {
    for (let i = 0; i < n; i++) u[i] = i / Math.max(1, n - 1);
  } else {
    for (let i = 0; i < n; i++) u[i] /= totalLen;
  }
  return u;
}

function estimateEndpointTangents(seg: Point[]): [Point, Point] {
  const n = seg.length;
  const p0 = seg[0];
  const p1 = seg[n - 1];
  const span = Math.max(1, Math.min(7, Math.floor(n / 4)));
  let dx1 = 0;
  let dy1 = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let k = 1; k <= span; k++) {
    const w = 1 / k;
    dx1 += w * (seg[k].x - p0.x);
    dy1 += w * (seg[k].y - p0.y);
    dx2 += w * (seg[n - 1 - k].x - p1.x);
    dy2 += w * (seg[n - 1 - k].y - p1.y);
  }
  return [unitVec(dx1, dy1), unitVec(dx2, dy2)];
}

function fitCubicBezierSingle(
  seg: Point[],
  tHat1: Point,
  tHat2: Point,
  u?: Float64Array,
): [Point, Point, Point, Point] {
  const p0 = seg[0];
  const p3 = seg[seg.length - 1];
  const n = seg.length;
  if (n <= 3) {
    const chord = Math.hypot(p3.x - p0.x, p3.y - p0.y) / 3;
    return [
      p0,
      { x: p0.x + tHat1.x * chord, y: p0.y + tHat1.y * chord },
      { x: p3.x + tHat2.x * chord, y: p3.y + tHat2.y * chord },
      p3,
    ];
  }

  const params = u ?? chordParams(seg);
  let c00 = 0;
  let c01 = 0;
  let c11 = 0;
  let x0 = 0;
  let x1 = 0;
  for (let i = 0; i < n; i++) {
    const ti = params[i];
    const mt = 1 - ti;
    const b0 = mt * mt * mt;
    const b1 = 3 * mt * mt * ti;
    const b2 = 3 * mt * ti * ti;
    const b3 = ti * ti * ti;

    const a1x = tHat1.x * b1;
    const a1y = tHat1.y * b1;
    const a2x = tHat2.x * b2;
    const a2y = tHat2.y * b2;

    c00 += a1x * a1x + a1y * a1y;
    c01 += a1x * a2x + a1y * a2y;
    c11 += a2x * a2x + a2y * a2y;

    const tx = seg[i].x - (p0.x * (b0 + b1) + p3.x * (b2 + b3));
    const ty = seg[i].y - (p0.y * (b0 + b1) + p3.y * (b2 + b3));
    x0 += a1x * tx + a1y * ty;
    x1 += a2x * tx + a2y * ty;
  }

  const det = c00 * c11 - c01 * c01;
  let alpha1 = 0;
  let alpha2 = 0;
  if (Math.abs(det) > 1e-8) {
    alpha1 = (x0 * c11 - x1 * c01) / det;
    alpha2 = (c00 * x1 - c01 * x0) / det;
  }

  const chord = Math.hypot(p3.x - p0.x, p3.y - p0.y);
  if (alpha1 < 1e-4 || alpha2 < 1e-4 || alpha1 > chord * 1.5 || alpha2 > chord * 1.5) {
    alpha1 = chord / 3;
    alpha2 = chord / 3;
  }

  return [
    p0,
    { x: p0.x + tHat1.x * alpha1, y: p0.y + tHat1.y * alpha1 },
    { x: p3.x + tHat2.x * alpha2, y: p3.y + tHat2.y * alpha2 },
    p3,
  ];
}

function reparameterizeCubic(
  seg: Point[],
  b0: Point,
  b1: Point,
  b2: Point,
  b3: Point,
  u: Float64Array,
): Float64Array {
  const out = new Float64Array(u);
  for (let i = 1; i < seg.length - 1; i++) {
    const ui = out[i];
    const q = evalCubic(b0, b1, b2, b3, ui);
    const q1 = evalCubicD1(b0, b1, b2, b3, ui);
    const q2 = evalCubicD2(b0, b1, b2, b3, ui);
    const dx = q.x - seg[i].x;
    const dy = q.y - seg[i].y;
    const num = dx * q1.x + dy * q1.y;
    const den = q1.x * q1.x + q1.y * q1.y + dx * q2.x + dy * q2.y;
    if (Math.abs(den) > 1e-8) {
      out[i] = Math.max(0, Math.min(1, ui - num / den));
    }
  }
  return out;
}

export function fitContourSegment(
  seg: Point[],
  maxErrorPx = 0.65,
  depth = 0,
  maxDepth = 6,
): Array<{ kind: 'L'; p: Point } | { kind: 'C'; cp1: Point; cp2: Point; p: Point }> {
  if (seg.length < 2) return [];
  const p0 = seg[0];
  const p1 = seg[seg.length - 1];
  let maxLineErr = 0;
  for (let i = 1; i < seg.length - 1; i++) {
    maxLineErr = Math.max(maxLineErr, perpendicularDistance(seg[i], p0, p1));
  }
  if (seg.length <= 2 || maxLineErr <= 0.35) {
    return [{ kind: 'L', p: p1 }];
  }

  const [tHat1, tHat2] = estimateEndpointTangents(seg);
  let u = chordParams(seg);
  let [b0, b1, b2, b3] = fitCubicBezierSingle(seg, tHat1, tHat2, u);

  const measureDev = (c0: Point, c1: Point, c2: Point, c3: Point, params: Float64Array) => {
    let bestErr = 0;
    let bestIdx = Math.floor(seg.length / 2);
    for (let i = 1; i < seg.length - 1; i++) {
      const ep = evalCubic(c0, c1, c2, c3, params[i]);
      const err = Math.hypot(seg[i].x - ep.x, seg[i].y - ep.y);
      if (err > bestErr) {
        bestErr = err;
        bestIdx = i;
      }
    }
    return { bestErr, bestIdx };
  };

  let { bestErr: maxErr, bestIdx: splitIdx } = measureDev(b0, b1, b2, b3, u);
  if (maxErr > maxErrorPx && seg.length >= 6) {
    for (let iter = 0; iter < 2; iter++) {
      const uNext = reparameterizeCubic(seg, b0, b1, b2, b3, u);
      const [c0, c1, c2, c3] = fitCubicBezierSingle(seg, tHat1, tHat2, uNext);
      const devNext = measureDev(c0, c1, c2, c3, uNext);
      if (devNext.bestErr < maxErr) {
        u = uNext;
        b0 = c0;
        b1 = c1;
        b2 = c2;
        b3 = c3;
        maxErr = devNext.bestErr;
        splitIdx = devNext.bestIdx;
        if (maxErr <= maxErrorPx) break;
      } else {
        break;
      }
    }
  }

  if (maxErr <= maxErrorPx || depth >= maxDepth || seg.length < 6) {
    return [{ kind: 'C', cp1: b1, cp2: b2, p: b3 }];
  }

  splitIdx = Math.max(2, Math.min(seg.length - 3, splitIdx));
  return [
    ...fitContourSegment(seg.slice(0, splitIdx + 1), maxErrorPx, depth + 1, maxDepth),
    ...fitContourSegment(seg.slice(splitIdx), maxErrorPx, depth + 1, maxDepth),
  ];
}

function sliceCyclic(pts: Point[], startIdx: number, endIdx: number): Point[] {
  const n = pts.length;
  if (n === 0) return [];
  if (endIdx > startIdx) return pts.slice(startIdx, endIdx + 1);
  return [...pts.slice(startIdx), ...pts.slice(0, endIdx + 1)];
}

function matchDpIndices(pts: Point[], poly: Point[]): number[] {
  const n = pts.length;
  const used = new Set<number>();
  const matched: number[] = [];
  for (const v of poly) {
    let bestIdx = -1;
    let bestD2 = Infinity;
    for (let idx = 0; idx < n; idx++) {
      if (used.has(idx)) continue;
      const dx = pts[idx].x - v.x;
      const dy = pts[idx].y - v.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = idx;
        if (d2 < 1e-8) break;
      }
    }
    if (bestIdx >= 0) {
      used.add(bestIdx);
      matched.push(bestIdx);
    }
  }
  matched.sort((a, b) => a - b);
  if (matched.length < 3 && n >= 3) {
    return [0, Math.floor(n / 3), Math.floor((2 * n) / 3)];
  }
  return matched;
}

export function fitClosedContourHybrid(
  pts: Point[],
  scaleMm: number,
): { d: string; bezierCount: number } {
  const n = pts.length;
  if (n < 3) return { d: '', bezierCount: 0 };

  const dpPoly = approxPolyDp(pts, true, 0.5);
  const indices = matchDpIndices(pts, dpPoly);

  // Step 1: Merge consecutive collinear DP chords (turn < 3.5 deg, combined max dev <= 0.55px).
  let changed = true;
  while (changed && indices.length > 3) {
    changed = false;
    const m = indices.length;
    for (let k = 0; k < m; k++) {
      if (indices.length <= 3) break;
      const prevIdx = indices[(k - 1 + m) % m];
      const currIdx = indices[k];
      const nextIdx = indices[(k + 1) % m];
      const pa = pts[prevIdx];
      const pb = pts[currIdx];
      const pc = pts[nextIdx];
      const v1x = pb.x - pa.x;
      const v1y = pb.y - pa.y;
      const v2x = pc.x - pb.x;
      const v2y = pc.y - pb.y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 < 1e-4 || l2 < 1e-4) {
        indices.splice(k, 1);
        changed = true;
        break;
      }
      const cosT = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
      const turnDeg = (Math.acos(cosT) * 180) / Math.PI;
      if (turnDeg < 3.5) {
        const sub = sliceCyclic(pts, prevIdx, nextIdx);
        let maxDev = 0;
        for (let si = 1; si < sub.length - 1; si++) {
          maxDev = Math.max(maxDev, perpendicularDistance(sub[si], pa, pc));
        }
        if (maxDev <= 0.55) {
          indices.splice(k, 1);
          changed = true;
          break;
        }
      }
    }
  }

  const m = indices.length;
  const chordDirs: Array<{ ux: number; uy: number; len: number }> = [];
  for (let k = 0; k < m; k++) {
    const pa = pts[indices[k]];
    const pb = pts[indices[(k + 1) % m]];
    const dx = pb.x - pa.x;
    const dy = pb.y - pa.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) chordDirs.push({ ux: 1, uy: 0, len: 0 });
    else chordDirs.push({ ux: dx / len, uy: dy / len, len });
  }

  const turnBetween = (ca: number, cb: number): number => {
    const a = chordDirs[((ca % m) + m) % m];
    const b = chordDirs[((cb % m) + m) % m];
    if (a.len < 1e-4 || b.len < 1e-4) return 0;
    const cosT = Math.max(-1, Math.min(1, a.ux * b.ux + a.uy * b.uy));
    return (Math.acos(cosT) * 180) / Math.PI;
  };

  // Step 2: Classify straight edges using curve-safe gate (rejects large-radius circular chords).
  const isStraight = new Array<boolean>(m).fill(false);
  for (let k = 0; k < m; k++) {
    const { ux, uy, len: chordLen } = chordDirs[k];
    if (chordLen < 10) continue;
    const pa = pts[indices[k]];
    const sub = sliceCyclic(pts, indices[k], indices[(k + 1) % m]);
    let maxDev = 0;
    let sumSigned = 0;
    const interiorCount = Math.max(0, sub.length - 2);
    for (let si = 1; si < sub.length - 1; si++) {
      const signed = (sub[si].x - pa.x) * -uy + (sub[si].y - pa.y) * ux;
      const absD = Math.abs(signed);
      if (absD > maxDev) maxDev = absD;
      sumSigned += signed;
    }
    const meanSigned = interiorCount > 0 ? Math.abs(sumSigned / interiorCount) : 0;
    const inTurn = turnBetween(k - 1, k);
    const outTurn = turnBetween(k, k + 1);
    if (
      maxDev <= 0.55 &&
      meanSigned <= 0.24 &&
      (chordLen >= 36 || inTurn >= 18 || outTurn >= 18)
    ) {
      isStraight[k] = true;
    }
  }

  // Step 2.5: Collapse tiny (<=9px) anti-aliased corner rounding between adjacent straight edges
  // to their exact line-intersection corner so sharp rectangular borders emit zero C micro-segments.
  const snappedPts: Point[] = indices.map((idx) => ({ x: pts[idx].x, y: pts[idx].y }));

  const lineIntersection = (a1: Point, a2: Point, b1: Point, b2: Point): Point | null => {
    const d1x = a2.x - a1.x;
    const d1y = a2.y - a1.y;
    const d2x = b2.x - b1.x;
    const d2y = b2.y - b1.y;
    const det = d1x * d2y - d1y * d2x;
    if (Math.abs(det) < 1e-6) return null;
    const rx = b1.x - a1.x;
    const ry = b1.y - a1.y;
    const t = (rx * d2y - ry * d2x) / det;
    return { x: a1.x + t * d1x, y: a1.y + t * d1y };
  };

  let collapsed = true;
  while (collapsed && indices.length >= 4) {
    collapsed = false;
    const cm = indices.length;
    for (let k = 0; k < cm; k++) {
      if (isStraight[k]) continue;
      const prevK = (k - 1 + cm) % cm;
      if (!isStraight[prevK]) continue;

      let runEnd = k;
      let steps = 0;
      while (!isStraight[runEnd] && steps < 4) {
        runEnd = (runEnd + 1) % cm;
        steps++;
      }
      if (!isStraight[runEnd] || runEnd === prevK || steps >= 4) continue;

      const pGapStart = snappedPts[k];
      const pGapEnd = snappedPts[runEnd];
      const gapPts = sliceCyclic(pts, indices[k], indices[runEnd]);
      const gapLen = perimeter(gapPts, false);
      if (gapLen > 9) continue;

      const a1 = snappedPts[prevK];
      const a2 = pGapStart;
      const b1 = pGapEnd;
      const b2 = snappedPts[(runEnd + 1) % cm];
      const l1 = Math.hypot(a2.x - a1.x, a2.y - a1.y);
      const l2 = Math.hypot(b2.x - b1.x, b2.y - b1.y);
      if (l1 < 1e-4 || l2 < 1e-4) continue;
      const cosT = Math.max(
        -1,
        Math.min(1, ((a2.x - a1.x) * (b2.x - b1.x) + (a2.y - a1.y) * (b2.y - b1.y)) / (l1 * l2)),
      );
      const turnDeg = (Math.acos(cosT) * 180) / Math.PI;
      if (turnDeg < 18 || turnDeg > 155) continue;

      const inter = lineIntersection(a1, a2, b1, b2);
      if (!inter) continue;
      if (Math.hypot(inter.x - pGapStart.x, inter.y - pGapStart.y) > 6) continue;
      if (Math.hypot(inter.x - pGapEnd.x, inter.y - pGapEnd.y) > 6) continue;

      snappedPts[runEnd] = inter;
      const toRemove: number[] = [];
      for (let off = 0; off < steps; off++) {
        toRemove.push((k + off) % cm);
      }
      toRemove.sort((u, v) => v - u);
      for (const rIdx of toRemove) {
        indices.splice(rIdx, 1);
        isStraight.splice(rIdx, 1);
        snappedPts.splice(rIdx, 1);
      }
      collapsed = true;
      break;
    }
  }

  const mAfter = indices.length;

  // Step 3: Snap near-horizontal / near-vertical straight edges (< 0.5 deg tilt).
  const tanHalfDeg = Math.tan((0.5 * Math.PI) / 180);
  for (let k = 0; k < mAfter; k++) {
    if (!isStraight[k]) continue;
    const nk = (k + 1) % mAfter;
    const p0 = snappedPts[k];
    const p1 = snappedPts[nk];
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    if (adx > 1e-4 && ady <= adx * tanHalfDeg) {
      const yMid = 0.5 * (p0.y + p1.y);
      p0.y = yMid;
      p1.y = yMid;
    } else if (ady > 1e-4 && adx <= ady * tanHalfDeg) {
      const xMid = 0.5 * (p0.x + p1.x);
      p0.x = xMid;
      p1.x = xMid;
    }
  }

  const sharpCorners = new Set<number>(findSharpCorners(pts, 38));
  const anyStraight = isStraight.some(Boolean);
  if (!anyStraight && sharpCorners.size === 0) {
    sharpCorners.add(0);
    sharpCorners.add(Math.floor(n / 2));
  }

  type ContourOp = { kind: 'L'; p: Point } | { kind: 'C'; cp1: Point; cp2: Point; p: Point };
  const rawOps: ContourOp[] = [];
  let startPt: Point;

  if (!anyStraight) {
    const sortedSc = Array.from(sharpCorners).sort((a, b) => a - b);
    const startC = sortedSc[0];
    const ptsRot = [...pts.slice(startC), ...pts.slice(0, startC)];
    const cornersRot = sortedSc.map((c) => (c - startC + n) % n).sort((a, b) => a - b);
    startPt = ptsRot[0];
    for (let ci = 0; ci < cornersRot.length; ci++) {
      const a = cornersRot[ci];
      const b = cornersRot[(ci + 1) % cornersRot.length];
      const span = b > a ? ptsRot.slice(a, b + 1) : [...ptsRot.slice(a), ...ptsRot.slice(0, b + 1)];
      rawOps.push(...fitContourSegment(span, 0.65, 0, 6));
    }
  } else {
    const firstS = isStraight.indexOf(true);
    const rotIndices = firstS > 0 ? [...indices.slice(firstS), ...indices.slice(0, firstS)] : indices;
    const rotStraight =
      firstS > 0 ? [...isStraight.slice(firstS), ...isStraight.slice(0, firstS)] : isStraight;
    const rotSnapped =
      firstS > 0 ? [...snappedPts.slice(firstS), ...snappedPts.slice(0, firstS)] : snappedPts;

    startPt = rotSnapped[0];
    let k = 0;
    while (k < mAfter) {
      if (rotStraight[k]) {
        rawOps.push({ kind: 'L', p: rotSnapped[(k + 1) % mAfter] });
        k++;
      } else {
        const runStartK = k;
        while (k < mAfter && !rotStraight[k]) k++;
        const runEndK = k % mAfter;
        const idxStart = rotIndices[runStartK];
        const idxEnd = rotIndices[runEndK];
        const curvePts = sliceCyclic(pts, idxStart, idxEnd);
        if (curvePts.length >= 2) {
          curvePts[0] = rotSnapped[runStartK];
          curvePts[curvePts.length - 1] = rotSnapped[runEndK];
          const internalSplits: number[] = [];
          for (let pos = 4; pos < curvePts.length - 4; pos++) {
            const origIdx = (idxStart + pos) % n;
            if (sharpCorners.has(origIdx)) internalSplits.push(pos);
          }
          const splitBounds = [0, ...internalSplits, curvePts.length - 1];
          for (let si = 0; si < splitBounds.length - 1; si++) {
            const subSpan = curvePts.slice(splitBounds[si], splitBounds[si + 1] + 1);
            rawOps.push(...fitContourSegment(subSpan, 0.65, 0, 6));
          }
        }
      }
    }
  }

  // Post-pass: merge consecutive collinear L commands (< 0.5 deg turn, <= 0.3px deviation).
  const mergedOps: ContourOp[] = [];
  for (const op of rawOps) {
    if (op.kind === 'L' && mergedOps.length > 0 && mergedOps[mergedOps.length - 1].kind === 'L') {
      const prevEnd = mergedOps[mergedOps.length - 1].p;
      const prevStart = mergedOps.length >= 2 ? mergedOps[mergedOps.length - 2].p : startPt;
      const nxtEnd = op.p;
      const v1x = prevEnd.x - prevStart.x;
      const v1y = prevEnd.y - prevStart.y;
      const v2x = nxtEnd.x - prevEnd.x;
      const v2y = nxtEnd.y - prevEnd.y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 > 1e-4 && l2 > 1e-4) {
        const cosT = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
        const turnDeg = (Math.acos(cosT) * 180) / Math.PI;
        if (turnDeg < 0.5 && perpendicularDistance(prevEnd, prevStart, nxtEnd) <= 0.3) {
          mergedOps[mergedOps.length - 1] = { kind: 'L', p: nxtEnd };
          continue;
        }
      }
    }
    mergedOps.push(op);
  }

  let curFx = formatCoord(startPt.x * scaleMm);
  let curFy = formatCoord(startPt.y * scaleMm);
  const cmds: string[] = [`M${curFx} ${curFy}`];
  let bezierCount = 0;

  for (const op of mergedOps) {
    if (op.kind === 'L') {
      const nx = formatCoord(op.p.x * scaleMm);
      const ny = formatCoord(op.p.y * scaleMm);
      if (nx === curFx && ny === curFy) continue;
      if (ny === curFy) cmds.push(`H${nx}`);
      else if (nx === curFx) cmds.push(`V${ny}`);
      else cmds.push(`L${nx} ${ny}`);
      curFx = nx;
      curFy = ny;
    } else {
      const nx = formatCoord(op.p.x * scaleMm);
      const ny = formatCoord(op.p.y * scaleMm);
      cmds.push(
        `C${formatCoord(op.cp1.x * scaleMm)} ${formatCoord(op.cp1.y * scaleMm)} ` +
          `${formatCoord(op.cp2.x * scaleMm)} ${formatCoord(op.cp2.y * scaleMm)} ` +
          `${nx} ${ny}`,
      );
      curFx = nx;
      curFy = ny;
      bezierCount++;
    }
  }
  cmds.push('Z');
  return { d: cmds.join(''), bezierCount };
}

function vectorizeContourLogoMode(
  preprocessed: CncPreprocessResult,
  scaleMm: number,
): { outerPaths: CncPath[]; holePaths: CncPath[]; bezierCount: number; embeddedHoleCount: number } {
  const rawContours = findSubpixelContours(
    preprocessed.inkField,
    preprocessed.width,
    preprocessed.height,
    preprocessed.isoLevel,
  );
  const minPerim = Math.max(18, 8 * preprocessed.upscaleFactor);
  const minArea = Math.max(24, 6 * preprocessed.upscaleFactor * preprocessed.upscaleFactor);

  const validLoops: Array<{ pts: Point[]; area: number }> = [];
  for (const pts of rawContours) {
    if (pts.length < 6 || perimeter(pts, true) < minPerim) continue;
    const area = polygonArea(pts);
    if (area < minArea) continue;
    validLoops.push({ pts, area });
  }

  const numLoops = validLoops.length;
  const depths = new Int32Array(numLoops);
  const enclosingLists: number[][] = Array.from({ length: numLoops }, () => []);
  const fittedD: string[] = new Array(numLoops).fill('');
  let bezierCount = 0;

  for (let i = 0; i < numLoops; i++) {
    const { pts, area } = validLoops[i];
    const probe = pts[0];
    const enc: number[] = [];
    for (let j = 0; j < numLoops; j++) {
      if (i === j || validLoops[j].area <= area) continue;
      if (pointInPolygon(probe, validLoops[j].pts)) enc.push(j);
    }
    enclosingLists[i] = enc;
    depths[i] = enc.length;

    const fitted = fitClosedContourHybrid(pts, scaleMm);
    fittedD[i] = fitted.d;
    bezierCount += fitted.bezierCount;
  }

  const childrenByOuter = new Map<number, string[]>();
  for (let i = 0; i < numLoops; i++) {
    if (depths[i] % 2 === 0 && fittedD[i]) {
      childrenByOuter.set(i, []);
    }
  }

  let embeddedHoleCount = 0;
  for (let i = 0; i < numLoops; i++) {
    if (depths[i] % 2 !== 1 || !fittedD[i]) continue;
    const parentDepth = depths[i] - 1;
    let candidates = enclosingLists[i].filter(
      (j) => depths[j] === parentDepth && childrenByOuter.has(j),
    );
    if (candidates.length === 0) {
      candidates = enclosingLists[i].filter((j) => childrenByOuter.has(j));
    }
    if (candidates.length > 0) {
      let owner = candidates[0];
      let minAreaOwner = validLoops[owner].area;
      for (let c = 1; c < candidates.length; c++) {
        const candIdx = candidates[c];
        if (validLoops[candIdx].area < minAreaOwner) {
          minAreaOwner = validLoops[candIdx].area;
          owner = candIdx;
        }
      }
      childrenByOuter.get(owner)!.push(fittedD[i]);
      embeddedHoleCount++;
    }
  }

  const outerPaths: CncPath[] = [];
  for (let i = 0; i < numLoops; i++) {
    const childList = childrenByOuter.get(i);
    if (!childList) continue;
    outerPaths.push({
      d: [fittedD[i], ...childList].join(' '),
      layer: 'outer_profile',
      fill: '#000000',
      fillRule: 'evenodd',
      stroke: 'none',
    });
  }

  return { outerPaths, holePaths: [], bezierCount, embeddedHoleCount };
}

export function vectorizeCncRaster(
  source: RasterBuffer,
  targetWidthMm = 100,
  mode: EngineMode = 'auto',
  cachedPreprocessed?: CncPreprocessResult,
): CncVectorResult {
  if (!(targetWidthMm > 0)) {
    throw new Error('Target Physical Width (mm) must be greater than 0.');
  }
  const t0 = performance.now();

  // Stage 1: 3x-4x bicubic upscale + bilateral smoothing + Otsu + Euclidean Distance Transform
  const preprocessed = cachedPreprocessed ?? preprocessForCnc(source);
  const resolvedMode: ResolvedMode =
    mode === 'auto'
      ? detectEngineMode(
          preprocessed.binaryMask,
          preprocessed.edt,
          preprocessed.width,
          preprocessed.height,
        )
      : mode;

  const scaleMm = targetWidthMm / preprocessed.width;
  const heightMm = preprocessed.height * scaleMm;

  const outerCircles: CncCircle[] = [];
  let outerPaths: CncPath[] = [];
  const holeCircles: CncCircle[] = [];
  let holePaths: CncPath[] = [];
  const featurePaths: CncPath[] = [];
  let arcCount = 0;
  let bezierCount = 0;
  let embeddedHoleCount = 0;

  if (resolvedMode === 'contour_logo') {
    const contourOut = vectorizeContourLogoMode(preprocessed, scaleMm);
    outerPaths = contourOut.outerPaths;
    holePaths = contourOut.holePaths;
    bezierCount = contourOut.bezierCount;
    embeddedHoleCount = contourOut.embeddedHoleCount;
  } else {
    // Stage 2A (CAD Centerline): EDT ridge extraction + exact circles + tangent-enforced arcs
    const skel = extractEdtRidgeSkeleton(
      preprocessed.binaryMask,
      preprocessed.edt,
      preprocessed.width,
      preprocessed.height,
    );
    const chains = extractSkeletonChains(skel, preprocessed.width, preprocessed.height);

    const closedLoops: Array<{ points: Point[]; area: number }> = [];
    const openChains: Point[][] = [];
    const minLenPx = Math.max(6, 4 * preprocessed.upscaleFactor);
    for (const chain of chains) {
      if (perimeter(chain.points, chain.closed) < minLenPx) continue;
      if (chain.closed) {
        closedLoops.push({ points: chain.points, area: polygonArea(chain.points) });
      } else {
        openChains.push(chain.points);
      }
    }

    let outerIdx = -1;
    let maxArea = -1;
    for (let idx = 0; idx < closedLoops.length; idx++) {
      if (closedLoops[idx].area > maxArea) {
        maxArea = closedLoops[idx].area;
        outerIdx = idx;
      }
    }

    const epsClosed = Math.max(1.4, 0.9 * preprocessed.upscaleFactor);
    const epsOpen = Math.max(1.2, 0.8 * preprocessed.upscaleFactor);

    for (let idx = 0; idx < closedLoops.length; idx++) {
      const { points } = closedLoops[idx];
      const smoothPoly = approxPolyDp(
        points,
        true,
        Math.max(0.75, 0.45 * preprocessed.upscaleFactor),
      );
      const smoothArea = polygonArea(smoothPoly);
      const smoothPerim = perimeter(smoothPoly, true);
      const circularity =
        smoothPerim > 0 ? (4 * Math.PI * smoothArea) / (smoothPerim * smoothPerim) : 0;
      const layer: CncLayerName = idx === outerIdx ? 'outer_profile' : 'holes';

      if (circularity > 0.9) {
        const fit = fitCircleKasa(points);
        if (fit && fit.maxError <= Math.max(2.2, fit.r * 0.05)) {
          const circle: CncCircle = {
            cx: fit.cx * scaleMm,
            cy: fit.cy * scaleMm,
            r: fit.r * scaleMm,
            layer,
          };
          if (layer === 'outer_profile') outerCircles.push(circle);
          else holeCircles.push(circle);
          continue;
        }
      }

      const built = buildPathWithArcs(
        points,
        true,
        scaleMm,
        epsClosed,
        preprocessed.upscaleFactor,
      );
      arcCount += built.arcCount;
      if (built.d) {
        if (layer === 'outer_profile') outerPaths.push({ d: built.d, layer });
        else holePaths.push({ d: built.d, layer });
      }
    }

    for (const pts of openChains) {
      const built = buildPathWithArcs(
        pts,
        false,
        scaleMm,
        epsOpen,
        preprocessed.upscaleFactor,
      );
      arcCount += built.arcCount;
      if (built.d) featurePaths.push({ d: built.d, layer: 'features' });
    }
  }

  // Stage 3: CAD-Ready SVG output in mm
  const widthMmRounded = Number(formatCoord(targetWidthMm));
  const heightMmRounded = Number(formatCoord(heightMm));
  const svg = serializeCncSvg({
    widthMm: widthMmRounded,
    heightMm: heightMmRounded,
    outerCircles,
    outerPaths,
    holeCircles,
    holePaths,
    featurePaths,
  });

  const elapsedMs = performance.now() - t0;

  return {
    svg,
    widthMm: widthMmRounded,
    heightMm: heightMmRounded,
    pixelWidth: preprocessed.width,
    pixelHeight: preprocessed.height,
    originalWidth: preprocessed.originalWidth,
    originalHeight: preprocessed.originalHeight,
    upscaleFactor: preprocessed.upscaleFactor,
    requestedMode: mode,
    resolvedMode,
    outerCount: outerCircles.length + outerPaths.length,
    holeCount:
      resolvedMode === 'contour_logo'
        ? embeddedHoleCount
        : holeCircles.length + holePaths.length,
    featureCount: featurePaths.length,
    circleCount: outerCircles.length + holeCircles.length,
    arcCount,
    bezierCount,
    otsuThreshold: preprocessed.otsuThreshold,
    svgBytes: new TextEncoder().encode(svg).length,
    elapsedMs,
    preprocessed,
  };
}
