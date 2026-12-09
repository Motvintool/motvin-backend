/**
 * How a website's page or section answers a search — the same rule as the site's own (motvin-web
 * src/lib/inspirations/siteMatch.ts siteMatches), so the Sites lists count and show what the search box says.
 * The labels are the site's (motvin-web taxonomy.ts); a test there fails if the two copies ever differ.
 */
import type { InspirationScreen } from './loader.service';

export const PAGE_TYPE_LABEL: Record<string, string> = {
  landing: 'Landing Page',
  pricing: 'Pricing Page',
  about: 'About Page',
  features: 'Features Page',
  product: 'Product Page',
  solutions: 'Solutions Page',
  customers: 'Customers Page',
  blog: 'Blog Page',
  'blog-post': 'Blog Post',
  careers: 'Careers Page',
  contact: 'Contact Page',
  docs: 'Docs Page',
  changelog: 'Changelog Page',
  integrations: 'Integrations Page',
  legal: 'Legal Page',
  login: 'Login Page',
  signup: 'Sign Up Page',
  'not-found': '404 Page',
  other: 'Other Page',
};

export const SECTION_TYPE_LABEL: Record<string, string> = {
  navigation: 'Navigation',
  'nav-menu': 'Navigation Menu',
  hero: 'Hero',
  logos: 'Logos',
  features: 'Features',
  'how-it-works': 'How It Works',
  stats: 'Stats',
  testimonials: 'Testimonials',
  pricing: 'Pricing',
  comparison: 'Comparison',
  faq: 'FAQ',
  team: 'Team',
  blog: 'Blog',
  cta: 'Call to Action',
  contact: 'Contact',
  footer: 'Footer',
  content: 'Content',
};

const titleCase = (id: string) => id.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
export const pageTypeLabel = (id: string) => PAGE_TYPE_LABEL[id] ?? titleCase(id);
export const sectionTypeLabel = (id: string) => SECTION_TYPE_LABEL[id] ?? titleCase(id);

/** The words of a search. */
export const searchWords = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * Whether a site's page or section answers the words: every word is in its site's name or in its own name, address
 * and type (a page) or its own type and heading (a section) — or a word's stem is ("price" finds Pricing).
 */
export function siteMatches(screen: InspirationScreen, words: string[], siteName?: string): boolean {
  if (!words.length) return true;
  const site = screen.site as { kind?: string; heading?: string | null; sectionType?: string | null; pageType?: string | null; customName?: string | null; pageUrl?: string | null } | undefined;
  const fields = site?.kind === 'section'
    ? [siteName, site.heading, site.sectionType && sectionTypeLabel(site.sectionType), site.sectionType === 'nav-menu' ? 'menu' : '']
    : [siteName, screen.name, site?.customName, site?.pageUrl, site?.pageType && pageTypeLabel(site.pageType), site?.pageType === 'landing' ? 'home' : ''];
  const text = fields.filter(Boolean).join(' ').toLowerCase();
  return words.every((w) => text.includes(w) || (w.length >= 4 && text.includes(w.replace(/(?:ing|es|e|s)$/, ''))));
}
