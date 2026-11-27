export interface RasterBuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface Point {
  x: number;
  y: number;
}

export type CncLayerName = 'outer_profile' | 'holes' | 'features';
export type EngineMode = 'auto' | 'cad_centerline' | 'contour_logo';
export type ResolvedMode = 'cad_centerline' | 'contour_logo';

export interface CncCircle {
  cx: number;
  cy: number;
  r: number;
  layer: CncLayerName;
}

export interface CncPath {
  d: string;
  layer: CncLayerName;
  fill?: string;
  fillRule?: 'evenodd' | 'nonzero';
  stroke?: string;
  strokeWidth?: string;
}

export interface CncPreprocessResult {
  binaryMask: Uint8Array;
  edt: Float32Array;
  inkField: Uint8Array;
  isoLevel: number;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  upscaleFactor: number;
  otsuThreshold: number;
}

export interface CncVectorResult {
  svg: string;
  widthMm: number;
  heightMm: number;
  pixelWidth: number;
  pixelHeight: number;
  originalWidth: number;
  originalHeight: number;
  upscaleFactor: number;
  requestedMode: EngineMode;
  resolvedMode: ResolvedMode;
  outerCount: number;
  holeCount: number;
  featureCount: number;
  circleCount: number;
  arcCount: number;
  bezierCount: number;
  otsuThreshold: number;
  svgBytes: number;
  elapsedMs: number;
  preprocessed: CncPreprocessResult;
}
