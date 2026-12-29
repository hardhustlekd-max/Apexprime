import React, { useState, useMemo, useRef, useEffect } from 'react';
import { AlertCircle, Copy, Check, RefreshCw, Database } from 'lucide-react';
import { TerminalLogEntry } from '../services/loggerService.js';
import { Badge, Button, Card, ConfirmModal, Modal } from './ui/index.js';

interface ErrorLogModalProps {
  isOpen: boolean;
  onClose: () => void;
  errors: TerminalLogEntry[];
  isLoading?: boolean;
  onRefresh?: () => void | Promise<void>;
  onClearErrors?: () => void | Promise<void>;
}

const ErrorLogRow = React.memo<{ err: TerminalLogEntry }>(({ err }) => {
  const time = err.timestamp ? err.timestamp.slice(11, 19) : '';
  const stackText =
    err.details && typeof err.details === 'object' && typeof err.details.stack === 'string'
      ? err.details.stack
      : null;
  const detailsText = useMemo(() => {
    if (!err.details) return null;
    if (typeof err.details === 'string') return err.details;
    if (typeof err.details === 'object' && !Array.isArray(err.details)) {
      const rest = Object.fromEntries(
        Object.entries(err.details).filter(([k, v]) => k !== 'stack' && v !== undefined)
      );
      const parts: string[] = [];
      if (Object.keys(rest).length > 0) {
        parts.push(JSON.stringify(rest, null, 2));
      }
      if (stackText) {
        parts.push(stackText);
      }
      return parts.length > 0 ? parts.join('\n\n') : null;
    }
    return JSON.stringify(err.details, null, 2);
  }, [err.details, stackText]);

  return (
    <div className="list-item-contain p-3.5 space-y-1.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 flex-wrap text-xs tabular-nums">
          <Badge variant="danger" size="xs">
            ERROR
          </Badge>
          <span className="font-medium text-theme-sub">{err.category}</span>
          <span aria-hidden="true" className="text-theme-dim">·</span>
          <span className="font-semibold text-theme-main">{err.source}</span>
        </div>
        {time && (
          <span className="text-xs font-normal tabular-nums text-theme-dim">
            {time}
          </span>
        )}
      </div>

      <p className="text-sm font-medium text-theme-danger break-words leading-relaxed">
        {err.message}
      </p>

      {detailsText && (
        <pre className="p-2.5 rounded-lg bg-theme-card text-xs font-normal text-theme-sub overflow-x-auto max-h-40 whitespace-pre-wrap break-words tabular-nums">
          {detailsText}
        </pre>
      )}
    </div>
  );
});

ErrorLogRow.displayName = 'ErrorLogRow';

export const ErrorLogModal: React.FC<ErrorLogModalProps> = React.memo(({
  isOpen,
  onClose,
  errors,
  isLoading = false,
  onRefresh,
  onClearErrors,
}) => {
  const [copied, setCopied] = useState(false);
  const [isConfirmingClear, setIsConfirmingClear] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const hasDatabaseError = useMemo(
    () =>
      isOpen &&
      errors.some(
        (e) =>
          e.category === 'DATABASE' ||
          e.message.toLowerCase().includes('malformed') ||
          e.message.toLowerCase().includes('sqlite')
      ),
    [isOpen, errors]
  );

  if (!isOpen) return null;

  const handleCopyLogs = async () => {
    try {
      const text = errors
        .map((e, idx) => {
          const ts = e.timestamp || '';
          const details = e.details
            ? `\nDetails: ${typeof e.details === 'string' ? e.details : JSON.stringify(e.details, null, 2)}`
            : '';
          return `error ${idx}: [${ts}] [${e.category}] [${e.source}] ${e.message}${details}`;
        })
        .join('\n\n');
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      // Fallback ignored if clipboard permissions are restricted
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Error Log"
      icon={<AlertCircle className="w-4 h-4 text-theme-danger stroke-[2.25]" />}
      maxWidth="max-w-2xl"
      closeLabel="Close error log"
      bodyClassName="p-3 sm:p-3.5 space-y-2.5 overflow-y-auto overscroll-contain flex-1 min-h-0"
      headerActions={
        <>
          <Badge variant="danger" size="xs">
            {errors.length} {errors.length === 1 ? 'Error' : 'Errors'}
          </Badge>
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={isLoading}
              className="w-[1.875rem] h-[1.875rem] rounded-xl hover:bg-theme-subtle text-theme-sub hover:text-theme-main transition-colors duration-150 cursor-pointer flex items-center justify-center active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
              title="Refresh error logs"
              aria-label="Refresh error logs"
            >
              <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin text-theme-primary' : ''}`} />
            </button>
          )}
          <button
            type="button"
            onClick={handleCopyLogs}
            className="w-[1.875rem] h-[1.875rem] rounded-xl hover:bg-theme-subtle text-theme-sub hover:text-theme-main transition-colors duration-150 cursor-pointer flex items-center justify-center active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            title="Copy error log"
            aria-label="Copy error log"
          >
            {copied ? <Check className="w-4 h-4 text-theme-success" /> : <Copy className="w-4 h-4" />}
          </button>
        </>
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {onClearErrors && errors.length > 0 && (
              <Button variant="subtle" size="sm" onClick={() => setIsConfirmingClear(true)}>
                <span>Clear Logs</span>
              </Button>
            )}
          </div>
          <Button variant="primary" size="sm" onClick={onClose}>
            Dismiss
          </Button>
        </div>
      }
    >
      {hasDatabaseError && (
        <div className="px-3 py-2 rounded-xl bg-rose-500/10">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-theme-danger">
            <Database className="w-3.5 h-3.5 shrink-0" />
            <span>Database / SQLite Error</span>
          </div>
        </div>
      )}

      {errors.length === 0 ? (
        <div className="py-8 text-center text-sm text-theme-sub">
          No errors
        </div>
      ) : (
        <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden divide-y divide-[var(--border-subdued)] max-h-[52vh] overflow-y-auto overscroll-contain select-text">
          {errors.map((err, idx) => (
            <ErrorLogRow key={err.id || idx} err={err} />
          ))}
        </Card>
      )}

      <ConfirmModal
        isOpen={isConfirmingClear}
        onClose={() => {
          if (!isClearing) setIsConfirmingClear(false);
        }}
        onConfirm={async () => {
          if (!onClearErrors) return;
          setIsClearing(true);
          try {
            await onClearErrors();
            setIsConfirmingClear(false);
          } finally {
            setIsClearing(false);
          }
        }}
        title="Clear Error Logs"
        variant="danger"
        confirmLabel="Clear Logs"
        confirmingLabel="Clearing..."
        isConfirming={isClearing}
        message={`Clear all ${errors.length} recorded error ${errors.length === 1 ? 'entry' : 'entries'} from the error log?`}
      />
    </Modal>
  );
});

ErrorLogModal.displayName = 'ErrorLogModal';
