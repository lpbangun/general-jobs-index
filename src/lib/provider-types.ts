// Ported from oh-shi (MIT). Copyright (c) 2026 Logani Paguh Bangun. See LICENSE.

/**
 * The nine provider families this index supports: the seven ATS board APIs,
 * `structured` (JSON-LD / semantic career pages), and `manual` (reviewed
 * imports with no canonical endpoint).
 *
 * Ported verbatim from oh-shi `lib/source-registry.ts:1-11` (closure decision
 * #2): only the union is kept — the investor and company seed tables of that
 * module are left behind.
 */
export type AtsProvider =
  | "ashby"
  | "greenhouse"
  | "lever"
  | "workable"
  | "recruitee"
  | "personio"
  | "smartrecruiters"
  | "structured"
  | "manual";
