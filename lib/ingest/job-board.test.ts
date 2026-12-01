import { describe, expect, it } from "vitest";

import { careersPageLink, jobBoardFromHtml } from "./job-board";

/**
 * One test per link shape a board is recognised by, one for a page that links none, and one for
 * a page linking two providers. See docs/adr/0029.
 *
 * The HTML here is written rather than captured, which the fixture rule in docs/ingest.md allows
 * for exactly this: what is under test is the shape of a *link*, not the shape of somebody's
 * page, and the five shapes are the providers' own documented URLs. The board responses are the
 * hostile input, and those are captured byte-for-byte — see `job-postings.test.ts`.
 *
 * Every board name below was found on the real site named beside it on 2026-11-30, so no
 * pattern here is one nothing in the world serves.
 */

const page = (body: string): string =>
  `<!doctype html><html><body>${body}</body></html>`;

const CAREERS = "https://example.com/careers";

describe("jobBoardFromHtml", () => {
  it("reads an Ashby board from jobs.ashbyhq.com/<board>", () => {
    // sentry.io/careers links this one.
    expect(
      jobBoardFromHtml(
        page('<a href="https://jobs.ashbyhq.com/sentry">Open roles</a>'),
        CAREERS,
      ),
    ).toEqual({ provider: "ashby", board: "sentry" });
  });

  it("reads a Greenhouse board from boards.greenhouse.io/<board>", () => {
    // netlify.com/careers links both this and the job-boards host below.
    expect(
      jobBoardFromHtml(
        page('<a href="https://boards.greenhouse.io/netlify">Jobs</a>'),
        CAREERS,
      ),
    ).toEqual({ provider: "greenhouse", board: "netlify" });
  });

  it("reads a Greenhouse board from job-boards.greenhouse.io/<board>", () => {
    expect(
      jobBoardFromHtml(
        page('<a href="https://job-boards.greenhouse.io/mixpanel">Jobs</a>'),
        CAREERS,
      ),
    ).toEqual({ provider: "greenhouse", board: "mixpanel" });
  });

  it("reads a Greenhouse board from the embed's `for` parameter, not its path", () => {
    // The shape nextdoor.com's careers page uses. `embed` is a path segment and not a board,
    // which is why this pattern is tried before the one above it.
    expect(
      jobBoardFromHtml(
        page(
          '<script src="https://boards.greenhouse.io/embed/job_board?for=nextdoor&amp;b=1"></script>',
        ),
        CAREERS,
      ),
    ).toEqual({ provider: "greenhouse", board: "nextdoor" });
  });

  it("reads a Lever board from jobs.lever.co/<board>", () => {
    // wealthfront.com/careers links this one.
    expect(
      jobBoardFromHtml(
        page('<a href="https://jobs.lever.co/wealthfront">Careers</a>'),
        CAREERS,
      ),
    ).toEqual({ provider: "lever", board: "wealthfront" });
  });

  it("answers null for a page that links no board at all", () => {
    expect(
      jobBoardFromHtml(
        page(
          [
            '<a href="/about">About</a>',
            '<a href="https://www.linkedin.com/company/example/jobs/">We are hiring</a>',
            '<a href="https://example.notion.site/jobs">Open roles</a>',
          ].join(""),
        ),
        CAREERS,
      ),
    ).toBeNull();
  });

  it("takes the first of two providers in document order", () => {
    // A company that has moved ATS and left the old link in its footer. The one it leads with
    // is the better guess at which board is current.
    const both = page(
      [
        '<a href="https://jobs.ashbyhq.com/current">Open roles</a>',
        '<footer><a href="https://jobs.lever.co/old">Jobs</a></footer>',
      ].join(""),
    );

    expect(jobBoardFromHtml(both, CAREERS)).toEqual({
      provider: "ashby",
      board: "current",
    });
    // And the other way about, so this is document order and not a preference between providers.
    expect(
      jobBoardFromHtml(
        page(
          [
            '<a href="https://jobs.lever.co/old">Jobs</a>',
            '<a href="https://jobs.ashbyhq.com/current">Open roles</a>',
          ].join(""),
        ),
        CAREERS,
      ),
    ).toEqual({ provider: "lever", board: "old" });
  });

  it("reads a board linked relatively or protocol-relatively, the way a browser would", () => {
    expect(
      jobBoardFromHtml(
        page('<a href="//jobs.lever.co/wealthfront">Careers</a>'),
        CAREERS,
      ),
    ).toEqual({ provider: "lever", board: "wealthfront" });
  });

  it("answers null for a provider host with no board name after it", () => {
    expect(
      jobBoardFromHtml(
        page('<a href="https://jobs.lever.co/">Careers</a>'),
        CAREERS,
      ),
    ).toBeNull();
  });

  it("is not fooled by a lookalike host", () => {
    expect(
      jobBoardFromHtml(
        page(
          [
            '<a href="https://jobs.lever.co.example.com/acme">Jobs</a>',
            '<a href="https://notjobs.ashbyhq.com/acme">Jobs</a>',
            '<a href="https://greenhouse.io/acme">Jobs</a>',
          ].join(""),
        ),
        CAREERS,
      ),
    ).toBeNull();
  });

  it("never builds a board name from the page it was given", () => {
    // The whole rule of docs/adr/0029, asserted: a careers page on a company's own domain,
    // naming the company in its text and its URL, and linking nothing, yields nothing.
    expect(
      jobBoardFromHtml(
        page("<h1>Work at Acme</h1><p>Email jobs@acme.com</p>"),
        "https://acme.com/careers",
      ),
    ).toBeNull();
  });
});

describe("careersPageLink", () => {
  it.each([
    "/careers",
    "/jobs",
    "/join",
    "/join-us",
    "/work-with-us",
    "/company/careers/",
  ])("follows a same-site link whose path is %s", (path) => {
    expect(
      jobBoardFromHtml(
        page(`<a href="${path}">Careers</a>`),
        "https://acme.com/",
      ),
    ).toBeNull();
    expect(
      careersPageLink(
        page(`<a href="${path}">Careers</a>`),
        "https://acme.com/",
      ),
    ).toBe(`https://acme.com${path}`);
  });

  it("answers null when no link looks like a careers page", () => {
    expect(
      careersPageLink(
        page('<a href="/about">About</a><a href="/blog">Blog</a>'),
        "https://acme.com/",
      ),
    ).toBeNull();
  });

  it("never leaves the company's own site", () => {
    expect(
      careersPageLink(
        page(
          [
            '<a href="https://www.linkedin.com/company/acme/jobs/">Jobs</a>',
            '<a href="https://careers.acme.com/">Careers</a>',
          ].join(""),
        ),
        "https://acme.com/",
      ),
      // A subdomain is not the same site, by the same rule `team-page.ts` uses for a team page.
    ).toBeNull();
  });

  it("takes the first in document order, and drops a fragment", () => {
    expect(
      careersPageLink(
        page(
          [
            '<a href="/jobs#openings">Open roles</a>',
            '<a href="/careers">Careers</a>',
          ].join(""),
        ),
        "https://acme.com/",
      ),
    ).toBe("https://acme.com/jobs");
  });

  it("does not mistake a word that merely starts with one of its own", () => {
    expect(
      careersPageLink(
        page('<a href="/joint-ventures">Joint ventures</a>'),
        "https://acme.com/",
      ),
    ).toBeNull();
  });
});
