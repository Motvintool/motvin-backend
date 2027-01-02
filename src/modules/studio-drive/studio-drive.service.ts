import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { join } from 'path';
import { FirebaseIdTokenVerifier } from '../../common/firebase-id-token';
import { signToken, verifyToken } from '../../common/signed-token';
import { DriveConnectionStore } from './studio-drive.store';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
/** How long the Google window may stay open before its answer is refused. */
const STATE_TTL = 15 * 60;
/** Hand out a cached key while it has at least this long left. */
const KEY_MARGIN_MS = 5 * 60_000;
/** A key this new is given again even when a fresh one is asked for: two tabs asking together make one call to Google. */
const KEY_NEW_MS = 20_000;

type GoogleTokens = { access_token?: string; expires_in?: number; refresh_token?: string; id_token?: string; scope?: string; error?: string; error_description?: string };
export type DriveKey = { access_token: string; expires_in: number; email: string };
/** What the Google window tells the Studio page that opened it. */
export type ConnectResult = { origin: string | null; message: { type: 'motvin-drive'; ok: boolean; email?: string; error?: string } };

/**
 * Motvin Studio's Google Drive, connected once (like Figma's Google connections).
 *
 * Google only hands a refresh token, which keeps Drive access going past the one-hour key, to a server that holds
 * the OAuth client's secret. So this server runs the Google sign-in (authorization code, offline access), keeps the
 * refresh token encrypted per Motvin account, and gives the signed-in person a fresh Drive key whenever Studio
 * asks. Only the `drive.file` permission: Studio sees just the files it made. The Drive files themselves never pass
 * through here.
 */
@Injectable()
export class StudioDriveService {
  private readonly logger = new Logger(StudioDriveService.name);
  private readonly verifier: FirebaseIdTokenVerifier;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly secret: string;
  private readonly redirectUri: string;
  private readonly webOrigins: string[];
  readonly store: DriveConnectionStore;
  /** Keys already fetched (uid → key), so a busy Studio doesn't ask Google every time. */
  private readonly keys = new Map<string, { value: string; expiresAt: number; email: string; madeAt: number }>();
  /** Calls Google; tests replace it. */
  fetch: typeof fetch = (input, init) => fetch(input, init);

  constructor(config: ConfigService) {
    this.verifier = new FirebaseIdTokenVerifier(config.get<string>('firebase.projectId') || '');
    this.clientId = config.get<string>('studioDrive.clientId') || '';
    this.clientSecret = config.get<string>('studioDrive.clientSecret') || '';
    this.redirectUri = config.get<string>('studioDrive.redirectUri') || '';
    this.webOrigins = config.get<string[]>('studioDrive.webOrigins') || [];
    let secret = config.get<string>('studioDrive.secret') || '';
    if (!secret && config.get<string>('nodeEnv') !== 'production') {
      secret = randomBytes(32).toString('hex');
      if (this.clientId) this.logger.warn('STUDIO_DRIVE_SECRET (or MCP_TOKEN_SECRET) is not set — Drive connections will not survive a restart');
    }
    this.secret = secret;
    const file = config.get<string>('studioDrive.file') || join(config.get<string>('dataRoot') || './data', '.studio-drive.json');
    this.store = new DriveConnectionStore(file, secret);
    if (!this.isConfigured) this.logger.log('Studio Drive connect-once is off (GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET not set)');
  }

