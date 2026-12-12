import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { existsSync } from 'fs';
import { hueOf, logoTint, type PaletteHue } from './logo-colour';
import { ConfigService } from '@nestjs/config';
import { mkdir, readFile, rename, stat, writeFile } from 'fs/promises';
import { join, resolve, sep } from 'path';
import { readLibrarySettings, STORE_DIR_NAME, type StoreShotSet } from './manifest.builder';

/**
 * Loads data/inspirations/manifest.json — the index the build script writes
 * from what is actually stored on disk.
 *
 * The manifest is small (metadata only, no image bytes) so it is held in
 * memory and reloaded when its mtime changes, which lets an ingest run appear
 * without a restart.
 */

export interface InspirationScreen {
  id: string;
  appId: string;
  name: string;
  file: string;
  url: string;
  width: number;
  height: number;
  bytes: number;
  platform: string;
  screenType: string;
  /** Every type the screen is, the main one (screenType) first — up to five. */
  screenTypes: string[];
  /** The crawler's finer type (e.g. `coach_mark`, `otp`), when recorded. */
  fineType: string;
  /** Conditions the screen is in: loading, empty, modal, … */
  states: string[];
  description: string;
  /** What the screen is for, in a sentence, when a researcher wrote one. */
  purpose: string | null;
  /** The one thing a person mostly does on the screen, as an imperative. */
  primaryAction: string | null;
  capture: {
    atSeconds: number | null;
    holdSeconds: number | null;
    brief: boolean;
    visits: number | null;
    overlayOf: string | null;
    loadingOf: string | null;
    scrolledFrom: string | null;
  } | null;
  industry: string;
  tags: string[];
  elements: string[];
  style: string[];
  capturedAt: string | null;
  /** Which dated capture this screen belongs to, e.g. "2026-09-29". */
  version: string;
  /**
   * Web (sites) only: a whole page (`kind: 'page'`, what it is in `pageType`) or one part of a page
   * (`kind: 'section'`, `sectionType`, its page in `parentId`, where it sits as shares of the page's height).
   * Absent on Web Apps and iOS screens.
   */
  site?: {
    kind: 'page' | 'section';
    pageType: string;
    sectionType: string | null;
    parentId: string | null;
    top: number | null;
    height: number | null;
    pageUrl: string | null;
    heading?: string | null;
    customName?: string | null;
    navFrom?: string | null;
    footerFrom?: string | null;
  };
  hasAnalysis: boolean;
  downloadable: boolean;
  source: {
    url: string | null;
    license: string | null;
    licenseUrl: string | null;
    attribution: string | null;
    permission: string | null;
  };
}

export interface InspirationAppVersion {
  id: string;
  /** "29 Sep 2026" — precomputed so every consumer shows the same label. */
  label: string;
  capturedAt: string;
  /** Whether this is the newest version by date — drives the "Latest" label. */
  isLatest: boolean;
  /** The platforms this upload has screens on. */
  platforms?: string[];
}

export interface InspirationApp {
  id: string;
  name: string;
  slug: string;
  industry: string;
  platforms: string[];
  website: string | null;
  tagline: string | null;
  logo: string | null;
  /** The logo's colour, "rgb(r, g, b)" or null for a colourless mark, and its hue (logo-colour.ts) — set once read. */
  tint?: string | null;
  hue?: PaletteHue;
  screenCount: number;
  flowCount: number;
  /** Screens and flows per platform the app is on. */
  platformCounts?: Record<string, { screens: number; flows: number }>;
  license: string | null;
  attribution: string;
  rating: number | null;
  ratingCount: number | null;
  versions: InspirationAppVersion[];
  currentVersion: string | null;
  /** Screen ids the admin picked for the app card's carousel, in order; empty when the card chooses for itself. */
  cardScreens: string[];
  /** The newest store screenshots per platform (see `readStoreShots`); a platform without any is absent. */
  storeShots?: Record<string, StoreShotSet>;
}

export interface InspirationFlow {
  id: string;
  appId: string;
  name: string;
  category: string;
  platform: string;
  screenIds: string[];
  /** The flow this one branches from, for the nested flow tree; null at the top level. */
  parentId: string | null;
  /** Each step with the move that led to it from the step before, when recorded. */
  steps?: { screenId: string; action: { kind: string; label: string | null } | null }[];
  /** One sentence on what the person does across the journey, when written. */
  summary?: string | null;
  /** Its standard kind (Logging In, Browsing Home…) from flow-kinds.json, when tagged; the search groups by it. */
  kind?: string | null;
  /** Which capture this flow's screens belong to; null if it has none. */
  version?: string | null;
  /** A section title (one screen, other flows under it): a heading in the app's flow map, never a flow (journeys.ts). */
  heading?: boolean;
}

