// Ported from oh-shi (MIT). Copyright (c) 2026 Logani Paguh Bangun. See LICENSE.
//
// REIMPLEMENTATION (closure decision #1) of oh-shi `lib/canonical-refresh-store.ts`
// (`persistCanonicalSource:73` / `persistCanonicalFailure:389`). Behavior is
// preserved VERBATIM — quarantine with zero job mutation, the ported quarantine
// receipt field names, change-event writes, the structured fragile-miss closure
// gate, and freshness (`last_successful_at` + row `last_verified_at` advance only
// on success) — with exactly three seams:
//
//   1. `D1Database` → the `D1Driver` seam (architecture.md §4.2).
//   2. oh-shi's `company_id` grouping → this schema's employer grouping
//      (`board_sources.employer`), and the two-state status enum `open|closed`
//      (the ported plan literals `verified_open|verified_closed` denote the same
//      two states; the SQL alias below restores them for the ported comparisons
//      while every write uses the schema's literals).
//   3. The §4.1 columns this schema ADDs are written here: `board_id`,
//      `apply_url`, `sector` (denormalized once from `board_sources`, never
//      re-derived per job), `geography_status`, `created_at`/`updated_at`. The
//      dropped social-presence columns and the observation ranking column are
//      gone (decision #68).
import { ATS_ADAPTER_VERSION, type NormalizedJob } from "./ats-adapters";
import { STRUCTURED_CAREER_ADAPTER_VERSION } from "./structured-career-page";
import {
  changeEventId,
  planCanonicalClosures,
  snapshotFingerprint,
  stableIdentityHash,
} from "./ingestion-core";
import {
  normalizeCanonicalJobUrl,
  selectCanonicalJobMatch,
  type CanonicalJobCandidate,
} from "./job-canonicalization";
import { isUsEligible, retainCanonicalPostingBody } from "./job-normalization";
import type { AtsProvider } from "./provider-types";
import type { GeographyStatus } from "./types";
import type { D1Driver, D1Statement } from "../db/d1-driver";

export type CanonicalBoardSource = {
  /** `board_sources.id` — the source identity this refresh belongs to. */
  id: string;
  /** ATS board token (`board_sources.board_id`). */
  boardId: string;
  provider: AtsProvider;
};

export type SourceRefreshResult = {
  sourceId: string;
  boardId: string;
  provider: AtsProvider;
  status: "success" | "failed" | "quarantined";
  snapshotId?: string;
  observed: number;
  verified: number;
  opened: number;
  closed: number;
  error?: string;
  quarantineReason?: string;
};

/** The ported plan literal for the schema's `open` status. */
const PORTED_OPEN = "verified_open";
/**
 * `jobs`/`job_observations` store `open|closed` (§4.1); the ported closure plan
 * compares against its own literals. This alias restores them on read so the
 * ported comparisons stay byte-identical while all writes use the schema enum.
 */
const PORTED_STATUS = "CASE status WHEN 'open' THEN 'verified_open' ELSE 'verified_closed' END";

function stableJobId(source: CanonicalBoardSource, externalId: string) {
  const identity = `${source.provider}\u0000${source.boardId}\u0000${externalId}`;
  const safe = `${source.provider}_${source.boardId}_${externalId}`
    .replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 140);
  return `job_${safe}_${stableIdentityHash(identity)}`;
}

function observationId(source: CanonicalBoardSource, externalId: string) {
  const identity = `${source.provider}\u0000${source.id}\u0000${externalId}`;
  const safe = `${source.provider}_${source.id}_${externalId}`
    .replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 130);
  return `observation_${safe}_${stableIdentityHash(identity)}`;
}

// D1 limits each Worker invocation to 1000 queries; a single canonical board
// can emit hundreds of per-job statements. Chunking keeps large boards under
// the limit. The per-job statements are idempotent (ON CONFLICT upserts,
// INSERT OR IGNORE changes, replayable stable IDs), so a mid-chunk failure
// converges on the next refresh rather than leaving divergent state.
async function batchInChunks(
  driver: D1Driver,
  statements: D1Statement[],
  size = 50
) {
  for (let index = 0; index < statements.length; index += size) {
    await driver.batch(statements.slice(index, index + size));
  }
}

