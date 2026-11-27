import { Download } from 'lucide-react';

export type ActiveTab = 'workbench' | 'python' | 'guide';

interface TopBarProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  onDownloadSvg: () => void;
  canDownload: boolean;
}

export function TopBar({
  activeTab,
  onSelectTab,
  onDownloadSvg,
  canDownload,
}: TopBarProps) {
  const navItems: Array<{ id: ActiveTab; label: string; mobileLabel: string }> = [
    { id: 'workbench', label: 'Workbench', mobileLabel: 'Workbench' },
    { id: 'python', label: 'Python Engine', mobileLabel: 'Python' },
    { id: 'guide', label: 'Run Guide', mobileLabel: 'Guide' },
  ];

  return (
    <header className="bg-white border-b border-slate-200 px-3 sm:px-6 h-14 flex items-center justify-between gap-2 sm:gap-8 shrink-0">
      <button
        type="button"
        onClick={() => onSelectTab('workbench')}
        className="text-sm sm:text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 rounded"
      >
        VectorForge
      </button>

      <nav aria-label="Primary" className="flex items-center gap-2.5 sm:gap-6 min-w-0">
        {navItems.map((item) => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`py-4 text-xs sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                isActive
                  ? 'border-blue-600 text-slate-900'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <span className="hidden sm:inline">{item.label}</span>
              <span className="sm:hidden">{item.mobileLabel}</span>
            </button>
          );
        })}
      </nav>

      <div className="flex items-center shrink-0">
        <button
          type="button"
          onClick={onDownloadSvg}
          disabled={!canDownload}
          className="inline-flex items-center gap-1.5 px-2.5 sm:px-4 py-1.5 sm:py-2 text-xs font-semibold text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          <span className="hidden sm:inline">Download SVG</span>
          <span className="sm:hidden">SVG</span>
        </button>
      </div>
    </header>
  );
}
