// Publish path layout (architecture.md §8; VAL-PUB-011/012/013).
//
// The publisher stages every artifact at a path that can never be mistaken for a
// live one, and swaps the live paths with single renames:
//
//   snapshot/jobs.json           the LIVE snapshot (the export writer's source)
//   snapshot/jobs.next.json      the `next` build — beside, never at, the live path
//   snapshot/jobs.jsonl.next     staged NDJSON export, renamed into exports/
//   snapshot/changes.json.next   staged change feed, renamed into exports/
//   exports/jobs.jsonl           published NDJSON rows (pure rows, no meta line)
//   exports/changes.json         published change feed + decided meta envelope
//
// Consequences the contract pins: `exports/` holds exactly the two published
// files — never a staging artifact — and no code path writes in place at a live
// path, so a reader either sees the previous complete snapshot or the new one.
import { fileURLToPath } from "node:url";
import { join } from "node:path";

/** Repository root (this file lives in `<root>/src/publish/`). */
export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export const SNAPSHOT_DIR_NAME = "snapshot";
export const EXPORTS_DIR_NAME = "exports";
export const LIVE_SNAPSHOT_NAME = "jobs.json";
export const NEXT_SNAPSHOT_NAME = "jobs.next.json";
export const JOBS_EXPORT_NAME = "jobs.jsonl";
export const CHANGES_EXPORT_NAME = "changes.json";

export type PublishPaths = {
  /** Publish root: everything below is resolved against it. */
  root: string;
  /** Directory holding the live + staged snapshots (never `exports/`). */
  snapshotDir: string;
  /** The live snapshot readers consume. */
  liveSnapshot: string;
  /** The staged `next` build; renamed onto `liveSnapshot` on success. */
  nextSnapshot: string;
  /** The published export directory. */
  exportsDir: string;
  jobsExport: string;
  changesExport: string;
  /** Staged export bodies (renamed into `exportsDir` one file at a time). */
  nextJobsExport: string;
  nextChangesExport: string;
};

/** Resolve the publish layout for a root (defaults to this repository). */
export function publishPaths(root: string = REPO_ROOT): PublishPaths {
  const snapshotDir = join(root, SNAPSHOT_DIR_NAME);
  const exportsDir = join(root, EXPORTS_DIR_NAME);
  return {
    root,
    snapshotDir,
    liveSnapshot: join(snapshotDir, LIVE_SNAPSHOT_NAME),
    nextSnapshot: join(snapshotDir, NEXT_SNAPSHOT_NAME),
    exportsDir,
    jobsExport: join(exportsDir, JOBS_EXPORT_NAME),
    changesExport: join(exportsDir, CHANGES_EXPORT_NAME),
    nextJobsExport: join(snapshotDir, `${JOBS_EXPORT_NAME}.next`),
    nextChangesExport: join(snapshotDir, `${CHANGES_EXPORT_NAME}.next`),
  };
}

/** Every path a reader may consume (the staging paths are deliberately absent). */
export function livePaths(paths: PublishPaths): string[] {
  return [paths.liveSnapshot, paths.jobsExport, paths.changesExport];
}

/** Every staging path (never served, never listed as an export). */
export function stagingPaths(paths: PublishPaths): string[] {
  return [paths.nextSnapshot, paths.nextJobsExport, paths.nextChangesExport];
}
