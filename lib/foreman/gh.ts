import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { z } from "zod";

import { issueField } from "../zod/issues";
import type { Host } from "./cloud-build";
import type { LabelEvent, Ticket } from "./decide";
import type { Status } from "./labels";

const execFileAsync = promisify(execFile);

/**
 * Every `gh` call goes through here as an argv array, never a command string, for the reason
 * foreman's `src/gh.ts` gives: a shell string loses arguments to quoting often enough that the
 * unsafe form is worth making impossible rather than discouraged.
 */
async function gh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("gh", args, {
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

/**
 * `gh`'s JSON is an external boundary like any other, so it crosses a schema and a change of
 * shape fails here, naming the field, rather than becoming an `undefined` that quietly skips a
 * Ticket or settles a Run the wrong way.
 */
function parsed<T extends z.ZodType>(
  schema: T,
  payload: unknown,
  what: string,
): z.infer<T> {
  const result = schema.safeParse(payload);
  if (result.success) return result.data;
  const where = result.error.issues
    .map((issue) => `${issueField(issue)}: ${issue.message}`)
    .join("; ");
  throw new Error(`${what} is not the shape this expects (${where})`);
}

const isoDate = z
  .string()
  .refine((value) => !Number.isNaN(new Date(value).getTime()), {
    message: "must be a timestamp Date can parse",
  })
  .transform((value) => new Date(value));

const ticketsSchema = z.array(
  z.object({
    number: z.number(),
    title: z.string(),
    labels: z.array(z.object({ name: z.string() })),
    // `gh issue list --json blockedBy` reports GitHub's own issue-dependency relationship, the
    // one `gh issue edit --add-blocked-by` writes. Absent on a repository that has none.
    blockedBy: z
      .object({
        nodes: z.array(z.object({ number: z.number(), state: z.string() })),
      })
      .nullish(),
  }),
);

/**
 * One timeline entry. The timeline is polymorphic — a `commented` entry carries no label and a
 * `reviewed` one no `created_at` — so both are optional *here*, and the two fields a `labeled`
 * entry must have are demanded below, where their absence would actually mean something.
 */
const timelineSchema = z.array(
  z.object({
    event: z.string(),
    label: z.object({ name: z.string() }).nullish(),
    created_at: z.string().nullish(),
  }),
);

const labelsSchema = z.object({
  labels: z.array(z.object({ name: z.string() })),
});

const commentsSchema = z.object({
  comments: z.array(z.object({ body: z.string() })),
});

const pullRequestsSchema = z.array(
  z.object({ number: z.number(), updatedAt: isoDate }),
);

const matchingRefsSchema = z.array(
  z.object({ ref: z.string(), object: z.object({ sha: z.string() }) }),
);

const commitSchema = z.object({
  commit: z.object({ committer: z.object({ date: isoDate }) }),
});

/**
 * The real `Host`: the cloud backup's whole conversation with GitHub, through the `gh` CLI the
 * runner already has and the `GITHUB_TOKEN` the workflow hands it. No secret of its own — see
 * CLAUDE.md on what Actions may hold, and docs/adr/0013.
 */
export function ghHost(
  repo: string,
  log: (message: string) => void = (message) => console.log(message),
): Host {
  return {
    now: () => new Date(),
    log,

    async listTickets(): Promise<Ticket[]> {
      const raw = parsed(
        ticketsSchema,
        JSON.parse(
          await gh([
            "issue",
            "list",
            "--repo",
            repo,
            "--state",
            "open",
            "--limit",
            "200",
            "--json",
            "number,title,labels,blockedBy",
          ]),
        ),
        "gh issue list",
      );
      return raw.map((ticket) => ({
        number: ticket.number,
        title: ticket.title,
        repo,
        labels: ticket.labels.map((label) => label.name),
        // Only open blockers count. A closed one has already been satisfied.
        blockedBy: (ticket.blockedBy?.nodes ?? [])
          .filter((node) => node.state === "OPEN")
          .map((node) => node.number),
      }));
    },

    async labelEvents(issue: number): Promise<LabelEvent[]> {
      // `--slurp` is what makes `--paginate` return one JSON document: without it gh prints one
      // array per page and `JSON.parse` sees only the first. The label event this reads is the
      // most recent one, which on a chatty issue is on the last page.
      const pages = parsed(
        z.array(timelineSchema),
        JSON.parse(
          await gh([
            "api",
            "--paginate",
            "--slurp",
            `repos/${repo}/issues/${issue}/timeline?per_page=100`,
          ]),
        ),
        `gh api issues/${issue}/timeline`,
      );
      const events: LabelEvent[] = [];
      for (const entry of pages.flat()) {
        if (entry.event !== "labeled" && entry.event !== "unlabeled") continue;
        if (entry.label == null || entry.created_at == null) {
          throw new Error(
            `a ${entry.event} entry on issue #${issue} has no ${entry.label == null ? "label" : "created_at"}`,
          );
        }
        events.push({
          event: entry.event,
          label: { name: entry.label.name },
          createdAt: new Date(entry.created_at),
        });
      }
      return events;
    },

    async labelsOf(issue: number): Promise<string[]> {
      const view = parsed(
        labelsSchema,
        JSON.parse(
          await gh([
            "issue",
            "view",
            String(issue),
            "--repo",
            repo,
            "--json",
            "labels",
          ]),
        ),
        `gh issue view ${issue}`,
      );
      return view.labels.map((label) => label.name);
    },

    async branchTip(branch: string): Promise<Date | null> {
      // matching-refs rather than `repos/{repo}/branches/{branch}`: it answers 200 with an empty
      // array when the branch does not exist, so a missing branch is a value to read rather than
      // a 404 to tell apart from every other failure by its message.
      const refs = parsed(
        matchingRefsSchema,
        JSON.parse(
          await gh(["api", `repos/${repo}/git/matching-refs/heads/${branch}`]),
        ),
        `gh api matching-refs/heads/${branch}`,
      );
      // A prefix match, so `heads/ticket/49` also matches `ticket/496`.
      const exact = refs.find((ref) => ref.ref === `refs/heads/${branch}`);
      if (exact === undefined) return null;

      const commit = parsed(
        commitSchema,
        JSON.parse(
          await gh(["api", `repos/${repo}/commits/${exact.object.sha}`]),
        ),
        `gh api commits/${exact.object.sha}`,
      );
      return commit.commit.committer.date;
    },

    async setStatus(
      issue: number,
      add: Status,
      remove: Status[],
    ): Promise<void> {
      // `setStatus` in foreman's `src/gh.ts`, including that the label being added is never also
      // removed: one `gh issue edit` that both adds and removes a label is a no-op at best.
      const args = [
        "issue",
        "edit",
        String(issue),
        "--repo",
        repo,
        "--add-label",
        add,
      ];
      for (const label of remove.filter((candidate) => candidate !== add)) {
        args.push("--remove-label", label);
      }
      await gh(args);
    },

    async comment(issue: number, body: string): Promise<void> {
      await gh([
        "issue",
        "comment",
        String(issue),
        "--repo",
        repo,
        "--body",
        body,
      ]);
    },

    async countFailedAttempts(issue: number, marker: string): Promise<number> {
      const view = parsed(
        commentsSchema,
        JSON.parse(
          await gh([
            "issue",
            "view",
            String(issue),
            "--repo",
            repo,
            "--json",
            "comments",
          ]),
        ),
        `gh issue view ${issue}`,
      );
      return view.comments.filter((comment) => comment.body.includes(marker))
        .length;
    },

    async openPullRequests(
      branch: string,
    ): Promise<{ number: number; updatedAt: Date }[]> {
      return parsed(
        pullRequestsSchema,
        JSON.parse(
          await gh([
            "pr",
            "list",
            "--repo",
            repo,
            "--head",
            branch,
            "--state",
            "open",
            "--limit",
            "10",
            "--json",
            "number,updatedAt",
          ]),
        ),
        "gh pr list",
      );
    },
  };
}
