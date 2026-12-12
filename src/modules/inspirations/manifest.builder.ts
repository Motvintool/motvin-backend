/**
 * Builds data/inspirations/manifest.json from what is actually stored on disk.
 *
 * One implementation, two callers: the CLI (`npm run build:inspirations`) and
 * the admin API, which rebuilds after every write. Keeping it here rather than
 * in scripts/ means it ships in dist/ and works inside the Docker image.
 *
 * The licensing gate is enforced here: a screen is published only when its app
 * has an entry in sources.json with "status": "approved". Anything else is
 * counted, reported, and left out of the manifest.
 */

import { isJourney } from './journeys';
import {
  existsSync,
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'fs';
import { basename, dirname, extname, join } from 'path';

// Sites (websites) are kept under screens/site: whole pages and their sections, never app screens.
export const PLATFORMS = ['ios', 'webapp', 'site'] as const;
export const IMAGE_EXT = ['.webp', '.png', '.jpg', '.jpeg', '.avif', '.gif'];
export const LOGO_EXT = [...IMAGE_EXT, '.svg'];

/**
 * A version is a dated capture, one calendar day, stored in its own folder
 * under a fixed `versions/` subfolder of the app's screen directory:
 * `screens/<platform>/<app>/versions/<YYYY-MM-DD>/…` — the exact same shape
 * (loose files, or `<flow>/<n>.png`) a fresh ingest already writes today,
 * just rooted one level deeper. Living inside `versions/` rather than being
 * detected by name means a version folder can never be confused with a flow
 * folder. Anything sitting directly in the app folder (today's loose files
 * and flow folders, and any app that predates versioning) is the "legacy"
 * bucket — read exactly as before, bucketed under a version id derived from
 * the app's recorded capture date, so existing apps get a version list
 * without moving a file.
 */
export const VERSIONS_DIR_NAME = 'versions';
export const VERSION_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * An app's store screenshots (its App Store gallery, or images the admin
 * uploaded for a web app) live apart from its screens, one dated folder per
 * time they were taken: `store/<platform>/<app>/<YYYY-MM-DD>/<n>.webp`, in the
 * order the store shows them. Older folders stay as history; the newest is shown.
 * A folder's `meta.json` says where its images came from.
 */
export const STORE_DIR_NAME = 'store';

export type StoreShotSet = {
  date: string;
  label: string;
  source: 'appstore' | 'manual';
  /** Whether the app's licence lets visitors download them — the rule its screens follow. */
  downloadable: boolean;
  images: { file: string; url: string; width: number; height: number }[];
};

/** The newest set of store screenshots an app has on one platform, or null when it has none. */
export function readStoreShots(root: string, platform: string, appId: string, downloadable = false): StoreShotSet | null {
  const appDir = join(root, STORE_DIR_NAME, platform, appId);
  const date = listDirs(appDir).filter((d) => VERSION_DIR_RE.test(d)).pop();
  if (!date) return null;
  const dir = join(appDir, date);
  const images = listFiles(dir, IMAGE_EXT).flatMap((name) => {
    const dims = readDimensions(join(dir, name));
    if (!dims) return [];
    const file = `${platform}/${appId}/${date}/${name}`;
    // A re-upload keeps the file name, so the URL carries the file's time to get past the week-long image cache.
    const v = Math.round(statSync(join(dir, name)).mtimeMs).toString(36);
    return [{ file, url: `/api/inspirations/${STORE_DIR_NAME}/${file}?v=${v}`, ...dims }];
  });
  if (!images.length) return null;
  const meta = readJson<{ source?: string }>(join(dir, 'meta.json'), {});
  return { date, label: dayLabel(date), source: meta.source === 'appstore' ? 'appstore' : 'manual', downloadable, images };
}

/** "2026-09-29" → "29 Sep 2026". */
export function dayLabel(versionId: string): string {
  const [year, month, day] = versionId.split('-').map(Number);
  if (!year || !month || !day) return versionId;
  const date = new Date(year, month - 1, day);
  return `${date.getDate()} ${date.toLocaleString('en-US', { month: 'short' })} ${date.getFullYear()}`;
}

/**
 * A date's calendar day where the server actually is, as `YYYY-MM-DD`.
 * `toISOString()` reports UTC, which is a different calendar day from local
 * "today" for several hours around local midnight (e.g. IST, five and a
 * half hours ahead, sees UTC still on yesterday's date until 5:30am) — every
 * "today" this feature computes has to use this, not toISOString, or an
 * upload made in that window is dated a day early.
 */
