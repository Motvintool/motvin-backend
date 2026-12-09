import type { InspirationsService } from '../../inspirations/inspirations.service';

/**
 * The library the guide reads: the backend's own (set by GuideService when the app starts). The search box and
 * Buddy run here, beside the data, so nothing is fetched whole over the network — not by the site, not by them.
 */
export const backend: { inspirations: InspirationsService | null } = { inspirations: null };

export function library(): InspirationsService {
  if (!backend.inspirations) throw new Error('The guide was used before the library was ready.');
  return backend.inspirations;
}
