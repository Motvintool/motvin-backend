import { rankSimilar } from './similar';
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { isJourney } from './journeys';
import { createScheduler, createWorker, Scheduler } from 'tesseract.js';
import {
  InspirationAppVersion,
  InspirationApp,
  InspirationFlow,
  InspirationPattern,
  InspirationScreen,
  LoaderService,
} from './loader.service';
import { DEFAULT_SETTINGS } from './manifest.builder';
import { SemanticIndex } from './semantic-search';
import { nearName, squash } from './fuzzy';
import { searchWords, siteMatches } from './site-words';
import { knownStoreStats, storeStatsReady, warmStoreStats } from './store-stats';

/**
 * Query layer over the manifest. Everything here reads stored records — there
 * is no generated content, so an empty store yields empty results rather than
 * filler.
 */

export interface ScreenQuery {
  platform?: string[];
  screenType?: string[];
  state?: string[];
  industry?: string[];
  style?: string[];
  element?: string[];
  app?: string;
  q?: string;
  /** Words in the screenshot (its read text), as "Search text in screenshot" asks. */
  text?: string;
  /** Pattern slugs, or `any`: the screens those patterns were found on. */
  pattern?: string[];
  /** Pattern categories: the screens any pattern of them was found on. */
  patternCategory?: string[];
  /** Flow ids: the screens of those flows. */
  flow?: string[];
  /** One capture of an app (its screens' `version`). */
  version?: string;
  limit?: number;
  offset?: number;
  sort?: 'newest' | 'oldest' | 'app' | 'curated' | 'stored';
}

/** A vocabulary with nothing in it: every query word is then free text. */
const LITERAL_TAXONOMY = { platforms: [], screenTypes: [], industries: [], styles: [], states: [] };

/** Narrowing for search results: the screen-list dimensions plus a set of apps. */
export interface SearchFilters {
  platform?: string[];
  screenType?: string[];
  state?: string[];
  industry?: string[];
  style?: string[];
  element?: string[];
  apps?: string[];
}

export interface Page<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
}

type TextHighlight = { left: number; top: number; width: number; height: number };
type RecognizedScreenshot = { text: string; words: Array<TextHighlight & { text: string }> };

/** Words that map onto the taxonomy, so plain-language queries still land. */
const SYNONYMS: Record<string, string[]> = {
  bank: ['fintech'], banking: ['fintech'], payments: ['fintech'], wallet: ['fintech'],
  invest: ['finance'], investing: ['finance'], stocks: ['finance'], portfolio: ['finance'],
  health: ['healthcare'], fitness: ['healthcare'], medical: ['healthcare'],
  shop: ['ecommerce'], shopping: ['ecommerce'], store: ['ecommerce'], retail: ['ecommerce'],
  learn: ['education'], course: ['education'], courses: ['education'],
  trip: ['travel'], hotel: ['travel'], booking: ['travel'], flights: ['travel'],
  tasks: ['productivity'], notes: ['productivity'], todo: ['productivity'],
  assistant: ['ai'], copilot: ['ai'], llm: ['ai'],
  food: ['food'], restaurant: ['food'], grocery: ['food'], delivery: ['food'],
  entertainment: ['entertainment'], streaming: ['entertainment'], movies: ['entertainment'],
  lifestyle: ['lifestyle'], dating: ['lifestyle'], wellness: ['lifestyle'],
  community: ['social'], creators: ['social'],
  b2b: ['saas'], software: ['saas'], analytics: ['saas', 'dashboard'],
  home: ['landing', 'feed'], homepage: ['landing'], hero: ['landing'], marketing: ['landing'],
  signin: ['login'], auth: ['login', 'signup'], register: ['signup'],
  overview: ['dashboard'], kpi: ['dashboard'], metrics: ['dashboard'], reports: ['dashboard'],
  results: ['search'], browse: ['search'], explore: ['search'],
  plans: ['pricing'], subscription: ['pricing'], billing: ['pricing'],
  payment: ['checkout'], cart: ['checkout'], order: ['checkout'],
  preferences: ['settings'], account: ['settings', 'profile'],
  welcome: ['onboarding'], intro: ['onboarding'], splash: ['splash'], launch: ['splash'],
  tutorial: ['onboarding'], tip: ['onboarding'], tips: ['onboarding'], walkthrough: ['onboarding'],
  timeline: ['feed'], activity: ['feed'],
  detail: ['detail', 'product'], listing: ['product'],
  empty: ['empty'], blank: ['empty'], nothing: ['empty'],
  loading: ['loading'], spinner: ['loading'], skeleton: ['loading'], loader: ['loading'],
  error: ['error'], errors: ['error'], failed: ['error'], offline: ['error'],
  success: ['success'], confirmation: ['success'], confirmed: ['success'], done: ['success'],
  modal: ['modal'], dialog: ['modal'], popup: ['modal'], sheet: ['modal'], alert: ['modal'], toast: ['modal'],
  permission: ['permission'], permissions: ['permission'], prompt: ['permission'],
  otp: ['login'], verification: ['login'], verify: ['login'], code: ['login'],
  chat: ['messages', 'ai'], chats: ['messages'], inbox: ['messages'], messaging: ['messages'],
  notifications: ['notifications'], alerts: ['notifications'],
  map: ['map'], maps: ['map'], location: ['map'], directions: ['map'],
  calendar: ['calendar'], dates: ['calendar'], schedule: ['calendar'],
  player: ['player'], video: ['player'], music: ['player'], podcast: ['player'],
  form: ['form'], input: ['form'], fields: ['form'],
  keyboard: ['keyboard'], scrolled: ['scrolled'],
  mobile: ['ios'], iphone: ['ios'], desktop: ['webapp', 'site'], website: ['site'], websites: ['site'], site: ['site'], sites: ['site'], webapp: ['webapp'],
  clean: ['minimal'], simple: ['minimal'], black: ['dark'], white: ['light'],
  enterprise: ['corporate'], professional: ['corporate'],
};

const STOP = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'of', 'with', 'in', 'on', 'to', 'beautiful',
  'nice', 'best', 'good', 'great', 'ui', 'ux', 'design', 'designs', 'screen',
  'screens', 'page', 'pages', 'example', 'examples', 'inspiration',
]);

const OCR_WORKERS = 4;
@Injectable()
export class InspirationsService implements OnModuleDestroy, OnApplicationBootstrap {
  private readonly logger = new Logger(InspirationsService.name);
  private readonly screenshotText = new Map<string, Promise<RecognizedScreenshot>>();
  private ocrScheduler: Promise<Scheduler> | null = null;
  private backfill: Promise<void> | null = null;
  private stopping = false;

  constructor(private readonly loader: LoaderService) {}

  /**
   * After start-up, fill in the word positions of any screen that has none saved yet, one at a time in the
   * background — so the screenshot-text highlights are ready before anyone searches. Off in tests and when
   * INSPIRATIONS_WORDS_BACKFILL=off.
   */
  onApplicationBootstrap() {
    // Every app's logo colour, read once at start (the colour filter and the cards' tint use it).
    void this.loader.appHues().catch(() => undefined);
    if (process.env.NODE_ENV === 'test' || process.env.INSPIRATIONS_WORDS_BACKFILL === 'off') return;
    setTimeout(() => void this.backfillWords(), 3000).unref?.();
  }

  async onModuleDestroy() {
    this.stopping = true;
    await (await this.ocrScheduler)?.terminate();
  }

  /**
   * Saves word positions for every screen that lacks them, a few at a time (one per OCR worker). Safe to call any
   * time: only one run happens at once, and screens already done are skipped.
   */
  backfillWords(): Promise<void> {
    this.backfill ??= (async () => {
      try {
        // Library screens only: a website's tall full-page captures are never searched by their words.
        const screens = await this.loader.getLibraryScreens();
        const missing: InspirationScreen[] = [];
        for (const screen of screens) if (!(await this.loader.getWords(screen.id))) missing.push(screen);
        if (!missing.length) return;
        this.logger.log(`Saving word positions for ${missing.length} screen(s) in the background`);
        let done = 0;
        for (let i = 0; i < missing.length; i += OCR_WORKERS) {
          if (this.stopping) return;
          const batch = missing.slice(i, i + OCR_WORKERS);
          await Promise.all(batch.map((screen) => this.textInScreenshot(screen)));
          const before = done;
          done += batch.length;
          if (Math.floor(done / 100) > Math.floor(before / 100)) this.logger.log(`Word positions: ${done}/${missing.length}`);
        }
        this.logger.log(`Word positions saved for ${done} screen(s)`);
      } catch (error) {
        this.logger.warn(`Word-position backfill stopped: ${(error as Error).message}`);
      } finally {
        this.backfill = null;
      }
    })();
    return this.backfill;
  }

  // One pool for the process: starting a worker loads the language model, which
  // cost more than recognising the screenshot itself when done per image.
  private scheduler(): Promise<Scheduler> {
    this.ocrScheduler ??= (async () => {
      const scheduler = createScheduler();
      const workers = await Promise.all(Array.from({ length: OCR_WORKERS }, () => createWorker('eng')));
      workers.forEach((worker) => scheduler.addWorker(worker));
      return scheduler;
    })();
    return this.ocrScheduler;
  }

