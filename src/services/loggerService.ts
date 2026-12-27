export type LogLevel = 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR';
export type LogCategory = 'DATA_FETCH' | 'PREDICTION' | 'SCRAPER' | 'ENGINE' | 'DATABASE';

export interface TerminalLogEntry {
  id: string;
  timestamp: string;
  level: LogLevel;
  category: LogCategory;
  source: string;
  message: string;
  details?: any;
}

export function formatErrorDetails(
  err: unknown,
  extra?: Record<string, any>
): Record<string, any> {
  const details: Record<string, any> = { ...(extra || {}) };
  if (err === undefined || err === null) return details;
  if (typeof err === 'string') {
    details.error = err;
    return details;
  }
  if (err instanceof Error) {
    details.name = err.name;
    details.error = err.message;
    const anyErr = err as any;
    if (anyErr.code !== undefined) details.code = anyErr.code;
    if (anyErr.status !== undefined) details.status = anyErr.status;
    if (anyErr.cause) {
      const c = anyErr.cause;
      details.cause =
        c instanceof Error
          ? {
              name: c.name,
              message: c.message,
              code: (c as any).code,
              errno: (c as any).errno,
              syscall: (c as any).syscall,
            }
          : String(c);
    }
    if (err.stack) {
      details.stack = err.stack.split('\n').slice(0, 8).join('\n');
    }
    return details;
  }
  if (typeof err === 'object') {
    try {
      const obj = err as Record<string, any>;
      details.error = String(obj.message || obj.error || JSON.stringify(obj));
      if (obj.code !== undefined) details.code = obj.code;
      if (obj.status !== undefined) details.status = obj.status;
    } catch {
      details.error = String(err);
    }
    return details;
  }
  details.error = String(err);
  return details;
}

function tryReadLoggingGateSync(): boolean {
  if (typeof process === 'undefined') return false;
  if (
    process.env?.DISABLE_AUTO_LOGGING === 'true' ||
    process.env?.DISABLE_AUTO_LOGGING === '1' ||
    (Array.isArray(process.argv) && process.argv.includes('--disable-auto-logging'))
  ) {
    return true;
  }
  try {
    const dataDir = process.env.DATA_DIR || process.env.DB_DIR || (process.cwd ? `${process.cwd()}/data` : '');
    if (dataDir) {
      const gateFile = `${dataDir}/.logging_gate.json`;
      const fs = (globalThis as any).process?.getBuiltinModule ? (globalThis as any).process.getBuiltinModule('fs') : null;
      if (fs && fs.existsSync(gateFile)) {
        const content = JSON.parse(fs.readFileSync(gateFile, 'utf-8'));
        if (typeof content?.disableAutoLogging === 'boolean') {
          return content.disableAutoLogging;
        }
      }
    }
  } catch {}
  return false;
}

class LoggerService {
  private logs: TerminalLogEntry[] = [];
  private maxLogs = 600;
  private syncVerboseDepth = 0;
  private autoLoggingDisabled = tryReadLoggingGateSync();

  constructor() {
    if (!this.autoLoggingDisabled) {
      this.addLog({
        level: 'INFO',
        category: 'ENGINE',
        source: 'System',
        message: 'Apex Prediction Engine and Terminal Logger initialized',
      });
    }
  }

  public isAutoLoggingDisabled(): boolean {
    return this.autoLoggingDisabled;
  }

  public setAutoLoggingDisabled(disabled: boolean, options?: { silent?: boolean }): void {
    const prev = this.autoLoggingDisabled;
    this.autoLoggingDisabled = disabled;
    if (disabled) {
      this.logs = [];
    } else if (prev && !options?.silent) {
      this.addLog({
        level: 'INFO',
        category: 'ENGINE',
        source: 'System',
        message: 'Auto terminal logging re-enabled',
      });
    }
  }

  public setSyncVerboseMode(enabled: boolean): void {
    if (enabled) {
      this.syncVerboseDepth++;
    } else {
      this.syncVerboseDepth = Math.max(0, this.syncVerboseDepth - 1);
    }
  }

  public isSyncVerboseMode(): boolean {
    return this.syncVerboseDepth > 0;
  }

  public setMaxLogs(limit: number): void {
    const normalized = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 600;
    this.maxLogs = normalized;
    if (this.logs.length > this.maxLogs) {
      this.logs = this.logs.slice(0, this.maxLogs);
    }
  }

  private formatConsoleDetails(details: unknown): string {
    if (details === undefined || details === null || details === '') return '';
    if (typeof details === 'string') return details;
    try {
      return JSON.stringify(details);
    } catch {
      return String(details);
    }
  }

  public addLog(entry: {
    level: LogLevel;
    category: LogCategory;
    source: string;
    message: string;
    details?: any;
  }): TerminalLogEntry {
    if (this.autoLoggingDisabled) {
      return {
        id: '',
        timestamp: new Date().toISOString(),
        ...entry,
      };
    }

    const fullEntry: TerminalLogEntry = {
      id: `log_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };

    this.logs.unshift(fullEntry);
    if (this.logs.length > this.maxLogs) {
      this.logs = this.logs.slice(0, this.maxLogs);
    }

    const verboseProd = process.env.DEBUG_VERBOSE_LOGS === '1' || this.syncVerboseDepth > 0;
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.RAILWAY_ENVIRONMENT);
    const prefix = `[${fullEntry.timestamp.slice(11, 19)}] [${fullEntry.category}] [${fullEntry.source}]`;
    if (fullEntry.level === 'ERROR') {
      console.error(prefix, fullEntry.message, this.formatConsoleDetails(fullEntry.details));
    } else if (fullEntry.level === 'WARN') {
      console.warn(prefix, fullEntry.message, this.formatConsoleDetails(fullEntry.details));
    } else if (!isProd || verboseProd) {
      const includeDetailsInStdout = process.env.DEBUG_VERBOSE_LOGS === '1';
      console.log(
        prefix,
        fullEntry.message,
        includeDetailsInStdout ? this.formatConsoleDetails(fullEntry.details) : ''
      );
    }

    return fullEntry;
  }

  public getLogs(filter?: {
    category?: LogCategory;
    level?: LogLevel;
    search?: string;
    limit?: number;
  }): TerminalLogEntry[] {
    let result = this.logs;

    if (filter?.category) {
      result = result.filter((l) => l.category === filter.category);
    }

    if (filter?.level) {
      result = result.filter((l) => l.level === filter.level);
    }

    if (filter?.search) {
      const q = filter.search.toLowerCase();
      result = result.filter((l) => {
        if (
          l.message.toLowerCase().includes(q) ||
          l.source.toLowerCase().includes(q) ||
          l.category.toLowerCase().includes(q)
        ) {
          return true;
        }
        if (l.details) {
          try {
            const raw = typeof l.details === 'string' ? l.details : JSON.stringify(l.details);
            return raw.toLowerCase().includes(q);
          } catch {
            return false;
          }
        }
        return false;
      });
    }

    const limit = filter?.limit || 200;
    return result.slice(0, limit);
  }

  public clearLogs(): void {
    this.logs = [];
    this.addLog({
      level: 'INFO',
      category: 'ENGINE',
      source: 'Terminal',
      message: 'Terminal logs cleared',
    });
  }
}

export const loggerService = new LoggerService();
