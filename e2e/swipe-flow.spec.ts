import type { Page } from "@playwright/test";

import { expect, test, type SeededUser } from "./support/real-db-app";

/** Matches `EMPTY_DECK_MESSAGE` in `app/(app)/deck/deck.tsx`. Not imported directly: that
 * module is a client component with a CSS module import Playwright's own runtime, unlike
 * Vitest's, does not know how to load. */
const EMPTY_DECK_MESSAGE = "No Profiles left in the Deck.";

/** `exact: true` on every Keep and Pass locator below, because Playwright matches an
 * accessible name by substring: the Deck's Undo control is named "Undo Pass on <company>"
 * (`undoLabel` in `app/(app)/deck/deck.tsx`), so a bare `name: "Pass"` matches it too once a
 * decision has been made. These locators mean the action button, and exact says so. */

/** Types a throwaway user's credentials into the real login form and submits it, so this
 * spec exercises the same Server Action a person signing in does — not a cookie shortcut. */
async function login(page: Page, baseURL: string, user: SeededUser) {
  // `/login/password`, not `/login`: the front door is Google, whose consent screen a test
  // cannot reach, and the password form is the unlisted path that survives for exactly this
  // reason — see docs/adr/0021.
  await page.goto(`${baseURL}/login/password`);
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${baseURL}/deck`);
}

/** Clicks one of the Deck's Keep/Pass buttons and waits for its write to land, the same way
 * `watchlist-pass.spec.ts`'s own `keep()` does: `recordSwipe` (`app/(app)/deck/deck.tsx`) fires
 * with `keepalive` and nothing in the Deck's own UI waits on it, so a Watchlist visited right
 * after a decision races that write unless a caller here waits for it instead. */
async function decide(page: Page, decision: "keep" | "pass") {
  await Promise.all([
    page.waitForResponse(
      (response) =>
        new RegExp(`/api/profiles/[^/]+/${decision}$`).test(response.url()) &&
        response.request().method() === "POST",
    ),
    page
      .getByRole("button", {
        name: decision === "keep" ? "Keep" : "Pass",
        exact: true,
      })
      .click(),
  ]);
}

test("Keep carries a Profile to the Watchlist and Pass leaves it out", async ({
  page,
  app,
  seededUser,
}) => {
  const [older, newer] = seededUser.profileNames;

  await login(page, app.baseURL, seededUser);

  // The Deck deals newest first (`db/deck.ts`), so the second Profile seeded is dealt first.
  await expect(page.getByRole("heading", { name: newer })).toBeVisible();
  await decide(page, "keep");

  await expect(page.getByRole("heading", { name: older })).toBeVisible();
  await decide(page, "pass");

  await expect(page.getByText(EMPTY_DECK_MESSAGE)).toBeVisible();

  await page.getByRole("link", { name: "Watchlist" }).click();
  await expect(page).toHaveURL(`${app.baseURL}/watchlist`);

  await expect(page.getByRole("heading", { name: newer })).toBeVisible();
  await expect(page.getByRole("heading", { name: older })).not.toBeVisible();
});

test("exhausting the Deck shows the empty state from #8", async ({
  page,
  app,
  seededUser,
}) => {
  await login(page, app.baseURL, seededUser);

  for (const name of [...seededUser.profileNames].reverse()) {
    await expect(page.getByRole("heading", { name })).toBeVisible();
    await page.getByRole("button", { name: "Pass", exact: true }).click();
  }

  await expect(page.getByText(EMPTY_DECK_MESSAGE)).toBeVisible();
});
