import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  Res,
} from '@nestjs/common';
import { FastifyReply } from 'fastify';
import { createReadStream, existsSync, mkdirSync } from 'fs';
import { rename, stat } from 'fs/promises';
import { dirname, extname, join } from 'path';
import { appCardScreens } from './app-cards';
import { InspirationsService } from './inspirations.service';
import { screenIdFor } from './manifest.builder';
import { InspirationScreen, LoaderService } from './loader.service';

const sharp: typeof import('sharp').default = require('sharp');

/**
 * Read-only API over data/inspirations.
 *
 * Image routes stream files that the manifest lists. A path that is not
 * published — including anything with traversal in it — simply misses the
 * allow-list and 404s.
 */

const CONTENT_TYPES: Record<string, string> = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

/** The most apps one /app-cards request answers for. */
const MAX_APP_CARDS = 100;

function splitList(value?: string): string[] | undefined {
  if (!value) return undefined;
  const list = value.split(',').map((v) => v.trim()).filter(Boolean);
  return list.length ? list : undefined;
}


/** The most site pages or sections one request returns: far above the library's size, so "all" means all. */

@Controller('inspirations')
export class InspirationsController {
  constructor(
    private readonly service: InspirationsService,
    private readonly loader: LoaderService,
  ) {}

  // GET /api/inspirations/meta — counts + taxonomy, for tabs and filters.
  // `?platform=web` (or a comma list) narrows both to what exists there.
  @Get('meta')
  async getMeta(@Query('platform') platform?: string) {
    return { success: true, data: await this.service.getCounts(splitList(platform)) };
  }

  // GET /api/inspirations/screens
  @Get('screens')
  async getScreens(
    @Query('platform') platform?: string,
    @Query('type') type?: string,
    @Query('state') state?: string,
    @Query('industry') industry?: string,
    @Query('style') style?: string,
    @Query('element') element?: string,
    @Query('app') app?: string,
    @Query('q') q?: string,
    @Query('sort') sort?: 'newest' | 'oldest' | 'app' | 'curated',
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('text') text?: string,
    @Query('pattern') pattern?: string,
    @Query('patternCategory') patternCategory?: string,
    @Query('flow') flow?: string,
    @Query('version') version?: string,
    @Query('color') color?: string,
  ) {
    // The colour filter: the apps of those logo colours (narrowing `app` when one is given too).
    const colouredApps = await this.coloured(splitList(app), color);
    if (colouredApps) app = colouredApps.join(',');
    const data = await this.service.getScreens({
      text,
      pattern: splitList(pattern),
      patternCategory: splitList(patternCategory),
      flow: splitList(flow),
      version: version || undefined,
      platform: splitList(platform),
      screenType: splitList(type),
      state: splitList(state),
      industry: splitList(industry),
      style: splitList(style),
      element: splitList(element),
      app,
      q,
      sort,
      limit,
      offset,
    });
    return { success: true, data };
  }

  // GET /api/inspirations/app-prototype/:slug?platform=ios — the newest capture's screens, played as one flow.
  @Get('app-prototype/:slug')
  async getAppPrototype(@Param('slug') slug: string, @Query('platform') platform?: string) {
    const data = await this.service.appPrototype(slug, platform || undefined);
    if (!data) throw new NotFoundException(`App "${slug}" not found`);
    return { success: true, data };
  }

  // GET /api/inspirations/screen/:id/nearby?radius=30 (or &offset=&limit=) — the screens around one (its app, its
  // platform, capture order), for the preview's stepping; never the whole app.
  @Get('screen/:id/nearby')
  async getNearby(@Param('id') id: string, @Query('radius') radius?: number, @Query('offset') offset?: number, @Query('limit') limit?: number) {
    const data = await this.service.nearby(id, { radius, offset, limit });
    if (!data) throw new NotFoundException(`Screen "${id}" not found`);
    return { success: true, data };
  }

