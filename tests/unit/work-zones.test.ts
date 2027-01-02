import { describe, expect, it } from "vitest";
import { deliveriesFor, hoursOpen, perOpenHour } from "@/domains/network/zone";
import { nextChicago } from "@/lib/time";

describe("what a zone earns", () => {
  it("matches the founder's figures: 50 deliveries make $45 an hour, $100 needs 105", () => {
    const h = hoursOpen("10:00:00", "15:00");
    expect(h).toBe(5); expect(perOpenHour(50, 500, 2500, h)).toBe(4500); expect(perOpenHour(25, 500, 2500, h)).toBe(2000); expect(deliveriesFor(10000, 500, 2500, h)).toBe(105);
    expect(deliveriesFor(10000, 0, 2500, h)).toBeNull(); expect(perOpenHour(5, 500, 2500, 0)).toBe(0);
  });
});
describe("the next time the clock shows", () => {
  it("is today when it is still to come, tomorrow when it is over", () => {
    const now = new Date("2027-01-02T20:00:00Z");                                        // 2:00 PM in San Antonio
    expect(nextChicago("18:30", now)).toBe("2027-01-03T00:30:00.000Z"); expect(nextChicago("01:00", now)).toBe("2027-01-03T07:00:00.000Z");
    expect(() => nextChicago("25:00", now)).toThrow("choose a time"); expect(() => nextChicago("", now)).toThrow();
  });
  it("keeps the wall clock on the night the clocks change", () => { expect(nextChicago("09:00", new Date("2027-03-14T04:00:00Z"))).toBe("2027-03-14T14:00:00.000Z"); });
});
