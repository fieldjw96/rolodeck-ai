import type { Page } from "@playwright/test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";

import { assignCompanyIds } from "../db/company-identity";
import type { Database } from "../db/connection";
import { diaryToday, persistEvents } from "../db/events";
import * as schema from "../db/schema";
import { eventAttendances, events, profiles, swipes } from "../db/schema";
import { SEEDED_PROVENANCE } from "../db/testing/seed-profiles";
import {
  DIARY_LOAD_ERROR_MESSAGE,
  DIARY_LOADING_MESSAGE,
  NEWS_LOAD_ERROR_MESSAGE,
  NEWS_LOADING_MESSAGE,
} from "../lib/smoke/copy";
import { expect, test, type SeededUser } from "./support/real-db-app";

/** Types a throwaway user's credentials into the real login form and submits it, same as
 * `swipe-flow.spec.ts`'s `login()`. */
async function login(page: Page, baseURL: string, user: SeededUser) {
  await page.goto(`${baseURL}/login/password`);
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${baseURL}/deck`);
}

/** `days` from now, as `diaryToday` would format it — so the seeded Events in the Ticket
 * #472 case below are always upcoming, whenever this suite happens to run. */
function daysFromNow(days: number): string {
  return diaryToday(new Date(Date.now() + days * 24 * 60 * 60 * 1000));
}

/** One Company Profile, written straight to Postgres as the superuser: arranging the fixture,
 * not the thing under test, the same as `seededUser` itself and `db/events.test.ts`'s own
 * `company()` helper. */
async function company(
  db: Database,
  name: string,
  { sector = "other" }: { sector?: string } = {},
): Promise<string> {
  const [row] = await db
    .insert(profiles)
    .values({
      source: "seed",
      name,
      description: "Seeded for Ticket #472.",
      sector,
      stage: "seed",
      website: null,
      provenance: SEEDED_PROVENANCE,
    })
    .returning({ id: profiles.id });

  // Siblings are the rows sharing a `company_id`; each seeded name here is its own Company,
  // but a Company Profile has none until this runs. See docs/adr/0028.
  await assignCompanyIds(db);

  return row!.id;
}

async function eventIdOf(db: Database, externalId: string): Promise<string> {
  const [row] = await db
    .select({ id: events.id })
    .from(events)
    .where(eq(events.externalId, externalId));

  return row!.id;
}

/**
 * Ticket #339: the deploy smoke test's "News renders" and "Diary renders" checks only ever
 * ran against production. Nothing rendered either page against a real Postgres before this,
 * so a page that only breaks once Postgres is real — rather than the mocked `/api/*` routes
 * `e2e/accessibility.spec.ts` stubs — could ship behind a green suite. Neither route is
 * stubbed here on purpose: `seededUser` has Profiles but has Kept none of them and nothing
 * ingested an Event, so both pages answer from Postgres into their own designed empty state —
 * which is a healthy page, not a failure, same as an exhausted Deck in `scripts/smoke.ts`.
 */
test("News and the Diary both reach a real answer from Postgres, not their loading or error state", async ({
  page,
  app,
  seededUser,
}) => {
  await login(page, app.baseURL, seededUser);

  await page.getByRole("link", { name: "News" }).click();
  await expect(page).toHaveURL(`${app.baseURL}/news`);
  await expect(page.getByText(NEWS_LOADING_MESSAGE)).not.toBeVisible();
  await expect(page.getByText(NEWS_LOAD_ERROR_MESSAGE)).not.toBeVisible();

  await page.getByRole("link", { name: "Diary" }).click();
  await expect(page).toHaveURL(`${app.baseURL}/diary`);
  await expect(page.getByText(DIARY_LOADING_MESSAGE)).not.toBeVisible();
  await expect(page.getByText(DIARY_LOAD_ERROR_MESSAGE)).not.toBeVisible();
});

/**
 * Ticket #472: part 2 of Ticket #457/#458 proved `classifyEventRelevance` and the Diary page's
 * own default view and reveal control against mocks (`lib/diary/relevance.test.ts` and
 * `app/(app)/diary/diary.test.tsx`) and against a real Postgres only through
 * `db/events.test.ts`'s `readDiary` calls — never through the rendered page the way a reader
 * actually sees it. This is that missing link: one Event of each tier, seeded the way
 * `db/events.test.ts`'s own fixtures are (a Kept company with a stored Attendance for
 * confirmed, a Kept company's name in the title for possible, an unKept attendee sharing a
 * Kept company's Sector for loose, and an unKept attendee in a Sector nobody Kept cares about
 * for none), read through the real `GET /api/events` and rendered by the real `Diary`
 * component.
 */
test("the Diary's default view shows only the confirmed and possible Events, and the reveal control surfaces the loosely linked and other ones", async ({
  page,
  app,
  seededUser,
  sql,
}) => {
  const db = drizzle(sql, { schema });

  const [authUser] = await sql<{ id: string }[]>`
    select id from auth.users where email = ${seededUser.email}
  `;
  const userId = authUser!.id;

  // Confirmed: a Kept company with a stored Attendance at the Event.
  const confirmedCompany = await company(db, "Acme Robotics");
  // Possible: a Kept company's full name is in the Event's title, with no Attendance.
  const possibleCompany = await company(db, "Zelkova");
  // Loose: a Kept company's Sector, shared by an unKept attendee of the Event.
  const keptFintechCompany = await company(db, "Mondly", { sector: "fintech" });
  const looseAttendee = await company(db, "Random Fintech Co", {
    sector: "fintech",
  });
  // None: an unKept attendee in a Sector nobody Kept cares about.
  const noneAttendee = await company(db, "Random Biotech Co", {
    sector: "health-bio",
  });

  await persistEvents(db, {
    source: "luma",
    events: [
      {
        externalId: "diary-472-confirmed@example.com",
        name: "Acme Robotics Demo Night",
        startDate: daysFromNow(10),
        url: "https://example.com/diary-472-confirmed",
        attendees: ["Acme Robotics"],
      },
      {
        externalId: "diary-472-possible@example.com",
        name: "Zelkova Night",
        startDate: daysFromNow(11),
        url: "https://example.com/diary-472-possible",
        attendees: [],
      },
      {
        externalId: "diary-472-loose@example.com",
        name: "Fintech Founders Mixer",
        startDate: daysFromNow(12),
        url: "https://example.com/diary-472-loose",
        attendees: [],
      },
      {
        externalId: "diary-472-none@example.com",
        name: "Biotech Founders Mixer",
        startDate: daysFromNow(13),
        url: "https://example.com/diary-472-none",
        attendees: [],
      },
    ],
  });

  await db.insert(eventAttendances).values([
    {
      eventId: await eventIdOf(db, "diary-472-loose@example.com"),
      profileId: looseAttendee,
    },
    {
      eventId: await eventIdOf(db, "diary-472-none@example.com"),
      profileId: noneAttendee,
    },
  ]);

  await db.insert(swipes).values([
    { userId, profileId: confirmedCompany, decision: "keep" },
    { userId, profileId: possibleCompany, decision: "keep" },
    { userId, profileId: keptFintechCompany, decision: "keep" },
  ]);

  await login(page, app.baseURL, seededUser);
  await page.getByRole("link", { name: "Diary" }).click();
  await expect(page).toHaveURL(`${app.baseURL}/diary`);

  const confirmedCard = page
    .locator("article")
    .filter({ hasText: "Acme Robotics Demo Night" });
  const possibleCard = page
    .locator("article")
    .filter({ hasText: "Zelkova Night" });

  await expect(
    confirmedCard.getByRole("heading", {
      level: 2,
      name: "Acme Robotics Demo Night",
    }),
  ).toBeVisible();
  await expect(
    confirmedCard.getByText("Attending", { exact: true }),
  ).toBeVisible();

  await expect(
    possibleCard.getByRole("heading", { level: 2, name: "Zelkova Night" }),
  ).toBeVisible();
  await expect(
    possibleCard.getByText("May attend", { exact: true }),
  ).toBeVisible();

  // The loose and none tiers are not in the default view at all.
  await expect(
    page.getByRole("heading", { level: 2, name: "Fintech Founders Mixer" }),
  ).not.toBeVisible();
  await expect(
    page.getByRole("heading", { level: 2, name: "Biotech Founders Mixer" }),
  ).not.toBeVisible();

  const reveal = page.getByRole("button", {
    name: "Show 2 loosely linked and other Events",
  });
  await expect(reveal).toBeVisible();
  await expect(reveal).toHaveAttribute("aria-expanded", "false");

  await reveal.click();

  await expect(reveal).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("heading", { level: 2, name: "Loosely linked" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 2, name: "Other" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 2, name: "Fintech Founders Mixer" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 2, name: "Biotech Founders Mixer" }),
  ).toBeVisible();
});
