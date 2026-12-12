import { library } from './backend';
import type { ScreenFilters } from './filters';
import type { ElementKind, LibraryMeta, Screen } from './types';

/**
 * The backend's stand-in for the site's inspirationsApi, with just what the guide uses: the same names and shapes,
 * answered from the library in this process instead of over HTTP. (The site's own api.ts is not copied here.)
 */
export type Page<T> = { items: T[]; total: number; limit: number; offset: number; nextOffset: number | null };

export const inspirationsApi = {
  async getMeta(platforms?: string[]): Promise<LibraryMeta> {
    return (await library().getCounts(platforms?.length ? platforms : undefined)) as unknown as LibraryMeta;
  },

  async listElements(platforms?: string[]): Promise<{ kind: ElementKind; count: number }[]> {
    return (await library().getElements(platforms?.length ? platforms : undefined)) as unknown as { kind: ElementKind; count: number }[];
  },

  async listScreens(
    filters: ScreenFilters,
    offset = 0,
    sort: 'newest' | 'oldest' | 'app' | 'curated' | 'stored' = 'curated',
    extra: { app?: string; element?: string; limit?: number } = {},
  ): Promise<Page<Screen>> {
    const some = (values: readonly string[]) => (values.length ? [...values] : undefined);
    const page = await library().getScreens({
      platform: some(filters.platforms),
      screenType: some(filters.screenTypes),
      state: some(filters.states),
      industry: some(filters.industries),
      style: some(filters.styles),
      element: extra.element ? extra.element.split(',') : undefined,
      app: extra.app,
      q: filters.query || undefined,
      sort,
      limit: extra.limit ?? 12,
      offset,
    });
    return page as unknown as Page<Screen>;
  },

  /** A picture's path as the library names it; the site's route makes it a full address for the browser. */
  mediaUrl(path: string | null): string | null {
    return path || null;
  },
};