  /**
   * Counts and the taxonomy present in the store — for the whole library, or,
   * given `platforms`, for just what exists on those platforms. A visitor
   * browsing Web should be offered Web's own screen types, categories, UI
   * elements and flow categories, not the union of every platform's, so each
   * list is narrowed to values some screen (or flow) on the chosen platforms
   * actually carries. The manifest's own ordering is kept.
   *
   * `pattern-screens` is what the Patterns page lists (the screens the
   * patterns were found on, each once), so its menu number equals the page's.
   */
  async getCounts(platforms?: string[]) {
    const manifest = await this.loader.getManifest();
    if (!platforms?.length) {
      const allScreens = await this.loader.getLibraryScreens();
      const allFlows = await this.loader.getFlows();
      const libraryIds = new Set(allScreens.map((s) => s.id));
      const sites = await this.siteTotals();
      const counts: Record<string, number> = { ...manifest.counts, 'site-pages': sites.pages, 'site-sections': sites.sections, 'pattern-screens': new Set((manifest.patterns ?? []).flatMap((p) => p.screenIds ?? []).filter((id) => libraryIds.has(id))).size };
      return {
        counts,
        taxonomy: manifest.taxonomy,
        usage: this.usageOf(allScreens, allFlows),
        settings: manifest.settings ?? DEFAULT_SETTINGS,
        generatedAt: manifest.generatedAt,
      };
    }

    const on = new Set(platforms);
    const screens = (await this.loader.getLibraryScreens()).filter((s) => on.has(s.platform));
    const flows = (await this.loader.getFlows()).filter((f) => on.has(f.platform));
    const apps = (await this.loader.getApps()).filter((a) => a.platforms.some((p) => on.has(p)));

    const screenIds = new Set(screens.map((s) => s.id));
    const screenTypes = new Set(screens.flatMap((s) => s.screenTypes ?? [s.screenType]));
    const industries = new Set(screens.map((s) => s.industry));
    const states = new Set(screens.flatMap((s) => s.states));
    const styles = new Set(screens.flatMap((s) => s.style));
    const elementCounts = new Map<string, number>();
    for (const s of screens) for (const e of s.elements) elementCounts.set(e, (elementCounts.get(e) ?? 0) + 1);

    return {
      counts: {
        ...manifest.counts,
        apps: apps.length,
        screens: screens.length,
        flows: flows.filter(isJourney).length,
        // Screens that show at least one element — each screen once, as the UI Elements page lists them.
        'ui-elements': screens.filter((s) => s.elements.length > 0).length,
        // Patterns with at least one screen on these platforms.
        patterns: (manifest.patterns ?? []).filter((p) => (p.screenIds ?? []).some((id) => screenIds.has(id))).length,
        // The screens those patterns were found on, each once — what the Patterns page lists, so its menu counts it.
        'pattern-screens': new Set((manifest.patterns ?? []).flatMap((p) => p.screenIds ?? []).filter((id) => screenIds.has(id))).size,
        // The page menu's numbers: web apps and websites (each platform's own list), and the apps with App Store
        // screenshots on each platform.
        'apps-webapp': apps.filter((a) => a.platforms.includes('webapp')).length,
        'apps-site': apps.filter((a) => a.platforms.includes('site')).length,
        'shots-ios': apps.filter((a) => (a.storeShots?.ios?.images?.length ?? 0) > 0).length,
        'shots-webapp': apps.filter((a) => (a.storeShots?.webapp?.images?.length ?? 0) > 0).length,
        // The colour menu's numbers: the apps on these platforms of each logo colour.
        ...(await this.hueTally(apps.map((a) => a.id)).then((t) => Object.fromEntries(Object.entries(t).map(([h, n]) => [`hue-${h}`, n])))),
        // The Sites lists' totals (Webs' page menu): each site's newest capture.
        ...(on.has('site') ? await this.siteTotals().then((t) => ({ 'site-pages': t.pages, 'site-sections': t.sections })) : {}),
      },
      taxonomy: {
        // Which platforms exist stays global: it is the switch itself.
        platforms: manifest.taxonomy.platforms,
        screenTypes: manifest.taxonomy.screenTypes.filter((t) => screenTypes.has(t)),
        states: manifest.taxonomy.states.filter((v) => states.has(v)),
        industries: manifest.taxonomy.industries.filter((i) => industries.has(i)),
        styles: manifest.taxonomy.styles.filter((v) => styles.has(v)),
        elements: Array.from(elementCounts.keys()).sort(),
        flowCategories: Array.from(new Set(flows.map((f) => f.category).filter(Boolean))).sort(),
      },
      usage: this.usageOf(screens, flows),
      settings: manifest.settings ?? DEFAULT_SETTINGS,
      generatedAt: manifest.generatedAt,
    };
  }

  /**
   * How much of the library each taxonomy value holds — screens per screen type,
   * per UI element and per category, flows per flow category. The taxonomy lists
   * themselves stay in a fixed order (they back filters); this is what lets the
   * Explore page lead with what the library actually has most of, instead of
   * whichever five values come first alphabetically.
   */
  private usageOf(screens: InspirationScreen[], flows: { category?: string; screenIds?: string[]; heading?: boolean }[]) {
    const tally = (values: Iterable<string | undefined | null>) => {
      const out: Record<string, number> = {};
      for (const v of values) if (v) out[v] = (out[v] ?? 0) + 1;
      return out;
    };
    return {
      screenTypes: tally(screens.flatMap((s) => s.screenTypes ?? [s.screenType])),
      elements: tally(screens.flatMap((s) => s.elements)),
      industries: tally(screens.map((s) => s.industry)),
      flowCategories: tally(flows.filter(isJourney).map((f) => f.category)),
    };
  }

  /** The screen-list filters (platform, type, state, industry, style, element, apps), shared with search. */
  private filterScreens(screens: InspirationScreen[], query: SearchFilters): InspirationScreen[] {
    let out = screens;
    if (query.apps?.length) out = out.filter((s) => query.apps.includes(s.appId));
    if (query.platform?.length) out = out.filter((s) => query.platform.includes(s.platform));
    // A screen is under every type it is, not only its main one.
    if (query.screenType?.length) out = out.filter((s) => (s.screenTypes ?? [s.screenType]).some((t) => query.screenType.includes(t)));
    if (query.state?.length) out = out.filter((s) => query.state.some((v) => s.states.includes(v)));
    if (query.industry?.length) out = out.filter((s) => query.industry.includes(s.industry));
    if (query.style?.length) out = out.filter((s) => query.style.some((v) => s.style.includes(v)));
    // `any`: every screen with an element recorded — the UI Elements page with nothing picked lists those only.
    if (query.element?.length) out = out.filter((s) => (query.element.includes('any') ? s.elements.length > 0 : query.element.some((v) => s.elements.includes(v))));
    return out;
  }

  /** How many distinct screens the given patterns were found on, after the screen filters (platform, type, …). */
  private async patternScreenTotal(patterns: { screenIds: string[] }[], filters: SearchFilters): Promise<number> {
    const ids = new Set(patterns.flatMap((p) => p.screenIds));
    if (!ids.size) return 0;
    // Every capture, not only the newest: a pattern can point at an older one, and the site shows it all the same.
    const screens = (await this.loader.getScreens()).filter((s) => ids.has(s.id));
    return this.filterScreens(screens, filters).length;
  }

  /** Website pages (or sections) from every site — of one type, or all of them — each site's newest capture only. */
  async getSiteScreens(kind: 'page' | 'section', type: string, limit: number): Promise<InspirationScreen[]> {
    const all = (await this.loader.getScreens()).filter((s) => s.site?.kind === kind && (!type || (kind === 'page' ? s.site.pageType : s.site.sectionType) === type));
    const newest = new Map<string, string>();
    for (const s of all) if (String(s.version ?? '') > (newest.get(s.appId) ?? '')) newest.set(s.appId, String(s.version ?? ''));
    return this.sortScreens(all.filter((s) => String(s.version ?? '') === (newest.get(s.appId) ?? '')), 'curated').slice(0, limit);
  }

  /**
   * Flows, a batch at a time with the exact total — each with its screens, so a strip needs no request of its own.
   * Journeys only (never section titles), on these platforms, of one category and/or standard kind, of these apps
   * (the colour filter). With `numbers`, the Category and Flow menus' numbers, each with the other choices applied.
   */
  async flowList(query: { platform?: string[]; category?: string; kind?: string; apps?: string[]; limit?: number; offset?: number; numbers?: boolean }) {
    const base = (await this.loader.getFlows()).filter(
      (f) => isJourney(f) && (!query.platform?.length || query.platform.includes(f.platform)) && (!query.apps?.length || query.apps.includes(f.appId)),
    );
    const byCategory = (f: InspirationFlow) => !query.category || f.category === query.category;
    const byKind = (f: InspirationFlow) => !query.kind || f.kind === query.kind;
    const list = base.filter((f) => byCategory(f) && byKind(f));
    const page = this.paginate(list, query.limit, query.offset);
    const items = await Promise.all(
      page.items.map(async (flow) => ({ flow, screens: (await Promise.all(flow.screenIds.map((id) => this.loader.getScreen(id)))).filter(Boolean) as InspirationScreen[] })),
    );
    const tally = (flows: InspirationFlow[], of: (f: InspirationFlow) => string | null | undefined) => {
      const counts = new Map<string, number>();
      for (const f of flows) { const v = of(f); if (v) counts.set(v, (counts.get(v) ?? 0) + 1); }
      return [...counts.entries()].map(([value, count]) => ({ value, count }));
    };
    return {
      ...page,
      items,
      ...(query.numbers ? { numbers: { categories: tally(base.filter(byKind), (f) => f.category), kinds: tally(base.filter(byCategory), (f) => f.kind) } } : {}),
    };
  }

