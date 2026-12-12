import { inspirationsApi } from './api';
import { bestOfType, FIGMA_TOP_RATED_CARDS, TYPE_CANDIDATES } from './boxTypeCards';
import { EMPTY_FILTERS } from './filters';
import { LIST_STEP } from './listing';

/** The most word suggestions one answer carries: the box shows a handful; Enter opens the whole search. */
const SUGGESTIONS_MAX = LIST_STEP.showcase;
import { suggestQueries } from './search';
import type { BoxRow, BoxScope, SearchBoxOpen, SearchBoxWords, SearchSuggestion } from './searchBoxTypes';
export type { BoxScope, SearchBoxOpen, SearchBoxWords } from './searchBoxTypes';
export { BOX_LIMITS } from './searchBoxTypes';
import { BOX_LIMITS } from './searchBoxTypes';
import { findByName, squash } from './fuzzy';
import { isJourney } from './journeys';
import { searchWords, siteMatches, siteSearchSummary, type SiteTypeCount } from './siteMatch';
import { INDUSTRY_LABEL, pageTypeLabel, sectionTypeLabel } from './taxonomy';
import type { App, Flow, Industry, Platform, Screen } from './types';
import { serverLibrary } from './serverLibrary';

/**
 * The search box's data, worked out on the site's server — never in the browser: what the box shows when it opens
 * on a platform (`open`), and what the words typed find (`words`). The box gets these small answers only; the
 * library itself (every app, flow, page and section) is read here, server side, and never sent.
 *
 * One implementation of every rule the box used (findByName, siteSearchSummary, siteMatches, journeys…), moved
 * here as is, so what it shows and counts is unchanged.
 */
const platformsOf = (scope: BoxScope | null): Platform[] => (scope ? [scope] : ['ios', 'webapp', 'site']);

async function library() {
  const [apps, ratedApps, newestApps, flows, pages, sections, meta] = await Promise.all([
    serverLibrary.apps(),
    serverLibrary.apps('rating'),
    serverLibrary.apps('newest'),
    serverLibrary.flows(),
    serverLibrary.siteScreens('page'),
    serverLibrary.siteScreens('section'),
    inspirationsApi.getMeta(),
  ]);
  return { apps, ratedApps, newestApps, flows, pages, sections, meta };
}

const rowsOf = (list: Screen[], kind: 'page' | 'section', scopeHref: (type: string) => string): BoxRow[] => {
  const counts = new Map<string, number>();
  for (const s of list) {
    const t = kind === 'page' ? s.site?.pageType ?? 'other' : s.site?.sectionType ?? 'content';
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([t]) => kind === 'section' || t !== 'other')
    .sort((a, b) => b[1] - a[1])
    .map(([t, count]) => ({
      key: t,
      label: kind === 'page' ? (t === 'landing' ? 'Home' : pageTypeLabel(t).replace(/ Page$/, '')) : t === 'nav-menu' ? 'Menus' : sectionTypeLabel(t),
      count,
      href: scopeHref(t),
    }));
};

