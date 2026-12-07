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
 * `watchlist-hiring-filters.spec.ts`'s `keep()`. */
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
 * Ticket #484: after #470/#475 (broader matching, `kept_count`) and #474 (dedup), the Diary's
 * default view shows only the confirmed and possible Events, and hides loosely linked and other
 * Events behind a reveal control that names how many there are.
 */
test("the Diary's default view shows only confirmed and possible Events, and the reveal shows the rest", async ({
  page,
  app,
  seededUser,
  sql,
}) => {
  // The Deck deals newest first, so `profileNames[1]` (seeded second) comes up first and is the
  // one Kept below — same order `watchlist-hiring-filters.spec.ts`'s own comment relies on.
  // Both share `seedProfiles`'s default sector ("hardware-robotics"), which is what lets
  // `otherCompany`'s Attendance below earn the loose tier without updating anyone's sector.
  const keptCompany = seededUser.profileNames[1]!;
  const otherCompany = seededUser.profileNames[0]!;

  const CONFIRMED_TITLE = "Founders Robotics Gala";
  const POSSIBLE_TITLE = `${keptCompany} Office Hours`;
  const LOOSE_TITLE = "Hardware Builders Summit";
  const NONE_TITLE = "Downtown Food Festival";

  const [keptProfile] = await sql<{ id: string }[]>`
    select id from profiles where name = ${keptCompany}
  `;
  const [otherProfile] = await sql<{ id: string }[]>`
    select id from profiles where name = ${otherCompany}
  `;
  const keptProfileId = keptProfile!.id;
  const otherProfileId = otherProfile!.id;

  // Four Events on four different future dates (so the case never goes stale), each with a
  // null `location` (so the Diary's area filter passes them per `db/events.ts`) and a title
  // sharing no words with any other, so no de-duplication rule from #474 can join them.
  const [confirmedEvent] = await sql<{ id: string }[]>`
    insert into events (source, external_id, name, start_date, location, url)
    values (
      'e2e-ticket-484', 'confirmed', ${CONFIRMED_TITLE},
      current_date + interval '10 days', null,
      'https://example.com/e2e-ticket-484/confirmed'
    )
    returning id
  `;
  await sql`
    insert into events (source, external_id, name, start_date, location, url)
    values (
      'e2e-ticket-484', 'possible', ${POSSIBLE_TITLE},
      current_date + interval '20 days', null,
      'https://example.com/e2e-ticket-484/possible'
    )
  `;
  const [looseEvent] = await sql<{ id: string }[]>`
    insert into events (source, external_id, name, start_date, location, url)
    values (
      'e2e-ticket-484', 'loose', ${LOOSE_TITLE},
      current_date + interval '30 days', null,
      'https://example.com/e2e-ticket-484/loose'
    )
    returning id
  `;
  await sql`
    insert into events (source, external_id, name, start_date, location, url)
    values (
      'e2e-ticket-484', 'none', ${NONE_TITLE},
      current_date + interval '40 days', null,
      'https://example.com/e2e-ticket-484/none'
    )
  `;

  // confirmed: an Attendance linking the Event to the Kept company.
  await sql`
    insert into event_attendances (event_id, profile_id)
    values (${confirmedEvent!.id}, ${keptProfileId})
  `;
  // loose: an Attendance for the other seeded profile, which shares the Kept profile's Sector.
  await sql`
    insert into event_attendances (event_id, profile_id)
    values (${looseEvent!.id}, ${otherProfileId})
  `;
  // possible and none get no Attendance row.

  await login(page, app.baseURL, seededUser);
  await expect(page.getByRole("heading", { name: keptCompany })).toBeVisible();
  await keep(page);

  await page.getByRole("link", { name: "Diary" }).click();
  await expect(page).toHaveURL(`${app.baseURL}/diary`);
  await expect(
    page.getByRole("heading", { name: "Diary", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(DIARY_LOADING_MESSAGE)).not.toBeVisible();

  const confirmedTitle = page.getByRole("heading", {
    name: CONFIRMED_TITLE,
    exact: true,
  });
  const possibleTitle = page.getByRole("heading", {
    name: POSSIBLE_TITLE,
    exact: true,
  });
  const looseTitle = page.getByRole("heading", {
    name: LOOSE_TITLE,
    exact: true,
  });
  const noneTitle = page.getByRole("heading", {
    name: NONE_TITLE,
    exact: true,
  });

  // Default view: only confirmed and possible.
  await expect(confirmedTitle).toBeVisible();
  await expect(possibleTitle).toBeVisible();
  await expect(looseTitle).not.toBeVisible();
  await expect(noneTitle).not.toBeVisible();
  await expect(page.getByText("No matching events yet")).not.toBeVisible();

  const confirmedItem = page
    .getByRole("listitem")
    .filter({ has: confirmedTitle });
  const possibleItem = page
    .getByRole("listitem")
    .filter({ has: possibleTitle });

  await expect(
    confirmedItem.getByText("Attending", { exact: true }),
  ).toBeVisible();
  await expect(
    possibleItem.getByText("May attend", { exact: true }),
  ).toBeVisible();

  // The reveal control names the real count of what it is hiding.
  const revealButton = page.getByRole("button", {
    name: "Show 2 loosely linked and other Events",
  });
  await expect(revealButton).toBeVisible();
  await revealButton.click();

  await expect(
    page.getByRole("button", {
      name: "Hide 2 loosely linked and other Events",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Loosely linked" }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Other" })).toBeVisible();
  await expect(looseTitle).toBeVisible();
  await expect(noneTitle).toBeVisible();
});
