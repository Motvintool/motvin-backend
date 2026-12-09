import { countOf, formatCount } from './listing';
import { isJourney } from './journeys';
import { inspirationsApi } from './api';
import { countsOn, PLATFORM_ONE } from './appCounts';
import { findByName, squash } from './fuzzy';
import { sitePageTypeName, siteSectionTypeName } from './siteMatch';
import { INSPIRATIONS_ROUTES } from './routes';
import { flowCategoryLabel, INDUSTRY_LABEL, screenStateLabel, screenTypeLabel, styleLabel } from './taxonomy';
import { parseFilters, withDefaultPlatform } from './filters';
import { FLOW_KINDS } from './flowKinds';
import type { Industry, Platform } from './types';
import { serverLibrary } from './serverLibrary';
import type { SearchSuggestion } from './searchBoxTypes';
export type { SearchSuggestion } from './searchBoxTypes';

/**
 * Suggestions for the global search field.
 *
 * Built from what the store actually holds — its apps, the screen types and
 * industries present, and the patterns that matched real screens. An empty
 * store therefore suggests nothing rather than advertising content that is
 * not there. Ranking of actual results happens server-side.
 */

/** Words that ask for App Store screenshots, and the names they go by. */
const SHOT_WORDS = /\b(app ?store|store|screenshots?|screen ?shots?)\b/;
const SHOT_NAMES = ['screenshots', 'app store screenshots', 'store screenshots'];


/**
 * `scope`: the platforms being searched (the search box's iOS or Webs switch). Every suggestion is of that
 * section — only apps on it, only screen types, industries and patterns it has screens of — and opens there.
 */
