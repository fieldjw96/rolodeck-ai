import type { Page } from "@playwright/test";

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

/** Clicks the Deck's Keep button and waits for its write to land, same as
 * `watchlist-pass.spec.ts`'s `keep()`. `exact: true` for the reason that file gives: the Deck's
 * own Undo control is named "Undo Keep on <company>" once a decision has been made. */
async function keep(page: Page) {
  await Promise.all([
    page.waitForResponse(
      (response) =>
        /\/api\/profiles\/[^/]+\/keep$/.test(response.url()) &&
        response.request().method() === "POST",
    ),
    page.getByRole("button", { name: "Keep", exact: true }).click(),
  ]);
}

/** The Pass half of `keep()` above, waiting on `/api/profiles/:id/pass` instead. */
async function pass(page: Page) {
  await Promise.all([
    page.waitForResponse(
      (response) =>
        /\/api\/profiles\/[^/]+\/pass$/.test(response.url()) &&
        response.request().method() === "POST",
    ),
    page.getByRole("button", { name: "Pass", exact: true }).click(),
  ]);
}

/** `daysAhead` days from now, as `YYYY-MM-DD`. Far enough into the future that the Bay Area
 * time zone `diaryToday` reads the Diary in (`db/events.ts`) never disagrees with UTC about
 * which side of "today" it falls on. */
function dateAhead(daysAhead: number): string {
  return new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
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

/** The Source every Event this spec seeds carries, so a retry or a worker sharing this scratch
 * database with another spec never collides with it on `(source, external_id)`. */
const RELEVANCE_SOURCE = "news-diary-relevance-test";

/**
 * Ticket #459: the whole tiered-reveal path (part 1's `classifyEventRelevance`, part 2's
 * `TieredEvents`) against a real Postgres rather than the component tests in
 * `app/(app)/diary/diary.test.tsx`, which stub `GET /api/events` and so never prove `readDiary`
 * agrees with the page about what a tier is.
 */
test("the Diary's default view shows only confirmed and possible Events, and the reveal control shows the rest", async ({
  page,
  app,
  seededUser,
  sql,
}) => {
  const [keptCompany, otherCompany] = seededUser.profileNames;

  // Arranging the fixture, not the thing under test, same as `seededUser` itself and
  // `watchlist-hiring-filters.spec.ts`'s job posting. `events` is never truncated by
  // `seededUser` — nothing in it points at a Company Profile, per docs/adr/0019 — so a retry
  // of this test clears its own Events rather than colliding with them.
  await sql`truncate table events cascade`;

  const [keptProfile] = await sql<{ id: string }[]>`
    select id from profiles where name = ${keptCompany!}
  `;
  const [otherProfile] = await sql<{ id: string }[]>`
    select id from profiles where name = ${otherCompany!}
  `;

  const CONFIRMED_TITLE = "Keystone Robotics Demo Day";
  const POSSIBLE_TITLE = `${keptCompany!} Office Hours`;
  const LOOSE_TITLE = "Hardware Robotics Mixer";
  const NONE_TITLE = "Open Source Office Hours";

  const [confirmedEvent] = await sql<{ id: string }[]>`
    insert into events (source, external_id, name, start_date, url)
    values (
      ${RELEVANCE_SOURCE}, 'confirmed@example.com', ${CONFIRMED_TITLE},
      ${dateAhead(10)}, 'https://example.com/confirmed'
    )
    returning id
  `;
  // Confirmed: a Source stated `keptProfile` attends.
  await sql`
    insert into event_attendances (event_id, profile_id)
    values (${confirmedEvent!.id}, ${keptProfile!.id})
  `;

  // Possible: no Attendance, but `keptCompany`'s full name is in the title.
  await sql`
    insert into events (source, external_id, name, start_date, url)
    values (
      ${RELEVANCE_SOURCE}, 'possible@example.com', ${POSSIBLE_TITLE},
      ${dateAhead(11)}, 'https://example.com/possible'
    )
  `;

  const [looseEvent] = await sql<{ id: string }[]>`
    insert into events (source, external_id, name, start_date, url)
    values (
      ${RELEVANCE_SOURCE}, 'loose@example.com', ${LOOSE_TITLE},
      ${dateAhead(12)}, 'https://example.com/loose'
    )
    returning id
  `;
  // Loose: `otherProfile` is never Kept, but shares `keptProfile`'s seeded Sector
  // (`hardware-robotics`) and is stated to attend.
  await sql`
    insert into event_attendances (event_id, profile_id)
    values (${looseEvent!.id}, ${otherProfile!.id})
  `;

  // None: no Attendance at all, and no Kept company's name in the title.
  await sql`
    insert into events (source, external_id, name, start_date, url)
    values (
      ${RELEVANCE_SOURCE}, 'none@example.com', ${NONE_TITLE},
      ${dateAhead(13)}, 'https://example.com/none'
    )
  `;

  await login(page, app.baseURL, seededUser);

  // The Deck deals newest first, so `otherCompany` (seeded second) comes up before
  // `keptCompany` — same as `watchlist-hiring-filters.spec.ts`. Pass the one that stays unKept
  // so the Loose Event above has an attendee that is not also Confirmed.
  await expect(
    page.getByRole("heading", { name: otherCompany! }),
  ).toBeVisible();
  await pass(page);
  await expect(
    page.getByRole("heading", { name: keptCompany! }),
  ).toBeVisible();
  await keep(page);

  await page.getByRole("link", { name: "Diary" }).click();
  await expect(page).toHaveURL(`${app.baseURL}/diary`);

  // Default view: only confirmed and possible, each with its tier label in words.
  await expect(
    page.getByRole("heading", { name: CONFIRMED_TITLE }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: POSSIBLE_TITLE }),
  ).toBeVisible();
  await expect(page.getByText("Attending", { exact: true })).toBeVisible();
  await expect(page.getByText("May attend", { exact: true })).toBeVisible();

  await expect(
    page.getByRole("heading", { name: LOOSE_TITLE }),
  ).not.toBeVisible();
  await expect(
    page.getByRole("heading", { name: NONE_TITLE }),
  ).not.toBeVisible();

  // The reveal control's accessible name carries the real count of the rest: the Loose and
  // None Events above, and nothing else.
  const reveal = page.getByRole("button", {
    name: "Show 2 loosely linked and other Events",
  });
  await expect(reveal).toBeVisible();
  await expect(reveal).toHaveAttribute("aria-expanded", "false");

  await reveal.click();

  await expect(reveal).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("heading", { name: "Loosely linked" }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Other" })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: LOOSE_TITLE }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: NONE_TITLE }),
  ).toBeVisible();
});
