import { BadRequestException } from '@nestjs/common';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { InspirationsController } from './inspirations.controller';

/**
 * The list rules on the backend's side (the site has its own, src/lib/inspirations/listRules.test.ts). They run on
 * every build (`prebuild`), so a new feature can't bring back an answer that sends the whole library.
 */
const MODULES = join(__dirname, '..');
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return name.endsWith('.controller.ts') ? [path] : [];
  });
}

describe('backend list rules', () => {
  it('the old whole-library answers stay deleted', () => {
    const GONE = ['flows', 'site-screens', 'app-facets', 'app/:slug', 'screen/:id/similar', 'pattern/:slug'];
    // The library's own answers (/api/inspirations/*); the Figma plugin's /api/figma/flows is its own, and pages.
    const found = files(MODULES).filter((path) => path.endsWith('inspirations.controller.ts')).flatMap((path) => {
      const text = readFileSync(path, 'utf8');
      return GONE.filter((route) => text.includes(`@Get('${route}')`)).map((route) => `${path}: @Get('${route}')`);
    });
    expect(found).toEqual([]);
  });

  it('apps and patterns are only sent by id', async () => {
    const service = { getApps: async () => [], getPatterns: async () => [] };
    const controller = new InspirationsController(service as never, {} as never);
    await expect(controller.getApps()).rejects.toBeInstanceOf(BadRequestException);
    await expect(controller.getPatterns()).rejects.toBeInstanceOf(BadRequestException);
    await expect(controller.getApps(undefined, undefined, 'a,b')).resolves.toEqual({ success: true, data: [] });
  });

  it('every list answer has a most it sends at once', () => {
    // A route that pages (`offset`) must also cap what one batch may ask for (`limit`, at most a set number).
    const text = readFileSync(join(__dirname, 'inspirations.controller.ts'), 'utf8');
    const routes = [...text.matchAll(/@Get\('([^']+)'\)\s*\n\s*async \w+\(([\s\S]*?)\)\s*\{([\s\S]*?)\n  \}/g)];
    const uncapped = routes.filter(([, , params, body]) => /offset/.test(params + body) && !/Math\.min\(|limit|paginate|pageOf/.test(body)).map(([, route]) => route);
    expect(uncapped).toEqual([]);
  });
});
