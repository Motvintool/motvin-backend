import { library } from './backend';
import type { App, Flow, Pattern, Screen } from './types';

/** The whole library, for the guide only — read in this process (the backend's own memory), never sent anywhere. */
export type AppFacets = Record<'screens' | 'ui' | 'flows' | 'looks', string[]>;

export const serverLibrary = {
  async apps(sort?: 'newest' | 'oldest' | 'az' | 'rating'): Promise<App[]> {
    return (await library().getApps(undefined, sort)) as unknown as App[];
  },
  async flows(): Promise<Flow[]> {
    return (await library().getFlows()) as unknown as Flow[];
  },
  async patterns(): Promise<Pattern[]> {
    return (await library().getPatterns()) as unknown as Pattern[];
  },
  async siteScreens(kind: 'page' | 'section', type = '', limit = 50000): Promise<Screen[]> {
    return (await library().getSiteScreens(kind, type, limit)) as unknown as Screen[];
  },
  async appFacets(platforms: readonly string[]): Promise<Map<string, AppFacets>> {
    return new Map(Object.entries(await library().appFacets(platforms.length ? [...platforms] : undefined)));
  },
};