  /**
   * The app lists (Explore, Apps, Web Apps, Sites, New this week), a batch at a time with the exact total — the same
   * steps the site took in the browser (AppsView + useAppFilters), done once here: the section's apps (Web Apps or
   * Sites alone with `only`), the week's picks, every Filters section, the colour (`apps`), "Latest / Updated" first
   * in the default order. `today` is the visitor's own date (the freshness tags count calendar days from it).
   *
   * With `numbers`: each Filters option's number (what picking it shows, the other sections applied), which sections
   * apply here, the categories this list holds, and the apps the filters leave (the colour menu counts by them).
   */
  async appList(query: {
    platforms: string[];
    only?: string | null;
    week?: boolean;
    /** One category or several (Explore picks several). */
    industry?: string[];
    /** Words in the app's name or tagline (Explore's search). */
    q?: string;
    sort?: string;
    picks?: Record<string, string[]>;
    apps?: string[];
    /** Apps left out (the admin's week picker: the ones already picked). */
    not?: string[];
    today?: string;
    offset?: number;
    limit?: number;
    numbers?: boolean;
  }) {
    const manifest = await this.loader.getManifest();
    const settings = manifest.settings ?? DEFAULT_SETTINGS;
    const platforms = query.platforms.length ? query.platforms : ['ios'];
    const webs = platforms.every((p) => p === 'webapp' || p === 'site');
    const only = query.only ?? null;
    const sort = query.sort || 'curated';
    const today = /^\d{4}-\d{2}-\d{2}$/.test(query.today ?? '') ? query.today! : new Date().toISOString().slice(0, 10);
    const picks = query.picks ?? {};

    const words = query.q?.trim().toLowerCase();
    const listed = (await this.getApps(undefined, ['curated', 'added', 'shots', 'stored', 'biggest', 'first'].includes(sort) ? undefined : (sort as 'newest' | 'oldest' | 'az' | 'rating'))).filter(
      (a) => !query.not?.includes(a.id) && (!query.industry?.length || query.industry.includes(a.industry)) && (!words || a.name.toLowerCase().includes(words) || (a.tagline ?? '').toLowerCase().includes(words)),
    );
    const inSection = listed.filter((a) => a.platforms.some((p) => platforms.includes(p) && (!only || p === only)));
    // The categories the list can offer: its section's apps before a category is picked (one picked stays clearable).
    const sectionAll = (await this.loader.getApps()).filter((a) => a.platforms.some((p) => platforms.includes(p) && (!only || p === only)));
    // New this week: the admin's picks for this section, in their order (in the default sort; the list's own in another).
    const weekSection = webs ? 'webs' : 'ios';
    const weekPicks = settings.newThisWeek?.added?.[weekSection] ?? [];
    const weekOrder = settings.newThisWeek?.order?.[weekSection] ?? [];
    const placed = (id: string) => { const at = weekOrder.indexOf(id); return at === -1 ? weekOrder.length + weekPicks.indexOf(id) : at; };
    const weekApps = inSection.filter((a) => weekPicks.includes(a.id)).sort((a, b) => placed(a.id) - placed(b.id));
    const onPlatform = !query.week ? inSection : sort === 'curated' ? weekApps : inSection.filter((a) => weekPicks.includes(a.id));

    // What each app holds on these platforms (the content sections test it).
    const facets = new Map<string, { screens: Set<string>; ui: Set<string>; flows: Set<string>; looks: Set<string> }>();
    const facetOf = (id: string) => {
      let f = facets.get(id);
      if (!f) facets.set(id, (f = { screens: new Set(), ui: new Set(), flows: new Set(), looks: new Set() }));
      return f;
    };
    for (const sc of await this.loader.getLibraryScreens()) {
      if (!platforms.includes(sc.platform)) continue;
      const f = facetOf(sc.appId);
      if (sc.screenType !== 'other') f.screens.add(sc.screenType);
      for (const e of sc.elements ?? []) f.ui.add(e);
      for (const v of sc.style ?? []) f.looks.add(v);
    }
    for (const flow of await this.loader.getFlows()) if (platforms.includes(flow.platform) && flow.category) facetOf(flow.appId).flows.add(flow.category);

    // Freshness: "new" when the first version (on these platforms) is within newDays of today, "updated" when an
    // older app's latest is within updatedDays (motvin-web appFreshness.ts).
    const versionDates = (a: InspirationApp) =>
      a.versions.filter((v) => !v.platforms?.length || v.platforms.some((p) => platforms.includes(p))).map((v) => v.id).filter((id) => /^\d{4}-\d{2}-\d{2}$/.test(id)).sort();
    const dayNum = (id: string) => { const [y, m, d] = id.split('-').map(Number); return Date.UTC(y, (m || 1) - 1, d || 1) / 86_400_000; };
    const within = (id: string, limit: number) => { const age = Math.round(dayNum(today) - dayNum(id)); return age >= 0 && age <= limit; };
    const freshness = (a: InspirationApp): 'new' | 'updated' | null => {
      const dates = versionDates(a);
      if (!dates.length) return null;
      if (within(dates[0], settings.freshness.newDays)) return 'new';
      if (dates.length > 1 && within(dates[dates.length - 1], settings.freshness.updatedDays)) return 'updated';
      return null;
    };
    const hasShots = (a: InspirationApp) => platforms.some((p) => (a.storeShots?.[p]?.images?.length ?? 0) > 0);
    // App Store numbers (iOS only), read here once a day; until an app's are in, its store tests rule nothing out.
    const iosNames = onPlatform.filter((a) => a.platforms.includes('ios')).map((a) => a.name);
    if (!webs) warmStoreStats(iosNames);
    const storeKnown = !webs && storeStatsReady(iosNames);
    const store = (a: InspirationApp) => knownStoreStats(a.name);
    const daysAgo = (iso: string | null | undefined) => (iso ? Math.round(dayNum(today) - dayNum(iso.slice(0, 10))) : null);

    type Test = (a: InspirationApp) => boolean;
    const facetValues = (field: 'screens' | 'ui' | 'flows' | 'looks') => {
      const tally = new Map<string, number>();
      for (const a of onPlatform) for (const v of facets.get(a.id)?.[field] ?? []) tally.set(v, (tally.get(v) ?? 0) + 1);
      return [...tally.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([value]) => ({ value, test: ((a) => facets.get(a.id)?.[field].has(value) ?? false) as Test }));
    };
    const sitesOnly = only === 'site';
    const MODE: Record<string, 'any' | 'all' | 'one'> = { fresh: 'any', site: 'any', screens: 'all', ui: 'all', flows: 'all', looks: 'all', rating: 'one', price: 'any', chart: 'any', store: 'any', size: 'one', versions: 'any', shots: 'any' };
    const groups: { key: string; show: boolean; ready: boolean; options: { value: string; test: Test }[] }[] = [
      { key: 'fresh', show: true, ready: true, options: [{ value: 'new', test: (a) => freshness(a) === 'new' }, { value: 'updated', test: (a) => freshness(a) === 'updated' }] },
      { key: 'site', show: webs && !only, ready: true, options: [{ value: 'webapp', test: (a) => a.platforms.includes('webapp') }, { value: 'site', test: (a) => a.platforms.includes('site') }] },
      { key: 'screens', show: !sitesOnly, ready: true, options: facetValues('screens') },
      { key: 'ui', show: !sitesOnly, ready: true, options: facetValues('ui') },
      { key: 'flows', show: !sitesOnly, ready: true, options: [{ value: 'any', test: (a) => a.flowCount > 0 }, ...facetValues('flows')] },
      { key: 'looks', show: !sitesOnly, ready: true, options: facetValues('looks') },
      { key: 'size', show: !sitesOnly, ready: true, options: [50, 100, 250].map((min) => ({ value: String(min), test: (a: InspirationApp) => a.screenCount >= min })) },
      { key: 'versions', show: true, ready: true, options: [{ value: 'many', test: (a) => (a.versions?.length ?? 0) > 1 }] },
      { key: 'shots', show: onPlatform.some(hasShots), ready: true, options: [{ value: 'has', test: hasShots }] },
      { key: 'rating', show: !webs, ready: storeKnown, options: [4, 4.5].map((min) => ({ value: String(min), test: (a: InspirationApp) => (store(a)?.rating ?? 0) >= min })) },
      { key: 'chart', show: !webs, ready: storeKnown, options: [{ value: 'category', test: (a) => (store(a)?.rank?.position ?? Infinity) <= 10 }, { value: 'overall', test: (a) => (store(a)?.overallRank ?? Infinity) <= 100 }] },
      { key: 'price', show: !webs, ready: storeKnown, options: [{ value: 'free', test: (a) => store(a)?.price === 'Free' }, { value: 'paid', test: (a) => Boolean(store(a)?.price) && store(a)?.price !== 'Free' }] },
      { key: 'store', show: !webs, ready: storeKnown, options: [{ value: 'recent', test: (a) => (daysAgo(store(a)?.updated) ?? Infinity) <= 30 }] },
    ];
    const shown = groups.filter((g) => g.show);
    const pickedOf = (key: string) => (picks[key] ?? []).filter((v) => groups.find((g) => g.key === key)?.options.some((o) => o.value === v));
    const sectionTest = (g: (typeof groups)[number], values: string[]): Test => {
      const tests = values.map((v) => g.options.find((o) => o.value === v)?.test).filter(Boolean) as Test[];
      if (!tests.length || !g.ready) return () => true;
      return MODE[g.key] === 'all' ? (a) => tests.every((t) => t(a)) : (a) => tests.some((t) => t(a));
    };
    const passes = (a: InspirationApp, override?: { key: string; values: string[] }) => shown.every((g) => sectionTest(g, override?.key === g.key ? override.values : pickedOf(g.key))(a));
    const filtered = onPlatform.filter((a) => passes(a));
    const coloured = query.apps?.length ? filtered.filter((a) => query.apps!.includes(a.id)) : filtered;
    // In the default order (not the week's), newly added apps lead, then updated ones, newest first (freshFirst).
    let visible = coloured;
    if (sort === 'curated' && !query.week) {
      const rank = { new: 0, updated: 1 } as const;
      visible = coloured
        .map((a, i) => { const f = freshness(a); const d = versionDates(a); return { a, i, r: f ? rank[f] : 2, since: f === 'new' ? d[0] : f === 'updated' ? d[d.length - 1] : '' }; })
        .sort((x, y) => x.r - y.r || y.since.localeCompare(x.since) || x.i - y.i)
        .map((x) => x.a);
    } else if (sort === 'first') {
      // Newest to the section first: by the first dated version on these platforms, then by name (admin's week picker).
      visible = [...coloured].sort((x, y) => (versionDates(y)[0] ?? '').localeCompare(versionDates(x)[0] ?? '') || x.name.localeCompare(y.name));
    } else if (sort === 'biggest') {
      // Most screens on these platforms first (the guide's examples and nudges name the biggest apps).
      const screensOn = (a: InspirationApp) => platforms.reduce((n, p) => n + (a.platformCounts?.[p]?.screens ?? 0), 0);
      visible = [...coloured].sort((x, y) => screensOn(y) - screensOn(x));
    } else if (sort === 'shots') {
      // The App Store screenshots page: only apps with a set on these platforms, newest set first, then by name.
      const setDate = (a: InspirationApp) => platforms.reduce((top, p) => { const set = a.storeShots?.[p]; return set?.images?.length && (set.date ?? '') > top ? set.date ?? '' : top; }, '');
      visible = coloured.filter(hasShots).sort((x, y) => setDate(y).localeCompare(setDate(x)) || x.name.localeCompare(y.name));
    } else if (sort === 'added') {
      // Latest added first: by the newest dated upload on these platforms, then by name (Explore's door card).
      const on = only ? [only] : platforms;
      const newest = (a: InspirationApp) =>
        a.versions.filter((v) => /^\d{4}-\d{2}-\d{2}$/.test(v.id) && (!v.platforms?.length || v.platforms.some((p) => on.includes(p)))).reduce((top, v) => (v.id > top ? v.id : top), '');
      visible = [...coloured].sort((x, y) => newest(y).localeCompare(newest(x)) || x.name.localeCompare(y.name));
    }
    const page = this.paginate(visible, query.limit ?? 8, query.offset);
    if (!query.numbers) return page;
    const withPicked = (key: string, value: string) => { const cur = pickedOf(key); return cur.includes(value) ? cur : MODE[key] === 'one' ? [value] : [...cur, value]; };
    const pillApps = query.week ? sectionAll.filter((a) => weekPicks.includes(a.id)) : sectionAll;
    return {
      ...page,
      numbers: {
        sections: shown.map((g) => ({
          key: g.key,
          options: g.options.map((o) => ({ value: o.value, count: g.ready ? onPlatform.filter((a) => passes(a, { key: g.key, values: withPicked(g.key, o.value) })).length : null })),
          selected: pickedOf(g.key),
        })),
        industries: [...new Set(pillApps.map((a) => a.industry).filter(Boolean))],
        // How many of this list are in each category (the logo view's menu, asked without a category).
        industryCounts: Object.entries(
          onPlatform.filter((a) => passes(a)).reduce<Record<string, number>>((acc, a) => { if (a.industry) acc[a.industry] = (acc[a.industry] ?? 0) + 1; return acc; }, {}),
        ).map(([value, count]) => ({ value, count })),
        appIds: filtered.map((a) => a.id),
        colours: await this.hueTally(filtered.map((a) => a.id)),
        storeReady: storeKnown,
      },
    };
  }

