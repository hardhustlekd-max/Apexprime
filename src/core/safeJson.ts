/**
 * Safely parses a JSON string into a typed value, returning fallback on null/undefined,
 * non-string inputs, or malformed JSON.
 */
export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