  // GET /api/inspirations/screen/:id/zoom-out?limit=11&flow=… — the screen view's Zoom out: screens like this one
  // from other apps, ranked here (journey step, then shared UI elements, one per app first).
  @Get('screen/:id/zoom-out')
  async getZoomOut(@Param('id') id: string, @Query('limit') limit?: number, @Query('flow') flow?: string) {
    const data = await this.service.similar(id, { limit, flow });
    if (!data) throw new NotFoundException(`Screen "${id}" not found`);
    return { success: true, data };
  }

  // GET /api/inspirations/site-list?kind=page&app=ramp&version=…&type=pricing&offset=0&limit=12 — websites' pages or
  // sections, a batch at a time with the exact total.
  @Get('site-list')
  async getSiteList(
    @Query('kind') kind = 'page',
    @Query('app') app?: string,
    @Query('apps') apps?: string,
    @Query('version') version?: string,
    @Query('type') type?: string,
    @Query('industry') industry?: string,
    @Query('q') q?: string,
    @Query('text') text?: string,
    @Query('sort') sort?: string,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('numbers') numbers?: string,
    @Query('color') color?: string,
  ) {
    const data = await this.service.siteList({
      kind: kind === 'section' ? 'section' : 'page',
      app: splitList(app),
      apps: await this.coloured(splitList(apps), color),
      version: version || undefined,
      type: splitList(type),
      industry: splitList(industry),
      q,
      text,
      sort,
      limit,
      offset,
      numbers: numbers === '1',
    });
    return { success: true, data };
  }

  /** `apps` narrowed by the colour filter (`color=red,blue`), when one is asked for. */
  private async coloured(apps: string[] | undefined, color?: string): Promise<string[] | undefined> {
    const hues = splitList(color);
    if (!hues?.length) return apps;
    const ofHue = await this.service.appsOfHues(hues);
    return apps?.length ? apps.filter((id) => ofHue.includes(id)).concat('-no-app-') : ofHue;
  }

  // GET /api/inspirations/app-list?platform=ios&only=site&week=1&industry=ai&sort=az&apps=a,b&today=2026-12-08
  //   &fresh=new&screens=login,paywall&…&offset=0&limit=8&numbers=1 — the app lists a batch at a time. The Filters
  //   picks use the site's own address names (fresh, site, screens, ui, flows, looks, rating, price, chart,
  //   appstore, size, versions, storeshots).
  @Get('app-list')
  async getAppList(@Query() q: Record<string, string | undefined>) {
    const PICKS: Record<string, string> = { fresh: 'fresh', site: 'site', screens: 'screens', ui: 'ui', flows: 'flows', looks: 'looks', rating: 'rating', price: 'price', chart: 'chart', store: 'appstore', size: 'size', versions: 'versions', shots: 'storeshots' };
    const picks = Object.fromEntries(Object.entries(PICKS).map(([key, param]) => [key, splitList(q[param]) ?? []]));
    const data = await this.service.appList({
      platforms: splitList(q.platform) ?? [],
      only: q.only || null,
      week: q.week === '1',
      industry: splitList(q.industry),
      q: q.q || undefined,
      sort: q.sort || undefined,
      picks,
      apps: await this.coloured(splitList(q.apps), q.color),
      not: splitList(q.not),
      today: q.today,
      offset: Number(q.offset) || 0,
      limit: Number(q.limit) || 8,
      numbers: q.numbers === '1',
    });
    return { success: true, data };
  }

  // GET /api/inspirations/flow-list?platform=ios&category=onboarding&kind=Logging%20In&apps=a,b&offset=0&limit=4
  // — flows a batch at a time, each with its screens; `numbers=1` adds the menus' numbers.
  @Get('flow-list')
  async getFlowList(
    @Query('platform') platform?: string,
    @Query('category') category?: string,
    @Query('kind') kind?: string,
    @Query('apps') apps?: string,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('numbers') numbers?: string,
    @Query('color') color?: string,
  ) {
    const data = await this.service.flowList({ platform: splitList(platform), category: category || undefined, kind: kind || undefined, apps: await this.coloured(splitList(apps), color), limit, offset, numbers: numbers === '1' });
    return { success: true, data };
  }

