import { readFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { SECTOR_VALUES, type Sector } from "../../db/profile-input";
import {
  describeSectorFallthrough,
  mapSector,
  sectorFromRawText,
  sectorFromTags,
  tallySectorFallthrough,
  type SectorRecordOutcome,
} from "./sector";

type LogLine = { event: string; raw: string; [key: string]: unknown };

function loggedLine(logSpy: ReturnType<typeof vi.spyOn>, at = 0): LogLine {
  return JSON.parse(logSpy.mock.calls[at]![0] as string) as LogLine;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sectorFromRawText", () => {
  it.each([
    ["Artificial Intelligence", "ai-ml"],
    ["Banking as a Service", "fintech"],
    ["Robotics", "hardware-robotics"],
    ["HR Technology", "vertical-saas"],
    ["Retailing", "consumer-marketplace"],
    ["Enterprise", "saas-enterprise"],
    ["Consumer", "consumer-marketplace"],
    ["Healthcare & Bio", "health-bio"],
    ["Infrastructure", "data-infrastructure"],
    ["Frontier AI", "ai-ml"],
    ["Dev Tools", "developer-tools"],
    ["Data", "data-infrastructure"],
    ["Health", "health-bio"],
    ["Ads", "saas-enterprise"],
    ["Mobility", "hardware-robotics"],
    ["AI Applications", "ai-ml"],
    ["AI Infrastructure", "ai-ml"],
    ["B2B", "saas-enterprise"],
    ["Biotech", "health-bio"],
  ] as const)("maps %s onto %s", (raw, sector) => {
    expect(sectorFromRawText(raw)).toBe(sector);
  });

  it("maps Mobile to other: it names a platform, not an industry", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(sectorFromRawText("Mobile")).toBe("other");

    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("matches case- and whitespace-insensitively", () => {
    expect(sectorFromRawText("  fintech  ")).toBe("fintech");
    expect(sectorFromRawText("FINTECH")).toBe("fintech");
  });

  it("only ever returns one of the twelve controlled values", () => {
    for (const raw of [
      "Artificial Intelligence",
      "Underwater Basket Weaving",
    ]) {
      expect(SECTOR_VALUES).toContain(sectorFromRawText(raw));
    }
  });

  it("falls back to other for text the lookup table does not cover", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(sectorFromRawText("Underwater Basket Weaving")).toBe("other");

    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("maps the explicit Nonprofit entry to other too", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(sectorFromRawText("Nonprofit")).toBe("other");

    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("logs a structured line carrying the raw text whenever a value lands on other", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    sectorFromRawText("Underwater Basket Weaving");

    const line = loggedLine(logSpy);

    expect(line.event).toBe("sector_mapped_to_other");
    expect(line.raw).toBe("Underwater Basket Weaving");
  });

  it("does not log when a raw value maps onto a real sector", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    sectorFromRawText("Fintech");

    expect(logSpy).not.toHaveBeenCalled();
  });

  it("maps Deep Tech to other deliberately, same as Nonprofit (Ticket #401)", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(sectorFromRawText("Deep Tech")).toBe("other");

    // `sectorFromRawText` logs whenever a value lands on other, deliberate mapping or not —
    // `mapSector`'s `fellThrough` is what tells the two apart for a caller that needs to.
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it("does not report Deep Tech as an unmapped fallthrough (Ticket #401)", () => {
    expect(mapSector("Deep Tech").fellThrough).toBe(false);
  });

  it("maps Crypto to other deliberately", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(sectorFromRawText("Crypto")).toBe("other");

    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = loggedLine(logSpy);
    expect(line.raw).toBe("Crypto");
  });
});

describe("mapSector", () => {
  it("does not log, unlike sectorFromRawText", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    mapSector("Underwater Basket Weaving");

    expect(logSpy).not.toHaveBeenCalled();
  });

  it("says a mapped label did not fall through", () => {
    expect(mapSector("Fintech")).toEqual({
      sector: "fintech",
      fellThrough: false,
    });
  });

  it("says a label the table does not cover fell through", () => {
    expect(mapSector("Underwater Basket Weaving")).toEqual({
      sector: "other",
      fellThrough: true,
    });
  });

  it("says nonprofit did not fall through, even though it lands on other", () => {
    expect(mapSector("Nonprofit")).toEqual({
      sector: "other",
      fellThrough: false,
    });
  });
});

