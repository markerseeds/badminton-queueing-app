import { describe, expect, it } from "vitest";
import { formatLegalDate, LEGAL } from "../../app/lib/legal";

// The values the terms, privacy policy and refund policy are built from. Those
// pages are public, and Paddle reviews them before it approves a live account:
// they must name the seller and give a way to reach them, and none of them may
// still be a placeholder. Published on 2026-12-01 with the owner's details.
describe("LEGAL", () => {
  it("is published, not a draft", () => {
    expect(LEGAL.draft).toBe(false);
  });

  // The draft used bracketed placeholders, e.g. "[contact email address]".
  it("holds no placeholder", () => {
    for (const [key, value] of Object.entries(LEGAL)) {
      expect(String(value), key).not.toMatch(/[[\]]/);
      expect(String(value).trim(), key).not.toBe("");
    }
  });

  it("names the seller and an address that reaches them", () => {
    expect(LEGAL.sellerName.length).toBeGreaterThan(0);
    expect(LEGAL.contactEmail).toMatch(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);
  });

  it("gives a whole number of days to ask for a refund", () => {
    expect(Number.isInteger(LEGAL.refundDays)).toBe(true);
    expect(LEGAL.refundDays).toBeGreaterThan(0);
  });

  it("dates the pages with a real day", () => {
    expect(LEGAL.lastUpdated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number.isNaN(Date.parse(LEGAL.lastUpdated))).toBe(false);
  });
});

// The pages are prerendered, so the date can't follow the reader's locale the
// way the rest of the app's dates do: one fixed, unambiguous form, the same in
// every timezone the build might run in.
describe("formatLegalDate", () => {
  it("writes the day out in full", () => {
    expect(formatLegalDate("2026-12-01")).toBe("1 December 2026");
    expect(formatLegalDate("2027-01-31")).toBe("31 January 2027");
  });
});
