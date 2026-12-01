import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildInspirationsManifest, currentVersionId, dayLabel, listAppScreenFiles, localDateString, screenIdFor } from './manifest.builder';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp = require('sharp');
import { readFileSync } from 'fs';

/**
 * `localDateString` exists specifically because `toISOString()` reports UTC,
 * which is a different calendar day from local "today" for several hours
 * around local midnight — the bug this covers is a real one: an admin
 * uploading just after midnight IST (UTC+5:30) got yesterday's date as their
 * "today" version.
 */
describe('localDateString', () => {
  it('reads the date from local time, not UTC', () => {
    // 00:30 IST on the 30th is still 19:00 UTC on the 29th — a naive
    // `toISOString().slice(0, 10)` would answer "2026-09-29" here.
    const justAfterLocalMidnight = new Date(2026, 8, 30, 0, 30, 0);
    expect(justAfterLocalMidnight.toISOString().slice(0, 10)).toBe('2026-09-29');
    expect(localDateString(justAfterLocalMidnight)).toBe('2026-09-30');
  });

  it('pads a single-digit month or day', () => {
    expect(localDateString(new Date(2026, 0, 5))).toBe('2026-01-05');
  });

  it('defaults to right now when given no date', () => {
    const now = new Date();
    const expected = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    expect(localDateString()).toBe(expected);
  });
});

describe('currentVersionId', () => {
  it('is today, in local-date form', () => {
    expect(currentVersionId()).toBe(localDateString());
  });
});

describe('dayLabel', () => {
  it('"2026-09-29" reads as "29 Sep 2026"', () => {
    expect(dayLabel('2026-09-29')).toBe('29 Sep 2026');
  });
});


describe('a website\'s sections in a folder per page', () => {
  it('reads sections/<page>/<file> and keeps the id a loose section had', () => {
    const app = mkdtempSync(join(tmpdir(), 'site-'));
    try {
      const version = join(app, 'versions', '2026-12-01');
      mkdirSync(join(version, 'pages'), { recursive: true });
      mkdirSync(join(version, 'sections', 'Apple Vision Pro'), { recursive: true });
      writeFileSync(join(version, 'pages', '7.webp'), '');
      writeFileSync(join(version, 'sections', 'Apple Vision Pro', '7-3.webp'), '');
      const files = listAppScreenFiles(app).map((e) => e.file);
      expect(files).toContain('versions/2026-12-01/sections/Apple Vision Pro/7-3.webp');
      expect(screenIdFor('site', 'apple', 'versions/2026-12-01/sections/Apple Vision Pro/7-3.webp')).toBe(
        screenIdFor('site', 'apple', 'versions/2026-12-01/sections/7-3.webp'),
      );
      expect(screenIdFor('site', 'apple', 'versions/2026-12-01/sections/7-3.webp')).toBe('apple-site-versions-2026-12-01-sections-7-3');
      expect(files).toContain('versions/2026-12-01/pages/7.webp');
      expect(screenIdFor('site', 'apple', 'versions/2026-12-01/pages/Apple Vision Pro/7.webp')).toBe('apple-site-versions-2026-12-01-pages-7');
      // An app's flow folder is untouched.
      expect(screenIdFor('ios', 'x', 'onboarding/1.png')).toBe('x-ios-onboarding-1');
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });
});


describe('a website page too tall for one WebP', () => {
  it('is one page made of its parts, its height all of theirs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lib-'));
    try {
      writeFileSync(join(root, 'apps.json'), JSON.stringify({ apps: [{ id: 'acme', name: 'Acme', industry: 'saas' }] }));
      writeFileSync(join(root, 'sources.json'), JSON.stringify({ sources: { acme: { status: 'approved', capturedAt: '2026-12-01' } } }));
      const page = join(root, 'screens', 'site', 'acme', 'versions', '2026-12-01', 'pages', 'Vision Pro');
      mkdirSync(page, { recursive: true });
      const picture = (h: number) => sharp({ create: { width: 40, height: h, channels: 3, background: '#4060ff' } }).webp().toBuffer();
      writeFileSync(join(page, '7.webp'), await picture(300));
      writeFileSync(join(page, '7.part2.webp'), await picture(200));
      writeFileSync(join(page, '7.json'), JSON.stringify({ name: 'Vision Pro', kind: 'page', pageType: 'product', parts: ['7.part2.webp'] }));
      buildInspirationsManifest(root);
      const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf-8'));
      const screens = manifest.screens.filter((s: any) => s.appId === 'acme');
      expect(screens).toHaveLength(1);
      expect(screens[0].id).toBe('acme-site-versions-2026-12-01-pages-7');
      expect(screens[0].height).toBe(500);
      expect(screens[0].parts.map((p: any) => p.height)).toEqual([300, 200]);
      expect(screens[0].parts[1].url).toContain('/pages/Vision%20Pro/7.part2.webp');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
