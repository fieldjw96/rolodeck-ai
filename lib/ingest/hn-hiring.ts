import { z } from "zod";

import {
  EMPLOYMENT_TYPES,
  HACKER_NEWS_PROVIDER,
  parseJobPostingInput,
  type EmploymentType,
  type JobPostingInput,
} from "../../db/opening-input";
import type { IngestRejection } from "../../db/profile-input";
import { issueField } from "../zod/issues";
import { identifyingHost } from "./company-identity";
import { decodeEntities } from "./entities";
import { nameKeyOfText, normaliseWebsiteHost } from "./luma-event-hosts";
import { plainVisibleText } from "./plain-visible-text";

/**
 * Reads the monthly Hacker News "Ask HN: Who is hiring?" thread into Open roles. Pure: the two
 * requests a run makes are `hn-hiring-fetch.ts`'s, and the writing is `db/hn-hiring.ts`'s, which
 * is what lets everything here be tested offline against the captures in
 * `db/fixtures/hn-who-is-hiring-*.json`. See docs/adr/0037, which amends docs/adr/0029.
 *
 * **The API is public and needs no key.** `hn.algolia.com/robots.txt` returns 404, which RFC 9309
 * 2.3.1.3 reads as allowing everything; checked by hand on 2026-12-18, the same way every other
 * hand-chosen host's position here is read once by a person and written down. Both facts are
 * already relied on by News's search of Hacker News history (docs/adr/0018) and by Launch HN
 * (docs/adr/0023), which read the same two endpoints of the same API.
 *
 * **Why this Source at all.** docs/adr/0029 reads Open roles only from the Ashby, Greenhouse or
 * Lever board a company's own site links to, and 7 of 80 measured companies link one — so most
 * of the Catalogue has nothing to show a student asking "are they hiring?". Once a month a
 * company writes, in its own words, that it is hiring. That is a statement, not an inference,
 * which is the only kind of thing CONTEXT.md lets the Catalogue store.
 *
 * **Nothing here creates a Company Profile.** A posting is attached to a Company Profile the
 * Catalogue already holds, under docs/adr/0028's identity rule, or it is counted and dropped. The
 * thread is free text by whoever typed it: it is good enough to say "this company we already know
 * says it is hiring" and nowhere near good enough to found a company record on.
 *
 * Per CLAUDE.md, scraped data is hostile. Every field crosses a Zod schema at the boundary, a
 * response whose own shape has changed fails naming the field, and a comment this cannot read as
 * a posting is a rejection naming its comment id rather than a row with a guessed company in it.
 */

/**
 * The search that lists the monthly threads. `author_whoishiring` is the account Hacker News
 * posts both monthly threads from; `search_by_date` returns newest first and eight hits is four
 * months of them, which is more than enough to find the latest and few enough to be one small
 * response.
 */
export const WHO_IS_HIRING_SEARCH_URL =
  "https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=8";

/** The one account both monthly threads are posted from. */
export const WHO_IS_HIRING_AUTHOR = "whoishiring";

/**
 * The title of the thread this Source reads, and the whole of what tells it apart from the
 * "Who wants to be hired?" thread posted the same minute. Anchored and including the opening
 * bracket of the month, so "Ask HN: Who is hiring? (December 2026)" matches and nothing a
 * different story is called does. "Who wants to be hired?" is job seekers, not companies, and is
 * out of scope — see docs/adr/0037.
 */
