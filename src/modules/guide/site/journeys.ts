/**
 * What counts as a flow: every flow with a screen, except a section title — one screen of its own with other flows
 * under it (Home, Images…), which the backend marks `heading`. A title stays in an app's flow map as a heading, but
 * it is never a flow strip and never counted. A real journey of one screen (a sheet opened once) is a flow like any
 * other, so nothing the backend has is left out. Every flow number (an app's header and tab, a platform's, the
 * Flows page, search) counts with this, so they always agree.
 * The backend counts the same way (motvin-backend src/modules/inspirations/journeys.ts).
 */
export const isJourney = (flow: { screenIds: readonly string[]; heading?: boolean | null }): boolean => !flow.heading && flow.screenIds.length > 0;
