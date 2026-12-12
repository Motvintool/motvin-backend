/**
 * An iOS app's App Store numbers (rating, price, top-chart rank, latest release) — the same lookup as the site's
 * (motvin-web src/lib/inspirations/storeStats.ts), so the app lists' Filters can be worked out here, once, instead
 * of every visitor's browser asking Apple for every app.
 *
 * Kept for a day per app; `warm` reads the ones not known yet a few at a time in the background, so a list never
 * waits on Apple (an app not read yet simply has no numbers for the moment). Charts are shared between apps.
 */
/* eslint-disable @typescript-eslint/no-unused-vars */
export type StoreStats = {
  platform: 'ios';
  /** Store listing URL. */
  url: string | null;
  /** iOS: how many ratings the listing has, compacted ("42.5M"). */
  ratings: string | null;
  /** iOS: average star rating out of 5. */
  rating: number | null;
  /** iOS: "Free" or a price like "$4.99". */
  price: string | null;
  /** iOS: download size, e.g. "210 MB". */
  size: string | null;
  /** iOS: ISO date of the latest release. */
  updated: string | null;
  /** iOS: current version string. */
  version: string | null;
  /** Rank within the store's top-free chart for the app's category. */
  rank: { position: number; category: string; country: string } | null;
  /** Rank in the store's overall top-free chart. */
  overallRank: number | null;
};

const BLANK: StoreStats = {
  platform: 'ios', url: null, ratings: null, rating: null, price: null, size: null,
  updated: null, version: null, rank: null, overallRank: null,
};

const REVALIDATE = 60 * 60 * 24;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

async function getText(url: string, _fresh = false): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(6000),
    });
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

