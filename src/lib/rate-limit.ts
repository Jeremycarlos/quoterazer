export function createRateLimiter({
  maxRequests = 5, windowMs = 60_000, maxEntries = 10_000,
}: { maxRequests?: number; windowMs?: number; maxEntries?: number } = {}) {
  for (const limit of [maxRequests, windowMs, maxEntries]) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Limits must be positive integers");
  }

  // Map order follows the last accepted request. Blocked retries never extend a window.
  const windows = new Map<string, number[]>();
  function check(ip: string, nowMs = Date.now()) {
    const cutoff = nowMs - windowMs;
    for (const [key, times] of windows) {
      if (times[times.length - 1] > cutoff) break;
      windows.delete(key);
    }

    const active = (windows.get(ip) ?? []).filter(time => time > cutoff);
    const resetAtMs = (active[0] ?? nowMs) + windowMs;
    if (active.length >= maxRequests) {
      return { allowed: false, remaining: 0, resetAtMs, retryAfterSec: Math.ceil((resetAtMs - nowMs) / 1000) };
    }

    windows.delete(ip);
    if (windows.size >= maxEntries) {
      const oldest = windows.keys().next();
      if (!oldest.done) windows.delete(oldest.value);
    }
    active.push(nowMs);
    windows.set(ip, active);
    return { allowed: true, remaining: maxRequests - active.length, resetAtMs, retryAfterSec: 0 };
  }

  return { check, reset: () => windows.clear() };
}

export const defaultAuditRateLimiter = createRateLimiter({ maxRequests: 5, windowMs: 60_000 });
