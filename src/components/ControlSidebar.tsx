import React, { useRef } from 'react';
import { Upload } from 'lucide-react';
import { SAMPLE_FIXTURES } from '../engine/samples';
import { CncVectorResult, EngineMode } from '../engine/types';

interface ControlSidebarProps {
  activeSampleId: string | null;
  uploadedFilename: string | null;
  targetWidthMm: number;
  mode: EngineMode;
  result: CncVectorResult | null;
  onSelectSample: (sampleId: string) => void;
  onUploadFile: (file: File) => void;
  onChangeTargetWidthMm: (widthMm: number) => void;
  onChangeMode: (mode: EngineMode) => void;
}

const MODE_OPTIONS: Array<{ id: EngineMode; label: string; hint: string }> = [
  { id: 'auto', label: 'Auto', hint: 'Detects linework vs filled typography' },
  {
    id: 'cad_centerline',
    label: 'Single Hairline (Centerline)',
    hint: '1px medial stroke, fill="none", 0/45/90° snap',
  },
  {
    id: 'contour_logo',
    label: 'Contour / Logo (Filled)',
    hint: 'Compound evenodd paths, merged straight edges',
  },
];

export function ControlSidebar({
  activeSampleId,
  uploadedFilename,
  targetWidthMm,
  mode,
  result,
  onSelectSample,
  onUploadFile,
  onChangeTargetWidthMm,
  onChangeMode,
}: ControlSidebarProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onUploadFile(file);
      e.target.value = '';
    }
  };

  const handleWidthInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const parsed = Number(e.target.value);
    if (Number.isFinite(parsed) && parsed > 0) {
      onChangeTargetWidthMm(Math.min(5000, Math.max(1, parsed)));
    }
  };

  const resolvedLabel =
    result?.resolvedMode === 'contour_logo'
      ? 'Contour / Logo (Compound evenodd)'
      : 'Single Hairline (Centerline)';

  return (
    <aside
      aria-label="CNC Reconstruction Controls"
      className="w-full lg:w-76 bg-white border-b lg:border-b-0 lg:border-r border-slate-200 p-4 flex flex-col gap-4 shrink-0 overflow-y-auto"
    >
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-slate-900">Source Drawing</h2>
          {uploadedFilename && (
            <span className="text-xs text-slate-500 truncate max-w-[140px]" title={uploadedFilename}>
              {uploadedFilename}
            </span>
          )}
        </div>

        <input
          ref={fileInputRef}
          id="raster-upload"
          type="file"
          accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
          onChange={handleFileChange}
          className="hidden"
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-300 border-dashed rounded-md hover:bg-slate-100 hover:border-slate-400 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          <Upload className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
          Upload PNG, JPG, or WebP
        </button>

        <div className="flex flex-col gap-1 pt-1">
          <span className="text-xs text-slate-500">Sample fixtures</span>
          <div className="flex flex-col gap-1">
            {SAMPLE_FIXTURES.map((fixture) => {
              const selected = activeSampleId === fixture.id && !uploadedFilename;
              return (
                <button
                  key={fixture.id}
                  type="button"
                  onClick={() => onSelectSample(fixture.id)}
                  className={`text-left px-2.5 py-2 rounded-md border text-xs transition-colors ${
                    selected
                      ? 'bg-blue-50/70 border-blue-200 text-slate-900 font-medium'
                      : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <div className="truncate">{fixture.name}</div>
                  <div className="text-[11px] text-slate-500 truncate">{fixture.subtitle}</div>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <div className="h-px bg-slate-200" />

      <section className="flex flex-col gap-2">
        <h2 className="text-xs font-semibold text-slate-900">Reconstruction Mode</h2>
        <div
          role="group"
          aria-label="Reconstruction Mode"
          className="grid grid-cols-1 gap-1"
        >
          {MODE_OPTIONS.map((opt) => {
            const active = mode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                onClick={() => onChangeMode(opt.id)}
                className={`text-left px-2.5 py-1.5 rounded-md border text-xs transition-colors ${
                  active
                    ? 'bg-slate-900 border-slate-900 text-white'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <div className="font-medium leading-tight">{opt.label}</div>
                <div className={`text-[11px] ${active ? 'text-slate-300' : 'text-slate-500'}`}>
                  {opt.hint}
                </div>
              </button>
            );
          })}
        </div>
        {result && (
          <p className="text-[11px] text-slate-600 leading-relaxed" data-testid="resolved-mode-label">
            Active: <span className="font-medium text-slate-900">{resolvedLabel}</span>
          </p>
        )}
      </section>

      <div className="h-px bg-slate-200" />

      <section className="flex flex-col gap-2">
        <label htmlFor="target-width-mm" className="text-xs font-semibold text-slate-900">
          Target Physical Width (mm)
        </label>
        <div className="flex items-center gap-2">
          <input
            id="target-width-mm"
            type="number"
            min={1}
            max={5000}
            step={1}
            value={targetWidthMm}
            onChange={handleWidthInput}
            className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded-md text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600"
          />
          <span className="text-xs font-mono text-slate-500 shrink-0">mm</span>
        </div>
        <p className="text-[11px] text-slate-500 leading-relaxed">
          Sets exact physical SVG dimensions and viewBox scale
          {result ? ` (${result.widthMm} × ${result.heightMm} mm)` : ''}.
        </p>
      </section>

      <div className="h-px bg-slate-200" />

      <section className="flex flex-col gap-2">
        <h2 className="text-xs font-semibold text-slate-900">CAD Layer Breakdown</h2>
        <dl className="grid grid-cols-2 gap-y-1.5 text-xs text-slate-600">
          <dt>outer_profile</dt>
          <dd className="text-right font-mono tabular-nums text-slate-900 font-medium">
            {result ? result.outerCount : '—'}
          </dd>
          <dt>{result?.resolvedMode === 'contour_logo' ? 'Embedded holes (evenodd)' : 'holes'}</dt>
          <dd className="text-right font-mono tabular-nums text-slate-900 font-medium">
            {result ? result.holeCount : '—'}
          </dd>
          <dt>features</dt>
          <dd className="text-right font-mono tabular-nums text-slate-900 font-medium">
            {result ? result.featureCount : '—'}
          </dd>
          <dt>Exact &lt;circle&gt;</dt>
          <dd className="text-right font-mono tabular-nums text-slate-900 font-medium">
            {result ? result.circleCount : '—'}
          </dd>
          <dt>Arc spans (A)</dt>
          <dd className="text-right font-mono tabular-nums text-slate-900 font-medium">
            {result ? result.arcCount : '—'}
          </dd>
          <dt>Cubic Beziers (C)</dt>
          <dd className="text-right font-mono tabular-nums text-slate-900 font-medium">
            {result ? result.bezierCount : '—'}
          </dd>
          <dt>Cubic upscale</dt>
          <dd className="text-right font-mono tabular-nums text-slate-900 font-medium">
            {result ? `${result.upscaleFactor}×` : '—'}
          </dd>
          <dt>Auto Otsu cutoff</dt>
          <dd className="text-right font-mono tabular-nums text-slate-900 font-medium">
            {result ? result.otsuThreshold : '—'}
          </dd>
        </dl>
      </section>
    </aside>
  );
}
