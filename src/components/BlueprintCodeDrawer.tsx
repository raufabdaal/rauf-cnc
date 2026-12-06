import { Check, Code2, Copy, Download, Play, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AiBlueprintPromptSpecs,
  BLUEPRINT_TEMPLATES,
  buildBlankSheetSvg,
  buildExternalAiBlueprintPrompt,
  parseAndValidateBlueprintCode,
} from '../engine/blueprintBridge';
import { VectorDocument } from '../engine/vectorDocument';

interface BlueprintCodeDrawerProps {
  open: boolean;
  onClose: () => void;
  targetWidthMm: number;
  hasActiveDocument: boolean;
  activeSvg?: string;
  promptSpecs: AiBlueprintPromptSpecs;
  onApplyBlueprint: (doc: VectorDocument, mode: 'replace' | 'merge', label: string) => void;
  onDownloadReferencePng: () => void;
}

export function BlueprintCodeDrawer({
  open,
  onClose,
  targetWidthMm,
  hasActiveDocument,
  activeSvg = '',
  promptSpecs,
  onApplyBlueprint,
  onDownloadReferencePng,
}: BlueprintCodeDrawerProps) {
  const hasActiveGeometry = /<(?:path|rect|circle|ellipse|line|polyline|polygon)\b/i.test(
    activeSvg,
  );
  const initialSource = hasActiveGeometry ? 'active_sheet' : 'blank_sheet';
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(initialSource);
  const [code, setCode] = useState<string>(() =>
    hasActiveGeometry
      ? activeSvg
      : buildBlankSheetSvg(promptSpecs.widthMm, promptSpecs.heightMm),
  );
  const [isCustomCode, setIsCustomCode] = useState<boolean>(false);
  const [applyMode, setApplyMode] = useState<'replace' | 'merge'>('replace');
  const [preserveSvgScale, setPreserveSvgScale] = useState<boolean>(true);
  const [copiedPrompt, setCopiedPrompt] = useState<boolean>(false);
  const [applyFeedback, setApplyFeedback] = useState<string | null>(null);
  const prevOpenRef = useRef<boolean>(open);

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) return;

    if (justOpened && !isCustomCode) {
      if (hasActiveGeometry) {
        setSelectedTemplateId('active_sheet');
        setCode(activeSvg);
      } else {
        setSelectedTemplateId('blank_sheet');
        setCode(buildBlankSheetSvg(promptSpecs.widthMm, promptSpecs.heightMm));
      }
      setApplyFeedback(null);
      return;
    }

    if (!isCustomCode) {
      if (selectedTemplateId === 'active_sheet' && hasActiveGeometry) {
        setCode(activeSvg);
      } else if (selectedTemplateId === 'blank_sheet') {
        setCode(buildBlankSheetSvg(promptSpecs.widthMm, promptSpecs.heightMm));
      }
    }
  }, [open, activeSvg, hasActiveGeometry, promptSpecs.widthMm, promptSpecs.heightMm, selectedTemplateId, isCustomCode]);

  const previewValidation = useMemo(
    () =>
      parseAndValidateBlueprintCode({
        code,
        targetWidthMm: preserveSvgScale ? undefined : targetWidthMm,
        fallbackWidthMm: promptSpecs.widthMm,
        fallbackHeightMm: promptSpecs.heightMm,
      }),
    [code, preserveSvgScale, targetWidthMm, promptSpecs.widthMm, promptSpecs.heightMm],
  );

  const aiPromptText = useMemo(() => buildExternalAiBlueprintPrompt(promptSpecs), [promptSpecs]);

  if (!open) return null;

  const handleLoadTemplate = (id: string) => {
    setSelectedTemplateId(id);
    setApplyFeedback(null);
    if (id === 'active_sheet') {
      setCode(hasActiveGeometry ? activeSvg : buildBlankSheetSvg(promptSpecs.widthMm, promptSpecs.heightMm));
      setIsCustomCode(false);
      return;
    }
    if (id === 'blank_sheet') {
      setCode(buildBlankSheetSvg(promptSpecs.widthMm, promptSpecs.heightMm));
      setIsCustomCode(false);
      return;
    }
    const tpl = BLUEPRINT_TEMPLATES.find((t) => t.id === id);
    if (tpl) {
      setCode(tpl.svgCode);
      setIsCustomCode(false);
    }
  };

  const handleApply = () => {
    if (!previewValidation.ok || !previewValidation.document) return;
    const tpl = BLUEPRINT_TEMPLATES.find((t) => t.id === selectedTemplateId);
    const label =
      selectedTemplateId === 'active_sheet'
        ? promptSpecs.partTitle || 'Active Sheet SVG'
        : tpl && code.trim() === tpl.svgCode.trim()
          ? tpl.name
          : 'Blueprint SVG';
    onApplyBlueprint(previewValidation.document, applyMode, label);
    setApplyFeedback(
      `${applyMode === 'replace' ? 'Loaded' : 'Merged'} ${previewValidation.entityCount} entities (${previewValidation.widthMm}×${previewValidation.heightMm} mm)`,
    );
  };

  const handleCopyAiPrompt = async () => {
    try {
      await navigator.clipboard?.writeText(aiPromptText);
    } catch {
      // Clipboard may be blocked in restricted headless frames; expose generated text via state too
    }
    setCopiedPrompt(true);
    window.setTimeout(() => setCopiedPrompt(false), 2200);
  };

  return (
    <div
      data-testid="vf-blueprint-drawer"
      className="relative z-20 px-4 py-2.5 bg-[#FFFFFF] dark:bg-[#121824] border-b border-[#E5E7EB] dark:border-[#232C3B] flex flex-col gap-2 text-[11.5px] shrink-0 max-h-[48vh] overflow-y-auto shadow-sm"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
            <Code2 className="w-3.5 h-3.5 text-[#2563EB]" />
            <span>BLUEPRINT SVG &amp; AI CODE BRIDGE</span>
          </span>

          <select
            aria-label="Blueprint source"
            data-testid="vf-blueprint-template-select"
            value={selectedTemplateId}
            onChange={(e) => handleLoadTemplate(e.target.value)}
            className="h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[10.5px]"
          >
            {hasActiveGeometry && (
              <option value="active_sheet">
                Active Sheet SVG ({promptSpecs.widthMm.toFixed(0)}×{promptSpecs.heightMm.toFixed(0)} mm)
              </option>
            )}
            <option value="blank_sheet">
              Blank Sheet ({promptSpecs.widthMm.toFixed(0)}×{promptSpecs.heightMm.toFixed(0)} mm)
            </option>
            {BLUEPRINT_TEMPLATES.map((t) => (
              <option key={t.id} value={t.id}>
                Starter: {t.name}
              </option>
            ))}
          </select>

          {hasActiveGeometry && (isCustomCode || selectedTemplateId !== 'active_sheet') && (
            <button
              type="button"
              data-testid="vf-blueprint-sync-active"
              onClick={() => handleLoadTemplate('active_sheet')}
              className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#EEF2FF] dark:bg-[#1E293B] border border-[#C7D2FE] dark:border-[#334155] font-mono text-[10px] font-semibold text-[#3730A3] dark:text-[#93C5FD] cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Sync Active Sheet</span>
            </button>
          )}

          <div className="inline-flex rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] p-0.5 font-mono text-[10px]">
            <button
              type="button"
              data-testid="vf-blueprint-mode-replace"
              onClick={() => setApplyMode('replace')}
              className={`px-2 py-0.5 rounded cursor-pointer ${
                applyMode === 'replace'
                  ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold'
                  : 'text-[#4B5563] dark:text-[#9CA3AF]'
              }`}
            >
              Replace Sheet
            </button>
            <button
              type="button"
              data-testid="vf-blueprint-mode-merge"
              disabled={!hasActiveDocument}
              onClick={() => setApplyMode('merge')}
              className={`px-2 py-0.5 rounded cursor-pointer disabled:opacity-40 ${
                applyMode === 'merge'
                  ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold'
                  : 'text-[#4B5563] dark:text-[#9CA3AF]'
              }`}
            >
              Merge onto Sheet
            </button>
          </div>
        </div>

        <button
          type="button"
          aria-label="Close Blueprint Code drawer"
          onClick={onClose}
          className="p-1 rounded text-[#6B7280] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Main Split: SVG Editor (Left) + AI Prompt Bridge (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
        <div className="lg:col-span-8 flex flex-col gap-1.5">
          <textarea
            data-testid="vf-blueprint-editor"
            aria-label="Parametric SVG Blueprint Code"
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              setIsCustomCode(true);
              setApplyFeedback(null);
            }}
            spellCheck={false}
            rows={5}
            className="w-full p-2.5 rounded-lg bg-[#F7F7F8] dark:bg-[#0B0F17] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[10.5px] leading-relaxed text-[#111827] dark:text-[#E5E7EB] resize-y outline-none focus:border-[#2563EB]"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px]">
            <div className="flex flex-wrap items-center gap-2">
              {previewValidation.ok ? (
                <span
                  data-testid="vf-blueprint-status"
                  className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>
                    Valid · {previewValidation.widthMm}×{previewValidation.heightMm} mm · Outer {previewValidation.outerCount} · Pockets {previewValidation.holeCount} · Score {previewValidation.scoreCount}
                  </span>
                </span>
              ) : (
                <span data-testid="vf-blueprint-error" className="text-red-600 dark:text-red-400">
                  {previewValidation.error}
                </span>
              )}
              {previewValidation.warnings.length > 0 && (
                <span className="text-amber-700 dark:text-amber-400">
                  {previewValidation.warnings[0]}
                </span>
              )}
              {applyFeedback && (
                <span
                  data-testid="vf-blueprint-applied-msg"
                  className="text-[#2563EB] dark:text-[#60A5FA] font-semibold"
                >
                  {applyFeedback}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <label className="inline-flex items-center gap-1 cursor-pointer text-[#4B5563] dark:text-[#9CA3AF]">
                <input
                  type="checkbox"
                  checked={preserveSvgScale}
                  onChange={(e) => setPreserveSvgScale(e.target.checked)}
                  className="accent-[#111827] dark:accent-[#F3F4F6]"
                />
                <span>Use SVG mm</span>
              </label>
              <button
                type="button"
                data-testid="vf-blueprint-apply"
                disabled={!previewValidation.ok}
                onClick={handleApply}
                className="inline-flex items-center gap-1.5 h-7 px-3 rounded bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold hover:opacity-90 disabled:opacity-40 cursor-pointer"
              >
                <Play className="w-3 h-3" />
                <span>{applyMode === 'replace' ? 'Apply to Sheet' : 'Merge onto Sheet'}</span>
              </button>
            </div>
          </div>
        </div>

        {/* AI Prompt & Specs Bridge */}
        <div className="lg:col-span-4 rounded-lg bg-[#F7F7F8] dark:bg-[#0D121B] border border-[#E5E7EB] dark:border-[#232C3B] p-2.5 flex flex-col justify-between gap-2 font-mono text-[10.5px]">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[#111827] dark:text-[#F3F4F6]">
                AI BLUEPRINT PROMPT BRIDGE
              </span>
              <span className="text-[9.5px] text-[#6B7280] dark:text-[#9CA3AF]">
                {promptSpecs.widthMm.toFixed(0)}×{promptSpecs.heightMm.toFixed(0)} mm
              </span>
            </div>
            <p className="font-sans text-[11px] leading-snug text-[#4B5563] dark:text-[#9CA3AF]">
              Copy exact sheet bounds, kerf/bridge limits, and VectorForge layer conventions (#DC2626 outer, #2563EB pockets, #16A34A score) for any external AI tool, then paste the returned SVG here.
            </p>
            <pre
              data-testid="vf-ai-prompt-preview"
              className="max-h-24 overflow-auto p-1.5 rounded bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] text-[9.5px] leading-tight text-[#4B5563] dark:text-[#9CA3AF] whitespace-pre-wrap"
            >
              {aiPromptText}
            </pre>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="vf-copy-ai-prompt"
              onClick={handleCopyAiPrompt}
              className="flex-1 inline-flex items-center justify-center gap-1 h-7 px-2.5 rounded bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold hover:opacity-90 cursor-pointer"
            >
              {copiedPrompt ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedPrompt ? 'Copied Specs!' : 'Copy AI Blueprint Prompt'}</span>
            </button>
            <button
              type="button"
              data-testid="vf-blueprint-download-ref-png"
              onClick={onDownloadReferencePng}
              title="Download clean reference PNG to attach alongside the prompt"
              className="inline-flex items-center gap-1 h-7 px-2 rounded bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] cursor-pointer"
            >
              <Download className="w-3 h-3" />
              <span>Ref PNG</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