export const WHO_IS_HIRING_TITLE = /^Ask HN: Who is hiring\? \(/;

/** One thread's own comments, as the Algolia item endpoint serves them. */
export function threadItemsUrl(threadId: number): string {
  return `https://hn.algolia.com/api/v1/items/${threadId}`;
}

/** One posting's permalink on Hacker News, which is also the link the Roles tab renders. */
export function postingUrl(commentId: number): string {
  return `https://news.ycombinator.com/item?id=${commentId}`;
}

/**
 * Where a fixture, or a live read, came from. The same `.meta.json` shape every other capture
 * here carries, and the same reason: an Algolia response records nothing about what was asked
 * for.
 */
export const captureSchema = z.strictObject({
  sourceUrl: z.url(),
  capturedAt: z.iso.date(),
});

export type Capture = z.infer<typeof captureSchema>;

/** A rejection, plus the comment it came from, so one can be acted on. */
export type HnHiringRejection = IngestRejection & {
  readonly commentId: number;
};

export type WhoIsHiringThread = {
  readonly id: number;
  readonly title: string;
  readonly createdAt: Date;
};

export type ThreadChoice =
  | { readonly success: true; readonly thread: WhoIsHiringThread }
  | { readonly success: false; readonly rejection: IngestRejection };

/**
 * Loose about everything the choice does not read — points, comment counts, highlights — and
 * strict about the four fields it does. `objectID` is a string of digits in every Algolia
 * response; `created_at_i` is seconds since the epoch and is what "newest" is judged on, rather
 * than the order the API happened to return.
 */
const searchHitSchema = z.looseObject({
  objectID: z.string(),
  title: z.string().nullish(),
  author: z.string().nullish(),
  created_at_i: z.number().nullish(),
});

const searchResponseSchema = z.looseObject({
  hits: z.array(searchHitSchema),
});

function rejectionOf(error: z.ZodError, raw: unknown): IngestRejection {
  const issue = error.issues[0]!;
  return { field: issueField(issue), reason: issue.message, raw };
}

/**
 * The latest "Who is hiring?" thread in a `search_by_date` response, or a rejection naming the
 * query.
 *
 * Both monthly threads are posted in the same minute from the same account, so the title is the
 * only thing that separates them and `WHO_IS_HIRING_TITLE` is matched rather than searched for.
 * A response with no such hit is a rejection and fails the run: this Source has exactly one
 * input, and not finding it means the thread's title or the account has changed, which is
 * precisely the shape change CLAUDE.md says must fail loudly at the edge.
 */
export function latestWhoIsHiringThread(body: unknown): ThreadChoice {
  const parsed = searchResponseSchema.safeParse(body);

  if (!parsed.success) {
    return { success: false, rejection: rejectionOf(parsed.error, body) };
  }

  const threads = parsed.data.hits
    .filter(
      (hit) =>
        hit.author === WHO_IS_HIRING_AUTHOR &&
        typeof hit.title === "string" &&
        WHO_IS_HIRING_TITLE.test(hit.title) &&
        typeof hit.created_at_i === "number" &&
        /^[0-9]+$/.test(hit.objectID),
    )
    .map((hit) => ({
      id: Number(hit.objectID),
      title: hit.title!,
      createdAt: new Date(hit.created_at_i! * 1000),
    }))
    // Newest first, the id breaking a tie so two threads posted in the same second still order
    // the same way twice.
    .sort(
      (left, right) =>
        right.createdAt.getTime() - left.createdAt.getTime() ||
        right.id - left.id,
    );

  const [latest] = threads;

  if (latest === undefined) {
    return {
      success: false,
      rejection: {
        field: "hits",
        reason:
          `${WHO_IS_HIRING_SEARCH_URL} listed no story by ${WHO_IS_HIRING_AUTHOR} whose title ` +
          `matches ${String(WHO_IS_HIRING_TITLE)}`,
        raw: body,
      },
    };
  }

  return { success: true, thread: latest };
}

/**
 * The comment fields a posting is read from, and nothing else. `text` is `nullish` because a
 * deleted comment carries none, and those are dropped rather than rejected: a thread always has
 * a few, and a deleted comment is not a posting that failed to parse.
 */
const commentSchema = z.looseObject({
  id: z.number(),
  parent_id: z.number().nullish(),
  created_at: z.string().nullish(),
  text: z.string().nullish(),
});

const threadSchema = z.looseObject({
  id: z.number(),
  children: z.array(commentSchema),
});

export type ThreadParse =
  | {
      readonly success: true;
      readonly postings: readonly HnPosting[];
      readonly rejections: readonly HnHiringRejection[];
    }
  | { readonly success: false; readonly rejection: IngestRejection };

/**
 * One company's posting in the thread: who matching has to decide about, and the Open role that
 * is written if it decides yes.
 *
 * `input` is the posting already through `jobPostingInputSchema` — the one shared Open roles
 * boundary every board parser writes through — so `is_internship` and `is_bay_area` are derived
 * by the same rules here as there, and nothing downstream can supply its own.
 */
export type HnPosting = {
  readonly commentId: number;
  /** The first `|`-separated field of the first line, its trailing parenthetical dropped. */
  readonly companyName: string;
  /** `nameKeyOfText(companyName)`, which is what `profiles.name_key` is compared against. */
  readonly companyNameKey: string;
  /**
   * The hosts of the links in the whole posting that could identify a company, in the order it
   * stated them: platform hosts (docs/adr/0028 rule 1) and the application hosts below dropped,
   * because neither says which company this is.
   */
  readonly websiteHosts: readonly string[];
  readonly input: JobPostingInput;
};

/**
 * Hosts a posting links to say *where to apply* rather than *who is hiring*. An applicant
 * tracking system, a form, a chat invite or Hacker News itself is nobody's identity, and reading
 * one as a company's website would turn every posting whose only link is its Greenhouse board
 * into a website mismatch against its own Company Profile.
 *
 * This is docs/adr/0028's first rule — a platform host is not an identity — applied to the hosts
 * a job posting links rather than the ones a portfolio page does. `identifyingHost` holds the
 * list for the latter and is applied first; these are the ones only a posting ever links.
 * Matched as the host itself or any subdomain of it, because every one of them mints a
 * per-company subdomain or path.
 */
const APPLICATION_HOSTS: readonly string[] = [
  "ashbyhq.com",
  "greenhouse.io",
  "lever.co",
  "workable.com",
  "smartrecruiters.com",
  "recruitee.com",
  "teamtailor.com",
  "breezy.hr",
  "bamboohr.com",
  "myworkdayjobs.com",
  "applytojob.com",
  "rippling.com",
  "workatastartup.com",
  "pinpointhq.com",
  "join.com",
  "gem.com",
  "google.com",
  "forms.gle",
  "airtable.com",
  "typeform.com",
  "notion.so",
  "calendly.com",
  "discord.gg",
  "discord.com",
  "t.me",
  "news.ycombinator.com",
  "youtube.com",
  "youtu.be",
];

function isApplicationHost(host: string): boolean {
  return APPLICATION_HOSTS.some(
    (platform) => host === platform || host.endsWith(`.${platform}`),
  );
}

/**
 * Every `href` the posting states, reduced to the host that could identify a company. Read from
 * the raw comment markup rather than from the visible text, because Hacker News renders a typed
 * URL as an `<a href>` whose own label it truncates with an ellipsis — the label is not a URL
 * any more, and the attribute still is.
 */
export function websiteHostsIn(text: string): string[] {
  const hosts: string[] = [];

  for (const match of text.matchAll(/\bhref\s*=\s*"([^"]*)"/gi)) {
    const host = identifyingHost(
      normaliseWebsiteHost(decodeEntities(match[1] ?? "")),
    );

    if (host !== null && !isApplicationHost(host) && !hosts.includes(host)) {
      hosts.push(host);
    }
  }

  return hosts;
}