async function getJson<T>(url: string, fresh = false): Promise<T | null> {
  const text = await getText(url, fresh);
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function compact(n: number): string {
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

type ItunesResult = {
  trackId: number;
  trackName: string;
  trackViewUrl: string;
  primaryGenreId: number;
  primaryGenreName: string;
  userRatingCount?: number;
  averageUserRating?: number;
  formattedPrice?: string;
  fileSizeBytes?: string;
  currentVersionReleaseDate?: string;
  version?: string;
};
type Chart = { feed?: { entry?: { id: { attributes: { 'im:id': string } } }[] } };

/** A chart, read once a day and shared by every app ranked in it. */
const charts = new Map<string, { at: number; chart: Promise<Chart | null> }>();
function chartOf(url: string): Promise<Chart | null> {
  const k = charts.get(url);
  if (k && Date.now() - k.at < REVALIDATE * 1000) return k.chart;
  const chart = getJson<Chart>(url);
  charts.set(url, { at: Date.now(), chart });
  return chart;
}

async function rankIn(url: string, trackId: number, fresh = false): Promise<number | null> {
  const chart = await chartOf(url);
  const ids = chart?.feed?.entry?.map((e) => e.id.attributes['im:id']) ?? [];
  const i = ids.indexOf(String(trackId));
  return i >= 0 ? i + 1 : null;
}

/**
 * Storefronts to read, in order of preference. An app is ranked in the market it
 * actually sells in — Swiggy and Zomato are in India's charts, not the US's — so
 * the storefront where it places best is the one reported, and the listing
 * details (ratings, size, link) come from that same storefront. An app that
 * ranks nowhere falls back to the first storefront that lists it at all.
 */
const STOREFRONTS = [
  { code: 'us', name: 'US' },
  { code: 'in', name: 'India' },
] as const;

type Storefront = {
  code: string;
  name: string;
  hit: ItunesResult | null;
  rank: number | null;
  overallRank: number | null;
};

async function iosStorefront(name: string, front: (typeof STOREFRONTS)[number], fresh = false): Promise<Storefront> {
  const search = await getJson<{ results: ItunesResult[] }>(
    `https://itunes.apple.com/search?term=${encodeURIComponent(name)}&entity=software&country=${front.code}&limit=5`,
    fresh,
  );
  const results = search?.results ?? [];
  const want = norm(name);
  // Prefer a listing whose title starts with the app's name over the raw top hit.
  const hit = results.find((r) => norm(r.trackName).startsWith(want)) ?? results[0] ?? null;
  if (!hit) return { ...front, hit: null, rank: null, overallRank: null };
  const [rank, overallRank] = await Promise.all([
    rankIn(`https://itunes.apple.com/${front.code}/rss/topfreeapplications/limit=200/genre=${hit.primaryGenreId}/json`, hit.trackId, fresh),
    rankIn(`https://itunes.apple.com/${front.code}/rss/topfreeapplications/limit=200/json`, hit.trackId, fresh),
  ]);
  return { ...front, hit, rank, overallRank };
}

async function iosStats(name: string, fresh = false): Promise<StoreStats> {
  const empty: StoreStats = { ...BLANK, platform: 'ios' };
  const fronts = await Promise.all(STOREFRONTS.map((f) => iosStorefront(name, f, fresh)));
  // Best placing wins; on a tie the earlier storefront (US) does.
  const ranked = fronts
    .filter((f) => f.hit && f.rank)
    .reduce<Storefront | undefined>((best, f) => (!best || (f.rank ?? Infinity) < (best.rank ?? Infinity) ? f : best), undefined);
  const hit = (ranked ?? fronts.find((f) => f.hit))?.hit;
  if (!hit) return empty;

  const bytes = Number(hit.fileSizeBytes);
  return {
    ...empty,
    url: hit.trackViewUrl,
    ratings: hit.userRatingCount ? compact(hit.userRatingCount) : null,
    rating: hit.averageUserRating ? Math.round(hit.averageUserRating * 10) / 10 : null,
    price: hit.formattedPrice ?? null,
    size: bytes > 0 ? `${Math.round(bytes / 1_048_576)} MB` : null,
    updated: hit.currentVersionReleaseDate ?? null,
    version: hit.version ?? null,
    rank: ranked?.rank && ranked.hit
      ? { position: ranked.rank, category: ranked.hit.primaryGenreName, country: ranked.name }
      : null,
    overallRank: ranked?.overallRank ?? null,
  };
}


/** The numbers kept per app name (normalised), with when they were read. */
const kept = new Map<string, { stats: StoreStats; at: number }>();
const reading = new Set<string>();
const DAY_MS = REVALIDATE * 1000;
const RETRY_MS = 60 * 60 * 1000;

/** The numbers known for an app now (null when not read yet, or a day old). */
export function knownStoreStats(name: string): StoreStats | null {
  const k = kept.get(norm(name));
  // A lookup that found nothing (Apple busy or unreachable) is tried again within the hour, not kept for a day.
  const life = k?.stats.url ? DAY_MS : RETRY_MS;
  return k && Date.now() - k.at < life ? k.stats : null;
}

/** Whether every one of these apps' numbers is known (fresh). */
export function storeStatsReady(names: string[]): boolean {
  return names.every((n) => knownStoreStats(n) !== null);
}

/** Reads, in the background, the numbers of the apps not known yet — `at` a time. */
export function warmStoreStats(names: string[], at = 2): void {
  const missing = [...new Set(names)].filter((n) => knownStoreStats(n) === null && !reading.has(norm(n)));
  if (!missing.length) return;
  missing.forEach((n) => reading.add(norm(n)));
  let next = 0;
  const worker = async () => {
    while (next < missing.length) {
      const name = missing[next++];
      try {
        kept.set(norm(name), { stats: await iosStats(name), at: Date.now() });
        // A short pause between apps, so Apple isn't asked too fast (it answers nothing when it is).
        await new Promise((r) => setTimeout(r, 300));
      } catch {
        kept.set(norm(name), { stats: { ...BLANK }, at: Date.now() });
      } finally {
        reading.delete(norm(name));
      }
    }
  };
  for (let i = 0; i < Math.min(at, missing.length); i++) void worker();
}