  /**
   * The colour filter, on the server: the apps whose logo colour is one of `hues` (logo-colour.ts) — an id that
   * matches nothing when none does, so a list asked for it is empty — and how many of `appIds` have each colour.
   */
  async appsOfHues(hues: string[]): Promise<string[]> {
    const byApp = await this.loader.appHues();
    const ids = [...byApp.entries()].filter(([, v]) => hues.includes(v.hue)).map(([id]) => id);
    return ids.length ? ids : ['-no-app-'];
  }

  async hueTally(appIds: Iterable<string>): Promise<Record<string, number>> {
    const byApp = await this.loader.appHues();
    const out: Record<string, number> = {};
    for (const id of new Set(appIds)) { const h = byApp.get(id)?.hue; if (h) out[h] = (out[h] ?? 0) + 1; }
    return out;
  }

  /** How many site pages and sections the Sites lists hold (each site's newest capture) — the page menu's numbers. */
  private async siteTotals(): Promise<{ pages: number; sections: number }> {
    const site = (await this.loader.getScreens()).filter((s) => s.site);
    const newest = new Map<string, string>();
    for (const s of site) if (String(s.version ?? '') > (newest.get(s.appId) ?? '')) newest.set(s.appId, String(s.version ?? ''));
    const current = site.filter((s) => String(s.version ?? '') === (newest.get(s.appId) ?? ''));
    return { pages: current.filter((s) => s.site?.kind === 'page').length, sections: current.filter((s) => s.site?.kind === 'section').length };
  }

  /**
   * Websites' pages or sections, a batch at a time with the exact total — a site's own page (`app`, `version`) and
   * the Sites lists alike. Without a version, each site's newest capture. Narrowed by type, category (the site's
   * app's), colour (`apps`), the words searched (`q`, as siteMatches reads them) and words in the screenshots
   * (`text`: sections whose picture shows them, and the pages they are on).
   *
   * With `numbers`, it also sends every menu's numbers, each counted with the words and every other choice applied
   * (what picking it shows): types, categories, the apps left (the colour menu counts by them), and how many pages
   * and sections answer the search at all.
   */
  async siteList(query: {
    kind: 'page' | 'section';
    app?: string[];
    apps?: string[];
    version?: string;
    type?: string[];
    industry?: string[];
    q?: string;
    text?: string;
    sort?: string;
    limit?: number;
    offset?: number;
    numbers?: boolean;
  }) {
    const all = await this.loader.getScreens();
    const appsById = new Map((await this.loader.getApps()).map((a) => [a.id, a]));
    // Each site's capture: the one asked for, else its newest.
    let site = all.filter((s) => s.site && (!query.app?.length || query.app.includes(s.appId)));
    if (query.version) site = site.filter((s) => s.version === query.version);
    else {
      const newest = new Map<string, string>();
      for (const s of site) if (String(s.version ?? '') > (newest.get(s.appId) ?? '')) newest.set(s.appId, String(s.version ?? ''));
      site = site.filter((s) => String(s.version ?? '') === (newest.get(s.appId) ?? ''));
    }
    const words = searchWords(query.q ?? '');
    const byWords = (s: InspirationScreen) => siteMatches(s, words, appsById.get(s.appId)?.name);
    // Words in the screenshots: read from the sections (a page is one tall picture its sections hold whole).
    let byText: (s: InspirationScreen) => boolean = () => true;
    const text = query.text?.trim().toLocaleLowerCase();
    if (text) {
      const sections = site.filter((s) => s.site?.kind === 'section');
      const texts = await Promise.all(sections.map((s) => this.screenText(s)));
      const hitSections = new Set(sections.filter((_, i) => texts[i].includes(text)).map((s) => s.id));
      const hitPages = new Set(sections.filter((s) => hitSections.has(s.id)).map((s) => s.site?.parentId).filter(Boolean) as string[]);
      byText = (s) => (s.site?.kind === 'section' ? hitSections.has(s.id) : hitPages.has(s.id));
    }
    const typeOf = (s: InspirationScreen) => (query.kind === 'page' ? s.site?.pageType ?? 'other' : s.site?.sectionType ?? 'content');
    const industryOf = (s: InspirationScreen) => appsById.get(s.appId)?.industry ?? '';
    const byType = (s: InspirationScreen) => !query.type?.length || query.type.includes(typeOf(s));
    const byIndustry = (s: InspirationScreen) => !query.industry?.length || query.industry.includes(industryOf(s));
    const byColour = (s: InspirationScreen) => !query.apps?.length || query.apps.includes(s.appId);
    const ofKind = site.filter((s) => s.site?.kind === query.kind);
    const searched = ofKind.filter((s) => byWords(s) && byText(s));
    let list = searched.filter((s) => byType(s) && byIndustry(s) && byColour(s));
    list =
      query.sort === 'site'
        ? [...list].sort((a, b) => (appsById.get(a.appId)?.name ?? '').localeCompare(appsById.get(b.appId)?.name ?? ''))
        : this.sortScreens(list, query.sort || 'stored');
    const page: Page<InspirationScreen> & { numbers?: Record<string, unknown>; textHighlights?: Record<string, TextHighlight[]> } = this.paginate(list, query.limit, query.offset);
    // A text search's words, boxed on the sections about to be shown.
    if (text && query.kind === 'section') {
      const terms = text.split(/\s+/).filter(Boolean);
      page.textHighlights = {};
      await Promise.all(
        page.items.map(async (screen) => {
          const { words } = await this.textInScreenshot(screen);
          page.textHighlights![screen.id] = words.filter(({ text: t }) => terms.some((term) => t.includes(term))).map(({ text: _t, ...box }) => box);
        }),
      );
    }
    if (query.numbers) {
      const tally = (items: InspirationScreen[], of: (s: InspirationScreen) => string) => {
        const counts = new Map<string, number>();
        for (const s of items) { const v = of(s); if (v) counts.set(v, (counts.get(v) ?? 0) + 1); }
        return [...counts.entries()].map(([value, count]) => ({ value, count }));
      };
      const answers = (kind: 'page' | 'section') => site.filter((s) => s.site?.kind === kind && byWords(s) && byText(s)).length;
      page.numbers = {
        types: tally(searched.filter((s) => byIndustry(s) && byColour(s)), typeOf),
        categories: tally(searched.filter((s) => byType(s) && byColour(s)), industryOf).sort((a, b) => b.count - a.count),
        appIds: [...new Set(searched.filter((s) => byType(s) && byIndustry(s)).map((s) => s.appId))],
        colours: await this.hueTally(searched.filter((s) => byType(s) && byIndustry(s)).map((s) => s.appId)),
        pages: answers('page'),
        sections: answers('section'),
      };
    }
    return page;
  }

  /**
   * The one screens list every grid asks of, a page at a time with the exact total: Screens, UI Elements, Patterns,
   * an app's own tabs, a flow's screens, text in screenshots — each just a filter here, never a list of its own.
   */
  async getScreens(query: ScreenQuery): Promise<Page<InspirationScreen> & { textHighlights?: Record<string, TextHighlight[]>; patternCategories?: Record<string, string> }> {
    // `app` is one app id, or several comma-separated (the web's colour filter: every app of one brand colour).
    const appIds = query.app?.split(',').map((id) => id.trim()).filter(Boolean);
    let screens = this.filterScreens(await this.loader.getLibraryScreens(), { ...query, apps: appIds?.length ? appIds : undefined });
    if (query.version) screens = screens.filter((s) => s.version === query.version);
    // A pattern filter also says, for each screen, the category of the first included pattern it is in (a pick
    // saves as that pattern category).
    let categoryOf: Map<string, string> | null = null;
    if (query.pattern?.length || query.patternCategory?.length) {
      const patterns = (await this.loader.getPatterns()).filter(
        (p) => (!query.pattern?.length || query.pattern.includes('any') || query.pattern.includes(p.slug)) && (!query.patternCategory?.length || query.patternCategory.includes(p.category)),
      );
      categoryOf = new Map();
      for (const p of patterns) for (const id of p.screenIds) if (!categoryOf.has(id)) categoryOf.set(id, p.category);
      screens = screens.filter((s) => categoryOf!.has(s.id));
    }
    if (query.flow?.length) {
      const ids = new Set((await this.loader.getFlows()).filter((f) => query.flow.includes(f.id)).flatMap((f) => f.screenIds));
      screens = screens.filter((s) => ids.has(s.id));
    }
    const text = query.text?.trim().toLocaleLowerCase();
    if (text) {
      const texts = await Promise.all(screens.map((s) => this.screenText(s)));
      screens = screens.filter((_, i) => texts[i].includes(text));
    }

    if (query.q?.trim()) {
      const apps = await this.loader.getApps();
      const ranked = this.rankScreens(screens, query.q, apps);
      screens = ranked;
    } else {
      screens = this.sortScreens(screens, query.sort || 'curated');
    }

    const page: Page<InspirationScreen> & { textHighlights?: Record<string, TextHighlight[]>; patternCategories?: Record<string, string> } = this.paginate(screens, query.limit, query.offset);
    if (categoryOf) page.patternCategories = Object.fromEntries(page.items.map((s) => [s.id, categoryOf!.get(s.id) ?? '']));
    if (!text) return page;
    // The matching words, boxed, only for the page about to be shown.
    const terms = text.split(/\s+/).filter(Boolean);
    const textHighlights: Record<string, TextHighlight[]> = {};
    await Promise.all(
      page.items.map(async (screen) => {
        const { words } = await this.textInScreenshot(screen);
        textHighlights[screen.id] = words.filter(({ text: t }) => terms.some((term) => t.includes(term))).map(({ text: _t, ...box }) => box);
      }),
    );
    return { ...page, textHighlights };
  }

  /**
   * An app played as a prototype (its page's "Prototype" card): its newest capture on that platform, in capture
   * order, like a flow — one capture's screens, never every version of the whole app.
   */
  async appPrototype(slug: string, platform?: string) {
    const app = await this.loader.getApp(slug);
    if (!app) return null;
    const all = (await this.loader.getLibraryScreens()).filter((s) => s.appId === app.id && (!platform || s.platform === platform));
    const versions = app.versions.filter((v) => all.some((s) => s.version === v.id));
    const newest = versions.reduce<InspirationAppVersion | null>((best, v) => (!best || v.capturedAt > best.capturedAt ? v : best), null)?.id ?? null;
    const current = newest ? all.filter((s) => s.version === newest) : all;
    const screens = current.length ? current : all;
    return { app, screens };
  }