/**
 * A comment's visible lines. Hacker News writes a paragraph break as `<p>`, and the typed
 * newlines inside one survive as literal newlines, so both are line breaks here; a blank line is
 * dropped.
 *
 * The markup is split before `plainVisibleText` rather than after, because that sanitiser
 * collapses every run of whitespace — newlines included — to single spaces, which is right for
 * the one-field strings every other parser hands it and would lose the only structure a posting
 * has. Splitting is safe on this input specifically: Hacker News escapes everything a commenter
 * types, so the only tags in `text` are the handful it renders itself (`<p>`, `<a>`, `<i>`,
 * `<pre><code>`), none of which nests across a paragraph break. Each line still goes through the
 * full sanitiser, so a hidden element inside one costs that line rather than being trusted.
 */
export function visibleLines(text: string): string[] {
  return text
    .split(/<p\b[^>]*>|<\/p\s*>|<br\b[^>]*>|\n/i)
    .map((line) => plainVisibleText(line))
    .filter((line) => line.length > 0);
}

/**
 * The parts of a field, once its parentheticals are dropped and it is split on the separators a
 * poster puts between two of them. Used to decide whether a whole field is only a work mode, or
 * only an employment type, rather than searching inside a field that also says where.
 */
function fieldParts(field: string): string[] {
  return field
    .replace(/\([^()]*\)/g, " ")
    .split(/[/,+&]|\bor\b|\band\b/i)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * A field that is only a work-mode token the Ticket names (`REMOTE`, `ONSITE`, `ON-SITE`,
 * `HYBRID`), and nothing about where the work is.
 *
 * Judged over the whole field rather than searched for in it, so a field is one of these only
 * when *every* part of it is. "REMOTE (US; East Coast preferred)", "Remote(Canada)" and
 * "Hybrid/Remote" all are; "NYC/SF ONSITE" and "3 days hybrid in San Carlos, CA" are not,
 * because each of those also says where.
 */
const WORK_MODE_PART = /^(remote|onsite|on-site|hybrid)$/i;

function isWorkMode(field: string): boolean {
  const parts = fieldParts(field);

  return parts.length > 0 && parts.every((part) => WORK_MODE_PART.test(part));
}

/**
 * A field that states only an employment type, and nothing about where the work is or what the
 * job is. Read so a role can still be found past "Full-time" or "Intern", and so
 * `employmentTypeIn` has a field to match; the Ticket's location rule does not drop these from
 * the location text.
 *
 * "Full-time", "Full-time W-2" and "Contract" are; "Contract Engineer" is not, because that
 * also names a job.
 */
const EMPLOYMENT_TYPE_PART =
  /^(full[\s_-]?time|part[\s_-]?time|interns?|internships?|contract|contractor|freelance|temporary|temp)(\s+w-?2)?$/i;

function isEmploymentTypeField(field: string): boolean {
  const parts = fieldParts(field);

  return (
    parts.length > 0 && parts.every((part) => EMPLOYMENT_TYPE_PART.test(part))
  );
}

/**
 * How each of the six `EMPLOYMENT_TYPES` reads in a first line a person typed. `unknown` has no
 * pattern: it is what a line that states none of these is, which is the honest answer rather
 * than a guess, exactly as it is for a Greenhouse board that states no type at all.
 *
 * Built from `EMPLOYMENT_TYPES` rather than beside it, so a seventh type cannot be added to that
 * list and silently go unread here.
 */
const EMPLOYMENT_TYPE_PATTERNS: Readonly<
  Record<Exclude<EmploymentType, "unknown">, RegExp>
> = {
  "full-time": /\bfull[\s_-]?time\b/i,
  "part-time": /\bpart[\s_-]?time\b/i,
  internship: /\b(interns?|internships?|co-?op)\b/i,
  contract: /\b(contract|contractor)\b/i,
  temporary: /\b(temporary|temp)\b/i,
};

/**
 * The type the first line states, or `unknown`. Where it states more than one — "Full time +
 * Internships" — the one it says first wins, because that is the role the line leads with; the
 * `INTERNSHIP_TITLE` rule inside `jobPostingInputSchema` still tags an internship published
 * under any of them.
 */
export function employmentTypeIn(firstLine: string): EmploymentType {
  let best: { type: EmploymentType; at: number } | null = null;

  for (const type of EMPLOYMENT_TYPES) {
    if (type === "unknown") {
      continue;
    }

    const at = firstLine.search(EMPLOYMENT_TYPE_PATTERNS[type]);

    if (at !== -1 && (best === null || at < best.at)) {
      best = { type, at };
    }
  }

  return best?.type ?? "unknown";
}

/**
 * Words that make a field a job title rather than a place, a pay band or a link. A list, not a
 * guess at grammar: a first line is five or six fields in no fixed order, and the only thing
 * that reliably marks the role is that it names a job. A field this does not recognise is read
 * as location text, and a posting with no recognised role falls back to the whole of its first
 * line after the company, which is the posting's own headline and never invented.
 */
const ROLE_WORDS =
  /\b(engineer|engineers|engineering|developer|developers|programmer|scientist|scientists|designer|designers|researcher|research|architect|analyst|manager|director|lead|leads|founding|head|chief|cto|cio|coo|cfo|ceo|vp|president|principal|staff|senior|junior|intern|interns|internship|internships|apprentice|associate|specialist|consultant|technician|administrator|sre|devops|sysadmin|sysadmins|qa|pm|product|marketing|marketer|sales|support|recruiter|writer|editor|counsel|attorney|generalist|strategist|advocate|evangelist|operator|role|roles|position|positions|opening|openings|hiring)\b/i;

/** A field that is a bare link rather than anything about the job. */
const LINK_FIELD = /^\s*(https?:\/\/|www\.)/i;

/**
 * A field that is a pay band. `$180k-$225k`, `£40k–£60k`, `₹45-65 LPA`, `€100–140k`: every one
 * of them names a number and a currency or a lakh, and none of them is a place or a title.
 */
const COMPENSATION_FIELD = /[$£€¥₹]|\b\d+\s*(?:k|lpa)\b/i;

/**
 * One posting's fields, read off its first line. Everything the Ticket asks for comes from that
 * one line: the fields after the company are classified, the first that names a job is the role,
 * work-mode tokens are dropped, and what is left is the location text verbatim.
 */
type FirstLineFields = {
  readonly companyName: string;
  readonly title: string;
  readonly location: string | null;
};

/**
 * A trailing parenthetical on the company field — `(Series B)`, `(YC S22)`, `( https://… )` —
 * which says something about the company and is not part of its name. Dropped so the name key
 * compared against `profiles.name_key` is the name itself.
 */
const TRAILING_PARENTHETICAL = /\s*\([^()]*\)\s*$/;

/**
 * As long as a company name plausibly gets. Past this the first field is a sentence — a comment
 * about the thread, or a posting that led with its whole pitch — and reading it as a company
 * would key a posting to a name nothing in the Catalogue can match. Rejected rather than
 * silently unmatched, so the run's own report says how often the thread is written this way.
 */
const MAX_COMPANY_NAME_LENGTH = 60;

/**
 * The words an edit notice starts with. "UPDATE (Nov 13): …" is a poster amending their own
 * posting, not a company, and the Ticket names it as the case to reject.
 */
const EDIT_NOTICE = /^(update|updated|edit|edited|note|nb|ps|correction|re)\b/i;

/** Whether the first field of a first line reads as a company name at all. */
function companyNameReason(field: string): string | null {
  if (field.length === 0) {
    return "the posting's first line states no company";
  }

  if (!/\p{L}/u.test(field)) {
    return `the posting's first field names no company: ${JSON.stringify(field)}`;
  }

  if (EDIT_NOTICE.test(field)) {
    return `the posting's first field is an edit notice, not a company: ${JSON.stringify(field)}`;
  }

  if (field.length > MAX_COMPANY_NAME_LENGTH) {
    return (
      `the posting's first field is ${field.length} characters, longer than a company name ` +
      `(${MAX_COMPANY_NAME_LENGTH}): ${JSON.stringify(field.slice(0, MAX_COMPANY_NAME_LENGTH))}…`
    );
  }

  return null;
}

/**
 * Splits one first line into the company, the role and the location text.
 *
 * The location text is the fields that are none of the company, the role or a work-mode token
 * (`REMOTE`, `ONSITE`, `ON-SITE`, `HYBRID`), joined back with the separator the poster used so
 * each is kept exactly as written. An employment type, a bare link and a pay band stay in the
 * location when the line states them there: the Ticket keeps every remaining field verbatim.
 *
 * Role selection still skips an employment type, a bare link and a pay band, so "Full-time", a
 * URL or "$150k-$200k" is not read as the job. `is_bay_area` is derived by `isBayArea` from the
 * location text, and `isBayArea` reads the city as everything before the first comma, so a
 * location of "San Francisco | Full-time | $199K–$249K" is not a Bay Area location to it.
 * Free text has no field that is reliably "City, ST", and docs/adr/0037 records that as the
 * known limit of this Source rather than papering over it with a second definition of the Bay
 * Area.
 */
function readFirstLine(
  firstLine: string,
): FirstLineFields | { reason: string } {
  const fields = firstLine.split("|").map((field) => field.trim());
  const first = fields[0] ?? "";

  const reason = companyNameReason(first);
  if (reason !== null) {
    return { reason };
  }

  // A field that is nothing *but* a parenthetical keeps it: dropping it would leave no name.
  const withoutParenthetical = first.replace(TRAILING_PARENTHETICAL, "").trim();
  const companyName =
    withoutParenthetical === "" ? first : withoutParenthetical;

  const rest = fields.slice(1).filter((field) => field.length > 0);

  // Role selection skips terms of work that are not a job title. Location keeps every field
  // that is not the company, the role or a work-mode token, as the Ticket asks.
  const notRoleCandidate = (field: string): boolean =>
    !isWorkMode(field) &&
    !isEmploymentTypeField(field) &&
    !LINK_FIELD.test(field) &&
    !COMPENSATION_FIELD.test(field);

  const roleIndex = rest.findIndex(
    (field) => notRoleCandidate(field) && ROLE_WORDS.test(field),
  );

  const location = rest
    .filter((field, index) => index !== roleIndex && !isWorkMode(field))
    .join(" | ");

  return {
    companyName,
    // A first line that is nothing but a company name has no headline to fall back to either,
    // so the company's own name is the title: the posting still says it is hiring, which is the
    // whole of what this Source claims.
    title:
      roleIndex === -1 ? rest.join(" | ") || companyName : rest[roleIndex]!,
    location: location.length === 0 ? null : location,
  };
}

/**
 * Every posting in one thread's `items` response, plus a rejection per top-level comment that
 * could not be read as one.
 *
 * Only top-level comments are postings: a child whose `parent_id` is the thread's own id. Every
 * reply below one is somebody asking about a posting, and the thread's own guidance says one
 * post per company.
 *
 * A response whose shape has changed is the `success: false` case — nothing in it should be
 * stored — while one comment that cannot be read costs that comment alone, the same split every
 * other parser here makes.
 */
export function parseWhoIsHiringThread(body: unknown): ThreadParse {
  const parsed = threadSchema.safeParse(body);

  if (!parsed.success) {
    return { success: false, rejection: rejectionOf(parsed.error, body) };
  }

  const postings: HnPosting[] = [];
  const rejections: HnHiringRejection[] = [];

  for (const comment of parsed.data.children) {
    if (comment.parent_id !== parsed.data.id) {
      continue;
    }

    const text = comment.text ?? "";
    if (text.trim().length === 0) {
      continue;
    }

    const [firstLine] = visibleLines(text);

    const read =
      firstLine === undefined
        ? { reason: "the posting has no visible text" }
        : readFirstLine(firstLine);

    if ("reason" in read) {
      rejections.push({
        commentId: comment.id,
        field: "companyName",
        reason: read.reason,
        raw: firstLine ?? text,
      });
      continue;
    }

    const stated = {
      provider: HACKER_NEWS_PROVIDER,
      // The comment's own id: the thread is re-read every month and a posting's identity is the
      // comment it is, so re-reading the same thread writes the same rows. See `db/hn-hiring.ts`.
      externalId: String(comment.id),
      title: read.title,
      location: read.location,
      employmentType: employmentTypeIn(firstLine!),
      url: postingUrl(comment.id),
      postedAt:
        comment.created_at === null || comment.created_at === undefined
          ? null
          : new Date(comment.created_at),
    };

    // The shared Open roles boundary, which is where `is_internship` and `is_bay_area` are
    // derived and where a blank title or an unreadable date is refused. One posting failing it
    // is one rejection; see `parseJobBoard`.
    const validated = parseJobPostingInput(stated);

    if (!validated.success) {
      rejections.push({ commentId: comment.id, ...validated.rejection });
      continue;
    }

    if (validated.data.postedAt === null) {
      rejections.push({
        commentId: comment.id,
        field: "postedAt",
        reason: "the comment states no created_at",
        raw: comment.created_at,
      });
      continue;
    }

    postings.push({
      commentId: comment.id,
      companyName: read.companyName,
      companyNameKey: nameKeyOfText(read.companyName),
      websiteHosts: websiteHostsIn(text),
      input: validated.data,
    });
  }

  return { success: true, postings, rejections };
}
