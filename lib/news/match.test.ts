// @vitest-environment node
import { describe, expect, it } from "vitest";

import { sectorSchema } from "../../db/profile-input";
import {
  MATCH_WEIGHTS,
  NEWS_DISPLAY_THRESHOLD,
  scoreNewsMatch,
  type MatchSubject,
} from "./match";

const RAMP: MatchSubject = { name: "Ramp", sector: "fintech" };
const MERCURY: MatchSubject = { name: "Mercury", sector: "fintech" };

/**
 * Ticket #547: two Show HN posts about idler games, which have nothing to do with the YC
 * Summer 2025 company "idler" (https://idler.ai/), whose name YC stores lower case. Titles and
 * standfirsts as Hacker News Algolia's `/api/v1/items` endpoint returns them for items 46749314
 * (published 25 Jan 2026) and 46448670 (published 31 Dec 2025), decoded the way
 * `lib/news/history-search.ts`'s own `storyText` decodes a post body.
 */
const REEL_ROGUE_TITLE =
  "Show HN: Reel Rogue – A browser roguelike (idler) about manipulating the odds";
const REEL_ROGUE_STANDFIRST =
  "About a month ago, I shared the Day 1 prototype of this project " +
  "( https://news.ycombinator.com/item?id=46448670 ). It has since evolved into a somewhat " +
  "more polished \"Slot-Machine Deckbuilder.\" I also recently moved the project from " +
  "qq-pwn.com to alt-qq.com. I did this mid-development specifically to see if I could " +
  "migrate a live player base and session states without losing people. The Design " +
  "Challenge: The core of the game is a \"One-Armed Bandit\" dungeon crawler. The challenge " +
  "is balancing the \"house always wins\" nature of slots with the player agency required " +
  "for a good roguelike. What I’d love your feedback on: The First 30 Seconds: Is it " +
  "immediately obvious how to play? I’ve tried to keep the onboarding \"invisible,\" but I " +
  "worry the manipulation mechanics might be buried. Skill vs. Luck: Does the game feel " +
  "like a mindless gamble, or do you feel like you have agency over the outcome? The " +
  "\"Cursed Seed\" UX: I’ve added a way to share specific runs via a URL. Does the " +
  "transition from \"clicking a friend's link\" to \"playing the game\" feel seamless? " +
  "Mobile/PWA Performance: It’s built to be a PWA. Does it feel like a \"web page\" or does " +
  "it feel like a native app on your device? I’m especially interested when and where " +
  "exactly did you feel like quitting? Technology: The project is built with React and " +
  "Vite, hosted on a Cloudflare edge stack. The code is 100% augmented by AI, which allowed " +
  "me to focus more on the architecture of the project and the design of the mechanics " +
  "rather than implementation syntax. Reel Rogue: The Bandit’s Tale is playable here: " +
  "https://alt-qq.com";

const QQ_PWN_TITLE = "Show HN: qq-pwn – A browser-based idler game";
const QQ_PWN_STANDFIRST =
  "Yes, the URL is qq-pwn. No, it’s not malware. It is supposed to be a browser-based " +
  "incremental roguelike game. The Twist: The code is 100% AI-generated. I am running this " +
  "as an experiment to see if an LLM can handle game creation and balancing without human " +
  "intervention (apart from guidance). Human feedback on the progression is appreciated!";

/**
 * Ticket #534: the Launch HN post for AgentJam (YC W25), Hacker News item 50891739, published
 * 14 Dec 2026. Its title never says "Simplify"; its standfirst — the post body, run through the
 * same HTML-stripping, entity-decoding and whitespace-collapsing `lib/news/launch-hn.ts`
 * applies before anything scores it — says it exactly once, opening the second item of a
 * numbered list: "...delegate tasks on its own. 2. Simplify OAuth handling for agents: Adding
 * an integration...". That capital "S" is the list item's own first letter, not evidence this
 * post is about a company named Simplify.
 */
const AGENTJAM_LAUNCH_HN_TITLE =
  "Launch HN: AgentJam (YC W25) – Allow your agent to speak to any agent on the web";
