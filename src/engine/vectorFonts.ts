import { CncLayerName, Point } from './types';
import {
  buildContourFromPoints,
  ContourEntity,
  GlyphEntity,
  layerToOperationType,
  PrimitiveGeometryEntity,
} from './vectorDocument';

export type VectorFontId =
  | 'din_mittelschrift'
  | 'din_engschrift'
  | 'eurostile_bold'
  | 'stencil_gothic'
  | 'army_stencil'
  | 'iso_simplex';

export interface VectorFontSpec {
  id: VectorFontId;
  name: string;
  styleTag: string;
  metalSafe: boolean;
  singleLine: boolean;
  defaultAspect: number;
  strokeRatio: number;
  defaultAdvance: number;
  description: string;
}

export const VECTOR_FONT_CATALOG: readonly VectorFontSpec[] = [
  {
    id: 'stencil_gothic',
    name: 'Stencil Gothic (Bridged)',
    styleTag: 'Metal-Safe Stencil',
    metalSafe: true,
    singleLine: false,
    defaultAspect: 0.72,
    strokeRatio: 0.16,
    defaultAdvance: 0.72,
    description: 'Zero-island bridged cutout letters — enclosed loops stay welded to sheet.',
  },
  {
    id: 'army_stencil',
    name: 'Industrial Army Stencil (Bridged)',
    styleTag: 'Heavy Metal-Safe Stencil',
    metalSafe: true,
    singleLine: false,
    defaultAspect: 0.84,
    strokeRatio: 0.21,
    defaultAdvance: 0.84,
    description: 'Bold industrial plate stencil with wide structural bridges.',
  },
  {
    id: 'din_mittelschrift',
    name: 'DIN 1451 Mittelschrift',
    styleTag: 'Standard Engineering Sans',
    metalSafe: false,
    singleLine: false,
    defaultAspect: 0.72,
    strokeRatio: 0.16,
    defaultAdvance: 0.72,
    description: 'Balanced metric engineering signage sans-serif.',
  },
  {
    id: 'din_engschrift',
    name: 'DIN 1451 Engschrift',
    styleTag: 'Condensed Industrial Sans',
    metalSafe: false,
    singleLine: false,
    defaultAspect: 0.56,
    strokeRatio: 0.145,
    defaultAdvance: 0.58,
    description: 'Tall condensed industrial plate lettering.',
  },
  {
    id: 'eurostile_bold',
    name: 'Eurostile / Microgramma Bold',
    styleTag: 'Squared Techno Display',
    metalSafe: false,
    singleLine: false,
    defaultAspect: 0.9,
    strokeRatio: 0.2,
    defaultAdvance: 0.88,
    description: 'Wide squared technical badge typography.',
  },
  {
    id: 'iso_simplex',
    name: 'ISO 3098 CAD Simplex',
    styleTag: 'Single-Line Score',
    metalSafe: true,
    singleLine: true,
    defaultAspect: 0.68,
    strokeRatio: 0.08,
    defaultAdvance: 0.68,
    description: 'Single-pass centerline engraving strokes on score layer.',
  },
];

export const DROPOUT_ISLAND_CHARS = new Set([
  'A',
  'B',
  'D',
  'O',
  'P',
  'Q',
  'R',
  '0',
  '4',
  '6',
  '8',
  '9',
  'a',
  'b',
  'd',
  'e',
  'g',
  'o',
  'p',
  'q',
  '#',
  '&',
  '@',
]);

export interface TextFabricationSafetyReport {
  metalSafe: boolean;
  singleLine: boolean;
  bridgedApplied: boolean;
  dropoutChars: string[];
  islandCount: number;
  summary: string;
}

export function getVectorFontSpec(fontId: VectorFontId): VectorFontSpec {
  return VECTOR_FONT_CATALOG.find((f) => f.id === fontId) ?? VECTOR_FONT_CATALOG[0];
}

export function analyzeTextFabricationSafety(
  text: string,
  fontId: VectorFontId,
  autoBridge = false,
): TextFabricationSafetyReport {
  const spec = getVectorFontSpec(fontId);
  const bridgedApplied = spec.metalSafe && !spec.singleLine ? true : autoBridge && !spec.singleLine;
  if (spec.singleLine) {
    return {
      metalSafe: true,
      singleLine: true,
      bridgedApplied: false,
      dropoutChars: [],
      islandCount: 0,
      summary: 'Single-line score strokes (zero cut dropouts)',
    };
  }
  const found: string[] = [];
  let islands = 0;
  for (const ch of text) {
    if (DROPOUT_ISLAND_CHARS.has(ch)) {
      if (!found.includes(ch)) found.push(ch);
      islands += ch === 'B' || ch === '8' || ch === '&' || ch === '#' ? 2 : 1;
    }
  }
  if (bridgedApplied) {
    return {
      metalSafe: true,
      singleLine: false,
      bridgedApplied: true,
      dropoutChars: [],
      islandCount: 0,
      summary:
        found.length > 0
          ? `Metal-safe bridged (${found.join(', ')} split cleanly, 0 dropouts)`
          : 'Metal-safe bridged (0 enclosed islands)',
    };
  }
  return {
    metalSafe: found.length === 0,
    singleLine: false,
    bridgedApplied: false,
    dropoutChars: found,
    islandCount: islands,
    summary:
      found.length > 0
        ? `Warning: ${islands} enclosed island${islands === 1 ? '' : 's'} in (${found.join(', ')}) will drop out when cut`
        : 'No enclosed counter islands in text',
  };
}

// ============================================================================
// Normalized Glyph Primitives [0..advance, 0..1] (0=cap top, 1=baseline)
// ============================================================================

interface PolyGlyphDef {
  advance: number;
  /** Centerline strokes for single-line ISO CAD Simplex & OCR template rendering */
  strokes: Array<Array<[number, number]>>;
  /** Optional explicit standard closed contours: first is outer, subsequent are counter holes */
  standardContours?: Array<Array<[number, number]>>;
  /** Optional explicit bridged closed contours (zero inner holes) */
  bridgedContours?: Array<Array<[number, number]>>;
  /** Optional open polylines to stroke directly for bridged mode instead of raw polygons */
  bridgedStrokes?: Array<Array<[number, number]>>;
}

function strokePolylineToClosedPolygon(
  pts: Array<[number, number]>,
  halfWidth: number,
): Array<[number, number]> {
  if (pts.length < 2) return [];
  const clean: Array<[number, number]> = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = clean[clean.length - 1];
    if (Math.hypot(pts[i][0] - prev[0], pts[i][1] - prev[1]) > 1e-4) {
      clean.push(pts[i]);
    }
  }
  if (clean.length < 2) return [];

  const n = clean.length;
  const normals: Array<[number, number]> = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = clean[i + 1][0] - clean[i][0];
    const dy = clean[i + 1][1] - clean[i][1];
    const len = Math.hypot(dx, dy) || 1;
    normals.push([-dy / len, dx / len]);
  }

  const leftSide: Array<[number, number]> = [];
  const rightSide: Array<[number, number]> = [];

  for (let i = 0; i < n; i++) {
    if (i === 0) {
      const [nx, ny] = normals[0];
      leftSide.push([clean[0][0] + nx * halfWidth, clean[0][1] + ny * halfWidth]);
      rightSide.push([clean[0][0] - nx * halfWidth, clean[0][1] - ny * halfWidth]);
    } else if (i === n - 1) {
      const [nx, ny] = normals[n - 2];
      leftSide.push([clean[n - 1][0] + nx * halfWidth, clean[n - 1][1] + ny * halfWidth]);
      rightSide.push([clean[n - 1][0] - nx * halfWidth, clean[n - 1][1] - ny * halfWidth]);
    } else {
      const [n1x, n1y] = normals[i - 1];
      const [n2x, n2y] = normals[i];
      let bx = n1x + n2x;
      let by = n1y + n2y;
      const blen = Math.hypot(bx, by);
      if (blen < 0.2) {
        leftSide.push([clean[i][0] + n1x * halfWidth, clean[i][1] + n1y * halfWidth]);
        leftSide.push([clean[i][0] + n2x * halfWidth, clean[i][1] + n2y * halfWidth]);
        rightSide.push([clean[i][0] - n1x * halfWidth, clean[i][1] - n1y * halfWidth]);
        rightSide.push([clean[i][0] - n2x * halfWidth, clean[i][1] - n2y * halfWidth]);
      } else {
        bx /= blen;
        by /= blen;
        const cosHalf = Math.max(0.45, n1x * bx + n1y * by);
        const miter = Math.min(1.8, 1 / cosHalf) * halfWidth;
        leftSide.push([clean[i][0] + bx * miter, clean[i][1] + by * miter]);
        rightSide.push([clean[i][0] - bx * miter, clean[i][1] - by * miter]);
      }
    }
  }

  return [...leftSide, ...rightSide.reverse()];
}

