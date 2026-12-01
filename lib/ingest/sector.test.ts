import { afterEach, describe, expect, it, vi } from "vitest";

import { SECTOR_VALUES } from "../../db/profile-input";
import {
  describeSectorFallthrough,
  mapSector,
  sectorFromRawText,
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
      ["Payments", " payments ", "Crypto", "PAYMENTS"].map(outcomeFor),
    );

    expect(tally.unmapped).toEqual(
      new Map([
        ["payments", 3],
        ["crypto", 1],
      ]),
    );
    expect(describeSectorFallthrough(tally)).toEqual([
      "  sector fell through to other: payments (3), crypto (1)",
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
    const first = tallySectorFallthrough([outcomeFor("Payments")]);
    const second = tallySectorFallthrough([outcomeFor("Crypto")]);

    expect(first.unmapped).toEqual(new Map([["payments", 1]]));
    expect(second.unmapped).toEqual(new Map([["crypto", 1]]));
  });
});
