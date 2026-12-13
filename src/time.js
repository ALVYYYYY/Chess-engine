// Default for a FEN-only 10+5 interface, where the clock is not supplied.
export const FEN_ONLY_TIME_MS = 8000;
export const DEFAULT_INCREMENT_MS = 5000;
export const DEFAULT_MAX_NODES = 2000000;
export const DEFAULT_MAX_DEPTH = 64;

export function allocateTime({ remainingMs, incrementMs = DEFAULT_INCREMENT_MS, overheadMs = 200 } = {}) {
  if (!Number.isFinite(incrementMs) || incrementMs < 0 || !Number.isFinite(overheadMs) || overheadMs < 0 ||
      (remainingMs !== undefined && (!Number.isFinite(remainingMs) || remainingMs <= 0))) {
    throw new Error('Invalid clock values');
  }
  if (remainingMs === undefined) return FEN_ONLY_TIME_MS;
  // Spend some main time when it is plentiful, while preserving a reserve.
  // The 15% cap reduces the search budget sharply in time trouble.
  const target = remainingMs / 40 + incrementMs * 0.7;
  const cap = Math.min(25000, remainingMs * 0.15, remainingMs - overheadMs);
  return Math.max(1, Math.floor(Math.min(target, cap)));
}