  // GET /api/inspirations/app-overview/:slug?platform=ios&version=… — an app's page without its screens (numbers,
  // versions, flows, previews); its grids ask /screens a batch at a time.
  @Get('app-overview/:slug')
  async getAppOverview(@Param('slug') slug: string, @Query('platform') platform?: string, @Query('version') version?: string) {
    const data = await this.service.appOverview(slug, platform || undefined, version || undefined);
    if (!data) throw new NotFoundException(`App "${slug}" not found`);
    return { success: true, data };
  }

  // GET /api/inspirations/pattern-counts?platform=ios&app=a,b&category=Forms — the Patterns page's numbers only.
  @Get('pattern-counts')
  async getPatternCounts(@Query('platform') platform?: string, @Query('app') app?: string, @Query('category') category?: string, @Query('color') color?: string) {
    return { success: true, data: await this.service.patternCounts(splitList(platform), await this.coloured(splitList(app), color), splitList(category)) };
  }

  // GET /api/inspirations/type-apps?type=login&platform=ios&exclude=uxcel-co — the apps with screens of that main
  // type (and how many each), for Compare's app list. Only numbers: never the screens themselves.
  @Get('type-apps')
  async getTypeApps(
    @Query('type') type = '',
    @Query('platform') platform?: string,
    @Query('exclude') exclude?: string,
    @Query('offset') offset?: number,
    @Query('limit') limit?: number,
    @Query('first') first?: string,
  ) {
    return { success: true, data: await this.service.typeApps(type, splitList(platform), exclude || undefined, { offset: Number(offset) || 0, limit: Math.min(Number(limit) || 24, 60), first: first || undefined }) };
  }

  // GET /api/inspirations/type-screens?type=login&app=uxcel-co&platform=ios — one app's screens of that main type.
  @Get('type-screens')
  async getTypeScreens(@Query('type') type = '', @Query('app') app = '', @Query('platform') platform?: string, @Query('version') version?: string) {
    return { success: true, data: await this.service.typeScreens(type, app, splitList(platform), version || undefined) };
  }

  // GET /api/inspirations/sitemap-apps — every app's address and when it last changed, for the sitemap only (search
  // engines must find every app page): slug, platforms and newest capture date — never the apps themselves.
  @Get('sitemap-apps')
  async getSitemapApps() {
    const apps = await this.loader.getApps();
    const data = apps.map((a) => {
      const dates = (a.versions ?? []).map((v) => Date.parse((v as { capturedAt?: string }).capturedAt ?? '')).filter((t) => !Number.isNaN(t));
      return { slug: a.slug, platforms: a.platforms, updated: dates.length ? new Date(Math.max(...dates)).toISOString() : null };
    });
    return { success: true, data };
  }

  // GET /api/inspirations/screens-by-ids?ids=a,b — these screens (up to 100), in one request: a collection's saved ones.
  @Get('screens-by-ids')
  async getScreensByIds(@Query('ids') ids?: string) {
    const wanted = (splitList(ids) ?? []).slice(0, 100);
    return { success: true, data: await this.service.resolveScreens(wanted) };
  }

  // GET /api/inspirations/flows-by-ids?ids=a,b — these flows (up to 50) with their screens, in one request: saved ones.
  @Get('flows-by-ids')
  async getFlowsByIds(@Query('ids') ids?: string) {
    const wanted = (splitList(ids) ?? []).slice(0, 50);
    const found = await Promise.all(wanted.map((id) => this.service.getFlow(id)));
    return { success: true, data: found.filter(Boolean) };
  }

  // GET /api/inspirations/search-list?kind=flows&q=onboarding&platform=ios&…&offset=0&limit=4 — one tab of a search a
  // batch at a time (apps, flows with their screens, or pattern screens with `category`), with the exact total.
  @Get('search-list')
  async getSearchList(@Query() query: Record<string, string | undefined>) {
    const kind = query.kind === 'apps' || query.kind === 'flows' || query.kind === 'result-apps' ? query.kind : 'patterns';
    const filters = {
      platform: splitList(query.platform),
      screenType: splitList(query.type),
      state: splitList(query.state),
      industry: splitList(query.industry),
      style: splitList(query.style),
      element: splitList(query.element),
      apps: await this.coloured(splitList(query.app), query.color),
    };
    const data = await this.service.searchList(query.q ?? '', kind, filters, query.literal === '1' || query.literal === 'true', {
      offset: Number(query.offset) || 0,
      limit: Number(query.limit) || 12,
      category: splitList(query.category),
      numbers: query.numbers === '1',
      name: query.name || undefined,
    });
    return { success: true, data };
  }

