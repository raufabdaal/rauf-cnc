import { classifyExternalSvgDocument } from './smartIntake';
import { CncLayerName } from './types';
import {
  buildVectorDocument,
  countDocumentPrimitives,
  GeometryEntity,
  importSvgToVectorDocument,
  layerToOperationType,
  scaleVectorDocument,
  serializeVectorDocumentToSvg,
  VectorDocument,
} from './vectorDocument';

export interface BlueprintTemplate {
  id: string;
  name: string;
  description: string;
  widthMm: number;
  heightMm: number;
  svgCode: string;
}

export const BLUEPRINT_TEMPLATES: readonly BlueprintTemplate[] = [
  {
    id: 'mounting_flange',
    name: 'Mounting Flange Plate (180×120 mm)',
    description: 'Rounded plate outer cut, 4 corner M6 bores + center shaft bore + crosshair score',
    widthMm: 180,
    heightMm: 120,
    svgCode: `<svg xmlns="http://www.w3.org/2000/svg" width="180mm" height="120mm" viewBox="0 0 180 120">
  <g id="outer_perimeter" fill="none" stroke="#DC2626" stroke-width="0.25">
    <rect x="4" y="4" width="172" height="112" rx="12" />
  </g>
  <g id="inner_pockets" fill="none" stroke="#2563EB" stroke-width="0.25">
    <circle cx="90" cy="60" r="22" />
    <circle cx="20" cy="20" r="3.25" />
    <circle cx="160" cy="20" r="3.25" />
    <circle cx="20" cy="100" r="3.25" />
    <circle cx="160" cy="100" r="3.25" />
  </g>
  <g id="centerlines_score" fill="none" stroke="#16A34A" stroke-width="0.2" stroke-dasharray="3 2">
    <line x1="90" y1="28" x2="90" y2="92" />
    <line x1="58" y1="60" x2="122" y2="60" />
  </g>
</svg>`,
  },
  {
    id: 'slotted_bracket',
    name: 'Slotted L-Bracket (220×110 mm)',
    description: 'Stepped flange outline with adjustment slots and fold bend score line',
    widthMm: 220,
    heightMm: 110,
    svgCode: `<svg xmlns="http://www.w3.org/2000/svg" width="220mm" height="110mm" viewBox="0 0 220 110">
  <g id="outer_perimeter" fill="none" stroke="#DC2626" stroke-width="0.25">
    <path d="M 10,6 L 210,6 L 214,10 L 214,100 L 210,104 L 10,104 L 6,100 L 6,10 Z" />
  </g>
  <g id="inner_pockets" fill="none" stroke="#2563EB" stroke-width="0.25">
    <rect x="24" y="20" width="38" height="10" rx="5" />
    <rect x="24" y="80" width="38" height="10" rx="5" />
    <rect x="136" y="24" width="56" height="62" rx="6" />
    <circle cx="96" cy="25" r="4" />
    <circle cx="96" cy="85" r="4" />
  </g>
  <g id="centerlines_score" fill="none" stroke="#16A34A" stroke-width="0.2">
    <line x1="115" y1="8" x2="115" y2="102" />
  </g>
</svg>`,
  },
  {
    id: 'vent_grille',
    name: 'Ventilation Louver Panel (240×140 mm)',
    description: 'Sheet enclosure panel with 3×4 slotted airflow cutouts and center score index',
    widthMm: 240,
    heightMm: 140,
    svgCode: `<svg xmlns="http://www.w3.org/2000/svg" width="240mm" height="140mm" viewBox="0 0 240 140">
  <g id="outer_perimeter" fill="none" stroke="#DC2626" stroke-width="0.25">
    <rect x="5" y="5" width="230" height="130" rx="8" />
  </g>
  <g id="inner_pockets" fill="none" stroke="#2563EB" stroke-width="0.25">
    <rect x="26" y="24" width="42" height="10" rx="5" />
    <rect x="78" y="24" width="42" height="10" rx="5" />
    <rect x="130" y="24" width="42" height="10" rx="5" />
    <rect x="182" y="24" width="32" height="10" rx="5" />
    <rect x="26" y="48" width="42" height="10" rx="5" />
    <rect x="78" y="48" width="42" height="10" rx="5" />
    <rect x="130" y="48" width="42" height="10" rx="5" />
    <rect x="182" y="48" width="32" height="10" rx="5" />
    <rect x="26" y="72" width="42" height="10" rx="5" />
    <rect x="78" y="72" width="42" height="10" rx="5" />
    <rect x="130" y="72" width="42" height="10" rx="5" />
    <rect x="182" y="72" width="32" height="10" rx="5" />
    <circle cx="16" cy="16" r="2.75" />
    <circle cx="224" cy="16" r="2.75" />
    <circle cx="16" cy="124" r="2.75" />
    <circle cx="224" cy="124" r="2.75" />
  </g>
  <g id="centerlines_score" fill="none" stroke="#16A34A" stroke-width="0.2">
    <line x1="26" y1="104" x2="214" y2="104" />
    <line x1="26" y1="112" x2="214" y2="112" />
  </g>
</svg>`,
  },
];

