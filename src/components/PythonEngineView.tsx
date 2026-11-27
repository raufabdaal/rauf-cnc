import { useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';

import preprocessorSource from '../../preprocessor.py?raw';
import vectorizerSource from '../../vectorizer.py?raw';
import appSource from '../../app.py?raw';
import requirementsSource from '../../requirements.txt?raw';

interface PythonFileSpec {
  id: string;
  filename: string;
  summary: string;
  content: string;
}

const PYTHON_FILES: PythonFileSpec[] = [
  {
    id: 'preprocessor',
    filename: 'preprocessor.py',
    summary:
      '3x–4x cv2.INTER_CUBIC upscaling (<2400px), edge-preserving cv2.bilateralFilter, and automatic Otsu thresholding (cv2.THRESH_OTSU).',
    content: preprocessorSource,
  },
  {
    id: 'vectorizer',
    filename: 'vectorizer.py',
    summary:
      'Dual-mode CNC & Contour engine: Single Hairline EDT ridge thinning + tangent-enforced A arcs, plus Contour / Logo mode (cv2.approxPolyDP epsilon=0.5px collinear straight-edge merge, <0.5° H/V snap, >38° corner Beziers, and compound fill-rule="evenodd" outer+hole grouping).',
    content: vectorizerSource,
  },
  {
    id: 'app',
    filename: 'app.py',
    summary:
      'FastAPI POST /vectorize endpoint accepting target_width_mm and mode (auto | cad_centerline | contour_logo) with Side-by-Side / Red-vs-Cyan Overlay Diff viewer.',
    content: appSource,
  },
  {
    id: 'requirements',
    filename: 'requirements.txt',
    summary:
      'Pinned Python dependencies for OpenCV, SciPy, scikit-image, Pillow, NumPy, and FastAPI.',
    content: requirementsSource,
  },
];

export function PythonEngineView() {
  const [selectedId, setSelectedId] = useState<string>('vectorizer');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const activeFile = PYTHON_FILES.find((f) => f.id === selectedId) ?? PYTHON_FILES[0];

  const handleCopy = async () => {
    await navigator.clipboard.writeText(activeFile.content);
    setCopiedId(activeFile.id);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const handleDownload = () => {
    const blob = new Blob([activeFile.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = activeFile.filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <main className="flex-1 max-w-6xl w-full mx-auto p-6 flex flex-col gap-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900">CNC Python Reconstruction Engine</h1>
          <p className="text-sm text-slate-600 mt-1">
            Inspect or download the deterministic Python CNC &amp; Contour pipeline powered by OpenCV, SciPy, scikit-image, Pillow, and FastAPI.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white border border-slate-200 text-slate-700 rounded-md hover:bg-slate-50 transition-colors"
          >
            {copiedId === activeFile.id ? (
              <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
            )}
            {copiedId === activeFile.id ? 'Copied' : `Copy ${activeFile.filename}`}
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold bg-slate-900 text-white rounded-md hover:bg-slate-800 transition-colors"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            Download File
          </button>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-md overflow-hidden flex flex-col flex-1 min-h-[540px]">
        <div className="border-b border-slate-200 px-3 pt-2 flex items-center gap-2 overflow-x-auto bg-slate-50/70">
          {PYTHON_FILES.map((file) => {
            const isActive = file.id === activeFile.id;
            return (
              <button
                key={file.id}
                type="button"
                onClick={() => setSelectedId(file.id)}
                className={`px-3 py-2 text-xs font-mono border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  isActive
                    ? 'border-blue-600 text-slate-900 font-semibold bg-white rounded-t'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`}
              >
                {file.filename}
              </button>
            );
          })}
        </div>

        <div className="px-4 py-2.5 border-b border-slate-200 text-xs text-slate-600 bg-white">
          {activeFile.summary}
        </div>

        <pre
          data-testid="python-source-code"
          className="flex-1 p-5 text-xs font-mono text-slate-800 bg-slate-50 overflow-auto leading-relaxed"
        >
          {activeFile.content}
        </pre>
      </div>
    </main>
  );
}
