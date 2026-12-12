import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, asc, desc, eq } from 'drizzle-orm';
import {
  ConnectBilibiliSchema,
  ConnectDeezerSchema,
  ConnectJellyfinSchema,
  ConnectNavidromeSchema,
  ConnectPlexSchema,
  ConnectQobuzSchema,
  ConnectTidalSchema,
  ConnectYouTubeSchema,
  CreateAppleMusicAccountSchema,
  CreateNetEaseAccountSchema,
  CreatePlaylistSchema,
  CreateQQMusicAccountSchema,
  CreateSpotifyAccountSchema,
  CreateYouTubeMusicAccountSchema,
  ReorderAccountsSchema,
  RetryNotFoundRequestSchema,
  sanitizePlatformCookie,
  UpdateAccountCredentialsSchema,
  UpdateSpotifyWebTokenSchema,
  type CookieSanitizeResult,
  type PlatformAccountDto,
} from '@tunesync/shared';

function toSanitizeSummary(
  res?: CookieSanitizeResult | null,
): PlatformAccountDto['cookieSanitizeSummary'] {
  if (!res || res.bypassed) return undefined;
  return {
    keptKeys: res.keptKeys,
    strippedKeys: res.strippedKeys,
    keptCount: res.keptCount,
    strippedCount: res.strippedCount,
  };
}
import {
  decryptJson,
  encryptJson,
  platformAccounts,
  pruneOrphanedTrackCatalogCache,
  type DbContext,
} from '../db/index.js';
import {
  AdapterRegistry,
  BilibiliAdapter,
  consumeGoogleOAuthState,
  consumeSpotifyPkceState,
  consumeTidalPkceState,
  createGoogleOAuthUrl,
  createSpotifyPkceAuthUrl,
  createTidalPkceAuthUrl,
  exchangeGoogleOAuthCode,
  exchangeSpotifyPkceCode,
  exchangeTidalPkceCode,
  loginQobuzWithPassword,
  normalizeJellyfinServerUrl,
  normalizeNavidromeServerUrl,
  normalizePlexServerUrl,
  parseBilibiliCurlOrCookie,
  parseSpotifyPathfinderCurl,
  parseYouTubeCurlOrCookie,
  parseYouTubeMusicCurlOrCookie,
  SpotifyAdapter,
  type AccountContext,
  type AppleMusicCredentials,
  type BilibiliCredentials,
  type DeezerCredentials,
  type JellyfinCredentials,
  type NavidromeCredentials,
  type NetEaseCredentials,
  type PlatformCredentials,
  type PlexCredentials,
  type YouTubeOAuthAccountCreds,
  type QobuzCredentials,
  type QQMusicCredentials,
  type SpotifyCredentials,
  type TidalCredentials,
  type YouTubeCredentials,
  type YouTubeMusicCredentials,
} from '../adapters/index.js';
import type { SyncService } from '../core/sync-engine.js';
import { runMaybeAsync } from '../core/async-jobs.js';
import { getCurrentUserId } from '../core/user-context.js';

function toAccountDto(
  row: typeof platformAccounts.$inferSelect,
  dataDir: string,
): PlatformAccountDto {
  let hasWebSearchToken: boolean | undefined;
  let serverUrl: string | null | undefined;
  if (row.platform === 'spotify') {
    try {
      const creds = decryptJson<SpotifyCredentials>(row.credentialsEncrypted, dataDir);
      hasWebSearchToken = Boolean(creds.webSearchConfig);
    } catch {
      hasWebSearchToken = false;
    }
  } else if (
    row.platform === 'navidrome' ||
    row.platform === 'jellyfin' ||
    row.platform === 'plex'
  ) {
    try {
      const creds = decryptJson<{ serverUrl?: string }>(row.credentialsEncrypted, dataDir);
      serverUrl = creds.serverUrl ?? null;
    } catch {
      serverUrl = null;
    }
  }
  return {
    id: row.id,
    platform: row.platform as PlatformAccountDto['platform'],
    displayName: row.displayName,
    storefront: row.storefront,
    authMode: row.authMode,
    serverUrl,
    hasWebSearchToken,
    healthStatus: row.healthStatus as PlatformAccountDto['healthStatus'],
    healthMessage: row.healthMessage,
    lastCheckedAt: row.lastCheckedAt,
    sortOrder: row.sortOrder ?? 0,
    createdAt: row.createdAt,
  };
}