export function buildBlankSheetSvg(widthMm: number, heightMm: number): string {
  const w = Number(Math.max(5, widthMm).toFixed(2));
  const h = Number(Math.max(5, heightMm).toFixed(2));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">
  <g id="outer_perimeter" fill="none" stroke="#DC2626" stroke-width="0.25">
    <rect x="0" y="0" width="${w}" height="${h}" />
  </g>
  <g id="inner_pockets" fill="none" stroke="#2563EB" stroke-width="0.25" />
  <g id="centerlines_score" fill="none" stroke="#16A34A" stroke-width="0.2" />
</svg>`;
}

export interface BlueprintSanitizeResult {
  cleanSvg: string;
  strippedUnsafeTags: number;
  wrappedBareGeometry: boolean;
}

export function sanitizeBlueprintSvg(
  rawCode: string,
  fallbackWidthMm?: number,
  fallbackHeightMm?: number,
): BlueprintSanitizeResult {
  let code = (rawCode ?? '').trim();
  let strippedUnsafeTags = 0;

  const stripPatterns = [
    /<script\b[\s\S]*?<\/script>/gi,
    /<script\b[^>]*\/?>/gi,
    /<foreignObject\b[\s\S]*?<\/foreignObject>/gi,
    /<iframe\b[\s\S]*?<\/iframe>/gi,
    /<object\b[\s\S]*?<\/object>/gi,
    /<embed\b[^>]*\/?>/gi,
  ];
  for (const re of stripPatterns) {
    const matches = code.match(re);
    if (matches) strippedUnsafeTags += matches.length;
    code = code.replace(re, '');
  }

  // Strip inline event handlers & javascript: / external http(s) URIs
  const attrRes = [
    /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
    /\s+(?:href|xlink:href)\s*=\s*(?:"(?:javascript:|https?:|\/\/)[^"]*"|'(?:javascript:|https?:|\/\/)[^']*')/gi,
  ];
  for (const re of attrRes) {
    const matches = code.match(re);
    if (matches) strippedUnsafeTags += matches.length;
    code = code.replace(re, '');
  }

  // Strip HTML comments and unwrap markdown code fences if user pasted ```svg ... ```
  code = code
    .replace(/^```(?:svg|xml|html)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  let wrappedBareGeometry = false;
  if (!/<svg\b/i.test(code) && /<(?:path|rect|circle|ellipse|line|polyline|polygon|g)\b/i.test(code)) {
    wrappedBareGeometry = true;
    const nums = [...code.matchAll(/\b([0-9]+(?:\.[0-9]+)?)\b/g)]
      .map((m) => parseFloat(m[1]))
      .filter((n) => Number.isFinite(n) && n >= 0 && n <= 10000);
    const maxCoord = nums.length > 0 ? Math.max(10, Math.ceil(Math.max(...nums) * 1.08)) : 200;

    let vbW: number;
    let vbH: number;
    if (fallbackWidthMm && fallbackHeightMm && fallbackWidthMm >= 5 && fallbackHeightMm >= 5) {
      vbW = Number(fallbackWidthMm.toFixed(2));
      vbH = Number(fallbackHeightMm.toFixed(2));
      const aspect = vbH / Math.max(1, vbW);
      if (maxCoord > Math.max(vbW, vbH) * 1.15) {
        vbW = Math.min(2500, Math.max(vbW, maxCoord));
        vbH = Number(Math.max(vbH, vbW * aspect).toFixed(2));
      }
    } else {
      vbW = Math.min(2500, Math.max(100, maxCoord));
      vbH = Math.round(vbW * 0.65);
    }
    code = `<svg xmlns="http://www.w3.org/2000/svg" width="${vbW}mm" height="${vbH}mm" viewBox="0 0 ${vbW} ${vbH}">\n${code}\n</svg>`;
  }

  return {
    cleanSvg: code,
    strippedUnsafeTags,
    wrappedBareGeometry,
  };
}