  /**
   * The screens around one, for a screen preview's stepping and its Nearby strip — never the whole app: the app's
   * screens on that platform in capture order, `radius` either side of it (or the part `offset`/`limit` asks for, as
   * the visitor steps on past the ends). A website's page or section: that capture's pages and sections, whole (one
   * site's capture, the page picker and its sections list need them).
   */
  async nearby(id: string, query: { radius?: number; offset?: number; limit?: number } = {}) {
    const screen = await this.loader.getScreen(id);
    if (!screen) return null;
    const own = (await this.loader.getScreens()).filter((s) => s.appId === screen.appId && s.platform === screen.platform);
    if (screen.site) {
      const capture = own.filter((s) => s.version === screen.version);
      return { items: capture, offset: 0, total: capture.length, index: capture.findIndex((s) => s.id === id) };
    }
    const index = own.findIndex((s) => s.id === id);
    const radius = Math.min(Math.max(Number(query.radius) || 30, 1), 100);
    const limit = Math.min(Math.max(Number(query.limit) || radius * 2 + 1, 1), 201);
    const offset = query.offset !== undefined && query.offset !== null && String(query.offset) !== '' ? Math.max(0, Number(query.offset) || 0) : Math.max(0, index - radius);
    return { items: own.slice(offset, offset + limit), offset, total: own.length, index };
  }

  /** What each app holds on these platforms (all, with none), keyed by app id: screen types, UI elements, flow categories, styles. */
  async appFacets(platforms?: string[]) {
    const on = (p: string) => !platforms || platforms.includes(p);
    const facets = new Map<string, { screens: Set<string>; ui: Set<string>; flows: Set<string>; looks: Set<string> }>();
    const of = (appId: string) => {
      let f = facets.get(appId);
      if (!f) facets.set(appId, (f = { screens: new Set(), ui: new Set(), flows: new Set(), looks: new Set() }));
      return f;
    };
    // Library screens only: a website's pages are not screens, so they never give an app a screen type or a look.
    for (const s of await this.loader.getLibraryScreens()) {
      if (!on(s.platform)) continue;
      const f = of(s.appId);
      if (s.screenType !== 'other') f.screens.add(s.screenType);
      for (const e of s.elements ?? []) f.ui.add(e);
      for (const v of s.style ?? []) f.looks.add(v);
    }
    for (const flow of await this.loader.getFlows()) {
      if (on(flow.platform) && flow.category) of(flow.appId).flows.add(flow.category);
    }
    const data: Record<string, Record<'screens' | 'ui' | 'flows' | 'looks', string[]>> = {};
    for (const [appId, f] of facets) {
      data[appId] = { screens: [...f.screens], ui: [...f.ui], flows: [...f.flows], looks: [...f.looks] };
    }
    return data;
  }

  /**
   * Screens like one being looked at, from other apps, best first (the screen view's Zoom out) — ranked here, so the
   * browser never loads every flow or a whole type. Candidates: a website's page or section meets the same kind and
   * type on other websites; any other screen, the first 80 of its type on its section (iOS, or the web). The best
   * match is the same step of the same kind of journey, then shared UI elements; one per app first.
   * (Ported from the site's similarScreens.ts.)
   */
  async similar(id: string, query: { flow?: string; limit?: number } = {}) {
    const current = await this.loader.getScreen(id);
    if (!current) return null;
    const limit = Math.min(Math.max(Number(query.limit) || 11, 1), 40);
    const siteType = current.site ? ((current.site.kind === 'section' ? current.site.sectionType : current.site.pageType) ?? 'other') : '';
    const candidates = current.site
      ? await this.getSiteScreens(current.site.kind === 'section' ? 'section' : 'page', siteType, 80)
      : (await this.getScreens({ platform: current.platform === 'ios' ? ['ios'] : ['webapp', 'site'], screenType: [current.screenType], sort: 'curated', limit: 80 })).items;
    // Each screen to the most specific journey it is a step of (the task over its section).
    const flows = await this.loader.getFlows();
    const index = new Map<string, InspirationFlow>();
    for (const flow of flows) {
      for (const sid of flow.screenIds) {
        const had = index.get(sid);
        if (!had || (flow.parentId && !had.parentId)) index.set(sid, flow);
      }
    }
    const asked = query.flow ? flows.find((f) => f.id === query.flow) ?? null : null;
    const currentFlow = index.get(current.id) ?? asked;
    return rankSimilar(current, currentFlow ?? null, candidates, (sid) => index.get(sid) ?? null, limit);
  }

  /**
   * An app's page, without its screens: which platforms it is on (each with its counts and up to 4 preview
   * pictures), the versions of the one on show, every tab's number, the UI element / pattern / screen-type numbers
   * its pills show, its flows (names and steps, no screens), and a small even sample of screens for the palette.
   * The grids then ask the screens list (`app`, `version`, …) a batch at a time.
   */
  async appOverview(slug: string, askedPlatform?: string, askedVersion?: string) {
    const app = await this.loader.getApp(slug);
    if (!app) return null;
    const all = (await this.loader.getScreens()).filter((s) => s.appId === app.id);
    const order = ['ios', 'webapp', 'site'];
    const present = order.filter((p) => all.some((s) => s.platform === p));
    const asked = askedPlatform === 'web' ? present.find((p) => p !== 'ios') : askedPlatform;
    const platform = asked && present.includes(asked) ? asked : present[0] ?? app.platforms[0];
    const isPage = (s: InspirationScreen) => s.site?.kind !== 'section';
    const platforms = present.map((p) => {
      const theirs = all.filter((s) => s.platform === p);
      const picked = app.cardScreens.map((id) => theirs.find((s) => s.id === id)).filter(Boolean) as InspirationScreen[];
      return {
        platform: p,
        screens: p === 'site' ? 0 : theirs.length,
        pages: p === 'site' ? theirs.filter(isPage).length : 0,
        sections: p === 'site' ? theirs.filter((s) => !isPage(s)).length : 0,
        preview: (p === 'site' ? theirs.filter(isPage) : picked.length ? picked : theirs).slice(0, 4),
      };
    });
    const onPlatform = all.filter((s) => s.platform === platform);
    const versions = app.versions.filter((v) => onPlatform.some((s) => s.version === v.id));
    const newest = versions.reduce<InspirationAppVersion | null>((best, v) => (!best || v.capturedAt > best.capturedAt ? v : best), null);
    const version = askedVersion && versions.some((v) => v.id === askedVersion) ? askedVersion : newest?.id ?? '';
    const shown = version ? onPlatform.filter((s) => s.version === version) : onPlatform;
    const shownIds = new Set(shown.map((s) => s.id));
    const flows = (await this.loader.getFlows()).filter((f) => f.appId === app.id && f.platform === platform && (!version || !f.version || f.version === version));
    const patterns = await this.loader.getPatterns();
    const tally = (values: string[]) => {
      const counts = new Map<string, number>();
      for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
      return [...counts.entries()].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
    };
    const patternIds = new Set(patterns.flatMap((p) => p.screenIds));
    const byCategory = new Map<string, Set<string>>();
    for (const p of patterns) for (const id of p.screenIds) if (shownIds.has(id)) byCategory.set(p.category, (byCategory.get(p.category) ?? new Set()).add(id));
    const sampleFrom = platform === 'site' ? shown.filter(isPage) : shown;
    const every = Math.max(1, Math.ceil(sampleFrom.length / 24));
    return {
      app: {
        ...app,
        platforms: [platform],
        versions: versions.map((v) => ({ ...v, isLatest: v.id === newest?.id })),
        currentVersion: newest?.id ?? null,
        screenCount: platform === 'site' ? onPlatform.filter(isPage).length : onPlatform.length,
        flowCount: (await this.loader.getFlows()).filter((f) => f.appId === app.id && f.platform === platform && isJourney(f)).length,
        cardScreens: app.cardScreens.filter((id) => onPlatform.some((s) => s.id === id)),
      },
      platform,
      platforms,
      version,
      counts: {
        screens: platform === 'site' ? 0 : shown.length,
        elementScreens: shown.filter((s) => s.elements.length > 0).length,
        patternScreens: shown.filter((s) => patternIds.has(s.id)).length,
        // Patterns found on any shown screen (the palette's "22 patterns").
        patterns: patterns.filter((p) => p.screenIds.some((id) => shownIds.has(id))).length,
        journeys: flows.filter(isJourney).length,
        downloadable: shown.filter((s) => s.downloadable).length,
        pages: platform === 'site' ? shown.filter(isPage).length : 0,
        sections: platform === 'site' ? shown.filter((s) => !isPage(s)).length : 0,
      },
      elements: tally(shown.flatMap((s) => s.elements)),
      patternCategories: [...byCategory.entries()].map(([value, ids]) => ({ value, count: ids.size })).sort((a, b) => b.count - a.count),
      types: tally(shown.map((s) => (s.screenType === 'other' ? '' : s.screenType))),
      pageTypes: platform === 'site' ? tally(shown.filter(isPage).map((s) => s.site?.pageType ?? 'other')) : [],
      sectionTypes: platform === 'site' ? tally(shown.filter((s) => !isPage(s)).map((s) => s.site?.sectionType ?? 'content')) : [],
      flows,
      paletteSample: sampleFrom.filter((_, i) => i % every === 0).slice(0, 24),
    };
  }

  /**
   * The Patterns page's numbers (never the screens): per category and per pattern, how many distinct screens on
   * these platforms (of these apps, for the colour filter) — the pattern counts within the picked categories.
   */
  async patternCounts(platforms?: string[], apps?: string[], categories?: string[]) {
    const on = new Set(
      (await this.loader.getLibraryScreens())
        .filter((s) => (!platforms?.length || platforms.includes(s.platform)) && (!apps?.length || apps.includes(s.appId)))
        .map((s) => s.id),
    );
    const patterns = await this.loader.getPatterns();
    const byCategory = new Map<string, Set<string>>();
    const byPattern: { slug: string; name: string; category: string; count: number }[] = [];
    const all = new Set<string>();
    for (const p of patterns) {
      const ids = p.screenIds.filter((id) => on.has(id));
      const cat = byCategory.get(p.category) ?? new Set<string>();
      ids.forEach((id) => { cat.add(id); all.add(id); });
      byCategory.set(p.category, cat);
      if (ids.length && (!categories?.length || categories.includes(p.category))) byPattern.push({ slug: p.slug, name: p.name, category: p.category, count: ids.length });
    }
    return {
      total: all.size,
      categories: [...byCategory.entries()].filter(([, ids]) => ids.size).map(([category, ids]) => ({ category, count: ids.size })).sort((a, b) => b.count - a.count),
      patterns: byPattern.sort((a, b) => b.count - a.count),
    };
  }

