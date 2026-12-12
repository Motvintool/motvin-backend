import { INSPIRATIONS_ROUTES } from '../routes';
import type { App } from '../types';
import type { PlatformAsk } from './platformAsk';

/**
 * Buddy's shapes and its quick pages — the part the browser (UserChatbot) needs. Kept apart from navAssistant,
 * which runs on the site's server (/api/buddy) and reads the whole library: importing it from a component would
 * put all of that in the browser.
 */

/** A button: a link to go to, or (with `ask`) a follow-up question to send as if typed. */
export type NavTarget = { label: string; hint: string; href: string; iconSrc?: string; ask?: string };
/** A card under an answer: one thing's facts, or (with `columns`/`rows`) a side-by-side comparison. */
/** A comparison's apps head its columns; `lead` in a row is the column with the most, when one alone has it. */
export type NavCard = { title: string; iconSrc?: string; facts: string[]; href?: string; columns?: string[]; apps?: { name: string; iconSrc?: string; href: string; subtitle: string }[]; rows?: { label: string; values: string[]; lead?: number }[] };
/** Something the guide may do for the visitor, once they confirm it. */
/** The one thing Buddy does beyond showing: copy a link, after the visitor says yes. */
export type GuideAction = { kind: 'copy'; href: string; label: string };
export type ReplyKind = 'nav' | 'answer' | 'clarify' | 'fallback' | 'smalltalk' | 'error' | 'action';
/** `asked`: the question as it was answered — a platform move ("for web") joined to the question before it. */
export type NavReply = { text: string; targets: NavTarget[]; go?: NavTarget; card?: NavCard; app?: App; error?: boolean; kind?: ReplyKind; action?: GuideAction; results?: NavTarget[]; asked?: string };
/** What the guide knows going in: the app being talked about, what it last listed, and the page the visitor is on. */
/**
 * `previous`: the last question that was about something (not a greeting), for a move like "for web"; `ask`: the
 * platform the message names (platformAsk), worked out once for the whole message.
 */
export type NavContext = { app: App | null; results?: NavTarget[] | null; page?: { pathname: string; search?: string } | null; previous?: string | null; ask?: PlatformAsk | null };

export const PAGES_FOR_NAV: { keys: string[]; target: NavTarget }[] = [
  { keys: ['explore', 'home', 'inspirations', 'start'], target: { label: 'Explore', hint: 'Home', href: INSPIRATIONS_ROUTES.explore } },
  { keys: ['apps', 'all apps', 'app list', 'browse apps'], target: { label: 'Apps', hint: 'Page', href: INSPIRATIONS_ROUTES.apps } },
  { keys: ['screens', 'all screens'], target: { label: 'Screens', hint: 'Page', href: INSPIRATIONS_ROUTES.screens } },
  { keys: ['flows', 'flow', 'user flows', 'all flows'], target: { label: 'Flows', hint: 'Page', href: INSPIRATIONS_ROUTES.flows } },
  { keys: ['ui elements', 'ui element', 'elements', 'components', 'ui', 'ui kit', 'ui components'], target: { label: 'UI elements', hint: 'Page', href: INSPIRATIONS_ROUTES.uiElements } },
  { keys: ['patterns', 'pattern'], target: { label: 'Patterns', hint: 'Page', href: INSPIRATIONS_ROUTES.patterns } },
  { keys: ['collections', 'collection', 'boards', 'saved', 'my boards', 'my collections', 'my collection', 'my saved', 'saved items', 'saved apps', 'saved screens', 'what did i save', 'what have i saved', 'my saves', 'bookmarks', 'my bookmarks', 'favorites', 'favourites', 'my favorites', 'my favourites'], target: { label: 'Collections', hint: 'Page', href: INSPIRATIONS_ROUTES.collections } },
  { keys: ['icons', 'icon library'], target: { label: 'Icon library', hint: 'Page', href: '/icons' } },
  // After the quick pages (QUICK_PAGES takes 1–6), so their order stays.
  // Not plain "settings": that's the settings screens (as "login" is login screens), of the app being talked
  // about if there is one. The visitor's own page is "my settings", "account settings" and the like.
  { keys: ['my settings', 'account settings', 'motvin settings', 'my account', 'preferences', 'profile settings'], target: { label: 'Settings', hint: 'Page', href: INSPIRATIONS_ROUTES.settings } },
  { keys: ['search', 'search page', 'advanced search'], target: { label: 'Search', hint: 'Page', href: INSPIRATIONS_ROUTES.search } },
];

/** "app store screenshots", "store screenshots", "marketing screenshots", "app store screens": an app's store set. */
export const STORE_SHOTS = /\b(?:app ?store|play ?store|store|marketing|listing)\s+(?:screenshots?|screen ?shots?|screens?|images?|shots)\b|\bstore ?shots\b/;

export const QUICK_PAGES: NavTarget[] = PAGES_FOR_NAV.slice(1, 7).map((page) => page.target);
