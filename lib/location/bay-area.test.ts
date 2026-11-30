import { describe, expect, it } from "vitest";

import {
  AREA_VALUES,
  BAY_AREA,
  citiesInArea,
  eventCitiesOf,
  isBayArea,
  isOnlineEventLocation,
} from "./bay-area";

describe("the area vocabulary", () => {
  it("offers the Bay Area and nothing else", () => {
    expect(AREA_VALUES).toEqual([BAY_AREA]);
    expect(BAY_AREA).toBe("Bay Area");
  });
});

describe("citiesInArea", () => {
  it("lists the cities isBayArea accepts for the Bay Area", () => {
    const cities = citiesInArea(BAY_AREA);

    expect(cities).toContain("san francisco");
    expect(cities.every((city) => isBayArea(`${city}, CA`))).toBe(true);
  });

  it("lists nothing for a User who has stated no area", () => {
    expect(citiesInArea(null)).toEqual([]);
  });

  it("lists cities for every area in the vocabulary, so a new one cannot be forgotten here", () => {
    for (const area of AREA_VALUES) {
      expect(citiesInArea(area).length).toBeGreaterThan(0);
    }
  });
});

describe("isBayArea", () => {
  it("accepts a Bay Area city", () => {
    expect(isBayArea("San Francisco, CA")).toBe(true);
  });

  it("rejects a non-Bay-Area Californian city", () => {
    // The Ticket's own example: passes the EDGAR CALIFORNIA filter and is not the Bay Area.
    expect(isBayArea("Los Angeles, CA")).toBe(false);
  });

  it("answers false for a null location rather than throwing", () => {
    expect(isBayArea(null)).toBe(false);
  });

  it("is case-insensitive", () => {
    expect(isBayArea("san francisco, CA")).toBe(true);
  });

  it("answers false for a bare state with no city stated", () => {
    expect(isBayArea("CA")).toBe(false);
  });

  it("reads a bare, comma-less location as the city, the way YC and South Park Commons state it", () => {
    expect(isBayArea("San Francisco")).toBe(true);
  });

  it("rejects a bare non-Bay-Area city, and the page's own not-a-place bucket", () => {
    expect(isBayArea("New York")).toBe(false);
    expect(isBayArea("Other")).toBe(false);
  });

  it("rejects a city stated with its country rather than its state", () => {
    expect(isBayArea("Bengaluru, India")).toBe(false);
  });
});

describe("eventCitiesOf", () => {
  it("reads a bare string with no comma as the one field", () => {
    expect(eventCitiesOf("San Francisco")).toEqual(["san francisco"]);
  });

  it("reads every comma-separated field, in order", () => {
    expect(eventCitiesOf("Exploratorium, San Francisco")).toEqual([
      "exploratorium",
      "san francisco",
    ]);
  });

  it("trims and case-folds every field", () => {
    expect(eventCitiesOf("  Palo Alto , CA")).toEqual(["palo alto", "ca"]);
  });

  it("drops empty fields", () => {
    expect(eventCitiesOf("a,,b")).toEqual(["a", "b"]);
  });
});

describe("isOnlineEventLocation", () => {
  it("is true for the bare constant, trimmed", () => {
    expect(isOnlineEventLocation("Online")).toBe(true);
    expect(isOnlineEventLocation(" online ")).toBe(true);
  });

  it("is false for a location that merely mentions Online", () => {
    expect(isOnlineEventLocation("Online Summit, London")).toBe(false);
  });
});