export interface InspirationPattern {
  id: string;
  slug: string;
  name: string;
  category: string;
  description: string;
  tags: string[];
  screenIds: string[];
}

export interface InspirationsManifest {
  version: number;
  generatedAt: string;
  counts: Record<string, number>;
  taxonomy: {
    platforms: string[];
    screenTypes: string[];
    states: string[];
    industries: string[];
    styles: string[];
    elements: string[];
    flowCategories: string[];
  };
  apps: InspirationApp[];
  screens: InspirationScreen[];
  flows: InspirationFlow[];
  patterns: InspirationPattern[];
  elementCounts: Record<string, number>;
  /** General settings from `settings.json`; missing in a manifest built before they existed. */
  settings?: { freshness: { newDays: number; updatedDays: number }; newThisWeek?: Record<'added' | 'order', { ios: string[]; webs: string[] }> };
}

const EMPTY_MANIFEST: InspirationsManifest = {
  version: 1,
  generatedAt: new Date(0).toISOString(),
  counts: { apps: 0, screens: 0, flows: 0, patterns: 0, 'ui-elements': 0 },
  taxonomy: { platforms: [], screenTypes: [], states: [], industries: [], styles: [], elements: [], flowCategories: [] },
  apps: [],
  screens: [],
  flows: [],
  patterns: [],
  elementCounts: {},
};

@Injectable()
export class LoaderService implements OnModuleInit {
  private readonly logger = new Logger(LoaderService.name);
  private readonly dataRoot: string;
  private readonly root: string;

  private manifest: InspirationsManifest = EMPTY_MANIFEST;
  private manifestMtime = 0;
  private lastChecked = 0;

  private screensById = new Map<string, InspirationScreen>();
  private appsBySlug = new Map<string, InspirationApp>();
  private flowsById = new Map<string, InspirationFlow>();
  private patternsBySlug = new Map<string, InspirationPattern>();
  /** Published file path → absolute path. The only files the API will serve. */
  private servableFiles = new Map<string, string>();

  constructor(private readonly configService: ConfigService) {
    this.dataRoot = this.configService.get<string>('dataRoot') || './data';
    this.root = join(this.dataRoot, 'inspirations');
  }

  async onModuleInit() {
    await this.reloadIfChanged(true);
    if (this.manifest.counts.screens === 0) {
      this.logger.warn(
        'No inspiration screens published. Add images under data/inspirations/screens/<platform>/<app>/, approve the app in sources.json, then run: npm run build:inspirations',
      );
    } else {
      this.logger.log(
        `Loaded ${this.manifest.counts.screens} screens across ${this.manifest.counts.apps} apps`,
      );
    }
  }

  /** Re-reads the manifest when its mtime moved; checked at most once a second. */
  private async reloadIfChanged(force = false) {
    const now = Date.now();
    if (!force && now - this.lastChecked < 1000) return;
    this.lastChecked = now;

    const file = join(this.root, 'manifest.json');
    let mtime: number;
    try {
      mtime = (await stat(file)).mtimeMs;
    } catch {
      if (force) {
        this.logger.warn(`No manifest at ${file} — serving an empty catalogue`);
      }
      return;
    }
    if (!force && mtime === this.manifestMtime) return;

    try {
      const parsed = JSON.parse(await readFile(file, 'utf-8')) as InspirationsManifest;
      // A manifest built before states and descriptions existed still has to
      // serve; the missing fields read as empty rather than undefined.
      parsed.screens = (parsed.screens || []).map((screen) => ({
        ...screen,
        fineType: screen.fineType || screen.screenType,
        screenTypes: Array.isArray(screen.screenTypes) && screen.screenTypes.length ? screen.screenTypes : [screen.screenType],
        states: Array.isArray(screen.states) ? screen.states : [],
        description: screen.description || '',
        purpose: screen.purpose ?? null,
        primaryAction: screen.primaryAction ?? null,
        capture: screen.capture ?? null,
        version: screen.version || 'legacy',
      }));
      parsed.flows = (parsed.flows || []).map((flow) => ({ ...flow, parentId: flow.parentId ?? null, version: flow.version ?? null }));
      parsed.apps = (parsed.apps || []).map((app) => ({
        ...app,
        versions: Array.isArray(app.versions) ? app.versions : [],
        currentVersion: app.currentVersion ?? null,
        cardScreens: Array.isArray(app.cardScreens) ? app.cardScreens : [],
      }));
      parsed.taxonomy = { ...EMPTY_MANIFEST.taxonomy, ...(parsed.taxonomy || {}) };
      // The settings as saved now, not as they were when this manifest was built: a redeploy brings the
      // manifest from git, while the admin's settings live in their own file (INSPIRATIONS_SETTINGS_FILE).
      try {
        parsed.settings = readLibrarySettings(this.root);
      } catch (error) {
        this.logger.warn(`Settings unreadable, serving the manifest's own: ${(error as Error).message}`);
      }
      this.manifest = { ...EMPTY_MANIFEST, ...parsed };
      this.manifestMtime = mtime;
      this.index();
    } catch (error) {
      this.logger.error(`Failed to read manifest.json: ${error.message}`);
    }
  }

