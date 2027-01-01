import { Logger } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname } from 'path';

/**
 * Who connected Google Drive to Motvin Studio, with Google's long-lived refresh token, so Studio can get a fresh
 * one-hour Drive key without asking again ("connect once").
 *
 * One entry per Motvin account (uid). The refresh token is encrypted (AES-256-GCM) with a key derived from the
 * server secret, so the file alone is useless. Saved to a small JSON file that must sit on a disk that survives
 * deploys (STUDIO_DRIVE_FILE, /app/state in production).
 */

export interface DriveConnection {
  uid: string;
  /** The Google account Drive belongs to. */
  email: string;
  /** ms since epoch */
  connectedAt: number;
  /** The refresh token, encrypted: base64url(iv).base64url(tag).base64url(data). */
  refresh: string;
}

export class DriveConnectionStore {
  private readonly entries = new Map<string, DriveConnection>();
  private readonly logger = new Logger(DriveConnectionStore.name);
  private readonly key: Buffer;

  constructor(
    private readonly file: string | null,
    secret: string,
  ) {
    this.key = createHash('sha256').update(`motvin-studio-drive:${secret}`).digest();
    this.load();
  }

  get(uid: string): DriveConnection | undefined {
    return this.entries.get(uid);
  }

  /** Whether any account has this Google account connected. */
  has(email: string): boolean {
    return [...this.entries.values()].some((e) => e.email === email);
  }

  /** The stored refresh token in the clear, or null if it can't be read (another secret wrote it). */
  refreshToken(uid: string): string | null {
    const entry = this.entries.get(uid);
    if (!entry) return null;
    try {
      const [iv, tag, data] = entry.refresh.split('.').map((part) => Buffer.from(part, 'base64url'));
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }

  set(uid: string, email: string, refreshToken: string): void {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(refreshToken, 'utf8'), cipher.final()]);
    const refresh = [iv, cipher.getAuthTag(), data].map((part) => part.toString('base64url')).join('.');
    this.entries.set(uid, { uid, email, connectedAt: Date.now(), refresh });
    this.save();
  }

  remove(uid: string): boolean {
    const had = this.entries.delete(uid);
    if (had) this.save();
    return had;
  }

  private load(): void {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as DriveConnection[];
      if (Array.isArray(data)) for (const entry of data) if (entry && typeof entry.uid === 'string' && typeof entry.refresh === 'string') this.entries.set(entry.uid, entry);
    } catch (error) {
      this.logger.error(`Could not read ${this.file}; starting with no Drive connections: ${(error as Error).message}`);
    }
  }

  private save(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify([...this.entries.values()]), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (error) {
      this.logger.error(`Could not save ${this.file}: ${(error as Error).message}`);
    }
  }
}
