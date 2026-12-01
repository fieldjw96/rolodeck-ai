/**
 * The words an `EmploymentType` reads as, next to `EMPLOYMENT_TYPES` in `db/opening-input.ts`.
 *
 * It lives here, apart from `EMPLOYMENT_TYPES`, for the reason `db/sector-labels.ts` gives:
 * `lib/ui/profile-card.tsx` renders this on the client Deck, and importing it from
 * `db/opening-input.ts` would ship Zod in `/deck`'s bundle, past its performance budget
 * (`e2e/deck-performance.spec.ts`). Nothing may be imported into this file.
 */
export const EMPLOYMENT_TYPE_LABELS = {
  "full-time": "Full-time",
  "part-time": "Part-time",
  internship: "Internship",
  contract: "Contract",
  temporary: "Temporary",
  unknown: "Unknown",
} as const;
