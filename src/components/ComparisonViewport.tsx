import { useMemo, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { CncLayerName, CncVectorResult } from '../engine/types';

type ViewportTab = 'side-by-side' | 'overlay' | 'xml';
type ZoomLevel = 'fit' | '100' | '200';

interface ComparisonViewportProps {
  originalDataUrl: string;
  redDiffDataUrl: string;
  result: CncVectorResult | null;
  error: string | null;
  isProcessing: boolean;
}

interface ParsedSvgCircle {
  cx: number;
  cy: number;
  r: number;
  layer: CncLayerName;
}

interface ParsedSvgPath {
  d: string;
  layer: CncLayerName;
  fill: string;
  fillRule?: 'evenodd' | 'nonzero';
  stroke: string;
}

interface ParsedCncSvg {
  viewBox: string;
  vbWidth: number;
  vbHeight: number;
  widthAttr: string;
  heightAttr: string;
  circles: ParsedSvgCircle[];
  paths: ParsedSvgPath[];
}

function parseCncSvgSafely(svgXml: string): ParsedCncSvg | null {
  if (!svgXml) return null;
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgXml, 'image/svg+xml');
    const svgEl = doc.querySelector('svg');
    if (!svgEl) return null;

    const viewBox = svgEl.getAttribute('viewBox') || '0 0 100 100';
    const parts = viewBox.trim().split(/\s+/).map(Number);
    const vbWidth = parts[2] || 100;
    const vbHeight = parts[3] || 100;
    const widthAttr = svgEl.getAttribute('width') || `${vbWidth}mm`;
    const heightAttr = svgEl.getAttribute('height') || `${vbHeight}mm`;

    const circles: ParsedSvgCircle[] = [];
    const paths: ParsedSvgPath[] = [];

    const layerIds: CncLayerName[] = ['outer_profile', 'holes', 'features'];
    for (const layerId of layerIds) {
      const group = svgEl.querySelector(`g#${layerId}`);
      if (!group) continue;
      const groupFill = group.getAttribute('fill') || 'none';
      const groupFillRule = group.getAttribute('fill-rule');
      const groupStroke = group.getAttribute('stroke') || '#000000';
      group.querySelectorAll('circle').forEach((c) => {
        const cx = Number(c.getAttribute('cx'));
        const cy = Number(c.getAttribute('cy'));
        const r = Number(c.getAttribute('r'));
        if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(r)) {
          circles.push({ cx, cy, r, layer: layerId });
        }
      });
      group.querySelectorAll('path').forEach((p) => {
        const d = p.getAttribute('d');
        if (d) {
          const rawRule = p.getAttribute('fill-rule') ?? groupFillRule;
          const fillRule =
            rawRule === 'evenodd' || rawRule === 'nonzero' ? rawRule : undefined;
          paths.push({
            d,
            layer: layerId,
            fill: p.getAttribute('fill') ?? groupFill,
            fillRule,
            stroke: p.getAttribute('stroke') ?? groupStroke,
          });
        }
      });
    }

    return { viewBox, vbWidth, vbHeight, widthAttr, heightAttr, circles, paths };
  } catch {
    return null;
  }
}