  // GET /api/inspirations/screen/:id
  @Get('screen/:id')
  async getScreen(@Param('id') id: string) {
    const data = await this.service.getScreen(id);
    if (!data) throw new NotFoundException(`Screen '${id}' not found`);
    return { success: true, data };
  }

  // GET /api/inspirations/screen/:id/analysis
  @Get('screen/:id/analysis')
  async getAnalysis(@Param('id') id: string) {
    const screen = await this.loader.getScreen(id);
    if (!screen) throw new NotFoundException(`Screen '${id}' not found`);
    const data = await this.service.getAnalysis(id);
    // A screen with no stored analysis is reported as such rather than
    // answered with invented findings.
    return { success: true, data, analyzed: Boolean(data) };
  }

  // GET /api/inspirations/apps?ids=a,b — only these apps (by id or slug); never the whole list
  @Get('apps')
  async getApps(@Query('industry') industry?: string, @Query('sort') sort?: 'newest' | 'oldest' | 'az' | 'rating', @Query('ids') ids?: string) {
    // `ids` (ids or slugs): only those apps — a page asks for the apps it shows, never the whole list for a few.
    const wanted = splitList(ids);
    // Only by id: a page asks for the apps it shows (lists come a batch at a time from /app-list).
    if (!wanted?.length) throw new BadRequestException('Ask for apps by ids, or a batch from /app-list.');
    const apps = await this.service.getApps(industry, sort);
    return { success: true, data: apps.filter((a) => wanted.includes(a.id) || wanted.includes(a.slug)) };
  }

  // GET /api/inspirations/app-cards?ids=a,b&platform=ios — the few screens
  // each app's grid card shows, keyed by app id: a grid's cards without every
  // app's full screen list. `platform` keeps each card to those platforms'
  // screens. Unknown ids are left out.
  @Get('app-cards')
  async getAppCards(@Query('ids') ids?: string, @Query('platform') platform?: string) {
    const wanted = new Set((splitList(ids) ?? []).slice(0, MAX_APP_CARDS));
    const platforms = splitList(platform);
    const byApp = new Map<string, InspirationScreen[]>();
    for (const screen of await this.loader.getScreens()) {
      if (!wanted.has(screen.appId) || (platforms && !platforms.includes(screen.platform))) continue;
      // A website's card shows its pages, not the parts cut out of them.
      if (screen.site?.kind === 'section') continue;
      const list = byApp.get(screen.appId);
      if (list) list.push(screen);
      else byApp.set(screen.appId, [screen]);
    }
    const data: Record<string, InspirationScreen[]> = {};
    for (const app of await this.loader.getApps()) {
      if (wanted.has(app.id)) data[app.id] = appCardScreens(app, byApp.get(app.id) ?? []);
    }
    return { success: true, data };
  }

  // GET /api/inspirations/flow/:id
  @Get('flow/:id')
  async getFlow(@Param('id') id: string) {
    const data = await this.service.getFlow(id);
    if (!data) throw new NotFoundException(`Flow '${id}' not found`);
    return { success: true, data };
  }

  // GET /api/inspirations/patterns?ids=a,b — only these patterns; never the whole list
  @Get('patterns')
  async getPatterns(@Query('category') category?: string, @Query('ids') ids?: string) {
    // `ids`: only those patterns (a collection's saved ones), never the whole list for a few.
    const wanted = splitList(ids);
    // Only by id (a collection's saved ones); the Patterns page's numbers come from /pattern-counts.
    if (!wanted?.length) throw new BadRequestException('Ask for patterns by ids, or numbers from /pattern-counts.');
    const patterns = await this.service.getPatterns(category);
    return { success: true, data: patterns.filter((p) => wanted.includes(p.id)) };
  }

  // GET /api/inspirations/elements
  // `?platform=ios` (or a comma list) counts only the screens on those platforms.
  @Get('elements')
  async getElements(@Query('platform') platform?: string) {
    return { success: true, data: await this.service.getElements(splitList(platform)) };
  }

