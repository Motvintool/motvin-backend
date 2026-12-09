import { Injectable, OnModuleInit } from '@nestjs/common';
import { InspirationsService } from '../inspirations/inspirations.service';
import { backend } from './site/backend';
import { resolveNavigation } from './site/guide-chatbot/navAssistant';
import type { NavContext, NavReply } from './site/guide-chatbot/navShared';
import { searchBoxOpen, searchBoxWords } from './site/searchBox';
import type { BoxScope, SearchBoxOpen, SearchBoxWords } from './site/searchBoxTypes';

/**
 * The search box's answers and Motvin Buddy, worked out here beside the library — the site only asks and shows.
 * The rules are the site's own (moved here as they were: site/searchBox.ts, site/search.ts, site/guide-chatbot/*);
 * the files under site/ that the site also uses are exact copies of its own, kept equal by a test on the site.
 */
@Injectable()
export class GuideService implements OnModuleInit {
  constructor(private readonly inspirations: InspirationsService) {}

  onModuleInit() {
    backend.inspirations = this.inspirations;
  }

  searchBox(scope: BoxScope | null, q: string | null): Promise<SearchBoxOpen | SearchBoxWords> {
    return q !== null ? searchBoxWords(q, scope) : searchBoxOpen(scope);
  }

  buddy(text: string, context: NavContext): Promise<NavReply> {
    return resolveNavigation(text, context);
  }
}
