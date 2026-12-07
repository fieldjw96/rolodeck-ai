import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { plainVisibleText } from "../lib/ingest/plain-visible-text";
import { issueField } from "../lib/zod/issues";
import { archivedNow, nameKeysOf, notArchived } from "./archived";
import { assignCompanyIds } from "./company-identity";
import type { Database } from "./connection";
import { companyPartition } from "./deck";
import {
  profileInputSchema,
  type Founder,
  type IngestRejection,
  type ProfileInput,
} from "./profile-input";
import {
  NULLABLE_FIELDS,
  PROVENANCED_FIELDS,
  profileProvenanceSchema,
  type ProfileProvenance,
  type Provenance,
  type ProvenancedField,
} from "./provenance";
import { profiles } from "./schema";

/**
 * The one write path into `profiles`. Every source — SEC filings, Show HN, an accelerator
 * page — parses its own HTML its own way and then arrives here, so that "no duplicates",
 * "per-field provenance" and "a bad record is counted, not half-written" are decided once
 * rather than re-argued per source.
 *
 * Nothing here fetches. It takes records; obtaining them is each source's own Ticket.
 */

/**
 * One record on its way in: the Profile's fields, and where each of them came from.
 *
 * Provenance is a parameter rather than something this module derives, because only the
 * source knows which of its fields it read and which its own pipeline computed. A YC page
 * states a company's `sector` and does not state its `stage`, so that record arrives with
 * `sector: "scraped"` and `stage: "enriched"` — both, on one record. See docs/adr/0003 and
 * docs/adr/0007.
 */
export type ProfileCandidate = {
  readonly input: ProfileInput;
  readonly provenance: ProfileProvenance;
};

/**
 * A candidate's own free-text fields, reduced to the words a person would actually see before
 * anything else here reads them. See Ticket #453 and `lib/ingest/plain-visible-text.ts`: a
 * Source's page can carry hidden instruction text addressed at an AI reader rather than a
 * human, and this is the one place every candidate — HTML-parsed or built from a Source's own
 * JSON, per `yc-company-page.ts`, `speedrun.ts` and `south-park-commons.ts` alike — passes
 * through on its way to `candidateSchema` below.
 *
 * `name` is sanitised too, per Ticket #481: it still carries `name_key`'s own case- and
 * whitespace-insensitive identity, so sanitising it here is a second, deliberate rule rather
 * than a silent one, and the one that keeps a name's hidden characters from making it a
 * different company key from its clean twin. `description` and `name` sanitising to empty are
 * not special-cased: both are already `nonBlankString` in `profileInputSchema`, so a candidate
 * that lost all its visible text in either is rejected by that schema, naming the field, exactly
 * as a Source stating a blank one always was. `location` is nullable, so sanitising it to empty
 * drops the field — and its provenance, which must agree per `candidateSchema`'s own
 * `superRefine` below — rather than rejecting the whole candidate for a field nobody required.
 * Each founder's `name`, `role` and `bio` get the same treatment as `sanitizeFounders` below
 * describes.
 */
function sanitizeCandidate(candidate: ProfileCandidate): ProfileCandidate {
  const { input, provenance } = candidate;
  const location =
    input.location === undefined ? undefined : plainVisibleText(input.location);
  const locationEmptied = input.location !== undefined && location === "";

  return {
    input: {
      ...input,
      name: plainVisibleText(input.name),
      description: plainVisibleText(input.description),
      ...(locationEmptied
        ? { location: undefined }
        : location === undefined
          ? {}
          : { location }),
      ...(input.founders === undefined
        ? {}
        : { founders: sanitizeFounders(input.founders) }),
    },
    provenance: locationEmptied
      ? { ...provenance, location: null }
      : provenance,
  };
}

/**
 * Each founder's `name` sanitised the way the company's own `name` is above — a founder with no
 * visible name left is rejected by `founderSchema`'s own `nonBlankString`, naming the field,
 * exactly as a blank one always was. `role` and `bio` are optional, so a sanitised empty value
 * drops the field rather than rejecting the founder for one nobody required, the same rule
 * `sanitizeCandidate` applies to `location`.
 */