function inferLayerFromStrokeColor(stroke?: string): CncLayerName | null {
  if (!stroke) return null;
  const s = stroke.trim().toLowerCase();
  if (s === '#dc2626' || s === '#ef4444' || s === '#ff0000' || s === 'red' || s === 'rgb(220,38,38)') {
    return 'outer_perimeter';
  }
  if (s === '#2563eb' || s === '#3b82f6' || s === '#0000ff' || s === 'blue' || s === 'rgb(37,99,235)') {
    return 'inner_pockets';
  }
  if (s === '#16a34a' || s === '#22c55e' || s === '#00aa00' || s === '#008000' || s === 'green') {
    return 'centerlines_score';
  }
  return null;
}

export interface ParsedBlueprintResult {
  ok: boolean;
  document: VectorDocument | null;
  svg: string;
  entityCount: number;
  outerCount: number;
  holeCount: number;
  scoreCount: number;
  widthMm: number;
  heightMm: number;
  warnings: string[];
  error?: string;
}

export function parseAndValidateBlueprintCode(params: {
  code: string;
  targetWidthMm?: number;
  fallbackWidthMm?: number;
  fallbackHeightMm?: number;
}): ParsedBlueprintResult {
  const { cleanSvg, strippedUnsafeTags, wrappedBareGeometry } = sanitizeBlueprintSvg(
    params.code,
    params.fallbackWidthMm,
    params.fallbackHeightMm,
  );
  const warnings: string[] = [];

  if (strippedUnsafeTags > 0) {
    warnings.push(`Sanitized ${strippedUnsafeTags} unsafe script/event/external token(s).`);
  }
  if (wrappedBareGeometry) {
    warnings.push('Wrapped bare SVG geometry elements into a millimeter <svg> root.');
  }

  if (!cleanSvg || !/<svg\b/i.test(cleanSvg)) {
    return {
      ok: false,
      document: null,
      svg: '',
      entityCount: 0,
      outerCount: 0,
      holeCount: 0,
      scoreCount: 0,
      widthMm: 0,
      heightMm: 0,
      warnings,
      error: 'Paste valid SVG markup (or bare <path>/<rect>/<circle>/<line> tags).',
    };
  }

  let doc = importSvgToVectorDocument(cleanSvg);
  // Honor explicit CNC stroke colors (#DC2626 outer, #2563EB inner, #16A34A score) when flat SVG elements carry stroke colors
  const mappedEntities: GeometryEntity[] = doc.entities.map((ent) => {
    if (ent.kind === 'group' || ent.kind === 'instance') return ent;
    const strokeHint = inferLayerFromStrokeColor(ent.manufacturing.stroke);
    if (strokeHint && strokeHint !== ent.layer) {
      return {
        ...ent,
        layer: strokeHint,
        manufacturing: {
          ...ent.manufacturing,
          layer: strokeHint,
          operationType: layerToOperationType(strokeHint),
          kerfSide:
            strokeHint === 'outer_perimeter'
              ? 'outside'
              : strokeHint === 'inner_pockets'
                ? 'inside'
                : 'center',
        },
      };
    }
    return ent;
  });

  doc = buildVectorDocument({
    widthMm: doc.widthMm,
    heightMm: doc.heightMm,
    decimals: doc.decimals ?? 3,
    solidContour: doc.solidContour,
    entities: mappedEntities,
    metadata: {
      ...doc.metadata,
      sourceKind: 'svg_vector',
    },
  });

  doc = classifyExternalSvgDocument(doc);

  if (params.targetWidthMm && params.targetWidthMm >= 5 && Math.abs(doc.widthMm - params.targetWidthMm) > 0.2) {
    doc = scaleVectorDocument(doc, params.targetWidthMm);
  }

  const counts = countDocumentPrimitives(doc);
  const totalCount = counts.outerCount + counts.holeCount + counts.featureCount;
  if (totalCount === 0) {
    return {
      ok: false,
      document: null,
      svg: '',
      entityCount: 0,
      outerCount: 0,
      holeCount: 0,
      scoreCount: 0,
      widthMm: doc.widthMm,
      heightMm: doc.heightMm,
      warnings,
      error: 'No valid vector paths, circles, rectangles, or lines found inside the SVG code.',
    };
  }

  if (/<text\b/i.test(cleanSvg)) {
    warnings.push('<text> elements are ignored in CAD imports — convert text with Match Text or outlines.');
  }

  const svg = serializeVectorDocumentToSvg(doc);
  return {
    ok: true,
    document: doc,
    svg,
    entityCount: totalCount,
    outerCount: counts.outerCount,
    holeCount: counts.holeCount,
    scoreCount: counts.featureCount,
    widthMm: Number(doc.widthMm.toFixed(2)),
    heightMm: Number(doc.heightMm.toFixed(2)),
    warnings,
  };
}