  /**
   * Compare's two small answers, so it never fetches a whole type: which apps have screens whose main type is
   * `type` on these platforms (each with how many, most first), and one app's screens of that type.
   */
  /**
   * The apps with screens of this main type (and how many each), most first, a batch at a time with the total.
   * `first` (an app id or slug — the one Compare was asked for) leads the list when it has this type.
   */
  async typeApps(type: string, platforms?: string[], exclude?: string, page: { offset?: number; limit?: number; first?: string } = {}) {
    const counts = new Map<string, number>();
    for (const s of await this.loader.getLibraryScreens()) {
      if (s.screenType !== type || s.appId === exclude || (platforms?.length && !platforms.includes(s.platform))) continue;
      counts.set(s.appId, (counts.get(s.appId) ?? 0) + 1);
    }
    let list = [...counts.entries()].map(([appId, count]) => ({ appId, count })).sort((a, b) => b.count - a.count || a.appId.localeCompare(b.appId));
    const firstId = page.first ? (await this.loader.getApp(page.first))?.id ?? page.first : undefined;
    const lead = firstId ? list.find((e) => e.appId === firstId) : undefined;
    if (lead) list = [lead, ...list.filter((e) => e !== lead)];
    return this.paginate(list, page.limit ?? 24, page.offset);
  }

  async typeScreens(type: string, appId: string, platforms?: string[], version?: string): Promise<InspirationScreen[]> {
    const own = (await this.loader.getLibraryScreens()).filter(
      (s) => s.appId === appId && s.screenType === type && (!platforms?.length || platforms.includes(s.platform)) && (!version || s.version === version),
    );
    return this.sortScreens(own, 'curated');
  }

  async getApps(industry?: string, sort?: 'newest' | 'oldest' | 'az' | 'rating'): Promise<InspirationApp[]> {
    let apps = await this.loader.getApps();
    if (industry) apps = apps.filter((a) => a.industry === industry);

    if (sort === 'az') {
      apps = [...apps].sort((a, b) => a.name.localeCompare(b.name));
    } else if (sort === 'newest' || sort === 'oldest') {
      // An app has no timestamp of its own — "newest"/"oldest" go by the
      // latest/earliest capturedAt among its own screens, the same signal
      // getScreens' own newest/oldest sort already orders by. Apps with no
      // dated screens have no ordering signal either way, so they sort last
      // regardless of direction rather than jumping to the front for "oldest".
      const screens = await this.loader.getScreens();
      const timesByApp = new Map<string, number[]>();
      for (const screen of screens) {
        if (!screen.capturedAt) continue;
        const ms = new Date(screen.capturedAt).getTime();
        if (Number.isNaN(ms)) continue;
        if (!timesByApp.has(screen.appId)) timesByApp.set(screen.appId, []);
        timesByApp.get(screen.appId)!.push(ms);
      }
      const metric = (id: string) => {
        const times = timesByApp.get(id);
        if (!times?.length) return null;
        return sort === 'newest' ? Math.max(...times) : Math.min(...times);
      };
      apps = [...apps].sort((a, b) => {
        const ma = metric(a.id);
        const mb = metric(b.id);
        if (ma === null || mb === null) return ma === mb ? 0 : ma === null ? 1 : -1;
        return sort === 'newest' ? mb - ma : ma - mb;
      });
    } else if (sort === 'rating') {
      // Unrated apps (both fields null) sort last, ordered by score then by
      // how many ratings back it up.
      apps = [...apps].sort((a, b) => {
        if (a.rating === null || b.rating === null) return a.rating === b.rating ? 0 : a.rating === null ? 1 : -1;
        return b.rating - a.rating || (b.ratingCount ?? 0) - (a.ratingCount ?? 0);
      });
    }

    return apps;
  }

  async getApp(slug: string) {
    const app = await this.loader.getApp(slug);
    if (!app) return null;
    const screens = (await this.loader.getScreens()).filter((s) => s.appId === app.id);
    const flows = (await this.loader.getFlows()).filter((f) => f.appId === app.id);
    const patterns = (await this.loader.getPatterns()).filter((p) =>
      p.screenIds.some((id) => screens.some((s) => s.id === id)),
    );
    return { app, screens, flows, patterns };
  }

  async getScreen(id: string) {
    const screen = await this.loader.getScreen(id);
    if (!screen) return null;
    const app = await this.loader.getApp(screen.appId);
    // The flows a screen is a step of — never a section title (journeys.ts).
    const flows = (await this.loader.getFlows()).filter((f) => f.screenIds.includes(id) && isJourney(f));
    const patterns = (await this.loader.getPatterns()).filter((p) => p.screenIds.includes(id));
    return { screen, app, flows, patterns };
  }

  async getFlows(category?: string, platform?: string): Promise<InspirationFlow[]> {
    let flows = await this.loader.getFlows();
    if (category) flows = flows.filter((f) => f.category === category);
    if (platform) flows = flows.filter((f) => f.platform === platform);
    return flows;
  }

  async getFlow(id: string) {
    const flow = await this.loader.getFlow(id);
    if (!flow) return null;
    const screens = await this.resolveScreens(flow.screenIds);
    const app = await this.loader.getApp(flow.appId);
    return { flow, screens, app };
  }

  async getPatterns(category?: string): Promise<InspirationPattern[]> {
    const patterns = await this.loader.getPatterns();
    return category ? patterns.filter((p) => p.category === category) : patterns;
  }

  async getPattern(slug: string) {
    const pattern = await this.loader.getPattern(slug);
    if (!pattern) return null;
    return { pattern, screens: await this.resolveScreens(pattern.screenIds) };
  }

  async getElements(platforms?: string[]) {
    // Unscoped, the manifest already holds the library-wide counts. Scoped, count the
    // screens on those platforms — the same numbers the Explore lists use.
    if (platforms?.length) {
      const on = new Set(platforms);
      const counts: Record<string, number> = {};
      for (const s of await this.loader.getLibraryScreens()) {
        if (!on.has(s.platform)) continue;
        for (const e of s.elements) counts[e] = (counts[e] ?? 0) + 1;
      }
      return Object.entries(counts)
        .map(([kind, count]) => ({ kind, count }))
        .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
    }
    const manifest = await this.loader.getManifest();
    return Object.entries(manifest.elementCounts)
      .map(([kind, count]) => ({ kind, count }))
      .sort((a, b) => b.count - a.count);
  }

  /**
   * One tab of a search, a batch at a time with the exact total — the Search page's Apps, Flows (each with its
   * screens) and Patterns (the screens those patterns were found on, the same filters applied). The search itself is
   * the same as /search; only the slice is sent. `category` narrows Patterns to those pattern categories; the first
   * batch (`numbers`) brings the category pill's numbers (each category's screens on these platforms).
   */
  async searchList(q: string, kind: 'apps' | 'flows' | 'patterns' | 'result-apps', filters: SearchFilters, literal: boolean, opts: { offset?: number; limit?: number; category?: string[]; numbers?: boolean; name?: string } = {}) {
    const found = await this.search(q, 0, 0, filters, literal);
    const offset = Math.max(0, Number(opts.offset) || 0);
    const limit = Math.min(Math.max(Number(opts.limit) || 12, 1), 60);
    const pageOf = <T>(list: T[]) => ({ items: list.slice(offset, offset + limit), total: list.length, offset, limit, nextOffset: offset + limit < list.length ? offset + limit : null });
    if (kind === 'apps') return pageOf(found.apps);
    if (kind === 'result-apps') {
      // The App filter's choices: every app in the results (before the app filter), by name — a batch at a time,
      // narrowed by the words typed in its search box.
      const ids = new Set((found as { resultAppIds?: string[] }).resultAppIds ?? []);
      const words = opts.name?.trim().toLowerCase();
      const apps = (await this.loader.getApps()).filter((a) => ids.has(a.id) && (!words || a.name.toLowerCase().includes(words))).sort((a, b) => a.name.localeCompare(b.name));
      return pageOf(apps);
    }
    if (kind === 'flows') {
      const page = pageOf(found.flows as InspirationFlow[]);
      const items = await Promise.all(page.items.map(async (flow) => ({ flow, screens: await this.resolveScreens(flow.screenIds) })));
      return { ...page, items };
    }
    const patterns = found.patterns as { screenIds: string[]; category: string }[];
    const onPlatform = (id: string) => !filters.platform?.length || filters.platform.includes(/-(ios|webapp|site)-versions-/.exec(id)?.[1] ?? '');
    const picked = opts.category?.length ? patterns.filter((p) => opts.category!.includes(p.category)) : patterns;
    const categoryOf = new Map<string, string>();
    for (const p of picked) for (const id of p.screenIds) if (!categoryOf.has(id)) categoryOf.set(id, p.category);
    // Every capture, not only the newest: a pattern can point at an older one (as patternScreenTotal counts them).
    const byId = new Map((await this.loader.getScreens()).filter((sc) => categoryOf.has(sc.id)).map((sc) => [sc.id, sc]));
    const ordered = [...categoryOf.keys()].map((id) => byId.get(id)).filter((sc): sc is InspirationScreen => Boolean(sc));
    const page = pageOf(this.filterScreens(ordered, filters));
    const numbers = opts.numbers
      ? Object.entries(
          patterns.reduce<Record<string, Set<string>>>((acc, p) => {
            const ids = (acc[p.category] ??= new Set());
            for (const id of p.screenIds) if (onPlatform(id)) ids.add(id);
            return acc;
          }, {}),
        )
          .map(([category, ids]) => ({ value: category, count: ids.size }))
          .sort((x, y) => y.count - x.count)
      : undefined;
    return { ...page, patternCategories: Object.fromEntries(page.items.map((sc) => [sc.id, categoryOf.get(sc.id) ?? ''])), numbers };
  }

  async resolveScreens(ids: string[]): Promise<InspirationScreen[]> {
    const out: InspirationScreen[] = [];
    for (const id of ids) {
      const screen = await this.loader.getScreen(id);
      if (screen) out.push(screen);
    }
    return out;
  }

  async getAnalysis(screenId: string) {
    return this.loader.getAnalysis(screenId);
  }