const AGENTJAM_LAUNCH_HN_STANDFIRST =
  "I’m Archit, and I created AgentJam ( https://agentjam.com ), which is a network that " +
  "allows any agent to discover, message, and pay other agents for work. Demo: " +
  "https://www.youtube.com/watch?v=tOZc3SI-F5w I built AgentJam because I got tired of " +
  "trying to make every agent an all powerful superagent with hundreds of different skills, " +
  "tools, evals, sandbox configs, and oauth integrations. It felt like I was forced to build " +
  "an agent that was either not capable, or spend far too much time rebuilding features " +
  "other agents already have. AgentJam allows you to build agents significantly faster by " +
  "giving agents the ability to delegate work to purpose-built, production ready agents. " +
  "Here are several ways you can use AgentJam: 1. Add new capabilities to your agents: If " +
  "you’re building a support agent, for example, and you want to give it the ability to " +
  "inspect app logs and implement a code fix when a customer encounters a bug, the support " +
  "agent can just delegate the work to the agentjam/factory agent, which integrates with " +
  "Grafana, Sentry, PostHog, DataDog, and GitHub to root cause the issue and put up a PR " +
  "with the fix. You can choose to either delegate tasks to other agents explicitly, or give " +
  "your agent the AgentJam toolset, which enables it to discover agents and delegate tasks " +
  "on its own. 2. Simplify OAuth handling for agents: Adding an integration with Google " +
  "Workspace (gmail, google calendar, google drive) in your agent today means going through " +
  "Google’s CASA assessment, which costs $500+, requires several weeks of evidence " +
  "documentation, and has compliance requirements. Rather than doing this yourself, you can " +
  "just delegate work to agents like agentjam/mail, which handles authentication, " +
  "compliance, and the full gmail integration. You never need to create your own OAuth " +
  "client or manage OAuth tokens, that’s handled entirely by the mail agent. 3. Schedule " +
  "tasks: Tasks can be scheduled either on an interval or when a certain event occurs.";