  get isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret && this.secret && this.redirectUri);
  }

  /** The signed-in Motvin account behind a Firebase ID token. */
  async person(idToken: string): Promise<{ uid: string }> {
    if (!this.isConfigured) throw new HttpException('Google Drive connect-once is not set up on this server', 503);
    if (!idToken) throw new HttpException('Sign in first', 401);
    try {
      const claims = await this.verifier.verify(idToken);
      if (claims.firebase?.sign_in_provider === 'anonymous') throw new Error('guest');
      return { uid: claims.sub };
    } catch {
      throw new HttpException('Your sign-in could not be verified — sign in again', 401);
    }
  }

  status(uid: string): { configured: true; connected: boolean; email: string | null; connected_at: number | null } {
    const entry = this.store.get(uid);
    return { configured: true, connected: Boolean(entry), email: entry?.email ?? null, connected_at: entry?.connectedAt ?? null };
  }

  /** The Google address to open in the Connect window. `origin` is the Studio page's, which gets the answer. */
  start(uid: string, origin: string, hint?: string): { url: string } {
    if (!this.webOrigins.includes(origin)) throw new HttpException('This site may not connect Google Drive', 400);
    const state = signToken({ purpose: 'studio-drive', uid, origin, n: randomBytes(8).toString('hex') }, this.secret, STATE_TTL);
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: `openid email ${DRIVE_SCOPE}`,
      access_type: 'offline',
      // Always the consent screen: it's what makes Google send a refresh token, even for an account that said yes before.
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });
    if (hint && /^[^\s@]+@[^\s@]+$/.test(hint)) params.set('login_hint', hint);
    return { url: `${AUTH_URL}?${params}` };
  }

  /** Google sent the window back here: swap the code for tokens, keep the refresh token, tell the page. */
  async finish(query: { code?: string; state?: string; error?: string }): Promise<ConnectResult> {
    const state = verifyToken<{ purpose?: string; uid?: string; origin?: string }>(query.state ?? '', this.secret);
    if (!state || state.purpose !== 'studio-drive' || typeof state.uid !== 'string' || typeof state.origin !== 'string' || !this.webOrigins.includes(state.origin)) {
      return { origin: null, message: { type: 'motvin-drive', ok: false, error: 'This Google window ran out. Close it and press Connect again.' } };
    }
    const fail = (error: string): ConnectResult => ({ origin: state.origin as string, message: { type: 'motvin-drive', ok: false, error } });
    if (/admin_policy|org_internal/.test(query.error ?? '')) return fail('Your company blocks Google Drive for other apps. Ask its admin, or connect a personal Google account.');
    if (query.error) return fail(query.error === 'access_denied' ? 'Google Drive was not connected.' : 'Google Drive could not be connected. Try again.');
    if (!query.code) return fail('Google Drive could not be connected. Try again.');

    const tokens = await this.google({ grant_type: 'authorization_code', code: query.code, redirect_uri: this.redirectUri });
    if (!tokens.access_token) return fail('Google Drive could not be connected. Try again.');
    if (!(tokens.scope ?? '').split(' ').includes(DRIVE_SCOPE)) {
      const email = emailOf(tokens.id_token);
      if (!email || !this.inUse(email)) void this.revoke(tokens.refresh_token ?? tokens.access_token);
      return fail('Google didn’t give access to Drive. Press Connect again, and tick the Google Drive box on Google’s screen.');
    }
    if (!tokens.refresh_token) return fail('Google did not let Motvin keep Drive connected. Press Connect again.');
    const email = emailOf(tokens.id_token) ?? 'Google account';
    const before = this.store.get(state.uid);
    const previous = this.store.refreshToken(state.uid);
    this.store.set(state.uid, email, tokens.refresh_token);
    // Another Google account took its place: the old one's access ends. (Not for the same account connected again:
    // Google cancels everything Motvin has there at once, the new connection too.)
    if (previous && before && !this.inUse(before.email)) void this.revoke(previous);
    this.keys.set(state.uid, { value: tokens.access_token, expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000, email, madeAt: Date.now() });
    return { origin: state.origin, message: { type: 'motvin-drive', ok: true, email } };
  }

  /**
   * A Drive key good for a while yet; asks Google for a new one with the refresh token when needed. `fresh`: Google
   * refused the last one (access cancelled early, say from another Motvin server), so the kept one is no use; if the
   * connection itself is gone, Google says so now and the person is asked to connect again.
   */
  async key(uid: string, fresh = false): Promise<DriveKey> {
    const entry = this.store.get(uid);
    if (!entry) throw new HttpException('Google Drive is not connected', 404);
    const cached = this.keys.get(uid);
    const usable = cached && cached.expiresAt - KEY_MARGIN_MS > Date.now() && cached.email === entry.email;
    if (usable && (!fresh || Date.now() - cached.madeAt < KEY_NEW_MS)) {
      return { access_token: cached.value, expires_in: Math.floor((cached.expiresAt - Date.now()) / 1000), email: entry.email };
    }
    const refresh = this.store.refreshToken(uid);
    if (!refresh) {
      this.logger.warn('A saved Drive connection could not be read (server secret changed?); forgotten');
      this.forget(uid);
      throw new HttpException('Google Drive was disconnected. Connect it again.', 410);
    }
    const tokens = await this.google({ grant_type: 'refresh_token', refresh_token: refresh });
    if (tokens.error === 'invalid_grant') {
      // Taken back at myaccount.google.com, or unused for six months: the person has to connect again.
      this.logger.log('A Drive connection was taken back at Google; forgotten');
      this.forget(uid);
      throw new HttpException('Google Drive was disconnected. Connect it again.', 410);
    }
    if (!tokens.access_token) throw new HttpException('Google didn’t answer. Try again in a minute.', 502);
    const expiresAt = Date.now() + (tokens.expires_in ?? 3600) * 1000;
    this.keys.set(uid, { value: tokens.access_token, expiresAt, email: entry.email, madeAt: Date.now() });
    return { access_token: tokens.access_token, expires_in: tokens.expires_in ?? 3600, email: entry.email };
  }

  /** Disconnect: Google is told to cancel the access, and nothing is kept here. */
  async disconnect(uid: string): Promise<boolean> {
    const email = this.store.get(uid)?.email;
    const refresh = this.store.refreshToken(uid);
    const had = this.forget(uid);
    if (had) this.logger.log('A Drive connection was disconnected by its owner');
    // (Unless another Motvin account uses the same Google account: cancelling would disconnect that one as well.)
    if (refresh && email && !this.inUse(email)) await this.revoke(refresh);
    return had;
  }

  /** Whether some Motvin account has this Google account connected now. */
  private inUse(email: string): boolean {
    return this.store.has(email);
  }

  private forget(uid: string): boolean {
    this.keys.delete(uid);
    return this.store.remove(uid);
  }

  private async google(body: Record<string, string>): Promise<GoogleTokens> {
    try {
      const res = await this.fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...body, client_id: this.clientId, client_secret: this.clientSecret }).toString(),
      });
      const data = (await res.json().catch(() => ({}))) as GoogleTokens;
      if (!res.ok && !data.error) data.error = `http_${res.status}`;
      if (data.error && data.error !== 'invalid_grant') this.logger.warn(`Google token request failed: ${data.error}`);
      return data;
    } catch (error) {
      this.logger.warn(`Google token request failed: ${(error as Error).message}`);
      return { error: 'network' };
    }
  }

  private async revoke(token: string): Promise<void> {
    try {
      await this.fetch(REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
      });
    } catch {
      /* Google forgets unused grants anyway; nothing is kept here */
    }
  }
}

/** The email in Google's ID token. It came straight from Google over TLS, so its claims are read, not re-verified. */
function emailOf(idToken: string | undefined): string | null {
  if (!idToken) return null;
  try {
    const claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')) as { email?: string };
    return typeof claims.email === 'string' ? claims.email : null;
  } catch {
    return null;
  }
}

/** The page the Google window ends on: hands the result to the Studio page that opened it, then closes. */
export function resultPage(result: ConnectResult): string {
  const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
  const text = result.message.ok ? 'Google Drive is connected. You can close this window.' : (result.message.error ?? 'Close this window and try again.');
  const script = result.origin
    ? `<script>try{window.opener&&window.opener.postMessage(${json(result.message)},${json(result.origin)})}catch(e){}setTimeout(function(){window.close()},50)</script>`
    : '';
  const safe = text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Google Drive · Motvin Studio</title></head><body style="font:14px/1.5 system-ui,sans-serif;padding:32px;color:#222">${safe}${script}</body></html>`;
}
