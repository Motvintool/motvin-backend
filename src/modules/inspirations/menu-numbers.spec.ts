import { ConfigService } from '@nestjs/config';
import { existsSync } from 'fs';
import { join } from 'path';
import { InspirationsService } from './inspirations.service';
import { LoaderService } from './loader.service';

/**
 * A menu's number is what its page then lists: every number the site's menus show (meta counts) is checked against
 * the total of the very list it opens (the same answers the pages ask for a batch at a time). Runs on the real
 * library in ./data; skipped where there is none (a fresh checkout, CI without data).
 */
const dataRoot = join(__dirname, '..', '..', '..', 'data');
const hasData = existsSync(join(dataRoot, 'inspirations', 'manifest.json'));
const run = hasData ? describe : describe.skip;

run('menu numbers match the lists they open', () => {
  let service: InspirationsService;

  beforeAll(async () => {
    const config = { get: (key: string) => (key === 'dataRoot' ? dataRoot : undefined) } as unknown as ConfigService;
    const loader = new LoaderService(config);
    await loader.onModuleInit();
    service = new InspirationsService(loader);
  }, 60_000);

  const one = { limit: 1, offset: 0 };

  it.each([['ios'], ['webapp']])('%s: Screens, UI Elements, Flows and Patterns', async (platform) => {
    const { counts } = await service.getCounts([platform]);
    expect((await service.getScreens({ platform: [platform], ...one })).total).toBe(counts.screens);
    expect((await service.getScreens({ platform: [platform], element: ['any'], ...one })).total).toBe(counts['ui-elements']);
    expect((await service.flowList({ platform: [platform], ...one })).total).toBe(counts.flows);
    expect((await service.getScreens({ platform: [platform], pattern: ['any'], ...one })).total).toBe(counts['pattern-screens']);
  }, 60_000);

  it('Apps (iOS): the app list', async () => {
    const { counts } = await service.getCounts(['ios']);
    expect((await service.appList({ platforms: ['ios'], ...one })).total).toBe(counts.apps);
    expect((await service.appList({ platforms: ['ios'], sort: 'shots', ...one })).total).toBe(counts['shots-ios']);
  }, 60_000);

  it.each([['onboarding'], ['login'], ['pricing']])('search "%s": each tab’s total is the search’s own count', async (words) => {
    for (const platform of ['ios', 'webapp']) {
      const filters = { platform: [platform] };
      const found = await service.search(words, 1, 0, filters, false);
      const tab = (kind: 'apps' | 'flows' | 'patterns') => service.searchList(words, kind, filters, false, { limit: 1 });
      expect((await tab('apps')).total).toBe(found.apps.length);
      expect((await tab('flows')).total).toBe(found.flows.length);
      expect((await tab('patterns')).total).toBe((found as { patternScreenTotal?: number }).patternScreenTotal ?? 0);
    }
  }, 60_000);

  it('Webs: Web Apps, Sites, and the sites’ pages and sections', async () => {
    const webs = ['webapp', 'site'];
    const { counts } = await service.getCounts(webs);
    expect((await service.appList({ platforms: webs, only: 'webapp', ...one })).total).toBe(counts['apps-webapp']);
    expect((await service.appList({ platforms: webs, only: 'site', ...one })).total).toBe(counts['apps-site']);
    expect((await service.siteList({ kind: 'page', ...one })).total).toBe(counts['site-pages']);
    expect((await service.siteList({ kind: 'section', ...one })).total).toBe(counts['site-sections']);
  }, 60_000);
});
