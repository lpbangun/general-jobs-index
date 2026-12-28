export function computeCandidateIdentity(root?: string): {
  identity_kind: string;
  base_git_sha: string;
  source_content_sha256: string;
  candidate_bundle_sha256: string;
  source_file_count: number;
  bundle_artifact_count: number;
  bundle_excluded_artifacts: string[];
  bundle_identity_normalization: string;
};
