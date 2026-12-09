import type { Screen, ScreenType } from './types';

/**
 * The search box's screen-type cards (Top rated, iOS and Web Apps): which types, and how the two clearest screens
 * of each are chosen. The backend picks them (it holds the screens) and sends just those two per type; the box
 * names the cards. The backend keeps an exact copy of this file (a test checks).
 */
export const FIGMA_TOP_RATED_CARDS = [
  ['Login', 'login'],
  ['Signup', 'signup'],
  ['Home', 'home'],
  ['Dashboard', 'dashboard'],
  ['Search', 'search'],
  ['Checkout', 'checkout'],
  ['Setting', 'settings'],
  ['Onboarding', 'onboarding'],
  ['Profile', 'profile'],
  ['Feed', 'feed'],
  ['Detail', 'detail'],
  ['Product', 'product'],
  ['Cart', 'cart'],
] as const satisfies readonly (readonly [string, ScreenType])[];
export const TYPE_CARDS_SHOWN = 7;
/** How many screens of each type the clearest two are chosen from. */
export const TYPE_CANDIDATES = 120;
/** Flow names that mark a screen as clearly of a type — the type tags alone are loose (a carousel or a dialog
 *  can be tagged "signup"), so a screen from a flow named for the type is the better example of it. */
const TYPE_FLOW_WORDS: Partial<Record<ScreenType, string[]>> = {
  login: ['login', 'log-in', 'logging-in', 'sign-in', 'signin'],
  signup: ['sign-up', 'signup', 'register', 'create-account', 'creating-an-account'],
  home: ['home'],
  dashboard: ['dashboard'],
  search: ['search', 'searching'],
  checkout: ['checkout', 'payment', 'paying', 'cart', 'order'],
  settings: ['setting', 'preference', 'account'],
  onboarding: ['onboarding', 'welcome', 'get-started'],
  profile: ['profile'],
  feed: ['feed'],
  detail: ['detail'],
  product: ['product'],
  cart: ['cart', 'bag', 'basket'],
};


/** The two clearest screens of a type among the library's curated ones. The type tags and flow names are both
 *  loose (an event menu filed under "creating an account", a loading skeleton under "home"), so what the
 *  screen is described as holding counts most: a form's fields for a sign-up or login, a tab bar and a full
 *  page for a home, a search bar and results for a search. Plain screens beat dialogs, sheets, toasts, the
 *  keyboard up or a loading state; the two come from different apps. */
export function bestOfType(type: ScreenType, items: Screen[]): Screen[] {
  const words = TYPE_FLOW_WORDS[type] ?? [type];
  const count = (about: string, what: string) => {
    const match = about.match(new RegExp(`(\\d+) ${what}`));
    return match ? Number(match[1]) : about.includes(`a ${what}`) || about.includes(`1 ${what}`) ? 1 : 0;
  };
  const score = (screen: Screen) => {
    const flow = screen.file.split('/').slice(-2, -1)[0]?.toLowerCase() ?? '';
    const about = screen.description.toLowerCase();
    const inputs = count(about, 'input field');
    const texts = count(about, 'text element');
    let points = 0;
    if (words.some((word) => flow.includes(word))) points += 2;
    if (screen.fineType === type) points += 1;
    if (screen.states.length === 0) points += 1;
    if (/dialog|toast|over a dimmed|sheet|loading|skeleton/.test(about)) points -= 3;
    // The keyboard up hides most of a screen — except a search, where it's the moment itself.
    if (type !== 'search' && about.includes('keyboard open')) points -= 3;
    // A full, settled page rather than a near-empty one.
    if (texts >= 12) points += 1;
    if (type === 'signup') points += inputs >= 2 ? 3 : 0;
    if (type === 'login') {
      // An app's own way in names it on its main button ("Log in or sign up", "Continue with Phone"); a bare
      // "Sign in" is as often a system password sheet or a partner's page.
      const action = about.match(/primary action labelled “([^”]*)”/)?.[1] ?? '';
      if (/log in or sign up|continue with/.test(action)) points += 5;
      else if (/log in|sign in/.test(action)) points += 2;
      if (inputs >= 1) points += 1;
      if (screen.fineType === 'external_auth') points -= 3;
    }
    if (type === 'home') {
      if (about.includes('tab bar')) points += 2;
      if (texts >= 15) points += 1;
      if (/category chips|search bar/.test(about)) points += 1;
    }
    if (type === 'search') {
      if (about.includes('search bar')) points += 3;
      if (about.includes('results')) points += 1;
      if (texts >= 15) points += 1;
      // Prices make it a menu or a product page that happens to have a search box, not a search; a big call to
      // action, a landing page.
      if (about.includes('prices')) points -= 4;
      if (about.includes('primary action')) points -= 1;
    }
    return points;
  };
  const ranked = items.map((screen, i) => ({ screen, i, points: score(screen) })).sort((a, b) => b.points - a.points || a.i - b.i);
  const first = ranked[0]?.screen;
  if (!first) return [];
  const second = ranked.find(({ screen }) => screen.id !== first.id && screen.appId !== first.appId)?.screen ?? ranked[1]?.screen;
  return second ? [first, second] : [first];
}