  /**
   * Similar screens, scored on the facets we actually store. This is a
   * metadata neighbourhood, not a visual embedding — the response says so, so
   * the UI can label it honestly.
   */
  async getSimilar(screenId: string, limit = 12) {
    const screen = await this.loader.getScreen(screenId);
    if (!screen) return null;
    // A website page or section has its own, website-only list (site-screens); app screens are never "similar" to it.
    if (screen.site) return { basis: 'metadata', items: [] };
    const screens = await this.loader.getLibraryScreens();
    const items = screens
      // Platforms never mix: an iOS screen meets iOS screens, a Web App screen Web App screens.
      .filter((s) => s.id !== screenId && s.platform === screen.platform)
      .map((s) => {
        let score = 0;
        if (s.screenType === screen.screenType) score += 5;
        if (s.fineType && s.fineType === screen.fineType && s.fineType !== s.screenType) score += 2;
        score += (s.states || []).filter((v) => (screen.states || []).includes(v)).length * 2;
        if (s.industry === screen.industry) score += 3;
        if (s.platform === screen.platform) score += 2;
        score += s.style.filter((v) => screen.style.includes(v)).length * 1.5;
        score += s.elements.filter((v) => screen.elements.includes(v)).length * 0.5;
        score += s.tags.filter((v) => screen.tags.includes(v)).length * 0.25;
        if (s.appId === screen.appId) score -= 2;
        return { s, score };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((r) => r.s);
    return { basis: 'metadata', items };
  }

  /**
   * `literal` reads every word as plain text: nothing is taken to mean a screen type, category, style or state.
   * The search page uses it once it has turned what a query names into visible filters, so the words don't keep
   * narrowing the results behind those filters' backs.
   */
  async search(q: string, limit = 50, offset = 0, filters: SearchFilters = {}, literal = false, inText?: string) {
    const [allScreens, allApps, allFlows, patterns] = await Promise.all([
      this.loader.getLibraryScreens(),
      this.loader.getApps(),
      this.loader.getFlows(),
      this.loader.getPatterns(),
    ]);

    const intent = this.interpret(q, literal ? { taxonomy: LITERAL_TAXONOMY } : await this.loader.getManifest());
    if (!intent.terms.length) {
      return { intent, apps: [], screens: [], flows: [], patterns: [], total: 0 };
    }

    // Rank every screen first, so how the query is read doesn't depend on which screens the filters leave in;
    // then the filters narrow the ranked list. Filters also narrow apps (platform, industry, app set) and flows
    // (platform, app set).
    const rankedAll = this.rankScreens(allScreens, q, allApps, literal);
    const apps = allApps.filter(
      (a) =>
        (!filters.apps?.length || filters.apps.includes(a.id)) &&
        (!filters.platform?.length || filters.platform.some((p) => a.platforms.includes(p))) &&
        (!filters.industry?.length || filters.industry.includes(a.industry)),
    );
    // Found flows are flows, never section titles (journeys.ts): the Flows tab counts what it then shows.
    const flows = allFlows.filter(
      (f) => isJourney(f) && (!filters.apps?.length || filters.apps.includes(f.appId)) && (!filters.platform?.length || filters.platform.includes(f.platform)),
    );

    let rankedScreens = this.filterScreens(rankedAll, filters);
    // "Search text in screenshot" on the results: only those whose screenshot shows these words (every one counted).
    const textWords = inText?.trim().toLocaleLowerCase();
    if (textWords) {
      const texts = await Promise.all(rankedScreens.map((s) => this.screenText(s)));
      rankedScreens = rankedScreens.filter((_, i) => texts[i].includes(textWords));
    }
    // Counts per filter value among the matches, each dimension counted with every *other* filter applied — so
    // a pill lists every value the results hold (new ones included) and how many screens picking it would show.
    // A value already picked counts its own screens; one not picked counts what the page shows once it is added
    // to the picks (a screen of any picked value, or of this one) — so its number is what clicking it shows.
    const facets = {
      screenTypes: this.facetCounts(this.filterScreens(rankedAll, { ...filters, screenType: undefined }), (s) => s.screenTypes ?? [s.screenType], filters.screenType),
      states: this.facetCounts(this.filterScreens(rankedAll, { ...filters, state: undefined }), (s) => s.states, filters.state),
      industries: this.facetCounts(this.filterScreens(rankedAll, { ...filters, industry: undefined }), (s) => [s.industry], filters.industry),
      styles: this.facetCounts(this.filterScreens(rankedAll, { ...filters, style: undefined }), (s) => s.style, filters.style),
      elements: this.facetCounts(this.filterScreens(rankedAll, { ...filters, element: undefined }), (s) => s.elements, filters.element),
    };
    const matchedApps = apps.filter((a) => {
      if (intent.industries.length && !intent.industries.includes(a.industry)) return false;
      const hay = `${a.name} ${a.tagline || ''}`.toLowerCase();
      return intent.industries.includes(a.industry) || intent.free.some((t) => hay.includes(t));
    });
    const screenIds = new Set(rankedScreens.map((s) => s.id));
    const matchedFlows = flows.filter(
      (f) =>
        f.screenIds.some((id) => screenIds.has(id)) ||
        intent.free.some((t) => f.name.toLowerCase().includes(t)),
    );
    const matchedPatterns = patterns.filter((p) => {
      const hay = `${p.name} ${p.category} ${p.tags.join(' ')}`.toLowerCase();
      return intent.free.some((t) => hay.includes(t)) || intent.screenTypes.some((t) => p.tags.includes(t));
    });

    // Every app in the results before the app filter (the App pill's choices), as ids — never the apps themselves.
    const pickable = new Set<string>([
      ...allApps
        .filter((a) => (!filters.platform?.length || filters.platform.some((p) => a.platforms.includes(p))) && (!filters.industry?.length || filters.industry.includes(a.industry)))
        .filter((a) => {
          if (intent.industries.length && !intent.industries.includes(a.industry)) return false;
          const hay = `${a.name} ${a.tagline || ''}`.toLowerCase();
          return intent.industries.includes(a.industry) || intent.free.some((t) => hay.includes(t));
        })
        .map((a) => a.id),
      ...this.filterScreens(rankedAll, { ...filters, apps: undefined }).map((s) => s.appId),
      ...allFlows.filter((f) => isJourney(f) && (!filters.platform?.length || filters.platform.includes(f.platform)) && (f.screenIds.some((id) => screenIds.has(id)) || intent.free.some((t) => f.name.toLowerCase().includes(t)))).map((f) => f.appId),
    ]);
    const shown = rankedScreens.slice(offset, offset + limit);
    let textHighlights: Record<string, TextHighlight[]> | undefined;
    if (textWords) {
      const terms = textWords.split(/\s+/).filter(Boolean);
      textHighlights = {};
      await Promise.all(
        shown.map(async (screen) => {
          const { words } = await this.textInScreenshot(screen);
          textHighlights![screen.id] = words.filter(({ text: t }) => terms.some((term) => t.includes(term))).map(({ text: _t, ...box }) => box);
        }),
      );
    }
    return {
      intent,
      apps: matchedApps,
      resultAppIds: [...pickable],
      textHighlights,
      screens: shown,
      flows: matchedFlows,
      patterns: matchedPatterns,
      total:
        matchedApps.length + rankedScreens.length + matchedFlows.length + matchedPatterns.length,
      screenTotal: rankedScreens.length,
      // The UI Elements tab's count: every result screen with recorded elements, not only the page sent.
      elementScreenTotal: rankedScreens.filter((s) => s.elements?.length).length,
      // The Patterns tab's count: the result patterns' screens that pass the same filters (the site shows them as
      // screens), counted here so it needn't fetch every one of them just to say how many.
      patternScreenTotal: await this.patternScreenTotal(matchedPatterns, filters),
      facets,
    };
  }

  /** How many screens carry each value, counting a screen once per value. */
  /** One filter's counts (see the search's facets): own counts, and for a value not picked, the picks plus it. */
  private facetCounts(base: InspirationScreen[], valuesOf: (s: InspirationScreen) => string[] | undefined, picked?: string[]): Record<string, number> {
    const own = this.tally(base.map(valuesOf));
    if (!picked?.length) return own;
    const onPicked = base.filter((s) => (valuesOf(s) ?? []).some((v) => picked.includes(v)));
    const out: Record<string, number> = {};
    for (const v of Object.keys(own)) {
      out[v] = picked.includes(v) ? own[v] : onPicked.length + base.filter((s) => { const vs = valuesOf(s) ?? []; return vs.includes(v) && !vs.some((x) => picked.includes(x)); }).length;
    }
    return out;
  }

  private tally(valuesPerScreen: (string[] | undefined)[]): Record<string, number> {
    const out: Record<string, number> = {};
    for (const values of valuesPerScreen) for (const v of new Set(values ?? [])) if (v) out[v] = (out[v] ?? 0) + 1;
    return out;
  }

  /** OCR-backed search is opt-in: the regular search remains metadata-only. */
  /**
   * Text in screenshots, a page at a time (`offset`, `limit`) with the exact total. `filters` narrow the screens
   * first (type, state, industry, style, element, apps), so the total is what the page then shows — never "the
   * first 200 matches, filtered in the browser".
   */
  async searchScreenshotText(q: string, limit = 50, offset = 0, appId?: string, platforms?: string[], filters: SearchFilters = {}) {
    // One platform's screens, never mixed: iOS, Web Apps — or Sites, whose text is read from their sections (a
    // whole page is one very tall picture, and its sections hold all of it).
    const wanted = platforms?.length ? platforms : null;
    const sitesOnly = Boolean(wanted?.every((platform) => platform === 'site'));
    const [library, manifest] = await Promise.all([
      sitesOnly ? this.loader.getScreens().then((all) => all.filter((screen) => screen.site?.kind === 'section')) : this.loader.getLibraryScreens(),
      this.loader.getManifest(),
    ]);
    const allScreens = wanted ? library.filter((screen) => wanted.includes(screen.platform)) : library;
    const screens = this.filterScreens(appId ? allScreens.filter((screen) => screen.appId === appId) : allScreens, { ...filters, platform: undefined });
    const intent = this.interpret(q, manifest);
    const query = q.trim().toLocaleLowerCase();
    const queryTerms = query.split(/\s+/).filter(Boolean);
    if (!query) {
      return { intent, apps: [], screens: [], flows: [], patterns: [], total: 0, screenTotal: 0 };
    }

    // The text was read when the screen was ingested and lives in its analysis
    // record, so finding matches is only a string comparison.
    const texts = await Promise.all(screens.map((screen) => this.screenText(screen)));
    // Spread across apps, as every search's results are: one app's 31 screens never fill the first page.
    const matchedScreens = this.interleaveByApp(screens.filter((_, index) => texts[index].includes(query)));

    // Word boxes are only worth working out for the page about to be shown.
    const page = matchedScreens.slice(offset, offset + limit);
    const textHighlights: Record<string, TextHighlight[]> = {};
    await Promise.all(
      page.map(async (screen) => {
        const { words } = await this.textInScreenshot(screen);
        textHighlights[screen.id] = words
          .filter(({ text }) => queryTerms.some((term) => text.includes(term)))
          .map(({ text: _text, ...highlight }) => highlight);
      }),
    );

    return {
      intent,
      apps: [],
      screens: page,
      flows: [],
      patterns: [],
      total: matchedScreens.length,
      screenTotal: matchedScreens.length,
      textHighlights,
    };
  }

  // ─── internals ────────────────────────────────────────────────────────────

  /** The words on a screen: from its analysis record, else read from the image. */
  private async screenText(screen: InspirationScreen): Promise<string> {
    const analysis = await this.loader.getAnalysis(screen.id);
    if (typeof analysis?.text === 'string') return analysis.text.toLocaleLowerCase();
    return (await this.textInScreenshot(screen)).text;
  }

  // The words on a screen with their positions: saved once (data/inspirations/words), so the image is only read
  // the first time — for word positions, and for screens whose analysis record carries no text.
  private textInScreenshot(screen: InspirationScreen): Promise<RecognizedScreenshot> {
    const cached = this.screenshotText.get(screen.id);
    if (cached) return cached;

    const extraction = (async (): Promise<RecognizedScreenshot> => {
      const stored = await this.loader.getWords(screen.id);
      if (stored) return { text: stored.text, words: stored.words };
      const recognized = await this.recognize(screen);
      // An empty result from a failed read isn't saved, so the screen is tried again next time.
      if (recognized.text || recognized.words.length) await this.loader.saveWords(screen.id, recognized.words, recognized.text);
      return recognized;
    })();
    this.screenshotText.set(screen.id, extraction);
    return extraction;
  }

  private recognize(screen: InspirationScreen): Promise<RecognizedScreenshot> {
    return (async (): Promise<RecognizedScreenshot> => {
      const file = await this.loader.resolveServableFile(`screens/${screen.file}`);
      if (!file) return { text: '', words: [] };
      try {
        const scheduler = await this.scheduler();
        const { data } = await scheduler.addJob('recognize', file, {}, { text: true, tsv: true });
        return {
          text: data.text.toLocaleLowerCase(),
          words: this.ocrWords(data.tsv ?? '', screen),
        };
      } catch {
        return { text: '', words: [] };
      }
    })();
  }

  private ocrWords(tsv: string, screen: InspirationScreen): RecognizedScreenshot['words'] {
    return tsv.split('\n').slice(1).flatMap((line) => {
      const [level, , , , , , left, top, width, height, , text] = line.split('\t');
      if (level !== '5' || !text?.trim()) return [];
      const x = Number(left);
      const y = Number(top);
      const w = Number(width);
      const h = Number(height);
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return [];
      return [{
        text: text.toLocaleLowerCase(),
        left: (x / screen.width) * 100,
        top: (y / screen.height) * 100,
        width: (w / screen.width) * 100,
        height: (h / screen.height) * 100,
      }];
    });
  }

  private interpret(raw: string, manifest: { taxonomy: any }) {
    const { platforms, screenTypes, industries, styles } = manifest.taxonomy;
    const states: string[] = manifest.taxonomy.states || [];
    const terms = raw
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/[^a-z0-9-]/g, ''))
      .filter((t) => t && !STOP.has(t));

    const intent = {
      raw: raw.trim(),
      terms,
      industries: [] as string[],
      screenTypes: [] as string[],
      platforms: [] as string[],
      styles: [] as string[],
      states: [] as string[],
      free: [] as string[],
    };

    const add = (list: string[], value: string) => {
      if (!list.includes(value)) list.push(value);
    };

    for (const term of terms) {
      const candidates = [term, ...(SYNONYMS[term] || [])];
      let matched = false;
      for (const c of candidates) {
        if (industries.includes(c)) { add(intent.industries, c); matched = true; }
        if (screenTypes.includes(c)) { add(intent.screenTypes, c); matched = true; }
        if (platforms.includes(c)) { add(intent.platforms, c); matched = true; }
        if (styles.includes(c)) { add(intent.styles, c); matched = true; }
        if (states.includes(c)) { add(intent.states, c); matched = true; }
      }
      if (!matched || term.length > 3) intent.free.push(term);
    }
    return intent;
  }

