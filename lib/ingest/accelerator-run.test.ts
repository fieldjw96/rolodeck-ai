// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { ArchiveReport, IngestReport } from "../../db/ingest";
import { readAcceleratorFixture } from "../testing/fixtures";
import { summariseAcceleratorSource } from "./accelerator-run";
import { parseAngelPadPortfolio } from "./angelpad";

const report = (over: Partial<IngestReport> = {}): IngestReport => ({
  inserted: 0,
  updated: 0,
  rejected: 0,
  rejections: [],
  ...over,
});

/** A run that archived nothing, which is what most runs of a Source do. */
const NOTHING_ARCHIVED: ArchiveReport = { companies: 0, profiles: 0 };

describe("summariseAcceleratorSource", () => {
  it("names the field every rejection stopped on", () => {
    const summary = summariseAcceleratorSource(
      "south-park-commons",
      [{ field: "sector", reason: "no industry stated", raw: null }],
      { unmapped: new Map(), absent: 0 },
      report({
        inserted: 1,
        rejections: [
          { field: "provenance.website", reason: "must be null", raw: null },
        ],
      }),
      NOTHING_ARCHIVED,
    );

    expect(summary).toContain(
      "south-park-commons: wrote 1 new Profiles and updated 0.",
    );
    expect(summary).toContain("rejected on sector: no industry stated");
    expect(summary).toContain("rejected on provenance.website: must be null");
  });

  it("prints the fallthrough lines under that Source's own counts", () => {
    const summary = summariseAcceleratorSource(
      "angelpad",
      [],
      { unmapped: new Map([["mobile", 3]]), absent: 1 },
      report({ inserted: 5 }),
      NOTHING_ARCHIVED,
    );

    const lines = summary.split("\n");

    expect(lines[0]).toBe("angelpad: wrote 5 new Profiles and updated 0.");
    expect(lines[1]).toBe("  sector fell through to other: mobile (3)");
    expect(lines[2]).toBe("  1 Profile stated no sector and were given other.");
  });

  it("prints nothing extra for a Source with no fallthrough at all", () => {
    const summary = summariseAcceleratorSource(
      "south-park-commons",
      [],
      { unmapped: new Map(), absent: 0 },
      report({ inserted: 10 }),
      NOTHING_ARCHIVED,
    );

    expect(summary).toBe(
      "south-park-commons: wrote 10 new Profiles and updated 0.",
    );
  });

  it("never sums one Source's fallthrough into another's lines", () => {
    const first = summariseAcceleratorSource(
      "south-park-commons",
      [],
      { unmapped: new Map([["crypto", 12]]), absent: 0 },
      report({ inserted: 169 }),
      NOTHING_ARCHIVED,
    );
    const second = summariseAcceleratorSource(
      "angelpad",
      [],
      { unmapped: new Map([["mobile", 3]]), absent: 1 },
      report({ inserted: 37 }),
      NOTHING_ARCHIVED,
    );

    expect(first).toContain("crypto (12)");
    expect(first).not.toContain("mobile");
    expect(second).toContain("mobile (3)");
    expect(second).not.toContain("crypto");
  });

  it("names a real Source's own fellthrough labels, against AngelPad's committed capture", async () => {
    const fixture = await readAcceleratorFixture("angelpad-portfolio");
    const batch = parseAngelPadPortfolio(fixture.html, fixture.capture);

    const summary = summariseAcceleratorSource(
      "angelpad",
      batch.rejections,
      batch.fallthrough,
      report({ inserted: batch.profiles.length }),
      NOTHING_ARCHIVED,
    );

    expect(summary).toContain("sector fell through to other: mobile (3)");
  });

  it("names a status rejection by company and stated status, against AngelPad's committed capture", async () => {
    const fixture = await readAcceleratorFixture("angelpad-portfolio");
    const batch = parseAngelPadPortfolio(fixture.html, fixture.capture);

    const summary = summariseAcceleratorSource(
      "angelpad",
      batch.rejections,
      batch.fallthrough,
      report({ inserted: batch.profiles.length }),
      NOTHING_ARCHIVED,
    );

    const statusRejection = batch.rejections.find(
      (rejection) => rejection.field === "status",
    );
    expect(statusRejection).toBeDefined();
    expect(summary).toContain(`rejected on status: ${statusRejection?.reason}`);
  });
});
