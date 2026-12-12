import type { SiteTypeCount } from './siteMatch';
import type { App, Flow, Screen } from './types';

/**
 * The search box's and the search suggestions' shapes — what the backend answers (its guide module works them out
 * from the library it holds) and what the box draws. The backend keeps an exact copy of this file (a test checks).
 */
export type SearchSuggestion = {
  label: string;
  hint: string;
  href: string;
  iconSrc?: string;
  /** What it is, for its icon when it has no logo: the search box's own section icons (Screens, UI Elements, Categories). */
  kind?: 'screens' | 'elements' | 'categories';
};

export type BoxScope = 'ios' | 'webapp' | 'site';

/** How many of each the box shows. */
export const BOX_LIMITS = { topApps: 7, apps: 24, flows: 12, cards: 7 } as const;

export type BoxRow = { key: string; label: string; count: number; href: string };

export type SearchBoxOpen = {
  scope: BoxScope | null;
  /** The newest apps on the platform (the Top rated tab's icon row). */
  topApps: App[];
  /** The Apps tab: the best rated first, the first ones, and how many there are in all. */
  apps: App[];
  appsTotal: number;
  /** Categories with how many apps each on the platform, busiest first. */
  categories: { value: string; label: string; count: number }[];
  industries: string[];
  /** Flows (not section titles) per standard kind, on the platform. */
  flowKindCounts: Record<string, number>;
  /** The first flows on the platform (the Top rated tab's flow row). */
  previewFlows: Flow[];
  /** Sites: page types and section types with how many each, and the page-type cards (two real pages each). */
  sitePageRows: BoxRow[];
  siteSectionRows: BoxRow[];
  sitePageCards: (BoxRow & { shots: Screen[] })[];
  /** The screen-type cards (iOS, Web Apps): each type's two clearest screens and how many it has (boxTypeCards.ts). */
  typeShots?: Partial<Record<string, { screens: Screen[]; total: number }>>;
};

export type SearchBoxWords = {
  q: string;
  scope: BoxScope | null;
  suggestions: SearchSuggestion[];
  /** The app the words name exactly (Enter opens it) — and the one they find (as written, or the only one). */
  exactApp: App | null;
  namedApp: App | null;
  /** The category the words name, with how many apps it has on each platform. */
  industry: string | null;
  inCategory: Record<'ios' | 'webapp' | 'site', number>;
  /** What the words find on Sites (as the Sites list counts it). */
  site: { sites: { app: App; pages: number }[]; pages: number; sections: number; typed: SiteTypeCount | null } | null;
  /** The Sites list for these words: its pages and sections (as SitesView matches them). */
  siteSearch: { pages: number; sections: number };
  /** The exact-named app's pages on Sites. */
  namedSitePages: number;
};
