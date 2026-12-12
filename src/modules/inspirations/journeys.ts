/**
 * What counts as a flow: every flow with a screen, except a section title — one screen of its own with other flows
 * under it (Home, Images…), marked `heading` when the manifest is built. A title stays in the flows list, as the app
 * page's flow map is drawn from it, but it is never shown or counted as a flow. A real journey of one screen (a sheet
 * opened once) is a flow like any other. Every flow number (an app's, a platform's, the library's, a category's)
 * counts with this, as every Flows list shows with it. The site reads flows the same way
 * (motvin-web src/lib/inspirations/journeys.ts).
 */
export const isJourney = (flow: { screenIds?: readonly string[] | null; heading?: boolean | null }): boolean =>
  !flow.heading && (flow.screenIds?.length ?? 0) > 0;