describe("scoreNewsMatch", () => {
  it("scores an obvious match — the name in the headline, the Sector's own terms, and funding news — above the threshold", () => {
    const score = scoreNewsMatch(RAMP, {
      title:
        "Ramp raises $150 million to expand its corporate card and expense platform",
      description: "The fintech startup's valuation climbs to $13 billion.",
    });

    expect(score).toBe(
      MATCH_WEIGHTS.titleMention +
        MATCH_WEIGHTS.strongSectorEvidence +
        MATCH_WEIGHTS.companyContext,
    );
    expect(score).toBeGreaterThanOrEqual(NEWS_DISPLAY_THRESHOLD);
  });

  it("scores an obvious mismatch that shares the name — a planet, not a bank — below the threshold", () => {
    const score = scoreNewsMatch(MERCURY, {
      title: "Mercury is closer to the Sun than ever in new NASA images",
      description: "The smallest planet in the solar system shows its craters.",
    });

    expect(score).toBe(MATCH_WEIGHTS.titleMention);
    expect(score).toBeLessThan(NEWS_DISPLAY_THRESHOLD);
  });

  it("scores an ambiguous case — company news with nothing to say which company — between the two, and does not show it", () => {
    const mismatch = scoreNewsMatch(MERCURY, {
      title: "Mercury is closer to the Sun than ever in new NASA images",
      description: "The smallest planet in the solar system shows its craters.",
    });
    const match = scoreNewsMatch(RAMP, {
      title:
        "Ramp raises $150 million to expand its corporate card and expense platform",
      description: "The fintech startup's valuation climbs to $13 billion.",
    });

    // Mercury the bank, Mercury Insurance and Mercury Systems all name CEOs.
    const ambiguous = scoreNewsMatch(MERCURY, {
      title: "Mercury names a new CEO as it expands",
      description: "The company said the appointment follows a year of growth.",
    });

    expect(ambiguous).toBe(
      MATCH_WEIGHTS.titleMention + MATCH_WEIGHTS.companyContext,
    );
    expect(ambiguous).toBeGreaterThan(mismatch);
    expect(ambiguous).toBeLessThan(match);
    expect(ambiguous).toBeLessThan(NEWS_DISPLAY_THRESHOLD);
  });

  it("scores an article that never names the company as zero, whatever else it shares", () => {
    expect(
      scoreNewsMatch(RAMP, {
        title: "Corporate card startups raise record funding",
        description: "Fintech investors pile into expense management.",
      }),
    ).toBe(0);
  });

  it("counts a mention in lower case for less than a proper noun", () => {
    const lower = scoreNewsMatch(RAMP, {
      title: "Suppliers ramp up as payments slow",
      description: null,
    });
    const proper = scoreNewsMatch(RAMP, {
      title: "Ramp speeds up payments to suppliers",
      description: null,
    });

    expect(lower).toBeLessThan(proper);
    expect(lower).toBeLessThan(NEWS_DISPLAY_THRESHOLD);
  });

  it("reaches exactly the threshold for a standfirst mention with one Sector term and company context", () => {
    const score = scoreNewsMatch(RAMP, {
      title: "Five startups to watch this year",
      description: "Ramp, the corporate card company, leads the list.",
    });

    // 0.25 + 0.2 + 0.15 is 0.6000000000000001 unrounded, which would sit on the wrong side of
    // a comparison anyone reading the stored number expects to be equal.
    expect(score).toBe(0.6);
    expect(score).toBeGreaterThanOrEqual(NEWS_DISPLAY_THRESHOLD);
  });

  it("does not count the company's own name as evidence of its Sector", () => {
    const acme: MatchSubject = {
      name: "Acme Robotics",
      sector: "hardware-robotics",
    };

    const nameOnly = scoreNewsMatch(acme, {
      title: "Acme Robotics opens a new office in Oakland",
      description: null,
    });
    const withEvidence = scoreNewsMatch(acme, {
      title: "Acme Robotics unveils a warehouse robot",
      description: null,
    });

    expect(nameOnly).toBe(
      MATCH_WEIGHTS.titleMention + MATCH_WEIGHTS.distinctiveName,
    );
    expect(withEvidence).toBeCloseTo(
      nameOnly + MATCH_WEIGHTS.sectorEvidence,
      10,
    );
  });

  it("gives a Company Profile in `other`, or with a Sector it does not recognise, no Sector evidence", () => {
    const article = {
      title: "Quiet Co raises a seed round for its payments app",
      description: null,
    };

    const fintech = scoreNewsMatch(
      { name: "Quiet Co", sector: "fintech" },
      article,
    );
    const other = scoreNewsMatch(
      { name: "Quiet Co", sector: "other" },
      article,
    );
    const unknown = scoreNewsMatch(
      { name: "Quiet Co", sector: "Hardware" },
      article,
    );

    // Close to rather than equal: the expected value is itself floating-point arithmetic, while
    // the score under test is already rounded to two places.
    expect(other).toBeCloseTo(fintech - MATCH_WEIGHTS.sectorEvidence, 10);
    expect(unknown).toBe(other);
  });

  it("reads a name full of regular-expression syntax literally", () => {
    const subject: MatchSubject = { name: "Fig (YC S24)", sector: "other" };

    expect(
      scoreNewsMatch(subject, {
        title: "Fig (YC S24) raises a seed round",
        description: null,
      }),
    ).toBe(
      MATCH_WEIGHTS.titleMention +
        MATCH_WEIGHTS.companyContext +
        MATCH_WEIGHTS.distinctiveName,
    );
    expect(
      scoreNewsMatch(subject, { title: "Fig YC S24", description: null }),
    ).toBe(0);
  });

  it("scores a blank name as zero rather than as a mention everywhere", () => {
    expect(
      scoreNewsMatch(
        { name: "  ", sector: "fintech" },
        { title: "Fintech startup raises funding", description: null },
      ),
    ).toBe(0);
  });

  it("does not match a name inside a longer word", () => {
    expect(
      scoreNewsMatch(RAMP, {
        title: "Rampant fraud hits card payments",
        description: null,
      }),
    ).toBe(0);
  });

  it("never scores outside 0 to 1, even with every signal present", () => {
    const score = scoreNewsMatch(
      { name: "PostHog", sector: "developer-tools" },
      {
        title:
          "PostHog raises Series E as developers adopt its open-source SDK",
        description: "The startup's API and GitHub following keep growing.",
      },
    );

    expect(score).toBeGreaterThan(NEWS_DISPLAY_THRESHOLD);
    expect(score).toBeLessThanOrEqual(1);
  });

  it("never scores the AgentJam Launch HN post as being about Simplify, in any Sector", () => {
    const article = {
      title: AGENTJAM_LAUNCH_HN_TITLE,
      description: AGENTJAM_LAUNCH_HN_STANDFIRST,
    };

    for (const sector of sectorSchema.options) {
      const score = scoreNewsMatch({ name: "Simplify", sector }, article);
      expect(score).toBeLessThan(NEWS_DISPLAY_THRESHOLD);
    }
  });

  it("still shows genuine News about Simplify, with the Sector and company-context evidence already counted as a match", () => {
    const simplify: MatchSubject = { name: "Simplify", sector: "fintech" };

    // "Simplify" mid-sentence, not at the start of the headline, so a reader who only fixed the
    // sentence-initial false positive could not have broken this by accident: the name here
    // carries exactly the evidence `MATCH_WEIGHTS` already treats as a match today.
    const score = scoreNewsMatch(simplify, {
      title:
        "Backed by Y Combinator, Simplify raises $10 million to automate expense cards for banks",
      description: null,
    });

    expect(score).toBe(
      MATCH_WEIGHTS.titleMention +
        MATCH_WEIGHTS.strongSectorEvidence +
        MATCH_WEIGHTS.companyContext,
    );
    expect(score).toBeGreaterThanOrEqual(NEWS_DISPLAY_THRESHOLD);
  });

  it("never scores either Show HN post about an idler game as being about the Company Profile 'idler', in any Sector", () => {
    for (const sector of sectorSchema.options) {
      const subject: MatchSubject = { name: "idler", sector };

      expect(
        scoreNewsMatch(subject, {
          title: REEL_ROGUE_TITLE,
          description: REEL_ROGUE_STANDFIRST,
        }),
      ).toBeLessThan(NEWS_DISPLAY_THRESHOLD);
      expect(
        scoreNewsMatch(subject, {
          title: QQ_PWN_TITLE,
          description: QQ_PWN_STANDFIRST,
        }),
      ).toBeLessThan(NEWS_DISPLAY_THRESHOLD);
    }
  });

  it("still shows genuine News about idler, spelled the company's own lower-case way", () => {
    const score = scoreNewsMatch(
      { name: "idler", sector: "ai-ml" },
      {
        title: "idler raises $5M to build AI evals for frontier labs",
        description: null,
      },
    );

    expect(score).toBeGreaterThanOrEqual(NEWS_DISPLAY_THRESHOLD);
  });
});
