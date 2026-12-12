import crypto from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import type { AuthStatusDto, AuthUserSummaryDto, UserDto, UserRole } from '@tunesync/shared';
import {
  aiCuratedPlaylists,
  appSettings,
  dailyDiscoveryConfigs,
  dailyDiscoveryRuns,
  decryptJson,
  encryptJson,
  localMusicFolders,
  platformAccounts,
  releaseRadarRuns,
  smartPlaylistRules,
  syncRules,
  users,
  type DbContext,
} from '../db/index.js';
import { DEFAULT_ADMIN_USER, DEFAULT_USER_ID } from './user-context.js';

export const SESSION_COOKIE_NAME = 'tunesync_session';
const SETTINGS_KEY = 'auth_security';
const DEFAULT_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
const REMEMBER_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 min
const RATE_LIMIT_MAX_ATTEMPTS = 8;

interface StoredAuthConfig {
  enabled: boolean;
  passwordHash?: string;
  sessionSecret: string;
  multiUserEnabled?: boolean;
  updatedAt: number;
}

interface SessionPayload {
  v: 1;
  iat: number;
  exp: number;
  jti: string;
  uid?: string;
  role?: UserRole;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPasswordHash(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    const expected = Buffer.from(keyHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function timingSafeStringEquals(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export function buildSessionCookie(token: string, maxAgeSec: number, isHttps: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearSessionCookie(isHttps: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

export class AuthRateLimitError extends Error {
  constructor(
    public readonly retryAfterSec: number,
    message: string,
  ) {
    super(message);
    this.name = 'AuthRateLimitError';
  }
}

export class AuthManager {
  private cachedConfig: StoredAuthConfig | null = null;
  private readonly failedAttemptsByIp = new Map<string, number[]>();
  private readonly envPassword: string | null;

  constructor(
    private readonly ctx: DbContext,
    envPasswordOverride?: string,
  ) {
    const rawEnv =
      envPasswordOverride !== undefined ? envPasswordOverride : process.env.TUNESYNC_PASSWORD;
    const trimmed = rawEnv?.trim() ?? '';
    this.envPassword = trimmed.length > 0 ? trimmed : null;
  }

  private loadConfig(): StoredAuthConfig {
    if (this.cachedConfig) return this.cachedConfig;
    const row = this.ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, SETTINGS_KEY))
      .get();

    if (row) {
      try {
        const parsed = decryptJson<StoredAuthConfig>(row.valueEncrypted, this.ctx.dataDir);
        if (parsed && typeof parsed.sessionSecret === 'string' && parsed.sessionSecret.length >= 32) {
          this.cachedConfig = parsed;
          return parsed;
        }
      } catch {
        // Fall through to initialize clean config
      }
    }

    const fresh: StoredAuthConfig = {
      enabled: false,
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      updatedAt: Date.now(),
    };
    this.saveConfig(fresh);
    return fresh;
  }

  private saveConfig(cfg: StoredAuthConfig): void {
    this.cachedConfig = cfg;
    const encrypted = encryptJson(cfg, this.ctx.dataDir);
    const now = Date.now();
    this.ctx.db
      .insert(appSettings)
      .values({ key: SETTINGS_KEY, valueEncrypted: encrypted, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { valueEncrypted: encrypted, updatedAt: now },
      })
      .run();
  }

  isManagedByEnv(): boolean {
    return this.envPassword !== null;
  }

  isAuthEnabled(): boolean {
    if (this.envPassword !== null) return true;
    const cfg = this.loadConfig();
    return Boolean(cfg.enabled && cfg.passwordHash);
  }

  isMultiUserEnabled(): boolean {
    if (!this.isAuthEnabled()) return false;
    const cfg = this.loadConfig();
    return Boolean(cfg.multiUserEnabled);
  }

  private issueToken(
    ttlSec: number,
    uid = DEFAULT_USER_ID,
    role: UserRole = 'admin',
  ): { token: string; maxAgeSec: number } {
    const cfg = this.loadConfig();
    const nowSec = Math.floor(Date.now() / 1000);
    const payload: SessionPayload = {
      v: 1,
      iat: nowSec,
      exp: nowSec + ttlSec,
      jti: crypto.randomBytes(12).toString('hex'),
      uid,
      role,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', cfg.sessionSecret)
      .update(encoded)
      .digest('base64url');
    return { token: `${encoded}.${sig}`, maxAgeSec: ttlSec };
  }

  private decodeSessionPayload(token: string | null): SessionPayload | null {
    if (!token) return null;
    const dotIdx = token.indexOf('.');
    if (dotIdx <= 0) return null;
    const encoded = token.slice(0, dotIdx);
    const sig = token.slice(dotIdx + 1);
    if (!encoded || !sig) return null;

    const cfg = this.loadConfig();
    const expectedSig = crypto
      .createHmac('sha256', cfg.sessionSecret)
      .update(encoded)
      .digest('base64url');

    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
      if (parsed.v !== 1 || typeof parsed.exp !== 'number') return null;
      if (parsed.exp <= Math.floor(Date.now() / 1000)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  resolveRequestUser(cookieHeader: string | undefined): AuthUserSummaryDto | null {
    if (!this.isAuthEnabled()) {
      return DEFAULT_ADMIN_USER;
    }
    const token = parseCookieValue(cookieHeader, SESSION_COOKIE_NAME);
    const payload = this.decodeSessionPayload(token);
    if (!payload) return null;

    const uid = payload.uid || DEFAULT_USER_ID;
    if (uid === DEFAULT_USER_ID) {
      return DEFAULT_ADMIN_USER;
    }
    if (!this.isMultiUserEnabled()) {
      return null;
    }
    const row = this.ctx.db.select().from(users).where(eq(users.id, uid)).get();
    if (!row || row.disabled) return null;
    return {
      id: row.id,
      username: row.username,
      displayName: row.displayName,
      role: row.role === 'admin' ? 'admin' : 'member',
    };
  }

  verifySessionToken(token: string | null): boolean {
    const payload = this.decodeSessionPayload(token);
    if (!payload) return false;
    const uid = payload.uid || DEFAULT_USER_ID;
    if (uid === DEFAULT_USER_ID) return true;
    if (!this.isMultiUserEnabled()) return false;
    const row = this.ctx.db.select().from(users).where(eq(users.id, uid)).get();
    return Boolean(row && !row.disabled);
  }

  verifyRequestCookie(cookieHeader: string | undefined): boolean {
    return this.resolveRequestUser(cookieHeader) !== null;
  }

  getStatus(cookieHeader: string | undefined): AuthStatusDto {
    const enabled = this.isAuthEnabled();
    const cfg = this.loadConfig();
    const currentUser = this.resolveRequestUser(cookieHeader);
    return {
      enabled,
      authenticated: enabled ? currentUser !== null : true,
      managedByEnv: this.isManagedByEnv(),
      hasPassword: this.isManagedByEnv() || Boolean(cfg.passwordHash),
      multiUserEnabled: this.isMultiUserEnabled(),
      currentUser,
    };
  }

  private checkRateLimit(clientIp: string): void {
    const now = Date.now();
    const attempts = (this.failedAttemptsByIp.get(clientIp) ?? []).filter(
      (ts) => now - ts < RATE_LIMIT_WINDOW_MS,
    );
    if (attempts.length === 0) {
      this.failedAttemptsByIp.delete(clientIp);
      return;
    }
    this.failedAttemptsByIp.set(clientIp, attempts);
    if (attempts.length >= RATE_LIMIT_MAX_ATTEMPTS) {
      const oldest = attempts[0]!;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000));
      const mins = Math.ceil(retryAfterSec / 60);
      throw new AuthRateLimitError(
        retryAfterSec,
        `密码错误次数过多，请等待约 ${mins} 分钟后再试`,
      );
    }
  }

  private recordFailure(clientIp: string): number {
    const now = Date.now();
    const attempts = (this.failedAttemptsByIp.get(clientIp) ?? []).filter(
      (ts) => now - ts < RATE_LIMIT_WINDOW_MS,
    );
    attempts.push(now);
    this.failedAttemptsByIp.set(clientIp, attempts);
    return Math.max(0, RATE_LIMIT_MAX_ATTEMPTS - attempts.length);
  }

  private verifyPasswordInternal(password: string): boolean {
    if (this.envPassword !== null) {
      return timingSafeStringEquals(password, this.envPassword);
    }
    const cfg = this.loadConfig();
    if (!cfg.passwordHash) return false;
    return verifyPasswordHash(password, cfg.passwordHash);
  }

  login(
    password: string,
    clientIp: string,
    rememberMe = true,
    username?: string,
  ): { token: string; maxAgeSec: number } {
    if (!this.isAuthEnabled()) {
      return this.issueToken(rememberMe ? REMEMBER_TTL_SEC : DEFAULT_TTL_SEC);
    }

    this.checkRateLimit(clientIp);
    const ttlSec = rememberMe ? REMEMBER_TTL_SEC : DEFAULT_TTL_SEC;
    const normUser = (username ?? '').trim().toLowerCase();

    // Admin login (default when multi-user is off or username is empty / 'admin')
    if (!this.isMultiUserEnabled() || !normUser || normUser === 'admin') {
      if (!this.verifyPasswordInternal(password)) {
        const remaining = this.recordFailure(clientIp);
        if (remaining === 0) {
          throw new AuthRateLimitError(
            Math.ceil(RATE_LIMIT_WINDOW_MS / 1000),
            '密码错误次数过多，已临时锁定 15 分钟',
          );
        }
        throw new Error(`访问密码错误（15 分钟内还可尝试 ${remaining} 次）`);
      }
      this.failedAttemptsByIp.delete(clientIp);
      return this.issueToken(ttlSec, DEFAULT_USER_ID, 'admin');
    }

    // Household member login
    const member = this.ctx.db.select().from(users).where(eq(users.username, normUser)).get();
    if (!member || member.disabled || !verifyPasswordHash(password, member.passwordHash)) {
      const remaining = this.recordFailure(clientIp);
      if (remaining === 0) {
        throw new AuthRateLimitError(
          Math.ceil(RATE_LIMIT_WINDOW_MS / 1000),
          '密码错误次数过多，已临时锁定 15 分钟',
        );
      }
      if (member?.disabled) {
        throw new Error('该成员账号已被停用，请联系管理员');
      }
      throw new Error(`用户名或密码错误（15 分钟内还可尝试 ${remaining} 次）`);
    }

    this.failedAttemptsByIp.delete(clientIp);
    return this.issueToken(ttlSec, member.id, member.role === 'admin' ? 'admin' : 'member');
  }

  configure(input: {
    action: 'enable' | 'change' | 'disable';
    currentPassword?: string;
    newPassword?: string;
  }): { token?: string; maxAgeSec?: number; message: string } {
    if (this.isManagedByEnv()) {
      throw new Error(
        '当前访问密码由环境变量 TUNESYNC_PASSWORD 强制管理，如需更改或关闭请修改环境变量后重启服务',
      );
    }

    const cfg = this.loadConfig();

    if (input.action === 'enable') {
      if (cfg.enabled && cfg.passwordHash) {
        throw new Error('访问密码已开启，如需更改请使用「修改密码」');
      }
      const nextPwd = input.newPassword?.trim() ?? '';
      if (nextPwd.length < 6) {
        throw new Error('访问密码至少需要 6 位字符');
      }
      this.saveConfig({
        ...cfg,
        enabled: true,
        passwordHash: hashPassword(nextPwd),
        sessionSecret: crypto.randomBytes(32).toString('hex'),
        updatedAt: Date.now(),
      });
      const session = this.issueToken(REMEMBER_TTL_SEC);
      return {
        ...session,
        message: '已开启访问密码保护，当前浏览器已自动保持登录状态',
      };
    }

    if (input.action === 'change') {
      if (!cfg.enabled || !cfg.passwordHash) {
        throw new Error('当前尚未开启访问密码，请直接设置新密码');
      }
      if (!input.currentPassword || !verifyPasswordHash(input.currentPassword, cfg.passwordHash)) {
        throw new Error('当前密码验证失败，请检查后重试');
      }
      const nextPwd = input.newPassword?.trim() ?? '';
      if (nextPwd.length < 6) {
        throw new Error('新密码至少需要 6 位字符');
      }
      this.saveConfig({
        ...cfg,
        enabled: true,
        passwordHash: hashPassword(nextPwd),
        sessionSecret: crypto.randomBytes(32).toString('hex'),
        updatedAt: Date.now(),
      });
      const session = this.issueToken(REMEMBER_TTL_SEC);
      return {
        ...session,
        message: '访问密码已更新，其他已登录设备已自动下线',
      };
    }

    // disable
    if (!cfg.enabled || !cfg.passwordHash) {
      return { message: '访问密码保护当前处于关闭状态' };
    }
    if (!input.currentPassword || !verifyPasswordHash(input.currentPassword, cfg.passwordHash)) {
      throw new Error('当前密码验证失败，无法关闭密码保护');
    }
    this.saveConfig({
      enabled: false,
      passwordHash: undefined,
      multiUserEnabled: false,
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      updatedAt: Date.now(),
    });
    return { message: '已关闭访问密码保护（恢复为局域网/本地免登访问）' };
  }

  setMultiUserEnabled(enabled: boolean): void {
    if (enabled && !this.isAuthEnabled()) {
      throw new Error('请先开启访问密码保护，再启用多用户家庭空间');
    }
    const cfg = this.loadConfig();
    this.saveConfig({
      ...cfg,
      multiUserEnabled: enabled,
      updatedAt: Date.now(),
    });
  }

  private mapUserRow(row: typeof users.$inferSelect): UserDto {
    return {
      id: row.id,
      username: row.username,
      displayName: row.displayName,
      role: row.role === 'admin' ? 'admin' : 'member',
      disabled: Boolean(row.disabled),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  listUsers(): UserDto[] {
    return this.ctx.db
      .select()
      .from(users)
      .orderBy(asc(users.createdAt))
      .all()
      .map((r) => this.mapUserRow(r));
  }

  createUser(input: {
    username: string;
    displayName: string;
    password: string;
    role?: UserRole;
  }): UserDto {
    const username = input.username.trim().toLowerCase();
    if (username === 'admin' || username === DEFAULT_USER_ID) {
      throw new Error('用户名 "admin" 为系统管理员保留，请使用其他用户名');
    }
    const existing = this.ctx.db.select().from(users).where(eq(users.username, username)).get();
    if (existing) {
      throw new Error(`用户名「${username}」已存在`);
    }
    const now = Date.now();
    const id = `usr_${crypto.randomBytes(6).toString('hex')}`;
    const row: typeof users.$inferInsert = {
      id,
      username,
      displayName: input.displayName.trim(),
      role: input.role === 'admin' ? 'admin' : 'member',
      passwordHash: hashPassword(input.password),
      disabled: false,
      createdAt: now,
      updatedAt: now,
    };
    this.ctx.db.insert(users).values(row).run();
    return this.mapUserRow(this.ctx.db.select().from(users).where(eq(users.id, id)).get()!);
  }

  updateUser(
    id: string,
    input: { displayName?: string; password?: string; disabled?: boolean; role?: UserRole },
  ): UserDto {
    const existing = this.ctx.db.select().from(users).where(eq(users.id, id)).get();
    if (!existing) {
      throw new Error('成员不存在');
    }
    const now = Date.now();
    this.ctx.db
      .update(users)
      .set({
        ...(input.displayName !== undefined ? { displayName: input.displayName.trim() } : {}),
        ...(input.password !== undefined ? { passwordHash: hashPassword(input.password) } : {}),
        ...(input.disabled !== undefined ? { disabled: Boolean(input.disabled) } : {}),
        ...(input.role !== undefined ? { role: input.role === 'admin' ? 'admin' : 'member' } : {}),
        updatedAt: now,
      })
      .where(eq(users.id, id))
      .run();
    return this.mapUserRow(this.ctx.db.select().from(users).where(eq(users.id, id)).get()!);
  }

  deleteUser(id: string): void {
    if (id === DEFAULT_USER_ID) {
      throw new Error('无法删除默认管理员账号');
    }
    const existing = this.ctx.db.select().from(users).where(eq(users.id, id)).get();
    if (!existing) {
      throw new Error('成员不存在');
    }
    // Cascade-clean all user-scoped resources cleanly
    this.ctx.db.delete(syncRules).where(eq(syncRules.userId, id)).run();
    this.ctx.db.delete(smartPlaylistRules).where(eq(smartPlaylistRules.userId, id)).run();
    this.ctx.db.delete(platformAccounts).where(eq(platformAccounts.userId, id)).run();
    this.ctx.db.delete(localMusicFolders).where(eq(localMusicFolders.userId, id)).run();
    this.ctx.db.delete(dailyDiscoveryRuns).where(eq(dailyDiscoveryRuns.userId, id)).run();
    this.ctx.db.delete(dailyDiscoveryConfigs).where(eq(dailyDiscoveryConfigs.id, id)).run();
    this.ctx.db.delete(aiCuratedPlaylists).where(eq(aiCuratedPlaylists.userId, id)).run();
    this.ctx.db.delete(releaseRadarRuns).where(eq(releaseRadarRuns.userId, id)).run();
    this.ctx.db
      .delete(appSettings)
      .where(eq(appSettings.key, `release_radar_config:${id}`))
      .run();
    this.ctx.db.delete(users).where(eq(users.id, id)).run();
  }

  changeOwnPassword(userId: string, currentPassword: string, newPassword: string): void {
    if (userId === DEFAULT_USER_ID) {
      this.configure({ action: 'change', currentPassword, newPassword });
      return;
    }
    const row = this.ctx.db.select().from(users).where(eq(users.id, userId)).get();
    if (!row || row.disabled) {
      throw new Error('当前用户不可用');
    }
    if (!verifyPasswordHash(currentPassword, row.passwordHash)) {
      throw new Error('当前密码错误');
    }
    if (newPassword.trim().length < 6) {
      throw new Error('新密码至少需要 6 位字符');
    }
    this.ctx.db
      .update(users)
      .set({ passwordHash: hashPassword(newPassword.trim()), updatedAt: Date.now() })
      .where(eq(users.id, userId))
      .run();
  }

  logoutAllDevices(): void {
    const cfg = this.loadConfig();
    this.saveConfig({
      ...cfg,
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      updatedAt: Date.now(),
    });
  }
}
