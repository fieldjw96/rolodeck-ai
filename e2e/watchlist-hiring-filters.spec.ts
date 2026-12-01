import type { Page } from "@playwright/test";

import { expect, test, type SeededUser } from "./support/real-db-app";

/** Types a throwaway user's credentials into the real login form and submits it, same as
 * `watchlist-pass.spec.ts`'s `login()`. */
async function login(page: Page, baseURL: string, user: SeededUser) {
  await page.goto(`${baseURL}/login/password`);
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${baseURL}/deck`);
}

/** Clicks the Deck's Keep button and waits for its write to land, same as
 * `watchlist-pass.spec.ts`'s `keep()`. */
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

test("the Watchlist's Hiring now and Internships filters, and both survive a reload", async ({
  page,
  app,
  seededUser,
  sql,
}) => {
  const [hiringCompany, notHiringCompany] = seededUser.profileNames;

  // One open internship on `hiringCompany`'s board, written straight to Postgres: arranging
  // the fixture, not the thing under test, same as `seededUser` itself does.
  const [row] = await sql<{ id: string }[]>`
    select id from profiles where name = ${hiringCompany!}
  `;
  const hiringProfileId = row!.id;
  await sql`
    insert into job_postings (
      profile_id, provider, external_id, title, location,
      employment_type, is_internship, is_bay_area, url
    )
    values (
      ${hiringProfileId}, 'lever', 'summer-intern', 'Summer Intern',
      'San Francisco, CA', 'internship', true, true,
      'https://jobs.lever.co/acme/summer-intern'
    )
  `;

  await login(page, app.baseURL, seededUser);

  // Keep both — the Deck deals newest first, so `notHiringCompany` (seeded second) comes up
  // before `hiringCompany`.
  await expect(
    page.getByRole("heading", { name: notHiringCompany }),
  ).toBeVisible();
  await keep(page);
  await expect(
    page.getByRole("heading", { name: hiringCompany }),
  ).toBeVisible();
  await keep(page);

  await page.getByRole("link", { name: "Watchlist" }).click();
  await expect(page).toHaveURL(`${app.baseURL}/watchlist`);
  await expect(
    page.getByRole("heading", { name: hiringCompany }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: notHiringCompany }),
  ).toBeVisible();

  // "Hiring now": only the company with an open posting stays.
  await page.getByRole("checkbox", { name: "Hiring now" }).check();
  await expect(page).toHaveURL(`${app.baseURL}/watchlist?hiring=1`);
  await expect(
    page.getByRole("heading", { name: hiringCompany }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: notHiringCompany }),
  ).not.toBeVisible();

  // Survives a reload: the same filter, from the URL alone.
  await page.reload();
  await expect(
    page.getByRole("checkbox", { name: "Hiring now" }),
  ).toBeChecked();
  await expect(
    page.getByRole("heading", { name: hiringCompany }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: notHiringCompany }),
  ).not.toBeVisible();

  // Turn "Hiring now" back off and turn "Internships" on instead: the same one company stays,
  // for the other reason this time.
  await page.getByRole("checkbox", { name: "Hiring now" }).uncheck();
  await page.getByRole("checkbox", { name: "Internships" }).check();
  await expect(page).toHaveURL(`${app.baseURL}/watchlist?internships=1`);
  await expect(
    page.getByRole("heading", { name: hiringCompany }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: notHiringCompany }),
  ).not.toBeVisible();

  await page.reload();
  await expect(
    page.getByRole("checkbox", { name: "Internships" }),
  ).toBeChecked();
  await expect(
    page.getByRole("checkbox", { name: "Hiring now" }),
  ).not.toBeChecked();
  await expect(
    page.getByRole("heading", { name: hiringCompany }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: notHiringCompany }),
  ).not.toBeVisible();
});
