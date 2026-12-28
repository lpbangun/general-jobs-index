import type { DiscoveryPilotEnvelope } from "./pilot";

/** v3 retains its relative window. v4 binds an absolute cutoff plus cleanup time. */
export function pilotCollectionDeadlineMs(envelope: DiscoveryPilotEnvelope, startedMs: number): number {
  const relative = startedMs + envelope.window.duration_seconds * 1_000;
  if (envelope.format === "gji.discovery.pilot.v3") return relative;
  const hard = Date.parse(envelope.window.hard_deadline_at ?? "");
  const cleanup = envelope.window.cleanup_reserve_seconds;
  if (!Number.isFinite(startedMs) || !Number.isFinite(hard) || !Number.isSafeInteger(cleanup) ||
      cleanup! < 360 || cleanup! > 3_600) throw new Error("activation_absolute_deadline_invalid");
  return Math.min(relative, hard - cleanup! * 1_000);
}

/** Reject a late bootstrap before it can issue any target or source effect. */
export function assertPilotCollectionTime(
  envelope: DiscoveryPilotEnvelope, at: Date, requiredMs = 0,
): void {
  if (envelope.format === "gji.discovery.pilot.v3") return;
  const now = at.getTime();
  if (!Number.isFinite(now) || !Number.isSafeInteger(requiredMs) || requiredMs < 0 ||
      now + requiredMs >= pilotCollectionDeadlineMs(envelope, now)) {
    throw new Error("activation_absolute_deadline_exhausted");
  }
}

/** The collector itself expires even if its independent supervisor disappears. */
export function armPilotCollectionWatchdog(envelope: DiscoveryPilotEnvelope, ownedProcessGroup = false): () => void {
  if (envelope.format === "gji.discovery.pilot.v3") return () => undefined;
  const at = Date.now();
  const remaining = pilotCollectionDeadlineMs(envelope, at) - at;
  if (remaining <= 0) throw new Error("activation_absolute_deadline_exhausted");
  const timer = setTimeout(() => {
    process.stderr.write("activation_absolute_collection_watchdog_expired; forced shutdown; independent stop/readback required\n");
    if (ownedProcessGroup) process.kill(-process.pid, "SIGKILL");
    process.exit(1);
  }, remaining);
  timer.unref();
  return () => clearTimeout(timer);
}

/** The independent stop's owned group also expires if its launcher disappears. */
export function armPilotStopWatchdog(envelope: DiscoveryPilotEnvelope, ownedProcessGroup = false): () => void {
  if (envelope.format === "gji.discovery.pilot.v3") return () => undefined;
  const remaining = Math.min(360_000, Date.parse(envelope.window.hard_deadline_at ?? "") - 6_000 - Date.now());
  if (!Number.isFinite(remaining) || remaining <= 0) throw new Error("activation_independent_stop_time_unavailable");
  const timer = setTimeout(() => {
    process.stderr.write("activation_absolute_stop_watchdog_expired; forced shutdown; stop readback unverified\n");
    if (ownedProcessGroup) process.kill(-process.pid, "SIGKILL");
    process.exit(1);
  }, remaining);
  timer.unref();
  return () => clearTimeout(timer);
}