function sanitizeFounders(founders: readonly Founder[]): Founder[] {
  return founders.map((founder) => {
    const role =
      founder.role === undefined ? undefined : plainVisibleText(founder.role);
    const bio =
      founder.bio === undefined ? undefined : plainVisibleText(founder.bio);

    return {
      ...founder,
      name: plainVisibleText(founder.name),
      role: role === "" ? undefined : role,
      bio: bio === "" ? undefined : bio,
    };
  });
}

/**
 * The same shape again, in Zod. The type above says a caller has already validated; this
 * checks it anyway, because per CLAUDE.md scraped data is hostile and this is the last
 * boundary before Postgres. A source that parses hostile JSON and casts, or that grows a bug
 * between its parser and its call to this function, is rejected here by field name rather
 * than reaching the table.
 */
const candidateSchema = z
  .strictObject({
    input: profileInputSchema,
    provenance: profileProvenanceSchema,
  })
  /**
   * The nullable Profile fields are the ones whose provenance can be null, and each must be
   * null exactly when there is no value to attribute. The `profiles_provenance_covers_every_field`
   * check constraint refuses the same row underneath; catching it here is what turns a
   * constraint violation that aborts a batch into one rejection, named, that the rest of the
   * batch survives.
   */
  .superRefine((candidate, context) => {
    for (const field of NULLABLE_FIELDS) {
      if (
        (candidate.input[field] === undefined) !==
        (candidate.provenance[field] === null)
      ) {
        context.addIssue({
          code: "custom",
          message: `must be null exactly when the Profile has no ${field}, and set when it has one`,
          path: ["provenance", field],
        });
      }
    }
  });

/**
 * Which pipeline is writing. Constrained to a lowercase slug so that `yc`, `YC` and `Yc`
 * cannot become three sources holding three copies of the same company — the name is half
 * the natural key, so its spelling is part of a row's identity. Shared with `persistEvents`,
 * whose Events carry the same Source slugs.
 */
export const sourceSchema = z
  .string()
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    "must be a lowercase slug, like `sec-form-d`",
  );

/**
 * The Provenance a scrape may never overwrite. Every other value is the default re-ingest
 * rule working as intended: a company that raised a round should stop reading `pre-seed`.
 */
const HUMAN: Provenance = "jack";

/** Whether the stored row's `field` is one a human put there. Reads the row being replaced. */
const isHuman = (field: ProvenancedField) =>
  `profiles.provenance ->> '${field}' = '${HUMAN}'`;

/**
 * A column's `on conflict` value: the incoming scrape's, unless the stored value is `jack`.
 *
 * Decided in the statement rather than by reading the row first, so two ingest Runs on one
 * company cannot both read "scraped" and then race to overwrite a correction that landed
 * between; docs/adr/0008's idempotency claim rests on Postgres doing the deciding. A stored
 * provenance that is null or absent compares as NULL, which `case` treats as not `jack`.
 */
const scrapedUnlessHuman = (field: ProvenancedField) =>
  sql.raw(
    `case when ${isHuman(field)} then profiles.${field} else excluded.${field} end`,
  );

/**
 * Whether the stored row's `founders` came from the team-page enrichment and the incoming
 * scrape states nobody. Those founders are kept: the Source never stated a team, so its
 * silence says nothing about the one the company's own site did, and without this every weekly
 * re-ingest of an accelerator batch would erase them. A Source that does state founders still
 * replaces them, because filling a gap never outranks what a Source says. See docs/adr/0016.
 */
const keepsEnrichedFounders = `(profiles.provenance ->> 'founders' = 'enriched' and excluded.founders is null)`;

/** Whether the stored value of `field` survives this conflict. */
const storedWins = (field: ProvenancedField) =>
  field === "founders"
    ? `(${isHuman(field)} or ${keepsEnrichedFounders})`
    : isHuman(field);

/**
 * `provenance` is one jsonb column holding every field's entry, so it is rebuilt field by
 * field with the same rule rather than replaced: each entry travels with the value it
 * describes, which keeps `profiles_provenance_covers_every_field` true whichever side won.
 * Built from `PROVENANCED_FIELDS` so a field added there cannot be silently dropped here.
 */
const provenanceUnlessHuman = sql.raw(
  `jsonb_build_object(${PROVENANCED_FIELDS.map(
    (field) =>
      `'${field}', case when ${storedWins(field)} then profiles.provenance -> '${field}' else excluded.provenance -> '${field}' end`,
  ).join(", ")})`,
);