/** What the box shows when it opens on a platform. */
export async function searchBoxOpen(scope: BoxScope | null): Promise<SearchBoxOpen> {
  const { ratedApps, newestApps, flows, pages, sections, meta, apps } = await library();
  const on = platformsOf(scope);
  const inScope = (p: Platform) => !scope || on.includes(p);
  const visibleApps = ratedApps.filter((a) => a.platforms.some(inScope));
  const visibleFlows = flows.filter((f) => inScope(f.platform));
  const flowKindCounts: Record<string, number> = {};
  for (const f of visibleFlows) if (isJourney(f) && f.kind) flowKindCounts[f.kind] = (flowKindCounts[f.kind] ?? 0) + 1;
  const industries = meta.taxonomy.industries;
  const categories = industries
    .map((industry) => ({ value: industry, label: INDUSTRY_LABEL[industry as Industry] ?? industry, count: apps.filter((a) => a.industry === industry && (!scope || a.platforms.some(inScope))).length }))
    .filter((c) => c.count > 0 && c.value !== 'unsorted')
    .sort((a, b) => b.count - a.count);
  const isSites = scope === 'site';
  const sitePageRows = isSites ? rowsOf(pages, 'page', (t) => `/inspirations/sites?platform=web&type=${encodeURIComponent(t)}`) : [];
  const siteSectionRows = isSites ? rowsOf(sections, 'section', (t) => `/inspirations/sites?platform=web&tab=sections&type=${encodeURIComponent(t)}`) : [];
  const sitePageCards = sitePageRows.slice(0, BOX_LIMITS.cards).map((row) => {
    const ofType = pages.filter((p) => p.site?.pageType === row.key);
    const first = ofType[0];
    const second = ofType.find((p) => p.appId !== first?.appId) ?? ofType[1];
    return { ...row, shots: [first, second].filter((p): p is Screen => Boolean(p)) };
  }).filter((card) => card.shots.length > 0);
  // The screen-type cards (iOS, Web Apps): each type's two clearest screens, picked here from a wide curated set,
  // so the box gets 2 per type — never 120 of each.
  const typeShots: Record<string, { screens: Screen[]; total: number }> = {};
  if (!isSites) {
    await Promise.all(
      FIGMA_TOP_RATED_CARDS.map(async ([, type]) => {
        const page = await inspirationsApi.listScreens({ ...EMPTY_FILTERS, screenTypes: [type], platforms: scope ? [scope] : [] }, 0, 'curated', { limit: TYPE_CANDIDATES }).catch(() => null);
        if (page) typeShots[type] = { screens: bestOfType(type, page.items), total: page.total };
      }),
    );
  }
  return {
    scope,
    typeShots,
    topApps: newestApps.filter((a) => a.platforms.some(inScope)).slice(0, BOX_LIMITS.topApps),
    apps: visibleApps.slice(0, BOX_LIMITS.apps),
    appsTotal: visibleApps.length,
    categories,
    industries,
    flowKindCounts,
    previewFlows: visibleFlows.slice(0, BOX_LIMITS.flows),
    sitePageRows,
    siteSectionRows,
    sitePageCards,
  };
}

/** What the words typed find (on the platform picked in the box). */
export async function searchBoxWords(raw: string, scope: BoxScope | null, limit = SUGGESTIONS_MAX): Promise<SearchBoxWords> {
  const q = raw.trim();
  const { apps, pages, sections, meta } = await library();
  const suggestions = await suggestQueries(raw, limit, scope ? platformsOf(scope) : undefined);
  const lower = q.toLocaleLowerCase();
  const found = q ? findByName(apps, lower, (a) => a.name) : [];
  const namedApp = q ? apps.find((a) => squash(a.name) === squash(lower)) ?? (found.length === 1 ? found[0] : null) : null;
  const exactApp = q ? apps.find((a) => a.name.toLocaleLowerCase() === lower) ?? null : null;
  const industry = meta.taxonomy.industries.find((key) => key === lower || (INDUSTRY_LABEL[key as Industry] ?? key).toLocaleLowerCase() === lower) ?? null;
  const inCat = (p: Platform) => (industry ? apps.filter((a) => a.industry === industry && a.platforms.includes(p)).length : 0);
  const words = searchWords(q);
  const nameOf = (id: string) => apps.find((a) => a.id === id)?.name;
  const hits = (list: Screen[]) => (q ? list.filter((s) => siteMatches(s, words, nameOf(s.appId))).length : 0);
  return {
    q,
    scope,
    suggestions,
    exactApp,
    namedApp,
    industry,
    inCategory: { ios: inCat('ios'), webapp: inCat('webapp'), site: inCat('site') },
    site: q ? siteSearchSummary(q, pages, sections, apps) : null,
    siteSearch: { pages: hits(pages), sections: hits(sections) },
    namedSitePages: exactApp ? pages.filter((p) => p.appId === exactApp.id).length : 0,
  };
}