function makeRoundedRectLoop(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rx: number,
  ry: number,
): Array<[number, number]> {
  const crx = Math.min(rx, (x1 - x0) * 0.48);
  const cry = Math.min(ry, (y1 - y0) * 0.48);
  if (crx <= 0.01 || cry <= 0.01) {
    return [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
    ];
  }
  const pts: Array<[number, number]> = [];
  const steps = 3;
  const corners: Array<{ cx: number; cy: number; a0: number; a1: number }> = [
    { cx: x1 - crx, cy: y0 + cry, a0: -Math.PI / 2, a1: 0 },
    { cx: x1 - crx, cy: y1 - cry, a0: 0, a1: Math.PI / 2 },
    { cx: x0 + crx, cy: y1 - cry, a0: Math.PI / 2, a1: Math.PI },
    { cx: x0 + crx, cy: y0 + cry, a0: Math.PI, a1: Math.PI * 1.5 },
  ];
  for (const c of corners) {
    for (let k = 0; k <= steps; k++) {
      const a = c.a0 + ((c.a1 - c.a0) * k) / steps;
      pts.push([c.cx + Math.cos(a) * crx, c.cy + Math.sin(a) * cry]);
    }
  }
  return pts;
}

function buildGlyphDefinition(
  ch: string,
  spec: VectorFontSpec,
  gapRatio: number,
): PolyGlyphDef {
  const sw = Math.max(0.08, Math.min(0.24, spec.strokeRatio));
  const hw = sw * 0.5;
  const w = spec.defaultAspect;
  const g = Math.max(0.04, Math.min(0.14, gapRatio));
  const rCorner = spec.id === 'eurostile_bold' ? 0.14 : 0.09;

  // Lowercase handling: crisp geometric x-height [0.28..1.0], ascenders to 0, descenders to 1.18
  const isLower = ch >= 'a' && ch <= 'z';
  const upper = isLower ? ch.toUpperCase() : ch;

  // Compute y-bounds for lowercase x-height vs uppercase cap-height
  const yTop = isLower ? 0.28 : 0;
  const yMid = isLower ? 0.62 : 0.5;
  const yBot = 1.0;

  // Explicitly modeled counter-bearing & branched glyphs for precision + zero-island bridging
  switch (upper) {
    case ' ':
      return { advance: w * 0.55, strokes: [] };

    case 'O':
    case '0': {
      const gw = w;
      const top = isLower ? 0.28 : 0;
      const cx = gw * 0.5;
      const cy = (top + 1) * 0.5;
      const rx = gw * 0.5 - hw;
      const ry = (1 - top) * 0.5 - hw;
      const centerLoop: Array<[number, number]> = [];
      for (let i = 0; i <= 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        centerLoop.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
      }

      const outerO = makeRoundedRectLoop(0, top, gw, 1, gw * 0.42, (1 - top) * 0.34);
      const innerO = makeRoundedRectLoop(
        sw,
        top + sw,
        gw - sw,
        1 - sw,
        Math.max(0.04, gw * 0.42 - sw),
        Math.max(0.04, (1 - top) * 0.34 - sw),
      ).reverse();

      // Bridged: left C-arc & right C-arc split vertically at x = cx ± g/2
      const halfGap = g * 0.52;
      const leftArc: Array<[number, number]> = [
        [cx - halfGap, top + hw],
        [gw * 0.24, top + hw],
        [hw, top + (1 - top) * 0.22],
        [hw, 1 - (1 - top) * 0.22],
        [gw * 0.24, 1 - hw],
        [cx - halfGap, 1 - hw],
      ];
      const rightArc: Array<[number, number]> = [
        [cx + halfGap, top + hw],
        [gw * 0.76, top + hw],
        [gw - hw, top + (1 - top) * 0.22],
        [gw - hw, 1 - (1 - top) * 0.22],
        [gw * 0.76, 1 - hw],
        [cx + halfGap, 1 - hw],
      ];

      const slash =
        upper === '0' && !isLower
          ? [[[gw * 0.28, 0.76], [gw * 0.72, 0.24]] as Array<[number, number]>]
          : [];

      return {
        advance: gw,
        strokes: [centerLoop, ...slash],
        standardContours: [outerO, innerO],
        bridgedStrokes: [leftArc, rightArc],
      };
    }

    case 'A': {
      const gw = w;
      if (isLower) {
        const outerA: Array<[number, number]> = [
          [0.08 * gw, 0.36],
          [0.32 * gw, 0.28],
          [gw - 0.14 * gw, 0.28],
          [gw, 0.42],
          [gw, 1.0],
          [gw - sw, 1.0],
          [gw - sw, 0.92],
          [0.72 * gw, 1.0],
          [0.14 * gw, 1.0],
          [0, 0.86],
          [0, 0.66],
          [0.16 * gw, 0.56],
          [gw - sw, 0.56],
          [gw - sw, 0.44],
          [0.16 * gw, 0.44],
        ];
        const innerA = makeRoundedRectLoop(sw, 0.66, gw - sw, 0.88, 0.04, 0.04).reverse();
        const rightStem: Array<[number, number]> = [
          [0.18 * gw, 0.36],
          [gw - hw, 0.36],
          [gw - hw, 1.0],
        ];
        const leftBowl: Array<[number, number]> = [
          [gw - sw - g, 0.6],
          [hw, 0.6],
          [hw, 0.92],
          [gw - sw - g, 0.92],
        ];
        return {
          advance: gw,
          strokes: [
            [[0.12 * gw, 0.36], [gw - hw, 0.36], [gw - hw, 1.0]],
            [[gw - hw, 0.6], [hw, 0.6], [hw, 0.94], [gw - hw, 0.94]],
          ],
          standardContours: [outerA, innerA],
          bridgedStrokes: [rightStem, leftBowl],
        };
      }

      const cx = gw * 0.5;
      const legFootW = sw * 1.06;
      const outerA: Array<[number, number]> = [
        [0, 1.0],
        [cx - hw * 0.85, 0],
        [cx + hw * 0.85, 0],
        [gw, 1.0],
        [gw - legFootW, 1.0],
        [gw - legFootW - 0.08 * gw, 0.72],
        [legFootW + 0.08 * gw, 0.72],
        [legFootW, 1.0],
      ];
      const innerA: Array<[number, number]> = [
        [cx, 0.22],
        [legFootW + 0.11 * gw, 0.6],
        [gw - legFootW - 0.11 * gw, 0.6],
      ];
      const halfG = g * 0.55;
      const leftA: Array<[number, number]> = [
        [0, 1.0],
        [cx - halfG - hw * 0.6, 0],
        [cx - halfG, 0],
        [cx - halfG, 0.18],
        [cx - halfG - 0.04 * gw, 0.6],
        [cx - halfG, 0.6],
        [cx - halfG, 0.72],
        [legFootW + 0.06 * gw, 0.72],
        [legFootW, 1.0],
      ];
      const rightA: Array<[number, number]> = [
        [cx + halfG, 0],
        [cx + halfG + hw * 0.6, 0],
        [gw, 1.0],
        [gw - legFootW, 1.0],
        [gw - legFootW - 0.06 * gw, 0.72],
        [cx + halfG, 0.72],
        [cx + halfG, 0.6],
        [cx + halfG + 0.04 * gw, 0.6],
        [cx + halfG, 0.18],
      ];
      return {
        advance: gw,
        strokes: [
          [[hw, 1.0], [cx, 0.05], [gw - hw, 1.0]],
          [[gw * 0.22, 0.66], [gw * 0.78, 0.66]],
        ],
        standardContours: [outerA, innerA],
        bridgedContours: [leftA, rightA],
      };
    }

    case 'B': {
      const gw = w;
      if (isLower) {
        const outerB: Array<[number, number]> = [
          [0, 0],
          [sw, 0],
          [sw, 0.36],
          [gw * 0.72, 0.32],
          [gw, 0.46],
          [gw, 0.86],
          [gw * 0.72, 1.0],
          [0, 1.0],
        ];
        const innerB = makeRoundedRectLoop(sw, 0.46, gw - sw, 0.86, 0.06, 0.06).reverse();
        const stem: Array<[number, number]> = [
          [hw, 0],
          [hw, 1.0],
        ];
        const bowl: Array<[number, number]> = [
          [sw + g, 0.38],
          [gw - hw, 0.38],
          [gw - hw, 0.92],
          [sw + g, 0.92],
        ];
        return {
          advance: gw,
          strokes: [stem, [[hw, 0.38], [gw - hw, 0.38], [gw - hw, 0.92], [hw, 0.92]]],
          standardContours: [outerB, innerB],
          bridgedStrokes: [stem, bowl],
        };
      }
      const outerB: Array<[number, number]> = [
        [0, 0],
        [gw * 0.78, 0],
        [gw * 0.95, 0.12],
        [gw * 0.95, 0.38],
        [gw * 0.82, 0.48],
        [gw, 0.58],
        [gw, 0.88],
        [gw * 0.8, 1.0],
        [0, 1.0],
      ];
      const topH = makeRoundedRectLoop(sw, sw, gw * 0.76, 0.44, 0.05, 0.05).reverse();
      const botH = makeRoundedRectLoop(sw, 0.56, gw * 0.8, 1 - sw, 0.05, 0.05).reverse();
      const stem: Array<[number, number]> = [
        [hw, 0],
        [hw, 1.0],
      ];
      const topBowl: Array<[number, number]> = [
        [sw + g, hw],
        [gw * 0.88 - hw, hw],
        [gw * 0.88 - hw, 0.46],
        [sw + g, 0.46],
      ];
      const botBowl: Array<[number, number]> = [
        [sw + g, 0.54],
        [gw - hw, 0.54],
        [gw - hw, 1 - hw],
        [sw + g, 1 - hw],
      ];
      return {
        advance: gw,
        strokes: [
          stem,
          [[hw, hw], [gw * 0.82, hw], [gw * 0.82, 0.48], [hw, 0.48]],
          [[hw, 0.48], [gw * 0.9, 0.48], [gw * 0.9, 1 - hw], [hw, 1 - hw]],
        ],
        standardContours: [outerB, topH, botH],
        bridgedStrokes: [stem, topBowl, botBowl],
      };
    }

    case 'D': {
      const gw = w;
      if (isLower) {
        const outerD: Array<[number, number]> = [
          [gw - sw, 0],
          [gw, 0],
          [gw, 1.0],
          [gw * 0.25, 1.0],
          [0, 0.86],
          [0, 0.46],
          [gw * 0.25, 0.32],
          [gw - sw, 0.36],
        ];
        const innerD = makeRoundedRectLoop(sw, 0.46, gw - sw, 0.86, 0.06, 0.06).reverse();
        const stem: Array<[number, number]> = [[gw - hw, 0], [gw - hw, 1.0]];
        const bowl: Array<[number, number]> = [
          [gw - sw - g, 0.38],
          [hw, 0.38],
          [hw, 0.92],
          [gw - sw - g, 0.92],
        ];
        return {
          advance: gw,
          strokes: [stem, [[gw - hw, 0.38], [hw, 0.38], [hw, 0.92], [gw - hw, 0.92]]],
          standardContours: [outerD, innerD],
          bridgedStrokes: [stem, bowl],
        };
      }
      const outerD: Array<[number, number]> = [
        [0, 0],
        [gw * 0.65, 0],
        [gw, 0.2],
        [gw, 0.8],
        [gw * 0.65, 1.0],
        [0, 1.0],
      ];
      const innerD = makeRoundedRectLoop(sw, sw, gw - sw, 1 - sw, 0.09, 0.14).reverse();
      const stem: Array<[number, number]> = [
        [hw, 0],
        [hw, 1.0],
      ];
      const rightC: Array<[number, number]> = [
        [sw + g, hw],
        [gw * 0.66, hw],
        [gw - hw, 0.24],
        [gw - hw, 0.76],
        [gw * 0.66, 1 - hw],
        [sw + g, 1 - hw],
      ];
      return {
        advance: gw,
        strokes: [
          stem,
          [[hw, hw], [gw * 0.66, hw], [gw - hw, 0.24], [gw - hw, 0.76], [gw * 0.66, 1 - hw], [hw, 1 - hw]],
        ],
        standardContours: [outerD, innerD],
        bridgedStrokes: [stem, rightC],
      };
    }

    case 'P': {
      const gw = w * 0.96;
      const top = isLower ? 0.3 : 0;
      const bot = isLower ? 1.16 : 1.0;
      const waist = isLower ? 0.82 : 0.56;
      const outerP: Array<[number, number]> = [
        [0, top],
        [gw * 0.76, top],
        [gw, top + 0.14],
        [gw, waist - 0.12],
        [gw * 0.76, waist],
        [sw, waist],
        [sw, bot],
        [0, bot],
      ];
      const innerP = makeRoundedRectLoop(sw, top + sw, gw - sw, waist - sw, 0.06, 0.06).reverse();
      const stem: Array<[number, number]> = [
        [hw, top],
        [hw, bot],
      ];
      const bowl: Array<[number, number]> = [
        [sw + g, top + hw],
        [gw - hw, top + hw],
        [gw - hw, waist - hw],
        [sw + g, waist - hw],
      ];
      return {
        advance: gw,
        strokes: [
          stem,
          [[hw, top + hw], [gw - hw, top + hw], [gw - hw, waist - hw], [hw, waist - hw]],
        ],
        standardContours: [outerP, innerP],
        bridgedStrokes: [stem, bowl],
      };
    }

    case 'R': {
      if (isLower) {
        return {
          advance: w * 0.78,
          strokes: [
            [[hw, 0.3], [hw, 1.0]],
            [[hw, 0.5], [w * 0.36, 0.34], [w * 0.72, 0.34], [w * 0.72, 0.48]],
          ],
          bridgedStrokes: [
            [[hw, 0.3], [hw, 1.0]],
            [[sw * 0.7, 0.44], [w * 0.38, 0.34], [w * 0.72, 0.34]],
          ],
        };
      }
      const gw = w;
      const waist = 0.55;
      const outerR: Array<[number, number]> = [
        [0, 0],
        [gw * 0.76, 0],
        [gw, 0.13],
        [gw, waist - 0.1],
        [gw * 0.74, waist],
        [gw, 1.0],
        [gw - sw * 1.15, 1.0],
        [gw * 0.54, waist],
        [sw, waist],
        [sw, 1.0],
        [0, 1.0],
      ];
      const innerR = makeRoundedRectLoop(sw, sw, gw - sw, waist - sw, 0.05, 0.05).reverse();
      const stem: Array<[number, number]> = [
        [hw, 0],
        [hw, 1.0],
      ];
      const bowlAndLeg: Array<[number, number]> = [
        [sw + g, hw],
        [gw - hw, hw],
        [gw - hw, waist - hw],
        [sw + g, waist - hw],
      ];
      const legStroke: Array<[number, number]> = [
        [gw * 0.56, waist - hw * 0.4],
        [gw - hw, 1.0],
      ];
      return {
        advance: gw,
        strokes: [
          stem,
          [[hw, hw], [gw - hw, hw], [gw - hw, waist - hw], [hw, waist - hw]],
          [[gw * 0.56, waist], [gw - hw, 1.0]],
        ],
        standardContours: [outerR, innerR],
        bridgedStrokes: [stem, bowlAndLeg, legStroke],
      };
    }

    case 'Q': {
      const gw = w;
      if (isLower) {
        const outerQ: Array<[number, number]> = [
          [gw - sw, 0.3],
          [gw, 0.3],
          [gw, 1.16],
          [gw - sw, 1.16],
          [gw - sw, 0.9],
          [gw * 0.25, 0.94],
          [0, 0.8],
          [0, 0.44],
          [gw * 0.25, 0.3],
        ];
        const innerQ = makeRoundedRectLoop(sw, 0.42, gw - sw, 0.82, 0.05, 0.05).reverse();
        const stem: Array<[number, number]> = [[gw - hw, 0.3], [gw - hw, 1.16]];
        const bowl: Array<[number, number]> = [
          [gw - sw - g, 0.38],
          [hw, 0.38],
          [hw, 0.86],
          [gw - sw - g, 0.86],
        ];
        return {
          advance: gw,
          strokes: [stem, [[gw - hw, 0.38], [hw, 0.38], [hw, 0.86], [gw - hw, 0.86]]],
          standardContours: [outerQ, innerQ],
          bridgedStrokes: [stem, bowl],
        };
      }
      const outerQ = makeRoundedRectLoop(0, 0, gw, 0.96, gw * 0.42, 0.34);
      const innerQ = makeRoundedRectLoop(sw, sw, gw - sw, 0.96 - sw, 0.14, 0.14).reverse();
      const halfGap = g * 0.52;
      return {
        advance: gw,
        strokes: [
          [[gw * 0.5, hw], [hw, 0.25], [hw, 0.72], [gw * 0.5, 0.9], [gw - hw, 0.72], [gw - hw, 0.25], [gw * 0.5, hw]],
          [[gw * 0.55, 0.7], [gw, 1.04]],
        ],
        standardContours: [outerQ, innerQ],
        bridgedStrokes: [
          [
            [gw * 0.5 - halfGap, hw],
            [hw, 0.22],
            [hw, 0.74],
            [gw * 0.5 - halfGap, 0.92],
          ],
          [
            [gw * 0.5 + halfGap, hw],
            [gw - hw, 0.22],
            [gw - hw, 0.74],
            [gw * 0.5 + halfGap, 0.92],
          ],
          [
            [gw * 0.62, 0.74],
            [gw - hw * 0.3, 1.04],
          ],
        ],
      };
    }

    case '4': {
      const gw = w;
      const stemX = gw * 0.76;
      const barY = 0.68;
      const outer4: Array<[number, number]> = [
        [stemX - sw, 0],
        [stemX, 0],
        [stemX, barY - hw],
        [gw, barY - hw],
        [gw, barY + hw],
        [stemX, barY + hw],
        [stemX, 1.0],
        [stemX - sw, 1.0],
        [stemX - sw, barY + hw],
        [0, barY + hw],
        [0, barY - hw],
      ];
      const inner4: Array<[number, number]> = [
        [stemX - sw, 0.22],
        [0.2 * gw, barY - hw],
        [stemX - sw, barY - hw],
      ];
      return {
        advance: gw,
        strokes: [
          [[stemX - hw, 1.0], [stemX - hw, 0.04], [hw, barY], [gw - hw * 0.2, barY]],
        ],
        standardContours: [outer4, inner4],
        bridgedStrokes: [
          [[stemX - sw - g, 0.06], [hw, barY], [stemX - sw - g, barY]],
          [[stemX - hw, 0], [stemX - hw, 1.0]],
        ],
      };
    }

    case '6': {
      const gw = w;
      const outer6 = makeRoundedRectLoop(0, 0, gw, 1.0, gw * 0.38, 0.26);
      const inner6 = makeRoundedRectLoop(sw, 0.54, gw - sw, 1 - sw, 0.08, 0.08).reverse();
      return {
        advance: gw,
        strokes: [
          [[gw - hw, 0.14], [gw * 0.35, hw], [hw, 0.26], [hw, 0.85], [gw * 0.5, 1 - hw], [gw - hw, 0.82], [gw - hw, 0.54], [hw, 0.54]],
        ],
        standardContours: [outer6, inner6],
        bridgedStrokes: [
          [[gw * 0.85, hw], [gw * 0.32, hw], [hw, 0.24], [hw, 0.82], [gw * 0.5 - g * 0.5, 1 - hw]],
          [[sw + g, 0.54], [gw - hw, 0.54], [gw - hw, 0.84], [gw * 0.5 + g * 0.5, 1 - hw]],
        ],
      };
    }

    case '8': {
      const gw = w;
      const outer8 = makeRoundedRectLoop(0, 0, gw, 1.0, gw * 0.38, 0.24);
      const top8 = makeRoundedRectLoop(sw, sw, gw - sw, 0.44, 0.06, 0.06).reverse();
      const bot8 = makeRoundedRectLoop(sw, 0.56, gw - sw, 1 - sw, 0.06, 0.06).reverse();
      const hg = g * 0.52;
      return {
        advance: gw,
        strokes: [
          [[gw * 0.5, hw], [hw, 0.22], [gw * 0.5, 0.48], [gw - hw, 0.76], [gw * 0.5, 1 - hw], [hw, 0.76], [gw * 0.5, 0.48], [gw - hw, 0.22], [gw * 0.5, hw]],
        ],
        standardContours: [outer8, top8, bot8],
        bridgedStrokes: [
          [[gw * 0.5 - hg, hw], [hw, 0.16], [hw, 0.42], [gw * 0.5 - hg, 0.49], [hw, 0.56], [hw, 0.86], [gw * 0.5 - hg, 1 - hw]],
          [[gw * 0.5 + hg, hw], [gw - hw, 0.16], [gw - hw, 0.42], [gw * 0.5 + hg, 0.49], [gw - hw, 0.56], [gw - hw, 0.86], [gw * 0.5 + hg, 1 - hw]],
        ],
      };
    }

    case '9': {
      const gw = w;
      const outer9 = makeRoundedRectLoop(0, 0, gw, 1.0, gw * 0.38, 0.26);
      const inner9 = makeRoundedRectLoop(sw, sw, gw - sw, 0.46, 0.08, 0.08).reverse();
      return {
        advance: gw,
        strokes: [
          [[hw, 0.86], [gw * 0.65, 1 - hw], [gw - hw, 0.74], [gw - hw, 0.18], [gw * 0.5, hw], [hw, 0.18], [hw, 0.46], [gw - hw, 0.46]],
        ],
        standardContours: [outer9, inner9],
        bridgedStrokes: [
          [[gw * 0.5 - g * 0.5, hw], [hw, 0.16], [hw, 0.46], [gw - sw - g, 0.46]],
          [[gw * 0.5 + g * 0.5, hw], [gw - hw, 0.18], [gw - hw, 0.78], [gw * 0.65, 1 - hw], [gw * 0.15, 1 - hw]],
        ],
      };
    }

    case 'E': {
      if (isLower) {
        const gw = w * 0.92;
        const outerE = makeRoundedRectLoop(0, 0.3, gw, 1.0, gw * 0.36, 0.24);
        const innerE = makeRoundedRectLoop(sw, 0.3 + sw, gw - sw, 0.6, 0.05, 0.05).reverse();
        return {
          advance: gw,
          strokes: [[[hw, 0.62], [gw - hw, 0.62], [gw - hw, 0.36], [hw, 0.36], [hw, 0.94], [gw - hw, 0.94]]],
          standardContours: [outerE, innerE],
          bridgedStrokes: [
            [[gw * 0.5 - g * 0.5, 0.35], [hw, 0.35], [hw, 0.94], [gw - hw, 0.94]],
            [[gw * 0.5 + g * 0.5, 0.35], [gw - hw, 0.35], [gw - hw, 0.62], [sw + g, 0.62]],
          ],
        };
      }
      const gw = w * 0.88;
      return {
        advance: gw,
        strokes: [
          [[gw, hw], [hw, hw], [hw, 1 - hw], [gw, 1 - hw]],
          [[hw, 0.5], [gw * 0.82, 0.5]],
        ],
        standardContours: [
          [
            [0, 0],
            [gw, 0],
            [gw, sw],
            [sw, sw],
            [sw, 0.5 - hw],
            [gw * 0.84, 0.5 - hw],
            [gw * 0.84, 0.5 + hw],
            [sw, 0.5 + hw],
            [sw, 1 - sw],
            [gw, 1 - sw],
            [gw, 1.0],
            [0, 1.0],
          ],
        ],
      };
    }

    case 'F': {
      const gw = w * 0.84;
      if (isLower) {
        return {
          advance: w * 0.62,
          strokes: [
            [[w * 0.58, hw], [w * 0.28, hw], [w * 0.28, 1.0]],
            [[0.04, 0.38], [w * 0.54, 0.38]],
          ],
        };
      }
      return {
        advance: gw,
        strokes: [
          [[gw, hw], [hw, hw], [hw, 1.0]],
          [[hw, 0.5], [gw * 0.8, 0.5]],
        ],
        standardContours: [
          [
            [0, 0],
            [gw, 0],
            [gw, sw],
            [sw, sw],
            [sw, 0.5 - hw],
            [gw * 0.82, 0.5 - hw],
            [gw * 0.82, 0.5 + hw],
            [sw, 0.5 + hw],
            [sw, 1.0],
            [0, 1.0],
          ],
        ],
      };
    }

    case 'H': {
      const gw = w * 0.96;
      if (isLower) {
        return {
          advance: gw * 0.92,
          strokes: [
            [[hw, 0], [hw, 1.0]],
            [[hw, 0.42], [gw * 0.88 - hw, 0.42], [gw * 0.88 - hw, 1.0]],
          ],
        };
      }
      return {
        advance: gw,
        strokes: [
          [[hw, 0], [hw, 1.0]],
          [[gw - hw, 0], [gw - hw, 1.0]],
          [[hw, 0.5], [gw - hw, 0.5]],
        ],
        standardContours: [
          [
            [0, 0],
            [sw, 0],
            [sw, 0.5 - hw],
            [gw - sw, 0.5 - hw],
            [gw - sw, 0],
            [gw, 0],
            [gw, 1.0],
            [gw - sw, 1.0],
            [gw - sw, 0.5 + hw],
            [sw, 0.5 + hw],
            [sw, 1.0],
            [0, 1.0],
          ],
        ],
      };
    }

    case 'I': {
      const gw = isLower ? sw * 1.4 : w * 0.46;
      if (isLower) {
        return {
          advance: gw,
          strokes: [
            [[gw * 0.5, 0.04], [gw * 0.5, 0.16]],
            [[gw * 0.5, 0.3], [gw * 0.5, 1.0]],
          ],
        };
      }
      return {
        advance: gw,
        strokes: [
          [[0, hw], [gw, hw]],
          [[gw * 0.5, hw], [gw * 0.5, 1 - hw]],
          [[0, 1 - hw], [gw, 1 - hw]],
        ],
        standardContours: [
          [
            [0, 0],
            [gw, 0],
            [gw, sw],
            [gw * 0.5 + hw, sw],
            [gw * 0.5 + hw, 1 - sw],
            [gw, 1 - sw],
            [gw, 1.0],
            [0, 1.0],
            [0, 1 - sw],
            [gw * 0.5 - hw, 1 - sw],
            [gw * 0.5 - hw, sw],
            [0, sw],
          ],
        ],
      };
    }

    case 'L': {
      if (isLower) {
        const gw = sw * 1.6;
        return {
          advance: gw,
          strokes: [[[gw * 0.45, 0], [gw * 0.45, 0.94], [gw, 0.94]]],
        };
      }
      const gw = w * 0.84;
      return {
        advance: gw,
        strokes: [[[hw, 0], [hw, 1 - hw], [gw, 1 - hw]]],
        standardContours: [
          [
            [0, 0],
            [sw, 0],
            [sw, 1 - sw],
            [gw, 1 - sw],
            [gw, 1.0],
            [0, 1.0],
          ],
        ],
      };
    }

    case 'T': {
      if (isLower) {
        const gw = w * 0.64;
        return {
          advance: gw,
          strokes: [
            [[gw * 0.42, 0.08], [gw * 0.42, 0.94], [gw, 0.94]],
            [[0.04, 0.34], [gw * 0.85, 0.34]],
          ],
        };
      }
      const gw = w * 0.96;
      return {
        advance: gw,
        strokes: [
          [[0, hw], [gw, hw]],
          [[gw * 0.5, hw], [gw * 0.5, 1.0]],
        ],
        standardContours: [
          [
            [0, 0],
            [gw, 0],
            [gw, sw],
            [gw * 0.5 + hw, sw],
            [gw * 0.5 + hw, 1.0],
            [gw * 0.5 - hw, 1.0],
            [gw * 0.5 - hw, sw],
            [0, sw],
          ],
        ],
      };
    }

    case 'C': {
      const gw = w * 0.94;
      const top = yTop;
      return {
        advance: gw,
        strokes: [
          [
            [gw - hw, top + 0.14],
            [gw * 0.72, top + hw],
            [gw * 0.26, top + hw],
            [hw, top + 0.22 * (1 - top)],
            [hw, 1 - 0.22 * (1 - top)],
            [gw * 0.26, 1 - hw],
            [gw * 0.72, 1 - hw],
            [gw - hw, 1 - 0.14],
          ],
        ],
      };
    }

    case 'G': {
      if (isLower) {
        const gw = w * 0.92;
        const outerG = makeRoundedRectLoop(0, 0.3, gw, 0.92, gw * 0.36, 0.22);
        const innerG = makeRoundedRectLoop(sw, 0.3 + sw, gw - sw, 0.92 - sw, 0.06, 0.06).reverse();
        return {
          advance: gw,
          strokes: [
            [[gw - hw, 0.3], [gw - hw, 1.15], [hw, 1.15]],
            [[gw - hw, 0.36], [hw, 0.36], [hw, 0.86], [gw - hw, 0.86]],
          ],
          standardContours: [outerG, innerG],
          bridgedStrokes: [
            [[gw - hw, 0.3], [gw - hw, 1.15], [hw, 1.15]],
            [[gw - sw - g, 0.36], [hw, 0.36], [hw, 0.86], [gw - sw - g, 0.86]],
          ],
        };
      }
      const gw = w;
      return {
        advance: gw,
        strokes: [
          [
            [gw - hw, 0.16],
            [gw * 0.7, hw],
            [gw * 0.26, hw],
            [hw, 0.24],
            [hw, 0.76],
            [gw * 0.26, 1 - hw],
            [gw * 0.74, 1 - hw],
            [gw - hw, 0.8],
            [gw - hw, 0.52],
            [gw * 0.52, 0.52],
          ],
        ],
      };
    }

    case 'J': {
      const gw = w * 0.82;
      const top = isLower ? 0.3 : 0;
      const bot = isLower ? 1.16 : 1 - hw;
      return {
        advance: gw,
        strokes: [
          [[gw - hw, top], [gw - hw, bot - 0.12], [gw * 0.65, bot], [gw * 0.26, bot], [hw, bot - 0.16]],
          ...(isLower ? [[[gw - hw, 0.04], [gw - hw, 0.16]] as Array<[number, number]>] : []),
        ],
      };
    }

    case 'K': {
      const gw = w * 0.96;
      const top = yTop;
      return {
        advance: gw,
        strokes: [
          [[hw, top], [hw, 1.0]],
          [[gw - hw, top], [hw * 1.3, yMid], [gw - hw, 1.0]],
        ],
        bridgedStrokes: [
          [[hw, top], [hw, 1.0]],
          [[gw - hw, top], [sw + g, yMid], [gw - hw, 1.0]],
        ],
      };
    }

    case 'M': {
      const gw = w * 1.12;
      const top = yTop;
      return {
        advance: gw,
        strokes: [
          [[hw, 1.0], [hw, top], [gw * 0.5, top + 0.58 * (1 - top)], [gw - hw, top], [gw - hw, 1.0]],
        ],
      };
    }

    case 'N': {
      const gw = w * 0.96;
      const top = yTop;
      if (isLower) {
        return {
          advance: gw * 0.9,
          strokes: [
            [[hw, 0.3], [hw, 1.0]],
            [[hw, 0.42], [gw * 0.86 - hw, 0.42], [gw * 0.86 - hw, 1.0]],
          ],
        };
      }
      return {
        advance: gw,
        strokes: [[[hw, 1.0], [hw, top], [gw - hw, 1.0], [gw - hw, top]]],
      };
    }

    case 'S': {
      const gw = w * 0.92;
      const top = yTop;
      const mid = yMid;
      return {
        advance: gw,
        strokes: [
          [
            [gw - hw, top + 0.12],
            [gw * 0.72, top + hw],
            [gw * 0.25, top + hw],
            [hw, top + 0.2 * (1 - top)],
            [hw, mid - 0.06],
            [gw - hw, mid + 0.06],
            [gw - hw, 1 - 0.18 * (1 - top)],
            [gw * 0.72, 1 - hw],
            [gw * 0.24, 1 - hw],
            [hw, 1 - 0.12],
          ],
        ],
      };
    }

    case 'U': {
      const gw = w * 0.96;
      const top = yTop;
      return {
        advance: gw,
        strokes: [
          [[hw, top], [hw, 0.78], [gw * 0.24, 1 - hw], [gw * 0.76, 1 - hw], [gw - hw, 0.78], [gw - hw, top]],
        ],
      };
    }

    case 'V': {
      const gw = w * 0.94;
      const top = yTop;
      return {
        advance: gw,
        strokes: [[[hw, top], [gw * 0.5, 1 - hw * 0.4], [gw - hw, top]]],
      };
    }

    case 'W': {
      const gw = w * 1.18;
      const top = yTop;
      return {
        advance: gw,
        strokes: [
          [[hw, top], [gw * 0.26, 1 - hw * 0.4], [gw * 0.5, top + 0.42 * (1 - top)], [gw * 0.74, 1 - hw * 0.4], [gw - hw, top]],
        ],
      };
    }

    case 'X': {
      const gw = w * 0.94;
      const top = yTop;
      return {
        advance: gw,
        strokes: [
          [[hw, top], [gw - hw, 1.0]],
          [[gw - hw, top], [hw, 1.0]],
        ],
        bridgedStrokes: [
          [[hw, top], [gw - hw, 1.0]],
          [[gw - hw, top], [gw * 0.5 + g * 0.7, yMid - g * 0.5]],
          [[gw * 0.5 - g * 0.7, yMid + g * 0.5], [hw, 1.0]],
        ],
      };
    }

    case 'Y': {
      const gw = w * 0.94;
      const top = yTop;
      const bot = isLower ? 1.16 : 1.0;
      if (isLower) {
        return {
          advance: gw * 0.9,
          strokes: [
            [[hw, 0.3], [gw * 0.46, 0.92]],
            [[gw * 0.86 - hw, 0.3], [gw * 0.32, bot]],
          ],
        };
      }
      return {
        advance: gw,
        strokes: [
          [[hw, top], [gw * 0.5, 0.54], [gw - hw, top]],
          [[gw * 0.5, 0.54], [gw * 0.5, 1.0]],
        ],
      };
    }

    case 'Z': {
      const gw = w * 0.92;
      const top = yTop;
      return {
        advance: gw,
        strokes: [[[0, top + hw], [gw - hw * 0.4, top + hw], [hw * 0.4, 1 - hw], [gw, 1 - hw]]],
      };
    }

    case '1': {
      const gw = w * 0.62;
      return {
        advance: gw,
        strokes: [
          [[gw * 0.16, 0.22], [gw * 0.54, hw], [gw * 0.54, 1.0]],
          [[0.08 * gw, 1 - hw], [gw * 0.94, 1 - hw]],
        ],
      };
    }

    case '2': {
      const gw = w * 0.92;
      return {
        advance: gw,
        strokes: [
          [[hw, 0.24], [gw * 0.24, hw], [gw * 0.76, hw], [gw - hw, 0.24], [gw - hw, 0.44], [hw, 1 - hw], [gw, 1 - hw]],
        ],
      };
    }

    case '3': {
      const gw = w * 0.92;
      return {
        advance: gw,
        strokes: [
          [[hw, hw], [gw * 0.78, hw], [gw - hw, 0.2], [gw - hw, 0.42], [gw * 0.34, 0.49], [gw - hw, 0.58], [gw - hw, 0.82], [gw * 0.76, 1 - hw], [hw, 1 - hw]],
        ],
      };
    }

    case '5': {
      const gw = w * 0.92;
      return {
        advance: gw,
        strokes: [
          [[gw - hw, hw], [hw, hw], [hw, 0.46], [gw * 0.74, 0.46], [gw - hw, 0.62], [gw - hw, 0.84], [gw * 0.72, 1 - hw], [hw, 1 - hw]],
        ],
      };
    }

    case '7': {
      const gw = w * 0.9;
      return {
        advance: gw,
        strokes: [[[0, hw], [gw - hw * 0.3, hw], [gw * 0.36, 1.0]]],
      };
    }

    case '-':
      return { advance: w * 0.62, strokes: [[[0.04, 0.54], [w * 0.58, 0.54]]] };
    case '_':
      return { advance: w * 0.72, strokes: [[[0, 1 - hw], [w * 0.72, 1 - hw]]] };
    case '.':
      return {
        advance: sw * 1.9,
        strokes: [[[sw * 0.4, 1 - sw], [sw * 1.4, 1 - sw]]],
        standardContours: [makeRoundedRectLoop(0, 1 - sw * 1.15, sw * 1.25, 1.0, rCorner * 0.3, rCorner * 0.3)],
      };
    case ',':
      return {
        advance: sw * 2.0,
        strokes: [[[sw * 1.1, 1 - sw], [sw * 0.4, 1.14]]],
      };
    case ':':
      return {
        advance: sw * 1.9,
        strokes: [
          [[sw * 0.4, 0.42], [sw * 1.4, 0.42]],
          [[sw * 0.4, 1 - sw], [sw * 1.4, 1 - sw]],
        ],
      };
    case '/':
      return { advance: w * 0.62, strokes: [[[hw, 1.02], [w * 0.62 - hw, -0.02]]] };
    case '+':
      return {
        advance: w * 0.82,
        strokes: [
          [[w * 0.41, 0.24], [w * 0.41, 0.84]],
          [[0.06, 0.54], [w * 0.76, 0.54]],
        ],
      };
    case '(':
      return {
        advance: w * 0.48,
        strokes: [[[w * 0.42, 0], [w * 0.16, 0.28], [w * 0.16, 0.72], [w * 0.42, 1.0]]],
      };
    case ')':
      return {
        advance: w * 0.48,
        strokes: [[[w * 0.06, 0], [w * 0.32, 0.28], [w * 0.32, 0.72], [w * 0.06, 1.0]]],
      };
    case '#': {
      const gw = w * 0.92;
      return {
        advance: gw,
        strokes: [
          [[gw * 0.32, 0.05], [gw * 0.24, 0.95]],
          [[gw * 0.76, 0.05], [gw * 0.68, 0.95]],
          [[0.04, 0.36], [gw - 0.04, 0.36]],
          [[0.04, 0.66], [gw - 0.04, 0.66]],
        ],
        bridgedStrokes: [
          [[gw * 0.32, 0.05], [gw * 0.24, 0.95]],
          [[gw * 0.76, 0.05], [gw * 0.68, 0.95]],
          [[0.04, 0.36], [gw * 0.18, 0.36]],
          [[gw * 0.36, 0.36], [gw * 0.6, 0.36]],
          [[gw * 0.8, 0.36], [gw - 0.04, 0.36]],
          [[0.04, 0.66], [gw * 0.18, 0.66]],
          [[gw * 0.36, 0.66], [gw * 0.6, 0.66]],
          [[gw * 0.8, 0.66], [gw - 0.04, 0.66]],
        ],
      };
    }
    case '!':
      return {
        advance: sw * 2.2,
        strokes: [
          [[sw * 0.9, 0], [sw * 0.9, 0.72]],
          [[sw * 0.9, 0.86], [sw * 0.9, 1.0]],
        ],
      };
    case '?':
      return {
        advance: w * 0.86,
        strokes: [
          [[hw, 0.2], [w * 0.22, hw], [w * 0.64, hw], [w * 0.8, 0.2], [w * 0.8, 0.42], [w * 0.43, 0.56], [w * 0.43, 0.72]],
          [[w * 0.43, 0.88], [w * 0.43, 1.0]],
        ],
      };
    case '&': {
      const gw = w;
      return {
        advance: gw,
        strokes: [
          [[gw * 0.86, 0.96], [hw, 0.24], [gw * 0.26, hw], [gw * 0.66, hw], [gw * 0.7, 0.34], [hw, 0.66], [gw * 0.28, 1 - hw], [gw * 0.92, 0.64]],
        ],
        bridgedStrokes: [
          [[gw * 0.72, 0.34], [gw * 0.64, hw], [gw * 0.24, hw], [hw, 0.24], [gw * 0.88, 0.96]],
          [[gw * 0.34, 0.52], [hw, 0.7], [gw * 0.28, 1 - hw], [gw * 0.92, 0.66]],
        ],
      };
    }
    case '°':
      return {
        advance: w * 0.45,
        strokes: [[[w * 0.22, 0.06], [w * 0.34, 0.16], [w * 0.22, 0.28], [w * 0.1, 0.16], [w * 0.22, 0.06]]],
      };

    default:
      // Clean fallback rectangular box for any unrecognized symbol
      return {
        advance: w * 0.72,
        strokes: [[[hw, hw], [w * 0.72 - hw, hw], [w * 0.72 - hw, 1 - hw], [hw, 1 - hw], [hw, hw]]],
      };
  }
}

