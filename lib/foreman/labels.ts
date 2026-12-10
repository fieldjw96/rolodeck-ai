import { DEFAULT_COMPLEXITY, type Complexity } from "./config";

/**
 * The Ticket's labels, mirroring `STATUS` and `ALL_STATUSES` in foreman's `src/labels.ts`.
 *
 * They are the only durable state the laptop and the cloud share. There is no lock and no
 * database between the two hosts: a claim is `status:running` arriving on the issue, and
 * nothing else.
 */
export const STATUS = {
  draft: "status:draft",
  ready: "status:ready",
  running: "status:running",
  review: "status:review",
  needsHuman: "status:needs-human",
} as const;

export type Status = (typeof STATUS)[keyof typeof STATUS];

export const ALL_STATUSES: Status[] = Object.values(STATUS);

/**
 * The lane this repo's engineering Tickets carry. The cloud builds only these, where the laptop
 * reads `status:ready` alone: a Ticket in another lane is somebody else's to pick up, and the
 * cloud must not be the thing that discovers that by building it.
 */
export const LANE = "lane:claude";

/**
 * `PITCH` and `PITCH_PICKED` in foreman's `src/labels.ts`. Pitches are deliberately not a
 * status: foreman never builds one, it only files them and expires the ones nobody decided on,
 * which is what `lib/foreman/pitches.ts`'s cloud Scout backup also does.
 */
export const PITCH = "pitch";
export const PITCH_PICKED = "pitch:picked";

export function statusOf(labels: string[]): Status | null {
  return ALL_STATUSES.find((status) => labels.includes(status)) ?? null;
}

/** `complexityOf` in foreman's `src/labels.ts`, including the order it checks the labels in. */
export function complexityOf(
  labels: string[],
  fallback: Complexity = DEFAULT_COMPLEXITY,
): Complexity {
  if (labels.includes("complexity:high")) return "high";
  if (labels.includes("complexity:low")) return "low";
  if (labels.includes("complexity:standard")) return "standard";
  return fallback;
}

/**
 * `isDispatchable` in foreman's `src/labels.ts`, narrowed by the lane. `status:draft` means a
 * human is still writing the Ticket, and every other status means somebody is already acting on
 * it.
 */
export function isEligible(labels: string[]): boolean {
  return labels.includes(LANE) && statusOf(labels) === STATUS.ready;
}