  private index() {
    this.screensById = new Map(this.manifest.screens.map((s) => [s.id, s]));
    this.appsBySlug = new Map(this.manifest.apps.map((a) => [a.slug, a]));
    this.flowsById = new Map(this.manifest.flows.map((f) => [f.id, f]));
    this.patternsBySlug = new Map(this.manifest.patterns.map((p) => [p.slug, p]));

    // Allow-list of servable files, built from the manifest rather than from
    // the request: a path that is not published cannot be fetched.
    this.servableFiles = new Map();
    const screensRoot = resolve(join(this.root, 'screens'));
    const logosRoot = resolve(join(this.root, 'logos'));

    for (const screen of this.manifest.screens) {
      const abs = resolve(join(screensRoot, screen.file));
      if (abs.startsWith(screensRoot + sep)) {
        this.servableFiles.set(`screens/${screen.file}`, abs);
      }
      // A long website page's other parts are served with it.
      for (const part of (screen as { parts?: { file: string }[] }).parts ?? []) {
        const partAbs = resolve(join(screensRoot, part.file));
        if (partAbs.startsWith(screensRoot + sep)) this.servableFiles.set(`screens/${part.file}`, partAbs);
      }
    }
    const storeRoot = resolve(join(this.root, STORE_DIR_NAME));
    for (const app of this.manifest.apps) {
      for (const set of Object.values(app.storeShots || {})) {
        for (const image of set.images) {
          const abs = resolve(join(storeRoot, image.file));
          if (abs.startsWith(storeRoot + sep)) {
            this.servableFiles.set(`${STORE_DIR_NAME}/${image.file}`, abs);
          }
        }
      }
      if (!app.logo) continue;
      const name = app.logo.split('/').pop();
      if (!name) continue;
      const abs = resolve(join(logosRoot, name));
      if (abs.startsWith(logosRoot + sep)) {
        this.servableFiles.set(`logos/${name}`, abs);
      }
    }
  }

  /**
   * Drops the cached manifest so the next read re-loads it.
   *
   * The mtime check is throttled to once a second, which is fine for edits
   * made outside the app but too slow after an admin write: the UI fetches the
   * image it just uploaded immediately, and would otherwise be told it does not
   * exist. The admin service calls this after every rebuild.
   */
  invalidate() {
    this.manifestMtime = 0;
    this.lastChecked = 0;
  }

  async getManifest(): Promise<InspirationsManifest> {
    await this.reloadIfChanged();
    return this.manifest;
  }

  async getScreens(): Promise<InspirationScreen[]> {
    return (await this.getManifest()).screens;
  }

  /**
   * The screens the library lists anywhere but an app's own page — browse, search, similar, counts, elements.
   * A website's pages and sections are left out: websites are browsed by site, each page whole on the site's
   * own page (Full Page / Sections), so they never mix into the Web Apps and iOS screen lists.
   */
  async getLibraryScreens(): Promise<InspirationScreen[]> {
    return (await this.getScreens()).filter((s) => !s.site);
  }

  async getScreen(id: string): Promise<InspirationScreen | null> {
    await this.reloadIfChanged();
    return this.screensById.get(id) || null;
  }

  async getApps(): Promise<InspirationApp[]> {
    return (await this.getManifest()).apps;
  }