export interface BuildVectorTextParams {
  text: string;
  fontId: VectorFontId;
  xMm: number;
  yMm: number;
  fontSizeMm: number;
  letterSpacingPct?: number;
  align?: 'left' | 'center' | 'right';
  boxWidthMm?: number;
  bridged?: boolean;
  bridgeWidthMm?: number;
  layer?: CncLayerName;
  idPrefix?: string;
}

export interface BuiltVectorTextResult {
  entities: PrimitiveGeometryEntity[];
  measuredWidthMm: number;
  measuredHeightMm: number;
  safety: TextFabricationSafetyReport;
  previewSvg: string;
}

function makeContourFromNormPoly(
  id: string,
  pts: Array<[number, number]>,
  ox: number,
  oy: number,
  scaleMm: number,
  layer: CncLayerName,
  glyphChar: string,
  closed: boolean,
): ContourEntity | null {
  if (pts.length < (closed ? 3 : 2)) return null;
  const worldPts: Point[] = pts.map(([px, py]) => ({
    x: Number((ox + px * scaleMm).toFixed(3)),
    y: Number((oy + py * scaleMm).toFixed(3)),
  }));
  const cnt = buildContourFromPoints({
    id,
    layer,
    pts: worldPts,
    closed,
    semantic: {
      role: 'typography',
      isTypography: true,
      glyphChar,
    },
    manufacturing: {
      layer,
      operationType: layerToOperationType(layer),
      kerfSide:
        layer === 'outer_perimeter' || layer === 'outer_profile'
          ? 'outside'
          : layer === 'inner_pockets' || layer === 'holes'
            ? 'inside'
            : 'center',
    },
  });
  return cnt;
}

