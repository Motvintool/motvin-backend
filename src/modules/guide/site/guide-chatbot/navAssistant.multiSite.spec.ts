
// An app on all three platforms (Duo: iOS, a web app and a site, as Duolingo is), beside a website alone (Remote).
jest.mock('../api', () => {
  const apps = [
    { id: 'duo', name: 'Duo', slug: 'duo', screenCount: 302, flowCount: 20, logo: null, industry: 'education', rating: null, ratingCount: null, platforms: ['ios', 'webapp', 'site'], platformCounts: { ios: { screens: 150, flows: 12 }, webapp: { screens: 150, flows: 8 }, site: { screens: 2, flows: 0 } } },
    { id: 'remote', name: 'Remote', slug: 'remote', screenCount: 2, flowCount: 0, logo: null, industry: 'saas', rating: null, ratingCount: null, platforms: ['site'], platformCounts: { site: { screens: 2, flows: 0 } } },
  ];
  const pages = [
    { id: 'duo-site-versions-2026-12-03-pages-1', appId: 'duo', site: { kind: 'page', pageType: 'landing' } },
    { id: 'duo-site-versions-2026-12-03-sections-1-9', appId: 'duo', site: { kind: 'section', sectionType: 'footer' } },
    { id: 'remote-site-versions-2026-11-23-pages-2', appId: 'remote', site: { kind: 'page', pageType: 'pricing' } },
  ];
  return {
    inspirationsApi: {
      listApps: jest.fn(async () => apps),
      listFlows: jest.fn(async () => []),
      listScreens: jest.fn(async () => ({ items: [], total: 5, limit: 24, offset: 0, nextOffset: null })),
      listSiteScreens: jest.fn(async (kind: string, type: string) => pages.filter((page) => page.site.kind === kind && (!type || (kind === 'page' ? page.site.pageType : page.site.sectionType) === type))),
      getMeta: jest.fn(async () => ({ taxonomy: { screenTypes: ['login', 'pricing', 'settings'], industries: [], flowCategories: [] } })),
      listPatterns: jest.fn(async () => []),
      listElements: jest.fn(async () => []),
      mediaUrl: jest.fn(() => null),
    },
  };
});

jest.mock('../serverLibrary', () => {
  // The library reads (serverLibrary) answer from the mocked api's lists above.
  const { inspirationsApi } = jest.requireMock('../api');
  const api = inspirationsApi as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  return {
    serverLibrary: {
      apps: (...args: unknown[]) => api.listApps(...args),
      flows: (...args: unknown[]) => api.listFlows(...args),
      patterns: (...args: unknown[]) => (api.listPatterns ? api.listPatterns(...args) : Promise.resolve([])),
      siteScreens: (...args: unknown[]) => (api.listSiteScreens ? api.listSiteScreens(...args) : Promise.resolve([])),
      appFacets: async () => new Map(),
    },
  };
});

import { resetIndex } from './guideIndex';
import { resolveNavigation } from './navAssistant';

beforeEach(() => resetIndex());

// Explore on Webs opens on Sites; ?show=webapps is its Web Apps.
const onSites = { app: null, page: { pathname: '/inspirations', search: '?platform=web' } };
const onWebApps = { app: null, page: { pathname: '/inspirations', search: '?platform=web&show=webapps' } };
const hrefs = (reply: Awaited<ReturnType<typeof resolveNavigation>>) => [...(reply.targets ?? []), ...(reply.go ? [reply.go] : [])].map((t) => t.href);
const asks = (reply: Awaited<ReturnType<typeof resolveNavigation>>) => (reply.targets ?? []).filter((t) => !t.href).map((t) => t.label);

describe('an app on iOS, Web Apps and Sites, asked about as its site', () => {
  it('a list of sites opens each on its site, not its web app', async () => {
    const reply = await resolveNavigation('show me sites', onSites);
    expect(hrefs(reply)).toContain('/inspirations/app/duo?platform=site');
    expect(hrefs(reply).join(' ')).not.toContain('duo?platform=webapp');
  });

  it('opened on its site, it offers its sections and pages, never flows or screens', async () => {
    const reply = await resolveNavigation('duo site', onSites);
    expect(reply.go?.href).toBe('/inspirations/app/duo?platform=site');
    expect(asks(reply)).toContain('Duo sections');
    expect(asks(reply).join(' ')).not.toMatch(/flows|screens/);
  });

  it('named on Sites, it opens its site with site follow-ups; on Web Apps, its web app', async () => {
    const site = await resolveNavigation('duo', onSites);
    expect(site.go?.href).toBe('/inspirations/app/duo?platform=site');
    expect(asks(site).join(' ')).not.toMatch(/flows|screens/);
    const web = await resolveNavigation('duo', onWebApps);
    expect(web.go?.href).toBe('/inspirations/app/duo?platform=webapp');
  });

  it('counts its site in pages', async () => {
    expect((await resolveNavigation('how many pages does duo site have', onSites)).text).toBe('Duo’s site has 2 pages.');
  });

  it('its site’s sections and footer are the site’s', async () => {
    expect((await resolveNavigation('duo site sections', onSites)).go?.href).toBe('/inspirations/app/duo?platform=site&tab=sections');
    expect((await resolveNavigation('duo site footer', onSites)).go?.href).toBe('/inspirations/app/duo?platform=site&tab=sections&type=footer');
  });

  it('websites’ pricing pages come alone, with no Web App screens offered beside them', async () => {
    const reply = await resolveNavigation('pricing pages on websites', onSites);
    expect(reply.go?.href).toBe('/inspirations/sites?platform=web&type=pricing');
    expect(hrefs(reply).join(' ')).not.toContain('platform=webapp');
  });
});

type Legacy = Record<'listApps' | 'listFlows' | 'listPatterns' | 'listSiteScreens', jest.Mock>;
