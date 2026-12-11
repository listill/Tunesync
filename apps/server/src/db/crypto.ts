import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

let cachedKey: Buffer | null = null;

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

export function initMasterKey(dataDir: string): Buffer {
  if (cachedKey) return cachedKey;

  const envKey = process.env.TUNESYNC_MASTER_KEY;
  if (envKey && envKey.trim().length > 0) {
    cachedKey = deriveKey(envKey.trim());
    return cachedKey;
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const keyPath = path.join(dataDir, '.master.key');
  if (fs.existsSync(keyPath)) {
    const existing = fs.readFileSync(keyPath, 'utf8').trim();
    cachedKey = deriveKey(existing);
    return cachedKey;
  }

  const generated = crypto.randomBytes(32).toString('hex');
  // Respect explicit UMASK in Docker/NAS environments (e.g. Unraid/Synology group backups),
  // while keeping strict 0600 on standard bare-metal installs.
  if (process.env.UMASK && process.env.UMASK.trim().length > 0) {
    fs.writeFileSync(keyPath, generated);
  } else {
    fs.writeFileSync(keyPath, generated, { mode: 0o600 });
  }
  cachedKey = deriveKey(generated);
  return cachedKey;
}

export function encryptJson(data: unknown, dataDir: string): string {
  const key = initMasterKey(dataDir);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(data);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

export function decryptJson<T>(payload: string, dataDir: string): T {
  const key = initMasterKey(dataDir);
  const raw = Buffer.from(payload, 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(decrypted) as T;
}
