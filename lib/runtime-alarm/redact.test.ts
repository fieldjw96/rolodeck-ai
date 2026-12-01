import { describe, expect, it } from "vitest";

import { redactMessage, stripQuery } from "./redact";

describe("redactMessage", () => {
  it("replaces an email-shaped substring with [email]", () => {
    expect(redactMessage("sign-in failed for jane.doe@example.com")).toBe(
      "sign-in failed for [email]",
    );
  });

  it("replaces a UUID with [id]", () => {
    expect(
      redactMessage(
        "no profile row for user 3fa85f64-5717-4562-b3fc-2c963f66afa6",
      ),
    ).toBe("no profile row for user [id]");
  });

  it("redacts both in the same message", () => {
    expect(
      redactMessage(
        "jane.doe@example.com (3fa85f64-5717-4562-b3fc-2c963f66afa6) has no row",
      ),
    ).toBe("[email] ([id]) has no row");
  });

  it("leaves a message with neither untouched", () => {
    expect(redactMessage("database unreachable")).toBe("database unreachable");
  });
});

describe("stripQuery", () => {
  it("removes a query string, including a ?code= callback value", () => {
    expect(stripQuery("/auth/callback?code=abc123&state=xyz")).toBe(
      "/auth/callback",
    );
  });

  it("leaves a path with no query string untouched", () => {
    expect(stripQuery("/api/profiles")).toBe("/api/profiles");
  });
});