export function buildVectorTextEntities(params: BuildVectorTextParams): BuiltVectorTextResult {
  const spec = getVectorFontSpec(params.fontId);
  const rawText = params.text || '';
  const sizeMm = Math.max(4, params.fontSizeMm);
  const gapRatio = Math.max(0.05, Math.min(0.28, (params.bridgeWidthMm ?? 1.4) / sizeMm));
  const useBridged = spec.singleLine
    ? false
    : spec.metalSafe
      ? true
      : Boolean(params.bridged);
  const trackingMm = sizeMm * (0.16 + ((params.letterSpacingPct ?? 0) / 100) * 0.25);
  const lineHeightMm = sizeMm * 1.28;
  const targetLayer: CncLayerName = spec.singleLine
    ? 'centerlines_score'
    : params.layer ?? 'inner_pockets';
  const idPrefix = params.idPrefix ?? 'vtxt';

  const lines = rawText.split(/\r?\n/);
  const entities: PrimitiveGeometryEntity[] = [];
  let seq = 1;
  const hw = spec.strokeRatio * 0.5;
  let maxLineW = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const glyphs: Array<{ ch: string; def: PolyGlyphDef }> = [];
    let rawTotalW = 0;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const def = buildGlyphDefinition(ch, spec, gapRatio);
      glyphs.push({ ch, def });
      rawTotalW += def.advance * sizeMm;
      if (i < line.length - 1) rawTotalW += trackingMm;
    }
    if (rawTotalW > maxLineW) maxLineW = rawTotalW;

    let startX = params.xMm;
    if (params.boxWidthMm && params.boxWidthMm > 0) {
      if (params.align === 'center') {
        startX = params.xMm + (params.boxWidthMm - rawTotalW) * 0.5;
      } else if (params.align === 'right') {
        startX = params.xMm + (params.boxWidthMm - rawTotalW);
      }
    } else if (params.align === 'center') {
      startX = params.xMm - rawTotalW * 0.5;
    } else if (params.align === 'right') {
      startX = params.xMm - rawTotalW;
    }

    let curX = startX;
    const curY = params.yMm + lineIdx * lineHeightMm;

    for (let i = 0; i < glyphs.length; i++) {
      const { ch, def } = glyphs[i];
      if (ch !== ' ') {
        if (spec.singleLine) {
          for (const strokePts of def.strokes) {
            const cnt = makeContourFromNormPoly(
              `${idPrefix}-${seq++}`,
              strokePts,
              curX,
              curY,
              sizeMm,
              'centerlines_score',
              ch,
              false,
            );
            if (cnt) entities.push(cnt);
          }
        } else if (useBridged) {
          const bridgedPolys: Array<Array<[number, number]>> = [];
          if (def.bridgedContours) {
            bridgedPolys.push(...def.bridgedContours);
          } else if (def.bridgedStrokes) {
            for (const st of def.bridgedStrokes) {
              const poly = strokePolylineToClosedPolygon(st, hw);
              if (poly.length >= 3) bridgedPolys.push(poly);
            }
          } else if (def.standardContours && def.standardContours.length === 1) {
            bridgedPolys.push(def.standardContours[0]);
          } else {
            for (const st of def.strokes) {
              const poly = strokePolylineToClosedPolygon(st, hw);
              if (poly.length >= 3) bridgedPolys.push(poly);
            }
          }
          for (const poly of bridgedPolys) {
            const cnt = makeContourFromNormPoly(
              `${idPrefix}-${seq++}`,
              poly,
              curX,
              curY,
              sizeMm,
              targetLayer,
              ch,
              true,
            );
            if (cnt) entities.push(cnt);
          }
        } else {
          const stdPolys: Array<Array<[number, number]>> =
            def.standardContours && def.standardContours.length > 0
              ? def.standardContours
              : def.strokes
                  .map((st) => strokePolylineToClosedPolygon(st, hw))
                  .filter((p) => p.length >= 3);

          if (def.standardContours && def.standardContours.length > 1) {
            const glyphId = `${idPrefix}-g-${seq++}`;
            const subpaths: ContourEntity[] = [];
            for (let spIdx = 0; spIdx < stdPolys.length; spIdx++) {
              const sp = makeContourFromNormPoly(
                `${glyphId}-sp${spIdx + 1}`,
                stdPolys[spIdx],
                curX,
                curY,
                sizeMm,
                targetLayer,
                ch,
                true,
              );
              if (sp) {
                sp.parentId = glyphId;
                subpaths.push(sp);
              }
            }
            if (subpaths.length > 0) {
              const glyphEnt: GlyphEntity = {
                id: glyphId,
                kind: 'glyph',
                layer: targetLayer,
                fillRule: 'evenodd',
                subpaths,
                text: ch,
                semantic: {
                  role: 'typography',
                  isTypography: true,
                  glyphChar: ch,
                },
                manufacturing: {
                  layer: targetLayer,
                  operationType: layerToOperationType(targetLayer),
                  kerfSide: targetLayer === 'outer_perimeter' ? 'outside' : 'inside',
                },
              };
              entities.push(glyphEnt);
            }
          } else {
            for (const poly of stdPolys) {
              const cnt = makeContourFromNormPoly(
                `${idPrefix}-${seq++}`,
                poly,
                curX,
                curY,
                sizeMm,
                targetLayer,
                ch,
                true,
              );
              if (cnt) entities.push(cnt);
            }
          }
        }
      }
      curX += def.advance * sizeMm + trackingMm;
    }
  }

  const safety = analyzeTextFabricationSafety(rawText, params.fontId, useBridged);
  const previewSvg = renderTextPreviewSvg(rawText, params.fontId, useBridged, params.bridgeWidthMm);
  const totalHeightMm =
    lines.length <= 1 ? sizeMm : (lines.length - 1) * lineHeightMm + sizeMm;

  return {
    entities,
    measuredWidthMm: Number(Math.max(1, maxLineW).toFixed(2)),
    measuredHeightMm: Number(totalHeightMm.toFixed(2)),
    safety,
    previewSvg,
  };
}

