import React, { useState, useEffect, useMemo, useRef, useDeferredValue, useCallback } from 'react';
import { Terminal, RefreshCw, Trash2, Search, AlertCircle, CheckCircle2, AlertTriangle, Info } from 'lucide-react';
import { TerminalLogEntry } from '../services/loggerService.js';
import { EngineService } from '../services/engineService.js';
import {
  usePersistedState,
  useRestoredContainerScroll,
  useVisibilityPausedInterval,
} from '../core/workspacePersistence.js';
import { Badge, Button, ConfirmModal, Input, Modal, Select } from './ui/index.js';

interface StackFrame {
  raw: string;
  fn: string;
  location: string;
}

function parseStackFrames(stackInput: any): StackFrame[] {
  let stackStr = '';
  if (typeof stackInput === 'string') {
    stackStr = stackInput;
  } else if (stackInput && typeof stackInput === 'object') {
    stackStr = stackInput.stack || stackInput.error || JSON.stringify(stackInput);
  }
  if (!stackStr || typeof stackStr !== 'string') return [];

  const lines = stackStr.split('\n');
  const frames: StackFrame[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('at ')) {
      const match = trimmed.match(/^at\s+(.*?)\s+\((.*?)\)$/) || trimmed.match(/^at\s+(.*)$/);
      if (match) {
        frames.push({
          raw: trimmed,
          fn: match[1] || 'anonymous',
          location: match[2] || match[1] || '',
        });
      } else {
        frames.push({ raw: trimmed, fn: 'anonymous', location: trimmed });
      }
    }
  }
  return frames;
}

