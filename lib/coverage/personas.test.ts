import { describe, expect, it } from "vitest";

import { userProfileInputSchema } from "../../db/user-profile-input";
import { STATED_STAGE_VALUES } from "../../db/profile-input";
import { BAY_AREA } from "../location/bay-area";
import {
  COVERAGE_PERSONA_IDS,
  COVERAGE_PERSONAS,
  coveragePersona,
} from "./personas";

/**
 * The personas are config, and a report is only comparable across runs if they do not move. So
 * this holds them to the Ticket's four by name and to the same Zod boundary a real User Profile
 * save goes through: a persona the settings page would refuse is a persona measuring a Deck no
 * User could have.
 */

describe("the coverage personas", () => {
  it("are the Ticket's four, in report order", () => {
    expect(COVERAGE_PERSONA_IDS).toEqual([
      "mba-product-ai-fintech",
      "climate-hardware",
      "devtools-infra",
      "consumer-health",
    ]);
  });

  it("have unique ids", () => {
    expect(new Set(COVERAGE_PERSONA_IDS).size).toBe(COVERAGE_PERSONAS.length);
  });

  it.each(COVERAGE_PERSONAS.map((persona) => [persona.id, persona] as const))(
    "%s states a User Profile the app's own boundary accepts",
    (_id, persona) => {
      expect(
        userProfileInputSchema.safeParse(persona.userProfile).success,
      ).toBe(true);
    },
  );

  it.each(COVERAGE_PERSONAS.map((persona) => [persona.id, persona] as const))(
    "%s states the Bay Area and excludes no Sector",
    (_id, persona) => {
      expect(persona.userProfile.area).toBe(BAY_AREA);
      expect(persona.userProfile.excluded_sectors).toEqual([]);
    },
  );

  it.each(COVERAGE_PERSONAS.map((persona) => [persona.id, persona] as const))(
    "%s describes who it stands for",
    (_id, persona) => {
      expect(persona.description.length).toBeGreaterThan(20);
    },
  );

  /**
   * `deckScore` drops the Stage term altogether for a User Profile that states every Stage, for
   * the reason `statesEveryStage` in `db/deck.ts` explains. A persona that did would be
   * measuring a Deck ranked by Sector and area alone without saying so.
   */
  it.each(COVERAGE_PERSONAS.map((persona) => [persona.id, persona] as const))(
    "%s states some Stages but not every one, so the Deck still ranks by Stage",
    (_id, persona) => {
      expect(persona.userProfile.stages.length).toBeGreaterThan(0);
      expect(persona.userProfile.stages.length).toBeLessThan(
        STATED_STAGE_VALUES.length,
      );
    },
  );

  it("states the Sectors and Stages the Ticket names", () => {
    expect(
      COVERAGE_PERSONAS.map((persona) => ({
        id: persona.id,
        sectors: persona.userProfile.sectors,
        stages: persona.userProfile.stages,
      })),
    ).toEqual([
      {
        id: "mba-product-ai-fintech",
        sectors: ["ai-ml", "fintech"],
        stages: ["seed", "series-a", "series-b-plus"],
      },
      {
        id: "climate-hardware",
        sectors: ["climate-energy", "hardware-robotics"],
        stages: ["pre-seed", "seed", "series-a", "series-b-plus"],
      },
      {
        id: "devtools-infra",
        sectors: ["developer-tools", "data-infrastructure"],
        stages: ["seed", "series-a", "series-b-plus"],
      },
      {
        id: "consumer-health",
        sectors: ["consumer-marketplace", "health-bio"],
        stages: ["seed", "series-a", "series-b-plus"],
      },
    ]);
  });

  it("looks a persona up by id, and answers for an id that is not one", () => {
    expect(coveragePersona("devtools-infra")?.id).toBe("devtools-infra");
    expect(coveragePersona("DEVTOOLS-INFRA")).toBeUndefined();
    expect(coveragePersona("mba")).toBeUndefined();
  });
});
