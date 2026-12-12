import { countOf } from './listing';
import { findByName, squash } from './fuzzy';
import { pageTypeLabel, sectionTypeLabel } from './taxonomy';
import type { Screen } from './types';

/** The words of a search, as the Sites list and every pointer to it read them. */
export const searchWords = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * Whether a site's page or section answers a search: every word is in its site's name or in its own name, address
 * and type (a page: "Pricing", "Home") or its own type and heading (a section: "Footer", "Watch menu") — or a word's
 * stem is ("price" finds Pricing). One rule for the Sites list,
 * the search box's Sites and the search page's "Also on Sites", so they always count the same.
 */
export function siteMatches(screen: Screen, words: string[], siteName?: string): boolean {
  if (!words.length) return true;
  const site = screen.site;
  // A section by what it is itself (its type, its heading), never by the page it is on: a pricing page's FAQ is not
  // a pricing section. A page by its name, type and address.
  const fields = site?.kind === 'section'
    ? [siteName, site.heading, site.sectionType && sectionTypeLabel(site.sectionType), site.sectionType === 'nav-menu' ? 'menu' : '']
    : [siteName, screen.name, site?.customName, site?.pageUrl, site?.pageType && pageTypeLabel(site.pageType), site?.pageType === 'landing' ? 'home' : ''];
  const text = fields.filter(Boolean).join(' ').toLowerCase();
  return words.every((w) => text.includes(w) || (w.length >= 4 && text.includes(w.replace(/(?:ing|es|e|s)$/, ''))));
}

/**
 * What a search finds on Sites, for a pointer to it from another platform: the sites it names ("apple" is Apple's
 * site — not all 110 of its sections, which only match because of the site's name), and otherwise how many pages
 * and sections mention it in their own name, type or heading.
 */
export function siteSearchSummary<A extends { id: string; name: string; platforms: string[] }>(
  query: string,
  pages: Screen[],
  sections: Screen[],
  apps: A[],
): { sites: { app: A; pages: number }[]; pages: number; sections: number; typed: SiteTypeCount | null } {
  const words = searchWords(query);
  if (!words.length) return { sites: [], pages: 0, sections: 0, typed: null };
  // A site by its name as the search box reads names (fuzzy.ts): spaces aside, or with a small typo.
  const sites = findByName(apps.filter((app) => app.platforms.includes('site')), query, (app) => app.name)
    .map((app) => ({ app, pages: pages.filter((p) => p.appId === app.id).length }))
    .filter((site) => site.pages > 0);
  // Its own words only (not its site's name), so a site's name never counts all of its pages.
  return {
    sites,
    pages: pages.filter((sc) => siteMatches(sc, words)).length,
    sections: sections.filter((sc) => siteMatches(sc, words)).length,
    typed: siteTypeNamed(query, pages, sections),
  };
}

/** A page or section type the words name ("pricing"), with how many of each there are. */
export type SiteTypeCount = { pageType: string | null; pages: number; sectionType: string | null; sections: number };

/** A page type's name as the search box shows it ("Home", "Pricing"), and a section type's ("Menu", "Footer"). */
export const sitePageTypeName = (type: string) => (type === 'landing' ? 'Home' : pageTypeLabel(type).replace(/ Page$/, ''));
export const siteSectionTypeName = (type: string) => (type === 'nav-menu' ? 'Menu' : sectionTypeLabel(type));

/**
 * The page and section types the words are the name of ("pricing" is the Pricing page type and the Pricing section
 * type; "price" too, by its stem), each counted by type — the same numbers as the search box's "Pricing sections ·
 * 20" and the Sites list of that type, so every pointer to it says one number. Null when they name no type.
 */
export function siteTypeNamed(query: string, pages: Screen[], sections: Screen[]): SiteTypeCount | null {
  const q = squash(query);
  if (q.length < 3) return null;
  const stem = q.length >= 4 ? q.replace(/(?:ing|es|e|s)$/, '') : q;
  const names = (name: string) => { const n = squash(name); return n === q || (n.startsWith(stem) && stem.length >= 4); };
  const tally = (list: Screen[], of: (s: Screen) => string | null | undefined, nameOf: (t: string) => string) => {
    const counts = new Map<string, number>();
    for (const s of list) { const t = of(s); if (t && t !== 'other' && names(nameOf(t))) counts.set(t, (counts.get(t) ?? 0) + 1); }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;
  };
  const page = tally(pages, (s) => s.site?.pageType, sitePageTypeName);
  const section = tally(sections, (s) => s.site?.sectionType, siteSectionTypeName);
  if (!page && !section) return null;
  return { pageType: page?.[0] ?? null, pages: page?.[1] ?? 0, sectionType: section?.[0] ?? null, sections: section?.[1] ?? 0 };
}

/** "15 pages, 20 sections" (only what there is), and the Sites list that shows them: its pages, else its sections. */
export function siteTypeHint(typed: SiteTypeCount, sitesPath: string): { hint: string; href: string } {
  const hint = [typed.pages && `${countOf(typed.pages, 'page', 'pages')}`, typed.sections && `${countOf(typed.sections, 'section', 'sections')}`].filter(Boolean).join(', ');
  const href = typed.pageType
    ? `${sitesPath}?platform=web&type=${encodeURIComponent(typed.pageType)}`
    : `${sitesPath}?platform=web&tab=sections&type=${encodeURIComponent(typed.sectionType ?? '')}`;
  return { hint, href };
}
