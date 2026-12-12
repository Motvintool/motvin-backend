/**
 * How a search reads names, the same in every search box and list:
 *
 * - Spaces, dashes and dots don't count: "chat gpt" finds ChatGPT, "signup" finds Sign Up.
 * - A small typo in an app's name still finds it ("uxcl" is Uxcel, "duolngo" Duolingo): one wrong letter from
 *   four letters on, two from eight. Typos are only forgiven where nothing matches as typed, so a real word is
 *   never taken for a near name ("form" doesn't turn into Forest when screens say "form").
 *
 * The backend reads app names the same way (motvin-backend src/modules/inspirations/fuzzy.ts).
 */

/** The letters and digits of a text, lower case: "Chat GPT" and "chat-gpt" are both "chatgpt". */
export const squash = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Whether `text` holds the words typed, spaces and dashes aside ("sign up" in "Signup forms"). */
export function says(text: string, query: string): boolean {
  const q = squash(query);
  return Boolean(q) && squash(text).includes(q);
}

/** How many letters to change, add or drop to turn one word into the other. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** The typos forgiven for what was typed: none under four letters, one from four, two from eight. */
const allowed = (typed: string) => (typed.length >= 8 ? 2 : typed.length >= 4 ? 1 : 0);

/**
 * Whether what was typed is a name with a typo: the start of the name (or of one of its words), give or take a
 * letter, is that close. "uxcl" → Uxcel, "duolngo" → Duolingo, "chatgtp" → ChatGPT.
 */
export function nearName(name: string, typed: string): boolean {
  const q = squash(typed);
  const max = allowed(q);
  if (!max) return false;
  const words = [squash(name), ...name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3)];
  return words.some((word) => {
    for (let len = Math.max(1, q.length - max); len <= q.length + max; len++) {
      if (len <= word.length && editDistance(q, word.slice(0, len)) <= max) return true;
    }
    return false;
  });
}

/**
 * The names a search finds: those that hold it as typed (spaces aside), or — only when none does — those it is a
 * typo of. `nameOf` reads each item's name.
 */
export function findByName<T>(items: readonly T[], typed: string, nameOf: (item: T) => string): T[] {
  if (!squash(typed)) return [];
  const exact = items.filter((item) => says(nameOf(item), typed));
  return exact.length ? exact : items.filter((item) => nearName(nameOf(item), typed));
}
