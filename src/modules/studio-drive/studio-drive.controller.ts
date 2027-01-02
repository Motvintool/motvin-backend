import { Body, Controller, Delete, Get, HttpCode, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { resultPage, StudioDriveService } from './studio-drive.service';

/**
 * Motvin Studio's Google Drive, connected once:
 *
 *   GET    /api/studio/drive           is Drive connected for this account, and to which Google account
 *   POST   /api/studio/drive/start     the Google address for the Connect window ({ origin, hint? })
 *   GET    /api/studio/drive/callback  where Google sends that window back; answers a page that tells Studio
 *   POST   /api/studio/drive/token     a fresh Drive key (about an hour), no Google window needed
 *                                      ({ fresh: true } when Google refused the last one)
 *   DELETE /api/studio/drive           disconnect: Google cancels the access, nothing kept here
 *
 * All but the callback take the person's Firebase ID token (Authorization: Bearer). When the server has no Google
 * client set up, GET answers { configured: false } and Studio falls back to connecting in the browser.
 */
@Controller('studio/drive')
export class StudioDriveController {
  constructor(private readonly drive: StudioDriveService) {}

  @Get()
  async status(@Req() request: FastifyRequest) {
    if (!this.drive.isConfigured) return { success: true, data: { configured: false, connected: false, email: null, connected_at: null } };
    const { uid } = await this.drive.person(bearer(request));
    return { success: true, data: this.drive.status(uid) };
  }

  @Post('start')
  @HttpCode(200)
  async start(@Req() request: FastifyRequest, @Body() body: { origin?: string; hint?: string } | undefined) {
    const { uid } = await this.drive.person(bearer(request));
    return { success: true, data: this.drive.start(uid, String(body?.origin ?? ''), body?.hint) };
  }

  @Get('callback')
  async callback(@Query() query: { code?: string; state?: string; error?: string }, @Res() reply: FastifyReply) {
    const result = await this.drive.finish(query);
    return reply
      .header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer')
      .type('text/html; charset=utf-8')
      .send(resultPage(result));
  }

  @Post('token')
  @HttpCode(200)
  async token(@Req() request: FastifyRequest, @Body() body?: { fresh?: boolean }) {
    const { uid } = await this.drive.person(bearer(request));
    return { success: true, data: await this.drive.key(uid, body?.fresh === true) };
  }

  @Delete()
  async disconnect(@Req() request: FastifyRequest) {
    const { uid } = await this.drive.person(bearer(request));
    return { success: true, data: { disconnected: await this.drive.disconnect(uid) } };
  }
}

function bearer(request: FastifyRequest): string {
  const header = request.headers['authorization'];
  return typeof header === 'string' && /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, '').trim() : '';
}