export function registerAccountRoutes(
  app: FastifyInstance,
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
  defaultRedirectUri: string,
): void {
  app.get('/api/accounts', async () => {
    const rows = ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.userId, getCurrentUserId()))
      .orderBy(asc(platformAccounts.sortOrder), desc(platformAccounts.createdAt))
      .all();
    return rows.map((r) => toAccountDto(r, ctx.dataDir));
  });

  app.put('/api/accounts/reorder', async (req, reply) => {
    const parsed = ReorderAccountsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const uid = getCurrentUserId();
    const existing = ctx.db
      .select({ id: platformAccounts.id })
      .from(platformAccounts)
      .where(eq(platformAccounts.userId, uid))
      .orderBy(asc(platformAccounts.sortOrder), desc(platformAccounts.createdAt))
      .all();
    const existingSet = new Set(existing.map((a) => a.id));
    const orderedIds: string[] = [];
    const seen = new Set<string>();
    for (const id of parsed.data.accountIds) {
      if (existingSet.has(id) && !seen.has(id)) {
        seen.add(id);
        orderedIds.push(id);
      }
    }
    for (const a of existing) {
      if (!seen.has(a.id)) {
        seen.add(a.id);
        orderedIds.push(a.id);
      }
    }
    const stmt = ctx.sqlite.prepare(
      'UPDATE platform_accounts SET sort_order = ? WHERE id = ? AND user_id = ?',
    );
    const tx = ctx.sqlite.transaction((ids: string[]) => {
      ids.forEach((accId, idx) => {
        stmt.run(idx, accId, uid);
      });
    });
    tx(orderedIds);
    return { ok: true, accountIds: orderedIds };
  });

  app.post('/api/accounts/qqmusic', async (req, reply) => {
    const parsed = CreateQQMusicAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const { displayName, mode, cookie, uin } = parsed.data;
    const sanitizeRes =
      mode === 'cookie' && cookie?.trim() ? sanitizePlatformCookie('qqmusic', cookie) : null;
    const creds: QQMusicCredentials = {
      mode,
      cookie: sanitizeRes ? sanitizeRes.sanitizedCookie : cookie?.trim(),
      uin: uin?.trim(),
    };
    const id = crypto.randomUUID();
    const now = Date.now();

    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'qqmusic',
        displayName,
        storefront: 'cn',
        authMode: mode,
        credentialsEncrypted: encryptJson(creds, ctx.dataDir),
        healthStatus: 'UNVERIFIED',
        createdAt: now,
      })
      .run();

    const accountCtx = syncService.loadAccountContext(id);
    const health = await adapters.get('qqmusic').checkAuthHealth(accountCtx);
    ctx.db
      .update(platformAccounts)
      .set({
        healthStatus: health.status,
        healthMessage: health.message,
        lastCheckedAt: Date.now(),
      })
      .where(eq(platformAccounts.id, id))
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send({
      ...toAccountDto(saved, ctx.dataDir),
      ...(sanitizeRes ? { cookieSanitizeSummary: toSanitizeSummary(sanitizeRes) } : {}),
    });
  });

  app.post('/api/accounts/netease', async (req, reply) => {
    const parsed = CreateNetEaseAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const { displayName, mode, cookie, userId } = parsed.data;
    const sanitizeRes =
      mode === 'cookie' && cookie?.trim() ? sanitizePlatformCookie('netease', cookie) : null;
    const creds: NetEaseCredentials = {
      mode,
      cookie: sanitizeRes ? sanitizeRes.sanitizedCookie : cookie?.trim(),
      userId: userId?.trim(),
    };
    const id = crypto.randomUUID();
    const now = Date.now();

    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'netease',
        displayName,
        storefront: 'cn',
        authMode: mode,
        credentialsEncrypted: encryptJson(creds, ctx.dataDir),
        healthStatus: 'UNVERIFIED',
        createdAt: now,
      })
      .run();

    const accountCtx = syncService.loadAccountContext(id);
    const health = await adapters.get('netease').checkAuthHealth(accountCtx);
    ctx.db
      .update(platformAccounts)
      .set({
        healthStatus: health.status,
        healthMessage: health.message,
        storefront: health.storefront ?? 'cn',
        lastCheckedAt: Date.now(),
      })
      .where(eq(platformAccounts.id, id))
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send({
      ...toAccountDto(saved, ctx.dataDir),
      ...(sanitizeRes ? { cookieSanitizeSummary: toSanitizeSummary(sanitizeRes) } : {}),
    });
  });

  app.post('/api/accounts/youtubemusic', async (req, reply) => {
    const parsed = CreateYouTubeMusicAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const {
      displayName,
      mode,
      cookieOrCurl,
      authUser,
      clientId,
      clientSecret,
      redirectUri,
      region,
      language,
    } = parsed.data;
    const normalizedRegion = (region || 'US').toUpperCase();

    let creds: YouTubeMusicCredentials;
    let sanitizeRes: CookieSanitizeResult | null = null;
    const defaultYtRedirect =
      process.env.YOUTUBE_REDIRECT_URI ||
      defaultRedirectUri.replace('/api/auth/spotify/callback', '/api/auth/youtube/callback');
    const effectiveRedirect = redirectUri?.trim() || defaultYtRedirect;

    if (mode === 'oauth') {
      if (!clientId?.trim()) {
        return reply.code(400).send({ error: 'OAuth 2.0 模式下请填写 Google Cloud OAuth Client ID' });
      }
      creds = {
        mode: 'oauth',
        clientId: clientId.trim(),
        clientSecret: clientSecret?.trim() || undefined,
        redirectUri: effectiveRedirect,
        region: normalizedRegion,
        language: language || 'zh-CN',
      };
    } else if (mode === 'cookie') {
      try {
        const extracted = parseYouTubeMusicCurlOrCookie(cookieOrCurl ?? '');
        sanitizeRes = sanitizePlatformCookie('youtube_music', extracted.cookie);
        creds = {
          mode: 'cookie',
          cookie: sanitizeRes.sanitizedCookie,
          authUser: authUser?.trim() || extracted.authUser || '0',
          visitorId: extracted.visitorId,
          pageId: extracted.pageId,
          region: normalizedRegion,
          language: language || 'zh-CN',
        };
      } catch (err) {
        return reply
          .code(400)
          .send({ error: err instanceof Error ? err.message : String(err) });
      }
    } else {
      creds = {
        mode: 'public_only',
        region: normalizedRegion,
        language: language || 'zh-CN',
      };
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'youtube_music',
        displayName,
        storefront: normalizedRegion,
        authMode: mode,
        credentialsEncrypted: encryptJson(creds, ctx.dataDir),
        healthStatus: 'UNVERIFIED',
        createdAt: now,
      })
      .run();

    if (mode === 'oauth') {
      const { authUrl } = createGoogleOAuthUrl(
        id,
        'youtube_music',
        clientId!.trim(),
        effectiveRedirect,
      );
      const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
      return reply.code(201).send({
        account: toAccountDto(saved, ctx.dataDir),
        accountId: id,
        authUrl,
      });
    }

    const accountCtx = syncService.loadAccountContext(id);
    const health = await adapters.get('youtube_music').checkAuthHealth(accountCtx);
    ctx.db
      .update(platformAccounts)
      .set({
        healthStatus: health.status,
        healthMessage: health.message,
        storefront: health.storefront ?? normalizedRegion,
        lastCheckedAt: Date.now(),
      })
      .where(eq(platformAccounts.id, id))
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send({
      ...toAccountDto(saved, ctx.dataDir),
      ...(sanitizeRes ? { cookieSanitizeSummary: toSanitizeSummary(sanitizeRes) } : {}),
    });
  });

  app.post('/api/accounts/applemusic', async (req, reply) => {
    const parsed = CreateAppleMusicAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const { displayName, authMode, developerToken, mediaUserToken, storefront, preferredLocale } =
      parsed.data;
    const creds: AppleMusicCredentials = {
      authMode,
      developerToken: developerToken.replace(/^Bearer\s+/i, '').trim(),
      mediaUserToken: mediaUserToken.trim(),
      storefront: storefront.toLowerCase(),
      preferredLocale,
    };

    const id = crypto.randomUUID();
    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'apple_music',
        displayName,
        storefront: creds.storefront,
        authMode,
        credentialsEncrypted: encryptJson(creds, ctx.dataDir),
        healthStatus: 'UNVERIFIED',
        createdAt: now,
      })
      .run();

    const accountCtx = syncService.loadAccountContext(id);
    const health = await adapters.get('apple_music').checkAuthHealth(accountCtx);
    ctx.db
      .update(platformAccounts)
      .set({
        healthStatus: health.status,
        healthMessage: health.message,
        storefront: health.storefront ?? creds.storefront,
        lastCheckedAt: Date.now(),
      })
      .where(eq(platformAccounts.id, id))
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send(toAccountDto(saved, ctx.dataDir));
  });

  app.post('/api/accounts/spotify', async (req, reply) => {
    const parsed = CreateSpotifyAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const { displayName, clientId, redirectUri, webSearchToken } = parsed.data;
    const effectiveRedirect = redirectUri?.trim() || defaultRedirectUri;
    let webSearchConfig: SpotifyCredentials['webSearchConfig'];
    if (webSearchToken?.trim()) {
      const parsedCurl = parseSpotifyPathfinderCurl(webSearchToken);
      if (!parsedCurl.ok) {
        return reply.code(400).send({ error: parsedCurl.error });
      }
      webSearchConfig = parsedCurl.config;
    }
    const creds: SpotifyCredentials = {
      clientId: clientId.trim(),
      redirectUri: effectiveRedirect,
      webSearchConfig,
    };

    const id = crypto.randomUUID();
    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'spotify',
        displayName,
        storefront: null,
        authMode: 'pkce',
        credentialsEncrypted: encryptJson(creds, ctx.dataDir),
        healthStatus: 'EXPIRED',
        healthMessage: '已创建，请点击按钮完成 Spotify PKCE 授权',
        createdAt: now,
      })
      .run();

    const { authUrl } = createSpotifyPkceAuthUrl(id, creds.clientId, effectiveRedirect);
    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send({ account: toAccountDto(saved, ctx.dataDir), authUrl });
  });

  app.post('/api/accounts/navidrome/connect', async (req, reply) => {
    const parsed = ConnectNavidromeSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || 'Navidrome 连接参数无效',
        details: parsed.error.flatten(),
      });
    }

    const serverUrl = normalizeNavidromeServerUrl(parsed.data.serverUrl);
    const displayName = parsed.data.displayName?.trim() || '我的 Navidrome';
    const authMode = parsed.data.useLegacyAuth ? 'legacy' : 'subsonic_token';
    const creds: NavidromeCredentials = {
      serverUrl,
      username: parsed.data.username.trim(),
      password: parsed.data.password,
      useLegacyAuth: Boolean(parsed.data.useLegacyAuth),
    };

    const id = crypto.randomUUID();
    const tempCtx: AccountContext<PlatformCredentials> = {
      id,
      platform: 'navidrome',
      displayName,
      storefront: null,
      authMode,
      credentials: creds,
    };

    const health = await adapters.get('navidrome').checkAuthHealth(tempCtx);
    if (health.status !== 'ACTIVE') {
      return reply.code(400).send({ error: health.message });
    }

    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'navidrome',
        displayName,
        storefront: null,
        authMode,
        credentialsEncrypted: encryptJson(creds, ctx.dataDir),
        healthStatus: health.status,
        healthMessage: health.message,
        lastCheckedAt: now,
        createdAt: now,
      })
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send(toAccountDto(saved, ctx.dataDir));
  });

  app.post('/api/accounts/jellyfin/connect', async (req, reply) => {
    const parsed = ConnectJellyfinSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || 'Jellyfin 连接参数无效',
        details: parsed.error.flatten(),
      });
    }

    const serverUrl = normalizeJellyfinServerUrl(parsed.data.serverUrl);
    const hasApiKey = Boolean(parsed.data.apiKey?.trim());
    const authMode = hasApiKey ? 'api_key' : 'user_password';
    const displayName = parsed.data.displayName?.trim() || '我的 Jellyfin';

    let effectiveCreds: JellyfinCredentials = {
      serverUrl,
      apiKey: parsed.data.apiKey?.trim() || undefined,
      userId: parsed.data.userId?.trim() || undefined,
      username: parsed.data.username?.trim() || undefined,
      password: parsed.data.password || undefined,
    };

    const id = crypto.randomUUID();
    const tempCtx: AccountContext<PlatformCredentials> = {
      id,
      platform: 'jellyfin',
      displayName,
      storefront: null,
      authMode,
      credentials: effectiveCreds,
      onCredentialsUpdated: async (updated) => {
        const jf = updated as JellyfinCredentials;
        effectiveCreds = {
          serverUrl: jf.serverUrl,
          apiKey: jf.apiKey,
          userId: jf.userId,
          username: jf.username,
        };
      },
    };

    const health = await adapters.get('jellyfin').checkAuthHealth(tempCtx);
    if (health.status !== 'ACTIVE') {
      return reply.code(400).send({ error: health.message });
    }

    // Do not retain raw password once an API key / AccessToken has been resolved
    const credsToSave: JellyfinCredentials = effectiveCreds.apiKey
      ? {
          serverUrl: effectiveCreds.serverUrl,
          apiKey: effectiveCreds.apiKey,
          userId: effectiveCreds.userId,
          username: effectiveCreds.username,
        }
      : effectiveCreds;

    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'jellyfin',
        displayName,
        storefront: null,
        authMode,
        credentialsEncrypted: encryptJson(credsToSave, ctx.dataDir),
        healthStatus: health.status,
        healthMessage: health.message,
        lastCheckedAt: now,
        createdAt: now,
      })
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send(toAccountDto(saved, ctx.dataDir));
  });

  app.post('/api/accounts/plex/connect', async (req, reply) => {
    const parsed = ConnectPlexSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || 'Plex 连接参数无效',
        details: parsed.error.flatten(),
      });
    }

    const serverUrl = normalizePlexServerUrl(parsed.data.serverUrl);
    const displayName = parsed.data.displayName?.trim() || '我的 Plex';
    const creds: PlexCredentials = {
      serverUrl,
      token: parsed.data.token.trim(),
      musicSectionId: parsed.data.musicSectionId?.trim() || undefined,
    };

    const id = crypto.randomUUID();
    const tempCtx: AccountContext<PlatformCredentials> = {
      id,
      platform: 'plex',
      displayName,
      storefront: null,
      authMode: 'plex_token',
      credentials: creds,
    };

    const health = await adapters.get('plex').checkAuthHealth(tempCtx);
    if (health.status !== 'ACTIVE') {
      return reply.code(400).send({ error: health.message });
    }

    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'plex',
        displayName,
        storefront: null,
        authMode: 'plex_token',
        credentialsEncrypted: encryptJson(creds, ctx.dataDir),
        healthStatus: health.status,
        healthMessage: health.message,
        lastCheckedAt: now,
        createdAt: now,
      })
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send(toAccountDto(saved, ctx.dataDir));
  });

  app.post('/api/accounts/tidal/connect', async (req, reply) => {
    const parsed = ConnectTidalSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || 'Tidal 连接参数无效',
        details: parsed.error.flatten(),
      });
    }

    const { mode, accessToken, refreshToken, clientId, redirectUri, countryCode, userId } =
      parsed.data;
    const displayName = parsed.data.displayName?.trim() || '我的 Tidal';
    const normalizedCountry = countryCode?.trim().toUpperCase() || undefined;
    const defaultTidalRedirect =
      process.env.TIDAL_REDIRECT_URI ||
      defaultRedirectUri.replace('/api/auth/spotify/callback', '/api/auth/tidal/callback');

    if (mode === 'oauth') {
      const effectiveRedirect = redirectUri?.trim() || defaultTidalRedirect;
      const creds: TidalCredentials = {
        mode: 'oauth',
        clientId: clientId!.trim(),
        redirectUri: effectiveRedirect,
        ...(normalizedCountry ? { countryCode: normalizedCountry } : {}),
        ...(userId?.trim() ? { userId: userId.trim() } : {}),
      };
      const id = crypto.randomUUID();
      const now = Date.now();
      ctx.db
        .insert(platformAccounts)
        .values({
          id,
          userId: getCurrentUserId(),
          platform: 'tidal',
          displayName,
          storefront: normalizedCountry ?? null,
          authMode: 'oauth',
          credentialsEncrypted: encryptJson(creds, ctx.dataDir),
          healthStatus: 'EXPIRED',
          healthMessage: '已创建，请点击按钮完成 Tidal OAuth PKCE 授权',
          createdAt: now,
        })
        .run();

      const { authUrl } = createTidalPkceAuthUrl(id, creds.clientId!, effectiveRedirect);
      const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
      return reply.code(201).send({
        account: toAccountDto(saved, ctx.dataDir),
        accountId: id,
        authUrl,
      });
    }

    let effectiveCreds: TidalCredentials = {
      mode: 'token',
      accessToken: accessToken!.replace(/^Bearer\s+/i, '').trim(),
      refreshToken: refreshToken?.trim() || undefined,
      clientId: clientId?.trim() || undefined,
      countryCode: normalizedCountry,
      userId: userId?.trim() || undefined,
    };

    const id = crypto.randomUUID();
    const tempCtx: AccountContext<PlatformCredentials> = {
      id,
      platform: 'tidal',
      displayName,
      storefront: normalizedCountry ?? null,
      authMode: 'token',
      credentials: effectiveCreds,
      onCredentialsUpdated: async (updated) => {
        effectiveCreds = updated as TidalCredentials;
      },
    };

    const health = await adapters.get('tidal').checkAuthHealth(tempCtx);
    if (health.status !== 'ACTIVE') {
      return reply.code(400).send({ error: health.message });
    }

    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'tidal',
        displayName,
        storefront: health.storefront ?? effectiveCreds.countryCode ?? null,
        authMode: 'token',
        credentialsEncrypted: encryptJson(effectiveCreds, ctx.dataDir),
        healthStatus: health.status,
        healthMessage: health.message,
        lastCheckedAt: now,
        createdAt: now,
      })
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send(toAccountDto(saved, ctx.dataDir));
  });

  app.post('/api/accounts/deezer/connect', async (req, reply) => {
    const parsed = ConnectDeezerSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || 'Deezer 连接参数无效',
        details: parsed.error.flatten(),
      });
    }

    const { mode, arl, accessToken } = parsed.data;
    const displayName =
      parsed.data.displayName?.trim() || (mode === 'public_only' ? '我的 Deezer (公开模式)' : '我的 Deezer');

    let effectiveCreds: DeezerCredentials =
      mode === 'public_only'
        ? { mode: 'public_only' }
        : mode === 'arl'
          ? { mode: 'arl', arl: arl!.trim() }
          : { mode: 'token', accessToken: accessToken!.trim() };

    const id = crypto.randomUUID();
    const tempCtx: AccountContext<PlatformCredentials> = {
      id,
      platform: 'deezer',
      displayName,
      storefront: null,
      authMode: mode,
      credentials: effectiveCreds,
      onCredentialsUpdated: async (updated) => {
        effectiveCreds = updated as DeezerCredentials;
      },
    };

    const health = await adapters.get('deezer').checkAuthHealth(tempCtx);
    if (health.status !== 'ACTIVE') {
      return reply.code(400).send({ error: health.message });
    }

    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'deezer',
        displayName,
        storefront: health.storefront ?? null,
        authMode: mode,
        credentialsEncrypted: encryptJson(effectiveCreds, ctx.dataDir),
        healthStatus: health.status,
        healthMessage: health.message,
        lastCheckedAt: now,
        createdAt: now,
      })
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send(toAccountDto(saved, ctx.dataDir));
  });

  app.post('/api/accounts/qobuz/connect', async (req, reply) => {
    const parsed = ConnectQobuzSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || 'Qobuz 连接参数无效',
        details: parsed.error.flatten(),
      });
    }

    const { mode, appId, userAuthToken, email, password } = parsed.data;
    const cleanAppId = appId.trim();
    let effectiveToken = userAuthToken?.trim() || '';
    let resolvedUserId: string | undefined;
    let resolvedLabel: string | undefined;

    if (mode === 'login') {
      try {
        const loginRes = await loginQobuzWithPassword(cleanAppId, email!.trim(), password!);
        effectiveToken = loginRes.userAuthToken;
        resolvedUserId = loginRes.userId;
        resolvedLabel = loginRes.displayName;
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const displayName = parsed.data.displayName?.trim() || '我的 Qobuz';

    // Never store plaintext password after exchanging for userAuthToken
    let effectiveCreds: QobuzCredentials = {
      mode,
      appId: cleanAppId,
      userAuthToken: effectiveToken,
      ...(resolvedUserId ? { userId: resolvedUserId } : {}),
      ...(email?.trim() ? { email: email.trim() } : {}),
    };

    const id = crypto.randomUUID();
    const tempCtx: AccountContext<PlatformCredentials> = {
      id,
      platform: 'qobuz',
      displayName,
      storefront: null,
      authMode: mode,
      credentials: effectiveCreds,
      onCredentialsUpdated: async (updated) => {
        const qb = updated as QobuzCredentials;
        effectiveCreds = {
          mode: qb.mode,
          appId: qb.appId,
          userAuthToken: qb.userAuthToken,
          userId: qb.userId,
          email: qb.email,
        };
      },
    };

    const health = await adapters.get('qobuz').checkAuthHealth(tempCtx);
    if (health.status !== 'ACTIVE') {
      return reply.code(400).send({ error: health.message });
    }

    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'qobuz',
        displayName,
        storefront: null,
        authMode: mode,
        credentialsEncrypted: encryptJson(effectiveCreds, ctx.dataDir),
        healthStatus: health.status,
        healthMessage: health.message,
        lastCheckedAt: now,
        createdAt: now,
      })
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send(toAccountDto(saved, ctx.dataDir));
  });

  const handleUpdateAccountCredentials = async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const parsed = UpdateAccountCredentialsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    const row = ctx.db
      .select()
      .from(platformAccounts)
      .where(and(eq(platformAccounts.id, id), eq(platformAccounts.userId, getCurrentUserId())))
      .get();
    if (!row) {
      return reply.code(404).send({ error: '平台账号不存在' });
    }

    const body = parsed.data;
    const nextDisplayName = body.displayName?.trim() || row.displayName;
    let nextAuthMode = row.authMode;
    let nextStorefront = row.storefront;
    let nextCreds: unknown;
    let sanitizeRes: CookieSanitizeResult | null = null;

    try {
      if (row.platform === 'qqmusic') {
        const cur = decryptJson<QQMusicCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const mode: QQMusicCredentials['mode'] =
          body.mode === 'public_only' || body.mode === 'cookie'
            ? body.mode
            : cur.mode ?? 'public_only';
        if (body.cookie?.trim()) {
          sanitizeRes = sanitizePlatformCookie('qqmusic', body.cookie);
        }
        const cookie = sanitizeRes ? sanitizeRes.sanitizedCookie : cur.cookie;
        if (mode === 'cookie' && !cookie) {
          return reply.code(400).send({ error: 'Cookie 模式下请填写有效的 QQ 音乐 Cookie' });
        }
        const uin = body.uin !== undefined ? body.uin.trim() || undefined : cur.uin;
        nextAuthMode = mode;
        nextCreds =
          mode === 'public_only'
            ? ({ mode: 'public_only' } satisfies QQMusicCredentials)
            : ({ mode: 'cookie', cookie, uin } satisfies QQMusicCredentials);
      } else if (row.platform === 'netease') {
        const cur = decryptJson<NetEaseCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const mode: NetEaseCredentials['mode'] =
          body.mode === 'public_only' || body.mode === 'cookie'
            ? body.mode
            : cur.mode ?? 'public_only';
        if (body.cookie?.trim()) {
          sanitizeRes = sanitizePlatformCookie('netease', body.cookie);
        }
        const cookie = sanitizeRes ? sanitizeRes.sanitizedCookie : cur.cookie;
        if (mode === 'cookie' && !cookie) {
          return reply.code(400).send({ error: 'Cookie 模式下请填写有效的网易云音乐 Cookie' });
        }
        const userId = body.userId !== undefined ? body.userId.trim() || undefined : cur.userId;
        nextAuthMode = mode;
        nextCreds =
          mode === 'public_only'
            ? ({ mode: 'public_only' } satisfies NetEaseCredentials)
            : ({ mode: 'cookie', cookie, userId } satisfies NetEaseCredentials);
      } else if (row.platform === 'youtube_music') {
        const cur = decryptJson<YouTubeMusicCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const mode: YouTubeMusicCredentials['mode'] =
          body.mode === 'public_only' || body.mode === 'cookie' || body.mode === 'oauth'
            ? body.mode
            : cur.mode ?? 'public_only';
        const region = (body.region?.trim() || cur.region || row.storefront || 'US').toUpperCase();
        const language = body.language?.trim() || cur.language || 'zh-CN';
        nextAuthMode = mode;
        nextStorefront = region;

        if (mode === 'oauth') {
          const clientId = body.clientId?.trim() || cur.clientId;
          if (!clientId) {
            return reply.code(400).send({ error: 'OAuth 2.0 模式下请填写 Google Cloud OAuth Client ID' });
          }
          const clientSecret =
            body.clientSecret !== undefined
              ? body.clientSecret.trim() || undefined
              : cur.clientSecret;
          const defaultYtRedirect =
            process.env.YOUTUBE_REDIRECT_URI ||
            defaultRedirectUri.replace('/api/auth/spotify/callback', '/api/auth/youtube/callback');
          const redirectUri = body.redirectUri?.trim() || cur.redirectUri || defaultYtRedirect;
          const clientChanged = Boolean(cur.clientId && cur.clientId !== clientId);
          nextCreds = {
            mode: 'oauth',
            clientId,
            clientSecret,
            redirectUri,
            accessToken: clientChanged ? undefined : cur.accessToken,
            refreshToken: clientChanged ? undefined : cur.refreshToken,
            expiresAt: clientChanged ? undefined : cur.expiresAt,
            channelTitle: clientChanged ? undefined : cur.channelTitle,
            region,
            language,
          } satisfies YouTubeMusicCredentials;
        } else if (mode === 'cookie') {
          if (body.cookieOrCurl?.trim()) {
            const extracted = parseYouTubeMusicCurlOrCookie(body.cookieOrCurl);
            sanitizeRes = sanitizePlatformCookie('youtube_music', extracted.cookie);
            nextCreds = {
              mode: 'cookie',
              cookie: sanitizeRes.sanitizedCookie,
              authUser: body.authUser?.trim() || extracted.authUser || '0',
              visitorId: extracted.visitorId,
              pageId: extracted.pageId,
              region,
              language,
            } satisfies YouTubeMusicCredentials;
          } else {
            if (!cur.cookie) {
              return reply
                .code(400)
                .send({ error: 'Cookie 模式下请粘贴来自 music.youtube.com 的 Cookie 或 Copy as cURL' });
            }
            nextCreds = {
              ...cur,
              mode: 'cookie',
              authUser: body.authUser !== undefined ? body.authUser.trim() || '0' : cur.authUser || '0',
              region,
              language,
            } satisfies YouTubeMusicCredentials;
          }
        } else {
          nextCreds = {
            mode: 'public_only',
            region,
            language,
          } satisfies YouTubeMusicCredentials;
        }
      } else if (row.platform === 'apple_music') {
        const cur = decryptJson<AppleMusicCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const developerToken = body.developerToken?.trim()
          ? body.developerToken.replace(/^Bearer\s+/i, '').trim()
          : cur.developerToken;
        const mediaUserToken = body.mediaUserToken?.trim()
          ? body.mediaUserToken.trim()
          : cur.mediaUserToken;
        if (!developerToken || !mediaUserToken) {
          return reply
            .code(400)
            .send({ error: '请填写完整的 Authorization Bearer Token 与 Media-User-Token' });
        }
        const storefront = (body.storefront?.trim() || cur.storefront || row.storefront || 'cn').toLowerCase();
        const preferredLocale = body.preferredLocale?.trim() || cur.preferredLocale || 'zh-Hans-CN';
        nextStorefront = storefront;
        nextCreds = {
          ...cur,
          developerToken,
          mediaUserToken,
          storefront,
          preferredLocale,
        } satisfies AppleMusicCredentials;
      } else if (row.platform === 'spotify') {
        const cur = decryptJson<SpotifyCredentials>(row.credentialsEncrypted, ctx.dataDir);
        nextCreds = {
          ...cur,
          clientId: body.clientId?.trim() || cur.clientId,
          redirectUri: body.redirectUri?.trim() || cur.redirectUri,
        } satisfies SpotifyCredentials;
      } else if (row.platform === 'navidrome') {
        const cur = decryptJson<NavidromeCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const serverUrl = body.serverUrl?.trim()
          ? normalizeNavidromeServerUrl(body.serverUrl)
          : cur.serverUrl;
        const username = body.username?.trim() || cur.username;
        const password = body.password && body.password.length > 0 ? body.password : cur.password;
        const useLegacyAuth = body.useLegacyAuth ?? cur.useLegacyAuth ?? false;
        if (!serverUrl || !username || !password) {
          return reply.code(400).send({ error: '请填写完整的 Navidrome 服务器地址、用户名与密码' });
        }
        nextAuthMode = useLegacyAuth ? 'legacy' : 'subsonic_token';
        nextCreds = {
          serverUrl,
          username,
          password,
          useLegacyAuth,
        } satisfies NavidromeCredentials;
      } else if (row.platform === 'jellyfin') {
        const cur = decryptJson<JellyfinCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const serverUrl = body.serverUrl?.trim()
          ? normalizeJellyfinServerUrl(body.serverUrl)
          : cur.serverUrl;
        const serverUrlChanged =
          normalizeJellyfinServerUrl(serverUrl ?? '') !==
          normalizeJellyfinServerUrl(cur.serverUrl ?? '');
        const userId =
          body.userId !== undefined
            ? body.userId.trim() || undefined
            : serverUrlChanged
              ? undefined
              : cur.userId;
        const username =
          body.username !== undefined ? body.username.trim() || undefined : cur.username;

        if (!serverUrl) {
          return reply.code(400).send({ error: '请填写有效的 Jellyfin 服务器地址' });
        }

        if (body.apiKey?.trim()) {
          nextAuthMode = 'api_key';
          nextCreds = {
            serverUrl,
            apiKey: body.apiKey.trim(),
            userId,
            username,
          } satisfies JellyfinCredentials;
        } else if (username && body.password && body.password.length > 0) {
          nextAuthMode = 'user_password';
          nextCreds = {
            serverUrl,
            username,
            password: body.password,
            userId,
          } satisfies JellyfinCredentials;
        } else {
          const preservedApiKey = cur.apiKey?.trim();
          const preservedPassword = cur.password;
          if (!preservedApiKey && !(username && preservedPassword)) {
            return reply.code(400).send({ error: '请填写 Jellyfin API Key，或同时填写用户名与密码' });
          }
          const { password: curPassword, ...curWithoutPassword } = cur;
          nextCreds = {
            ...curWithoutPassword,
            ...(preservedApiKey ? {} : { password: curPassword }),
            serverUrl,
            userId,
            username,
          } satisfies JellyfinCredentials;
        }
      } else if (row.platform === 'plex') {
        const cur = decryptJson<PlexCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const serverUrl = body.serverUrl?.trim()
          ? normalizePlexServerUrl(body.serverUrl)
          : cur.serverUrl;
        const serverUrlChanged =
          normalizePlexServerUrl(serverUrl ?? '') !== normalizePlexServerUrl(cur.serverUrl ?? '');
        const token = body.token?.trim() ? body.token.trim() : cur.token;
        const musicSectionId =
          body.musicSectionId !== undefined
            ? body.musicSectionId.trim() || undefined
            : cur.musicSectionId;
        if (!serverUrl || !token) {
          return reply.code(400).send({ error: '请填写完整的 Plex 服务器地址与 X-Plex-Token' });
        }
        nextAuthMode = 'plex_token';
        nextCreds = {
          ...cur,
          serverUrl,
          token,
          musicSectionId,
          machineIdentifier: serverUrlChanged ? undefined : cur.machineIdentifier,
        } satisfies PlexCredentials;
      } else if (row.platform === 'tidal') {
        const cur = decryptJson<TidalCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const mode: TidalCredentials['mode'] =
          body.mode === 'token' || body.mode === 'oauth' ? body.mode : cur.mode ?? 'token';
        const accessToken = body.accessToken?.trim()
          ? body.accessToken.replace(/^Bearer\s+/i, '').trim()
          : cur.accessToken;
        const refreshToken = body.refreshToken?.trim()
          ? body.refreshToken.trim()
          : cur.refreshToken;
        const clientId = body.clientId?.trim() ? body.clientId.trim() : cur.clientId;
        const redirectUri = body.redirectUri?.trim() ? body.redirectUri.trim() : cur.redirectUri;
        const countryCode = body.countryCode?.trim()
          ? body.countryCode.trim().toUpperCase()
          : cur.countryCode;
        const userId = body.userId !== undefined ? body.userId.trim() || undefined : cur.userId;

        if (mode === 'token' && !accessToken && !refreshToken) {
          return reply.code(400).send({ error: 'Token 模式下请填写有效的 Tidal Access Token' });
        }
        if (mode === 'oauth' && !clientId) {
          return reply.code(400).send({ error: 'OAuth 模式下请填写有效的 Tidal Client ID' });
        }

        nextAuthMode = mode;
        if (countryCode) {
          nextStorefront = countryCode;
        }
        nextCreds = {
          ...cur,
          mode,
          accessToken,
          refreshToken,
          clientId,
          redirectUri,
          countryCode,
          userId,
        } satisfies TidalCredentials;
      } else if (row.platform === 'deezer') {
        const cur = decryptJson<DeezerCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const mode: DeezerCredentials['mode'] =
          body.mode === 'arl' || body.mode === 'token' || body.mode === 'public_only'
            ? body.mode
            : cur.mode ?? 'arl';
        nextAuthMode = mode;
        if (mode === 'public_only') {
          nextCreds = { mode: 'public_only' } satisfies DeezerCredentials;
        } else if (mode === 'arl') {
          const arl = body.arl?.trim() ? body.arl.trim() : cur.arl;
          if (!arl) {
            return reply.code(400).send({ error: 'ARL Cookie 模式下请填写有效的 Deezer arl Cookie' });
          }
          nextCreds = {
            ...cur,
            mode: 'arl',
            arl,
          } satisfies DeezerCredentials;
        } else {
          const accessToken = body.accessToken?.trim() ? body.accessToken.trim() : cur.accessToken;
          if (!accessToken) {
            return reply.code(400).send({ error: 'Token 模式下请填写有效的 Deezer Access Token' });
          }
          nextCreds = {
            ...cur,
            mode: 'token',
            accessToken,
          } satisfies DeezerCredentials;
        }
      } else if (row.platform === 'qobuz') {
        const cur = decryptJson<QobuzCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const mode: QobuzCredentials['mode'] =
          body.mode === 'token' || body.mode === 'login' ? body.mode : cur.mode ?? 'token';
        const appId = body.appId?.trim() ? body.appId.trim() : cur.appId;
        if (!appId) {
          return reply.code(400).send({ error: '请填写有效的 Qobuz App ID' });
        }

        let userAuthToken = body.userAuthToken?.trim()
          ? body.userAuthToken.trim()
          : cur.userAuthToken;
        let userId = body.userId !== undefined ? body.userId.trim() || undefined : cur.userId;
        const email = body.email !== undefined ? body.email.trim() || undefined : cur.email;

        if (email && body.password && body.password.length > 0) {
          const loginRes = await loginQobuzWithPassword(appId, email, body.password);
          userAuthToken = loginRes.userAuthToken;
          if (loginRes.userId) {
            userId = loginRes.userId;
          }
        }

        if (!userAuthToken) {
          return reply.code(400).send({ error: '请填写 Qobuz User Auth Token，或提供邮箱与密码重新登录' });
        }

        nextAuthMode = mode;
        nextCreds = {
          mode,
          appId,
          userAuthToken,
          userId,
          email,
        } satisfies QobuzCredentials;
      } else if (row.platform === 'bilibili') {
        const cur = decryptJson<BilibiliCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const mode: BilibiliCredentials['mode'] =
          body.mode === 'cookie' || body.mode === 'public_only' ? body.mode : cur.mode ?? 'cookie';
        nextAuthMode = mode;
        if (mode === 'public_only') {
          nextCreds = {
            mode: 'public_only',
            uid: body.uid !== undefined ? body.uid.trim() || undefined : cur.uid,
          } satisfies BilibiliCredentials;
        } else {
          const rawBiliCookie = body.cookieOrCurl?.trim() || body.cookie?.trim();
          const parsedBili = rawBiliCookie ? parseBilibiliCurlOrCookie(rawBiliCookie) : null;
          if (parsedBili) {
            sanitizeRes = sanitizePlatformCookie('bilibili', parsedBili.cookie);
          }
          const cookie = sanitizeRes ? sanitizeRes.sanitizedCookie : cur.cookie;
          if (!cookie) {
            return reply.code(400).send({ error: 'Cookie 模式下请粘贴有效的 Bilibili Cookie 或 Copy as cURL' });
          }
          nextCreds = {
            mode: 'cookie',
            cookie,
            uid:
              body.uid !== undefined
                ? body.uid.trim() || parsedBili?.uid || undefined
                : parsedBili?.uid ?? cur.uid,
            buvid3: parsedBili?.buvid3 ?? cur.buvid3,
          } satisfies BilibiliCredentials;
        }
      } else if (row.platform === 'youtube') {
        const cur = decryptJson<YouTubeCredentials>(row.credentialsEncrypted, ctx.dataDir);
        const mode: YouTubeCredentials['mode'] =
          body.mode === 'cookie' || body.mode === 'public_only' || body.mode === 'oauth'
            ? body.mode
            : cur.mode ?? 'cookie';
        nextAuthMode = mode;
        const region = body.region?.trim()
          ? body.region.trim().toUpperCase()
          : cur.region || 'US';
        const language = body.language?.trim() || cur.language || 'zh-CN';
        nextStorefront = region;
        if (mode === 'oauth') {
          const clientId = body.clientId?.trim() || cur.clientId;
          if (!clientId) {
            return reply.code(400).send({ error: 'OAuth 2.0 模式下请填写 Google Cloud OAuth Client ID' });
          }
          const clientSecret =
            body.clientSecret !== undefined
              ? body.clientSecret.trim() || undefined
              : cur.clientSecret;
          const defaultYtRedirect =
            process.env.YOUTUBE_REDIRECT_URI ||
            defaultRedirectUri.replace('/api/auth/spotify/callback', '/api/auth/youtube/callback');
          const redirectUri = body.redirectUri?.trim() || cur.redirectUri || defaultYtRedirect;
          const clientChanged = Boolean(cur.clientId && cur.clientId !== clientId);
          nextCreds = {
            mode: 'oauth',
            clientId,
            clientSecret,
            redirectUri,
            accessToken: clientChanged ? undefined : cur.accessToken,
            refreshToken: clientChanged ? undefined : cur.refreshToken,
            expiresAt: clientChanged ? undefined : cur.expiresAt,
            channelTitle: clientChanged ? undefined : cur.channelTitle,
            region,
            language,
          } satisfies YouTubeCredentials;
        } else if (mode === 'public_only') {
          nextCreds = {
            mode: 'public_only',
            region,
            language,
          } satisfies YouTubeCredentials;
        } else {
          const rawYtCookie = body.cookieOrCurl?.trim() || body.cookie?.trim();
          const parsedYt = rawYtCookie ? parseYouTubeCurlOrCookie(rawYtCookie) : null;
          if (parsedYt) {
            sanitizeRes = sanitizePlatformCookie('youtube', parsedYt.cookie);
          }
          const cookie = sanitizeRes ? sanitizeRes.sanitizedCookie : cur.cookie;
          if (!cookie) {
            return reply.code(400).send({ error: 'Cookie 模式下请粘贴有效的 YouTube Cookie 或 Copy as cURL' });
          }
          nextCreds = {
            mode: 'cookie',
            cookie,
            authUser: body.authUser?.trim() || parsedYt?.authUser || cur.authUser || '0',
            visitorId: parsedYt?.visitorId ?? cur.visitorId,
            pageId: parsedYt?.pageId ?? cur.pageId,
            region,
            language,
          } satisfies YouTubeCredentials;
        }
      } else {
        return reply.code(400).send({ error: `暂不支持更新平台 ${row.platform}` });
      }
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }

    ctx.db
      .update(platformAccounts)
      .set({
        displayName: nextDisplayName,
        authMode: nextAuthMode,
        storefront: nextStorefront,
        credentialsEncrypted: encryptJson(nextCreds, ctx.dataDir),
      })
      .where(eq(platformAccounts.id, id))
      .run();

    const accountCtx = syncService.loadAccountContext(id);
    const health = await adapters.get(accountCtx.platform).checkAuthHealth(accountCtx);

    ctx.db
      .update(platformAccounts)
      .set({
        healthStatus: health.status,
        healthMessage: health.message,
        storefront: health.storefront ?? nextStorefront,
        lastCheckedAt: Date.now(),
      })
      .where(eq(platformAccounts.id, id))
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return {
      ...toAccountDto(saved, ctx.dataDir),
      ...(sanitizeRes ? { cookieSanitizeSummary: toSanitizeSummary(sanitizeRes) } : {}),
    };
  };

  app.patch('/api/accounts/:id', handleUpdateAccountCredentials);
  app.patch('/api/accounts/:id/credentials', handleUpdateAccountCredentials);

  app.patch('/api/accounts/:id/spotify/web-token', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = UpdateSpotifyWebTokenSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const accountCtx = syncService.loadAccountContext(id);
      if (accountCtx.platform !== 'spotify') {
        return reply.code(400).send({ error: '该账号不是 Spotify 账号' });
      }
      const raw = parsed.data.webSearchToken.trim();
      let webSearchConfig: SpotifyCredentials['webSearchConfig'];

      if (raw.length > 0) {
        const parsedCurl = parseSpotifyPathfinderCurl(raw);
        if (!parsedCurl.ok) {
          const saved = ctx.db
            .select()
            .from(platformAccounts)
            .where(eq(platformAccounts.id, id))
            .get()!;
          return {
            account: toAccountDto(saved, ctx.dataDir),
            valid: false,
            message: parsedCurl.error,
          };
        }
        webSearchConfig = parsedCurl.config;
      }

      const updated: SpotifyCredentials = {
        ...(accountCtx.credentials as SpotifyCredentials),
        webSearchConfig,
        webSearchToken: undefined,
      };
      accountCtx.credentials = updated;

      const spotifyAdapter = adapters.get('spotify') as SpotifyAdapter;
      const check = webSearchConfig
        ? await spotifyAdapter.checkWebSearchToken(
            accountCtx as unknown as Parameters<SpotifyAdapter['checkWebSearchToken']>[0],
          )
        : {
            valid: true,
            message: '已清除网页搜索加速配置，切回 Deezer/iTunes 免费预匹配 + 官方省配额模式。',
          };

      if (check.valid || !webSearchConfig) {
        await accountCtx.onCredentialsUpdated?.(updated);
      }

      const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
      return {
        account: toAccountDto(saved, ctx.dataDir),
        valid: check.valid,
        message: check.message,
      };
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/accounts/:id/spotify/auth-url', async (req, reply) => {
    const { id } = req.params as { id: string };
    const accountCtx = syncService.loadAccountContext(id);
    if (accountCtx.platform !== 'spotify') {
      return reply.code(400).send({ error: '该账号不是 Spotify 账号' });
    }
    const creds = accountCtx.credentials as SpotifyCredentials;
    const { authUrl } = createSpotifyPkceAuthUrl(id, creds.clientId, creds.redirectUri);
    return { authUrl };
  });

  app.get('/api/auth/spotify/callback', async (req, reply) => {
    const { code, state, error } = req.query as {
      code?: string;
      state?: string;
      error?: string;
    };

    if (error) {
      return reply.redirect(`/accounts?spotify_error=${encodeURIComponent(error)}`);
    }
    if (!code || !state) {
      return reply.code(400).send({ error: '缺少 code 或 state 参数' });
    }

    const pkce = consumeSpotifyPkceState(state);
    if (!pkce) {
      return reply.code(400).send({ error: 'PKCE state 无效或已过期，请重新发起授权' });
    }

    try {
      const accountCtx = syncService.loadAccountContext(pkce.accountId);
      const creds = accountCtx.credentials as SpotifyCredentials;
      const tokens = await exchangeSpotifyPkceCode({
        clientId: creds.clientId,
        redirectUri: creds.redirectUri,
        code,
        codeVerifier: pkce.codeVerifier,
      });

      const updated: SpotifyCredentials = { ...creds, ...tokens };
      accountCtx.credentials = updated;
      await accountCtx.onCredentialsUpdated?.(updated);

      const health = await adapters.get('spotify').checkAuthHealth(accountCtx);
      ctx.db
        .update(platformAccounts)
        .set({
          healthStatus: health.status,
          healthMessage: health.message,
          storefront: health.storefront ?? null,
          lastCheckedAt: Date.now(),
        })
        .where(eq(platformAccounts.id, pkce.accountId))
        .run();

      return reply.redirect('/accounts?spotify_connected=1');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.redirect(`/accounts?spotify_error=${encodeURIComponent(msg)}`);
    }
  });

  app.get('/api/accounts/:id/tidal/auth-url', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { redirectUri: queryRedirect } = req.query as { redirectUri?: string };
    const accountCtx = syncService.loadAccountContext(id);
    if (accountCtx.platform !== 'tidal') {
      return reply.code(400).send({ error: '该账号不是 Tidal 账号' });
    }
    const creds = accountCtx.credentials as TidalCredentials;
    if (!creds.clientId?.trim()) {
      return reply.code(400).send({ error: '该 Tidal 账号未配置 Client ID，无法发起 OAuth 授权' });
    }
    let requestedRedirect: string | undefined;
    if (queryRedirect?.trim()) {
      try {
        const parsedUrl = new URL(queryRedirect.trim());
        if (
          (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') &&
          parsedUrl.pathname.endsWith('/api/auth/tidal/callback')
        ) {
          requestedRedirect = parsedUrl.toString();
        }
      } catch {
        // Ignore malformed redirectUri query override
      }
    }
    const effectiveRedirect =
      requestedRedirect ||
      creds.redirectUri?.trim() ||
      process.env.TIDAL_REDIRECT_URI ||
      defaultRedirectUri.replace('/api/auth/spotify/callback', '/api/auth/tidal/callback');
    if (effectiveRedirect !== creds.redirectUri) {
      const updatedCreds: TidalCredentials = { ...creds, redirectUri: effectiveRedirect };
      ctx.db
        .update(platformAccounts)
        .set({ credentialsEncrypted: encryptJson(updatedCreds, ctx.dataDir) })
        .where(eq(platformAccounts.id, id))
        .run();
    }
    const { authUrl } = createTidalPkceAuthUrl(id, creds.clientId.trim(), effectiveRedirect);
    return { authUrl };
  });

  app.get('/api/auth/tidal/callback', async (req, reply) => {
    const { code, state, error } = req.query as {
      code?: string;
      state?: string;
      error?: string;
    };

    if (error) {
      return reply.redirect(`/accounts?tidal_error=${encodeURIComponent(error)}`);
    }
    if (!code || !state) {
      return reply.code(400).send({ error: '缺少 code 或 state 参数' });
    }

    const pkce = consumeTidalPkceState(state);
    if (!pkce) {
      return reply.code(400).send({ error: 'Tidal PKCE state 无效或已过期，请重新发起授权' });
    }

    try {
      const accountCtx = syncService.loadAccountContext(pkce.accountId);
      const creds = accountCtx.credentials as TidalCredentials;
      if (!creds.clientId?.trim()) {
        throw new Error('Tidal 账号缺少 Client ID');
      }
      const tokens = await exchangeTidalPkceCode({
        clientId: creds.clientId.trim(),
        redirectUri: creds.redirectUri || pkce.redirectUri,
        code,
        codeVerifier: pkce.codeVerifier,
      });

      const updated: TidalCredentials = {
        ...creds,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? creds.refreshToken,
        expiresAt: tokens.expiresAt,
      };
      accountCtx.credentials = updated;
      await accountCtx.onCredentialsUpdated?.(updated);

      const health = await adapters.get('tidal').checkAuthHealth(accountCtx);
      ctx.db
        .update(platformAccounts)
        .set({
          healthStatus: health.status,
          healthMessage: health.message,
          storefront: health.storefront ?? updated.countryCode ?? null,
          lastCheckedAt: Date.now(),
        })
        .where(eq(platformAccounts.id, pkce.accountId))
        .run();

      return reply.redirect('/accounts?tidal_connected=1');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.redirect(`/accounts?tidal_error=${encodeURIComponent(msg)}`);
    }
  });

  app.get('/api/accounts/:id/youtube/auth-url', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { redirectUri: queryRedirect } = req.query as { redirectUri?: string };
    const accountCtx = syncService.loadAccountContext(id);
    if (accountCtx.platform !== 'youtube' && accountCtx.platform !== 'youtube_music') {
      return reply.code(400).send({ error: '该账号不是 YouTube 或 YouTube Music 账号' });
    }
    const creds = accountCtx.credentials as YouTubeOAuthAccountCreds;
    if (!creds.clientId?.trim()) {
      return reply.code(400).send({ error: '该账号未配置 Google OAuth Client ID，请先在「更新凭证」中填写' });
    }
    let requestedRedirect: string | undefined;
    if (queryRedirect?.trim()) {
      try {
        const parsedUrl = new URL(queryRedirect.trim());
        if (
          (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') &&
          parsedUrl.pathname.endsWith('/api/auth/youtube/callback')
        ) {
          requestedRedirect = parsedUrl.toString();
        }
      } catch {
        // Ignore malformed redirectUri query override
      }
    }
    const effectiveRedirect =
      requestedRedirect ||
      creds.redirectUri?.trim() ||
      process.env.YOUTUBE_REDIRECT_URI ||
      defaultRedirectUri.replace('/api/auth/spotify/callback', '/api/auth/youtube/callback');
    if (effectiveRedirect !== creds.redirectUri) {
      const updatedCreds: YouTubeOAuthAccountCreds = { ...creds, redirectUri: effectiveRedirect };
      ctx.db
        .update(platformAccounts)
        .set({ credentialsEncrypted: encryptJson(updatedCreds, ctx.dataDir) })
        .where(eq(platformAccounts.id, id))
        .run();
    }
    const { authUrl } = createGoogleOAuthUrl(
      id,
      accountCtx.platform,
      creds.clientId.trim(),
      effectiveRedirect,
    );
    return { authUrl };
  });

  app.get('/api/auth/youtube/callback', async (req, reply) => {
    const { code, state, error } = req.query as {
      code?: string;
      state?: string;
      error?: string;
    };

    if (error) {
      return reply.redirect(`/accounts?youtube_error=${encodeURIComponent(error)}`);
    }
    if (!code || !state) {
      return reply.code(400).send({ error: '缺少 code 或 state 参数' });
    }

    const pkce = consumeGoogleOAuthState(state);
    if (!pkce) {
      return reply.code(400).send({ error: 'Google OAuth state 无效或已过期，请重新发起授权' });
    }

    try {
      const accountCtx = syncService.loadAccountContext(pkce.accountId);
      const creds = accountCtx.credentials as YouTubeOAuthAccountCreds;
      if (!creds.clientId?.trim()) {
        throw new Error('YouTube 账号缺少 Google OAuth Client ID');
      }
      const tokens = await exchangeGoogleOAuthCode({
        clientId: creds.clientId.trim(),
        clientSecret: creds.clientSecret?.trim(),
        redirectUri: creds.redirectUri || pkce.redirectUri,
        code,
        codeVerifier: pkce.codeVerifier,
      });

      const updated: YouTubeOAuthAccountCreds = {
        ...creds,
        mode: 'oauth',
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? creds.refreshToken,
        expiresAt: tokens.expiresAt,
      };
      accountCtx.credentials = updated;
      await accountCtx.onCredentialsUpdated?.(updated);

      const health = await adapters.get(accountCtx.platform).checkAuthHealth(accountCtx);
      ctx.db
        .update(platformAccounts)
        .set({
          authMode: 'oauth',
          healthStatus: health.status,
          healthMessage: health.message,
          storefront: health.storefront ?? updated.region ?? null,
          lastCheckedAt: Date.now(),
        })
        .where(eq(platformAccounts.id, pkce.accountId))
        .run();

      return reply.redirect('/accounts?youtube_connected=1');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.redirect(`/accounts?youtube_error=${encodeURIComponent(msg)}`);
    }
  });

  app.post('/api/accounts/:id/check', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const accountCtx = syncService.loadAccountContext(id);
      const health = await adapters.get(accountCtx.platform).checkAuthHealth(accountCtx);
      ctx.db
        .update(platformAccounts)
        .set({
          healthStatus: health.status,
          healthMessage: health.message,
          storefront: health.storefront ?? accountCtx.storefront,
          lastCheckedAt: Date.now(),
        })
        .where(eq(platformAccounts.id, id))
        .run();
      const updated = ctx.db
        .select()
        .from(platformAccounts)
        .where(eq(platformAccounts.id, id))
        .get()!;
      if (health.status === 'EXPIRED') {
        syncService.notifyEvent(
          {
            event: 'auth_expired',
            title: `Tunesync 凭证已过期 · ${updated.displayName}`,
            body: health.message || '请前往 Tunesync 账号授权页重新授权或更新凭证。',
          },
          true,
        );
      }
      return toAccountDto(updated, ctx.dataDir);
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  const playlistsListCache = new Map<
    string,
    { data: Awaited<ReturnType<ReturnType<AdapterRegistry['get']>['listUserPlaylists']>>; fetchedAt: number }
  >();
  const PLAYLISTS_LIST_CACHE_TTL_MS = 60_000;

  app.get('/api/accounts/:id/playlists', async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = req.query as { refresh?: string } | undefined;
    const forceRefresh = query?.refresh === '1' || query?.refresh === 'true';

    if (!forceRefresh) {
      const cached = playlistsListCache.get(id);
      if (cached && Date.now() - cached.fetchedAt < PLAYLISTS_LIST_CACHE_TTL_MS) {
        return cached.data;
      }
    }

    return runMaybeAsync(req, reply, `account-playlists:${id}`, async () => {
      const accountCtx = syncService.loadAccountContext(id);
      const list = await adapters.get(accountCtx.platform).listUserPlaylists(accountCtx);
      playlistsListCache.set(id, { data: list, fetchedAt: Date.now() });
      return list;
    });
  });

  app.post('/api/accounts/:id/playlists', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = CreatePlaylistSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const accountCtx = syncService.loadAccountContext(id);
      const adapter = adapters.get(accountCtx.platform);
      if (typeof adapter.createPlaylist !== 'function') {
        return reply.code(400).send({ error: '当前平台暂不支持新建歌单' });
      }
      const created = await adapter.createPlaylist(accountCtx, parsed.data);
      playlistsListCache.delete(id);
      return reply.code(201).send(created);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/accounts/:id/search', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { q } = req.query as { q?: string };
    if (!q?.trim()) return [];
    try {
      const accountCtx = syncService.loadAccountContext(id);
      const results = await adapters.get(accountCtx.platform).searchTracks(accountCtx, {
        title: q.trim(),
        artists: [],
        rawQuery: q.trim(),
        limit: 10,
      });
      return results;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/accounts/:id/scan-library', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const accountCtx = syncService.loadAccountContext(id);
      const adapter = adapters.get(accountCtx.platform);
      if (typeof adapter.triggerLibraryScan !== 'function') {
        return reply.code(400).send({ error: '当前平台不支持触发媒体库扫描' });
      }
      return await adapter.triggerLibraryScan(accountCtx);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = msg.includes('不存在') ? 404 : 400;
      return reply.code(code).send({ error: msg });
    }
  });

  app.post('/api/accounts/:id/retry-not-found', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = RetryNotFoundRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return runMaybeAsync(
      req,
      reply,
      `account-retry-not-found:${id}`,
      () => syncService.retryAccountNotFoundTracks(id, parsed.data),
      {
        getErrorStatusCode: (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          return msg.includes('不存在') ? 404 : 400;
        },
      },
    );
  });

  app.post('/api/accounts/bilibili/connect', async (req, reply) => {
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const normalizedBody = {
      ...rawBody,
      cookieOrCurl:
        typeof rawBody.cookieOrCurl === 'string' && rawBody.cookieOrCurl.trim()
          ? rawBody.cookieOrCurl
          : typeof rawBody.cookie === 'string'
            ? rawBody.cookie
            : undefined,
    };
    const parsed = ConnectBilibiliSchema.safeParse(normalizedBody);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const { mode, cookieOrCurl, uid } = parsed.data;
    const displayName = parsed.data.displayName?.trim() || '我的 Bilibili';
    let creds: BilibiliCredentials;
    let sanitizeRes: CookieSanitizeResult | null = null;
    try {
      if (mode === 'cookie') {
        const parsedBili = parseBilibiliCurlOrCookie(cookieOrCurl ?? '');
        sanitizeRes = sanitizePlatformCookie('bilibili', parsedBili.cookie);
        creds = {
          mode: 'cookie',
          cookie: sanitizeRes.sanitizedCookie,
          uid: uid?.trim() || parsedBili.uid,
          buvid3: parsedBili.buvid3,
        };
      } else {
        creds = {
          mode: 'public_only',
          uid: uid?.trim() || undefined,
        };
      }
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'bilibili',
        displayName,
        authMode: mode,
        credentialsEncrypted: encryptJson(creds, ctx.dataDir),
        healthStatus: 'UNVERIFIED',
        createdAt: now,
      })
      .run();

    const accountCtx = syncService.loadAccountContext(id);
    const health = await adapters.get('bilibili').checkAuthHealth(accountCtx);
    ctx.db
      .update(platformAccounts)
      .set({
        healthStatus: health.status,
        healthMessage: health.message,
        lastCheckedAt: Date.now(),
      })
      .where(eq(platformAccounts.id, id))
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send({
      ...toAccountDto(saved, ctx.dataDir),
      ...(sanitizeRes ? { cookieSanitizeSummary: toSanitizeSummary(sanitizeRes) } : {}),
    });
  });

  app.post('/api/accounts/youtube/connect', async (req, reply) => {
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const normalizedBody = {
      ...rawBody,
      cookieOrCurl:
        typeof rawBody.cookieOrCurl === 'string' && rawBody.cookieOrCurl.trim()
          ? rawBody.cookieOrCurl
          : typeof rawBody.cookie === 'string'
            ? rawBody.cookie
            : undefined,
    };
    const parsed = ConnectYouTubeSchema.safeParse(normalizedBody);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const { mode, cookieOrCurl, authUser, clientId, clientSecret, redirectUri, region, language } =
      parsed.data;
    const displayName = parsed.data.displayName?.trim() || '我的 YouTube';
    const normalizedRegion = (region || 'US').trim().toUpperCase();
    const normalizedLanguage = (language || 'zh-CN').trim();
    const defaultYtRedirect =
      process.env.YOUTUBE_REDIRECT_URI ||
      defaultRedirectUri.replace('/api/auth/spotify/callback', '/api/auth/youtube/callback');
    const effectiveRedirect = redirectUri?.trim() || defaultYtRedirect;
    let creds: YouTubeCredentials;
    let sanitizeRes: CookieSanitizeResult | null = null;
    try {
      if (mode === 'oauth') {
        if (!clientId?.trim()) {
          return reply.code(400).send({ error: 'OAuth 2.0 模式下请填写 Google Cloud OAuth Client ID' });
        }
        creds = {
          mode: 'oauth',
          clientId: clientId.trim(),
          clientSecret: clientSecret?.trim() || undefined,
          redirectUri: effectiveRedirect,
          region: normalizedRegion,
          language: normalizedLanguage,
        };
      } else if (mode === 'cookie') {
        const parsedYt = parseYouTubeCurlOrCookie(cookieOrCurl ?? '');
        sanitizeRes = sanitizePlatformCookie('youtube', parsedYt.cookie);
        creds = {
          mode: 'cookie',
          cookie: sanitizeRes.sanitizedCookie,
          authUser: authUser?.trim() || parsedYt.authUser,
          visitorId: parsedYt.visitorId,
          pageId: parsedYt.pageId,
          region: normalizedRegion,
          language: normalizedLanguage,
        };
      } else {
        creds = {
          mode: 'public_only',
          region: normalizedRegion,
          language: normalizedLanguage,
        };
      }
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id,
        userId: getCurrentUserId(),
        platform: 'youtube',
        displayName,
        storefront: normalizedRegion,
        authMode: mode,
        credentialsEncrypted: encryptJson(creds, ctx.dataDir),
        healthStatus: 'UNVERIFIED',
        createdAt: now,
      })
      .run();

    if (mode === 'oauth') {
      const { authUrl } = createGoogleOAuthUrl(id, 'youtube', clientId!.trim(), effectiveRedirect);
      const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
      return reply.code(201).send({
        account: toAccountDto(saved, ctx.dataDir),
        accountId: id,
        authUrl,
      });
    }

    const accountCtx = syncService.loadAccountContext(id);
    const health = await adapters.get('youtube').checkAuthHealth(accountCtx);
    ctx.db
      .update(platformAccounts)
      .set({
        healthStatus: health.status,
        healthMessage: health.message,
        storefront: health.storefront ?? normalizedRegion,
        lastCheckedAt: Date.now(),
      })
      .where(eq(platformAccounts.id, id))
      .run();

    const saved = ctx.db.select().from(platformAccounts).where(eq(platformAccounts.id, id)).get()!;
    return reply.code(201).send({
      ...toAccountDto(saved, ctx.dataDir),
      ...(sanitizeRes ? { cookieSanitizeSummary: toSanitizeSummary(sanitizeRes) } : {}),
    });
  });

  app.get('/api/accounts/:id/bilibili/search-creators', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { q } = req.query as { q?: string };
    if (!q?.trim()) return [];
    try {
      const accountCtx = syncService.loadAccountContext(id);
      if (accountCtx.platform !== 'bilibili') {
        return reply.code(400).send({ error: '该账号不是 Bilibili 账号' });
      }
      const adapter = adapters.get('bilibili');
      if (adapter instanceof BilibiliAdapter) {
        return await adapter.searchCreators(
          accountCtx as AccountContext<BilibiliCredentials>,
          q.trim(),
          8,
        );
      }
      return [];
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/accounts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = ctx.db
      .select({ id: platformAccounts.id })
      .from(platformAccounts)
      .where(and(eq(platformAccounts.id, id), eq(platformAccounts.userId, getCurrentUserId())))
      .get();
    if (!existing) {
      return reply.code(404).send({ error: '平台账号不存在' });
    }
    ctx.db
      .delete(platformAccounts)
      .where(and(eq(platformAccounts.id, id), eq(platformAccounts.userId, getCurrentUserId())))
      .run();
    pruneOrphanedTrackCatalogCache(ctx);
    return reply.code(204).send();
  });
}
