import type { D1Driver } from "../db/d1-driver";
import { normalizeDomain } from "./leads";

/** The manifest snapshot from which the complete round-zero identity table is derived. */
export const LAUNCH_REGISTRY_MANIFEST_SHA256 = "d06f3e422ce8d3315406bff08cc64973413582c56969ec29dce8ec77170852e7";
export const LAUNCH_REGISTRY_IDENTITY_COUNT = 127;
export const LAUNCH_REGISTRY_APPROVED_COUNT = 39;
export const LAUNCH_REGISTRY_PENDING_COUNT = 88;
export const LAUNCH_REGISTRY_CONTENT_SHA256 = "ed690e42d6df6419a07ef0d0895441d3e8e572843d326e86629cfcdf1e839fda";

export type LaunchRegistryIntegrity = {
  total: number;
  approved: number;
  pending: number;
  manifest_sha256: string;
  content_sha256: string;
};

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type LaunchRegistryIndex = {
  employerKeys: ReadonlySet<string>;
  domains: ReadonlySet<string>;
  integrity: LaunchRegistryIntegrity;
};

type LaunchRegistryRow = {
  manifest_index: number; employer_key: string; domain_key: string;
  review_status: string | null; manifest_sha256: string | null;
  metadata_total: number; manifest_hashes: number;
};

async function readVerifiedLaunchRegistry(db: D1Driver): Promise<{ rows: LaunchRegistryRow[]; integrity: LaunchRegistryIntegrity }> {
  const rows = await db.query<LaunchRegistryRow>(`SELECT launch.manifest_index, launch.employer_key, launch.domain_key,
      metadata.review_status, metadata.manifest_sha256,
      (SELECT COUNT(*) FROM discovery_launch_registry_metadata) AS metadata_total,
      (SELECT COUNT(DISTINCT manifest_sha256) FROM discovery_launch_registry_metadata) AS manifest_hashes
    FROM discovery_launch_registry AS launch
    LEFT JOIN discovery_launch_registry_metadata AS metadata USING (manifest_index)
    ORDER BY launch.manifest_index`);
  const material = rows.map((row) => [
    Number(row.manifest_index), row.employer_key, row.domain_key,
    row.review_status ?? "", row.manifest_sha256 ?? "",
  ].join("\t") + "\n").join("");
  const contentSha256 = await sha256(material);
  const approved = rows.filter((row) => row.review_status === "approved").length;
  const pending = rows.filter((row) => row.review_status === "pending").length;
  if (rows.length !== LAUNCH_REGISTRY_IDENTITY_COUNT ||
      Number(rows[0]?.metadata_total) !== LAUNCH_REGISTRY_IDENTITY_COUNT ||
      Number(rows[0]?.manifest_hashes) !== 1 ||
      approved !== LAUNCH_REGISTRY_APPROVED_COUNT || pending !== LAUNCH_REGISTRY_PENDING_COUNT ||
      rows.some((row) => !row.review_status || !row.manifest_sha256 ||
        row.employer_key !== row.employer_key.toLowerCase() || row.domain_key !== row.domain_key.toLowerCase() ||
        row.manifest_sha256 !== LAUNCH_REGISTRY_MANIFEST_SHA256) ||
      contentSha256 !== LAUNCH_REGISTRY_CONTENT_SHA256) {
    throw new Error("launch_registry_baseline_integrity_failed");
  }
  return {
    rows,
    integrity: {
      total: rows.length,
      approved,
      pending,
      manifest_sha256: LAUNCH_REGISTRY_MANIFEST_SHA256,
      content_sha256: contentSha256,
    },
  };
}

/** Load one validated snapshot for the whole source/operation batch. */
export async function loadLaunchRegistryIndex(db: D1Driver): Promise<LaunchRegistryIndex> {
  const { rows, integrity } = await readVerifiedLaunchRegistry(db);
  return {
    employerKeys: new Set(rows.map((row) => row.employer_key)),
    domains: new Set(rows.map((row) => row.domain_key)),
    integrity,
  };
}

/** Refuse admission if any frozen launch identity, status or manifest hash is missing or drifted. */
export async function assertLaunchRegistryIntegrity(db: D1Driver): Promise<LaunchRegistryIntegrity> {
  return (await readVerifiedLaunchRegistry(db)).integrity;
}

/** Match a candidate against both canonical and normalized launch aliases. */
export function launchRegistryContains(index: LaunchRegistryIndex, employerDomain: string, employer: string): boolean {
  const domain = normalizeDomain(employerDomain);
  const key = employer.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return Boolean((domain && index.domains.has(domain)) || (key && index.employerKeys.has(key)));
}