export function localDateString(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Today's date as a version id, for a fresh ingest with no explicit target. */
export function currentVersionId(): string {
  return localDateString();
}

export type ScreenBucket = { versionId: string; root: string; qualify: boolean };

/**
 * Every version bucket in an app's screen folder: the legacy bucket (its
 * `versionId` left blank — the caller fills in the synthetic legacy version,
 * once it knows the app's recorded capture date) plus each dated folder
 * under `versions/`.
 */
export function listAppVersionBuckets(appDir: string): ScreenBucket[] {
  const versionsDir = join(appDir, VERSIONS_DIR_NAME);
  const versionIds = listDirs(versionsDir).filter((d) => VERSION_DIR_RE.test(d));
  return [
    { versionId: '', root: appDir, qualify: false },
    ...versionIds.map((d) => ({ versionId: d, root: join(versionsDir, d), qualify: true })),
  ];
}

export type ScreenFileEntry = {
  /** Version-qualified path, relative to the app folder — used for ids and URLs. */
  file: string;
  /** Path relative to the file's own bucket — used to read the image and its sidecar off disk. */
  bucketRelFile: string;
  bucketRoot: string;
  versionId: string;
};

/**
 * Every screen file stored for an app, across every version bucket. A file
 * from the legacy bucket (no real version folder) comes back with
 * `versionId: ''` — a placeholder the caller resolves once it has read that
 * file's own sidecar, since a screen's own recorded capture date (when it has
 * one) is what should decide its version, not the app's single mutable
 * capture record, which a later ingest can overwrite.
 */
export function listAppScreenFiles(appDir: string): ScreenFileEntry[] {
  const buckets = listAppVersionBuckets(appDir);
  const out: ScreenFileEntry[] = [];
  for (const bucket of buckets) {
    // Only the legacy bucket needs the exclusion — it is the one rooted at
    // the app folder itself, which is also where `versions/` lives.
    const files = listScreenFiles(bucket.root, bucket.qualify ? undefined : new Set([VERSIONS_DIR_NAME]));
    for (const bucketRelFile of files) {
      out.push({
        file: bucket.qualify ? `${VERSIONS_DIR_NAME}/${bucket.versionId}/${bucketRelFile}` : bucketRelFile,
        bucketRelFile,
        bucketRoot: bucket.root,
        versionId: bucket.qualify ? bucket.versionId : '',
      });
    }
  }
  return out;
}

/**
 * What a screen is. Wide enough that a designer can ask for "empty states" or
 * "splash screens" across the whole library, narrow enough that every value
 * has a clear meaning. The crawler's finer vocabulary maps onto this one and
 * is kept alongside it as `fineType`.
 */
export const SCREEN_TYPES = [
  'landing', 'splash', 'onboarding', 'permission', 'login', 'signup', 'home',
  'dashboard', 'feed', 'search', 'detail', 'product', 'cart', 'checkout',
  'pricing', 'profile', 'settings', 'notifications', 'messages', 'map',
  'calendar', 'player', 'form', 'modal', 'success', 'error', 'empty', 'loading',
  'other',
] as const;

/**
 * The condition a screen is in, independent of what it is: a checkout can be
 * loading, a feed can be empty, a settings page can have a sheet over it. A
 * screen may carry several.
 */
/** What a screen is about, in words search can match: a hand-written description, else its name and purpose. */
function describeScreen(sidecar: Record<string, unknown>): string {
  const written = typeof sidecar.description === 'string' ? sidecar.description.trim() : '';
  if (written && !/\btext elements?\.?$/i.test(written)) return written;
  const name = typeof sidecar.name === 'string' ? sidecar.name.trim() : '';
  const purpose = typeof sidecar.purpose === 'string' ? sidecar.purpose.trim() : '';
  return [name, purpose].filter(Boolean).join(' — ') || written;
}

export const SCREEN_STATES = [
  'loading', 'empty', 'error', 'success', 'modal', 'bottom-sheet', 'toast',
  'coach-mark', 'permission', 'scrolled', 'keyboard',
] as const;

export const INDUSTRIES = [
  'saas', 'fintech', 'healthcare', 'ecommerce', 'education', 'travel',
  'productivity', 'ai', 'social', 'finance', 'food', 'entertainment', 'lifestyle',
  // Not a category anyone chose: an app whose category could not be worked out
  // (no clear store listing, and the model was unsure). It is stored so the app
  // can still be published, flagged in the admin, and kept out of the public
  // category filter until somebody sets a real one.
  'unsorted',
] as const;

/** The categories a person (or a classifier) can actually pick — everything but `unsorted`. */
export const PICKABLE_INDUSTRIES = INDUSTRIES.filter((i) => i !== 'unsorted');

export const STYLES = [
  'minimal', 'editorial', 'bold', 'dark', 'light', 'playful', 'corporate',
  'experimental',
] as const;

export const FLOW_CATEGORIES = [
  'onboarding', 'checkout', 'authentication', 'search', 'settings', 'creation',
  'discovery',
] as const;

export const PERMISSIONS = [
  'owner-granted', 'open-source', 'public-domain', 'own-work', 'fair-use-reference',
] as const;

export const REVIEW_STATUSES = ['pending', 'review', 'approved', 'rejected'] as const;

export const APPROVED_STATUS = 'approved';

export type BuildReport = {
  counts: Record<string, number>;
  skipped: { appId: string; platform: string; count: number; reason: string }[];
  warnings: string[];
  problems: string[];
  manifestPath: string;
};

// ─── Image dimensions ───────────────────────────────────────────────────────
// Read from the file header rather than decoding, so no image dependency is
// needed. Returns null for anything unrecognised; the caller reports it.

export function readDimensions(file: string): { width: number; height: number } | null {
  const fd = openSync(file, 'r');
  try {
    const head = Buffer.alloc(64 * 1024);
    const read = readSync(fd, head, 0, head.length, 0);
    const buf = head.subarray(0, read);

    if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
      // PNG: IHDR width/height are the first two fields of the first chunk.
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }

    if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
      // GIF: logical screen descriptor, little-endian.
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }

    if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      return readWebpDimensions(buf);
    }

    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      return readJpegDimensions(fd, buf);
    }

    if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
      return readAvifDimensions(buf);
    }

    return null;
  } finally {
    closeSync(fd);
  }
}

function readWebpDimensions(buf: Buffer) {
  const format = buf.toString('ascii', 12, 16);
  if (format === 'VP8X') {
    // Canvas size is stored minus one, as two 24-bit little-endian values.
    const w = buf[24] | (buf[25] << 8) | (buf[26] << 16);
    const h = buf[27] | (buf[28] << 8) | (buf[29] << 16);
    return { width: w + 1, height: h + 1 };
  }
  if (format === 'VP8 ') {
    // Lossy: 14-bit dimensions follow the 3-byte start code.
    const start = buf.indexOf(Buffer.from([0x9d, 0x01, 0x2a]), 20);
    if (start === -1) return null;
    return {
      width: buf.readUInt16LE(start + 3) & 0x3fff,
      height: buf.readUInt16LE(start + 5) & 0x3fff,
    };
  }
  if (format === 'VP8L') {
    // Lossless: 14-bit width then 14-bit height, bit-packed after the marker.
    const b = buf.readUInt32LE(21);
    return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
  }
  return null;
}

function readJpegDimensions(fd: number, firstChunk: Buffer) {
  // Walk the marker segments until a Start Of Frame carries the size. The
  // header may sit past the first read for images with large EXIF blocks.
  let buf = firstChunk;
  let offset = 2;
  let fileOffset = 0;

  const ensure = (need: number) => {
    if (offset + need <= buf.length) return true;
    const next = Buffer.alloc(64 * 1024);
    const from = fileOffset + offset;
    const read = readSync(fd, next, 0, next.length, from);
    if (read <= 0) return false;
    buf = next.subarray(0, read);
    fileOffset = from;
    offset = 0;
    return offset + need <= buf.length;
  };

  while (ensure(4)) {
    if (buf[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = buf[offset + 1];
    const length = buf.readUInt16BE(offset + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (!ensure(9)) return null;
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9)) {
      offset += 2;
      continue;
    }
    offset += 2 + length;
  }
  return null;
}

function readAvifDimensions(buf: Buffer) {
  // ispe (image spatial extents) carries the display size.
  const ispe = buf.indexOf('ispe', 0, 'ascii');
  if (ispe === -1 || ispe + 16 > buf.length) return null;
  return { width: buf.readUInt32BE(ispe + 8), height: buf.readUInt32BE(ispe + 12) };
}

// ─── Library settings ───────────────────────────────────────────────────────

/** General settings for the whole library, kept in `settings.json` and published with the manifest. */
export interface LibrarySettings {
  /** How many days an app card shows "Latest" after its first version, and "Updated" after a newer one. */
  freshness: { newDays: number; updatedDays: number };
  /**
   * The "New this week" page: the apps the admin picked for it (`added`), for each section apart (Apps (iOS)
   * and Webs never mix), and the order they put them in (`order`; picks not in it follow).
   */
  newThisWeek: { added: SectionLists; order: SectionLists };
}

export const DEFAULT_SETTINGS: LibrarySettings = {
  freshness: { newDays: 14, updatedDays: 14 },
  newThisWeek: { added: { ios: [], webs: [] }, order: { ios: [], webs: [] } },
};

/** App ids for each section of the library. */
export type SectionLists = { ios: string[]; webs: string[] };

/** Most app ids each "New this week" list keeps. */
export const MAX_NEW_THIS_WEEK_IDS = 500;
const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A list of app ids for each section (`{ ios, webs }`), or null when the value isn't that. */
export function sectionLists(value: unknown): SectionLists | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { ios = [], webs = [] } = value as Record<string, unknown>;
  const lists = { ios: appIdList(ios), webs: appIdList(webs) };
  return lists.ios && lists.webs ? { ios: lists.ios, webs: lists.webs } : null;
}