const parserVersionFor = (provider: AtsProvider) =>
  provider === "structured"
    ? `structured-${STRUCTURED_CAREER_ADAPTER_VERSION}`
    : ATS_ADAPTER_VERSION;

const discoveryChannelFor = (provider: AtsProvider) =>
  provider === "structured" ? "first_party_career_page" : "public_ats";

/**
 * Row-level US-eligibility label (§4.1) for a posting the ported gate kept.
 *
 * The gate itself (`isUsEligible`) is untouched: a location that passes it with
 * the remote flag OFF carries explicit US evidence (US signal or US country),
 * while a bare/global remote designation passes only WITH the remote flag. So
 * the label is honest by construction — `remote_us` for remote + explicit US
 * evidence, `remote_unspecified_global` for a bare/global remote designation,
 * and `us_location` for every non-remote kept posting (explicit US evidence,
 * possibly stated only in the posting's country field).
 */
function geographyStatusFor(job: NormalizedJob): GeographyStatus {
  if (job.remoteStatus !== "Remote") return "us_location";
  return isUsEligible({ title: job.title, location: job.location, isRemote: false })
    ? "remote_us"
    : "remote_unspecified_global";
}

type BoardSourceRow = { employer: string; sector: string };

/**
 * The `company_id` scope of the ported store. This schema has no `companies`
 * table: the employer identity that groups several boards of one employer is
 * `board_sources.employer`, so the "same employer" observation/candidate set is
 * every `board_sources` row carrying that employer (cross-source dedupe, §5.3).
 * A source with no registered employer is scoped to itself.
 */
function employerScope(employer: string, sourceId: string): {
  clause: string;
  params: unknown[];
} {
  return employer
    ? {
      clause: "source_id IN (SELECT id FROM board_sources WHERE employer = ?)",
      params: [employer],
    }
    : { clause: "source_id = ?", params: [sourceId] };
}

