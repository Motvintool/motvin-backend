import { ConfigService } from '@nestjs/config';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resultPage, StudioDriveService } from './studio-drive.service';
import { DriveConnectionStore } from './studio-drive.store';

const DRIVE = 'https://www.googleapis.com/auth/drive.file';
const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;

function setup(dir: string) {
  const values: Record<string, unknown> = {
    'firebase.projectId': 'test',
    'studioDrive.clientId': 'client-id',
    'studioDrive.clientSecret': 'client-secret',
    'studioDrive.secret': 'server-secret',
    'studioDrive.file': join(dir, 'drive.json'),
    'studioDrive.redirectUri': 'https://api.example.com/api/studio/drive/callback',
    'studioDrive.webOrigins': ['https://motvin.com'],
    nodeEnv: 'test',
  };
  const service = new StudioDriveService({ get: (key: string) => values[key] } as unknown as ConfigService);
  const calls: { url: string; body: URLSearchParams }[] = [];
  let answers: Record<string, unknown>[] = [];
  service.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: new URLSearchParams(String(init.body)) });
    const answer = answers.shift() ?? {};
    return { ok: !('error' in answer), status: 'error' in answer ? 400 : 200, json: async () => answer } as Response;
  }) as typeof fetch;
  return { service, calls, answer: (...a: Record<string, unknown>[]) => (answers = a), file: values['studioDrive.file'] as string };
}

describe('Studio Drive (connect once)', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'studio-drive-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('asks Google for offline Drive access, only for allowed Studio pages', () => {
    const { service } = setup(dir);
    const url = new URL(service.start('uid-1', 'https://motvin.com', 'me@example.com').url);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('scope')).toContain(DRIVE);
    expect(url.searchParams.get('login_hint')).toBe('me@example.com');
    expect(() => service.start('uid-1', 'https://evil.example', undefined)).toThrow();
  });

  it('keeps the refresh token encrypted and hands out keys without a Google window', async () => {
    const { service, calls, answer, file } = setup(dir);
    const state = new URL(service.start('uid-1', 'https://motvin.com').url).searchParams.get('state') ?? '';
    answer({ access_token: 'a1', expires_in: 3600, refresh_token: 'r-secret', id_token: idToken('me@example.com'), scope: `openid email ${DRIVE}` });
    const result = await service.finish({ code: 'c1', state });
    expect(result).toEqual({ origin: 'https://motvin.com', message: { type: 'motvin-drive', ok: true, email: 'me@example.com' } });
    expect(calls[0].body.get('grant_type')).toBe('authorization_code');
    expect(readFileSync(file, 'utf8')).not.toContain('r-secret');
    expect(service.status('uid-1')).toMatchObject({ configured: true, connected: true, email: 'me@example.com' });

    // The first key is still fresh: no call to Google.
    expect((await service.key('uid-1')).access_token).toBe('a1');
    expect(calls).toHaveLength(1);

    // After a restart (keys forgotten), the saved refresh token gets a new key.
    const again = setup(dir);
    again.answer({ access_token: 'a2', expires_in: 3600 });
    expect(await again.service.key('uid-1')).toEqual({ access_token: 'a2', expires_in: 3600, email: 'me@example.com' });
    expect(again.calls[0].body.get('refresh_token')).toBe('r-secret');
  });

  it('replaces a key Google refused, and says so when the connection is gone', async () => {
    const { service, calls, answer } = setup(dir);
    (service as unknown as { store: DriveConnectionStore }).store.set('uid-1', 'me@example.com', 'r1');
    const now = jest.spyOn(Date, 'now');
    try {
      const start = 1_800_000_000_000;
      now.mockReturnValue(start);
      answer({ access_token: 'a1', expires_in: 3600 });
      expect((await service.key('uid-1')).access_token).toBe('a1');

      // Two tabs asking right after each other share one new key.
      expect((await service.key('uid-1', true)).access_token).toBe('a1');
      expect(calls).toHaveLength(1);

      now.mockReturnValue(start + 60_000);
      expect((await service.key('uid-1')).access_token).toBe('a1');
      answer({ access_token: 'a2', expires_in: 3600 });
      expect((await service.key('uid-1', true)).access_token).toBe('a2');
      expect((await service.key('uid-1')).access_token).toBe('a2');

      now.mockReturnValue(start + 120_000);
      answer({ error: 'invalid_grant' });
      await expect(service.key('uid-1', true)).rejects.toMatchObject({ status: 410 });
      expect(service.status('uid-1').connected).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it('refuses a tampered window answer and a missing Drive tick', async () => {
    const { service, answer } = setup(dir);
    expect((await service.finish({ code: 'c', state: 'forged' })).origin).toBeNull();
    const state = new URL(service.start('uid-1', 'https://motvin.com').url).searchParams.get('state') ?? '';
    answer({ access_token: 'a', refresh_token: 'r', scope: 'openid email' }, {});
    const result = await service.finish({ code: 'c', state });
    expect(result.message.ok).toBe(false);
    expect(service.status('uid-1').connected).toBe(false);
  });

  it('forgets a connection Google took back, and disconnect revokes it', async () => {
    const { service, calls, answer } = setup(dir);
    const store = (service as unknown as { store: DriveConnectionStore }).store;
    store.set('uid-1', 'me@example.com', 'r1');
    answer({ error: 'invalid_grant' });
    await expect(service.key('uid-1')).rejects.toMatchObject({ status: 410 });
    expect(service.status('uid-1').connected).toBe(false);

    store.set('uid-2', 'you@example.com', 'r2');
    answer({});
    expect(await service.disconnect('uid-2')).toBe(true);
    expect(calls.at(-1)?.url).toContain('/revoke');
    expect(calls.at(-1)?.body.get('token')).toBe('r2');
    expect(service.status('uid-2').connected).toBe(false);
  });

  it('connecting again, or another Motvin account, never cancels a Google account still in use', async () => {
    const { service, calls, answer } = setup(dir);
    const connect = async (uid: string, email: string, refresh: string) => {
      const state = new URL(service.start(uid, 'https://motvin.com').url).searchParams.get('state') ?? '';
      answer({ access_token: 'a', refresh_token: refresh, id_token: idToken(email), scope: DRIVE });
      expect((await service.finish({ code: 'c', state })).message.ok).toBe(true);
    };
    const revoked = () => calls.filter((c) => c.url.includes('/revoke')).map((c) => c.body.get('token'));
    await connect('uid-1', 'me@example.com', 'r1');
    await connect('uid-1', 'me@example.com', 'r2');
    await connect('uid-2', 'me@example.com', 'r3');
    await service.disconnect('uid-2');
    expect(revoked()).toEqual([]);
    await connect('uid-1', 'other@example.com', 'r4');
    expect(revoked()).toEqual(['r2']);
    await service.disconnect('uid-1');
    expect(revoked()).toEqual(['r2', 'r4']);
  });

  it('says so when a company blocks Drive', async () => {
    const { service } = setup(dir);
    const state = new URL(service.start('uid-1', 'https://motvin.com').url).searchParams.get('state') ?? '';
    expect((await service.finish({ error: 'admin_policy_enforced', state })).message.error).toContain('company');
  });

  it('the result page only posts to the Studio page that asked, and escapes text', () => {
    const page = resultPage({ origin: 'https://motvin.com', message: { type: 'motvin-drive', ok: false, error: '<b>x</b>' } });
    expect(page).toContain('"https://motvin.com"');
    expect(page).not.toContain('<b>x</b>');
    expect(resultPage({ origin: null, message: { type: 'motvin-drive', ok: false, error: 'gone' } })).not.toContain('postMessage');
  });
});
