// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  PITCHES_END,
  PITCHES_START,
  PITCH_PICKED,
  alreadyFiledToday,
  expiredPitches,
  pacificDate,
  pacificHour,
  parsePitches,
  pitchMarker,
} from "./pitches";

/**
 * Ticket #498: the backup cloud Scout workflow parses, files and expires Pitches the same way
 * the laptop Foreman does, so these tests mirror `fieldjw96/foreman`'s own `tests/scout.test.ts`
 * against the ported copies, plus the new already-filed-today rule that is specific to the
 * cloud backup.
 */

const validPitch = (overrides: Record<string, unknown> = {}) => ({
  title: "Fix the thing",
  kind: "fix",
  problem: "Something is broken",
  proposal: "Do something about it",
  evidence: "lib/example.ts:10",
  size: "small",
  ...overrides,
});

const wrapped = (pitches: unknown): string =>
  `Some preamble.\n\n${PITCHES_START}\n${JSON.stringify(pitches)}\n${PITCHES_END}\n`;

describe("parsePitches", () => {
  it("accepts exactly three well-formed Pitches", () => {
    const three = [
      validPitch({ title: "A" }),
      validPitch({ title: "B" }),
      validPitch({ title: "C" }),
    ];
    const result = parsePitches(wrapped(three));
    expect(result).toMatchObject({
      ok: true,
      pitches: [{ title: "A" }, { title: "B" }, { title: "C" }],
    });
  });

  it("uses the last marked block when the output repeats the markers", () => {
    const first = [validPitch({ title: "stale" }), validPitch(), validPitch()];
    const second = [validPitch({ title: "final" }), validPitch(), validPitch()];
    const output = `${wrapped(first)}\nrevising...\n${wrapped(second)}`;
    const result = parsePitches(output);
    expect(result.ok).toBe(true);
    expect(result.ok && result.pitches[0]!.title).toBe("final");
  });

  it("rejects a count other than three", () => {
    const two = [validPitch(), validPitch()];
    const result = parsePitches(wrapped(two));
    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringContaining("got 2"),
    });
  });

  it("rejects output with no marked block", () => {
    const result = parsePitches("just some prose with no markers");
    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringContaining("no marked block"),
    });
  });

  it("rejects a marked block that is not valid JSON", () => {
    const result = parsePitches(`${PITCHES_START}\nnot json\n${PITCHES_END}`);
    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringContaining("not JSON"),
    });
  });

  it("rejects a Pitch missing a required field", () => {
    const missingEvidence = [
      validPitch(),
      validPitch(),
      validPitch({ evidence: "" }),
    ];
    const result = parsePitches(wrapped(missingEvidence));
    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Pitch 3 has no evidence"),
    });
  });

  it("rejects an invalid kind or size", () => {
    const badKind = [validPitch({ kind: "chore" }), validPitch(), validPitch()];
    expect(parsePitches(wrapped(badKind))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("kind must be one of"),
    });

    const badSize = [validPitch(), validPitch({ size: "huge" }), validPitch()];
    expect(parsePitches(wrapped(badSize))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("size must be one of"),
    });
  });
});

describe("alreadyFiledToday", () => {
  const today = "2026-12-07";

  it("is false when there is no pitch-labelled issue", () => {
    expect(alreadyFiledToday([], today)).toBe(false);
    expect(
      alreadyFiledToday(
        [
          {
            labels: ["bug"],
            body: pitchMarker(today),
            createdAt: "2026-12-07T15:00:00Z",
          },
        ],
        today,
      ),
    ).toBe(false);
  });

  it("is true when a pitch-labelled issue carries today's marker", () => {
    expect(
      alreadyFiledToday(
        [
          {
            labels: ["pitch"],
            body: `${pitchMarker(today)}\nbody text`,
            createdAt: "2026-12-07T15:00:00Z",
          },
        ],
        today,
      ),
    ).toBe(true);
  });

  it("is false when the marker names a different day", () => {
    expect(
      alreadyFiledToday(
        [
          {
            labels: ["pitch"],
            body: pitchMarker("2026-12-03"),
            createdAt: "2026-12-07T15:00:00Z",
          },
        ],
        today,
      ),
    ).toBe(false);
  });

  it("falls back to created_at in Pacific time when the body has no marker", () => {
    // 2026-12-07T15:00:00Z is 2026-12-07 07:00 Pacific (PST, UTC-8).
    expect(
      alreadyFiledToday(
        [
          {
            labels: ["pitch"],
            body: "no marker here",
            createdAt: "2026-12-07T15:00:00Z",
          },
        ],
        today,
      ),
    ).toBe(true);

    // 2026-12-08T09:00:00Z is 2026-12-08 01:00 Pacific — the next Pacific day, not today.
    expect(
      alreadyFiledToday(
        [
          {
            labels: ["pitch"],
            body: "no marker here",
            createdAt: "2026-12-08T09:00:00Z",
          },
        ],
        today,
      ),
    ).toBe(false);
  });
});

describe("expiredPitches", () => {
  const today = "2026-12-07";
  const now = new Date("2026-12-07T20:00:00Z");

  it("expires an older, undecided, long-open Pitch", () => {
    const open = [
      { number: 1, labels: ["pitch"], createdAt: "2026-12-03T10:00:00Z" },
    ];
    expect(expiredPitches(open, today, now)).toEqual([1]);
  });

  it("never expires a Pitch labelled pitch:picked", () => {
    const open = [
      {
        number: 1,
        labels: ["pitch", PITCH_PICKED],
        createdAt: "2026-12-03T10:00:00Z",
      },
    ];
    expect(expiredPitches(open, today, now)).toEqual([]);
  });

  it("does not expire a Pitch open for under PITCH_MIN_OPEN_HOURS", () => {
    // Filed Pacific-yesterday but only eight hours before `now`.
    const open = [
      { number: 1, labels: ["pitch"], createdAt: "2026-12-07T12:00:00Z" },
    ];
    expect(expiredPitches(open, today, now)).toEqual([]);
  });

  it("does not expire a Pitch filed today, even if open for over PITCH_MIN_OPEN_HOURS", () => {
    // 2026-12-07T08:00:00Z is Pacific midnight on `today`, twelve hours before `now`: old
    // enough by the hour rule alone, but still today's Pacific date rather than an earlier one.
    const open = [
      { number: 1, labels: ["pitch"], createdAt: "2026-12-07T08:00:00Z" },
    ];
    expect(expiredPitches(open, today, now)).toEqual([]);
  });
});

describe("pacificDate and pacificHour", () => {
  it("reads the Pacific calendar date across a UTC day boundary", () => {
    // 2026-12-07T06:00:00Z is still 2026-12-06 22:00 PST the day before.
    expect(pacificDate(new Date("2026-12-07T06:00:00Z"))).toBe("2026-12-06");
    expect(pacificDate(new Date("2026-12-07T21:00:00Z"))).toBe("2026-12-07");
  });

  it("reads 13:00 Pacific correctly on both sides of daylight saving", () => {
    // 2026-12-07 is PST (UTC-8): 13:00 Pacific is 21:00 UTC.
    expect(pacificHour(new Date("2026-12-07T21:00:00Z"))).toBe(13);
    // 2026-07-06 is PDT (UTC-7): 13:00 Pacific is 20:00 UTC.
    expect(pacificHour(new Date("2026-07-06T20:00:00Z"))).toBe(13);
    expect(pacificHour(new Date("2026-12-07T20:00:00Z"))).toBe(12);
  });
});