export function mergeBlueprintIntoDocument(
  baseDoc: VectorDocument,
  overlayDoc: VectorDocument,
): VectorDocument {
  const scaleX = baseDoc.widthMm / Math.max(1e-4, overlayDoc.widthMm);
  const scaleY = baseDoc.heightMm / Math.max(1e-4, overlayDoc.heightMm);
  const uniformScale = Math.min(scaleX, scaleY);
  const fittedOverlay =
    Math.abs(uniformScale - 1) > 0.02
      ? scaleVectorDocument(overlayDoc, overlayDoc.widthMm * uniformScale)
      : overlayDoc;

  const prefix = `bp-${Date.now().toString(36).slice(-4)}`;
  const prefixedOverlayEntities: GeometryEntity[] = fittedOverlay.entities.map((e, idx) => {
    const nextId = `${prefix}-${idx + 1}`;
    if (e.kind === 'compound_path' || e.kind === 'glyph') {
      return {
        ...e,
        id: nextId,
        subpaths: e.subpaths.map((sp, spIdx) => ({
          ...sp,
          id: `${nextId}-sp${spIdx + 1}`,
          parentId: nextId,
        })),
      };
    }
    return {
      ...e,
      id: nextId,
      parentId: e.parentId && e.parentId !== '__proto__' ? `${prefix}-${e.parentId}` : e.parentId,
    };
  });

  return buildVectorDocument({
    widthMm: baseDoc.widthMm,
    heightMm: baseDoc.heightMm,
    decimals: baseDoc.decimals ?? 3,
    solidContour: baseDoc.solidContour,
    entities: [...baseDoc.entities, ...prefixedOverlayEntities],
    motifDefinitions: baseDoc.motifDefinitions,
    motifInstances: baseDoc.motifInstances,
    metadata: {
      ...baseDoc.metadata,
      sourceKind: baseDoc.metadata.sourceKind ?? 'svg_vector',
    },
  });
}

export interface AiBlueprintPromptSpecs {
  partTitle: string;
  widthMm: number;
  heightMm: number;
  materialName: string;
  thicknessMm: number;
  machineLabel: string;
  kerfMm: number;
  minHoleMm: number;
  minBridgeMm: number;
}

export function buildExternalAiBlueprintPrompt(specs: AiBlueprintPromptSpecs): string {
  const w = Number(specs.widthMm.toFixed(1));
  const h = Number(specs.heightMm.toFixed(1));
  return [
    `Generate a clean, manufacturing-ready parametric 2D SVG blueprint for CNC sheet cutting.`,
    ``,
    `PART & STOCK SPECS:`,
    `- Part Name: ${specs.partTitle || 'Custom Sheet Part'}`,
    `- Sheet Dimensions: ${w} mm (width) × ${h} mm (height)`,
    `- Stock Material: ${specs.thicknessMm.toFixed(1)} mm ${specs.materialName}`,
    `- Cutting Process: ${specs.machineLabel} (Kerf: ${specs.kerfMm.toFixed(2)} mm)`,
    `- Minimum Hole Diameter: >= ${specs.minHoleMm.toFixed(1)} mm`,
    `- Minimum Web / Bridge Width: >= ${specs.minBridgeMm.toFixed(1)} mm`,
    ``,
    `REQUIRED SVG LAYER & GEOMETRY CONTRACT:`,
    `1. Root tag MUST use exact millimeters and matching viewBox:`,
    `   <svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">`,
    `2. Group shapes strictly into these 3 CNC layers by group ID and stroke color:`,
    `   - <g id="outer_perimeter" fill="none" stroke="#DC2626" stroke-width="0.25"> — Closed outer part contour(s)`,
    `   - <g id="inner_pockets" fill="none" stroke="#2563EB" stroke-width="0.25"> — Closed internal cutouts, mounting holes, and slots`,
    `   - <g id="centerlines_score" fill="none" stroke="#16A34A" stroke-width="0.2"> — Open fold lines, centerlines, or single-line engraving marks`,
    `3. Use clean geometric primitives (<rect>, <circle>, <line>) or exact <path> commands (M, L, A, C, Z) in millimeter coordinates.`,
    `4. Do NOT emit raster <image>, <text>, <script>, or overlapping duplicate lines.`,
    `5. If adding cut-out stencil text, split enclosed letters (A, B, D, O, P, Q, R, 0, 4, 6, 8, 9) with >= ${specs.minBridgeMm.toFixed(1)} mm bridges so inner islands do not drop out.`,
    ``,
    `Return ONLY the complete <svg>...</svg> markup so I can paste it directly into VectorForge Blueprint Code.`,
  ].join('\n');
}