  // GET /api/inspirations/search?q=
  @Get('search')
  async search(
    @Query('q') q = '',
    @Query('mode') mode?: string,
    @Query('limit') limit = 50,
    @Query('offset') offset = 0,
    @Query('appId') appId?: string,
    @Query('platform') platform?: string,
    @Query('type') type?: string,
    @Query('state') state?: string,
    @Query('industry') industry?: string,
    @Query('style') style?: string,
    @Query('element') element?: string,
    @Query('app') app?: string,
    @Query('literal') literal?: string,
    @Query('color') color?: string,
    @Query('text') text?: string,
    @Query('brief') brief?: string,
  ) {
    const safeLimit = Math.min(Number(limit) || 50, 200);
    const safeOffset = Number(offset) || 0;
    const filters = {
      platform: splitList(platform),
      screenType: splitList(type),
      state: splitList(state),
      industry: splitList(industry),
      style: splitList(style),
      element: splitList(element),
      apps: await this.coloured(splitList(app), color),
    };
    const data = mode === 'text'
      ? await this.service.searchScreenshotText(q, safeLimit, safeOffset, appId || undefined, splitList(platform)?.flatMap((p) => (p === 'web' ? ['webapp', 'site'] : [p])), filters)
      : await this.service.search(q, safeLimit, safeOffset, filters, literal === '1' || literal === 'true', text || undefined);
    // `brief=1` (the Search page): the apps, flows and patterns tabs only counted — each comes a batch at a time
    // from /search-list — never every result sent in full.
    if ((brief === '1' || brief === 'true') && mode !== 'text') {
      const full = data as { apps?: unknown[]; flows?: unknown[]; patterns?: unknown[] };
      return { success: true, data: { ...data, apps: [], flows: [], patterns: [], appTotal: full.apps?.length ?? 0, flowTotal: full.flows?.length ?? 0, patternTotal: full.patterns?.length ?? 0 } };
    }
    return { success: true, data };
  }

  // GET /api/inspirations/screens/:platform/:app/:file — the image bytes
  @Get('screens/:platform/:app/:file')
  async getScreenFile(
    @Param('platform') platform: string,
    @Param('app') app: string,
    @Param('file') file: string,
    @Query('download') download: string,
    @Res() reply: FastifyReply,
  ) {
    return this.sendFile(`screens/${platform}/${app}/${file}`, file, download === '1', reply);
  }

  /**
   * GET /api/inspirations/screens/:platform/:app/:flow/:file — the image bytes
   * for a screen stored inside a flow folder.
   *
   * Declared as its own route rather than a wildcard, because exactly one extra
   * level exists and naming it keeps the path a set of ordinary segments. The
   * real gate is the servable-file map, which is built from the manifest, so an
   * unpublished path cannot resolve either way.
   */
  @Get('screens/:platform/:app/:flow/:file')
  async getFlowScreenFile(
    @Param('platform') platform: string,
    @Param('app') app: string,
    @Param('flow') flow: string,
    @Param('file') file: string,
    @Query('download') download: string,
    @Res() reply: FastifyReply,
  ) {
    return this.sendFile(`screens/${platform}/${app}/${flow}/${file}`, file, download === '1', reply);
  }

  /**
   * GET /api/inspirations/screens/:platform/:app/versions/:version/:file —
   * a loose screen inside a dated version folder.
   */
  @Get('screens/:platform/:app/versions/:version/:file')
  async getVersionedScreenFile(
    @Param('platform') platform: string,
    @Param('app') app: string,
    @Param('version') version: string,
    @Param('file') file: string,
    @Query('download') download: string,
    @Res() reply: FastifyReply,
  ) {
    return this.sendFile(`screens/${platform}/${app}/versions/${version}/${file}`, file, download === '1', reply);
  }

