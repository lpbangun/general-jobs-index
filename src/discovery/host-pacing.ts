const nextRequestAt = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const hostQueues = new Map<string, Promise<void>>();

/** Shared per-host pacing for reviewed canonical verification and refresh requests. */
export async function paceReviewedHost(hostname: string, maxRps: number): Promise<void> {
  if (!Number.isFinite(maxRps) || maxRps <= 0) throw new Error("reviewed_rate_limit_invalid");
  const host = hostname.toLowerCase();
  const previous = hostQueues.get(host) ?? Promise.resolve();
  let release: () => void = () => {};
  const turn = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => turn);
  hostQueues.set(host, tail);
  try {
    await previous;
    const availableAt = Math.max(nextRequestAt.get(host) ?? 0, cooldownUntil.get(host) ?? 0);
    const waitMs = availableAt - Date.now();
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    nextRequestAt.set(host, Date.now() + Math.ceil(1_000 / maxRps));
  } finally {
    release();
    if (hostQueues.get(host) === tail) hostQueues.delete(host);
  }
}

/** Honor provider Retry-After without allowing unbounded automatic cooldowns. */
export function setReviewedHostCooldown(hostname: string, delayMs: number): boolean {
  if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 6 * 60 * 60 * 1_000) return false;
  const until = Date.now() + delayMs;
  const host = hostname.toLowerCase();
  cooldownUntil.set(host, Math.max(cooldownUntil.get(host) ?? 0, until));
  return true;
}
