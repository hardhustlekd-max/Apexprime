/**
 * Returns the numeric percentage value rounded to specified decimal places (e.g. 39.5).
 * Useful for sorting, progress bars, and numeric comparisons.
 */
export function getProbValue(prob: number | null | undefined, decimals: number = 1): number {
  if (prob === null || prob === undefined || isNaN(prob)) {
    return 0;
  }
  const normalized = prob > 1.0 ? prob : prob * 100;
  const factor = Math.pow(10, decimals);
  return Math.round(normalized * factor) / factor;
}

/**
 * Formats a monetary number with thousands separator (digit grouping).
 * e.g. 1000 -> "1,000.00", 1234567.89 -> "1,234,567.89"
 */
export function formatMoney(
  amount: number | string | null | undefined,
  options?: {
    decimals?: number;
    currencySuffix?: string;
    trimZeroDecimals?: boolean;
  }
): string {
  const num = typeof amount === 'string' ? parseFloat(amount) : Number(amount);
  if (!Number.isFinite(num)) {
    const fallback = (0).toFixed(options?.decimals ?? 2);
    return options?.currencySuffix ? `${fallback} ${options.currencySuffix}` : fallback;
  }

  const decimals = options?.decimals ?? 2;
  const parts = num.toFixed(decimals).split('.');
  const integerPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const decimalPart = parts[1];

  let formatted = decimals > 0 ? `${integerPart}.${decimalPart}` : integerPart;
  if (options?.trimZeroDecimals && formatted.endsWith('.00')) {
    formatted = integerPart;
  }

  if (options?.currencySuffix) {
    return `${formatted} ${options.currencySuffix}`;
  }
  return formatted;
}

/**
 * Formats an amount in Ethiopian Birr with digit grouping (thousands separator).
 * e.g. formatBirr(1500) -> "1,500.00 Birr"
 *      formatBirr(1500, { short: true }) -> "1,500.00 Br"
 *      formatBirr(1500, { decimals: 0, short: true }) -> "1,500 Br"
 *      formatBirr(1500, { suffix: 'Birr' }) -> "1,500.00 Birr"
 */
export function formatBirr(
  amount: number | string | null | undefined,
  options?: {
    decimals?: number;
    short?: boolean;
    trimZeroDecimals?: boolean;
    suffix?: string;
  }
): string {
  const suffix = options?.suffix ?? (options?.short ? 'Br' : 'Birr');
  return formatMoney(amount, {
    decimals: options?.decimals ?? 2,
    currencySuffix: suffix,
    trimZeroDecimals: options?.trimZeroDecimals,
  });
}

