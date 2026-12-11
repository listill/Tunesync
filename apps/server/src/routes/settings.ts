import type { FastifyInstance } from 'fastify';
import {
  AiSettingsSchema,
  AutoBackupSettingsSchema,
  DecryptBackupSchema,
  DiscogsSettingsSchema,
  ExportBackupRequestSchema,
  ImportBackupSchema,
  MusicBrainzSettingsSchema,
  NotificationSettingsSchema,
  RestoreLocalBackupSchema,
  TunesyncBackupPayloadSchema,
  VideoCreatorsLibrarySchema,
} from '@tunesync/shared';
import { eq } from 'drizzle-orm';
import { appSettings, decryptJson, encryptJson, type DbContext } from '../db/index.js';
import {
  CURATED_BILIBILI_CREATOR_PRESETS,
  CURATED_YOUTUBE_CREATOR_PRESETS,
} from '../core/video-matcher.js';
import type { SyncService } from '../core/sync-engine.js';
import type { SyncScheduler } from '../core/scheduler.js';
import {
  LocalBackupFileError,
  type AutoBackupService,
} from '../core/auto-backup.js';
import { exportBackupData, importBackupData } from '../core/backup.js';
import {
  decryptBackupPayload,
  encryptBackupPayload,
  isEncryptedBackupEnvelope,
} from '../core/backup-crypto.js';
import { listOllamaModels, testAiSettings } from '../core/classifier/llm.js';
import { testMusicBrainzConnection } from '../core/classifier/musicbrainz.js';
import { dispatchMissingTracksWebhook, dispatchNotification } from '../core/notifier.js';
import { testWebdavConnection } from '../core/webdav.js';

