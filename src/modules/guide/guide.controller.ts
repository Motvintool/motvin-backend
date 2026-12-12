import { BadRequestException, Body, Controller, Get, Post, Query } from '@nestjs/common';
import type { NavContext } from './site/guide-chatbot/navShared';
import type { BoxScope } from './site/searchBoxTypes';
import { GuideService } from './guide.service';

const SCOPES: BoxScope[] = ['ios', 'webapp', 'site'];

@Controller('guide')
export class GuideController {
  constructor(private readonly guide: GuideService) {}

  // GET /api/guide/search-box?scope=ios — what the search box shows on opening; &q=pricing — what the words find.
  @Get('search-box')
  async searchBox(@Query('scope') rawScope?: string, @Query('q') q?: string) {
    const scope = SCOPES.includes(rawScope as BoxScope) ? (rawScope as BoxScope) : null;
    if (typeof q === 'string' && q.length > 120) throw new BadRequestException('query too long');
    return { success: true, data: await this.guide.searchBox(scope, typeof q === 'string' ? q : null) };
  }

  // POST /api/guide/buddy { text, context } — Motvin Buddy's answer.
  @Post('buddy')
  async buddy(@Body() body: { text?: unknown; context?: NavContext } | null) {
    const text = typeof body?.text === 'string' ? body.text.slice(0, 500) : '';
    if (!text.trim()) throw new BadRequestException('text required');
    return { success: true, data: await this.guide.buddy(text, body?.context ?? { app: null }) };
  }
}
