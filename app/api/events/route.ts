import { getDb } from "../../../db/connection";
import {
  diaryQuerySchema,
  diaryToday,
  readDiary,
  readKeptCount,
  type DiaryEvent,
} from "../../../db/events";
import { asUser } from "../../../db/rls";
import { authenticated } from "../../../lib/api/authenticated";
import { unprocessable } from "../../../lib/api/responses";
import { wireText, wireTextNullable } from "../../../lib/api/wire-text";

/**
 * An Event on the wire. Keys are the column names, as on `GET /api/profiles`. `name`, `location`,
 * `kept_companies` and `matched_companies[].name` are run through `wireText` per Ticket #481,
 * even though every one of them is already a sanitised `profiles.name` or Event field: this is
 * the guard for a row an ingest run or the backfill has not reached yet, the same reason
 * `GET /api/search` and `GET /api/profiles` run it.
 */
function toJson(event: DiaryEvent) {
  return {
    id: event.id,
    name: wireText(event.name),
    start_date: event.startDate,
    // `"HH:MM"` in the Event's own local time, or null where its Source stated only a date.
    // Already trimmed to the minute by `readDiary`; nothing is reshaped here.
    start_time: event.startTime,
    end_date: event.endDate,
    location: wireTextNullable(event.location),
    url: event.url,
    important: event.important,
    kept_companies: event.keptCompanies.map(wireText),
    // How this Event relates to the reader's Watchlist, per Ticket #457: `confirmed` exactly
    // when `important` is true, and otherwise `possible`, `loose` or `none`. The Diary page
    // does not act on this yet — that is part 2 — so it is sent ahead of the UI that reads it.
    relevance: event.relevance,
    matched_companies: event.matchedCompanies.map((match) => ({
      name: wireText(match.company),
      evidence: match.evidence,
    })),
    past: event.past,
  };
}

/**
 * The Diary: the startup community's Events, with past ones left out unless `include=past`.
 * Without `include=past`, every Event is upcoming, soonest first. With it, at most
 * `DIARY_PAST_LIMIT` past Events come first, newest first, followed by every upcoming Event in
 * that same soonest-first order; `past` on each Event says which group it is in. Read on the
 * server as the signed-in user, per CLAUDE.md, so the RLS policies are underneath the answer as
 * well as the `where` clause. `important` is part of what the query returns; the page only
 * renders it.
 *
 * `kept_count` is the reader's number of Kept companies (`readKeptCount`), independent of how
 * many Events matched anything and of `include=past`: the Diary page uses it to decide which
 * empty state to show rather than inferring it from whether any Event classified as `confirmed`
 * or `possible`, per Ticket #470.
 */
export const GET = authenticated(async (request, user) => {
  const query = diaryQuerySchema.safeParse({
    include: request.nextUrl.searchParams.get("include") ?? undefined,
  });

  if (!query.success) {
    return unprocessable(query.error);
  }

  const { diary, keptCount } = await asUser(getDb(), user.id, async (tx) => {
    const diary = await readDiary(tx, {
      userId: user.id,
      today: diaryToday(),
      includePast: query.data.include === "past",
    });
    const keptCount = await readKeptCount(tx, user.id);

    return { diary, keptCount };
  });

  return Response.json({ events: diary.map(toJson), kept_count: keptCount });
});
