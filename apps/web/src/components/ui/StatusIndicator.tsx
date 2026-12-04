type StatusState = 'online' | 'degraded' | 'offline' | 'checking';

interface StatusIndicatorProps {
  state: StatusState;
  label: string;
}

const dotStyles: Record<StatusState, string> = {
  online: 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.65)]',
  degraded: 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.65)]',
  offline: 'bg-rose-400',
  checking: 'bg-zinc-500 animate-pulse',
};

export function StatusIndicator({ state, label }: StatusIndicatorProps) {
  return (
    <div className="inline-flex items-center gap-2 rounded-md border border-border-subtle bg-surface-elevated px-2.5 py-1 text-xs text-zinc-300">
      <span className={`h-2 w-2 rounded-full ${dotStyles[state]}`} />
      <span className="font-mono text-[11px]">{label}</span>
    </div>
  );
}
