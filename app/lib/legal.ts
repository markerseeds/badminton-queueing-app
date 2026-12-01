// Everything the legal pages need that only the owner can supply, in one place.
//
// Paddle reviews a seller's site before it will take payments for it: the
// terms must name the seller (a business or a sole proprietor) and carry
// Paddle's merchant-of-record clause, and terms, privacy policy and refund
// policy must all be reachable from the site's navigation. The owner confirmed
// these details on 2026-12-01; tests/lib/legal.test.ts keeps a placeholder
// from creeping back in. Setting `draft` to true again brings back the
// "Draft for review" banner and highlights these values on the pages, for the
// next time the wording is reworked before a review.

export const LEGAL = {
  draft: false,
  // The business name on the Paddle account, which Paddle checks the terms
  // against.
  sellerName: "East Konbini",
  contactEmail: "mark.see86@gmail.com",
  // As it reads in "governed by the laws of …".
  country: "the Philippines",
  // Paddle handles refunds as the merchant of record; this is the window the
  // seller commits to on top of the buyer's statutory rights. Every page that
  // states it reads it from here, so the pages can't disagree.
  refundDays: 14,
  // ISO date; shown through formatLegalDate. Change it whenever the wording of
  // any of the three pages changes.
  lastUpdated: "2026-12-01",
} as const;

// The pages are prerendered, so the date can't follow the reader's locale the
// way the rest of the app's dates do. One fixed, unambiguous form instead —
// "1 December 2026" — read in UTC, so the day can't shift with the timezone
// of the machine that builds the site.
export function formatLegalDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}