/**
 * What a batch did. `inserted` and `updated` are counted separately because that difference
 * is the whole of the idempotency claim: a second run of the same batch reports zero inserted
 * and the same number updated.
 *
 * `rejections` names the field that stopped each record, so a source that has quietly changed
 * shape shows up as a rising count with a field attached rather than as a batch that happened
 * to write fewer Profiles than last time.
 */
export type IngestReport = {
  readonly inserted: number;
  readonly updated: number;
  readonly rejected: number;
  readonly rejections: readonly IngestRejection[];
};

/**
 * Writes a batch of candidates to `profiles`, idempotently. Nobody owns what it writes: a
 * Company Profile is Catalogue, the same row for every User. See docs/adr/0019.
 *
 * Idempotent on `(source, name_key)`: re-running a source updates the Profiles it wrote before
 * instead of dealing the Deck a second card for the same company. `created_at` is deliberately
 * left alone on update, so re-ingesting does not reshuffle a Deck that is ordered newest first.
 * See docs/adr/0008, whose key lost its `owner_id` to docs/adr/0019.
 *
 * The whole batch is one transaction: the counts a caller gets back describe the table it can
 * now read, rather than however far a partial run happened to get.
 *
 * Throws, rather than counting a rejection, when the source name is wrong. It is not data from
 * a scraped page but the caller's own configuration, and it is half the natural key, so a run
 * that misspelled it would write every company a second time rather than fail.
 */
export async function persistProfiles(
  db: Database,
  {
    source,
    candidates,
  }: { source: string; candidates: Iterable<ProfileCandidate> },
): Promise<IngestReport> {
  const sourceName = sourceSchema.parse(source);

  const accepted: ProfileCandidate[] = [];
  const rejections: IngestRejection[] = [];

  for (const candidate of candidates) {
    const sanitized = sanitizeCandidate(candidate);
    const parsed = candidateSchema.safeParse(sanitized);

    if (parsed.success) {
      accepted.push(parsed.data);
    } else {
      // A failed safeParse always carries at least one issue.
      const issue = parsed.error.issues[0]!;
      rejections.push({
        field: issueField(issue),
        reason: issue.message,
        // The candidate as the Source gave it, not the sanitised copy: a rejection worth
        // looking at should show what the Source actually sent.
        raw: candidate,
      });
    }
  }

  const { inserted, updated } = await db.transaction(async (tx) => {
    let inserted = 0;
    let updated = 0;

    // One statement per candidate rather than one multi-row insert. Two records in the same
    // batch can reduce to the same natural key, and Postgres refuses to let a single
    // `on conflict do update` touch the same row twice; written this way the second is simply
    // an update of the first, which is what "no duplicates" has to mean within a batch too.
    for (const candidate of accepted) {
      const [written] = await tx
        .insert(profiles)
        .values({
          source: sourceName,
          name: candidate.input.name,
          description: candidate.input.description,
          sector: candidate.input.sector,
          stage: candidate.input.stage,
          website: candidate.input.website ?? null,
          location: candidate.input.location ?? null,
          founders: candidate.input.founders ?? null,
          links: candidate.input.links ?? null,
          provenance: candidate.provenance,
        })
        .onConflictDoUpdate({
          target: [profiles.source, profiles.nameKey],
          set: {
            // The name too: the key is case- and whitespace-insensitive, so the row keeps
            // whatever spelling the source most recently used — unless a human chose it.
            name: scrapedUnlessHuman("name"),
            description: scrapedUnlessHuman("description"),
            sector: scrapedUnlessHuman("sector"),
            stage: scrapedUnlessHuman("stage"),
            website: scrapedUnlessHuman("website"),
            location: scrapedUnlessHuman("location"),
            // Replaced whole, never appended to or merged: a re-ingest states the team as the
            // Source now states it, so a founder the page dropped is dropped here too. The one
            // exception is a team the company's own site stated and this Source never has.
            founders: sql.raw(
              `case when ${storedWins("founders")} then profiles.founders else excluded.founders end`,
            ),
            links: scrapedUnlessHuman("links"),
            provenance: provenanceUnlessHuman,
          },
        })
        // Postgres's own answer to "was this row new?": `xmax` is zero on a freshly inserted
        // tuple and carries the updating transaction's id on one that `do update` replaced.
        // Asking the statement beats reading the table first and racing whatever ran between.
        // `do update` writes a new tuple even when every field was kept, so a row whose
        // fields are all `jack` still counts as updated: it existed, and nothing was inserted.
        .returning({ inserted: sql<boolean>`(xmax = 0)` });

      if (written?.inserted === true) {
        inserted += 1;
      } else {
        updated += 1;
      }
    }

    return { inserted, updated };
  });

  // Every write, not only the ones that inserted: a re-ingest can state a website a Source did
  // not state last week, which is the fact the identity rules turn on. Outside the transaction
  // above on purpose — the batch's own counts describe the rows it wrote, and the assignment is
  // a second question about the whole Catalogue — and before this function answers, so a new
  // Company Profile never reaches a reader without a `company_id`. See docs/adr/0028.
  await assignCompanyIds(db);

  return {
    inserted,
    updated,
    rejected: rejections.length,
    rejections,
  };
}