const TerminalLogRow = React.memo<{ log: TerminalLogEntry }>(({ log }) => {
  const time = log.timestamp.slice(11, 19);
  const stack = log.details && typeof log.details === 'object' ? log.details?.stack : null;
  const frames = useMemo(
    () => (log.details ? parseStackFrames(stack || log.details) : []),
    [log.details, stack]
  );
  const metadataDetails = useMemo(() => {
    if (!log.details || typeof log.details !== 'object' || Array.isArray(log.details)) {
      return null;
    }
    const entries = Object.entries(log.details).filter(
      ([k, v]) => k !== 'stack' && v !== undefined
    );
    if (entries.length === 0) return null;
    return Object.fromEntries(entries);
  }, [log.details]);

  return (
    <div
      className={`list-item-contain px-3.5 py-2 flex items-start gap-2 transition-colors duration-150 ${
        log.level === 'ERROR'
          ? 'bg-rose-500/[0.06] text-rose-200'
          : log.level === 'WARN'
          ? 'bg-amber-500/[0.05] text-amber-200'
          : log.level === 'SUCCESS'
          ? 'bg-emerald-500/[0.04] text-emerald-200'
          : 'text-zinc-300'
      }`}
    >
      <div className="shrink-0 mt-0.5">
        {log.level === 'ERROR' && <AlertCircle className="w-3.5 h-3.5 text-theme-danger" />}
        {log.level === 'WARN' && <AlertTriangle className="w-3.5 h-3.5 text-theme-warning" />}
        {log.level === 'SUCCESS' && <CheckCircle2 className="w-3.5 h-3.5 text-theme-success" />}
        {log.level === 'INFO' && <Info className="w-3.5 h-3.5 text-theme-info" />}
      </div>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5 mb-0.5 flex-wrap">
          <span className="text-zinc-400 text-xs font-normal tabular-nums">{time}</span>
          <Badge
            variant={
              log.level === 'ERROR'
                ? 'danger'
                : log.level === 'WARN'
                ? 'warning'
                : log.level === 'SUCCESS'
                ? 'success'
                : 'default'
            }
            size="xs"
          >
            {log.level}
          </Badge>
          <span className="text-xs text-zinc-400 font-medium">
            {log.category} · {log.source}
          </span>
        </div>

        <p className="text-sm font-normal leading-snug break-words text-zinc-100">{log.message}</p>

        {log.details && (
          <div className="mt-1.5 p-2.5 rounded-lg bg-white/[0.04] text-xs text-zinc-300 overflow-x-auto space-y-1.5">
            {metadataDetails && (
              <pre className="text-zinc-300 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">
                {JSON.stringify(metadataDetails, null, 2)}
              </pre>
            )}
            {frames.length > 0 ? (
              <div>
                <div className="font-semibold text-rose-400 mb-0.5">
                  Stack Trace ({frames.length} frames)
                </div>
                <div className="space-y-0.5 text-xs">
                  {frames.map((frame, idx) => (
                    <div key={idx} className="flex items-start gap-1.5">
                      <span className="text-zinc-500 w-6 text-right shrink-0">#{idx}</span>
                      <span className="text-emerald-400 shrink-0 font-medium">{frame.fn}</span>
                      <span className="text-zinc-400 truncate font-normal" title={frame.location}>
                        {frame.location}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : !metadataDetails ? (
              <pre className="text-zinc-400 whitespace-pre-wrap break-words font-sans font-normal">
                {typeof log.details === 'object'
                  ? JSON.stringify(log.details, null, 2)
                  : String(log.details)}
              </pre>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
});

TerminalLogRow.displayName = 'TerminalLogRow';

interface TerminalModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAutoLoggingChanged?: (disabled: boolean, envForced?: boolean) => void;
}

export const TerminalModal: React.FC<TerminalModalProps> = React.memo(({ isOpen, onClose, onAutoLoggingChanged }) => {
  const [logs, setLogs] = useState<TerminalLogEntry[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [selectedCategory, setSelectedCategory] = usePersistedState<string>('terminal.selectedCategory', 'ALL');
  const [selectedLevel, setSelectedLevel] = usePersistedState<string>('terminal.selectedLevel', 'ALL');
  const [searchQuery, setSearchQuery] = usePersistedState<string>('terminal.searchQuery', '');
  const deferredSearch = useDeferredValue(searchQuery);
  const [autoScroll, setAutoScroll] = usePersistedState<boolean>('terminal.autoScroll', true);
  const [autoLoggingDisabled, setAutoLoggingDisabled] = useState<boolean>(false);
  const [envForced, setEnvForced] = useState<boolean>(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [isTogglingLogging, setIsTogglingLogging] = useState<boolean>(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const logsSigRef = useRef<string>('');
  useRestoredContainerScroll('terminalBody', scrollRef, isOpen && !autoScroll);

  const fetchLogs = useCallback(async (silent = false) => {
    try {
      if (!silent) setIsLoading(true);
      const res = await EngineService.getTerminalLogsDetailed({ limit: 500 });
      if (typeof res?.envForced === 'boolean') {
        setEnvForced(res.envForced);
      }
      if (typeof res?.autoLoggingDisabled === 'boolean') {
        setAutoLoggingDisabled(res.autoLoggingDisabled);
        onAutoLoggingChanged?.(res.autoLoggingDisabled, res.envForced);
      }
      const list = Array.isArray(res?.logs) ? res.logs : [];
      const sig = `${list.length}:${list[0]?.id || ''}:${list[list.length - 1]?.id || ''}`;
      if (sig !== logsSigRef.current) {
        logsSigRef.current = sig;
        setLogs(list);
      }
    } catch {
      if (!silent) {
        setToggleError('Unable to refresh terminal logs.');
      }
    } finally {
      if (!silent) setIsLoading(false);
    }
  }, [onAutoLoggingChanged]);

  const handleToggleAutoLogging = useCallback(async () => {
    if (envForced && autoLoggingDisabled) {
      setToggleError('Locked off by DISABLE_AUTO_LOGGING env var or --disable-auto-logging flag.');
      return;
    }
    setToggleError(null);
    setIsTogglingLogging(true);
    try {
      const nextDisabled = !autoLoggingDisabled;
      const result = await EngineService.setAutoLoggingDisabled(nextDisabled);
      if (typeof result.envForced === 'boolean') {
        setEnvForced(result.envForced);
      }
      if (!result.success) {
        setToggleError(result.error || 'Failed to update auto logging setting.');
        return;
      }
      setAutoLoggingDisabled(result.autoLoggingDisabled);
      onAutoLoggingChanged?.(result.autoLoggingDisabled, result.envForced);
      if (result.autoLoggingDisabled) {
        logsSigRef.current = '';
        setLogs([]);
      } else {
        await fetchLogs(false);
      }
    } catch {
      setToggleError('Failed to update auto logging setting.');
    } finally {
      setIsTogglingLogging(false);
    }
  }, [autoLoggingDisabled, envForced, fetchLogs, onAutoLoggingChanged]);

  useEffect(() => {
    if (!isOpen) return;
    setToggleError(null);
    void fetchLogs(false);
  }, [isOpen, fetchLogs]);

  useVisibilityPausedInterval(
    () => {
      void fetchLogs(true);
    },
    3000,
    isOpen && !autoLoggingDisabled
  );

  useEffect(() => {
    if (isOpen && autoScroll && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [isOpen, logs, autoScroll]);

  const [isConfirmingClear, setIsConfirmingClear] = useState(false);
  const [isClearingLogs, setIsClearingLogs] = useState(false);

  const handleClear = useCallback(async () => {
    setIsClearingLogs(true);
    try {
      await EngineService.clearTerminalLogs();
      logsSigRef.current = '';
      await fetchLogs(false);
      setIsConfirmingClear(false);
    } finally {
      setIsClearingLogs(false);
    }
  }, [fetchLogs]);

  const filteredLogs = useMemo(() => {
    if (!isOpen) return [];
    const q = deferredSearch.trim().toLowerCase();
    return logs.filter((log) => {
      if (selectedCategory !== 'ALL' && log.category !== selectedCategory) {
        return false;
      }
      if (selectedLevel !== 'ALL' && log.level !== selectedLevel) {
        return false;
      }
      if (q) {
        let detailsMatch = false;
        if (log.details) {
          try {
            const rawDetails =
              typeof log.details === 'string' ? log.details : JSON.stringify(log.details);
            detailsMatch = rawDetails.toLowerCase().includes(q);
          } catch {
            detailsMatch = false;
          }
        }
        return (
          log.message.toLowerCase().includes(q) ||
          log.source.toLowerCase().includes(q) ||
          log.category.toLowerCase().includes(q) ||
          detailsMatch
        );
      }
      return true;
    });
  }, [isOpen, logs, selectedCategory, selectedLevel, deferredSearch]);

  const stats = useMemo(() => {
    if (!isOpen) return { total: 0, errors: 0, warnings: 0, successes: 0 };
    let errors = 0;
    let warnings = 0;
    let successes = 0;
    for (const l of logs) {
      if (l.level === 'ERROR') errors++;
      else if (l.level === 'WARN') warnings++;
      else if (l.level === 'SUCCESS') successes++;
    }
    return { total: logs.length, errors, warnings, successes };
  }, [isOpen, logs]);

  if (!isOpen) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Terminal"
      icon={<Terminal className="w-4 h-4 stroke-[2.5]" />}
      maxWidth="max-w-3xl"
      closeLabel="Close terminal"
      bodyClassName="p-0 flex flex-col min-h-0 flex-1 overflow-hidden text-xs tabular-nums"
      headerActions={
        <>
          <button
            type="button"
            onClick={() => void handleToggleAutoLogging()}
            disabled={isTogglingLogging || (envForced && autoLoggingDisabled)}
            className={`h-[1.875rem] px-2 rounded-xl text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed ${
              autoLoggingDisabled
                ? 'bg-amber-500/15 text-amber-300 hover:bg-amber-500/25 border border-amber-500/30'
                : 'hover:bg-theme-subtle text-theme-sub hover:text-theme-main'
            }`}
            title={
              envForced && autoLoggingDisabled
                ? 'Locked off by DISABLE_AUTO_LOGGING env var or --disable-auto-logging flag'
                : autoLoggingDisabled
                ? 'Auto logging blocked (click to re-enable)'
                : 'Auto logging active (click to disable)'
            }
            aria-label="Toggle auto logging"
          >
            <span className={`w-1.5 h-1.5 rounded-full ${autoLoggingDisabled ? 'bg-amber-400' : 'bg-emerald-400'}`} />
            <span className="hidden sm:inline">
              {envForced && autoLoggingDisabled
                ? 'Locked Off'
                : autoLoggingDisabled
                ? 'Logging Blocked'
                : 'Logging Active'}
            </span>
          </button>
          <button
            type="button"
            onClick={() => void fetchLogs(false)}
            disabled={isLoading}
            className="w-[1.875rem] h-[1.875rem] rounded-xl hover:bg-theme-subtle hover:text-theme-primary text-theme-sub transition-colors duration-150 cursor-pointer flex items-center justify-center active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            title="Refresh"
            aria-label="Refresh logs"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin text-theme-primary' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => setIsConfirmingClear(true)}
            disabled={logs.length === 0 || isClearingLogs}
            className="w-[1.875rem] h-[1.875rem] rounded-xl hover:bg-rose-500/15 hover:text-theme-danger text-theme-sub transition-colors duration-150 cursor-pointer flex items-center justify-center active:scale-95 disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            title="Clear Terminal"
            aria-label="Clear terminal logs"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </>
      }
      footer={
        <div className="flex items-center justify-between text-sm">
          <span className="text-theme-sub font-semibold">Apex Engine</span>
          <Button variant="primary" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      {/* Filter bar */}
      <div className="px-3 py-1.5 bg-theme-subtle flex flex-wrap items-center justify-between gap-2 shrink-0">
        {/* Category Tabs */}
        <div
          role="tablist"
          aria-label="Log category filter"
          className="flex items-center gap-0.5 h-[1.875rem] min-h-[1.875rem] p-[0.1875rem] rounded-xl bg-theme-card overflow-x-auto no-scrollbar max-w-full"
        >
          {['ALL', 'DATABASE', 'DATA_FETCH', 'PREDICTION', 'SCRAPER', 'ENGINE'].map((cat) => (
            <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={selectedCategory === cat}
              onClick={() => setSelectedCategory(cat)}
              className={`h-full px-3 rounded-lg text-sm transition-[background-color,color,transform] duration-150 cursor-pointer whitespace-nowrap shrink-0 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                selectedCategory === cat
                  ? 'bg-theme-primary text-theme-primary-text font-semibold'
                  : 'text-theme-sub font-medium hover:text-theme-main hover:bg-theme-subtle'
              }`}
            >
              {cat === 'ALL'
                ? 'All Logs'
                : cat === 'DATABASE'
                ? 'Database'
                : cat === 'DATA_FETCH'
                ? 'Data Fetch'
                : cat === 'PREDICTION'
                ? 'Predictions'
                : cat === 'SCRAPER'
                ? 'Scraper'
                : 'Engine'}
            </button>
          ))}
        </div>

        {/* Level Filter and Search */}
        <div className="flex items-center gap-2 w-full sm:w-auto">
          <Select
            aria-label="Filter log level"
            value={selectedLevel}
            onChange={(e) => setSelectedLevel(e.target.value)}
            surface="card"
            selectSize="sm"
            options={[
              { value: 'ALL', label: 'All Levels' },
              { value: 'ERROR', label: 'Errors Only' },
              { value: 'WARN', label: 'Warnings Only' },
              { value: 'SUCCESS', label: 'Success Only' },
              { value: 'INFO', label: 'Info Only' },
            ]}
          />

          <div className="flex-1 sm:w-44">
            <Input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClear={() => setSearchQuery('')}
              placeholder="Filter terminal..."
              leftIcon={<Search className="w-3.5 h-3.5" />}
              inputSize="sm"
              surface="card"
            />
          </div>
        </div>
      </div>

      {/* Quick summary stats banner */}
      <div className="min-h-[1.875rem] px-3 py-1 bg-theme-card-elevated text-xs flex items-center justify-between text-theme-sub shrink-0">
        <div className="flex items-center gap-2.5 tabular-nums flex-wrap font-normal">
          <span>
            Total <strong className="text-theme-main font-semibold">{stats.total}</strong>
          </span>
          <span>
            Success <strong className="text-theme-success font-semibold">{stats.successes}</strong>
          </span>
          <span>
            Warnings <strong className="text-theme-warning font-semibold">{stats.warnings}</strong>
          </span>
          <span>
            Errors <strong className={`font-semibold ${stats.errors > 0 ? 'text-theme-danger' : 'text-theme-sub'}`}>{stats.errors}</strong>
          </span>
        </div>
        <label className="h-[1.5rem] inline-flex items-center gap-1.5 cursor-pointer text-theme-sub hover:text-theme-main select-none font-medium">
          <input
            type="checkbox"
            checked={autoScroll}
            onChange={(e) => setAutoScroll(e.target.checked)}
            className="rounded-sm bg-theme-subtle accent-[var(--accent-default)] focus-visible:ring-2 focus-visible:ring-theme-accent w-3.5 h-3.5 cursor-pointer"
          />
          <span>Auto scroll</span>
        </label>
      </div>

      {toggleError && (
        <div className="px-3 py-1.5 bg-rose-500/10 border-b border-rose-500/25 text-rose-300 text-xs flex items-center justify-between gap-2 shrink-0">
          <span>{toggleError}</span>
          <button
            type="button"
            onClick={() => setToggleError(null)}
            className="text-rose-200 hover:text-white underline cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Terminal Console Output */}
      <div
        ref={scrollRef}
        data-theme="dark"
        className="dark flex-1 overflow-y-auto overscroll-contain divide-y divide-white/[0.06] bg-[#060a10] select-text min-h-[12.1875rem] max-h-[46vh]"
      >
        {filteredLogs.length === 0 ? (
          <div className="py-12 px-4 text-center text-zinc-400 text-sm">
            {autoLoggingDisabled ? (
              <div className="max-w-md mx-auto space-y-2.5">
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30 text-xs font-medium">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>{envForced ? 'Auto Logging Locked Off' : 'Auto Logging Disabled'}</span>
                </div>
                <p className="text-zinc-300 text-xs leading-relaxed">
                  {envForced
                    ? 'Terminal logging is locked off by DISABLE_AUTO_LOGGING or --disable-auto-logging. Remove that flag and restart to re-enable logging.'
                    : 'Terminal logging is blocked completely from app initialization (configured in Settings). No background terminal logs are stored in memory or printed to console.'}
                </p>
                {!envForced && (
                  <div className="pt-1">
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() => void handleToggleAutoLogging()}
                      disabled={isTogglingLogging}
                    >
                      <span>{isTogglingLogging ? 'Enabling...' : 'Enable Logging Now'}</span>
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <span>No matching logs</span>
            )}
          </div>
        ) : (
          filteredLogs.map((log) => <TerminalLogRow key={log.id} log={log} />)
        )}
      </div>

      <ConfirmModal
        isOpen={isConfirmingClear}
        onClose={() => {
          if (!isClearingLogs) setIsConfirmingClear(false);
        }}
        onConfirm={handleClear}
        title="Clear Terminal Logs"
        variant="danger"
        confirmLabel="Clear Logs"
        confirmingLabel="Clearing..."
        isConfirming={isClearingLogs}
        message={`Clear all ${logs.length} recorded diagnostic terminal log ${logs.length === 1 ? 'entry' : 'entries'}?`}
      />
    </Modal>
  );
});

TerminalModal.displayName = 'TerminalModal';