export function ComparisonViewport({
  originalDataUrl,
  redDiffDataUrl,
  result,
  error,
  isProcessing,
}: ComparisonViewportProps) {
  const [viewTab, setViewTab] = useState<ViewportTab>('side-by-side');
  const [zoom, setZoom] = useState<ZoomLevel>('fit');
  const [copiedXml, setCopiedXml] = useState(false);

  const parsedSvg = useMemo(
    () => (result ? parseCncSvgSafely(result.svg) : null),
    [result],
  );

  const handleCopyXml = async () => {
    if (!result?.svg) return;
    await navigator.clipboard.writeText(result.svg);
    setCopiedXml(true);
    setTimeout(() => setCopiedXml(false), 1800);
  };

  const getSizeProps = () => {
    if (zoom === 'fit') {
      return {
        className: 'max-w-full max-h-[58vh] w-auto h-auto',
        style: undefined as React.CSSProperties | undefined,
      };
    }
    if (zoom === '100') {
      return {
        className: 'w-auto h-auto max-w-none',
        style: result ? { width: `${result.originalWidth}px` } : undefined,
      };
    }
    return {
      className: 'w-auto h-auto max-w-none',
      style: result ? { width: `${Math.min(3200, result.originalWidth * 2)}px` } : undefined,
    };
  };

  const renderVectorSvg = () => {
    if (!parsedSvg) {
      return <div className="text-xs text-slate-500">No SVG output yet.</div>;
    }

    const { className, style } = getSizeProps();
    const aspectRatio = `${parsedSvg.vbWidth} / ${parsedSvg.vbHeight}`;

    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox={parsedSvg.viewBox}
        width={result?.pixelWidth ?? 640}
        height={result?.pixelHeight ?? 420}
        style={{ aspectRatio, ...style }}
        role="img"
        aria-label="Vectorized CNC SVG preview"
        data-testid="vector-svg-preview"
        className={`bg-white shadow-xs border border-slate-200 ${className}`}
      >
        {parsedSvg.circles.map((c, idx) => (
          <circle
            key={`c-${idx}`}
            cx={c.cx}
            cy={c.cy}
            r={c.r}
            fill="none"
            stroke="#0f172a"
            strokeWidth={1.6}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {parsedSvg.paths.map((p, idx) =>
          p.fill && p.fill !== 'none' ? (
            <path
              key={`p-${idx}`}
              d={p.d}
              fill={p.fill === '#000000' ? '#0f172a' : p.fill}
              fillRule={p.fillRule ?? 'evenodd'}
              stroke="none"
            />
          ) : (
            <path
              key={`p-${idx}`}
              d={p.d}
              fill="none"
              stroke="#0f172a"
              strokeWidth={1.6}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ),
        )}
      </svg>
    );
  };

  const renderRasterImg = (src: string, alt: string, testId: string) => {
    if (!src) {
      return <div className="text-xs text-slate-500">No image loaded.</div>;
    }
    const { className, style } = getSizeProps();
    return (
      <img
        src={src}
        alt={alt}
        data-testid={testId}
        style={style}
        referrerPolicy="no-referrer"
        className={`bg-white shadow-xs border border-slate-200 ${className}`}
      />
    );
  };

  return (
    <main className="flex-1 flex flex-col min-w-0 p-5 gap-4 overflow-hidden">
      {/* Toolbar: strictly 3 view modes + zoom controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-md"
          role="tablist"
          aria-label="Viewport Mode"
        >
          {(
            [
              { id: 'side-by-side', label: 'Side-by-Side' },
              { id: 'overlay', label: 'Overlay Diff' },
              { id: 'xml', label: 'SVG XML' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={viewTab === tab.id}
              onClick={() => setViewTab(tab.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                viewTab === tab.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {viewTab !== 'xml' && (
          <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-md" role="group" aria-label="Zoom">
            {(['fit', '100', '200'] as const).map((z) => (
              <button
                key={z}
                type="button"
                onClick={() => setZoom(z)}
                aria-pressed={zoom === z}
                className={`px-2.5 py-1 text-xs font-mono rounded transition-colors whitespace-nowrap ${
                  zoom === z
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {z === 'fit' ? 'Fit' : `${z}%`}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Metrics bar: clean unboxed tabular figures */}
      <div
        data-testid="metrics-bar"
        className="bg-white border border-slate-200 rounded-md px-4 py-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600"
      >
        <span>
          Mode{' '}
          <strong className="font-mono text-slate-900 font-medium" data-testid="metric-mode">
            {result
              ? result.resolvedMode === 'contour_logo'
                ? 'Contour / Logo'
                : 'CAD Centerline'
              : '—'}
          </strong>
        </span>
        <span aria-hidden="true" className="text-slate-300">·</span>
        <span>
          Physical Size{' '}
          <strong className="font-mono tabular-nums text-slate-900 font-medium" data-testid="metric-size-mm">
            {result ? `${result.widthMm}×${result.heightMm} mm` : '—'}
          </strong>
        </span>
        <span aria-hidden="true" className="text-slate-300">·</span>
        <span>
          Outer Profile{' '}
          <strong className="font-mono tabular-nums text-slate-900 font-medium" data-testid="metric-outer">
            {result ? result.outerCount : '—'}
          </strong>
        </span>
        <span aria-hidden="true" className="text-slate-300">·</span>
        <span>
          {result?.resolvedMode === 'contour_logo' ? 'Embedded Holes' : 'Holes'}{' '}
          <strong className="font-mono tabular-nums text-slate-900 font-medium" data-testid="metric-holes">
            {result ? result.holeCount : '—'}
          </strong>
        </span>
        <span aria-hidden="true" className="text-slate-300">·</span>
        <span>
          Features{' '}
          <strong className="font-mono tabular-nums text-slate-900 font-medium" data-testid="metric-features">
            {result ? result.featureCount : '—'}
          </strong>
        </span>
        <span aria-hidden="true" className="text-slate-300">·</span>
        <span>
          Circles / Arcs / Beziers{' '}
          <strong className="font-mono tabular-nums text-slate-900 font-medium" data-testid="metric-primitives">
            {result ? `${result.circleCount} / ${result.arcCount} / ${result.bezierCount}` : '—'}
          </strong>
        </span>
        <span aria-hidden="true" className="text-slate-300">·</span>
        <span>
          Trace Time{' '}
          <strong className="font-mono tabular-nums text-slate-900 font-medium">
            {result ? `${result.elapsedMs.toFixed(1)} ms` : '—'}
          </strong>
        </span>
      </div>

      {error && (
        <div role="alert" className="bg-red-50 border border-red-200 text-red-700 text-xs px-4 py-2.5 rounded-md">
          {error}
        </div>
      )}

      {/* Viewport body */}
      {viewTab === 'side-by-side' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 flex-1 min-h-[460px]">
          <div className="bg-white border border-slate-200 rounded-md flex flex-col overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-900">Original Raster</span>
              <span className="font-mono tabular-nums text-slate-500">
                {result
                  ? `${result.originalWidth}×${result.originalHeight} px (${result.upscaleFactor}× internal)`
                  : ''}
              </span>
            </div>
            <div className="flex-1 checkerboard-surface p-4 flex items-center justify-center overflow-auto">
              {renderRasterImg(originalDataUrl, 'Original raster source', 'original-raster-preview')}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-md flex flex-col overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-900">
                {result?.resolvedMode === 'contour_logo'
                  ? 'Contour / Logo Cutout SVG'
                  : 'CNC Centerline SVG'}{' '}
                {isProcessing ? '(Updating...)' : ''}
              </span>
              <span className="font-mono tabular-nums text-slate-500">
                {parsedSvg ? `${parsedSvg.widthAttr} × ${parsedSvg.heightAttr}` : ''}
              </span>
            </div>
            <div className="flex-1 checkerboard-surface p-4 flex items-center justify-center overflow-auto">
              {renderVectorSvg()}
            </div>
          </div>
        </div>
      )}

      {viewTab === 'overlay' && (
        <div className="bg-white border border-slate-200 rounded-md flex flex-col flex-1 min-h-[460px] overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4 text-xs">
            <span className="font-semibold text-slate-900">
              {result?.resolvedMode === 'contour_logo'
                ? 'Contour Overlay Diff'
                : 'Centerline Overlay Diff'}
            </span>
            <div className="flex items-center gap-4 text-xs text-slate-600">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-xs bg-red-500 inline-block" aria-hidden="true" />
                Original Raster
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-xs bg-cyan-400 inline-block" aria-hidden="true" />
                {result?.resolvedMode === 'contour_logo' ? 'Vector Contours' : 'Vector Centerlines'}
              </span>
            </div>
          </div>
          <div className="flex-1 bg-slate-950 p-6 flex items-center justify-center overflow-auto">
            <div className="relative inline-block border border-slate-800">
              <img
                src={redDiffDataUrl || originalDataUrl}
                alt="Original raster rendered in red for overlay diff"
                data-testid="overlay-red-raster"
                style={getSizeProps().style}
                referrerPolicy="no-referrer"
                className={`block ${getSizeProps().className}`}
              />
              {parsedSvg && (
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox={parsedSvg.viewBox}
                  data-testid="overlay-cyan-svg"
                  className="absolute inset-0 w-full h-full pointer-events-none"
                >
                  {parsedSvg.circles.map((c, idx) => (
                    <circle
                      key={`oc-${idx}`}
                      cx={c.cx}
                      cy={c.cy}
                      r={c.r}
                      fill="none"
                      stroke="#22d3ee"
                      strokeWidth={1.75}
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                  {parsedSvg.paths.map((p, idx) => (
                    <path
                      key={`op-${idx}`}
                      d={p.d}
                      fill="none"
                      stroke="#22d3ee"
                      strokeWidth={1.75}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                </svg>
              )}
            </div>
          </div>
        </div>
      )}

      {viewTab === 'xml' && (
        <div className="bg-white border border-slate-200 rounded-md flex flex-col flex-1 min-h-[460px] overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-900">
              CAD-Ready SVG XML (Millimeter Units &amp; Layered &lt;g&gt;)
            </span>
            <button
              type="button"
              onClick={handleCopyXml}
              disabled={!result?.svg}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 border border-slate-200 rounded text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
            >
              {copiedXml ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedXml ? 'Copied' : 'Copy XML'}
            </button>
          </div>
          <pre
            data-testid="svg-xml-code"
            className="flex-1 p-4 text-xs font-mono text-slate-800 bg-slate-50 overflow-auto leading-relaxed whitespace-pre-wrap break-all"
          >
            {result?.svg || 'No SVG generated yet.'}
          </pre>
        </div>
      )}
    </main>
  );
}
