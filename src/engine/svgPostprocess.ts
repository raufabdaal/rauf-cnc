import { CncCircle, CncPath } from './types';

export function formatCoord(val: number, decimals = 3): string {
  const factor = 10 ** decimals;
  const rounded = Math.round(val * factor) / factor;
  if (Object.is(rounded, -0) || rounded === 0) return '0';
  return Number(rounded.toFixed(decimals)).toString();
}

function serializeLayer(
  layerId: 'outer_profile' | 'holes' | 'features',
  circles: CncCircle[],
  paths: CncPath[],
  isFilledContourLayer = false,
): string {
  const attrs = isFilledContourLayer
    ? `id="${layerId}" fill-rule="evenodd" fill="#000000" stroke="none"`
    : `id="${layerId}" fill="none" stroke="#000000" stroke-width="0.1" stroke-linecap="round" stroke-linejoin="round"`;
  if (circles.length === 0 && paths.length === 0) {
    return `  <g ${attrs} />`;
  }
  const lines: string[] = [`  <g ${attrs}>`];
  for (const c of circles) {
    lines.push(
      `    <circle cx="${formatCoord(c.cx)}" cy="${formatCoord(c.cy)}" r="${formatCoord(c.r)}" />`,
    );
  }
  for (const p of paths) {
    if (p.fill && p.fill !== 'none') {
      const rule = p.fillRule ? ` fill-rule="${p.fillRule}"` : '';
      const stroke = p.stroke ?? 'none';
      lines.push(`    <path${rule} fill="${p.fill}" stroke="${stroke}" d="${p.d}" />`);
    } else {
      lines.push(`    <path d="${p.d}" />`);
    }
  }
  lines.push('  </g>');
  return lines.join('\n');
}

export function serializeCncSvg(params: {
  widthMm: number;
  heightMm: number;
  outerCircles: CncCircle[];
  outerPaths: CncPath[];
  holeCircles: CncCircle[];
  holePaths: CncPath[];
  featurePaths: CncPath[];
}): string {
  const wStr = formatCoord(params.widthMm);
  const hStr = formatCoord(params.heightMm);
  const isContourFilled =
    params.outerPaths.length > 0 &&
    params.outerPaths.every((p) => Boolean(p.fill && p.fill !== 'none'));

  const layers = [
    serializeLayer('outer_profile', params.outerCircles, params.outerPaths, isContourFilled),
    serializeLayer('holes', params.holeCircles, params.holePaths),
    serializeLayer('features', [], params.featurePaths),
  ].join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${wStr} ${hStr}" width="${wStr}mm" height="${hStr}mm">`,
    layers,
    '</svg>',
    '',
  ].join('\n');
}