  /**
   * GET /api/inspirations/screens/:platform/:app/versions/:version/:flow/:file
   * — a screen inside a flow folder inside a dated version folder.
   */
  @Get('screens/:platform/:app/versions/:version/:flow/:file')
  async getVersionedFlowScreenFile(
    @Param('platform') platform: string,
    @Param('app') app: string,
    @Param('version') version: string,
    @Param('flow') flow: string,
    @Param('file') file: string,
    @Query('download') download: string,
    @Query('cover') cover: string,
    @Query('w') w: string,
    @Res() reply: FastifyReply,
  ) {
    return this.sendFile(`screens/${platform}/${app}/versions/${version}/${flow}/${file}`, file, download === '1', reply, cover === '1', Number(w) || 0);
  }

  /**
   * GET /api/inspirations/screens/:platform/:app/versions/:version/:group/:page/:file — a website's page or
   * section inside its page's folder (`pages/Home/1.webp`, `sections/Home/1-1.webp`). Only published files are
   * served, so any other path is a 404.
   */
  @Get('screens/:platform/:app/versions/:version/:group/:page/:file')
  async getVersionedPageFolderFile(
    @Param('platform') platform: string,
    @Param('app') app: string,
    @Param('version') version: string,
    @Param('group') group: string,
    @Param('page') page: string,
    @Param('file') file: string,
    @Query('download') download: string,
    @Query('cover') cover: string,
    @Query('w') w: string,
    @Res() reply: FastifyReply,
  ) {
    return this.sendFile(`screens/${platform}/${app}/versions/${version}/${group}/${page}/${file}`, file, download === '1', reply, cover === '1', Number(w) || 0);
  }

  // GET /api/inspirations/store/:platform/:app/:date/:file
  @Get('store/:platform/:app/:date/:file')
  async getStoreFile(
    @Param('platform') platform: string,
    @Param('app') app: string,
    @Param('date') date: string,
    @Param('file') file: string,
    @Res() reply: FastifyReply,
  ) {
    return this.sendFile(`store/${platform}/${app}/${date}/${file}`, file, false, reply);
  }

  // GET /api/inspirations/logos/:file
  @Get('logos/:file')
  async getLogoFile(@Param('file') file: string, @Res() reply: FastifyReply) {
    return this.sendFile(`logos/${file}`, file, false, reply);
  }

  private async sendFile(
    key: string,
    fileName: string,
    asDownload: boolean,
    reply: FastifyReply,
    cover = false,
    /** A website page's picture at this width (one of PAGE_WIDTHS), for a grid that shows it small. */
    width = 0,
  ) {
    let absolute = await this.loader.resolveServableFile(key);
    if (!absolute) {
      return reply.code(404).send({ success: false, error: 'Not found' });
    }
    // A website's whole page, for a card: only its top, as the card shows it. The page itself can be 16,000 px
    // tall; sent whole, every card that shows it makes the grid lag.
    if (cover && !asDownload && /^screens\/site\/[^/]+\/versions\/[^/]+\/pages\/(?:[^/]+\/)?[^/]+$/.test(key)) {
      absolute = (await pageCover(absolute).catch(() => null)) ?? absolute;
    } else if (width && PAGE_WIDTHS.includes(width) && !asDownload && /^screens\/site\/[^/]+\/versions\/[^/]+\/pages\//.test(key)) {
      // A whole page (or a part of one) shown narrow — Other sites' grid: the same picture at the width it is shown
      // at, so the browser doesn't fetch and decode a 2,880 × 16,000 px picture for a 424 px column.
      absolute = (await pageAtWidth(absolute, width).catch(() => null)) ?? absolute;
    }

    if (asDownload) {
      // Download is gated on the licence recorded for the app, not on the
      // request: view-only material is displayed but never handed over.
      const screenId = key.startsWith('screens/') ? this.screenIdForKey(key) : null;
      const screen = screenId ? await this.loader.getScreen(screenId) : null;
      if (!screen?.downloadable) {
        return reply.code(403).send({
          success: false,
          error: 'This screenshot is view-only under its recorded licence',
        });
      }
      reply.header('Content-Disposition', `attachment; filename="${fileName}"`);
    }

    let size: number;
    let mtime: Date;
    try {
      const info = await stat(absolute);
      size = info.size;
      mtime = info.mtime;
    } catch {
      return reply.code(404).send({ success: false, error: 'Not found' });
    }

    reply.header('Content-Type', CONTENT_TYPES[extname(absolute).toLowerCase()] || 'application/octet-stream');
    reply.header('Content-Length', size);
    reply.header('Cache-Control', 'public, max-age=604800, immutable');
    reply.header('ETag', `"${size}-${mtime.getTime()}"`);
    return reply.send(createReadStream(absolute));
  }