  /**
   * The search's screen ranking with each screen's score, for a caller that
   * orders equal scores itself — the MCP server mixes apps and prefers fuller
   * screens among equals. Same matching and filters as `search`.
   */
  async rankedScreens(q: string, filters: SearchFilters = {}): Promise<{ screen: InspirationScreen; score: number }[]> {
    const [allScreens, allApps] = await Promise.all([this.loader.getLibraryScreens(), this.loader.getApps()]);
    // Meaning-based relevance (word forms, same-meaning words, field weights),
    // scaled to 0–5 points against the best match and added to the usual score.
    const semantic = this.semanticIndex(allScreens, allApps).score(q);
    let best = 0;
    for (const value of semantic.values()) if (value > best) best = value;
    const boost = new Map<string, number>();
    if (best > 0) {
      for (const [id, value] of semantic) {
        const points = Math.round((5 * value) / best);
        if (points > 0) boost.set(id, points);
      }
    }
    // Soft: a word that hints at a type ("account" → settings) adds points but
    // does not throw other screens out — "create an account" is a sign-up. The
    // MCP tools have explicit filters for when a caller really means one type.
    const scored = this.scoreScreens(allScreens, q, allApps, false, boost, true);
    const kept = new Set(this.filterScreens(scored.map((r) => r.screen), filters).map((screen) => screen.id));
    return scored.filter((r) => kept.has(r.screen.id));
  }

  private rankScreens(screens: InspirationScreen[], q: string, apps: InspirationApp[], literal = false) {
    return this.scoreScreens(screens, q, apps, literal).map((r) => r.screen);
  }

  /** One index per loaded screen list; rebuilt when the library reloads. */
  private readonly semanticIndexes = new WeakMap<InspirationScreen[], SemanticIndex>();

  private semanticIndex(screens: InspirationScreen[], apps: InspirationApp[]): SemanticIndex {
    let index = this.semanticIndexes.get(screens);
    if (!index) {
      index = new SemanticIndex(screens, apps);
      this.semanticIndexes.set(screens, index);
    }
    return index;
  }

  private scoreScreens(screens: InspirationScreen[], q: string, apps: InspirationApp[], literal = false, boost?: Map<string, number>, soft = false) {
    const appNames = new Map(apps.map((a) => [a.id, a.name.toLowerCase()]));
    const taxonomy = literal ? LITERAL_TAXONOMY : {
      platforms: Array.from(new Set(screens.map((s) => s.platform))),
      screenTypes: Array.from(new Set(screens.map((s) => s.screenType))),
      industries: Array.from(new Set(screens.map((s) => s.industry))),
      styles: Array.from(new Set(screens.flatMap((s) => s.style))),
      states: Array.from(new Set(screens.flatMap((s) => s.states || []))),
    };
    const intent = this.interpret(q, { taxonomy });
    const hayOf = (screen: InspirationScreen) =>
      `${screen.name} ${screen.description || ''} ${screen.fineType || ''} ${screen.tags.join(' ')} ${appNames.get(screen.appId) || ''}`.toLowerCase();
    // A word nothing holds as typed may be an app's name with a small typo ("uxcl" is Uxcel): that app's screens
    // count for it. Only then, so a real word ("form") is never taken for a near name (Forest).
    const nearApps = new Map<string, Set<string>>();
    for (const term of intent.free) {
      if (term.length < 4 || screens.some((s) => hayOf(s).includes(term)) || apps.some((a) => squash(a.name).includes(squash(term)))) continue;
      const near = apps.filter((a) => nearName(a.name, term)).map((a) => a.id);
      if (near.length) nearApps.set(term, new Set(near));
    }

    const scored = screens
      .map((screen) => {
        // Soft mode treats these as hints (scored below) rather than filters.
        if (!soft) {
          if (intent.industries.length && !intent.industries.includes(screen.industry)) return null;
          if (intent.screenTypes.length && !intent.screenTypes.includes(screen.screenType)) return null;
          if (intent.platforms.length && !intent.platforms.includes(screen.platform)) return null;
          if (intent.styles.length && !intent.styles.some((s) => screen.style.includes(s))) return null;
          if (intent.states.length && !intent.states.some((s) => (screen.states || []).includes(s))) return null;
        }

        let score = 0;
        if (intent.industries.includes(screen.industry)) score += 3;
        if (intent.screenTypes.includes(screen.screenType)) score += 4;
        if (intent.platforms.includes(screen.platform)) score += 2;
        score += intent.styles.filter((s) => screen.style.includes(s)).length * 2;
        score += intent.states.filter((s) => (screen.states || []).includes(s)).length * 4;

        const hay = hayOf(screen);
        score += intent.free.filter((t) => hay.includes(t) || nearApps.get(t)?.has(screen.appId)).length;
        score += boost?.get(screen.id) ?? 0;

        return score > 0 ? { screen, score } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score || a.screen.id.localeCompare(b.screen.id));
    // Equally good matches mixed across apps, not one app's run after another in A–Z order (a "pricing" search
    // once opened on 13 Blinkist screens): the best still come first, each score's screens spread by app.
    const mixed: typeof scored = [];
    for (let i = 0; i < scored.length; ) {
      let j = i;
      while (j < scored.length && scored[j].score === scored[i].score) j++;
      const tier = new Map(scored.slice(i, j).map((r) => [r.screen.id, r]));
      for (const screen of this.interleaveByApp(scored.slice(i, j).map((r) => r.screen))) mixed.push(tier.get(screen.id));
      i = j;
    }
    return mixed;
  }

  private sortScreens(screens: InspirationScreen[], sort: string) {
    const list = [...screens];
    const byDate = (a: InspirationScreen, b: InspirationScreen) =>
      (b.capturedAt || '').localeCompare(a.capturedAt || '') || a.id.localeCompare(b.id);

    if (sort === 'newest') return list.sort(byDate);
    if (sort === 'oldest') return list.sort((a, b) => -byDate(a, b));
    if (sort === 'app') return list.sort((a, b) => a.appId.localeCompare(b.appId) || a.id.localeCompare(b.id));
    // As stored: an app's own capture order (onboarding first), as its page shows it.
    if (sort === 'stored') return list;
    return this.interleaveByApp(list.sort(byDate));
  }

  /** Spreads consecutive cards across apps so a gallery reads as curated. */
  private interleaveByApp(screens: InspirationScreen[]) {
    const buckets = new Map<string, InspirationScreen[]>();
    for (const s of screens) {
      if (!buckets.has(s.appId)) buckets.set(s.appId, []);
      buckets.get(s.appId).push(s);
    }
    const lists = Array.from(buckets.values());
    const out: InspirationScreen[] = [];
    let remaining = screens.length;
    let i = 0;
    while (remaining > 0) {
      const list = lists[i % lists.length];
      if (list.length) {
        out.push(list.shift());
        remaining--;
      }
      i++;
    }
    return out;
  }

  private paginate<T>(items: T[], limit = 30, offset = 0): Page<T> {
    const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 200);
    const safeOffset = Math.max(Number(offset) || 0, 0);
    const page = items.slice(safeOffset, safeOffset + safeLimit);
    const next = safeOffset + safeLimit;
    return {
      items: page,
      total: items.length,
      limit: safeLimit,
      offset: safeOffset,
      nextOffset: next < items.length ? next : null,
    };
  }
}