  /** Each app's logo colour and its hue (logo-colour.ts), worked out once per library version. */
  private hues: { at: string; byApp: Promise<Map<string, { tint: string | null; hue: PaletteHue }>> } | null = null;
  async appHues(): Promise<Map<string, { tint: string | null; hue: PaletteHue }>> {
    const manifest = await this.getManifest();
    if (this.hues?.at === manifest.generatedAt) return this.hues.byApp;
    const byApp = (async () => {
      const out = new Map<string, { tint: string | null; hue: PaletteHue }>();
      for (const app of manifest.apps) {
        const file = app.logo ? join(this.root, 'logos', app.logo.split('/').pop() ?? '') : null;
        const tint = file && existsSync(file) ? await logoTint(file) : null;
        out.set(app.id, { tint, hue: hueOf(tint) });
        // On the app itself too, so every answer that sends an app sends its colour (the cards' tint, the filter).
        Object.assign(app, { tint, hue: hueOf(tint) });
      }
      return out;
    })();
    this.hues = { at: manifest.generatedAt, byApp };
    return byApp;
  }

  async getApp(slug: string): Promise<InspirationApp | null> {
    await this.reloadIfChanged();
    return this.appsBySlug.get(slug) || null;
  }

  async getFlows(): Promise<InspirationFlow[]> {
    return (await this.getManifest()).flows;
  }

  async getFlow(id: string): Promise<InspirationFlow | null> {
    await this.reloadIfChanged();
    return this.flowsById.get(id) || null;
  }

  async getPatterns(): Promise<InspirationPattern[]> {
    return (await this.getManifest()).patterns;
  }

  async getPattern(slug: string): Promise<InspirationPattern | null> {
    await this.reloadIfChanged();
    return this.patternsBySlug.get(slug) || null;
  }

  /**
   * Absolute path for a published file, or null. Only paths present in the
   * manifest resolve, so a traversal attempt simply misses the map.
   */
  async resolveServableFile(key: string): Promise<string | null> {
    await this.reloadIfChanged();
    return this.servableFiles.get(key) || null;
  }

  /** Real analysis output for a screen, when an analyzer has produced it. */
  async getAnalysis(screenId: string): Promise<any | null> {
    const screen = await this.getScreen(screenId);
    if (!screen || !screen.hasAnalysis) return null;
    const safeId = screenId.replace(/[^a-zA-Z0-9._-]/g, '');
    if (safeId !== screenId) return null;
    try {
      const file = join(this.root, 'analysis', `${safeId}.json`);
      return JSON.parse(await readFile(file, 'utf-8'));
    } catch (error) {
      this.logger.warn(`Analysis for ${screenId} could not be read: ${error.message}`);
      return null;
    }
  }

  // ─── Word positions ─────────────────────────────────────────────────────

  /**
   * Where the words OCR found on a screen, with their boxes, are kept: data/inspirations/words/<screen id>.json.
   * Separate from the analyzer's records (those describe the screen and feed the manifest build); these only
   * serve the screenshot-text highlights, so a search never has to read an image again.
   */
  private wordsFile(screenId: string): string | null {
    const safeId = screenId.replace(/[^a-zA-Z0-9._-]/g, '');
    return safeId === screenId ? join(this.root, 'words', `${safeId}.json`) : null;
  }

  async getWords(screenId: string): Promise<StoredWords | null> {
    const file = this.wordsFile(screenId);
    if (!file) return null;
    try {
      const record = JSON.parse(await readFile(file, 'utf-8'));
      return record && record.version === WORDS_VERSION && Array.isArray(record.words) ? record : null;
    } catch {
      return null;
    }
  }

  async saveWords(screenId: string, words: StoredWords['words'], text: string): Promise<void> {
    const file = this.wordsFile(screenId);
    if (!file) return;
    const record: StoredWords = { version: WORDS_VERSION, screenId, text, words, savedAt: new Date().toISOString() };
    try {
      await mkdir(join(this.root, 'words'), { recursive: true });
      // Write then rename, so a reader never sees half a file.
      await writeFile(`${file}.tmp`, JSON.stringify(record));
      await rename(`${file}.tmp`, file);
    } catch (error) {
      this.logger.warn(`Word positions for ${screenId} could not be saved: ${(error as Error).message}`);
    }
  }
}

/** Bump when the stored shape changes, so old records are read again from the image. */
export const WORDS_VERSION = 1;

/** One screen's recognised words, each box in percent of the screenshot. */
export interface StoredWords {
  version: number;
  screenId: string;
  text: string;
  words: Array<{ text: string; left: number; top: number; width: number; height: number }>;
  savedAt: string;
}