describe("tallySectorFallthrough and describeSectorFallthrough", () => {
  const outcomeFor = (raw: string): SectorRecordOutcome =>
    mapSector(raw).fellThrough
      ? { kind: "fellThrough", raw }
      : { kind: "mapped" };

  it("orders unmapped labels by count, highest first, then alphabetically", () => {
    const tally = tallySectorFallthrough(
      ["Logistics", " logistics ", "Crypto", "LOGISTICS"].map(outcomeFor),
    );

    expect(tally.unmapped).toEqual(
      new Map([
        ["logistics", 3],
        ["crypto", 1],
      ]),
    );
    expect(describeSectorFallthrough(tally)).toEqual([
      "  sector fell through to other: logistics (3), crypto (1)",
    ]);
  });

  it("breaks a tie in count alphabetically", () => {
    const tally = tallySectorFallthrough(["Zeta", "Alpha"].map(outcomeFor));

    expect(describeSectorFallthrough(tally)).toEqual([
      "  sector fell through to other: alpha (1), zeta (1)",
    ]);
  });

  it("does not count nonprofit or a mapped value like Artificial Intelligence", () => {
    const tally = tallySectorFallthrough(
      ["nonprofit", "Artificial Intelligence"].map(outcomeFor),
    );

    expect(tally.unmapped.size).toBe(0);
    expect(describeSectorFallthrough(tally)).toEqual([]);
  });

  it("does not count a record the parse rejected: no outcome is ever recorded for one", () => {
    const tally = tallySectorFallthrough([]);

    expect(tally).toEqual({ unmapped: new Map(), absent: 0 });
    expect(describeSectorFallthrough(tally)).toEqual([]);
  });

  it("gives an empty array for an empty tally", () => {
    expect(
      describeSectorFallthrough({ unmapped: new Map(), absent: 0 }),
    ).toEqual([]);
  });

  it.each([
    [1, "1 Profile stated no sector and were given other."],
    [2, "2 Profiles stated no sector and were given other."],
  ])("describes %i absent Profile(s)", (absent, line) => {
    expect(describeSectorFallthrough({ unmapped: new Map(), absent })).toEqual([
      `  ${line}`,
    ]);
  });

  it("never shares a tally across two calls", () => {
    const first = tallySectorFallthrough([outcomeFor("Logistics")]);
    const second = tallySectorFallthrough([outcomeFor("Crypto")]);

    expect(first.unmapped).toEqual(new Map([["logistics", 1]]));
    expect(second.unmapped).toEqual(new Map([["crypto", 1]]));
  });
});

describe("sectorFromTags", () => {
  it("rule 1: drops blank tags; with none left, returns other with outcome absent", () => {
    expect(sectorFromTags([])).toEqual({
      sector: "other",
      outcome: { kind: "absent" },
    });
    expect(sectorFromTags(["  ", "   "])).toEqual({
      sector: "other",
      outcome: { kind: "absent" },
    });
  });

  it("rule 2: returns the Sector of the first tag mapSector maps onto a real Sector", () => {
    expect(sectorFromTags(["Hard Tech", "Fintech"])).toEqual({
      sector: "fintech",
      outcome: { kind: "mapped" },
    });
  });

  it("rule 3: otherwise returns other, outcome mapped, for a tag the table maps to other on purpose", () => {
    expect(sectorFromTags(["Nonprofit", "Hard Tech"])).toEqual({
      sector: "other",
      outcome: { kind: "mapped" },
    });
    expect(sectorFromTags(["Nonprofit", "Education"])).toEqual({
      sector: "vertical-saas",
      outcome: { kind: "mapped" },
    });
  });

  it("rule 4: otherwise falls through on the first tag, logging it with every tag", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(sectorFromTags(["Crypto", "Hard Tech"])).toEqual({
      sector: "other",
      outcome: { kind: "fellThrough", raw: "Crypto" },
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = loggedLine(logSpy);
    expect(line.event).toBe("sector_mapped_to_other");
    expect(line.raw).toBe("Crypto");
    expect(line.tags).toEqual(["Crypto", "Hard Tech"]);
  });

  it("does not log when a tag maps, even when an earlier one did not", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    sectorFromTags(["Hard Tech", "Fintech"]);

    expect(logSpy).not.toHaveBeenCalled();
  });

  it("trims and drops blanks before applying any rule", () => {
    expect(sectorFromTags(["  ", "Fintech", "  "])).toEqual({
      sector: "fintech",
      outcome: { kind: "mapped" },
    });
  });
});

type FallthroughEntry = { readonly label: string; readonly count: number };

const FALLTHROUGH_FIXTURE_PATH = path.join(
  process.cwd(),
  "db",
  "fixtures",
  "yc-sector-fallthrough.json",
);

