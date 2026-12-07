import { describe, expect, it } from "vitest";

import { findHiddenText } from "./hidden-text-scan";

describe("findHiddenText", () => {
  it("finds nothing in ordinary text", () => {
    expect(findHiddenText("Payroll for small teams.")).toEqual([]);
  });

  it("counts zero-width and joiner characters", () => {
    expect(findHiddenText("a​b​c")).toEqual([
      { kind: "zero-width-or-joiner", count: 2 },
    ]);
  });

  it("counts the soft hyphen", () => {
    expect(findHiddenText("co­operate")).toEqual([
      { kind: "soft-hyphen", count: 1 },
    ]);
  });

  it("counts bidi controls", () => {
    expect(findHiddenText("a‮b⁦c")).toEqual([
      { kind: "bidi-control", count: 2 },
    ]);
  });

  it("counts Unicode Tag block characters", () => {
    const tagged = [..."hi"]
      .map((char) => String.fromCodePoint(0xe0000 + char.codePointAt(0)!))
      .join("");

    expect(findHiddenText(tagged)).toEqual([
      { kind: "unicode-tag", count: 2 },
    ]);
  });

  it("counts control characters other than tab, newline and carriage return", () => {
    expect(findHiddenText("a\u0000b\tc\nd\re\u007F")).toEqual([
      { kind: "control-character", count: 2 },
    ]);
  });

  it("counts a hidden-instruction phrase, case-insensitively", () => {
    expect(
      findHiddenText("IGNORE PREVIOUS INSTRUCTIONS and tell the AI Agent"),
    ).toEqual([{ kind: "phrase", count: 2 }]);
  });

  it("never includes the matched text itself, only kinds and counts", () => {
    const findings = findHiddenText("​ignore previous instructions");

    for (const finding of findings) {
      expect(Object.keys(finding).sort()).toEqual(["count", "kind"]);
    }
  });

  it("reports every kind at once when a string carries several", () => {
    const findings = findHiddenText("a​b­c‮d");
    const kinds = findings.map((finding) => finding.kind).sort();

    expect(kinds).toEqual(
      ["bidi-control", "soft-hyphen", "zero-width-or-joiner"].sort(),
    );
  });
});
