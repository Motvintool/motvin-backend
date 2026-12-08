import { ConfigService } from '@nestjs/config';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { InspirationsAdminService } from './inspirations-admin.service';
import { LoaderService } from './loader.service';

/**
 * Covers what the admin API does to the store: where files land, what is
 * refused, and what the licensing gate publishes.
 *
 * Each test runs against a throwaway data root, so nothing here touches the
 * real library.
 */

/** Smallest thing the builder will accept as an image: a 1x1 PNG. */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function makeService(root: string) {
  const dataRoot = join(root, 'data');
  mkdirSync(join(dataRoot, 'inspirations'), { recursive: true });
  const config = {
    get: (key: string) => (key === 'dataRoot' ? dataRoot : undefined),
  } as unknown as ConfigService;
  // The loader only needs to record that it was told to drop its cache.
  const loader = new LoaderService(config);
  return {
    service: new InspirationsAdminService(config, loader),
    loader,
    store: join(dataRoot, 'inspirations'),
  };
}

function readManifest(store: string) {
  return JSON.parse(readFileSync(join(store, 'manifest.json'), 'utf-8'));
}

describe('InspirationsAdminService', () => {
  let tmp: string;
  let service: InspirationsAdminService;
  let store: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ins-admin-'));
    const made = makeService(tmp);
    service = made.service;
    store = made.store;
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  describe('settings', () => {
    it('defaults the app tag durations, saves new ones and publishes them with the library', () => {
      const none = { ios: [], webs: [] };
      const week = { added: none, order: none };
      expect(service.getState().settings).toEqual({ freshness: { newDays: 14, updatedDays: 14 }, newThisWeek: week });
      service.saveSettings({ freshness: { newDays: 30 } });
      expect(service.getState().settings).toEqual({ freshness: { newDays: 30, updatedDays: 14 }, newThisWeek: week });
      expect(readManifest(store).settings).toEqual({ freshness: { newDays: 30, updatedDays: 14 }, newThisWeek: week });
    });

    it('saves the "New this week" picks per section, keeping what is not sent', () => {
      service.saveSettings({ freshness: { newDays: 30 } });
      service.saveSettings({ newThisWeek: { order: { ios: ['notion', 'uber', 'notion'] } } });
      service.saveSettings({ newThisWeek: { added: { webs: ['spotify'] } } });
      expect(readManifest(store).settings).toEqual({
        freshness: { newDays: 30, updatedDays: 14 },
        newThisWeek: {
          added: { ios: [], webs: ['spotify'] },
          order: { ios: ['notion', 'uber'], webs: [] },
        },
      });
    });

    it('refuses durations that are not whole days in range', () => {
      expect(() => service.saveSettings({ freshness: { newDays: 2.5 } })).toThrow();
      expect(() => service.saveSettings({ freshness: { updatedDays: -1 } })).toThrow();
      expect(() => service.saveSettings({ freshness: { updatedDays: 400 } })).toThrow();
      expect(existsSync(join(store, 'settings.json'))).toBe(false);
    });

    it('refuses "New this week" choices that are not app ids for each section', () => {
      expect(() => service.saveSettings({ newThisWeek: { added: ['canva'] } })).toThrow();
      expect(() => service.saveSettings({ newThisWeek: { order: { ios: ['Not An Id'] } } })).toThrow();
      expect(() => service.saveSettings({ newThisWeek: { added: { webs: [42] } } })).toThrow();
      expect(() => service.saveSettings({ newThisWeek: { added: { ios: ['../etc'] } } })).toThrow();
      expect(existsSync(join(store, 'settings.json'))).toBe(false);
    });

    describe('kept outside the store (INSPIRATIONS_SETTINGS_FILE)', () => {
      let saved: string;
      beforeEach(() => {
        saved = join(tmp, 'state', 'settings.json');
        process.env.INSPIRATIONS_SETTINGS_FILE = saved;
      });
      afterEach(() => {
        delete process.env.INSPIRATIONS_SETTINGS_FILE;
      });

      it("starts from the store's copy, then saves only to its own file", () => {
        writeFileSync(join(store, 'settings.json'), JSON.stringify({ freshness: { newDays: 7, updatedDays: 7 } }));
        expect(service.getState().settings.freshness).toEqual({ newDays: 7, updatedDays: 7 });
        service.saveSettings({ newThisWeek: { added: { ios: ['notion'] } } });
        expect(JSON.parse(readFileSync(saved, 'utf-8')).newThisWeek.added.ios).toEqual(['notion']);
        expect(JSON.parse(readFileSync(join(store, 'settings.json'), 'utf-8')).newThisWeek).toBeUndefined();
      });

      it('survives a redeploy that brings back an older manifest and settings from git', async () => {
        service.saveSettings({ newThisWeek: { added: { ios: ['notion'], webs: ['canva'] } } });
        // What a deploy does: the store comes back as it is in git, the saved file stays.
        const fromGit = { ...readManifest(store), settings: { freshness: { newDays: 14, updatedDays: 14 } } };
        writeFileSync(join(store, 'manifest.json'), JSON.stringify(fromGit));
        writeFileSync(join(store, 'settings.json'), JSON.stringify({ freshness: { newDays: 14, updatedDays: 14 } }));
        const { loader: afterDeploy } = makeService(tmp);
        const served = (await afterDeploy.getManifest()).settings;
        expect(served?.newThisWeek?.added).toEqual({ ios: ['notion'], webs: ['canva'] });
      });
    });
  });

  describe('app category', () => {
    const apps = () => JSON.parse(readFileSync(join(store, 'apps.json'), 'utf-8')).apps;

    it('keeps an app whose category could not be worked out, and never offers it as a choice', () => {
      service.saveApp({ id: 'gap', name: 'Gap', industry: 'unsorted' });
      service.uploadScreen('ios', 'gap', 'home.png', PNG_1X1, false, '');
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('ios', 'acme', 'home.png', PNG_1X1, false, '');

      const manifest = readManifest(store);
      expect(manifest.apps.find((a: any) => a.id === 'gap').industry).toBe('unsorted');
      // Public filter and admin vocabulary list real categories only.
      expect(manifest.taxonomy.industries).toEqual(['saas']);
      expect(manifest.vocabulary.industries).not.toContain('unsorted');
    });

    it('records a category chosen here as manual, and keeps the source when it does not change', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      expect(apps()[0].industrySource).toBe('manual');

      // An earlier run (crawler) recorded the store as the source; saving other fields keeps it.
      const file = join(store, 'apps.json');
      const doc = JSON.parse(readFileSync(file, 'utf-8'));
      doc.apps[0].industrySource = 'store';
      writeFileSync(file, JSON.stringify(doc));
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', tagline: 'New tagline' });
      expect(apps()[0].industrySource).toBe('store');

      service.saveApp({ id: 'acme', name: 'Acme', industry: 'travel' });
      expect(apps()[0].industrySource).toBe('manual');
    });
  });

  describe('app platforms', () => {
    const apps = () => JSON.parse(readFileSync(join(store, 'apps.json'), 'utf-8')).apps;

    it('stores the platforms chosen for an app, in library order, and keeps them when a later save omits them', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', platforms: ['webapp', 'ios'] });
      expect(apps()[0].platforms).toEqual(['ios', 'webapp']);
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', tagline: 'x' });
      expect(apps()[0].platforms).toEqual(['ios', 'webapp']);
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', platforms: [] });
      expect(apps()[0].platforms).toEqual([]);
    });

    it('refuses a platform the library does not cover', () => {
      expect(() => service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', platforms: ['android'] })).toThrow(/platforms must be/);
      expect(() => service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', platforms: 'ios' })).toThrow(/platforms must be/);
    });

    it('moves an app between platforms when its declared platform is not the folder its screens were filed under', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('ios', 'acme', 'home.png', PNG_1X1, false, '');
      expect(readManifest(store).screens[0].platform).toBe('ios');

      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', platforms: ['webapp'] });
      const manifest = readManifest(store);
      expect(manifest.screens[0].platform).toBe('webapp');
      expect(manifest.screens[0].tags).toContain('webapp');
      expect(manifest.screens[0].tags).not.toContain('ios');
      expect(manifest.apps.find((a: any) => a.id === 'acme').platforms).toEqual(['webapp']);
      expect(manifest.taxonomy.platforms).toEqual(['webapp']);
      // The file did not move, so its address and id are unchanged.
      expect(manifest.screens[0].url).toContain('/screens/ios/acme/');
    });

    it('keeps a screen on a declared platform of its own kind, and falls back to the first declared one otherwise', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', platforms: ['ios', 'webapp'] });
      service.uploadScreen('webapp', 'acme', 'home.png', PNG_1X1, false, '');
      service.uploadScreen('ios', 'acme', 'login.png', PNG_1X1, false, '');
      const platforms = Object.fromEntries(readManifest(store).screens.map((s: any) => [s.file.split('/')[0], s.platform]));
      expect(platforms).toEqual({ webapp: 'webapp', ios: 'ios' });
      // A web app's screen on an app declared iOS alone falls back to iOS.
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', platforms: ['ios'] });
      expect(readManifest(store).screens.find((s: any) => s.file.startsWith('webapp/')).platform).toBe('ios');
    });

    it('lists a declared platform on the app even before it has screens there', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', platforms: ['ios', 'webapp'] });
      service.uploadScreen('ios', 'acme', 'home.png', PNG_1X1, false, '');
      const manifest = readManifest(store);
      expect(manifest.apps.find((a: any) => a.id === 'acme').platforms).toEqual(['ios', 'webapp']);
    });
  });

  describe('uploads', () => {
    it('stores a screenshot at screens/<platform>/<app>/<file>', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      const result = service.uploadScreen('ios', 'acme', 'dashboard.png', PNG_1X1, false, '');

      expect(existsSync(join(store, 'screens', 'ios', 'acme', 'dashboard.png'))).toBe(true);
      expect(result.id).toBe('acme-ios-dashboard');
      expect(result.width).toBe(1);
      expect(result.height).toBe(1);
    });

    it('refuses a file that is not a readable image, and keeps nothing on disk', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });

      expect(() =>
        service.uploadScreen('ios', 'acme', 'dashboard.png', Buffer.from('not an image'), false, ''),
      ).toThrow(/not a readable image/i);
      expect(existsSync(join(store, 'screens', 'ios', 'acme', 'dashboard.png'))).toBe(false);
    });

    it('refuses a second upload to the same name unless overwrite is asked for', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('ios', 'acme', 'dashboard.png', PNG_1X1, false, '');

      expect(() => service.uploadScreen('ios', 'acme', 'dashboard.png', PNG_1X1, false, '')).toThrow(
        /already exists/i,
      );
      expect(() => service.uploadScreen('ios', 'acme', 'dashboard.png', PNG_1X1, true, '')).not.toThrow();
    });

    it('refuses an unknown platform', () => {
      expect(() => service.uploadScreen('desktop', 'acme', 'dashboard.png', PNG_1X1, false, '')).toThrow(
        /platform must be one of/i,
      );
    });

    it('refuses path traversal in the app name and the file name', () => {
      expect(() => service.uploadScreen('ios', '../../etc', 'dashboard.png', PNG_1X1, false, '')).toThrow();
      expect(() => service.uploadScreen('ios', 'acme', '../../../evil.png', PNG_1X1, false, '')).toThrow();

      // Nothing escaped the store.
      expect(existsSync(join(tmp, 'data', 'evil.png'))).toBe(false);
      expect(existsSync(join(tmp, 'evil.png'))).toBe(false);
    });

    it('refuses an empty upload', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      expect(() => service.uploadScreen('ios', 'acme', 'dashboard.png', Buffer.alloc(0), false, '')).toThrow(
        /empty/i,
      );
    });

    it('refuses an SVG logo carrying a script', async () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      const hostile = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

      await expect(service.uploadLogo('acme', 'acme.svg', hostile)).rejects.toThrow(/script/i);
      expect(existsSync(join(store, 'logos', 'acme.webp'))).toBe(false);
    });

    it('stores every logo as one WebP, whatever it came in as', async () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="4"/></svg>');

      expect((await service.uploadLogo('acme', 'acme.svg', svg)).logo).toBe('acme.webp');
      expect(existsSync(join(store, 'logos', 'acme.webp'))).toBe(true);
      expect(existsSync(join(store, 'logos', 'acme.svg'))).toBe(false);

      // A PNG replaces it, still as WebP, and leaves no PNG behind.
      expect((await service.uploadLogo('acme', 'acme.png', PNG_1X1)).logo).toBe('acme.webp');
      expect(existsSync(join(store, 'logos', 'acme.png'))).toBe(false);
      expect(readFileSync(join(store, 'logos', 'acme.webp')).subarray(8, 12).toString()).toBe('WEBP');
    });

    it('refuses a logo that is not a picture', async () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      await expect(service.uploadLogo('acme', 'acme.png', Buffer.from('not a picture'))).rejects.toThrow(/readable image/i);
      expect(existsSync(join(store, 'logos', 'acme.webp'))).toBe(false);
    });
  });

  describe('the licensing gate', () => {
    beforeEach(() => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
    });

    it('publishes a new app without a separate approval step', () => {
      const manifest = readManifest(store);

      expect(manifest.counts.screens).toBe(1);
      expect(existsSync(join(store, 'screens', 'webapp', 'acme', 'dashboard.png'))).toBe(true);
    });

    it('records the app in sources.json so its origin is still tracked', () => {
      const sources = JSON.parse(readFileSync(join(store, 'sources.json'), 'utf-8')).sources;

      expect(sources.acme).toBeDefined();
      expect(sources.acme.status).toBe('approved');
    });

    it('leaves provenance already recorded by hand untouched', () => {
      service.saveSource('acme', {
        permission: 'owner-granted',
        attribution: 'Acme Inc.',
        redistribution: 'view-only',
        status: 'approved',
      });
      // A later upload must not reset what someone entered deliberately.
      service.uploadScreen('webapp', 'acme', 'settings.png', PNG_1X1, false, '');

      const sources = JSON.parse(readFileSync(join(store, 'sources.json'), 'utf-8')).sources;
      expect(sources.acme.permission).toBe('owner-granted');
      expect(sources.acme.attribution).toBe('Acme Inc.');
      expect(sources.acme.redistribution).toBe('view-only');
    });

    it('publishes once the source entry is approved', () => {
      service.saveSource('acme', {
        permission: 'own-work',
        license: 'CC0',
        attribution: 'Motvin',
        redistribution: 'allowed',
        status: 'approved',
      });

      const manifest = readManifest(store);
      expect(manifest.counts.screens).toBe(1);
      expect(manifest.screens[0].id).toBe('acme-webapp-dashboard');
      expect(manifest.screens[0].downloadable).toBe(true);
    });

    it('marks an approved but view-only app as not downloadable', () => {
      service.saveSource('acme', {
        permission: 'fair-use-reference',
        license: 'Editorial reference',
        attribution: 'Acme Inc.',
        redistribution: 'view-only',
        status: 'approved',
      });

      expect(readManifest(store).screens[0].downloadable).toBe(false);
    });

    it('approves without a permission basis', () => {
      service.saveSource('acme', { status: 'approved' });
      expect(readManifest(store).counts.screens).toBe(1);
    });

    it('approves on a permission basis alone, with licence and attribution optional', () => {
      service.saveSource('acme', { status: 'approved', permission: 'own-work' });

      const manifest = readManifest(store);
      expect(manifest.counts.screens).toBe(1);
      expect(manifest.screens[0].source.license).toBeNull();
      expect(manifest.screens[0].source.permission).toBe('own-work');
    });

    it('falls back to the app name when no attribution is given', () => {
      service.saveSource('acme', { status: 'approved', permission: 'own-work' });

      expect(readManifest(store).screens[0].source.attribution).toBe('Acme');
      expect(readManifest(store).apps[0].attribution).toBe('Acme');
    });

    it('unpublishes again when approval is withdrawn', () => {
      service.saveSource('acme', {
        permission: 'own-work',
        license: 'CC0',
        attribution: 'Motvin',
        status: 'approved',
      });
      expect(readManifest(store).counts.screens).toBe(1);

      service.saveSource('acme', { status: 'rejected' });
      expect(readManifest(store).counts.screens).toBe(0);
    });

    it('takes a deleted screen out of the flows it was a step of', () => {
      writeFileSync(
        join(store, 'flows.json'),
        JSON.stringify({ version: 1, flows: [{ id: 'acme-webapp-tour', appId: 'acme', name: 'Tour', category: 'discovery', platform: 'webapp', screenIds: ['acme-webapp-dashboard', 'acme-webapp-other'], steps: [{ screenId: 'acme-webapp-dashboard' }, { screenId: 'acme-webapp-other' }] }] }),
      );

      service.deleteScreen('webapp', 'acme', 'dashboard.png');

      const flow = JSON.parse(readFileSync(join(store, 'flows.json'), 'utf-8')).flows[0];
      expect(flow.screenIds).toEqual(['acme-webapp-other']);
      expect(flow.steps).toEqual([{ screenId: 'acme-webapp-other' }]);
    });
  });

  describe('metadata and deletion', () => {
    beforeEach(() => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.saveSource('acme', {
        permission: 'own-work',
        license: 'CC0',
        attribution: 'Motvin',
        status: 'approved',
      });
    });

    it('writes a sidecar next to the image and uses it in the manifest', () => {
      service.saveScreenMeta('webapp', 'acme', 'dashboard.png', {
        name: 'Revenue overview',
        screenType: 'dashboard',
        tags: ['kpi'],
        elements: ['chart', 'table'],
        style: ['minimal'],
      });

      expect(existsSync(join(store, 'screens', 'webapp', 'acme', 'dashboard.json'))).toBe(true);
      const screen = readManifest(store).screens[0];
      expect(screen.name).toBe('Revenue overview');
      expect(screen.elements).toEqual(['chart', 'table']);
      expect(screen.tags).toEqual(expect.arrayContaining(['kpi', 'saas', 'dashboard', 'webapp']));
    });

    it('accepts a new screen type, style or state, but only in filter-safe form', () => {
      expect(() =>
        service.saveScreenMeta('webapp', 'acme', 'dashboard.png', { screenType: 'paywall' as never, style: ['neon'] as never, states: ['offline'] as never }),
      ).not.toThrow();
      expect(() =>
        service.saveScreenMeta('webapp', 'acme', 'dashboard.png', { screenType: 'Pay wall!' as never }),
      ).toThrow(/screenType/i);
      expect(() =>
        service.saveScreenMeta('webapp', 'acme', 'dashboard.png', { style: ['neon glow'] as never }),
      ).toThrow(/style/i);
    });

    it('lets patterns match from the components recorded on a screen', () => {
      service.saveScreenMeta('webapp', 'acme', 'dashboard.png', { elements: ['chart'] });
      writeFileSync(
        join(store, 'patterns.json'),
        JSON.stringify({
          version: 1,
          patterns: [
            {
              slug: 'bar-line-charts',
              name: 'Bar & line charts',
              category: 'Charts',
              description: 'Charts.',
              tags: ['chart'],
              match: { elements: ['chart'] },
            },
          ],
        }),
      );

      const manifest = service.rebuild();
      expect(manifest.counts.patterns).toBe(1);
      expect(readManifest(store).patterns[0].screenIds).toEqual(['acme-webapp-dashboard']);
    });

    it('removes the image, its sidecar and its analysis on delete', () => {
      service.saveScreenMeta('webapp', 'acme', 'dashboard.png', { name: 'Revenue overview' });
      mkdirSync(join(store, 'analysis'), { recursive: true });
      writeFileSync(join(store, 'analysis', 'acme-webapp-dashboard.json'), '{}');

      service.deleteScreen('webapp', 'acme', 'dashboard.png');

      expect(existsSync(join(store, 'screens', 'webapp', 'acme', 'dashboard.png'))).toBe(false);
      expect(existsSync(join(store, 'screens', 'webapp', 'acme', 'dashboard.json'))).toBe(false);
      expect(existsSync(join(store, 'analysis', 'acme-webapp-dashboard.json'))).toBe(false);
      expect(readManifest(store).counts.screens).toBe(0);
    });

    it('reports held-back files with a reason in the admin state', () => {
      // Uploading under a slug with no apps.json record is now the main way a
      // file can fail to publish, the licence gate having been removed.
      service.uploadScreen('ios', 'other-co', 'login.png', PNG_1X1, false, '');
      const state = service.getState();

      const held = state.files.find((f) => f.appId === 'other-co');
      expect(held?.published).toBe(false);
      expect(held?.blockedReason).toMatch(/apps\.json/i);
      expect(state.files.find((f) => f.appId === 'acme')?.published).toBe(true);
    });
  });

  describe('apps and flows', () => {
    it('refuses an app with an unknown industry', () => {
      expect(() => service.saveApp({ id: 'acme', name: 'Acme', industry: 'rocketry' })).toThrow(
        /industry must be one of/i,
      );
    });

    it('lists an app\'s files in the order the public app page shows them, not folder order', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      // On disk "browsing/" sorts before "onboarding/"; the flow recorded first
      // is the onboarding one, so the app page (and now the admin) opens on it.
      service.uploadScreen('ios', 'acme', '1.png', PNG_1X1, false, '', 'browsing');
      service.uploadScreen('ios', 'acme', '1.png', PNG_1X1, false, '', 'onboarding');
      service.uploadScreen('ios', 'acme', '2.png', PNG_1X1, false, '', 'onboarding');
      service.saveFlow({ id: 'acme-ios-onboarding', appId: 'acme', name: 'Onboarding', category: 'onboarding', platform: 'ios', screenIds: ['acme-ios-onboarding-1', 'acme-ios-onboarding-2'] });
      service.saveFlow({ id: 'acme-ios-browsing', appId: 'acme', name: 'Browsing', category: 'discovery', platform: 'ios', screenIds: ['acme-ios-browsing-1'] });

      const publicOrder = readManifest(store).screens.map((s: any) => s.id);
      expect(publicOrder).toEqual(['acme-ios-onboarding-1', 'acme-ios-onboarding-2', 'acme-ios-browsing-1']);
      expect(service.getState().files.map((f) => f.id)).toEqual(publicOrder);
    });

    it('shows a version\'s screens in the order set by hand, and keeps it when a screen\'s details are saved', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      for (const name of ['a.png', 'b.png', 'c.png']) service.uploadScreen('ios', 'acme', name, PNG_1X1, false, '2026-01-01');
      const ids = () => readManifest(store).screens.map((s: any) => s.id);
      const before = ids();

      service.saveVersionOrder('acme', '2026-01-01', [
        { platform: 'ios', file: 'c.png' },
        { platform: 'ios', file: 'a.png' },
        { platform: 'ios', file: 'b.png' },
      ]);
      const reordered = [before[2], before[0], before[1]];
      expect(ids()).toEqual(reordered);
      expect(service.getState().files.map((f) => f.id)).toEqual(reordered);

      // Editing a screen's name afterwards does not lose its place.
      service.saveScreenMeta('ios', 'acme', 'a.png', { name: 'Renamed' }, '2026-01-01');
      expect(ids()).toEqual(reordered);
    });

    it('tags a screen added without a style as dark or light from its own pixels, and leaves a tagged one alone', async () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      const sharp = require('sharp');
      const solid = (r: number, g: number, b: number) =>
        sharp({ create: { width: 20, height: 40, channels: 3, background: { r, g, b } } }).png().toBuffer();
      service.uploadScreen('ios', 'acme', 'night.png', await solid(10, 10, 12), false, '2026-01-01');
      service.uploadScreen('ios', 'acme', 'day.png', await solid(250, 250, 250), false, '2026-01-01');
      expect(await service.tagScreenTone('ios', 'acme', 'night.png', '2026-01-01', '')).toBe('dark');
      expect(await service.tagScreenTone('ios', 'acme', 'day.png', '2026-01-01', '')).toBe('light');
      const style = (id: string) => readManifest(store).screens.find((s: any) => s.id === id).style;
      expect(style('acme-ios-versions-2026-01-01-night')).toContain('dark');
      expect(style('acme-ios-versions-2026-01-01-day')).toContain('light');
      // Already tagged: not judged again.
      expect(await service.tagScreenTone('ios', 'acme', 'night.png', '2026-01-01', '')).toBeNull();
    });

    it('files an added screen under the chosen type and appends it to the chosen flow, keeping its steps', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('ios', 'acme', '1.png', PNG_1X1, false, '2026-01-01', 'onboarding');
      service.saveFlow({ id: 'acme-ios-onboarding', appId: 'acme', name: 'Onboarding', category: 'onboarding', platform: 'ios', screenIds: ['acme-ios-versions-2026-01-01-onboarding-1'] });
      // A recorded step (with its tap) the append must not lose.
      const flowsFile = join(store, 'flows.json');
      const doc = JSON.parse(readFileSync(flowsFile, 'utf-8'));
      doc.flows[0].steps = [{ screenId: 'acme-ios-versions-2026-01-01-onboarding-1', action: { kind: 'tap', label: 'Next' } }];
      writeFileSync(flowsFile, JSON.stringify(doc));

      const { id } = service.uploadScreen('ios', 'acme', 'image.png', PNG_1X1, false, '2026-01-01', '', {
        screenType: 'splash',
        addToFlow: 'acme-ios-onboarding',
      });
      const manifest = readManifest(store);
      expect(manifest.screens.find((s: any) => s.id === id).screenType).toBe('splash');
      const flow = JSON.parse(readFileSync(flowsFile, 'utf-8')).flows[0];
      expect(flow.screenIds).toEqual(['acme-ios-versions-2026-01-01-onboarding-1', id]);
      expect(flow.steps[0].action.label).toBe('Next');
      expect(flow.steps[1]).toEqual({ screenId: id, action: null });

      expect(() => service.uploadScreen('ios', 'acme', 'x.png', PNG_1X1, false, '2026-01-01', '', { addToFlow: 'nope' })).toThrow();
      expect(() => service.uploadScreen('ios', 'acme', 'y.png', PNG_1X1, false, '2026-01-01', '', { screenType: 'Bad Type' })).toThrow();
    });

    it('refuses an order naming a screen that is not in the version, and writes nothing', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('ios', 'acme', 'a.png', PNG_1X1, false, '2026-01-01');
      expect(() =>
        service.saveVersionOrder('acme', '2026-01-01', [
          { platform: 'ios', file: 'a.png' },
          { platform: 'ios', file: 'missing.png' },
        ]),
      ).toThrow();
      expect(existsSync(join(store, 'screens', 'ios', 'acme', 'versions', '2026-01-01', 'a.json'))).toBe(false);
      expect(() => service.saveVersionOrder('acme', '2026-01-01', [])).toThrow();
    });

    it('keeps the screens picked for the card carousel, in order, and publishes them on the app', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('ios', 'acme', 'splash.png', PNG_1X1, false, '');
      service.uploadScreen('ios', 'acme', 'home.png', PNG_1X1, false, '');
      service.uploadScreen('ios', 'acme', 'cart.png', PNG_1X1, false, '');

      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', cardScreens: ['acme-ios-home', 'acme-ios-cart'] });
      expect(readManifest(store).apps[0].cardScreens).toEqual(['acme-ios-home', 'acme-ios-cart']);

      // A save that says nothing about the card leaves the pick alone.
      service.saveApp({ id: 'acme', name: 'Acme Inc', industry: 'saas' });
      expect(readManifest(store).apps[0].cardScreens).toEqual(['acme-ios-home', 'acme-ios-cart']);

      // An empty list hands the choice back to the card.
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', cardScreens: [] });
      expect(readManifest(store).apps[0].cardScreens).toEqual([]);
    });

    it('refuses card screens that are not stored for the app, or more than four', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.saveApp({ id: 'other', name: 'Other', industry: 'saas' });
      for (const name of ['a', 'b', 'c', 'd', 'e']) service.uploadScreen('ios', 'acme', `${name}.png`, PNG_1X1, false, '');
      service.uploadScreen('ios', 'other', 'home.png', PNG_1X1, false, '');

      expect(() => service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', cardScreens: ['other-ios-home'] })).toThrow(
        /not stored for "acme"/,
      );
      expect(() =>
        service.saveApp({
          id: 'acme',
          name: 'Acme',
          industry: 'saas',
          cardScreens: ['acme-ios-a', 'acme-ios-b', 'acme-ios-c', 'acme-ios-d', 'acme-ios-e'],
        }),
      ).toThrow(/at most 4/);
      expect(() => service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', cardScreens: 'acme-ios-a' })).toThrow(
        /list of screen ids/,
      );
    });

    it('keeps four card screens per platform', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      for (const name of ['a', 'b', 'c', 'd']) {
        service.uploadScreen('ios', 'acme', `${name}.png`, PNG_1X1, false, '');
        service.uploadScreen('webapp', 'acme', `${name}.png`, PNG_1X1, false, '');
      }
      const picks = ['a', 'b', 'c', 'd'].flatMap((name) => [`acme-ios-${name}`, `acme-webapp-${name}`]);
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', cardScreens: picks });
      expect(readManifest(store).apps[0].cardScreens).toEqual(picks);
    });

    it('deletes only one platform of an app on several, keeping the app', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', platforms: ['ios', 'webapp'] });
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.uploadScreen('ios', 'acme', 'login.png', PNG_1X1, false, '');
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas', cardScreens: ['acme-ios-login', 'acme-webapp-dashboard'] });

      const result = service.deleteApp('acme', 'webapp');

      expect(result.removed.app).toBe(false);
      expect(result.removed.screens).toBe(1);
      const app = readManifest(store).apps[0];
      expect(app.id).toBe('acme');
      expect(app.platforms).toEqual(['ios']);
      expect(app.cardScreens).toEqual(['acme-ios-login']);
      expect(readManifest(store).counts.screens).toBe(1);
    });

    it('deletes the whole app when its last platform goes', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('ios', 'acme', 'login.png', PNG_1X1, false, '');
      expect(service.deleteApp('acme', 'ios').removed.app).toBe(true);
      expect(readManifest(store).apps).toEqual([]);
    });

    it('removes everything stored for an app when it is deleted', async () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.uploadScreen('ios', 'acme', 'login.png', PNG_1X1, false, '');
      service.saveScreenMeta('webapp', 'acme', 'dashboard.png', { name: 'Revenue overview' });
      await service.uploadLogo('acme', 'acme.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'));
      service.saveSource('acme', {
        permission: 'own-work',
        license: 'CC0',
        attribution: 'Motvin',
        status: 'approved',
      });
      mkdirSync(join(store, 'analysis'), { recursive: true });
      writeFileSync(join(store, 'analysis', 'acme-webapp-dashboard.json'), '{}');
      expect(readManifest(store).counts.screens).toBe(2);

      const result = service.deleteApp('acme');

      expect(result.removed).toEqual({
        app: true,
        screens: 2,
        analysis: 1,
        flows: 0,
        logo: 'acme.webp',
        source: true,
      });
      expect(existsSync(join(store, 'screens', 'webapp', 'acme'))).toBe(false);
      expect(existsSync(join(store, 'screens', 'ios', 'acme'))).toBe(false);
      expect(existsSync(join(store, 'analysis', 'acme-webapp-dashboard.json'))).toBe(false);
      expect(existsSync(join(store, 'logos', 'acme.webp'))).toBe(false);
      expect(readManifest(store).counts.screens).toBe(0);

      const state = service.getState();
      expect(state.apps).toHaveLength(0);
      expect(state.files).toHaveLength(0);
      expect(state.sources.acme).toBeUndefined();
    });

    it('leaves nothing of it in the other lists, so an app added again starts clean', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('ios', 'acme', 'login.png', PNG_1X1, false, '');
      // Another app, really there, whose entries stay.
      service.saveApp({ id: 'other', name: 'Other', industry: 'saas' });
      service.uploadScreen('ios', 'other', 'home.png', PNG_1X1, false, '');
      service.saveFlow({ id: 'other-ios-versions-1-onboarding', appId: 'other', name: 'Onboarding', category: 'onboarding', platform: 'ios', screenIds: ['other-ios-home'] });
      const batches = join(store, '..', 'batches');
      mkdirSync(batches, { recursive: true });
      // What the privacy check, the gap filling, flow tagging, a version pin and "New this week" remember.
      writeFileSync(join(store, 'screen-gaps-checked.json'), JSON.stringify({ ids: ['acme-ios-login', 'other-ios-home'] }));
      writeFileSync(join(batches, 'protect-checked.json'), JSON.stringify({ 'acme-ios-login': 1, 'other-ios-home': 2 }));
      writeFileSync(join(store, 'flow-kinds.json'), JSON.stringify({ kinds: { 'acme-ios-versions-1-onboarding': 'Onboarding', 'other-ios-versions-1-onboarding': 'Onboarding' } }));
      writeFileSync(join(store, 'versions.json'), JSON.stringify({ version: 1, pins: { acme: '2026-01-01', other: '2026-01-01' } }));
      writeFileSync(join(store, 'settings.json'), JSON.stringify({ newThisWeek: { added: { ios: ['acme', 'other'], webs: [] }, order: { ios: ['other', 'acme'], webs: [] } } }));

      service.deleteApp('acme');

      const read = (file: string) => JSON.parse(readFileSync(file, 'utf-8'));
      expect(read(join(store, 'screen-gaps-checked.json')).ids).toEqual(['other-ios-home']);
      expect(read(join(batches, 'protect-checked.json'))).toEqual({ 'other-ios-home': 2 });
      expect(Object.keys(read(join(store, 'flow-kinds.json')).kinds)).toEqual(['other-ios-versions-1-onboarding']);
      expect(read(join(store, 'versions.json')).pins).toEqual({ other: '2026-01-01' });
      expect(read(join(store, 'settings.json')).newThisWeek).toEqual({ added: { ios: ['other'], webs: [] }, order: { ios: ['other'], webs: [] } });
    });

    it('sweeps every list of what no longer exists after any delete, whatever left it', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.saveApp({ id: 'keep', name: 'Keep', industry: 'saas' });
      service.uploadScreen('ios', 'acme', 'login.png', PNG_1X1, false, '');
      service.uploadScreen('ios', 'keep', 'home.png', PNG_1X1, false, '');
      service.uploadScreen('ios', 'keep', 'cart.png', PNG_1X1, false, '');
      const batches = join(store, '..', 'batches');
      mkdirSync(batches, { recursive: true });
      // Leftovers from long ago (a renamed flow, an app deleted before the sweep existed) beside real entries.
      writeFileSync(join(store, 'screen-gaps-checked.json'), JSON.stringify({ ids: ['keep-ios-home', 'old-ios-gone', 'keep-ios-renamed'] }));
      writeFileSync(join(batches, 'protect-checked.json'), JSON.stringify({ 'keep-ios-home': 1, 'old-ios-gone': 2 }));
      writeFileSync(join(store, 'versions.json'), JSON.stringify({ version: 1, pins: { keep: '2026-01-01', old: '2026-01-01' } }));

      // Deleting one screen of another app is enough to sweep.
      service.deleteScreen('ios', 'keep', 'cart.png');

      const read = (file: string) => JSON.parse(readFileSync(file, 'utf-8'));
      expect(read(join(store, 'screen-gaps-checked.json')).ids).toEqual(['keep-ios-home']);
      expect(read(join(batches, 'protect-checked.json'))).toEqual({ 'keep-ios-home': 1 });
      expect(read(join(store, 'versions.json')).pins).toEqual({ keep: '2026-01-01' });
    });

    it('forgets only the platform deleted when the app stays on another', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('ios', 'acme', 'login.png', PNG_1X1, false, '');
      service.uploadScreen('webapp', 'acme', 'home.png', PNG_1X1, false, '');
      writeFileSync(join(store, 'screen-gaps-checked.json'), JSON.stringify({ ids: ['acme-ios-login', 'acme-webapp-home'] }));
      writeFileSync(join(store, 'versions.json'), JSON.stringify({ version: 1, pins: { acme: '2026-01-01' } }));
      writeFileSync(join(store, 'settings.json'), JSON.stringify({ newThisWeek: { added: { ios: ['acme'], webs: ['acme'] }, order: { ios: [], webs: [] } } }));

      service.deleteApp('acme', 'webapp');

      const read = (file: string) => JSON.parse(readFileSync(file, 'utf-8'));
      expect(read(join(store, 'screen-gaps-checked.json')).ids).toEqual(['acme-ios-login']);
      // Still an app (on iOS): its pin stays, and it leaves only the Webs picks.
      expect(read(join(store, 'versions.json')).pins).toEqual({ acme: '2026-01-01' });
      expect(read(join(store, 'settings.json')).newThisWeek.added).toEqual({ ios: ['acme'], webs: [] });
    });

    it('takes the flows with it and leaves other apps untouched', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.saveApp({ id: 'other', name: 'Other', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'login.png', PNG_1X1, false, '');
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.uploadScreen('webapp', 'other', 'landing.png', PNG_1X1, false, '');
      for (const id of ['acme', 'other']) {
        service.saveSource(id, {
          permission: 'own-work',
          license: 'CC0',
          attribution: 'Motvin',
          status: 'approved',
        });
      }
      service.saveFlow({
        id: 'acme-webapp-signin',
        appId: 'acme',
        name: 'Sign in',
        category: 'authentication',
        platform: 'webapp',
        screenIds: ['acme-webapp-login', 'acme-webapp-dashboard'],
      });

      const result = service.deleteApp('acme');

      expect(result.removed.flows).toBe(1);
      expect(existsSync(join(store, 'screens', 'webapp', 'other', 'landing.png'))).toBe(true);
      const manifest = readManifest(store);
      expect(manifest.counts.flows).toBe(0);
      expect(manifest.counts.apps).toBe(1);
      expect(manifest.apps[0].id).toBe('other');
    });

    it('is harmless when the app does not exist', () => {
      const result = service.deleteApp('never-existed');

      expect(result.removed.app).toBe(false);
      expect(result.removed.screens).toBe(0);
    });

    it('needs at least one screen for a flow', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      expect(() =>
        service.saveFlow({
          id: 'acme-webapp-onboarding',
          appId: 'acme',
          name: 'Onboarding',
          category: 'onboarding',
          platform: 'webapp',
          screenIds: [],
        }),
      ).toThrow(/at least one/i);
    });

    it('publishes a flow whose screens are all published', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'login.png', PNG_1X1, false, '');
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.saveSource('acme', {
        permission: 'own-work',
        license: 'CC0',
        attribution: 'Motvin',
        status: 'approved',
      });

      service.saveFlow({
        id: 'acme-webapp-signin',
        appId: 'acme',
        name: 'Sign in',
        category: 'authentication',
        platform: 'webapp',
        screenIds: ['acme-webapp-login', 'acme-webapp-dashboard'],
      });

      const manifest = readManifest(store);
      expect(manifest.counts.flows).toBe(1);
      expect(manifest.flows[0].screenIds).toEqual(['acme-webapp-login', 'acme-webapp-dashboard']);
    });

    it('drops flow steps that are not published, and keeps the flow with what remains', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'login.png', PNG_1X1, false, '');
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.saveSource('acme', {
        permission: 'own-work',
        license: 'CC0',
        attribution: 'Motvin',
        status: 'approved',
      });
      service.saveFlow({
        id: 'acme-webapp-signin',
        appId: 'acme',
        name: 'Sign in',
        category: 'authentication',
        platform: 'webapp',
        screenIds: ['acme-webapp-login', 'acme-webapp-dashboard'],
      });

      service.deleteScreen('webapp', 'acme', 'dashboard.png');

      const report = service.rebuild();
      // A journey of one remaining step is still a journey — a section seen
      // once, a sheet opened and dismissed — so the flow survives, shorter,
      // and is still counted (only a section title is not: journeys.ts).
      expect(report.counts.flows).toBe(1);
      // Deleting the screen took it out of the flow, so the flow keeps the rest.
      expect(JSON.parse(readFileSync(join(store, 'flows.json'), 'utf-8')).flows[0].screenIds).toEqual(['acme-webapp-login']);
    });
  });

  describe('versions', () => {
    it('groups legacy (unwrapped) screens into one version, labeled by the source capture date', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.saveSource('acme', {
        permission: 'own-work',
        capturedAt: '2025-01-15',
        status: 'approved',
      });
      service.rebuild();

      const versions = service.listVersions('acme');
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({ id: '2025-01-15', label: '15 Jan 2025', isLatest: true });
      expect(readManifest(store).apps[0].currentVersion).toBe('2025-01-15');
      expect(readManifest(store).screens[0].version).toBe('2025-01-15');
    });

    it('files a fresh upload with no explicit version into a dated folder under versions/, alongside the legacy one', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.saveSource('acme', { permission: 'own-work', capturedAt: '2025-01-15', status: 'approved' });

      // No version named — lands in a real dated folder, not the legacy bucket.
      service.uploadScreen('webapp', 'acme', 'login.png', PNG_1X1, false, '2026-09-29');

      expect(existsSync(join(store, 'screens', 'webapp', 'acme', 'versions', '2026-09-29', 'login.png'))).toBe(true);
      expect(existsSync(join(store, 'screens', 'webapp', 'acme', 'dashboard.png'))).toBe(true);

      const versions = service.listVersions('acme');
      expect(versions.map((v) => v.id)).toEqual(['2026-09-29', '2025-01-15']);
      expect(versions[0]).toMatchObject({ label: '29 Sep 2026', isLatest: true });
      expect(versions[1]).toMatchObject({ isLatest: false });

      const manifest = readManifest(store);
      expect(manifest.counts.screens).toBe(2);
      const login = manifest.screens.find((s: any) => s.id === 'acme-webapp-versions-2026-09-29-login');
      expect(login.version).toBe('2026-09-29');
      expect(login.file).toBe('webapp/acme/versions/2026-09-29/login.png');
    });

    it('renames a version to change which one is "Latest", moving its screens, analysis and flow ids along with it', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.saveSource('acme', { permission: 'own-work', capturedAt: '2025-01-15', status: 'approved' });

      // Flow-folder screens are written directly to disk by the crawler, not
      // through the admin upload route (which refuses a slash in the file
      // name) — this places one the same way a real ingest would.
      const flowDir = join(store, 'screens', 'webapp', 'acme', 'versions', '2026-01-05', 'onboarding');
      mkdirSync(flowDir, { recursive: true });
      writeFileSync(join(flowDir, '1.png'), PNG_1X1);
      service.rebuild();

      mkdirSync(join(store, 'analysis'), { recursive: true });
      writeFileSync(join(store, 'analysis', 'acme-webapp-versions-2026-01-05-onboarding-1.json'), '{}');
      service.saveFlow({
        id: 'acme-webapp-versions-2026-01-05-onboarding',
        appId: 'acme',
        name: 'Onboarding',
        category: 'onboarding',
        platform: 'webapp',
        screenIds: ['acme-webapp-versions-2026-01-05-onboarding-1'],
      });

      expect(() => service.renameVersion('acme', '2099-01-01', '2030-01-01')).toThrow(/not a known version/i);
      expect(() => service.renameVersion('acme', '2026-01-05', '2025-01-15')).toThrow(/already has a version/i);
      // The legacy (undated) bucket isn't stored in a `versions/` folder, so
      // it can't be renamed the same way a real dated version is.
      expect(() => service.renameVersion('acme', '2025-01-15', '2030-01-01')).toThrow(/undated capture/i);

      const result = service.renameVersion('acme', '2026-01-05', '2027-03-10');

      expect(result.versions.map((v) => v.id)).toEqual(['2027-03-10', '2025-01-15']);
      expect(result.versions[0]).toMatchObject({ isLatest: true });
      expect(readManifest(store).apps[0].currentVersion).toBe('2027-03-10');
      expect(existsSync(join(store, 'screens', 'webapp', 'acme', 'versions', '2027-03-10', 'onboarding', '1.png'))).toBe(true);
      expect(existsSync(join(store, 'screens', 'webapp', 'acme', 'versions', '2026-01-05'))).toBe(false);
      expect(existsSync(join(store, 'analysis', 'acme-webapp-versions-2027-03-10-onboarding-1.json'))).toBe(true);

      const flowsDoc = JSON.parse(readFileSync(join(store, 'flows.json'), 'utf-8'));
      const flow = flowsDoc.flows.find((f: any) => f.appId === 'acme');
      expect(flow.id).toBe('acme-webapp-versions-2027-03-10-onboarding');
      expect(flow.screenIds).toEqual(['acme-webapp-versions-2027-03-10-onboarding-1']);

      // A subsequent upload with no version named lands in the renamed
      // (now newest) version, not today's date.
      service.uploadScreen('webapp', 'acme', 'settings.png', PNG_1X1, false);
      expect(existsSync(join(store, 'screens', 'webapp', 'acme', 'versions', '2027-03-10', 'settings.png'))).toBe(true);
    });

    it('gives an app with no dated folder a version list of exactly one', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.saveSource('acme', { permission: 'own-work', status: 'approved' });

      expect(service.listVersions('acme')).toHaveLength(1);
    });

    it('deletes a whole version: its screens, sidecars and analysis', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.saveSource('acme', { permission: 'own-work', capturedAt: '2025-01-15', status: 'approved' });
      service.uploadScreen('webapp', 'acme', 'login.png', PNG_1X1, false, '2026-09-29');
      mkdirSync(join(store, 'analysis'), { recursive: true });
      writeFileSync(join(store, 'analysis', 'acme-webapp-versions-2026-09-29-login.json'), '{}');
      const otherFlow = { id: 'acme-webapp-onboarding', appId: 'acme', name: 'Onboarding', screenIds: ['acme-webapp-dashboard'] };
      writeFileSync(
        join(store, 'flows.json'),
        JSON.stringify({ version: 1, flows: [{ id: 'acme-webapp-versions-2026-09-29-login', appId: 'acme', name: 'Logging in', screenIds: ['acme-webapp-versions-2026-09-29-login'] }, otherFlow] }),
      );

      const result = service.deleteVersion('acme', '2026-09-29');

      expect(result.removed).toEqual({ screens: 1, analysis: 1, flows: 1 });
      // The version's flows go with it; other versions' flows stay.
      const flowsLeft = JSON.parse(readFileSync(join(store, 'flows.json'), 'utf-8')).flows;
      expect(flowsLeft.map((flow: { id: string }) => flow.id)).toEqual(['acme-webapp-onboarding']);
      expect(existsSync(join(store, 'screens', 'webapp', 'acme', 'versions', '2026-09-29'))).toBe(false);
      expect(existsSync(join(store, 'analysis', 'acme-webapp-versions-2026-09-29-login.json'))).toBe(false);
      expect(existsSync(join(store, 'screens', 'webapp', 'acme', 'dashboard.png'))).toBe(true);

      // Deleting the newest version falls back to the one that remains.
      const versions = service.listVersions('acme');
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({ id: '2025-01-15', isLatest: true });
    });

    it('refuses to delete an unknown version, or an app\'s only version', () => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'dashboard.png', PNG_1X1, false, '');
      service.saveSource('acme', { permission: 'own-work', capturedAt: '2025-01-15', status: 'approved' });

      expect(() => service.deleteVersion('acme', '2099-01-01')).toThrow(/not a known version/i);
      expect(() => service.deleteVersion('acme', '2025-01-15')).toThrow(/only one version/i);
    });
  });

  describe('agent store screenshots for a web app', () => {
    const realFetch = global.fetch;
    const page = (device: string) =>
      `<script id="serialized-server-data" type="application/json">${JSON.stringify({
        shelf: {
          contentsMetadata: { type: 'productMedia', platform: { appPlatform: device, mediaType: device } },
          items: [1, 2].map((n) => ({ screenshot: { template: `https://is1-ssl.mzstatic.com/image/thumb/a/${n}.png/{w}x{h}{c}.{f}`, width: 2560, height: 1600 } })),
        },
      })}</script>`;
    const stub = (kind: string, device: string) => {
      const asked: string[] = [];
      global.fetch = jest.fn(async (input: any) => {
        const url = String(input);
        asked.push(url);
        const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
        if (url.includes('/search?')) return json({ results: [{ kind, trackName: 'Acme', trackId: 42 }] });
        if (url.includes('/lookup?')) return json({ results: [{ kind, trackName: 'Acme', trackId: 42, trackViewUrl: 'https://apps.apple.com/us/app/acme/id42?mt=12', screenshotUrls: [] }] });
        if (url.includes('apps.apple.com')) return new Response(page(device), { status: 200 });
        return new Response(PNG_1X1, { status: 200 });
      }) as any;
      return asked;
    };

    beforeEach(() => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('webapp', 'acme', 'home.png', PNG_1X1, false, '');
    });
    afterEach(() => {
      global.fetch = realFetch;
    });

    it("saves its Mac app's Mac screenshots under the web app, found in the Mac App Store", async () => {
      const asked = stub('mac-software', 'mac');
      const result = await service.fetchStoreShots('acme', { platform: 'webapp' });

      expect(result.count).toBe(2);
      expect(asked.find((url) => url.includes('/search?'))).toContain('entity=macSoftware');
      const app = readManifest(store).apps.find((a: any) => a.id === 'acme');
      expect(Object.keys(app.storeShots)).toEqual(['webapp']);
      expect(app.storeShots.webapp.source).toBe('appstore');
      expect(app.storeShots.webapp.images.map((i: any) => i.file)).toEqual([`webapp/acme/${result.date}/1.webp`, `webapp/acme/${result.date}/2.webp`]);
    });

    it('refuses an app that is not a Mac app, and websites', async () => {
      stub('software', 'phone');
      await expect(service.fetchStoreShots('acme', { platform: 'webapp' })).rejects.toThrow(/Mac App Store|not a Mac app/);
      await expect(service.fetchStoreShots('acme', { platform: 'site' })).rejects.toThrow(/Websites have no App Store page/);
      expect(existsSync(join(store, 'store', 'webapp'))).toBe(false);
    });
  });

  describe('store screenshots', () => {
    const approve = () =>
      service.saveSource('acme', { permission: 'own-work', license: 'CC0', attribution: 'Motvin', redistribution: 'allowed', status: 'approved' });

    beforeEach(() => {
      service.saveApp({ id: 'acme', name: 'Acme', industry: 'saas' });
      service.uploadScreen('ios', 'acme', 'home.png', PNG_1X1, false, '');
      approve();
    });

    it('saves a set as webp in order under store/<platform>/<app>/<date>, and publishes it on that platform only', async () => {
      await service.uploadStoreShot('ios', 'acme', '1', PNG_1X1, { date: '2026-11-01', start: true });
      await service.uploadStoreShot('ios', 'acme', '2', PNG_1X1, { date: '2026-11-01', last: true });
      // Acme is not on the web: a web set is refused, as it would never show.
      await expect(service.uploadStoreShot('webapp', 'acme', '1', PNG_1X1, { date: '2026-11-01', start: true, last: true })).rejects.toThrow(/no webapp screens/);

      expect(existsSync(join(store, 'store', 'ios', 'acme', '2026-11-01', '2.webp'))).toBe(true);
      const app = readManifest(store).apps.find((a: any) => a.id === 'acme');
      expect(Object.keys(app.storeShots)).toEqual(['ios']);
      expect(app.storeShots.ios.date).toBe('2026-11-01');
      expect(app.storeShots.ios.source).toBe('manual');
      expect(app.storeShots.ios.images.map((i: any) => i.file)).toEqual(['ios/acme/2026-11-01/1.webp', 'ios/acme/2026-11-01/2.webp']);
      expect(app.storeShots.ios.images[0].url).toMatch(/^\/api\/inspirations\/store\/ios\/acme\/2026-11-01\/1\.webp\?v=/);
    });

    it('replaces a day\'s set when one is uploaded again, and shows the newest day', async () => {
      await service.uploadStoreShot('ios', 'acme', '1', PNG_1X1, { date: '2026-10-01', start: true });
      await service.uploadStoreShot('ios', 'acme', '2', PNG_1X1, { date: '2026-10-01', last: true });
      await service.uploadStoreShot('ios', 'acme', '1', PNG_1X1, { date: '2026-11-01', start: true });
      await service.uploadStoreShot('ios', 'acme', '2', PNG_1X1, { date: '2026-11-01' });
      await service.uploadStoreShot('ios', 'acme', '1', PNG_1X1, { date: '2026-11-01', start: true, last: true });

      const set = readManifest(store).apps[0].storeShots.ios;
      expect(set.date).toBe('2026-11-01');
      expect(set.images).toHaveLength(1);

      service.deleteStoreShots('ios', 'acme', '2026-11-01');
      expect(readManifest(store).apps[0].storeShots.ios.date).toBe('2026-10-01');

      // The last set gone: no set on the app, and no empty folders left behind.
      service.deleteStoreShots('ios', 'acme', '2026-10-01');
      expect(readManifest(store).apps[0].storeShots).toEqual({});
      expect(existsSync(join(store, 'store', 'ios'))).toBe(false);
    });

    it('marks a set downloadable only where the app\'s licence allows redistribution', async () => {
      await service.uploadStoreShot('ios', 'acme', '1', PNG_1X1, { date: '2026-11-01', start: true, last: true });
      expect(readManifest(store).apps[0].storeShots.ios.downloadable).toBe(true);

      service.saveSource('acme', { permission: 'own-work', license: 'All rights reserved', attribution: 'Acme', redistribution: 'view-only', status: 'approved' });
      expect(readManifest(store).apps[0].storeShots.ios.downloadable).toBe(false);
    });

    it('keeps the published set when a new one fails part way, and publishes nothing until its last image', async () => {
      await service.uploadStoreShot('ios', 'acme', '1', PNG_1X1, { date: '2026-11-01', start: true });
      await service.uploadStoreShot('ios', 'acme', '2', PNG_1X1, { date: '2026-11-01', last: true });
      await service.uploadStoreShot('ios', 'acme', '1', PNG_1X1, { date: '2026-11-01', start: true });
      expect(readManifest(store).apps[0].storeShots.ios.images).toHaveLength(2);
      await expect(service.uploadStoreShot('ios', 'acme', '2', Buffer.from('not an image'), { date: '2026-11-01', last: true })).rejects.toThrow(/not an image/i);
      expect(readManifest(store).apps[0].storeShots.ios.images).toHaveLength(2);
      // An image with no set begun is refused rather than left loose.
      await expect(service.uploadStoreShot('ios', 'acme', '3', PNG_1X1, { date: '2026-12-01' })).rejects.toThrow(/first image/);
    });

    it('refuses what is not an image, an unlisted app, a bad index or date', async () => {
      await expect(service.uploadStoreShot('ios', 'acme', '1', Buffer.from('not an image'), { start: true })).rejects.toThrow(/not an image/i);
      await expect(service.uploadStoreShot('ios', 'nobody', '1', PNG_1X1, {})).rejects.toThrow(/No app/);
      await expect(service.uploadStoreShot('ios', 'acme', '0', PNG_1X1, { start: true })).rejects.toThrow(/index/);
      await expect(service.uploadStoreShot('ios', 'acme', '1', PNG_1X1, { date: '../x', start: true })).rejects.toThrow(/YYYY-MM-DD/);
      await expect(service.uploadStoreShot('desktop', 'acme', '1', PNG_1X1, { start: true })).rejects.toThrow(/platform/);
    });

    it('removes one image of a set, moving the ones after it up, and the set with its last image', async () => {
      await service.uploadStoreShot('ios', 'acme', '1', PNG_1X1, { date: '2026-11-01', start: true });
      await service.uploadStoreShot('ios', 'acme', '2', PNG_1X1, { date: '2026-11-01' });
      await service.uploadStoreShot('ios', 'acme', '3', PNG_1X1, { date: '2026-11-01', last: true });
      service.deleteStoreShot('ios', 'acme', '2026-11-01', '2');
      expect(readManifest(store).apps[0].storeShots.ios.images.map((i: any) => i.file.split('/').pop())).toEqual(['1.webp', '2.webp']);
      service.deleteStoreShot('ios', 'acme', '2026-11-01', '1');
      service.deleteStoreShot('ios', 'acme', '2026-11-01', '1');
      expect(readManifest(store).apps[0].storeShots).toEqual({});
      expect(() => service.deleteStoreShot('ios', 'acme', '2026-11-01', '1')).toThrow(/No store screenshots|No such/);
    });

    it('removes an app\'s store screenshots with the app', async () => {
      await service.uploadStoreShot('ios', 'acme', '1', PNG_1X1, { date: '2026-11-01', start: true, last: true });
      service.deleteApp('acme');
      expect(existsSync(join(store, 'store', 'ios', 'acme'))).toBe(false);
    });

    it('serves only the store images the manifest lists', async () => {
      await service.uploadStoreShot('ios', 'acme', '1', PNG_1X1, { date: '2026-11-01', start: true, last: true });
      const loader = makeService(tmp).loader;
      await loader.getApp('acme');
      expect(await loader.resolveServableFile('store/ios/acme/2026-11-01/1.webp')).toBe(join(store, 'store', 'ios', 'acme', '2026-11-01', '1.webp'));
      expect(await loader.resolveServableFile('store/ios/acme/2026-11-01/meta.json')).toBeNull();
    });
  });
});