export async function persistCanonicalSource(
  driver: D1Driver,
  source: CanonicalBoardSource,
  normalized: NormalizedJob[],
  now: string,
  runId: string
): Promise<SourceRefreshResult> {
  if (!Number.isFinite(Date.parse(now))) throw new Error("Refresh time must be ISO-8601.");
  const boardSource = await driver.query<BoardSourceRow>(
    "SELECT employer, sector FROM board_sources WHERE id=?",
    [source.id],
  );
  const employer = boardSource[0]?.employer ?? "";
  const sector = boardSource[0]?.sector ?? "Other";
  const scope = employerScope(employer, source.id);
  type ObservationRow = {
    id: string;
    jobId: string;
    provider: AtsProvider;
    sourceId: string;
    externalId: string;
    canonicalUrl: string;
    status: string;
    description: string | null;
    summary: string;
  };
  const observationRows = await driver.query<ObservationRow>(`SELECT id, job_id as jobId, provider,
    source_id as sourceId, external_id as externalId, canonical_url as canonicalUrl,
    ${PORTED_STATUS} as status, description, summary FROM job_observations WHERE ${scope.clause}`,
    scope.params);
  const observations = { results: observationRows };
  const existing = observations.results
    .filter((item) => item.provider === source.provider && item.sourceId === source.id)
    .map((item) => ({ id: item.jobId, externalId: item.externalId, status: item.status }));
  const currentByExternal = new Map(
    observations.results
      .filter((item) => item.provider === source.provider && item.sourceId === source.id)
      .map((item) => [item.externalId, item])
  );
  const observed = new Set(normalized.map((job) => job.externalId));
  const closurePlan = planCanonicalClosures(existing, [...observed]);
  const snapshot = closurePlan.assessment;
  const snapshotId = `${runId}:${source.id}`;
  const snapshotStatement: D1Statement = {
    sql: `INSERT INTO canonical_source_snapshots (
      id, run_id, source_id, provider, captured_at, parser_version, status,
      existing_open_count, observed_open_count, missing_count, missing_ratio_bps,
      fingerprint, quarantine_reason, board_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [
      snapshotId,
      runId,
      source.id,
      source.provider,
      now,
      parserVersionFor(source.provider),
      snapshot.status,
      snapshot.existingOpenCount,
      snapshot.observedOpenCount,
      snapshot.missingCount,
      Math.round(snapshot.missingRatio * 10_000),
      snapshotFingerprint([...observed]),
      snapshot.reason,
      source.boardId,
    ],
  };
  if (snapshot.status === "quarantined") {
    // VAL-LIFE-023 names this template verbatim; the locals bind the same
    // assessment fields oh-shi read through `snapshot.` in place.
    const { missingCount, existingOpenCount } = snapshot;
    const error = `mass_deletion_guard: ${missingCount} of ${existingOpenCount} previously open jobs disappeared`;
    const open = existing.filter((item) => item.status === PORTED_OPEN);
    const missing = open.filter((item) => !observed.has(item.externalId));
    await driver.batch([
      snapshotStatement,
      ...[...observed].map((externalId) => ({
        sql: `INSERT INTO canonical_snapshot_members (
          snapshot_id, external_id, kind
        ) VALUES (?, ?, 'observed')`,
        params: [snapshotId, externalId],
      })),
      ...missing.map((item) => ({
        sql: `INSERT INTO canonical_snapshot_members (
          snapshot_id, external_id, kind
        ) VALUES (?, ?, 'missing')`,
        params: [snapshotId, item.externalId],
      })),
      ...open.map((item) => ({
        sql: `INSERT INTO canonical_snapshot_members (
          snapshot_id, external_id, kind
        ) VALUES (?, ?, 'existing')`,
        params: [snapshotId, item.externalId],
      })),
      {
        sql: `UPDATE board_sources SET last_attempted_at=?, last_error=?,
          consecutive_failures=consecutive_failures+1,
          discovery_status='quarantined', quarantine_snapshot_id=?,
          quarantine_application_id=NULL WHERE id=?
          AND (last_attempted_at IS NULL OR last_attempted_at <= ?)`,
        params: [now, error, snapshotId, source.id, now],
      },
    ]);
    return {
      sourceId: source.id,
      boardId: source.boardId,
      provider: source.provider,
      status: "quarantined",
      snapshotId,
      observed: normalized.length,
      verified: 0,
      opened: 0,
      closed: 0,
      error,
      quarantineReason: snapshot.reason || "mass_deletion_guard",
    };
  }

  const statements: D1Statement[] = [snapshotStatement];
  type CanonicalRow = {
    id: string;
    provider: AtsProvider;
    sourceId: string;
    externalId: string;
    canonicalUrl: string;
    title: string;
    location: string;
    employmentType: string;
    roleFamily: string;
    remoteStatus: string;
    compensation: string;
    description: string | null;
    summary: string;
    publishedAt: string | null;
    status: string;
    lastVerifiedAt: string;
  };
  type CanonicalMaterial = CanonicalJobCandidate & {
    roleFamily: string;
    remoteStatus: string;
    compensation: string;
    description: string | null;
    lastVerifiedAt: string;
  };
  const canonicalRows = await driver.query<CanonicalRow>(`SELECT id,
    provider, source_id as sourceId, external_id as externalId,
    canonical_url as canonicalUrl, title, location, employment_type as employmentType,
    role_family as roleFamily, remote_status as remoteStatus, compensation,
    description, summary, published_at as publishedAt,
    ${PORTED_STATUS} as status, last_verified_at as lastVerifiedAt
    FROM jobs WHERE ${scope.clause}`, scope.params);
  // `companyId` is the employer scope key this schema groups by (see
  // `employerScope`); the ported matcher only uses it to keep the same set.
  const canonical = {
    results: canonicalRows.map((row) => ({ ...row, companyId: employer })),
  };
  const canonicalById = new Map(canonical.results.map((item) => [item.id, item]));
  const candidates = [...canonical.results];
  for (const observation of observations.results) {
    const primary = canonicalById.get(observation.jobId);
    if (!primary) continue;
    candidates.push({
      ...primary,
      provider: observation.provider,
      sourceId: observation.sourceId,
      externalId: observation.externalId,
      canonicalUrl: observation.canonicalUrl,
    });
  }
  const resolvedJobIds = new Set<string>();
  const openedJobIds = new Set<string>();
  let opened = 0;
  let closed = 0;
  for (const job of normalized) {
    const current = currentByExternal.get(job.externalId);
    const match = current
      ? { jobId: current.jobId, method: "stable_id" as const, score: 1 }
      : selectCanonicalJobMatch(
        { companyId: employer, provider: source.provider, sourceId: source.id },
        job,
        candidates
      );
    const id = match?.jobId || stableJobId(source, job.externalId);
    const primary = canonicalById.get(id);
    if (primary && primary.lastVerifiedAt > now) continue;
    const ownsCanonical = primary &&
      primary.provider === source.provider &&
      primary.sourceId === source.id &&
      primary.externalId === job.externalId;
    const posting = retainCanonicalPostingBody(
      job,
      (current?.description || "").trim() ? current : ownsCanonical ? primary : null
    );
    const wasOpen = primary?.status === PORTED_OPEN;
    if (!primary) {
      statements.push({
        sql: `INSERT OR IGNORE INTO jobs (
          id, external_id, provider, source_id, board_id, title, role_family, location,
          remote_status, employment_type, compensation, canonical_url, apply_url, source,
          status, first_seen_at, last_seen_at, source_updated_at, published_at,
          last_verified_at, closed_at, raw_url, discovery_channel, evidence_url,
          parser_version, snapshot_run_id, sector, geography_status, description, summary,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?,
          NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          id, posting.externalId, source.provider, source.id, source.boardId, posting.title,
          posting.roleFamily, posting.location, posting.remoteStatus, posting.employmentType,
          posting.compensation, posting.canonicalUrl, posting.canonicalUrl, source.provider,
          now, now, posting.publishedAt, posting.publishedAt, now,
          posting.canonicalUrl, discoveryChannelFor(source.provider), posting.canonicalUrl,
          parserVersionFor(source.provider), runId, sector, geographyStatusFor(posting),
          posting.description, posting.summary, now, now,
        ],
      });
      const added: CanonicalMaterial = {
        id,
        companyId: employer,
        provider: source.provider,
        sourceId: source.id,
        externalId: posting.externalId,
        canonicalUrl: posting.canonicalUrl,
        title: posting.title,
        location: posting.location,
        employmentType: posting.employmentType,
        description: posting.description,
        summary: posting.summary,
        publishedAt: posting.publishedAt,
        status: PORTED_OPEN,
        roleFamily: posting.roleFamily,
        remoteStatus: posting.remoteStatus,
        compensation: posting.compensation,
        lastVerifiedAt: now,
      };
      canonicalById.set(id, added);
      candidates.push(added);
    } else if (ownsCanonical) {
      const materialBefore = [primary.title, primary.roleFamily, primary.location,
        primary.remoteStatus, primary.employmentType, primary.compensation,
        primary.canonicalUrl, primary.description, primary.summary];
      const materialAfter = [posting.title, posting.roleFamily, posting.location,
        posting.remoteStatus, posting.employmentType, posting.compensation,
        posting.canonicalUrl, posting.description, posting.summary];
      if (materialBefore.some((value, index) => value !== materialAfter[index])) {
        const changed = ["title", "roleFamily", "location", "remoteStatus",
          "employmentType", "compensation", "canonicalUrl", "description", "summary"]
          .filter((_, index) => materialBefore[index] !== materialAfter[index]);
        statements.push({
          sql: `INSERT OR IGNORE INTO changes (
            id, entity_type, entity_id, change_type, title, description, occurred_at, source_url
          ) VALUES (?, 'job', ?, 'job_updated', ?, ?, ?, ?)`,
          params: [
            changeEventId("update", id, `${runId}\u0000${materialAfter.join("\u0000")}`),
            id, `${posting.title} updated`, `Material fields changed: ${changed.join(", ")}.`,
            now, posting.canonicalUrl,
          ],
        });
      }
      statements.push({
        sql: `UPDATE jobs SET title=?, role_family=?,
          location=?, remote_status=?, employment_type=?, compensation=?,
          canonical_url=?, apply_url=?, status='open', last_seen_at=?,
          source_updated_at=CASE WHEN ? IS NULL THEN source_updated_at
            WHEN source_updated_at IS NULL OR ? > source_updated_at THEN ? ELSE source_updated_at END,
          published_at=COALESCE(published_at, ?), last_verified_at=?, closed_at=NULL,
          raw_url=?, discovery_channel=?, evidence_url=?, parser_version=?,
          snapshot_run_id=?, board_id=?, sector=?, geography_status=?, description=?, summary=?,
          updated_at=? WHERE id=?`,
        params: [
          posting.title, posting.roleFamily, posting.location, posting.remoteStatus,
          posting.employmentType, posting.compensation, posting.canonicalUrl,
          posting.canonicalUrl, now,
          posting.publishedAt, posting.publishedAt, posting.publishedAt, posting.publishedAt, now,
          posting.canonicalUrl,
          discoveryChannelFor(source.provider), posting.canonicalUrl,
          parserVersionFor(source.provider), runId, source.boardId, sector,
          geographyStatusFor(posting), posting.description, posting.summary, now, id,
        ],
      });
    } else {
      statements.push({
        sql: `UPDATE jobs SET status='open', last_seen_at=?, last_verified_at=?,
          closed_at=NULL, updated_at=? WHERE id=?`,
        params: [now, now, now, id],
      });
    }
    const method = match?.method || "new";
    statements.push({
      sql: `INSERT INTO job_observations (
        id, job_id, provider, source_id, external_id, canonical_url,
        normalized_canonical_url, title, location, employment_type, description, summary,
        published_at, status, first_seen_at, last_seen_at, last_verified_at,
        closed_at, raw_url, evidence_url, parser_version, snapshot_run_id, match_method
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, NULL, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, source_id, external_id) DO UPDATE SET
        job_id=excluded.job_id,
        canonical_url=excluded.canonical_url,
        normalized_canonical_url=excluded.normalized_canonical_url,
        title=excluded.title, location=excluded.location,
        employment_type=excluded.employment_type, description=excluded.description,
        summary=excluded.summary,
        published_at=COALESCE(job_observations.published_at, excluded.published_at),
        status='open', last_seen_at=excluded.last_seen_at,
        last_verified_at=excluded.last_verified_at, closed_at=NULL,
        raw_url=excluded.raw_url, evidence_url=excluded.evidence_url,
        parser_version=excluded.parser_version,
        snapshot_run_id=excluded.snapshot_run_id`,
      params: [
        current?.id || observationId(source, job.externalId),
        id, source.provider, source.id, posting.externalId,
        posting.canonicalUrl, normalizeCanonicalJobUrl(posting.canonicalUrl), posting.title,
        posting.location, posting.employmentType, posting.description, posting.summary,
        posting.publishedAt,
        now, now, now, posting.canonicalUrl, posting.canonicalUrl,
        parserVersionFor(source.provider), runId, method,
      ],
    });
    resolvedJobIds.add(id);
    if (source.provider === "structured") {
      statements.push({
        sql: "DELETE FROM fragile_job_misses WHERE job_id=? AND source_id=?",
        params: [id, source.id],
      });
    }
    if (!wasOpen && !openedJobIds.has(id)) {
      openedJobIds.add(id);
      opened += 1;
      statements.push({
        sql: `INSERT OR IGNORE INTO changes (
          id, entity_type, entity_id, change_type, title, description, occurred_at, source_url
        ) VALUES (?, 'job', ?, 'job_opened', ?, ?, ?, ?)`,
        params: [
          changeEventId("open", id, runId), id, `${job.title} opened`,
          `Canonical ${source.provider} posting verified open.`, now, job.canonicalUrl,
        ],
      });
    }
  }

  // Absence is meaningful only after the adapter validates a complete
  // authoritative response. Callers must never invoke this for partial data.
  const closingExternalIds = new Set(closurePlan.closingExternalIds);
  const fragileMisses = source.provider === "structured"
    ? await driver.query<{
      jobId: string;
      firstMissAt: string;
      lastMissAt: string;
      cleanMissCount: number;
      lastRunId: string;
    }>(`SELECT job_id as jobId, first_miss_at as firstMissAt,
        last_miss_at as lastMissAt, clean_miss_count as cleanMissCount,
        last_run_id as lastRunId FROM fragile_job_misses WHERE source_id=?`, [source.id])
    : [];
  const fragileByJob = new Map(fragileMisses.map((miss) => [miss.jobId, miss]));
  const actualClosures: typeof existing = [];
  for (const job of existing) {
    if (!closingExternalIds.has(job.externalId)) continue;
    if (source.provider === "structured") {
      const miss = fragileByJob.get(job.id);
      if (miss?.lastRunId === runId) continue;
      const elapsed = miss ? Date.parse(now) - Date.parse(miss.firstMissAt) : 0;
      if (!miss || elapsed > 172_800_000) {
        statements.push({
          sql: `INSERT INTO fragile_job_misses (
            job_id, source_id, first_miss_at, last_miss_at, clean_miss_count, last_run_id
          ) VALUES (?, ?, ?, ?, 1, ?)
          ON CONFLICT(job_id, source_id) DO UPDATE SET
            first_miss_at=excluded.first_miss_at, last_miss_at=excluded.last_miss_at,
            clean_miss_count=1, last_run_id=excluded.last_run_id`,
          params: [job.id, source.id, now, now, runId],
        });
        continue;
      }
      if (elapsed < 86_400_000) {
        statements.push({
          sql: `UPDATE fragile_job_misses SET
            last_miss_at=?, clean_miss_count=clean_miss_count+1, last_run_id=?
            WHERE job_id=? AND source_id=?`,
          params: [now, runId, job.id, source.id],
        });
        continue;
      }
      statements.push({
        sql: "DELETE FROM fragile_job_misses WHERE job_id=? AND source_id=?",
        params: [job.id, source.id],
      });
    }
    actualClosures.push(job);
  }
  const closingObservationKeys = new Set(
    actualClosures.map((item) => `${source.provider}\n${source.id}\n${item.externalId}`)
  );
  const activeAfterRefresh = new Map<string, number>();
  for (const observation of observations.results) {
    if (observation.status !== PORTED_OPEN) continue;
    const key = `${observation.provider}\n${observation.sourceId}\n${observation.externalId}`;
    if (closingObservationKeys.has(key)) continue;
    activeAfterRefresh.set(
      observation.jobId,
      (activeAfterRefresh.get(observation.jobId) || 0) + 1
    );
  }
  for (const id of resolvedJobIds) {
    activeAfterRefresh.set(id, Math.max(1, activeAfterRefresh.get(id) || 0));
  }
  const canonicalClosures = new Set<string>();
  for (const job of actualClosures) {
    statements.push({
      sql: `UPDATE job_observations
        SET status='closed', closed_at=?, last_verified_at=?
        WHERE provider=? AND source_id=? AND external_id=?`,
      params: [now, now, source.provider, source.id, job.externalId],
    });
    if ((activeAfterRefresh.get(job.id) || 0) > 0) {
      const preferred = observations.results
        .filter((item) => {
          const key = `${item.provider}\n${item.sourceId}\n${item.externalId}`;
          return item.jobId === job.id && item.status === PORTED_OPEN &&
            !closingObservationKeys.has(key);
        })
        .sort((left, right) =>
          `${left.provider}:${left.sourceId}:${left.externalId}`.localeCompare(
            `${right.provider}:${right.sourceId}:${right.externalId}`
          )
        )[0];
      if (preferred) {
        statements.push({
          sql: `UPDATE jobs SET provider=?, source_id=?,
            external_id=?, canonical_url=?, source=?, raw_url=?, evidence_url=? WHERE id=?`,
          params: [preferred.provider, preferred.sourceId, preferred.externalId,
            preferred.canonicalUrl, preferred.provider, preferred.canonicalUrl,
            preferred.canonicalUrl, job.id],
        });
      }
      continue;
    }
    if (canonicalClosures.has(job.id)) continue;
    canonicalClosures.add(job.id);
    closed += 1;
    statements.push({
      sql: `UPDATE jobs SET status='closed',
        closed_at=?, last_verified_at=?, updated_at=? WHERE id=?`,
      params: [now, now, now, job.id],
    });
    statements.push({
      sql: `INSERT OR IGNORE INTO changes (
        id, entity_type, entity_id, change_type, title, description, occurred_at, source_url
      ) SELECT ?, 'job', id, 'job_closed', title || ' closed', ?,
        ?, canonical_url FROM jobs WHERE id=?`,
      params: [
        changeEventId("close", job.id, runId),
        source.provider === "structured"
          ? "First-party career source omitted this role in two clean snapshots 24–48 hours apart."
          : `Canonical ${source.provider} source no longer lists this role.`,
        now,
        job.id,
      ],
    });
  }

  statements.push({
    sql: `UPDATE board_sources SET
      last_attempted_at=CASE WHEN last_attempted_at IS NULL OR ? > last_attempted_at THEN ? ELSE last_attempted_at END,
      last_successful_at=CASE WHEN last_successful_at IS NULL OR ? > last_successful_at THEN ? ELSE last_successful_at END,
      last_error=NULL, consecutive_failures=0,
      discovery_status='active', quarantine_snapshot_id=NULL,
      quarantine_application_id=NULL WHERE id=? AND (last_attempted_at IS NULL OR last_attempted_at <= ?)`,
    params: [now, now, now, now, source.id, now],
  });
  await batchInChunks(driver, statements);
  return {
    sourceId: source.id,
    boardId: source.boardId,
    provider: source.provider,
    status: "success",
    snapshotId,
    observed: normalized.length,
    verified: normalized.length,
    opened,
    closed,
  };
}