/** A list of distinct app ids, or null when the value isn't one. */
export function appIdList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_NEW_THIS_WEEK_IDS) return null;
  if (!value.every((id) => typeof id === 'string' && APP_ID.test(id))) return null;
  return [...new Set(value as string[])];
}

/** Longest a tag can last, in days. */
export const MAX_FRESH_DAYS = 365;

function freshDays(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= MAX_FRESH_DAYS ? n : fallback;
}

/**
 * Where the settings are saved. INSPIRATIONS_SETTINGS_FILE puts them outside the
 * data folder — in production a mounted folder, so a redeploy (which rebuilds the
 * data folder from git) keeps what the admin saved. Unset, they sit in the store.
 */
export function settingsFile(root: string): string {
  return process.env.INSPIRATIONS_SETTINGS_FILE || join(root, 'settings.json');
}

/**
 * The store's settings, with defaults for anything missing or out of range. Until
 * the admin first saves to INSPIRATIONS_SETTINGS_FILE, the store's own copy is read.
 */
export function readLibrarySettings(root: string): LibrarySettings {
  const saved = settingsFile(root);
  const file = readJson<Partial<{ freshness: Record<string, unknown>; newThisWeek: Record<string, unknown> }>>(
    existsSync(saved) ? saved : join(root, 'settings.json'),
    {},
  );
  const fresh = file.freshness ?? {};
  const week = file.newThisWeek ?? {};
  return {
    freshness: {
      newDays: freshDays(fresh.newDays, DEFAULT_SETTINGS.freshness.newDays),
      updatedDays: freshDays(fresh.updatedDays, DEFAULT_SETTINGS.freshness.updatedDays),
    },
    newThisWeek: {
      added: sectionLists(week.added) ?? { ios: [], webs: [] },
      order: sectionLists(week.order) ?? { ios: [], webs: [] },
    },
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf-8')) as T;
  } catch (error) {
    throw new Error(`${basename(file)} is not valid JSON: ${(error as Error).message}`);
  }
}

function listDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

function listFiles(dir: string, extensions: string[]): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && extensions.includes(extname(e.name).toLowerCase()))
    .map((e) => e.name)
    .sort(byName);
}

/** `1.png` before `2.png` before `10.png`, which a plain sort gets wrong. */
function byName(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Every screen stored for one app, as paths relative to its folder.
 *
 * Two layouts live side by side, and both are wanted:
 *
 *   dashboard.webp              a loose screen, its type read from the name
 *   onboarding/1.png            a screen inside a flow, in walk order
 *
 * The flow layout is what the automatic capture writes: the folder is the
 * flow's name and the numbers are the order someone actually walked it, which
 * is the thing a gallery wants and a filename cannot carry. Exactly one level
 * of nesting is read — deeper folders are ignored rather than flattened, so a
 * stray directory cannot quietly inject screens.
 */
function listScreenFiles(appDir: string, excludeDirs?: Set<string>): string[] {
  if (!existsSync(appDir)) return [];
  const loose: string[] = [];
  const grouped: string[] = [];

  for (const entry of readdirSync(appDir, { withFileTypes: true })) {
    if (entry.isFile() && IMAGE_EXT.includes(extname(entry.name).toLowerCase())) {
      loose.push(entry.name);
    } else if (entry.isDirectory() && !excludeDirs?.has(entry.name)) {
      for (const inner of listFiles(join(appDir, entry.name), IMAGE_EXT)) {
        grouped.push(`${entry.name}/${inner}`);
      }
      // A website's pages and sections sit in a folder per page (`pages/Home/1.webp`, `sections/Home/1-1.webp`):
      // that one more level is read too.
      if (SITE_PAGE_FOLDERS.includes(entry.name)) {
        for (const page of listDirs(join(appDir, entry.name))) {
          for (const inner of listFiles(join(appDir, entry.name, page), IMAGE_EXT)) grouped.push(`${entry.name}/${page}/${inner}`);
        }
      }
    }
  }

  return [...loose.sort(byName), ...grouped.sort(byName)];
}

/**
 * An app's rating, when one has been recorded on its apps.json entry.
 *
 * Both values are all-or-nothing: a score with no count, or a count with no
 * score, is half a fact and is dropped with a problem reported. Anything out
 * of range is rejected rather than clamped — a 7-out-of-5 is a data entry
 * mistake, and silently turning it into 5 hides that.
 */
function readRating(
  app: any,
  problems: string[],
  appId: string,
): { rating: number | null; ratingCount: number | null } {
  const hasRating = app.rating !== undefined && app.rating !== null && app.rating !== '';
  const hasCount = app.ratingCount !== undefined && app.ratingCount !== null && app.ratingCount !== '';
  if (!hasRating && !hasCount) return { rating: null, ratingCount: null };

  const rating = Number(app.rating);
  const count = Number(app.ratingCount);

  if (!hasRating || !hasCount) {
    problems.push(`app "${appId}" needs both "rating" and "ratingCount", or neither`);
    return { rating: null, ratingCount: null };
  }
  if (!Number.isFinite(rating) || rating < 0 || rating > 5) {
    problems.push(`app "${appId}" has a rating of ${app.rating}; it must be between 0 and 5`);
    return { rating: null, ratingCount: null };
  }
  if (!Number.isInteger(count) || count < 0) {
    problems.push(`app "${appId}" has a ratingCount of ${app.ratingCount}; it must be a whole number`);
    return { rating: null, ratingCount: null };
  }

  return { rating, ratingCount: count };
}

function numberOrNull(value: unknown): number | null {
  const n = Number(value);
  return value === undefined || value === null || value === '' || !Number.isFinite(n) ? null : n;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function titleCase(slug: string): string {
  return slug.split(/[-_]/).map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}

/**
 * A taxonomy value as written in a sidecar, made URL- and filter-safe: lower case, words joined by "-".
 * Values outside the built-in vocabulary are kept (with a warning) so a new screen type, state or style shows
 * up in the filters as soon as a screen carries it — nothing is dropped for being new.
 */
function slugValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const slug = value.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return slug || null;
}

/** The vocabulary's own order first, then any extra values the store holds, A–Z. */
function presentInOrder(vocabulary: readonly string[], present: Set<string>): string[] {
  const known = vocabulary.filter((v) => present.has(v));
  const extra = Array.from(present).filter((v) => !vocabulary.includes(v)).sort();
  return [...known, ...extra];
}

function uniq<T>(list: T[]): T[] {
  return Array.from(new Set(list.filter(Boolean)));
}

/**
 * `screens/<platform>/<app>/<file>` → the id the rest of the system uses.
 *
 * `file` may carry a flow folder (`onboarding/1.png`), in which case the folder
 * becomes part of the id. Without that, every flow's `1.png` would collide.
 */
/**
 * Web (sites) facts from a sidecar the Motvin Web Recorder wrote: what page it is, or which part of which page.
 * A section names its page as `pages/<n>`, a path in its own version folder; that becomes the page's screen id.
 */
function siteFacts(sidecar: Record<string, any>, platform: string, appId: string, file: string, bucketRelFile: string) {
  const kind = sidecar.kind === 'section' ? 'section' : 'page';
  const parentPage = kind === 'section' && typeof sidecar.parentPage === 'string' ? sidecar.parentPage : null;
  const share = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null);
  return {
    kind,
    pageType: slugValue(sidecar.pageType) || 'other',
    sectionType: kind === 'section' ? slugValue(sidecar.sectionType) || 'content' : null,
    parentId: parentPage
      ? screenIdFor(platform, appId, `${file.slice(0, file.length - bucketRelFile.length)}${parentPage}${extname(file)}`)
      : null,
    top: kind === 'section' ? share(sidecar.top) : null,
    height: kind === 'section' ? share(sidecar.height) : null,
    pageUrl: stringOrNull(sidecar.pageUrl),
    // What the section says it is ("Products menu", a section's headline), when the capture recorded one.
    heading: kind === 'section' ? stringOrNull(sidecar.heading) : null,
    // The page's own name, typed in the recorder when no page type fitted ("Integrations Hub"); a section carries its page's.
    customName: stringOrNull(sidecar.customName)?.slice(0, 40) ?? null,
    // A page whose top bar or footer the library keeps on another page ("pages/3", set by the review): which page.
    ...(kind === 'page' ? { navFrom: pageIdOf(sidecar.navFrom), footerFrom: pageIdOf(sidecar.footerFrom) } : {}),
  };
  function pageIdOf(v: unknown) {
    return typeof v === 'string' && /^pages\/\d+$/.test(v) ? screenIdFor(platform, appId, `${file.slice(0, file.length - bucketRelFile.length)}${v}${extname(file)}`) : null;
  }
}

