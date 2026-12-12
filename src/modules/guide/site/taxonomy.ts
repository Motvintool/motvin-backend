import type {
  ContentKind,
  Industry,
  PatternCategory,
  Platform,
  ScreenState,
  ScreenType,
  Style,
} from './types';

/**
 * Display labels for the taxonomy. The values themselves come from the store
 * (the manifest reports which platforms, screen types, industries, styles and
 * element kinds are actually present); this module only decides how each one
 * is written in the interface.
 */

/**
 * Web (sites): what a page is, and what a part of a page is, in the order the tag buttons show them. The same
 * ids the Motvin Web Recorder writes (motvin-web-recorder/src/site/siteTypes.js). An id missing here is shown
 * title-cased rather than dropped.
 */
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
/** What a site's page is called: its own name when it was given one ("Integrations Hub"), else its type's ("Pricing Page"). */
// A landing page is the site's home page, so it is called Home (its type, in filters, stays Landing Page).
export const sitePageName = (site?: { pageType?: string | null; customName?: string | null } | null) =>
  site?.customName || (site?.pageType === 'landing' ? 'Home' : pageTypeLabel(site?.pageType ?? 'other'));
export const sectionTypeLabel = (id: string) => SECTION_TYPE_LABEL[id] ?? titleCase(id);

export const PLATFORM_LABEL: Record<Platform, string> = {
  ios: 'iOS',
  webapp: 'Web Apps',
  site: 'Sites',
};

export const SCREEN_TYPE_LABEL: Record<ScreenType, string> = {
  landing: 'Landing',
  splash: 'Splash',
  onboarding: 'Onboarding',
  permission: 'Permission',
  login: 'Login',
  signup: 'Sign up',
  home: 'Home',
  dashboard: 'Dashboard',
  feed: 'Feed',
  search: 'Search',
  detail: 'Detail',
  product: 'Product',
  cart: 'Cart',
  checkout: 'Checkout',
  pricing: 'Pricing',
  profile: 'Profile',
  settings: 'Settings',
  notifications: 'Notifications',
  messages: 'Messages',
  map: 'Map',
  calendar: 'Calendar',
  player: 'Player',
  form: 'Form',
  modal: 'Modal',
  success: 'Success',
  error: 'Error',
  empty: 'Empty state',
  loading: 'Loading',
  other: 'Other',
};

/** Label for a screen type, including one this build has not seen. */
export function screenTypeLabel(type: string): string {
  return (
    SCREEN_TYPE_LABEL[type as ScreenType] ??
    type.split(/[-_\s]+/).map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ')
  );
}

export const SCREEN_STATE_LABEL: Record<ScreenState, string> = {
  loading: 'Loading',
  empty: 'Empty',
  error: 'Error',
  success: 'Success',
  modal: 'Modal',
  'bottom-sheet': 'Bottom sheet',
  toast: 'Toast',
  'coach-mark': 'Coach mark',
  permission: 'Permission',
  scrolled: 'Scrolled',
  keyboard: 'Keyboard',
};

export function screenStateLabel(state: string): string {
  return (
    SCREEN_STATE_LABEL[state as ScreenState] ??
    state.split(/[-_\s]+/).map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ')
  );
}

/**
 * The finer type the capture pipeline recorded, written for people.
 * "coach_mark" → "Coach mark", "otp" → "Verification code".
 */
export function fineTypeLabel(fineType: string): string {
  const special: Record<string, string> = {
    otp: 'Verification code',
    empty_state: 'Empty state',
    search_results: 'Search results',
    product_detail: 'Product detail',
    coach_mark: 'Coach mark',
    bottom_sheet: 'Bottom sheet',
    external_auth: 'External sign-in',
    confirmation: 'Success',
  };
  return special[fineType] ?? screenTypeLabel(fineType);
}

export const INDUSTRY_LABEL: Record<Industry, string> = {
  saas: 'SaaS',
  fintech: 'Fintech',
  healthcare: 'Healthcare',
  ecommerce: 'E-commerce',
  education: 'Education',
  travel: 'Travel',
  productivity: 'Productivity',
  ai: 'AI',
  social: 'Social',
  finance: 'Finance',
  food: 'Food & drink',
  entertainment: 'Entertainment',
  lifestyle: 'Lifestyle',
  // What a visitor sees. The admin says "Needs category" instead (see AppsPanel).
  unsorted: 'Uncategorised',
};