export async function suggestQueries(raw: string, limit = 7, scope?: readonly Platform[]): Promise<SearchSuggestion[]> {
  const q = raw.trim().toLowerCase();
  const [meta, allApps, patterns, allFlows] = await Promise.all([
    inspirationsApi.getMeta(),
    serverLibrary.apps(),
    serverLibrary.patterns(),
    serverLibrary.flows().catch(() => []),
  ]);
  const scoped = Boolean(scope?.length);
  const inScope = (platform: Platform) => !scoped || scope!.includes(platform);
  const apps = allApps.filter((app) => app.platforms.some(inScope));
  // The section's own address for the lists (Webs is ?platform=web; iOS is the default and needs none).
  const section = scoped && !scope!.includes('ios') ? 'platform=web' : '';
  const withSection = (href: string) => (section ? `${href}${href.includes('?') ? '&' : '?'}${section}` : href);
  // What the section actually has: its apps' screen types (one small answer for every app), and the
  // patterns with a screen on it — a screen id reads "<app>-<platform>-…".
  const typesHere = scoped
    ? new Set([...(await serverLibrary.appFacets(scope!)).values()].flatMap((facets) => facets.screens))
    : null;
  const platformOfId = (id: string): Platform | null => {
    const app = allApps.find((entry) => id.startsWith(`${entry.id}-`));
    const platform = app ? id.slice(app.id.length + 1).split('-')[0] : '';
    return platform === 'ios' || platform === 'webapp' || platform === 'site' ? platform : null;
  };

  // Sites alone (the search box's Sites): sites are pages and sections — never app screens, patterns or flows.
  const sitesOnly = scoped && scope!.every((platform) => platform === 'site');
  const webAppsOnly = scoped && scope!.every((platform) => platform === 'webapp');
  // An app list of a category: in Webs, Web Apps' or Sites' own list.
  const listOf = (query: string) => `${INSPIRATIONS_ROUTES.apps}?${query}${sitesOnly ? '&platform=web&show=sites' : webAppsOnly ? '&platform=web&show=webapps' : section ? `&${section}` : ''}`;

  // A word's stem counts too, on every platform: "price" finds Pricing, "features" Features ("pric", "featur").
  const stem = q.length >= 4 ? q.replace(/(?:ing|es|e|s)$/, '') : q;
  // Spaces and dashes aside (fuzzy.ts): "sign up" and "signup" find the same.
  const qs = squash(q);
  const stemS = squash(stem);
  const says = (...texts: string[]) => !q || texts.some((text) => { const t = squash(text); return t.includes(qs) || (stemS !== qs && t.includes(stemS)); });

  const out: SearchSuggestion[] = [];

  const push = (s: SearchSuggestion) => {
    if (!out.some((existing) => existing.href === s.href)) out.push(s);
  };

  // App Store screenshots: asked for by name ("screenshots", "app store", "airbnb screenshots"), they lead —
  // the page of every set, then each app's own. An app's name alone lists its set just after the app.
  const shotSets = apps.flatMap((app) => {
    const platform = app.platforms.find((p) => inScope(p) && (app.storeShots?.[p]?.images.length ?? 0) > 0);
    return platform ? [{ app, platform, count: app.storeShots![platform]!.images.length }] : [];
  });
  // Half a name ("scree", "app sto") asks for them all; a whole word may come with an app's name ("airbnb store").
  const typingName = q.length >= 5 && SHOT_NAMES.some((name) => name.startsWith(q));
  const asksShots = typingName || SHOT_WORDS.test(q);
  const rest = typingName ? '' : q.replace(new RegExp(SHOT_WORDS.source, 'g'), ' ').replace(/\s+/g, ' ').trim();
  const shotOf = ({ app, platform, count }: (typeof shotSets)[number]): SearchSuggestion => ({
    label: `${app.name.split(' — ')[0]} App Store screenshots`,
    hint: `${PLATFORM_ONE[platform]} · ${countOf(count, 'screenshot')}`,
    href: INSPIRATIONS_ROUTES.app(app, platform, { platform, shots: '1' }),
    iconSrc: inspirationsApi.mediaUrl(app.logo) ?? undefined,
  });
  if (asksShots && shotSets.length) {
    if (!rest) push({ label: 'App Store screenshots', hint: countOf(shotSets.length, 'app'), href: withSection(INSPIRATIONS_ROUTES.screenshots), kind: 'screens' });
    for (const entry of shotSets) if (!rest || entry.app.name.toLowerCase().includes(rest)) push(shotOf(entry));
  }

  // Apps by name: as typed, spaces aside ("chat gpt"), or — when none is — with a small typo ("uxcl").
  const named = q ? new Set(findByName(apps, q, (app) => app.name)) : null;
  for (const app of apps) {
    if (!named || named.has(app)) {
      // The platform it is found on, in place of a plain "App": "Web App · AI · 33 screens".
      const platform = app.platforms.find(inScope) ?? app.platforms[0];
      const count = countsOn(app, platform ? [platform] : scope).screens;
      push({
        label: app.name,
        // A site counts pages: "Site · Education · 9 pages".
        hint: `${platform ? PLATFORM_ONE[platform] : 'App'} · ${INDUSTRY_LABEL[app.industry] ?? app.industry} · ${platform === 'site' ? countOf(count, 'page') : countOf(count, 'screen')}`,
        href: INSPIRATIONS_ROUTES.app(app, platform),
        iconSrc: inspirationsApi.mediaUrl(app.logo) ?? undefined,
      });
      const shots = q ? shotSets.find((entry) => entry.app === app) : undefined;
      if (shots) push(shotOf(shots));
    }
  }

  // Sites: their page types and section types, each with how many there are, opening every site's of that type.
  if (sitesOnly) {
    const [pages, sections] = await Promise.all([serverLibrary.siteScreens('page'), serverLibrary.siteScreens('section')]);
    const tally = (list: typeof pages, of: (s: (typeof pages)[number]) => string | null | undefined) => {
      const counts = new Map<string, number>();
      for (const s of list) { const t = of(s); if (t) counts.set(t, (counts.get(t) ?? 0) + 1); }
      return [...counts.entries()].sort((a, b) => b[1] - a[1]);
    };
    for (const [type, count] of tally(pages, (s) => s.site?.pageType)) {
      if (type === 'other') continue;
      const label = sitePageTypeName(type);
      if (says(label, type)) push({ label: `${label} pages`, hint: `Site pages · ${formatCount(count)}`, href: `${INSPIRATIONS_ROUTES.sites}?platform=web&type=${encodeURIComponent(type)}`, kind: 'screens' });
    }
    for (const [type, count] of tally(sections, (s) => s.site?.sectionType)) {
      const label = siteSectionTypeName(type);
      if (says(label, type) || (type === 'nav-menu' && 'navigation menus'.includes(q))) push({ label: `${label} sections`, hint: `Site sections · ${formatCount(count)}`, href: `${INSPIRATIONS_ROUTES.sites}?platform=web&tab=sections&type=${encodeURIComponent(type)}`, kind: 'elements' });
    }
  }

  // A Screens page's own count — the same request the page makes, so a row's number is the page's.
  const screensCount = async (href: string) => {
    const query = href.split('?')[1] ?? '';
    const page = await inspirationsApi.listScreens(withDefaultPlatform(parseFilters(new URLSearchParams(query))), 0, 'curated', { limit: 1 }).catch(() => null);
    return page?.total ?? 0;
  };
  // Screen types, each with the number its Screens page shows (counted below, with the states and styles).
  const typeRows: { label: string; href: string }[] = [];
  for (const type of sitesOnly ? [] : meta.taxonomy.screenTypes) {
    if (typesHere && !typesHere.has(type)) continue;
    const label = screenTypeLabel(type);
    if (says(label, type)) typeRows.push({ label: `${label} screens`, href: withSection(`${INSPIRATIONS_ROUTES.screens}?type=${type}`) });
  }

  // Screen states ("Error state") and styles ("Dark style"), named apart from the screen types of the same word
  // ("Error screens"): each opens the Screens page with that filter.
  const filterRows: { label: string; href: string }[] = [];
  for (const state of sitesOnly ? [] : meta.taxonomy.states ?? []) {
    const label = screenStateLabel(state);
    if (says(label, state)) filterRows.push({ label: `${label} state`, href: withSection(`${INSPIRATIONS_ROUTES.screens}?state=${encodeURIComponent(state)}`) });
  }
  for (const style of sitesOnly ? [] : meta.taxonomy.styles ?? []) {
    const label = styleLabel(style);
    if (says(label, style)) filterRows.push({ label: `${label} style`, href: withSection(`${INSPIRATIONS_ROUTES.screens}?style=${encodeURIComponent(style)}`) });
  }
  if (q) {
    const screens = (n: number) => `${countOf(n, 'screen', 'screens')}`;
    const [types, filtered] = await Promise.all([
      Promise.all(typeRows.map(async (row) => ({ ...row, n: await screensCount(row.href) }))),
      Promise.all(filterRows.map(async (row) => ({ ...row, n: await screensCount(row.href) }))),
    ]);
    for (const row of types) if (row.n) push({ label: row.label, hint: `Screen type · ${screens(row.n)}`, href: row.href, kind: 'screens' });
    for (const row of filtered) if (row.n) push({ label: row.label, hint: `${row.label.endsWith(' state') ? 'State' : 'Style'} · ${screens(row.n)}`, href: row.href, kind: 'screens' });
  } else {
    for (const row of typeRows) push({ label: row.label, hint: 'Screen type', href: row.href, kind: 'screens' });
  }

  for (const industry of meta.taxonomy.industries) {
    if (scoped && !apps.some((app) => app.industry === industry)) continue;
    const label = INDUSTRY_LABEL[industry as Industry] ?? industry;
    if (says(label, industry)) {
      // As many as its list shows: this platform's apps (or sites) of that category.
      const n = apps.filter((app) => app.industry === industry).length;
      const unit = sitesOnly ? (n === 1 ? 'site' : 'sites') : n === 1 ? 'app' : 'apps';
      push({ label: `${label} ${sitesOnly ? 'sites' : 'apps'}`, hint: `Category · ${formatCount(n)} ${unit}`, href: listOf(`industry=${industry}`), kind: 'categories' });
    }
  }

  // Flows, as the Flows page lists them: every flow but section titles (journeys.ts) on the platform searched — a category
  // ("Onboarding flows") and a standard kind ("Logging In"), each with how many there are.
  const flowsHere = sitesOnly ? [] : allFlows.filter((f) => inScope(f.platform) && isJourney(f));
  const flowCount = (match: (f: (typeof flowsHere)[number]) => boolean) => flowsHere.filter(match).length;
  for (const category of new Set(flowsHere.map((f) => f.category))) {
    const label = flowCategoryLabel(category);
    const n = flowCount((f) => f.category === category);
    if (n && says(label, category)) push({ label: `${label} flows`, hint: `Flows · ${formatCount(n)}`, href: withSection(`${INSPIRATIONS_ROUTES.flows}?category=${encodeURIComponent(category)}`), kind: 'screens' });
  }
  for (const kind of FLOW_KINDS) {
    const n = flowCount((f) => f.kind === kind);
    if (n && says(kind)) push({ label: kind, hint: `Flow · ${formatCount(n)}`, href: withSection(`${INSPIRATIONS_ROUTES.flows}?kind=${encodeURIComponent(kind)}`), kind: 'screens' });
  }

  // One flow by its app and name ("duolingo onboarding"): when the words take in the app's name, or only a few
  // flows are called that — never every app's "Onboarding" for the word alone (its row above lists those).
  if (q) {
    const appOf = new Map(allApps.map((app) => [app.id, app]));
    const named = flowsHere.filter((f) => { const app = appOf.get(f.appId); return app && squash(`${app.name}${f.name}`).includes(qs); });
    const precise = named.filter((f) => !squash(f.name).includes(qs));
    for (const flow of (precise.length ? precise : named.length <= 3 ? named : []).slice(0, 3)) {
      const app = appOf.get(flow.appId)!;
      push({
        label: `${app.name.split(' — ')[0]} · ${flow.name}`,
        hint: `Flow · ${countOf(flow.screenIds.length, 'screen')}`,
        href: INSPIRATIONS_ROUTES.app(app, flow.platform, { flow: flow.id }),
        iconSrc: inspirationsApi.mediaUrl(app.logo) ?? undefined,
      });
    }
  }

  for (const pattern of sitesOnly ? [] : patterns) {
    if (scoped && !pattern.screenIds.some((id) => { const platform = platformOfId(id); return platform !== null && inScope(platform); })) continue;
    if (says(pattern.name)) {
      // Its screens on this platform, as its page shows them.
      const n = pattern.screenIds.filter((id) => { const platform = platformOfId(id); return !scoped || (platform !== null && inScope(platform)); }).length;
      push({
        label: pattern.name,
        hint: `Pattern · ${pattern.category} · ${countOf(n, 'screen', 'screens')}`,
        href: withSection(INSPIRATIONS_ROUTES.pattern(pattern)),
        kind: 'elements',
      });
    }
  }

  return out.slice(0, limit);
}
