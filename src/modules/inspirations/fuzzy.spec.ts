import { nearName, squash } from './fuzzy';

describe('search app names', () => {
  it('reads spaces and dashes away', () => {
    expect(squash('Chat GPT')).toBe('chatgpt');
  });

  it('finds an app with a small typo, but never from a short word', () => {
    expect(nearName('Uxcel', 'uxcl')).toBe(true);
    expect(nearName('Duolingo', 'duolngo')).toBe(true);
    expect(nearName('Ramp', 'rmp')).toBe(false);
    expect(nearName('Uxcel', 'pricing')).toBe(false);
  });
});
