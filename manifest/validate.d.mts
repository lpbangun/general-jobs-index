export type ManifestCounts = {
  entries: number;
  approved: number;
  pending: number;
  retired: number;
};

export type ManifestValidationVerdict = {
  errors: string[];
  warnings: string[];
  counts: ManifestCounts;
};

export function validateManifest(
  entries: unknown,
  options?: { receiptsDir?: string }
): ManifestValidationVerdict;

export const manifestRoot: string;
export const manifestValidatorDir: string;
export const manifestValidatorPath: string;