/** The names on the rejections that are a Source stating an exit, and on no others. */
export const exitedNames = (rejections: readonly IngestRejection[]): string[] =>
  rejections.flatMap((rejection) =>
    rejection.exited === undefined ? [] : [rejection.exited],
  );

/** What one run's archiving did, for the run's own summary. */
export type ArchiveReport = {
  /** Companies named as exited that a Company Profile already existed for. */
  readonly companies: number;
  /** Company Profiles archived, Siblings included, so never fewer than `companies`. */
  readonly profiles: number;
};

/**
 * Archives the companies `names` names, under `source`, because that Source's own page now
 * states they have exited. The second half of docs/adr/0031, and the only half that happens
 * after the migration is merged.
 *
 * Here beside `persistProfiles` rather than in `db/archived.ts` with the predicate, for two
 * reasons. It is a write into `profiles`, which is what this module is; and it needs
 * `companyPartition` from `db/deck.ts`, which reads `notArchived` from that module, so the two
 * would import each other.
 *
 * **Inserts nothing.** Ticket #389 decided that a company a Source states has exited is rejected
 * at the parse boundary and never written, and that stands: a name here matching no stored row
 * is simply not found, which is the brand-new exited company, left as the rejection it already
 * was. What this adds is the company that was *already* stored — from a run before that
 * rejection existed, or before the exit happened — found by `(source, name_key)`, the
 * Catalogue's own write key (docs/adr/0008).
 *
 * Archives every Sibling of each Company it finds, not only the row that Source wrote: an exit
 * is a fact about the company, so another Source's account of it is no longer a card to deal
 * either. This is the one place archiving is decided about a Company rather than about a row.
 *
 * Idempotent, and never a correction: `notArchived` leaves a row that is already archived with
 * the reason it has, so the Retired Source's Sibling the migration archived keeps
 * `retired-source` while its live Sibling gains `source-stated-exit`. Nothing is deleted, here
 * or anywhere in phase 1.
 */
export async function archiveExitedCompanies(
  db: Database,
  { source, names }: { source: string; names: readonly string[] },
): Promise<ArchiveReport> {
  const nameKeys = nameKeysOf(names);

  if (nameKeys.length === 0) {
    return NOTHING_ARCHIVED;
  }

  return db.transaction(async (tx) => {
    /**
     * Which Companies those names are, as `companyPartition`'s key. Read first rather than
     * written as a subquery of the update below, where the inner `profiles` would shadow the
     * one being updated — legal SQL, and a trap for whoever reads it next.
     */
    const found = await tx
      .selectDistinct({ companyKey: companyPartition.as("company_key") })
      .from(profiles)
      .where(
        and(eq(profiles.source, source), inArray(profiles.nameKey, nameKeys)),
      );

    if (found.length === 0) {
      return NOTHING_ARCHIVED;
    }

    const archived = await tx
      .update(profiles)
      .set(archivedNow("source-stated-exit"))
      .where(
        and(
          notArchived,
          inArray(
            companyPartition,
            found.map((row) => row.companyKey),
          ),
        ),
      )
      .returning({ id: profiles.id });

    return { companies: found.length, profiles: archived.length };
  });
}

/** No name to look up, or none of them stored: a run that archived nothing. */
const NOTHING_ARCHIVED: ArchiveReport = { companies: 0, profiles: 0 };
