import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AdminGuard, type AdminIdentity } from './admin.guard';
import { InspirationsAdminService } from './inspirations-admin.service';

/**
 * Write API for the Inspirations store, used by /inspirations/admin in the web
 * app.
 *
 * Every route is behind AdminGuard, which verifies the caller's Firebase ID
 * token and checks the email against the allowlist. The UI hiding the admin
 * link is a convenience; this guard is the actual control.
 *
 * Images arrive as raw bodies rather than multipart form data, which keeps the
 * backend free of an upload dependency. The filename travels in the path, so
 * it is validated like any other path segment.
 */
@Controller('inspirations/admin')
@UseGuards(AdminGuard)
export class InspirationsAdminController {
  constructor(private readonly admin: InspirationsAdminService) {}

  /** Confirms the caller is an admin, and says which account they are. */
  @Get('session')
  session(@Req() request: FastifyRequest & { admin?: AdminIdentity }) {
    return { success: true, data: { admin: request.admin } };
  }

  /** Everything the admin UI renders, including files held back by the gate. */
  @Get('state')
  state() {
    return { success: true, data: this.admin.getState() };
  }

  /** Saves general settings: body `{ freshness?: { newDays?, updatedDays? }, newThisWeek?: { added?, order? } }`. */
  @Put('settings')
  saveSettings(@Body() body: unknown) {
    return { success: true, data: this.admin.saveSettings(body) };
  }

  @Post('rebuild')
  rebuild() {
    return { success: true, data: this.admin.rebuild() };
  }

  // ─── Screens ──────────────────────────────────────────────────────────────

  @Post('screens/:platform/:app/:file')
  uploadScreen(
    @Param('platform') platform: string,
    @Param('app') app: string,
    @Param('file') file: string,
    @Query('overwrite') overwrite: string,
    @Query('version') version: string,
    @Query('flow') flow: string,
    @Query('type') screenType: string,
    @Query('addToFlow') addToFlow: string,
    @Req() request: FastifyRequest,
  ) {
    const body = request.body as Buffer;
    return {
      success: true,
      data: this.admin.uploadScreen(platform, app, file, body, overwrite === '1', version, flow, { screenType, addToFlow }),
    };
  }

  @Put('screens/:platform/:app/:file/meta')
  saveScreenMeta(
    @Param('platform') platform: string,
    @Param('app') app: string,
    @Param('file') file: string,
    @Query('version') version: string,
    @Query('flow') flow: string,
    @Body() meta: unknown,
  ) {
    return { success: true, data: this.admin.saveScreenMeta(platform, app, file, meta, version, flow) };
  }

  @Delete('screens/:platform/:app/:file')
  deleteScreen(
    @Param('platform') platform: string,
    @Param('app') app: string,
    @Param('file') file: string,
    @Query('version') version: string,
    @Query('flow') flow: string,
  ) {
    return { success: true, data: this.admin.deleteScreen(platform, app, file, version, flow) };
  }

  // ─── Versions ─────────────────────────────────────────────────────────────

  @Get('apps/:app/versions')
  listVersions(@Param('app') app: string) {
    return { success: true, data: this.admin.listVersions(app) };
  }

  @Put('apps/:app/versions/:version')
  renameVersion(@Param('app') app: string, @Param('version') version: string, @Body() body: { versionId?: string }) {
    return { success: true, data: this.admin.renameVersion(app, version, body?.versionId ?? '') };
  }

  /** Sets the order a version's screens show in: body `{ screens: [{ platform, file, flow? }] }`, first to last. */
  @Put('apps/:app/versions/:version/order')
  saveVersionOrder(@Param('app') app: string, @Param('version') version: string, @Body() body: { screens?: unknown }) {
    return { success: true, data: this.admin.saveVersionOrder(app, version, body?.screens) };
  }

  @Delete('apps/:app/versions/:version')
  deleteVersion(@Param('app') app: string, @Param('version') version: string) {
    return { success: true, data: this.admin.deleteVersion(app, version) };
  }

  // ─── Logos ────────────────────────────────────────────────────────────────

  @Post('logos/:app/:file')
  async uploadLogo(
    @Param('app') app: string,
    @Param('file') file: string,
    @Req() request: FastifyRequest,
  ) {
    return { success: true, data: await this.admin.uploadLogo(app, file, request.body as Buffer) };
  }

  // ─── Store screenshots ────────────────────────────────────────────────────

  @Post('store/:platform/:app/:index')
  async uploadStoreShot(
    @Param('platform') platform: string,
    @Param('app') app: string,
    @Param('index') index: string,
    @Query('date') date: string,
    @Query('start') start: string,
    @Query('last') last: string,
    @Req() request: FastifyRequest,
  ) {
    const body = request.body as Buffer;
    return {
      success: true,
      data: await this.admin.uploadStoreShot(platform, app, index, body, { date, start: start === '1', last: last === '1' }),
    };
  }

  @Delete('store/:platform/:app/:date')
  deleteStoreShots(@Param('platform') platform: string, @Param('app') app: string, @Param('date') date: string) {
    return { success: true, data: this.admin.deleteStoreShots(platform, app, date) };
  }

  @Delete('store/:platform/:app/:date/:index')
  deleteStoreShot(@Param('platform') platform: string, @Param('app') app: string, @Param('date') date: string, @Param('index') index: string) {
    return { success: true, data: this.admin.deleteStoreShot(platform, app, date, index) };
  }

  @Post('store-fetch/:app')
  async fetchStoreShots(@Param('app') app: string, @Body() body: { country?: string; replace?: boolean; platform?: string }) {
    return { success: true, data: await this.admin.fetchStoreShots(app, { country: body?.country, replace: body?.replace === true, platform: body?.platform }) };
  }

  // ─── Apps ─────────────────────────────────────────────────────────────────

  @Put('apps/:app')
  saveApp(@Param('app') app: string, @Body() body: Record<string, unknown>) {
    return { success: true, data: this.admin.saveApp({ ...body, id: app }) };
  }

  @Delete('apps/:app')
  deleteApp(@Param('app') app: string, @Query('platform') platform?: string) {
    return { success: true, data: this.admin.deleteApp(app, platform || undefined) };
  }

  // ─── Licensing ────────────────────────────────────────────────────────────

  @Put('sources/:app')
  saveSource(@Param('app') app: string, @Body() body: unknown) {
    return { success: true, data: this.admin.saveSource(app, body) };
  }

  // ─── Flows ────────────────────────────────────────────────────────────────

  @Put('flows/:flow')
  saveFlow(@Param('flow') flow: string, @Body() body: Record<string, unknown>) {
    return { success: true, data: this.admin.saveFlow({ ...body, id: flow }) };
  }

  @Delete('flows/:flow')
  deleteFlow(@Param('flow') flow: string) {
    return { success: true, data: this.admin.deleteFlow(flow) };
  }
}
