/**
 * How every list on the site comes in, and how its numbers read — one place, so a page never loads or counts its
 * own way. Change a number here and every list follows.
 *
 * Batches (the first, and each one more as the visitor scrolls near the end):
 * - screens: any grid of screens — Screens, UI Elements, Patterns, App Store screenshots, an app's page, search
 *   results, a collection, a site's full pages and sections.
 * - flows: flow rows (each a strip of many screens) — the Flows page, search results, a collection, an app's page.
 * - cards: app, web app and site cards — Explore, the Web Apps and Sites lists, New this week.
 */
export const LIST_STEP: Readonly<{ screens: number; flows: number; cards: number; showcase: number }> = {
  screens: 12,
  flows: 4,
  cards: 8,
  /** A fixed set shown whole, never scrolled for more (the landing page's apps, a picker's batch, the logo grid). */
  showcase: 24,
};

/**
 * How far before the end of a list the next batch starts loading: just short of the bottom, so each scroll brings
 * one batch of the same size (12, 12, 12…) — a whole screen ahead chained two or three at once.
 */
export const LIST_AHEAD = '150px 0px';

/** A count exactly as it is, with thousands separated: 1,912 — never rounded ("1.9K"), so it always matches. */
export function formatCount(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** A count with its word, one or many: "1 screen", "1,912 screens". */
export function countOf(n: number, one: string, many = `${one}s`): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

/** The line under a list that isn't all shown yet: "Showing 12 of 1,912 screens". */
export function showingLine(shown: number, total: number, one: string, many = `${one}s`): string {
  return `Showing ${formatCount(Math.min(shown, total))} of ${countOf(total, one, many)}`;
}
