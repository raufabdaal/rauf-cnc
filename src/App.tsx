import { useMemo, useState } from 'react';
import { ComparisonViewport } from './components/ComparisonViewport';
import { ControlSidebar } from './components/ControlSidebar';
import { PythonEngineView } from './components/PythonEngineView';
import { RunGuideView } from './components/RunGuideView';
import { ActiveTab, TopBar } from './components/TopBar';
import { buildRedDiffRasterBuffer, preprocessForCnc } from './engine/preprocessor';
import { rasterBufferToDataUrl, SAMPLE_FIXTURES } from './engine/samples';
import { EngineMode, RasterBuffer } from './engine/types';
import { vectorizeCncRaster } from './engine/vectorizer';

async function decodeUploadedImageFile(file: File): Promise<RasterBuffer> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode uploaded image. Use PNG, JPG, or WebP.'));
      el.src = objectUrl;
    });

    const maxDim = 1600;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    ctx.drawImage(img, 0, 0, width, height);
    const imgData = ctx.getImageData(0, 0, width, height);
    return {
      width,
      height,
      data: imgData.data,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export default function App() {
  const initialSample = SAMPLE_FIXTURES[0];

  const [activeTab, setActiveTab] = useState<ActiveTab>('workbench');
  const [activeSampleId, setActiveSampleId] = useState<string | null>(initialSample.id);
  const [uploadedFilename, setUploadedFilename] = useState<string | null>(null);
  const [targetWidthMm, setTargetWidthMm] = useState<number>(100);
  const [mode, setMode] = useState<EngineMode>('auto');

  const [sourceBuffer, setSourceBuffer] = useState<RasterBuffer>(() => initialSample.buildBuffer());
  const [uploadError, setUploadError] = useState<string | null>(null);

  const originalDataUrl = useMemo(() => rasterBufferToDataUrl(sourceBuffer), [sourceBuffer]);
  const redDiffDataUrl = useMemo(
    () => rasterBufferToDataUrl(buildRedDiffRasterBuffer(sourceBuffer)),
    [sourceBuffer],
  );
  const preprocessed = useMemo(() => preprocessForCnc(sourceBuffer), [sourceBuffer]);

  const { result, error: vectorError } = useMemo(() => {
    try {
      const output = vectorizeCncRaster(sourceBuffer, targetWidthMm, mode, preprocessed);
      return { result: output, error: null as string | null };
    } catch (err) {
      return {
        result: null,
        error: err instanceof Error ? err.message : 'CNC vectorization failed.',
      };
    }
  }, [sourceBuffer, targetWidthMm, mode, preprocessed]);

  const error = uploadError ?? vectorError;
  const isProcessing = false;

  const handleSelectSample = (sampleId: string) => {
    const fixture = SAMPLE_FIXTURES.find((s) => s.id === sampleId);
    if (!fixture) return;
    setUploadError(null);
    setActiveSampleId(fixture.id);
    setUploadedFilename(null);
    setSourceBuffer(fixture.buildBuffer());
  };

  const handleUploadFile = async (file: File) => {
    setUploadError(null);
    try {
      const buffer = await decodeUploadedImageFile(file);
      setActiveSampleId(null);
      setUploadedFilename(file.name);
      setSourceBuffer(buffer);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to load uploaded file.');
    }
  };

  const handleDownloadSvg = () => {
    if (!result?.svg) return;
    const baseName = uploadedFilename
      ? uploadedFilename.replace(/\.[^.]+$/, '')
      : activeSampleId || 'cnc-part';
    const blob = new Blob([result.svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${baseName}-${targetWidthMm}mm.svg`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        onDownloadSvg={handleDownloadSvg}
        canDownload={Boolean(result?.svg)}
      />

      {activeTab === 'workbench' && (
        <div className="flex-1 flex flex-col lg:flex-row min-h-0">
          <ControlSidebar
            activeSampleId={activeSampleId}
            uploadedFilename={uploadedFilename}
            targetWidthMm={targetWidthMm}
            mode={mode}
            result={result}
            onSelectSample={handleSelectSample}
            onUploadFile={handleUploadFile}
            onChangeTargetWidthMm={setTargetWidthMm}
            onChangeMode={setMode}
          />
          <ComparisonViewport
            originalDataUrl={originalDataUrl}
            redDiffDataUrl={redDiffDataUrl}
            result={result}
            error={error}
            isProcessing={isProcessing}
          />
        </div>
      )}

      {activeTab === 'python' && <PythonEngineView />}
      {activeTab === 'guide' && <RunGuideView />}
    </div>
  );
}