function unsafeSnapshotReason(error: unknown) {
  if (error instanceof SyntaxError) return "parser_error";
  const message = error instanceof Error ? error.message : String(error);
  if (/incomplete payload/i.test(message)) return "incomplete_payload";
  if (/unexpected (?:end|token)|json parse|invalid json/i.test(message)) {
    return "parser_error";
  }
  return null;
}

export async function persistCanonicalFailure(
  driver: D1Driver,
  source: CanonicalBoardSource,
  now: string,
  runId: string,
  error: unknown
): Promise<SourceRefreshResult> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  const quarantineReason = unsafeSnapshotReason(error);
  if (!quarantineReason) {
    await driver.run(`UPDATE board_sources SET last_attempted_at=?, last_error=?,
      consecutive_failures=consecutive_failures+1 WHERE id=?
      AND (last_attempted_at IS NULL OR last_attempted_at <= ?)`,
    [now, message, source.id, now]);
    return {
      sourceId: source.id,
      boardId: source.boardId,
      provider: source.provider,
      status: "failed",
      observed: 0,
      verified: 0,
      opened: 0,
      closed: 0,
      error: message,
    };
  }

  const existing = await driver.query<{ count: number }>(`SELECT COUNT(*) AS count FROM job_observations
    WHERE provider=? AND source_id=? AND status='open'`,
  [source.provider, source.id]);
  const existingOpenCount = Number(existing[0]?.count || 0);
  const snapshotId = `${runId}:${source.id}`;
  await driver.batch([
    {
      sql: `INSERT INTO canonical_source_snapshots (
        id, run_id, source_id, provider, captured_at, parser_version, status,
        existing_open_count, observed_open_count, missing_count, missing_ratio_bps,
        fingerprint, quarantine_reason, board_id
      ) VALUES (?, ?, ?, ?, ?, ?, 'quarantined', ?, 0, ?, ?, ?, ?, ?)`,
      params: [
        snapshotId,
        runId,
        source.id,
        source.provider,
        now,
        parserVersionFor(source.provider),
        existingOpenCount,
        existingOpenCount,
        existingOpenCount ? 10_000 : 0,
        snapshotFingerprint([]),
        quarantineReason,
        source.boardId,
      ],
    },
    {
      sql: `UPDATE board_sources SET last_attempted_at=?, last_error=?,
        consecutive_failures=consecutive_failures+1,
        discovery_status='quarantined', quarantine_snapshot_id=?,
        quarantine_application_id=NULL WHERE id=?
        AND (last_attempted_at IS NULL OR last_attempted_at <= ?)`,
      params: [now, message, snapshotId, source.id, now],
    },
  ]);
  return {
    sourceId: source.id,
    boardId: source.boardId,
    provider: source.provider,
    status: "quarantined",
    snapshotId,
    observed: 0,
    verified: 0,
    opened: 0,
    closed: 0,
    error: message,
    quarantineReason,
  };
}
