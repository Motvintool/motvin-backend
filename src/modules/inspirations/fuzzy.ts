/**
 * App names as a search reads them — the same rules as the site's search box (motvin-web src/lib/inspirations/fuzzy.ts):
 * spaces and dashes don't count, and a small typo in a name still finds it (one wrong letter from four letters on,
 * two from eight). Typos are only forgiven for a word nothing matches as typed.
 */

/** The letters and digits of a text, lower case: "Chat GPT" is "chatgpt". */
export const squash = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '');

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

/** Whether what was typed is the start of a name (or of one of its words) with a small typo: "uxcl" → Uxcel. */
export function nearName(name: string, typed: string): boolean {
  const q = squash(typed);
  const max = q.length >= 8 ? 2 : q.length >= 4 ? 1 : 0;
  if (!max) return false;
  const words = [squash(name), ...name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3)];
  return words.some((word) => {
    for (let len = Math.max(1, q.length - max); len <= q.length + max; len++) {
      if (len <= word.length && editDistance(q, word.slice(0, len)) <= max) return true;
    }
    return false;
  });
}
