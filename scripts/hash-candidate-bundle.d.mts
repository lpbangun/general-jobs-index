export const BUNDLE_ID_SENTINEL: string;
export function hashCandidateBundle(root?: string, deployedBundleSha?: string): Promise<{
  identity_kind: string;
  candidate_bundle_sha256: string;
  bundle_identity_normalization: string;
  artifact_count: number;
  excluded_artifacts: string[];
}>;