  /**
   * screens/<platform>/<app>/<file>, screens/<platform>/<app>/<flow>/<file>,
   * or either shape again inside screens/<platform>/<app>/versions/<id>/… →
   * the screen id the build script assigned. Every segment after the app
   * becomes part of the id, exactly as manifest.builder.ts's `screenIdFor`
   * derives it, so this needs no separate case for a version folder.
   */
  private screenIdForKey(key: string): string | null {
    const parts = key.split('/');
    if (parts.length < 4) return null;
    const [, platform, app, ...rest] = parts;
    return screenIdFor(platform, app, rest.join('/'));
  }
}

/** The widths a website page's picture can be asked for at (`w`), so only a few sizes are ever made and kept. */
const PAGE_WIDTHS = [480, 960, 1440];
const widthsBeingMade = new Map<string, Promise<string>>();

/** A website page's picture at a smaller width, made once and kept beside the covers (cache/site-widths). */
async function pageAtWidth(page: string, width: number): Promise<string> {
  const at = page.lastIndexOf('/screens/');
  if (at < 0) return page;
  const info = await stat(page);
  const rel = page.slice(at + '/screens/'.length).replace(/[^a-zA-Z0-9.-]+/g, '_');
  const out = join(page.slice(0, at), '..', 'cache', 'site-widths', String(width), `${rel}-${info.size}-${info.mtimeMs | 0}.webp`);
  if (existsSync(out)) return out;
  const making = widthsBeingMade.get(out);
  if (making) return making;
  const job = (async () => {
    mkdirSync(dirname(out), { recursive: true });
    const meta = await sharp(page, { limitInputPixels: false }).metadata();
    if (!meta.width || meta.width <= width) return page;
    const temp = `${out}.part`;
    await sharp(page, { limitInputPixels: false }).resize({ width }).webp({ quality: 80 }).toFile(temp);
    await rename(temp, out);
    return out;
  })().finally(() => widthsBeingMade.delete(out));
  widthsBeingMade.set(out, job);
  return job;
}

/** How much of a page a cover keeps, as a share of its width (a card shows about 0.62 of it), and how wide it is. */
const COVER_HEIGHT_SHARE = 0.8;
const COVER_WIDTH = 1440;
const coversBeingMade = new Map<string, Promise<string>>();

/**
 * The top of a website page as a small picture, made once and kept beside the library (in cache/site-covers,
 * outside screens/, so it is never taken for a screen). A page changed on disk gets a new cover (its name
 * carries the page's size and time).
 */
async function pageCover(page: string): Promise<string> {
  const at = page.lastIndexOf('/screens/');
  if (at < 0) return page;
  const info = await stat(page);
  const rel = page.slice(at + '/screens/'.length).replace(/[^a-zA-Z0-9.-]+/g, '_');
  const out = join(page.slice(0, at), '..', 'cache', 'site-covers', `${rel}-${info.size}-${info.mtimeMs | 0}.webp`);
  if (existsSync(out)) return out;
  const making = coversBeingMade.get(out);
  if (making) return making;
  const job = (async () => {
    mkdirSync(dirname(out), { recursive: true });
    const meta = await sharp(page, { limitInputPixels: false }).metadata();
    const width = meta.width || 0; const height = meta.height || 0;
    if (!width || !height) return page;
    const keep = Math.min(height, Math.round(width * COVER_HEIGHT_SHARE));
    const temp = `${out}.part`;
    await sharp(page, { limitInputPixels: false }).extract({ left: 0, top: 0, width, height: keep })
      .resize({ width: Math.min(width, COVER_WIDTH) }).webp({ quality: 82 }).toFile(temp);
    await rename(temp, out);
    return out;
  })().finally(() => coversBeingMade.delete(out));
  coversBeingMade.set(out, job);
  return job;
}
