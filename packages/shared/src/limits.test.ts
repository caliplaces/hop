import { describe, expect, it } from "vitest";
import {
  PLUS_LAPSE_CHANGE_AT,
  PLUS_LAPSE_CHANGE_DATE,
  PLUS_LAPSE_DAYS,
  PLUS_LAPSE_DAYS_BEFORE_CHANGE,
} from "./limits";

describe("the change to the days after Hop+", () => {
  it("is written as the day it takes effect, from midnight UTC", () => {
    const day = new Date(PLUS_LAPSE_CHANGE_AT);
    expect(PLUS_LAPSE_CHANGE_AT % (24 * 60 * 60 * 1000)).toBe(0);
    expect(
      day.toLocaleDateString("en-GB", {
        day: "numeric",
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      }),
    ).toBe(PLUS_LAPSE_CHANGE_DATE);
  });

  it("only ever shortens the days, so Hop+ that ended before it keeps more", () => {
    expect(PLUS_LAPSE_DAYS).toBeLessThan(PLUS_LAPSE_DAYS_BEFORE_CHANGE);
  });
});
