/**
 * Pitch logic ported from `fieldjw96/foreman`'s `src/scout.ts` (the laptop Foreman's own
 * Scout), for `.github/workflows/cloud-foreman-scout.yml`'s backup Scout. The laptop Foreman
 * keeps running unchanged; the two are coordinated only through GitHub — the Pitch issues and
 * their marker comments — never through shared code or shared state. Staying byte-for-byte
 * compatible with the laptop's marker format and JSON shape is what lets either one read what
 * the other filed.
 *
 * Everything here is a pure function of its inputs, the same discipline `lib/ingest/freshness.ts`
 * uses: a GitHub-hosted runner is always UTC, so where the laptop's `localDate` reads Jack's own
 * system clock, this reads the Pacific wall clock explicitly.
 */

import { PITCH, PITCH_PICKED } from "./labels";

const PACIFIC_TIME_ZONE = "America/Los_Angeles";

export const PITCHES_START = "<<<PITCHES";
export const PITCHES_END = "PITCHES>>>";
export const PITCHES_PER_DAY = 3;

export { PITCH, PITCH_PICKED };

export const PITCH_SIZES = ["small", "medium", "large"] as const;
export const PITCH_KINDS = ["fix", "feature"] as const;

export type Pitch = {
  title: string;
  kind: (typeof PITCH_KINDS)[number];
  problem: string;
  proposal: string;
  evidence: string;
  size: (typeof PITCH_SIZES)[number];
};

export type ParsedPitches =
  { ok: true; pitches: Pitch[] } | { ok: false; reason: string };

/** Marks a Pitch issue with the day it was filed, so a later Scout can find its history. */
export const pitchMarker = (date: string): string =>
  `<!-- foreman:pitch ${date} -->`;

const PITCH_MARKER_PATTERN = /<!-- foreman:pitch (\d{4}-\d{2}-\d{2}) -->/;

/**
 * The Pacific calendar date, as the laptop Foreman's `localDate` means "today": Jack's day,
 * not UTC's. A UTC date rolls over at five in the afternoon Pacific, which would have this
 * workflow checking tomorrow's Pitches before dinner.
 */
export function pacificDate(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: PACIFIC_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * The Pacific wall-clock hour, 0-23. The workflow's two cron entries fire at the same Pacific
 * wall-clock time year round (13:00), twelve hours apart in UTC across the daylight-saving
 * boundary; this is what lets a plain step tell which of the two actually landed at 13:00 and
 * which landed an hour either side of it.
 */
export function pacificHour(now: Date = new Date()): number {
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC_TIME_ZONE,
    hour: "numeric",
    hour12: false,
  }).format(now);
  // Some ICU builds print midnight as "24" under hour12: false.
  return Number(formatted) % 24;
}

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/**
 * Reads the Pitches out of a Scout's output. The last marked block wins, because a Scout that
 * quotes its instructions back, or drafts and then revises, prints the markers more than once
 * and only the final one is its answer. Exactly three, or nothing: two is a Scout that gave up,
 * and four is one that was not listening, and neither should land on Jack's day.
 */
export function parsePitches(output: string): ParsedPitches {
  const end = output.lastIndexOf(PITCHES_END);
  const start = end === -1 ? -1 : output.lastIndexOf(PITCHES_START, end);
  if (start === -1 || end === -1) {
    return { ok: false, reason: "no marked block of Pitches in the output" };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(output.slice(start + PITCHES_START.length, end).trim());
  } catch (err) {
    return {
      ok: false,
      reason: `the marked block is not JSON: ${(err as Error).message}`,
    };
  }

  if (!Array.isArray(raw))
    return { ok: false, reason: "the marked block is not a JSON array" };
  if (raw.length !== PITCHES_PER_DAY) {
    return {
      ok: false,
      reason: `expected ${PITCHES_PER_DAY} Pitches, got ${raw.length}`,
    };
  }

  const pitches: Pitch[] = [];
  for (const [i, entry] of raw.entries()) {
    const p = (entry ?? {}) as Record<string, unknown>;
    for (const field of ["title", "problem", "proposal", "evidence"] as const) {
      if (!nonEmpty(p[field]))
        return { ok: false, reason: `Pitch ${i + 1} has no ${field}` };
    }
    if (!PITCH_KINDS.includes(p.kind as Pitch["kind"])) {
      return {
        ok: false,
        reason: `Pitch ${i + 1} kind must be one of ${PITCH_KINDS.join(", ")}`,
      };
    }
    if (!PITCH_SIZES.includes(p.size as Pitch["size"])) {
      return {
        ok: false,
        reason: `Pitch ${i + 1} size must be one of ${PITCH_SIZES.join(", ")}`,
      };
    }
    pitches.push({
      title: (p.title as string).trim(),
      kind: p.kind as Pitch["kind"],
      problem: (p.problem as string).trim(),
      proposal: (p.proposal as string).trim(),
      evidence: (p.evidence as string).trim(),
      size: p.size as Pitch["size"],
    });
  }
  return { ok: true, pitches };
}