async function readFallthroughFixture(): Promise<FallthroughEntry[]> {
  const text = await readFile(FALLTHROUGH_FIXTURE_PATH, "utf8");
  return JSON.parse(text) as FallthroughEntry[];
}

describe("the 63 new lines, each from the evidence fixture", () => {
  // [label, Sector, count from db/fixtures/yc-sector-fallthrough.json]
  const NEW_LINES: ReadonlyArray<readonly [string, Sector, number]> = [
    ["generative ai", "ai-ml", 437],
    ["ai", "ai-ml", 216],
    ["aiops", "ai-ml", 159],
    ["reinforcement learning", "ai-ml", 135],
    ["deep learning", "ai-ml", 93],
    ["computer vision", "ai-ml", 41],
    ["swarm ai", "ai-ml", 13],
    ["api", "developer-tools", 23],
    ["devops", "developer-tools", 16],
    ["analytics", "data-infrastructure", 110],
    ["cloud computing", "data-infrastructure", 32],
    ["data engineering", "data-infrastructure", 12],
    ["sales", "saas-enterprise", 81],
    ["customer success", "saas-enterprise", 36],
    ["robotic process automation", "saas-enterprise", 24],
    ["advertising", "saas-enterprise", 17],
    ["finance", "fintech", 51],
    ["payments", "fintech", 25],
    ["insurance", "fintech", 20],
    ["consumer health services", "health-bio", 149],
    ["ai-powered drug discovery", "health-bio", 93],
    ["biotech", "health-bio", 65],
    ["mental health tech", "health-bio", 59],
    ["medical devices", "health-bio", 35],
    ["synthetic biology", "health-bio", 25],
    ["digital health", "health-bio", 24],
    ["gene therapy", "health-bio", 19],
    ["anti-aging", "health-bio", 14],
    ["devsecops", "security", 32],
    ["cybersecurity", "security", 20],
    ["privacy", "security", 13],
    ["hardware", "hardware-robotics", 219],
    ["space exploration", "hardware-robotics", 39],
    ["autonomous trucking", "hardware-robotics", 21],
    ["food service robots & machines", "hardware-robotics", 18],
    ["airplanes", "hardware-robotics", 16],
    ["autonomous delivery", "hardware-robotics", 13],
    ["iot", "hardware-robotics", 12],
    ["drones", "hardware-robotics", 11],
    ["satellites", "hardware-robotics", 10],
    ["energy storage", "climate-energy", 40],
    ["energy", "climate-energy", 32],
    ["hydrogen energy", "climate-energy", 30],
    ["solar power", "climate-energy", 28],
    ["carbon capture and removal", "climate-energy", 12],
    ["gaming", "consumer-marketplace", 73],
    ["grocery", "consumer-marketplace", 33],
    ["social", "consumer-marketplace", 23],
    ["travel", "consumer-marketplace", 19],
    ["beauty", "consumer-marketplace", 14],
    ["delivery", "consumer-marketplace", 13],
    ["entertainment", "consumer-marketplace", 13],
    ["music", "consumer-marketplace", 13],
    ["ai-enhanced learning", "vertical-saas", 71],
    ["construction", "vertical-saas", 61],
    ["govtech", "vertical-saas", 59],
    ["real estate", "vertical-saas", 43],
    ["recruiting", "vertical-saas", 19],
    ["elearning", "vertical-saas", 15],
    ["human resources", "vertical-saas", 15],
    ["warehouse management tech", "vertical-saas", 17],
    ["proptech", "vertical-saas", 14],
    ["restaurant tech", "vertical-saas", 11],
  ];

  it("lists exactly 63 lines", () => {
    expect(NEW_LINES).toHaveLength(63);
  });

  it.each(NEW_LINES)(
    'maps "%s" onto %s (%i YC page-visits fell through, Nov 2026)',
    async (label, sector, count) => {
      expect(mapSector(label)).toEqual({ sector, fellThrough: false });

      const fixture = await readFallthroughFixture();
      expect(fixture).toContainEqual({ label, count });
    },
  );
});

describe("evidence guard", () => {
  it("maps at least 63 of the fixture's 88 labels, covering at least 3,116 of its 4,684 counted page-visits", async () => {
    const fixture = await readFallthroughFixture();

    expect(fixture).toHaveLength(88);
    expect(fixture.reduce((sum, entry) => sum + entry.count, 0)).toBe(4684);

    const mapped = fixture.filter(
      (entry) => mapSector(entry.label).sector !== "other",
    );

    expect(mapped.length).toBeGreaterThanOrEqual(63);
    expect(
      mapped.reduce((sum, entry) => sum + entry.count, 0),
    ).toBeGreaterThanOrEqual(3116);
  });
});