export const STYLE_LABEL: Record<Style, string> = {
  minimal: 'Minimal',
  editorial: 'Editorial',
  bold: 'Bold',
  dark: 'Dark',
  light: 'Light',
  playful: 'Playful',
  corporate: 'Corporate',
  experimental: 'Experimental',
};

/**
 * Element kinds are open-ended: a sidecar file may record a kind this table
 * has never seen, and it should still read properly in the UI.
 */
/** Label for a style, including one this build has not seen. */
export function styleLabel(style: string): string {
  return STYLE_LABEL[style as Style] ?? style.split(/[-_\s]+/).map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}

export const ELEMENT_LABEL: Record<string, string> = {
  button: 'Button',
  input: 'Input',
  search: 'Search',
  card: 'Card',
  navigation: 'Navigation',
  sidebar: 'Sidebar',
  'bottom-nav': 'Bottom Navigation',
  tabs: 'Tabs',
  table: 'Table',
  chart: 'Chart',
  'kpi-card': 'KPI Card',
  'progress-ring': 'Progress Ring',
  form: 'Form',
  modal: 'Modal',
  'bottom-sheet': 'Bottom Sheet',
  toggle: 'Toggle',
  avatar: 'Avatar',
  badge: 'Badge',
  icon: 'Icon',
  image: 'Image',
  list: 'List',
  chip: 'Chip',
  stepper: 'Stepper',
  'date-picker': 'Date Picker',
  'filter-panel': 'Filter Panel',
  cta: 'CTA',
  'empty-state': 'Empty State',
  'success-state': 'Success State',
  notification: 'Notification',
};

/** Label for any element kind, including ones not in the table above. */
export function elementLabel(kind: string): string {
  return (
    ELEMENT_LABEL[kind] ??
    kind.split('-').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ')
  );
}

export const FLOW_CATEGORY_LABEL: Record<string, string> = {
  onboarding: 'Onboarding',
  checkout: 'Checkout',
  authentication: 'Authentication',
  search: 'Search',
  settings: 'Settings',
  creation: 'Creation',
  discovery: 'Discovery',
};

/**
 * How a screenshot came to be in the library. This is the one field the
 * licensing gate requires, so it is shown on the screen page rather than kept
 * to the admin form.
 */
export const PERMISSION_LABEL: Record<string, string> = {
  'owner-granted': 'Published with permission',
  'open-source': 'Open-source app',
  'public-domain': 'Public domain',
  'own-work': 'Our own product',
  'fair-use-reference': 'Editorial reference',
};

/** Shorter wording for the admin form, where the context is already clear. */
export const PERMISSION_LABEL_SHORT: Record<string, string> = {
  'owner-granted': 'Owner gave permission',
  'open-source': 'Open-source app',
  'public-domain': 'Public domain',
  'own-work': 'Our own product or capture',
  'fair-use-reference': 'Editorial reference',
};

/** Label for any category, including ones typed in by hand. */
export function flowCategoryLabel(category: string): string {
  return (
    FLOW_CATEGORY_LABEL[category] ??
    category.split(/[-_\s]+/).map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ')
  );
}

export const PATTERN_CATEGORIES: PatternCategory[] = [
  'Navigation',
  'Search',
  'Filters',
  'Cards',
  'Tables',
  'Charts',
  'Forms',
  'Modals',
  'Tabs',
  'Bottom Navigation',
  'Date Pickers',
  'Empty States',
  'Notifications',
  'Checkout',
  'Onboarding',
];

export const CONTENT_KINDS: { kind: ContentKind; label: string; href: string }[] = [
  { kind: 'apps', label: 'Apps', href: '/inspirations/apps' },
  { kind: 'screens', label: 'Screens', href: '/inspirations/screens' },
  { kind: 'ui-elements', label: 'UI Elements', href: '/inspirations/ui-elements' },
  { kind: 'flows', label: 'Flows', href: '/inspirations/flows' },
  { kind: 'patterns', label: 'Patterns', href: '/inspirations/patterns' },
];

/** What the "Apps" content type is called in the Webs section, where it lists web apps and websites. */
export const WEBS_APPS_LABEL = 'Webs';

/** Compact "116K" style counts — never dominant, always readable. */
export { formatCount } from './listing';
