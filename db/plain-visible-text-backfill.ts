import { eq } from "drizzle-orm";

import { plainVisibleText } from "../lib/ingest/plain-visible-text";
import type { Database } from "./connection";
import { newsArticles, newsItems, oneTimeBackfills, profiles } from "./schema";

/**
 * Migration `0025`: a backfill, meant to run exactly once, of every already-stored field this
 * Ticket's choke points now sanitise going forward — `profiles.description`,
 * `news_articles.title`, `news_articles.description`, `news_items.title` and
 * `news_items.description` — through the same `plainVisibleText` the write paths run. See
 * Ticket #453.
 *
 * This is a `.ts` module rather than a numbered `.sql` file under `db/migrations/`, which is
 * where every other migration in this repo lives, because every migration here is a plain SQL
 * file `drizzle-kit migrate` applies over a wire connection — there is no hook in that path for
 * running TypeScript, and reimplementing `plainVisibleText`'s hidden-node judgement in `plpgsql`
 * is exactly what the Ticket asks this not to do. `scripts/backfill-plain-visible-text.ts` is
 * `db:migrate`'s own next step (see `package.json`), run immediately after `drizzle-kit migrate`
 * against the very same connection — `MIGRATION_DATABASE_URL` in `deploy.yml`'s `migrate` step —
 * and the scratch Postgres `ci.yml`'s `migrate` job already stands up for free, where an empty
 * database makes every count below zero.
 *
 * `db:migrate` runs that script on every deploy, forever, not only the one after this Ticket
 * merges — so `backfillPlainVisibleText` below, exported for its own tests, is not what the
 * script calls. It calls `backfillPlainVisibleTextOnce`, which checks the `one_time_backfills`
 * marker table migration `0025_plain_visible_text_backfill_once` creates (see `db/schema.ts`'s
 * `oneTimeBackfills`) and does the real scan-and-rewrite below only when that marker is absent,
 * so a deploy after the first one it runs on is a single primary-key lookup rather than a
 * rescan of every Company Profile, News Article and News Item.
 *
 * A value already sanitised by an ingest run since this Ticket landed is sanitised again here
 * to no effect: `plainVisibleText` is idempotent, so a second pass changes nothing for a row an
 * ingest run has already rewritten, and `backfillPlainVisibleText` itself is safe to re-run —
 * which is what lets a deploy that fails after the scan but before the marker is written simply
 * retry the whole thing on the next deploy, rather than needing its own recovery path.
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

/** The marker row's name in `one_time_backfills`. See the module comment. */
const BACKFILL_NAME = "plain-visible-text";

/** Whether `backfillPlainVisibleTextOnce` has already completed, on this database, before. */
export async function plainVisibleTextBackfillHasRun(
  db: Database,
): Promise<boolean> {
  const [row] = await db
    .select({ name: oneTimeBackfills.name })
    .from(oneTimeBackfills)
    .where(eq(oneTimeBackfills.name, BACKFILL_NAME));

  return row !== undefined;
}

/**
 * What `scripts/backfill-plain-visible-text.ts` actually calls: `backfillPlainVisibleText`
 * above, unless the marker row says it has already run, in which case this does nothing and
 * returns `null` rather than touching `profiles`, `news_articles` or `news_items` at all. The
 * marker is written only once that full backfill has returned without throwing, so a run that
 * fails midway leaves no marker and the next deploy retries the whole (idempotent) backfill
 * rather than skipping it half-done.
 */
export async function backfillPlainVisibleTextOnce(
  db: Database,
): Promise<readonly BackfillReport[] | null> {
  if (await plainVisibleTextBackfillHasRun(db)) {
    return null;
  }

  const reports = await backfillPlainVisibleText(db);
  await db.insert(oneTimeBackfills).values({ name: BACKFILL_NAME });
  return reports;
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
