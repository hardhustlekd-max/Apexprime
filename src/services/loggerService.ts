export type LogLevel = 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR';
export type LogCategory = 'DATA_FETCH' | 'PREDICTION' | 'SCRAPER' | 'ENGINE' | 'DATABASE';

export interface ErrorLogEntry {
  id: string;
  timestamp: string;
  level: 'ERROR';
  category: LogCategory;
  source: string;
  message: string;
  details?: any;
}

// Keep alias exported for backwards compatibility with internal error modal props
export type TerminalLogEntry = ErrorLogEntry;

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

/**
 * Error-only recorder backing the in-app Error Log popup modal.
 * Terminal logging (INFO/SUCCESS/WARN logs, console mirroring, verbose mode,
 * and auto-logging disable gates) has been completely removed.
 */
class ErrorLoggerService {
  private errors: ErrorLogEntry[] = [];
  private maxErrors = 150;

  public setSyncVerboseMode(_enabled: boolean): void {
    // Terminal verbose logging removed
  }

  public isSyncVerboseMode(): boolean {
    return false;
  }

  public setMaxLogs(limit: number): void {
    const normalized = Number.isFinite(limit) && limit > 0 ? Math.min(250, Math.floor(limit)) : 150;
    this.maxErrors = normalized;
    if (this.errors.length > this.maxErrors) {
      this.errors = this.errors.slice(0, this.maxErrors);
    }
  }

  public addLog(entry: {
    level: LogLevel;
    category: LogCategory;
    source: string;
    message: string;
    details?: any;
  }): ErrorLogEntry {
    // Only record ERROR entries for the error popup modal
    if (entry.level !== 'ERROR') {
      return {
        id: '',
        timestamp: '',
        level: 'ERROR',
        category: entry.category,
        source: entry.source,
        message: entry.message,
      };
    }

    const fullEntry: ErrorLogEntry = {
      id: `err_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      timestamp: new Date().toISOString(),
      level: 'ERROR',
      category: entry.category,
      source: entry.source,
      message: entry.message,
      details: entry.details,
    };

    this.errors.unshift(fullEntry);
    if (this.errors.length > this.maxErrors) {
      this.errors = this.errors.slice(0, this.maxErrors);
    }

    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error(
        `[${fullEntry.timestamp.slice(11, 19)}] [${fullEntry.category}] [${fullEntry.source}]`,
        fullEntry.message
      );
    }

    return fullEntry;
  }

  public getErrors(limit = 50): ErrorLogEntry[] {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
    return this.errors.slice(0, safeLimit);
  }

  public getLogs(filter?: {
    category?: LogCategory;
    level?: LogLevel;
    search?: string;
    limit?: number;
  }): ErrorLogEntry[] {
    let result = this.errors;
    if (filter?.category) {
      result = result.filter((l) => l.category === filter.category);
    }
    if (filter?.search) {
      const q = filter.search.toLowerCase();
      result = result.filter(
        (l) =>
          l.message.toLowerCase().includes(q) ||
          l.source.toLowerCase().includes(q) ||
          l.category.toLowerCase().includes(q)
      );
    }
    const limit = filter?.limit && filter.limit > 0 ? Math.floor(filter.limit) : 50;
    return result.slice(0, limit);
  }

  public clearErrors(): void {
    this.errors = [];
  }

  public clearLogs(): void {
    this.errors = [];
  }
}

export const loggerService = new ErrorLoggerService();
