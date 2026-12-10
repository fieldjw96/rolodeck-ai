import { describe, expect, it } from "vitest";

import { ROW_DESCRIPTION_LIMIT, truncatedDescription } from "./row-description";

describe("truncating a row's description", () => {
  it("leaves one that fits alone, so a short description has nothing to expand", () => {
    expect(truncatedDescription("Acme builds robots.")).toBeNull();
    expect(truncatedDescription("x".repeat(ROW_DESCRIPTION_LIMIT))).toBeNull();
  });

  it("cuts at a word boundary and ends in an ellipsis", () => {
    const truncated = truncatedDescription(`${"word ".repeat(80)}tail`);

    expect(truncated).not.toBeNull();
    expect(truncated!.endsWith("…")).toBe(true);
    expect(truncated!).toMatch(/word…$/);
    expect(truncated!.length).toBeLessThanOrEqual(ROW_DESCRIPTION_LIMIT + 1);
  });

  it("cuts a single unbroken word rather than showing the whole of it", () => {
    const truncated = truncatedDescription(
      "x".repeat(ROW_DESCRIPTION_LIMIT * 2),
    );

    expect(truncated).toBe(`${"x".repeat(ROW_DESCRIPTION_LIMIT)}…`);
  });
});
