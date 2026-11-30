import { describe, expect, it } from "vitest";

import { BAY_AREA } from "../lib/location/bay-area";
import { STAGE_VALUES, STATED_STAGE_VALUES } from "./profile-input";
import { userProfileInputSchema } from "./user-profile-input";

const NOTHING = {
  sectors: [],
  stages: [],
  area: BAY_AREA,
  excluded_sectors: [],
};

describe("userProfileInputSchema, on stages", () => {
  it.each(STATED_STAGE_VALUES)("accepts %s as a stated preference", (stage) => {
    expect(
      userProfileInputSchema.safeParse({ ...NOTHING, stages: [stage] }).success,
    ).toBe(true);
  });

  it("rejects `not-stated`, which a Company Profile can hold but an owner cannot prefer", () => {
    expect(STAGE_VALUES).toContain("not-stated");

    const result = userProfileInputSchema.safeParse({
      ...NOTHING,
      stages: ["not-stated"],
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["stages", 0]);
    expect(result.error?.issues[0]?.message).toContain('"not-stated"');
  });

  it("rejects a Stage off the closed list entirely, naming it, before Postgres ever sees it", () => {
    const result = userProfileInputSchema.safeParse({
      ...NOTHING,
      stages: ["series-z"],
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["stages", 0]);
    expect(result.error?.issues[0]?.message).toContain('"series-z"');
  });
});

describe("userProfileInputSchema, on sectors", () => {
  it("rejects a Sector off the closed list entirely, naming it, before Postgres ever sees it", () => {
    const result = userProfileInputSchema.safeParse({
      ...NOTHING,
      sectors: ["not-a-sector"],
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["sectors", 0]);
    expect(result.error?.issues[0]?.message).toContain('"not-a-sector"');
  });
});

/**
 * `area` is a choice, not free text. The three rejected spellings below are the three a free-text
 * box let through: somewhere else entirely, the right place spelled the wrong way, and blank.
 * Each one was stored, and each one widened that User's Diary to the whole world. See
 * Ticket #375.
 */
describe("userProfileInputSchema, on area", () => {
  it("accepts the one area it can honour", () => {
    expect(
      userProfileInputSchema.safeParse({ ...NOTHING, area: BAY_AREA }).success,
    ).toBe(true);
  });

  it("accepts null, which is a User who has stated no area", () => {
    expect(
      userProfileInputSchema.safeParse({ ...NOTHING, area: null }).success,
    ).toBe(true);
  });

  it.each(["San Francisco", "bay area", ""])(
    "rejects %o, naming area",
    (area) => {
      const result = userProfileInputSchema.safeParse({ ...NOTHING, area });

      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(["area"]);
    },
  );
});
