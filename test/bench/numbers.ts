function sorted(values: readonly number[]): number[] {
  if (values.length === 0) {
    throw new Error('Nothing was measured');
  }
  return [...values].sort((a, b) => a - b);
}

export function median(values: readonly number[]): number {
  const all = sorted(values);
  const middle = all.length / 2;
  const upper = all[Math.floor(middle)] ?? NaN;
  return all.length % 2 === 1 ? upper : ((all[middle - 1] ?? NaN) + upper) / 2;
}

/** The value that this share of the values doesn't exceed. */
export function percentile(values: readonly number[], share: number): number {
  const all = sorted(values);
  return all[Math.max(0, Math.ceil((share / 100) * all.length) - 1)] ?? NaN;
}

export function time(ms: number): string {
  if (ms >= 1_000) {
    return `${(ms / 1_000).toFixed(1)} s`;
  }
  return `${ms.toFixed(ms >= 100 ? 0 : ms >= 1 ? 1 : 2)} ms`;
}

export function size(bytes: number): string {
  if (bytes >= 1e9) {
    return `${(bytes / 1e9).toFixed(1)} GB`;
  }
  return bytes >= 1e6 ? `${Math.round(bytes / 1e6)} MB` : `${Math.round(bytes)} bytes`;
}

/** How much `to` differs from `from`. Large differences are easier to read as "14×". */
export function change(from: number, to: number): string {
  const ratio = to / from;
  if (ratio >= 3) {
    return `${Math.round(ratio)}×`;
  }
  return `${ratio < 1 ? '−' : '+'}${Math.abs(Math.round((ratio - 1) * 100))}%`;
}
