/**
 * An app's own colour, read off its logo — the same way the site reads it (motvin-web useLogoTint.ts colourOf and
 * hues.ts hueOf; a test there fails if the rule here ever differs): the logo drawn at 24×24, its strongly coloured
 * pixels averaged (white, black and greys left out), then named as one of the colour filter's hues. Worked out
 * here once per logo, so the colour filter runs on the server for every list instead of every visitor's browser
 * reading every logo.
 */
// Required as the rest of the backend does (figma-image.service.ts): the module has no default export here.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp: typeof import('sharp').default = require('sharp');

export type PaletteHue = 'red' | 'orange' | 'yellow' | 'green' | 'teal' | 'blue' | 'purple' | 'pink' | 'mono';

/** The logo's colour as "rgb(r, g, b)", or null for a colourless mark (or one that can't be read). */
export async function logoTint(file: string): Promise<string | null> {
  const size = 24;
  try {
    const { data } = await sharp(file).resize(size, size, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let r = 0;
    let g = 0;
    let b = 0;
    let n = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 200) continue;
      const max = Math.max(data[i], data[i + 1], data[i + 2]);
      const min = Math.min(data[i], data[i + 1], data[i + 2]);
      // Coloured enough, and neither near-white nor near-black.
      if (max - min < 60 || max < 60 || min > 235) continue;
      r += data[i];
      g += data[i + 1];
      b += data[i + 2];
      n += 1;
    }
    // A mark with only a sliver of colour (a small dot on black) is treated as colourless.
    if (n < size * size * 0.06) return null;
    return `rgb(${Math.round(r / n)}, ${Math.round(g / n)}, ${Math.round(b / n)})`;
  } catch {
    return null;
  }
}

export function hueOf(rgb: string | null | undefined): PaletteHue {
  const m = rgb?.match(/(\d+),\s*(\d+),\s*(\d+)/);
  if (!m) return 'mono';
  const [r, g, b] = [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (s < 0.18 || l < 0.12 || l > 0.94) return 'mono';
  let h = 0;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h < 15 || h >= 345) return 'red';
  if (h < 40) return 'orange';
  if (h < 65) return 'yellow';
  if (h < 160) return 'green';
  if (h < 195) return 'teal';
  if (h < 255) return 'blue';
  if (h < 290) return 'purple';
  return 'pink';
}
