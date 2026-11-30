import { BAY_AREA } from "../location/bay-area";
import type { UserProfileInput } from "../../db/user-profile-input";

/**
 * One fixed reader the coverage report measures the Deck for: an id to name it in the output, a
 * sentence saying who it stands for, and the User Profile a real User with those preferences
 * would have saved.
 *
 * `userProfile` is a `UserProfileInput` — the shape the settings page `PUT`s, snake_cased
 * `excluded_sectors` and all — rather than the `UserProfile` the Deck ranks by, so a persona is
 * checkable against the same Zod boundary a real save goes through. `lib/coverage/personas.test.ts`
 * holds every one of them to it. See `db/coverage.ts` for the one place that converts.
 */
export type CoveragePersona = {
  readonly id: string;
  readonly description: string;
  readonly userProfile: UserProfileInput;
};

/**
 * The four personas the coverage report measures, and the whole of what makes the report
 * repeatable: a number is only comparable across runs if the reader it was measured for did not
 * move. They are config, not a parameter — a Run that wants a different reader adds a persona
 * here, so the next report still carries the old four beside it.
 *
 * All four state `area: "Bay Area"`, because CLAUDE.md's product is Bay Area companies and a
 * persona that stated no area would rank by no place at all and so measure a different Deck than
 * any real student reads. None of them excludes a Sector: an exclusion hides companies, and a
 * report whose denominator is already narrowed cannot say how much of the Catalogue is usable.
 * Stage lists deliberately leave out `growth` (except where a persona says otherwise) and can
 * never contain `not-stated`, which `statedStageSchema` refuses — see docs/adr/0015.
 *
 * Every persona states some but not all of `STATED_STAGE_VALUES`, which matters: `deckScore`
 * drops the Stage term entirely for a User Profile that checks every box, for the reason
 * `statesEveryStage` in `db/deck.ts` explains. A persona that stated all five would be measuring
 * a Deck ranked by Sector and area alone.
 */
export const COVERAGE_PERSONAS: readonly CoveragePersona[] = [
  {
    id: "mba-product-ai-fintech",
    description:
      "An MBA looking for a product or strategy internship at a seed to Series B AI or fintech startup.",
    userProfile: {
      sectors: ["ai-ml", "fintech"],
      stages: ["seed", "series-a", "series-b-plus"],
      area: BAY_AREA,
      excluded_sectors: [],
    },
  },
  {
    id: "climate-hardware",
    description:
      "A student set on climate and hardware, open to a company as early as pre-seed.",
    userProfile: {
      sectors: ["climate-energy", "hardware-robotics"],
      stages: ["pre-seed", "seed", "series-a", "series-b-plus"],
      area: BAY_AREA,
      excluded_sectors: [],
    },
  },
  {
    id: "devtools-infra",
    description:
      "An engineer turned MBA after developer tools and data infrastructure, seed to Series B.",
    userProfile: {
      sectors: ["developer-tools", "data-infrastructure"],
      stages: ["seed", "series-a", "series-b-plus"],
      area: BAY_AREA,
      excluded_sectors: [],
    },
  },
  {
    id: "consumer-health",
    description:
      "A student after consumer marketplaces and health or bio companies, seed to Series B.",
    userProfile: {
      sectors: ["consumer-marketplace", "health-bio"],
      stages: ["seed", "series-a", "series-b-plus"],
      area: BAY_AREA,
      excluded_sectors: [],
    },
  },
];

/** The persona with that id, or undefined — what `--persona` checks its argument against. */
export function coveragePersona(id: string): CoveragePersona | undefined {
  return COVERAGE_PERSONAS.find((persona) => persona.id === id);
}

/** Every valid `--persona` argument, in report order, for an error message to name. */
export const COVERAGE_PERSONA_IDS: readonly string[] = COVERAGE_PERSONAS.map(
  (persona) => persona.id,
);