/**
 * Generates a crisp standalone SVG snippet for UI font-candidate comparison cards.
 */
export function renderTextPreviewSvg(
  text: string,
  fontId: VectorFontId,
  bridged = false,
  bridgeWidthMm = 1.4,
): string {
  const sample = (text.trim() || 'WORKSHOP 01').slice(0, 48);
  const spec = getVectorFontSpec(fontId);
  const sizeMm = 18;
  const trackingMm = sizeMm * 0.16;
  const lineStep = sizeMm * 1.26;
  const gapRatio = Math.max(0.05, Math.min(0.26, bridgeWidthMm / sizeMm));
  const useBridged = !spec.singleLine && (spec.metalSafe || bridged);
  const hw = spec.strokeRatio * 0.5;

  const lines = sample.split(/\r?\n/).slice(0, 3);
  const paths: string[] = [];
  let maxX = 60;

  for (let lIdx = 0; lIdx < lines.length; lIdx++) {
    const line = lines[lIdx];
    let curX = 2;
    const y0 = 3 + lIdx * lineStep;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const def = buildGlyphDefinition(ch, spec, gapRatio);
      if (ch !== ' ') {
        if (spec.singleLine) {
          for (const st of def.strokes) {
            const d = st
              .map(([px, py], idx) => `${idx === 0 ? 'M' : 'L'}${(curX + px * sizeMm).toFixed(2)},${(y0 + py * sizeMm).toFixed(2)}`)
              .join(' ');
            paths.push(`<path d="${d}" fill="none" stroke="#16A34A" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />`);
          }
        } else if (useBridged) {
          const polys: Array<Array<[number, number]>> = def.bridgedContours
            ? def.bridgedContours
            : def.bridgedStrokes
              ? def.bridgedStrokes.map((st) => strokePolylineToClosedPolygon(st, hw)).filter((p) => p.length >= 3)
              : def.standardContours && def.standardContours.length === 1
                ? def.standardContours
                : def.strokes.map((st) => strokePolylineToClosedPolygon(st, hw)).filter((p) => p.length >= 3);
          for (const poly of polys) {
            const d = poly
              .map(([px, py], idx) => `${idx === 0 ? 'M' : 'L'}${(curX + px * sizeMm).toFixed(2)},${(y0 + py * sizeMm).toFixed(2)}`)
              .join(' ') + ' Z';
            paths.push(`<path d="${d}" fill="#111827" stroke="none" />`);
          }
        } else {
          const polys: Array<Array<[number, number]>> =
            def.standardContours && def.standardContours.length > 0
              ? def.standardContours
              : def.strokes.map((st) => strokePolylineToClosedPolygon(st, hw)).filter((p) => p.length >= 3);
          const dAll = polys
            .map(
              (poly) =>
                poly
                  .map(([px, py], idx) => `${idx === 0 ? 'M' : 'L'}${(curX + px * sizeMm).toFixed(2)},${(y0 + py * sizeMm).toFixed(2)}`)
                  .join(' ') + ' Z',
            )
            .join(' ');
          if (dAll) {
            paths.push(`<path d="${dAll}" fill="#111827" fill-rule="evenodd" stroke="none" />`);
          }
        }
      }
      curX += def.advance * sizeMm + trackingMm;
    }
    if (curX + 2 > maxX) maxX = curX + 2;
  }

  const vw = Math.max(60, Math.ceil(maxX));
  const vh = Math.max(25, Math.ceil(3 + (lines.length - 1) * lineStep + sizeMm + 4));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${vw} ${vh}" width="100%" height="100%" preserveAspectRatio="xMinYMid meet">${paths.join('')}</svg>`;
}

