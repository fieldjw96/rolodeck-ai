import { eq } from "drizzle-orm";

import { plainVisibleText } from "../lib/ingest/plain-visible-text";
import type { Database } from "./connection";
import { newsArticles, newsItems, profiles } from "./schema";

/**
 * Migration `0025`: a one-time backfill of every already-stored field this Ticket's choke
 * points now sanitise going forward — `profiles.description`, `news_articles.title`,
 * `news_articles.description`, `news_items.title` and `news_items.description` — through the
 * same `plainVisibleText` the write paths run. See Ticket #453.
 *
 * This is a `.ts` module rather than a numbered `.sql` file under `db/migrations/`, which is
 * where every other migration in this repo lives, because every migration here is a plain SQL
 * file `drizzle-kit migrate` applies over a wire connection — there is no hook in that path for
 * running TypeScript, and reimplementing `plainVisibleText`'s hidden-node judgement in `plpgsql`
 * is exactly what the Ticket asks this not to do. `scripts/backfill-plain-visible-text.ts` is
 * `db:migrate`'s own next step (see `package.json`), run immediately after `drizzle-kit migrate`
 * against the very same connection — `MIGRATION_DATABASE_URL` in `deploy.yml`'s `migrate` step,
 * so this is still the one write `deploy.yml` makes to production, and the scratch Postgres
 * `ci.yml`'s `migrate` job already stands up for free, where an empty database makes every count
 * below zero.
 *
 * A value already sanitised by an ingest run since this Ticket landed is sanitised again here
 * to no effect: `plainVisibleText` is idempotent, so a second pass changes nothing for a row an
 * ingest run has already rewritten, and this is safe to re-run.
 */

export type BackfillReport = {
  readonly table: string;
  readonly column: string;
  /** Rows whose sanitised value differed from what was stored, and so were updated. */
  readonly changed: number;
  /** Rows already sanitised, or with nothing to sanitise, left untouched. */
  readonly unchanged: number;
  /**
   * `NOT NULL` rows whose sanitised value would have been empty. Left exactly as stored, per
   * the Ticket: no replacement copy is invented, and the migration does not fail for it. Always
   * zero for a nullable column, which stores an empty sanitised value as `null` instead.
   */
  readonly leftNotNullEmpty: number;
};

/** A `NOT NULL` text column: a row that would sanitise to empty is left alone and counted. */
async function backfillRequiredColumn<Row extends { readonly id: string }>(
  db: Database,
  {
    table,
    column,
    rows,
    update,
  }: {
    readonly table: string;
    readonly column: string;
    readonly rows: readonly (Row & { readonly value: string })[];
    readonly update: (
      tx: Database,
      id: string,
      value: string,
    ) => Promise<unknown>;
  },
): Promise<BackfillReport> {
  let changed = 0;
  let unchanged = 0;
  let leftNotNullEmpty = 0;

  await db.transaction(async (tx) => {
    for (const row of rows) {
      const sanitised = plainVisibleText(row.value);

      if (sanitised === row.value) {
        unchanged += 1;
      } else if (sanitised === "") {
        leftNotNullEmpty += 1;
      } else {
        await update(tx, row.id, sanitised);
        changed += 1;
      }
    }
  });

  return { table, column, changed, unchanged, leftNotNullEmpty };
}

/** A nullable text column: a row that sanitises to empty is stored `null`, never rejected. */
async function backfillNullableColumn<Row extends { readonly id: string }>(
  db: Database,
  {
    table,
    column,
    rows,
    update,
  }: {
    readonly table: string;
    readonly column: string;
    readonly rows: readonly (Row & { readonly value: string | null })[];
    readonly update: (
      tx: Database,
      id: string,
      value: string | null,
    ) => Promise<unknown>;
  },
): Promise<BackfillReport> {
  let changed = 0;
  let unchanged = 0;

  await db.transaction(async (tx) => {
    for (const row of rows) {
      if (row.value === null) {
        unchanged += 1;
        continue;
      }

      const sanitised = plainVisibleText(row.value);
      const next = sanitised === "" ? null : sanitised;

      if (next === row.value) {
        unchanged += 1;
      } else {
        await update(tx, row.id, next);
        changed += 1;
      }
    }
  });

  return { table, column, changed, unchanged, leftNotNullEmpty: 0 };
}

async function backfillProfilesDescription(
  db: Database,
): Promise<BackfillReport> {
  const rows = await db
    .select({ id: profiles.id, value: profiles.description })
    .from(profiles);

  return backfillRequiredColumn(db, {
    table: "profiles",
    column: "description",
    rows,
    update: (tx, id, value) =>
      tx
        .update(profiles)
        .set({ description: value })
        .where(eq(profiles.id, id)),
  });
}

async function backfillNewsArticlesTitle(
  db: Database,
): Promise<BackfillReport> {
  const rows = await db
    .select({ id: newsArticles.id, value: newsArticles.title })
    .from(newsArticles);

  return backfillRequiredColumn(db, {
    table: "news_articles",
    column: "title",
    rows,
    update: (tx, id, value) =>
      tx
        .update(newsArticles)
        .set({ title: value })
        .where(eq(newsArticles.id, id)),
  });
}

async function backfillNewsArticlesDescription(
  db: Database,
): Promise<BackfillReport> {
  const rows = await db
    .select({ id: newsArticles.id, value: newsArticles.description })
    .from(newsArticles);

  return backfillNullableColumn(db, {
    table: "news_articles",
    column: "description",
    rows,
    update: (tx, id, value) =>
      tx
        .update(newsArticles)
        .set({ description: value })
        .where(eq(newsArticles.id, id)),
  });
}

async function backfillNewsItemsTitle(db: Database): Promise<BackfillReport> {
  const rows = await db
    .select({ id: newsItems.id, value: newsItems.title })
    .from(newsItems);

  return backfillRequiredColumn(db, {
    table: "news_items",
    column: "title",
    rows,
    update: (tx, id, value) =>
      tx.update(newsItems).set({ title: value }).where(eq(newsItems.id, id)),
  });
}

async function backfillNewsItemsDescription(
  db: Database,
): Promise<BackfillReport> {
  const rows = await db
    .select({ id: newsItems.id, value: newsItems.description })
    .from(newsItems);

  return backfillNullableColumn(db, {
    table: "news_items",
    column: "description",
    rows,
    update: (tx, id, value) =>
      tx
        .update(newsItems)
        .set({ description: value })
        .where(eq(newsItems.id, id)),
  });
}

/**
 * Runs every column's backfill, in the order the Ticket lists them. Each column is its own
 * transaction, so a failure partway through leaves the columns before it rewritten and the rest
 * untouched — safe to simply re-run, per the module comment.
 */
export async function backfillPlainVisibleText(
  db: Database,
): Promise<readonly BackfillReport[]> {
  return [
    await backfillProfilesDescription(db),
    await backfillNewsArticlesTitle(db),
    await backfillNewsArticlesDescription(db),
    await backfillNewsItemsTitle(db),
    await backfillNewsItemsDescription(db),
  ];
}

/**
 * What the backfill did, one line per column, counts only: per CLAUDE.md and the Ticket, this
 * must never print a live Catalogue row's actual text.
 */
export function summariseBackfill(reports: readonly BackfillReport[]): string {
  return reports
    .map(
      (report) =>
        `${report.table}.${report.column}: changed ${report.changed}, ` +
        `unchanged ${report.unchanged}, left NOT NULL and empty ${report.leftNotNullEmpty}`,
    )
    .join("\n");
}