export function registerSettingsRoutes(
  app: FastifyInstance,
  ctx: DbContext,
  syncService: SyncService,
  scheduler: SyncScheduler,
  autoBackupService: AutoBackupService,
): void {
  const sanitizeAiResponse = (current: ReturnType<SyncService['getAiSettings']>) => {
    const hasCloudKey = Boolean(
      (current.cloud?.apiKey && current.cloud.apiKey.length > 0) ||
        (current.apiKey && current.apiKey.length > 0),
    );
    return {
      mode: current.mode,
      baseUrl: current.baseUrl,
      model: current.model,
      hasApiKey: hasCloudKey,
      ollama: current.ollama
        ? {
            enabled: current.ollama.enabled,
            baseUrl: current.ollama.baseUrl,
            model: current.ollama.model,
          }
        : undefined,
      cloud: current.cloud
        ? {
            enabled: current.cloud.enabled,
            baseUrl: current.cloud.baseUrl,
            model: current.cloud.model,
            hasApiKey: hasCloudKey,
          }
        : undefined,
      routing: current.routing,
    };
  };

  app.get('/api/settings/ai', async () => {
    const current = syncService.getAiSettings();
    return sanitizeAiResponse(current);
  });

  app.put('/api/settings/ai', async (req, reply) => {
    const parsed = AiSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const saved = syncService.saveAiSettings(parsed.data);
    return sanitizeAiResponse(saved);
  });

  app.post('/api/settings/ai/test', async (req, reply) => {
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const testTarget =
      rawBody.testTarget === 'ollama' || rawBody.testTarget === 'openai_compatible'
        ? rawBody.testTarget
        : undefined;
    const parsed = AiSettingsSchema.safeParse(rawBody);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const stored = syncService.getAiSettings();
    if (testTarget === 'ollama') {
      const baseUrl =
        parsed.data.ollama?.baseUrl?.trim() ||
        parsed.data.baseUrl?.trim() ||
        stored.ollama?.baseUrl ||
        'http://127.0.0.1:11434/v1';
      const model =
        parsed.data.ollama?.model?.trim() ||
        parsed.data.model?.trim() ||
        stored.ollama?.model ||
        'qwen2.5:3b';
      return testAiSettings({ mode: 'ollama', baseUrl, model });
    }
    if (testTarget === 'openai_compatible') {
      const baseUrl =
        parsed.data.cloud?.baseUrl?.trim() ||
        parsed.data.baseUrl?.trim() ||
        stored.cloud?.baseUrl ||
        'https://api.openai.com/v1';
      const model =
        parsed.data.cloud?.model?.trim() ||
        parsed.data.model?.trim() ||
        stored.cloud?.model ||
        'gpt-4o-mini';
      const apiKey =
        parsed.data.cloud?.apiKey?.trim() ||
        parsed.data.apiKey?.trim() ||
        stored.cloud?.apiKey ||
        stored.apiKey;
      return testAiSettings({
        mode: 'openai_compatible',
        baseUrl,
        model,
        ...(apiKey ? { apiKey } : {}),
      });
    }
    const effective = {
      ...parsed.data,
      apiKey:
        parsed.data.apiKey?.trim() ||
        parsed.data.cloud?.apiKey?.trim() ||
        stored.cloud?.apiKey ||
        stored.apiKey,
    };
    return testAiSettings(effective);
  });

  app.get('/api/settings/ollama/models', async (req, reply) => {
    const { baseUrl } = req.query as { baseUrl?: string };
    try {
      const models = await listOllamaModels(baseUrl || 'http://127.0.0.1:11434/v1');
      return { models };
    } catch (err) {
      return reply.code(400).send({
        models: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/settings/video-creators', async () => {
    const row = ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'video_creators_library'))
      .get();
    let creators: Array<{ id?: string; name: string; platform?: 'bilibili' | 'youtube'; isOfficial?: boolean }> = [];
    if (row) {
      try {
        const decrypted = decryptJson<unknown>(row.valueEncrypted, ctx.dataDir);
        const parsed = VideoCreatorsLibrarySchema.safeParse(decrypted);
        if (parsed.success) {
          creators = parsed.data.creators;
        }
      } catch {
        creators = [];
      }
    }
    return {
      creators,
      presets: {
        bilibili: CURATED_BILIBILI_CREATOR_PRESETS,
        youtube: CURATED_YOUTUBE_CREATOR_PRESETS,
      },
    };
  });

  app.put('/api/settings/video-creators', async (req, reply) => {
    const parsed = VideoCreatorsLibrarySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '偏好创作者列表参数无效',
        details: parsed.error.flatten(),
      });
    }
    const encrypted = encryptJson(parsed.data, ctx.dataDir);
    const now = Date.now();
    ctx.db
      .insert(appSettings)
      .values({ key: 'video_creators_library', valueEncrypted: encrypted, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { valueEncrypted: encrypted, updatedAt: now },
      })
      .run();
    return {
      creators: parsed.data.creators,
      presets: {
        bilibili: CURATED_BILIBILI_CREATOR_PRESETS,
        youtube: CURATED_YOUTUBE_CREATOR_PRESETS,
      },
    };
  });

  app.get('/api/settings/musicbrainz', async () => {
    return syncService.getMusicBrainzSettings();
  });

  app.put('/api/settings/musicbrainz', async (req, reply) => {
    const parsed = MusicBrainzSettingsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'MusicBrainz 配置参数无效',
        details: parsed.error.flatten(),
      });
    }
    return syncService.saveMusicBrainzSettings(parsed.data);
  });

  app.post('/api/settings/musicbrainz/test', async () => {
    return testMusicBrainzConnection();
  });

  app.get('/api/settings/discogs', async () => {
    const current = syncService.getDiscogsSettings();
    return {
      username: current.username,
      hasToken: current.hasToken,
    };
  });

  app.put('/api/settings/discogs', async (req, reply) => {
    const parsed = DiscogsSettingsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Discogs 配置参数无效',
        details: parsed.error.flatten(),
      });
    }
    const saved = syncService.saveDiscogsSettings(parsed.data);
    return {
      username: saved.username,
      hasToken: saved.hasToken,
    };
  });

  app.get('/api/settings/notifications', async () => {
    const current = syncService.getNotificationSettings();
    return {
      ...current,
      telegramBotToken: undefined,
      hasTelegramBotToken: Boolean(current.telegramBotToken?.trim()),
    };
  });

  app.put('/api/settings/notifications', async (req, reply) => {
    const parsed = NotificationSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const saved = syncService.saveNotificationSettings(parsed.data);
    return {
      ...saved,
      telegramBotToken: undefined,
      hasTelegramBotToken: Boolean(saved.telegramBotToken?.trim()),
    };
  });

  app.post('/api/settings/notifications/test', async (req, reply) => {
    const parsed = NotificationSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const stored = syncService.getNotificationSettings();
    const effective = {
      ...parsed.data,
      telegramBotToken: parsed.data.telegramBotToken?.trim() || stored.telegramBotToken,
    };
    return dispatchNotification(
      effective,
      {
        event: 'test',
        title: 'Tunesync 通知测试',
        body: '恭喜！您的 Tunesync 消息通知通道已配置成功，同步完成或凭证过期时将第一时间提醒您。',
      },
      { force: true },
    );
  });

  app.post('/api/settings/notifications/test-missing-webhook', async (req, reply) => {
    const parsed = NotificationSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const stored = syncService.getNotificationSettings();
    const effective = {
      ...parsed.data,
      telegramBotToken: parsed.data.telegramBotToken?.trim() || stored.telegramBotToken,
    };
    if (!effective.missingTrackWebhookUrl?.trim() && !(effective.enabled && effective.onMissingTracks)) {
      return {
        ok: false,
        message: '请先填写缺曲自动化 Webhook URL，或开启通知与缺曲提醒',
      };
    }
    return dispatchMissingTracksWebhook(effective, {
      event: 'tunesync.tracks_missing',
      timestamp: Date.now(),
      rule: {
        id: 'test-rule',
        name: 'Tunesync 缺曲推送测试规则',
        targetPlatform: 'navidrome',
        targetAccountId: 'test-account',
        targetPlaylistId: 'test-playlist',
        targetPlaylistName: '本地无损测试歌单',
      },
      missingCount: 1,
      tracks: [
        {
          title: '晴天',
          artists: ['周杰伦'],
          album: '叶惠美',
          durationMs: 269000,
          isrc: 'TWK970300303',
          sourcePlatform: 'qqmusic',
          sourceTrackId: 'test-track-001',
        },
      ],
    });
  });

  app.get('/api/settings/auto-backup', async () => {
    return autoBackupService.getStatus(scheduler.getNextAutoBackupRunAt());
  });

  app.put('/api/settings/auto-backup', async (req, reply) => {
    const parsed = AutoBackupSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '自动备份配置参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      autoBackupService.saveSettings(parsed.data);
      scheduler.reloadAutoBackup();
      return autoBackupService.getStatus(scheduler.getNextAutoBackupRunAt());
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/settings/auto-backup/test-webdav', async (req, reply) => {
    const parsed = AutoBackupSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        ok: false,
        message: firstIssue || 'WebDAV 配置参数无效',
        details: parsed.error.flatten(),
      });
    }
    const effective = autoBackupService.getEffectiveWebdavConfig(parsed.data);
    return testWebdavConnection(effective);
  });

  app.post('/api/settings/auto-backup/run', async (_req, reply) => {
    try {
      const run = await autoBackupService.runAutoBackup('MANUAL');
      const status = autoBackupService.getStatus(scheduler.getNextAutoBackupRunAt());
      return { run, status };
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/backup/export', async (req, reply) => {
    const query = req.query as {
      includeCredentials?: string;
      includeHistory?: string;
      download?: string;
    };
    const includeCredentials = query.includeCredentials === 'true' || query.includeCredentials === '1';
    const includeHistory = query.includeHistory === 'true' || query.includeHistory === '1';
    const backup = exportBackupData(ctx, syncService, {
      includeCredentials,
      includeHistory,
    });

    if (query.download === 'true' || query.download === '1') {
      const stamp = new Date(backup.exportedAt)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d+Z$/, '')
        .replace('T', '-');
      const suffix = includeCredentials ? 'full' : 'safe';
      reply.header(
        'Content-Disposition',
        `attachment; filename="tunesync-backup-${suffix}-${stamp}.json"`,
      );
      reply.header('Content-Type', 'application/json; charset=utf-8');
      return reply.send(JSON.stringify(backup, null, 2));
    }

    return backup;
  });

  app.post('/api/backup/export', async (req, reply) => {
    const parsed = ExportBackupRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '导出备份参数无效',
        details: parsed.error.flatten(),
      });
    }

    const backup = exportBackupData(ctx, syncService, {
      includeCredentials: parsed.data.includeCredentials,
      includeHistory: parsed.data.includeHistory,
    });

    if (parsed.data.passphrase !== undefined && parsed.data.passphrase.length > 0) {
      try {
        return encryptBackupPayload(backup, parsed.data.passphrase);
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return backup;
  });

  app.post(
    '/api/backup/decrypt',
    { bodyLimit: 50 * 1024 * 1024 },
    async (req, reply) => {
      const parsed = DecryptBackupSchema.safeParse(req.body);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0]?.message;
        return reply.code(400).send({
          error: firstIssue || '加密备份文件格式无效或缺少解密口令',
          details: parsed.error.flatten(),
        });
      }
      try {
        const payload = decryptBackupPayload(parsed.data.encryptedBackup, parsed.data.passphrase);
        return { payload };
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.post(
    '/api/backup/import',
    { bodyLimit: 50 * 1024 * 1024 },
    async (req, reply) => {
      const parsed = ImportBackupSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: '备份文件格式无效或版本不兼容，请确认选择了有效的 Tunesync JSON 备份文件',
          details: parsed.error.flatten(),
        });
      }
      try {
        const backupPayload =
          'encryptedBackup' in parsed.data
            ? decryptBackupPayload(parsed.data.encryptedBackup, parsed.data.passphrase)
            : parsed.data.backup;
        const result = importBackupData(ctx, syncService, scheduler, {
          mode: parsed.data.mode,
          backup: backupPayload,
        });
        return result;
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.get('/api/backup/local/:fileName', async (req, reply) => {
    const { fileName } = req.params as { fileName: string };
    try {
      const file = autoBackupService.readLocalBackupFile(fileName);
      reply.header('Content-Disposition', `attachment; filename="${file.fileName}"`);
      reply.header('Content-Type', 'application/json; charset=utf-8');
      return reply.send(file.rawText);
    } catch (err) {
      const code = err instanceof LocalBackupFileError ? err.statusCode : 400;
      return reply.code(code).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.delete('/api/backup/local/:fileName', async (req, reply) => {
    const { fileName } = req.params as { fileName: string };
    try {
      const localFiles = autoBackupService.deleteLocalBackupFile(fileName);
      return { localFiles };
    } catch (err) {
      const code = err instanceof LocalBackupFileError ? err.statusCode : 400;
      return reply.code(code).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/backup/local/:fileName/restore', async (req, reply) => {
    const { fileName } = req.params as { fileName: string };
    const parsedBody = RestoreLocalBackupSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return reply.code(400).send({
        error: '恢复参数无效',
        details: parsedBody.error.flatten(),
      });
    }

    try {
      const file = autoBackupService.readLocalBackupFile(fileName);
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(file.rawText);
      } catch {
        return reply.code(400).send({ error: '本地备份文件内容不是有效的 JSON' });
      }

      let backupPayload;
      if (isEncryptedBackupEnvelope(rawJson)) {
        const passphrase = parsedBody.data.passphrase;
        if (!passphrase || passphrase.length === 0) {
          return reply.code(400).send({ error: '该本地备份已加密，请输入解密口令后再恢复' });
        }
        backupPayload = decryptBackupPayload(rawJson, passphrase);
      } else {
        const plainParsed = TunesyncBackupPayloadSchema.safeParse(rawJson);
        if (!plainParsed.success) {
          return reply.code(400).send({ error: '本地备份文件格式无效或版本不兼容' });
        }
        backupPayload = plainParsed.data;
      }

      return importBackupData(ctx, syncService, scheduler, {
        mode: parsedBody.data.mode,
        backup: backupPayload,
      });
    } catch (err) {
      const code = err instanceof LocalBackupFileError ? err.statusCode : 400;
      return reply.code(code).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