/**
 * Renders a 12x16 normalized grayscale ink template for deterministic offline OCR glyph matching.
 */
export function renderGlyphTemplate12x16(
  ch: string,
  fontId: VectorFontId = 'din_mittelschrift',
): Float32Array {
  const spec = getVectorFontSpec(fontId);
  const def = buildGlyphDefinition(ch, spec, 0.08);
  const W = 12;
  const H = 16;
  const grid = new Float32Array(W * H);
  const adv = Math.max(0.25, def.advance);

  const drawSeg = (x0: number, y0: number, x1: number, y1: number, rad: number) => {
    const steps = 14;
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const gx = ((x0 + (x1 - x0) * t) / adv) * (W - 2) + 1;
      const gy = (y0 + (y1 - y0) * t) * (H - 2) + 1;
      for (let py = 0; py < H; py++) {
        for (let px = 0; px < W; px++) {
          const d = Math.hypot(px + 0.5 - gx, py + 0.5 - gy);
          if (d <= rad) {
            const v = Math.max(0, Math.min(1, 1 - (d - rad * 0.45) / (rad * 0.65)));
            if (v > grid[py * W + px]) grid[py * W + px] = v;
          }
        }
      }
    }
  };

  for (const st of def.strokes) {
    for (let i = 0; i < st.length - 1; i++) {
      drawSeg(st[i][0], st[i][1], st[i + 1][0], st[i + 1][1], 1.25);
    }
  }
  return grid;
}