/** The folders a website's pages and sections sit in, with one folder per page inside each. */
export const SITE_PAGE_FOLDERS = ['pages', 'sections'];
const PAGE_FOLDER_RE = new RegExp(`(^|/)(${SITE_PAGE_FOLDERS.join('|')})/[^/]+/([^/]+)$`);

/** A page part's size, or null when it cannot be read. */
function readDimensionsSafeForParts(file: string): { width: number; height: number } | null {
  try {
    const d = readDimensions(file);
    return d && d.width && d.height ? d : null;
  } catch {
    return null;
  }
}

export function screenIdFor(platform: string, appId: string, file: string): string {
  // A page's folder is only for finding it in Finder: `pages/Home/1` keeps the id of `pages/1`, `sections/Home/1-1`
  // that of `sections/1-1`, so renaming or moving a page's folder never changes an id, a link or a save.
  const unfiled = file.replace(PAGE_FOLDER_RE, '$1$2/$3');
  const withoutExtension = unfiled.slice(0, unfiled.length - extname(unfiled).length);
  const slug = withoutExtension.split('/').filter(Boolean).join('-');
  return `${appId}-${platform}-${slug}`;
}

// ─── Build ──────────────────────────────────────────────────────────────────

export function buildInspirationsManifest(root: string): BuildReport {
  const problems: string[] = [];
  const warnings: string[] = [];
  const skipped: BuildReport['skipped'] = [];

  const screensDir = join(root, 'screens');
  const logosDir = join(root, 'logos');
  const analysisDir = join(root, 'analysis');
  const outFile = join(root, 'manifest.json');

  const appsFile = readJson<{ apps?: any[] }>(join(root, 'apps.json'), { apps: [] });
  const flowsFile = readJson<{ flows?: any[] }>(join(root, 'flows.json'), { flows: [] });
  const patternsFile = readJson<{ patterns?: any[] }>(join(root, 'patterns.json'), { patterns: [] });
  // Each flow's standard kind (Logging In, Browsing Home…), the Mobbin-style grouping the site's search lists
  // flows by: kept in a file of its own, keyed by flow id, so rewriting flows.json (a re-upload) never drops it.
  const flowKinds = readJson<{ kinds?: Record<string, string> }>(join(root, 'flow-kinds.json'), { kinds: {} }).kinds || {};
  // The one list of tags a screen may carry beyond its types, platform,
  // category and states (tags.json). Anything else in a sidecar — words read
  // off the screen, a type it no longer has — is left out of the manifest.
  const tagVocabulary = new Set<string>(
    (readJson<{ tags?: Array<string | { slug?: string }> }>(join(root, 'tags.json'), { tags: [] }).tags || [])
      .map((tag) => slugValue(typeof tag === 'string' ? tag : tag?.slug))
      .filter((tag): tag is string => Boolean(tag)),
  );
  const sourcesFile = readJson<{ sources?: Record<string, any> }>(join(root, 'sources.json'), { sources: {} });

  const sources = sourcesFile.sources || {};
  const appRecords = new Map<string, any>((appsFile.apps || []).map((a) => [a.id, a]));
  const logoFiles = new Map<string, string>(
    listFiles(logosDir, LOGO_EXT).map((f) => [basename(f, extname(f)), f]),
  );

  const screens: any[] = [];
  const appsSeen = new Set<string>();

  for (const platform of PLATFORMS) {
    const platformDir = join(screensDir, platform);
    for (const appId of listDirs(platformDir)) {
      const appDir = join(platformDir, appId);

      // A `YYYY-MM` subfolder is a version; everything else directly in the
      // app folder (today's loose files and flow folders) is the legacy
      // bucket, read exactly as before and bucketed under a version id
      // derived from the recorded capture date rather than a real folder.
      const rawEntries = listAppScreenFiles(appDir);
      if (rawEntries.length === 0) continue;

      const source = sources[appId];
      if (!source || source.status !== APPROVED_STATUS) {
        skipped.push({
          appId,
          platform,
          count: rawEntries.length,
          reason: !source
            ? 'no entry in sources.json'
            : `status "${source.status || 'unset'}" is not "${APPROVED_STATUS}"`,
        });
        continue;
      }

      const app = appRecords.get(appId);
      if (!app) {
        problems.push(`screens/${platform}/${appId}/ has ${rawEntries.length} image(s) but no "${appId}" entry in apps.json`);
        continue;
      }

      appsSeen.add(appId);

      for (const entry of rawEntries) {
        // `file` is the path this screen is addressed and served by —
        // version-qualified for an explicit version folder, exactly today's
        // path otherwise, so existing screens keep their id and URL
        // unchanged. `bucketRelFile` is where it actually lives on disk,
        // relative to its own version folder (or the app folder, for the
        // legacy bucket).
        const { file, bucketRelFile, bucketRoot } = entry;
        const base = basename(bucketRelFile, extname(bucketRelFile));
        // A long website page's other parts ("7.part2.webp") belong to its page (read from its sidecar below).
        if (platform === 'site' && /\.part\d+$/.test(base)) continue;
        // `onboarding/1.png` → flow "onboarding". A loose file has no flow.
        const flowFolder = bucketRelFile.includes('/') ? bucketRelFile.split('/')[0] : null;
        const id = screenIdFor(platform, appId, file);
        const abs = join(bucketRoot, bucketRelFile);

        let dimensions: { width: number; height: number } | null = null;
        try {
          dimensions = readDimensions(abs);
        } catch (error) {
          problems.push(`could not read ${platform}/${appId}/${file}: ${(error as Error).message}`);
          continue;
        }
        if (!dimensions || !dimensions.width || !dimensions.height) {
          problems.push(`could not read image dimensions from ${platform}/${appId}/${file}`);
          continue;
        }

        // The sidecar sits next to the image, inside the flow folder when there
        // is one.
        const sidecarPath = join(bucketRoot, `${bucketRelFile.slice(0, bucketRelFile.length - extname(bucketRelFile).length)}.json`);
        const sidecar = readJson<any>(sidecarPath, {});
        // A website page taller than WebP holds is saved in parts, top to bottom: the screen is the whole page
        // (its height is all the parts'), and `parts` lists each picture for the viewer to stack.
        let parts: { file: string; url: string; width: number; height: number }[] | undefined;
        if (platform === 'site' && Array.isArray(sidecar.parts) && sidecar.parts.length) {
          const folder = file.slice(0, file.length - basename(file).length);
          const list = [{ name: basename(file), abs }, ...sidecar.parts.filter((f: unknown) => typeof f === 'string' && /^[^/\\]+$/.test(f as string)).map((f: string) => ({ name: f, abs: join(dirname(abs), f) }))];
          const read = list.map((p) => ({ ...p, dims: existsSync(p.abs) ? readDimensionsSafeForParts(p.abs) : null }));
          const missing = read.filter((p) => !p.dims).map((p) => p.name);
          if (missing.length) problems.push(`${platform}/${appId}/${file}: page parts missing or unreadable: ${missing.join(', ')}`);
          else {
            parts = read.map((p) => ({
              file: `${platform}/${appId}/${folder}${p.name}`,
              url: `/api/inspirations/screens/${platform}/${appId}/${`${folder}${p.name}`.split('/').map(encodeURIComponent).join('/')}?v=${Math.floor(statSync(p.abs).mtimeMs / 1000).toString(36)}`,
              width: p.dims!.width,
              height: p.dims!.height,
            }));
            dimensions = { width: dimensions.width, height: parts.reduce((n, p) => n + p.height, 0) };
          }
        }
        // A legacy screen's OWN recorded capture date decides its version
        // when it has one — falling back to the app's single source record
        // only when it doesn't — so a later ingest overwriting that shared
        // record can't retroactively relabel screens that already carry
        // their own date.
        const versionId =
          entry.versionId || (sidecar.capturedAt || source.capturedAt || localDateString()).slice(0, 10);
        const typeFromName = base.split('-')[0].toLowerCase();
        // The sidecar's type wins, whatever it is: a type outside the vocabulary is a new kind of screen, not a
        // mistake to drop the screen over. A filename only counts when it starts with a known type.
        const sidecarType = slugValue(sidecar.screenType);
        const screenType =
          sidecarType || ((SCREEN_TYPES as readonly string[]).includes(typeFromName) ? typeFromName : 'other');
        if (sidecarType && !(SCREEN_TYPES as readonly string[]).includes(sidecarType)) {
          warnings.push(`${platform}/${appId}/${base}.json uses a new screenType "${sidecarType}" — added to the filters`);
        }
        // Up to four more types the screen also is (a permission prompt over
        // a chat is permission and messages): known types only, never the
        // main one again, never "other". The main type stays first.
        const extraTypes: string[] = uniq<string>(
          (Array.isArray(sidecar.extraTypes) ? sidecar.extraTypes : [])
            .map(slugValue)
            .filter((t: string | null): t is string => Boolean(t) && t !== screenType && t !== 'other' && (SCREEN_TYPES as readonly string[]).includes(t as string)),
        ).slice(0, 4);
        const screenTypesAll = [screenType, ...extraTypes];
        const styles: string[] = uniq<string>(
          (Array.isArray(sidecar.style) ? sidecar.style : []).map(slugValue).filter((v: string | null): v is string => Boolean(v)),
        );
        const newStyles = styles.filter((s) => !(STYLES as readonly string[]).includes(s));
        if (newStyles.length) {
          warnings.push(`${platform}/${appId}/${base}.json uses new style(s): ${newStyles.join(', ')} — added to the filters`);
        }
        // States follow from what the screen is now — its types and the elements
        // on it — so they stay right after a review changes either. Only
        // "scrolled", a fact of the capture, comes from the sidecar.
        const sidecarStates: string[] = (Array.isArray(sidecar.states) ? sidecar.states : []).map(slugValue).filter((v: string | null): v is string => Boolean(v));
        const elementsForStates: string[] = Array.isArray(sidecar.elements) ? sidecar.elements : [];
        const states: string[] = uniq<string>([
          ...(['loading', 'empty', 'error', 'success', 'modal', 'permission'] as const).filter((t) => screenTypesAll.includes(t)),
          ...(['bottom-sheet', 'toast', 'coach-mark', 'keyboard'] as const).filter((e) => elementsForStates.includes(e)),
          ...sidecarStates.filter((v) => v === 'scrolled' || !(SCREEN_STATES as readonly string[]).includes(v)),
        ]);
        const newStates = states.filter((v) => !(SCREEN_STATES as readonly string[]).includes(v));
        if (newStates.length) {
          warnings.push(`${platform}/${appId}/${base}.json uses new state(s): ${newStates.join(', ')} — added to the filters`);
        }
        // Facts about the moment of capture, when automatic capture recorded
        // them. Only the ones the gallery can use travel into the manifest.
        const capture =
          sidecar.capture && typeof sidecar.capture === 'object'
            ? {
                atSeconds: numberOrNull(sidecar.capture.atSeconds),
                holdSeconds: numberOrNull(sidecar.capture.holdSeconds),
                brief: sidecar.capture.brief === true,
                visits: numberOrNull(sidecar.capture.visits),
                overlayOf: stringOrNull(sidecar.capture.overlayOf),
                loadingOf: stringOrNull(sidecar.capture.loadingOf),
                scrolledFrom: stringOrNull(sidecar.capture.scrolledFrom),
              }
            : null;
        // A screen inside a flow folder is numbered by its position, so its
        // name carries no type and is not expected to — the sidecar is the
        // source of truth there. Only a loose file gets the warning.
        if (!flowFolder && !(SCREEN_TYPES as readonly string[]).includes(typeFromName) && !sidecar.screenType) {
          warnings.push(`${platform}/${appId}/${file} filename does not start with a known screen type — filed as "other"`);
        }

        // Web (sites) is page based: every screen is a whole page or a part of one, never a step in a flow.
        if (platform === 'site' && sidecar.kind !== 'page' && sidecar.kind !== 'section') {
          warnings.push(`web/${appId}/${file} has no "kind" (page or section) in its sidecar — it shows as a whole page`);
        }

        // A loose file's basename is `${screenType}-${appId}-${platform}-${index}`
        // — every part but the type is already shown elsewhere (app logo/name,
        // platform pill, URL), so titleCasing the whole thing just repeats that
        // context back as a garbled string (e.g. "Other Bumble Ios 59"). The
        // type on its own is the only part of the filename that's actually a
        // name. Sidecar-named and in-flow screens are unaffected.
        screens.push({
          id,
          appId,
          flow: flowFolder,
          name: sidecar.name || (flowFolder ? `${titleCase(flowFolder)} ${base}` : titleCase(screenType)),
          file: `${platform}/${appId}/${file}`,
          // The image is served as immutable for a week, and a recapture
          // writes a new frame to the same path. The file's modification time
            // in the query makes every republish a new URL, so a browser never
            // keeps showing the frame that was there before.
            url: `/api/inspirations/screens/${platform}/${appId}/${file.split('/').map(encodeURIComponent).join('/')}?v=${Math.floor(statSync(abs).mtimeMs / 1000).toString(36)}`,
            width: dimensions.width,
            height: dimensions.height,
            bytes: statSync(abs).size,
            ...(parts ? { parts } : {}),
            platform,
            screenType,
            // Every type the screen is, the main one first — what filters and patterns match on.
            screenTypes: screenTypesAll,
            fineType: typeof sidecar.fineType === 'string' && sidecar.fineType ? sidecar.fineType : screenType,
            states,
            // The classifier's own sentence ("Profile screen with a search bar. Light theme, 13 text
            // elements.") goes stale once a review corrects the screen; the screen's checked name and
            // purpose say what it is, so they stand in for it. A description written by hand is kept.
            description: describeScreen(sidecar),
            purpose: stringOrNull(sidecar.purpose),
            primaryAction: stringOrNull(sidecar.primaryAction),
            capture,
            // Its place among its version's screens when an admin has set the order by hand (see sort below).
            order: numberOrNull(sidecar.order),
            industry: app.industry,
            // Rebuilt every time from what the screen is now, plus words from the shared list only.
            tags: uniq([
              ...screenTypesAll.filter((t) => t !== 'other' || screenTypesAll.length === 1),
              ...states,
              ...(Array.isArray(sidecar.tags) ? sidecar.tags : []).map(slugValue).filter((t: string | null): t is string => Boolean(t) && (!tagVocabulary.size || tagVocabulary.has(t as string))),
              app.industry,
              platform,
            ].filter(Boolean)),
            elements: uniq<string>(sidecar.elements || []),
            style: styles,
            capturedAt: sidecar.capturedAt || source.capturedAt || null,
            version: versionId,
            ...(platform === 'site' ? { site: siteFacts(sidecar, platform, appId, file, bucketRelFile) } : {}),
            hasAnalysis: existsSync(join(analysisDir, `${id}.json`)),
            downloadable: source.redistribution === 'allowed',
            source: {
              url: source.sourceUrl || app.website || null,
              license: source.license || null,
              licenseUrl: source.licenseUrl || null,
              attribution: source.attribution || app.name,
              permission: source.permission || null,
            },
          });
        }
      }
    }

  // Within one app, screens read in the order an admin set by hand, when
  // they have (a version's screens all carry an `order`; any without one
  // follow the ordered ones); otherwise in the order they were seen: by the
  // moment of capture when a recording supplied one, then by the flow they
  // belong to in the order flows were recorded and their position in it,
  // then by name.
  // Without this a folder walk puts "browsing/1" before "onboarding/1" and an
  // app page opens on the middle of the journey instead of its splash.
  const flowOrder = new Map<string, number>();
  (flowsFile.flows || []).forEach((flow, index) => {
    (flow.screenIds || []).forEach((id: string, position: number) => {
      if (!flowOrder.has(id)) flowOrder.set(id, index * 10_000 + position);
    });
  });
  // A flow's own (reviewed) order wins over the recording's clock: a step never sorts before
  // the step ahead of it, even when its picture was taken from earlier or later in the video.
  const timeOf = new Map(screens.map((screen) => [screen.id, screen.capture?.atSeconds ?? null]));
  const stepTime = new Map<string, number>();
  for (const flow of flowsFile.flows || []) {
    let floor = Number.NEGATIVE_INFINITY;
    for (const id of flow.screenIds || []) {
      const own = timeOf.get(id);
      if (own === undefined || own === null || stepTime.has(id)) continue;
      floor = Math.max(floor, own);
      stepTime.set(id, floor);
    }
  }
  const appOrder = new Map<string, number>();
  screens.forEach((screen, index) => appOrder.set(screen.appId, Math.min(appOrder.get(screen.appId) ?? index, index)));
  screens.sort((a, b) => {
    if (a.appId !== b.appId) return (appOrder.get(a.appId) ?? 0) - (appOrder.get(b.appId) ?? 0);
    const oa: number | null = a.order ?? null;
    const ob: number | null = b.order ?? null;
    if (oa !== null && ob !== null && oa !== ob) return oa - ob;
    if ((oa === null) !== (ob === null)) return oa === null ? 1 : -1;
    const ta = stepTime.get(a.id) ?? a.capture?.atSeconds ?? Number.POSITIVE_INFINITY;
    const tb = stepTime.get(b.id) ?? b.capture?.atSeconds ?? Number.POSITIVE_INFINITY;
    if (ta !== tb) return ta - tb;
    const fa = flowOrder.get(a.id) ?? Number.POSITIVE_INFINITY;
    const fb = flowOrder.get(b.id) ?? Number.POSITIVE_INFINITY;
    if (fa !== fb) return fa - fb;
    return a.file.localeCompare(b.file, undefined, { numeric: true });
  });

  // Where an app lives is the admin's call when they have made one (apps.json `platforms`): its screens are
  // listed on those platforms whichever folder they were captured into, so choosing "Web Apps" for an app whose
  // screens were filed under `web/` moves it out of Webs without moving a file or changing a screen id.
  // Browser platforms stand in for each other and mobile for mobile, so a re-pick never sends a website's
  // screens to iOS. An app with nothing declared keeps the platform of each folder.
  const declaredPlatforms = (appId: string): string[] => {
    const declared = appRecords.get(appId)?.platforms;
    return Array.isArray(declared) ? PLATFORMS.filter((p) => declared.includes(p)) : [];
  };
  // Sites are their own kind: a site's page is never re-filed as a web app's screen (nor the other way).
  const familyOf = (platform: string) => (platform === 'ios' ? 'mobile' : platform === 'site' ? 'site' : 'browser');
  const effectivePlatform = (appId: string, own: string): string => {
    const declared = declaredPlatforms(appId);
    if (!declared.length || declared.includes(own)) return own;
    return declared.find((p) => familyOf(p) === familyOf(own)) ?? declared[0];
  };
  for (const screen of screens) {
    const platform = effectivePlatform(screen.appId, screen.platform);
    if (platform === screen.platform) continue;
    screen.tags = uniq<string>((screen.tags || []).map((tag: string) => (tag === screen.platform ? platform : tag)));
    screen.platform = platform;
  }

  const screensByApp = new Map<string, any[]>();
  for (const screen of screens) {
    if (!screensByApp.has(screen.appId)) screensByApp.set(screen.appId, []);
    screensByApp.get(screen.appId)!.push(screen);
  }

  // A website's pages and sections are never steps of a flow: flows are app journeys (iOS, Web Apps).
  const knownScreenIds = new Set(screens.filter((s) => !s.site).map((s) => s.id));
  const screenById = new Map(screens.map((s) => [s.id, s]));
  const publishedFlows = (flowsFile.flows || [])
    .map((flow) => {
      const missing = (flow.screenIds || []).filter((id: string) => !knownScreenIds.has(id));
      if (missing.length) {
        warnings.push(
          `flow "${flow.id}" drops ${missing.length} screen id(s) not stored or not approved: ${missing.join(', ')}`,
        );
      }
      const screenIds = (flow.screenIds || []).filter((id: string) => knownScreenIds.has(id));
      // The move that led to each step, when automatic capture recorded it.
      const kinds = ['tap', 'type', 'switch-tab', 'scroll', 'back', 'dismiss', 'wait', 'open'];
      const steps = (Array.isArray(flow.steps) ? flow.steps : [])
        .filter((step: any) => step && knownScreenIds.has(step.screenId))
        .map((step: any) => ({
          screenId: step.screenId,
          action:
            step.action && kinds.includes(step.action.kind)
              ? {
                  kind: step.action.kind,
                  label: typeof step.action.label === 'string' && step.action.label.trim() ? step.action.label.trim().slice(0, 60) : null,
                }
              : null,
        }));
      return {
        ...flow,
        platform: effectivePlatform(flow.appId, flow.platform),
        summary: stringOrNull(flow.summary),
        kind: stringOrNull(flowKinds[flow.id]),
        screenIds,
        steps: steps.length === screenIds.length ? steps : screenIds.map((id: string) => ({ screenId: id, action: null })),
        // A flow's screens all come from one capture, in practice — the
        // Screens tab's version filter needs to know which one to keep the
        // Flows tab in step with it.
        version: screenIds.length ? screenById.get(screenIds[0])?.version ?? null : null,
      };
    })
    // A flow of one screen is a journey of one step — a sheet opened and
    // dismissed, a section glimpsed once — and belongs in the tree.
    .filter((flow) => flow.screenIds.length >= 1);

  // A flow may nest inside another of the same app. The reference has to be
  // to a flow that is itself published, and never to itself, or the tree the
  // gallery draws from it would have a dangling branch.
  const publishedFlowIds = new Set(publishedFlows.map((flow) => flow.id));
  for (const flow of publishedFlows) {
    const parentId = typeof flow.parentId === 'string' ? flow.parentId : null;
    const parent = parentId ? publishedFlows.find((candidate) => candidate.id === parentId) : null;
    if (parentId && (!publishedFlowIds.has(parentId) || parentId === flow.id || parent?.appId !== flow.appId)) {
      warnings.push(`flow "${flow.id}" names a parent "${parentId}" that is not published for the same app — shown at the top level`);
    }
    flow.parentId = parent && parentId !== flow.id && parent.appId === flow.appId ? parentId : null;
  }
  // A section title: one screen of its own with other flows under it (Home, Images…). It stays in the list, as the
  // app page's flow map is drawn from it, but it is a heading there, never a flow (journeys.ts).
  const hasBranches = new Set(publishedFlows.map((flow) => flow.parentId).filter(Boolean));
  for (const flow of publishedFlows) (flow as { heading?: boolean }).heading = flow.screenIds.length <= 1 && hasBranches.has(flow.id);

  /**
   * The versions an app's screens are grouped into: one per distinct
   * `screen.version`, dated by the earliest capture seen in it (falling back
   * to the first of that month when no screen carries a real date), newest
   * first. `isLatest` is always the newest by date — there is no manual pin;
   * renaming a version's date (via the admin's rename-version action) is the
   * only way to change which one that is.
   */
  function versionsForApp(appId: string, appScreens: any[]) {
    const datesByVersion = new Map<string, string[]>();
    const platformsByVersion = new Map<string, Set<string>>();
    for (const s of appScreens) {
      if (!datesByVersion.has(s.version)) datesByVersion.set(s.version, []);
      if (s.capturedAt) datesByVersion.get(s.version)!.push(s.capturedAt);
      if (!platformsByVersion.has(s.version)) platformsByVersion.set(s.version, new Set());
      platformsByVersion.get(s.version)!.add(s.platform);
    }
    const entries = Array.from(datesByVersion.entries())
      .map(([id, dates]) => ({ id, capturedAt: dates.length ? dates.slice().sort()[0] : `${id}-01` }))
      .sort((a, b) => b.id.localeCompare(a.id)); // "YYYY-MM-DD" sorts lexically = chronologically, newest first
    const newestId = entries[0]?.id ?? null;
    return entries.map((e) => ({
      id: e.id,
      label: dayLabel(e.id),
      capturedAt: e.capturedAt,
      isLatest: e.id === newestId,
      // Where this upload is: Claude's 27 Oct upload is its web one, so "newest" in iOS skips it.
      platforms: PLATFORMS.filter((p) => platformsByVersion.get(e.id)?.has(p)),
    }));
  }

  // A website section is tagged by what it is (Hero, Pricing…), never the screen classifier's "other", and links to
  // the address of the page it was cut from.
  for (const appScreens of screensByApp.values()) {
    const pages = new Map(appScreens.filter((s) => s.site?.kind === 'page').map((s) => [s.id, s]));
    for (const s of appScreens) {
      if (s.site?.kind !== 'section') continue;
      s.tags = uniq<string>([s.site.sectionType, ...(s.tags || []).filter((t: string) => t !== 'other')].filter(Boolean));
      if (!s.site.pageUrl) s.site.pageUrl = pages.get(s.site.parentId)?.site?.pageUrl ?? pages.get(s.site.parentId)?.source?.url ?? null;
    }
  }

  const apps = Array.from(appsSeen)
    .map((appId) => {
      const app = appRecords.get(appId);
      const appScreens = screensByApp.get(appId) || [];
      const source = sources[appId] || {};
      const logo = app.logo || logoFiles.get(appId) || null;
      const versions = versionsForApp(appId, appScreens);
      // The admin's pick for the card carousel, kept in order but limited to
      // screens that actually published — a deleted or held-back screen is
      // dropped with a warning rather than shown as a blank.
      const appScreenIds = new Set<string>(appScreens.map((s) => s.id));
      const wantedCard: string[] = Array.isArray(app.cardScreens) ? app.cardScreens.filter((v: unknown) => typeof v === 'string') : [];
      const cardScreens = wantedCard.filter((sid) => appScreenIds.has(sid));
      // A website's card shows its pages by itself: the newest capture's, the landing page first, up to four,
      // after any the admin picked. Never its sections — they are parts of those pages.
      const sitePages = appScreens
        .filter((s) => s.platform === 'site' && s.site?.kind === 'page' && !cardScreens.includes(s.id))
        .sort((a, b) => String(b.version).localeCompare(String(a.version)) || Number(b.site.pageType === 'landing') - Number(a.site.pageType === 'landing') || (a.order ?? 0) - (b.order ?? 0));
      const newestSite = sitePages[0]?.version;
      for (const page of sitePages.filter((s) => s.version === newestSite)) {
        if (cardScreens.filter((sid) => sid.startsWith(`${appId}-site-`)).length >= 4) break;
        cardScreens.push(page.id);
      }
      if (cardScreens.length < wantedCard.length) {
        const dropped = wantedCard.filter((sid) => !appScreenIds.has(sid));
        warnings.push(`app "${appId}" card drops ${dropped.length} screen id(s) not stored or not approved: ${dropped.join(', ')}`);
      }
      // Four per platform it has screens on: short of that, the card in that section shows one automatic picture.
      for (const p of PLATFORMS.filter((p) => appScreens.some((s) => s.platform === p))) {
        const here = cardScreens.filter((sid) => sid.startsWith(`${appId}-${p}-`)).length;
        const pagesOnly = p === 'site' && appScreens.some((s) => s.platform === 'site' && s.site);
        if (here < 4 && !pagesOnly) warnings.push(`app "${appId}" has ${here} of 4 card pictures on ${p} — pick them in Apps → ${app.name || appId} → Card`);
      }
      // Where the app lives: what the admin declared, plus anywhere it has published screens.
      const platforms = PLATFORMS.filter(
        (p) => (Array.isArray(app.platforms) && app.platforms.includes(p)) || appScreens.some((s) => s.platform === p),
      );
      return {
        id: appId,
        name: app.name || titleCase(appId),
        slug: appId,
        industry: app.industry,
        platforms,
        website: app.website || null,
        tagline: app.tagline || null,
        logo: logo ? `/api/inspirations/logos/${logo}` : null,
        // A website counts its pages: its sections are parts of those pages, not more of them.
        screenCount: appScreens.filter((s) => s.site?.kind !== 'section').length,
        flowCount: publishedFlows.filter((f) => f.appId === appId && isJourney(f)).length,
        // The same counts per platform it is on: an app on iOS and the web is shown with the count of the
        // section it is seen in (Claude in Webs: its web screens), never the two added together.
        platformCounts: Object.fromEntries(
          PLATFORMS.filter((p) => appScreens.some((s) => s.platform === p)).map((p) => [
            p,
            {
              screens: appScreens.filter((s) => s.platform === p && s.site?.kind !== 'section').length,
              flows: publishedFlows.filter((f) => f.appId === appId && f.platform === p && isJourney(f)).length,
            },
          ]),
        ),
        license: source.license || null,
        attribution: source.attribution || app.name || titleCase(appId),
        versions,
        currentVersion: versions[0]?.id ?? null,
        cardScreens,
        // Per platform, like the screens: an app's iOS store images never show in its Webs section.
        storeShots: Object.fromEntries(
          platforms.flatMap((p) => {
            const set = readStoreShots(root, p, appId, source.redistribution === 'allowed');
            return set ? [[p, set]] : [];
          }),
        ),
        ...readRating(app, problems, appId),
      };
    })
    .sort((a, b) => b.screenCount - a.screenCount || a.name.localeCompare(b.name));

  for (const app of appRecords.values()) {
    if (!app.industry || !(INDUSTRIES as readonly string[]).includes(app.industry)) {
      problems.push(`app "${app.id}" has an unknown industry "${app.industry}"`);
    }
  }

  // Patterns resolve their own examples from the stored screens.
  const patterns = (patternsFile.patterns || [])
    .map((pattern) => {
      const m = pattern.match || {};
      const matched = screens.filter((screen) => {
        // A website's pages and sections live on its own page only (Full Page / Sections), never in a pattern.
        if (screen.site) return false;
        if (m.platforms && !m.platforms.includes(screen.platform)) return false;
        if (m.screenTypes && !m.screenTypes.some((t: string) => (screen.screenTypes ?? [screen.screenType]).includes(t))) return false;
        // Only the screen's main type — a detail screen that is also a little onboarding is not a welcome screen.
        if (m.mainTypes && !m.mainTypes.includes(screen.screenType)) return false;
        if (m.industries && !m.industries.includes(screen.industry)) return false;
        if (m.elements && !m.elements.some((e: string) => screen.elements.includes(e))) return false;
        if (m.tags && !m.tags.some((t: string) => screen.tags.includes(t))) return false;
        // What rules a screen out: a bottom sheet is not a centered dialog, a loading spinner not a progress ring.
        if (m.withoutElements && m.withoutElements.some((e: string) => screen.elements.includes(e))) return false;
        if (m.withoutTypes && m.withoutTypes.some((t: string) => (screen.screenTypes ?? [screen.screenType]).includes(t))) return false;
        return true;
      });
      return {
        id: `pattern-${pattern.slug}`,
        slug: pattern.slug,
        name: pattern.name,
        category: pattern.category,
        description: pattern.description,
        tags: pattern.tags || [],
        screenIds: matched.map((s) => s.id),
      };
    })
    .filter((p) => p.screenIds.length > 0);

  const elementCounts: Record<string, number> = {};
  for (const screen of screens) {
    for (const element of screen.elements) {
      elementCounts[element] = (elementCounts[element] || 0) + 1;
    }
  }

  const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    counts: {
      apps: apps.length,
      screens: screens.filter((s) => !s.site).length,
      flows: publishedFlows.filter(isJourney).length,
      patterns: patterns.length,
      // Screens that show at least one element, each once.
      'ui-elements': screens.filter((s) => s.elements.length > 0).length,
    },
    // What the store actually holds, so filters never offer a value with
    // nothing behind it. `vocabulary` keeps the full accepted sets for
    // validation and for the admin tooling.
    taxonomy: {
      platforms: PLATFORMS.filter((p) => screens.some((s) => s.platform === p)),
      screenTypes: presentInOrder(SCREEN_TYPES, new Set(screens.flatMap((s) => s.screenTypes ?? [s.screenType]))),
      states: presentInOrder(SCREEN_STATES, new Set(screens.flatMap((s) => s.states))),
      industries: PICKABLE_INDUSTRIES.filter((i) => screens.some((s) => s.industry === i)),
      styles: presentInOrder(STYLES, new Set(screens.flatMap((s) => s.style))),
      elements: Object.keys(elementCounts).sort(),
      flowCategories: Array.from(new Set(publishedFlows.map((f) => f.category).filter(Boolean))).sort(),
    },
    vocabulary: {
      platforms: PLATFORMS,
      screenTypes: SCREEN_TYPES,
      states: SCREEN_STATES,
      industries: PICKABLE_INDUSTRIES,
      styles: STYLES,
      flowCategories: FLOW_CATEGORIES,
      permissions: PERMISSIONS,
      reviewStatuses: REVIEW_STATUSES,
      tags: Array.from(tagVocabulary).sort(),
    },
    settings: readLibrarySettings(root),
    apps,
    screens,
    flows: publishedFlows,
    patterns,
    elementCounts,
  };

  writeFileSync(outFile, JSON.stringify(manifest, null, 2) + '\n');

  return { counts: manifest.counts, skipped, warnings, problems, manifestPath: outFile };
}