export function pitchTitle(pitch: Pitch): string {
  return `Pitch: ${pitch.title}`;
}

export function pitchBody(pitch: Pitch, date: string): string {
  return [
    pitchMarker(date),
    `**${pitch.kind === "fix" ? "Fix" : "Feature"}**, ${pitch.size}. Proposed by the cloud Scout on ${date}.`,
    "",
    "## Problem",
    "",
    pitch.problem,
    "",
    "## Proposal",
    "",
    pitch.proposal,
    "",
    "## Evidence",
    "",
    pitch.evidence,
    "",
    "---",
    "",
    `This is a Pitch, not a Ticket: foreman never builds it. Add \`${PITCH_PICKED}\` to keep it,`,
    "and it becomes a Ticket through `ticket-writer`. Close it as not planned to reject it,",
    "which is what the next Scout learns from. Left undecided, it is closed as expired when",
    "the next Pitches are filed (Scouts run on Mondays and Thursdays).",
  ].join("\n");
}

export type OpenPitch = { number: number; labels: string[]; createdAt: string };

/**
 * How long a Pitch is guaranteed to stay open, whatever the calendar says.
 *
 * An earlier calendar date alone is not enough: a Pitch filed in the evening must survive into
 * the next waking day rather than being expired a couple of hours later by a Scout that runs
 * just after midnight. Ported unchanged from the laptop Foreman's `scout.ts`.
 */
export const PITCH_MIN_OPEN_HOURS = 12;

/**
 * The open Pitches that nobody decided on: filed before today, and open for at least
 * PITCH_MIN_OPEN_HOURS. A picked Pitch is waiting on a conversation, not on a decision, and is
 * left alone.
 */
export function expiredPitches(
  open: readonly OpenPitch[],
  today: string,
  now: Date = new Date(),
): number[] {
  const minAgeMs = PITCH_MIN_OPEN_HOURS * 60 * 60 * 1000;
  return open
    .filter((p) => !p.labels.includes(PITCH_PICKED))
    .filter((p) => pacificDate(new Date(p.createdAt)) < today)
    .filter((p) => now.getTime() - new Date(p.createdAt).getTime() >= minAgeMs)
    .map((p) => p.number);
}

export const EXPIRED_COMMENT =
  "Expired: closed undecided when the next Pitches were filed. Reopen it to bring it back.";

export type PitchIssue = { labels: string[]; body: string; createdAt: string };

/**
 * The Pacific date a Pitch issue was filed under: its `foreman:pitch` marker, or its own
 * `created_at` in Pacific time where there is no marker (an older Pitch filed before the marker
 * existed, or one the laptop Foreman filed using a different mechanism).
 */
export function pitchDateOf(issue: PitchIssue): string {
  return (
    PITCH_MARKER_PATTERN.exec(issue.body)?.[1] ??
    pacificDate(new Date(issue.createdAt))
  );
}

/**
 * The backup rule: whether a Pitch was already filed today (Pacific). The laptop Foreman and
 * this workflow are coordinated only through GitHub, so this reads the same signal a later
 * laptop Scout would read — the marker on each `pitch`-labelled issue, or its creation date
 * where there is no marker — rather than any shared state of its own.
 */
export function alreadyFiledToday(
  issues: readonly PitchIssue[],
  today: string,
): boolean {
  return issues.some(
    (issue) => issue.labels.includes(PITCH) && pitchDateOf(issue) === today,
  );
}
