import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { desc, eq } from 'drizzle-orm';
import type {
  CanonicalTrack,
  CreateLocalMusicFolderInput,
  LocalFolderMatchItemDto,
  LocalMusicFolderDto,
  LocalMusicFolderTracksQuery,
  LocalMusicFolderTracksResponseDto,
  LocalMusicScanResultDto,
  LocalMusicTrackDto,
  MatchPlaylistToLocalFolderInput,
  MatchPlaylistToLocalFolderResultDto,
  ParsedTransferTrack,
} from '@tunesync/shared';
import {
  localMusicFolders,
  localMusicTracks,
  type DbContext,
} from '../db/index.js';
import type { AdapterRegistry } from '../adapters/index.js';
import { readAudioFileTags, SUPPORTED_AUDIO_EXTENSIONS } from './audio-tags.js';
import { classifyTrackByRules } from './classifier/rules.js';
import { artistSimilarity, titleSimilarity } from './matcher.js';
import type { SyncService } from './sync-engine.js';

export class LocalFolderError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 403 | 404 | 409 | 500 = 400,
  ) {
    super(message);
    this.name = 'LocalFolderError';
  }
}

const SKIP_DIR_NAMES = new Set([
  '.git',
  '.Trash',
  '.Trashes',
  '@eaDir',
  '#recycle',
  'node_modules',
  '__MACOSX',
  '$RECYCLE.BIN',
  'System Volume Information',
]);

const MAX_SCAN_FILES = 25_000;

function safeParseArtists(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    }
  } catch {
    // ignore
  }
  return ['Unknown Artist'];
}

function buildPurchaseLinks(title: string, artists: string[]): {
  bandcamp: string;
  qobuzStore: string;
  discogs: string;
} {
  const primaryArtist = artists[0] ?? '';
  const query = encodeURIComponent([primaryArtist, title].filter(Boolean).join(' ').trim());
  return {
    bandcamp: `https://bandcamp.com/search?q=${query}`,
    qobuzStore: `https://www.qobuz.com/us-en/search?q=${query}`,
    discogs: `https://www.discogs.com/search/?q=${query}&type=release`,
  };
}

function escapeCsvCell(val: string): string {
  if (/[",\r\n]/.test(val)) return `"${val.replace(/"/g, '""')}"`;
  return val;
}

function sanitizeFileName(name: string, ext: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  return `${cleaned || 'local-playlist'}.${ext}`;
}

export class LocalMusicFolderService {
  constructor(
    private readonly ctx: DbContext,
    private readonly adapters: AdapterRegistry,
    private readonly syncService: SyncService,
  ) {}

  private toFolderDto(row: typeof localMusicFolders.$inferSelect): LocalMusicFolderDto {
    return {
      id: row.id,
      name: row.name,
      folderPath: row.folderPath,
      trackCount: row.trackCount,
      losslessCount: row.losslessCount,
      totalSizeBytes: row.totalSizeBytes,
      lastScannedAt: row.lastScannedAt ?? null,
      lastScanDurationMs: row.lastScanDurationMs ?? null,
      createdAt: row.createdAt,
    };
  }

  private toTrackDto(
    row: typeof localMusicTracks.$inferSelect,
    folderRootPath: string,
  ): LocalMusicTrackDto {
    return {
      id: row.id,
      folderId: row.folderId,
      relativePath: row.relativePath,
      absolutePath: path.join(folderRootPath, row.relativePath),
      fileName: row.fileName,
      format: row.format,
      lossless: Boolean(row.lossless),
      fileSizeBytes: row.fileSizeBytes,
      title: row.title,
      artists: safeParseArtists(row.artistsJson),
      album: row.album ?? null,
      year: row.year ?? null,
      durationMs: row.durationMs ?? null,
      isrc: row.isrc ?? null,
      sampleRateHz: row.sampleRateHz ?? null,
      bitDepth: row.bitDepth ?? null,
      bitrateKbps: row.bitrateKbps ?? null,
      modifiedAtMs: row.modifiedAtMs,
    };
  }

  listFolders(): LocalMusicFolderDto[] {
    const rows = this.ctx.db
      .select()
      .from(localMusicFolders)
      .orderBy(desc(localMusicFolders.createdAt))
      .all();
    return rows.map((r) => this.toFolderDto(r));
  }

  async addFolder(
    input: CreateLocalMusicFolderInput,
  ): Promise<{ folder: LocalMusicFolderDto; scanResult?: LocalMusicScanResultDto }> {
    const resolvedPath = path.resolve(input.folderPath.trim());
    if (!fs.existsSync(resolvedPath)) {
      throw new LocalFolderError(`目录不存在：${resolvedPath}`, 400);
    }
    const stat = fs.statSync(resolvedPath);
    if (!stat.isDirectory()) {
      throw new LocalFolderError(`路径不是文件夹：${resolvedPath}`, 400);
    }

    const existing = this.ctx.db
      .select()
      .from(localMusicFolders)
      .where(eq(localMusicFolders.folderPath, resolvedPath))
      .get();
    if (existing) {
      throw new LocalFolderError('该本地音乐目录已添加，可直接点击重新扫描', 409);
    }

    const id = `lfold_${crypto.randomBytes(6).toString('hex')}`;
    const name = input.name?.trim() || path.basename(resolvedPath) || resolvedPath;
    const now = Date.now();

    this.ctx.db
      .insert(localMusicFolders)
      .values({
        id,
        name,
        folderPath: resolvedPath,
        trackCount: 0,
        losslessCount: 0,
        totalSizeBytes: 0,
        lastScannedAt: null,
        lastScanDurationMs: null,
        createdAt: now,
      })
      .run();

    if (input.scanImmediately !== false) {
      const scanResult = await this.scanFolder(id);
      return { folder: scanResult.folder, scanResult };
    }

    const row = this.ctx.db
      .select()
      .from(localMusicFolders)
      .where(eq(localMusicFolders.id, id))
      .get();
    if (!row) throw new LocalFolderError('创建本地音乐目录失败', 500);
    return { folder: this.toFolderDto(row) };
  }

  deleteFolder(id: string): boolean {
    const existing = this.ctx.db
      .select({ id: localMusicFolders.id })
      .from(localMusicFolders)
      .where(eq(localMusicFolders.id, id))
      .get();
    if (!existing) return false;
    this.ctx.db.delete(localMusicFolders).where(eq(localMusicFolders.id, id)).run();
    return true;
  }

  async scanFolder(id: string): Promise<LocalMusicScanResultDto> {
    const folderRow = this.ctx.db
      .select()
      .from(localMusicFolders)
      .where(eq(localMusicFolders.id, id))
      .get();
    if (!folderRow) {
      throw new LocalFolderError('本地音乐目录不存在', 404);
    }
    if (!fs.existsSync(folderRow.folderPath) || !fs.statSync(folderRow.folderPath).isDirectory()) {
      throw new LocalFolderError(`目录不可访问或已被移除：${folderRow.folderPath}`, 400);
    }

    const startMs = Date.now();
    const warnings: string[] = [];

    // Load existing index for fast incremental scanning
    const existingRows = this.ctx.db
      .select()
      .from(localMusicTracks)
      .where(eq(localMusicTracks.folderId, id))
      .all();
    const existingByRel = new Map<string, typeof localMusicTracks.$inferSelect>();
    for (const row of existingRows) {
      existingByRel.set(row.relativePath, row);
    }

    const discoveredFiles: Array<{
      absPath: string;
      relPath: string;
      fileName: string;
      size: number;
      mtimeMs: number;
    }> = [];
    const visitedRealDirs = new Set<string>();

    const walk = (dir: string) => {
      if (discoveredFiles.length >= MAX_SCAN_FILES) return;
      let realDir: string;
      try {
        realDir = fs.realpathSync(dir);
      } catch {
        return;
      }
      if (visitedRealDirs.has(realDir)) return;
      visitedRealDirs.add(realDir);

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        warnings.push(`跳过无权限目录 ${dir}: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      for (const entry of entries) {
        if (discoveredFiles.length >= MAX_SCAN_FILES) break;
        if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) continue;
          try {
            const st = fs.statSync(fullPath);
            discoveredFiles.push({
              absPath: fullPath,
              relPath: path.relative(folderRow.folderPath, fullPath),
              fileName: entry.name,
              size: st.size,
              mtimeMs: Math.round(st.mtimeMs),
            });
          } catch {
            // ignore unreadable file
          }
        }
      }
    };

    walk(folderRow.folderPath);

    const discoveredRelSet = new Set<string>();
    let addedOrUpdated = 0;
    let skippedUnchanged = 0;
    const now = Date.now();

    const toUpsert: Array<typeof localMusicTracks.$inferInsert> = [];
    for (const file of discoveredFiles) {
      discoveredRelSet.add(file.relPath);
      const prev = existingByRel.get(file.relPath);
      if (prev && prev.fileSizeBytes === file.size && prev.modifiedAtMs === file.mtimeMs) {
        skippedUnchanged += 1;
        continue;
      }
      const tags = readAudioFileTags(file.absPath, file.relPath);
      toUpsert.push({
        id: prev?.id ?? `ltrk_${crypto.randomBytes(7).toString('hex')}`,
        folderId: id,
        relativePath: file.relPath,
        fileName: file.fileName,
        format: tags.format,
        lossless: tags.lossless,
        fileSizeBytes: file.size,
        modifiedAtMs: file.mtimeMs,
        title: tags.title,
        artistsJson: JSON.stringify(tags.artists),
        album: tags.album,
        year: tags.year,
        durationMs: tags.durationMs,
        isrc: tags.isrc,
        sampleRateHz: tags.sampleRateHz,
        bitDepth: tags.bitDepth,
        bitrateKbps: tags.bitrateKbps,
        updatedAt: now,
      });
      addedOrUpdated += 1;
    }

    const toRemoveIds: string[] = [];
    for (const prev of existingRows) {
      if (!discoveredRelSet.has(prev.relativePath)) {
        toRemoveIds.push(prev.id);
      }
    }

    const commitTx = this.ctx.sqlite.transaction(() => {
      for (const delId of toRemoveIds) {
        this.ctx.db.delete(localMusicTracks).where(eq(localMusicTracks.id, delId)).run();
      }
      for (const item of toUpsert) {
        this.ctx.db
          .insert(localMusicTracks)
          .values(item)
          .onConflictDoUpdate({
            target: [localMusicTracks.folderId, localMusicTracks.relativePath],
            set: {
              fileName: item.fileName,
              format: item.format,
              lossless: item.lossless,
              fileSizeBytes: item.fileSizeBytes,
              modifiedAtMs: item.modifiedAtMs,
              title: item.title,
              artistsJson: item.artistsJson,
              album: item.album,
              year: item.year,
              durationMs: item.durationMs,
              isrc: item.isrc,
              sampleRateHz: item.sampleRateHz,
              bitDepth: item.bitDepth,
              bitrateKbps: item.bitrateKbps,
              updatedAt: item.updatedAt,
            },
          })
          .run();
      }
    });
    commitTx();

    // Recompute folder totals
    const allNow = this.ctx.db
      .select({
        lossless: localMusicTracks.lossless,
        fileSizeBytes: localMusicTracks.fileSizeBytes,
      })
      .from(localMusicTracks)
      .where(eq(localMusicTracks.folderId, id))
      .all();

    const trackCount = allNow.length;
    const losslessCount = allNow.filter((x) => Boolean(x.lossless)).length;
    const totalSizeBytes = allNow.reduce((acc, x) => acc + (x.fileSizeBytes || 0), 0);
    const durationMs = Math.max(1, Date.now() - startMs);

    this.ctx.db
      .update(localMusicFolders)
      .set({
        trackCount,
        losslessCount,
        totalSizeBytes,
        lastScannedAt: Date.now(),
        lastScanDurationMs: durationMs,
      })
      .where(eq(localMusicFolders.id, id))
      .run();

    const updatedFolderRow = this.ctx.db
      .select()
      .from(localMusicFolders)
      .where(eq(localMusicFolders.id, id))
      .get()!;

    return {
      folder: this.toFolderDto(updatedFolderRow),
      scannedFiles: discoveredFiles.length,
      addedOrUpdated,
      skippedUnchanged,
      removedMissing: toRemoveIds.length,
      durationMs,
      warnings,
    };
  }

  listFolderTracks(
    folderId: string,
    query: LocalMusicFolderTracksQuery,
  ): LocalMusicFolderTracksResponseDto {
    const folderRow = this.ctx.db
      .select()
      .from(localMusicFolders)
      .where(eq(localMusicFolders.id, folderId))
      .get();
    if (!folderRow) {
      throw new LocalFolderError('本地音乐目录不存在', 404);
    }

    const allRows = this.ctx.db
      .select()
      .from(localMusicTracks)
      .where(eq(localMusicTracks.folderId, folderId))
      .all();

    const qLower = query.q?.trim().toLowerCase() || '';
    const filtered = allRows
      .map((row) => this.toTrackDto(row, folderRow.folderPath))
      .filter((tr) => {
        if (query.losslessOnly && !tr.lossless) return false;
        if (qLower) {
          const hay = `${tr.title} ${tr.artists.join(' ')} ${tr.album ?? ''} ${tr.format} ${tr.relativePath}`.toLowerCase();
          if (!hay.includes(qLower)) return false;
        }
        return true;
      })
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    const total = filtered.length;
    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.max(1, Math.min(200, query.pageSize ?? 50));
    const start = (page - 1) * pageSize;

    return {
      folder: this.toFolderDto(folderRow),
      total,
      page,
      pageSize,
      tracks: filtered.slice(start, start + pageSize),
    };
  }

  getFolderAsTransferTracks(folderId: string): {
    folderName: string;
    tracks: ParsedTransferTrack[];
  } {
    const folderRow = this.ctx.db
      .select()
      .from(localMusicFolders)
      .where(eq(localMusicFolders.id, folderId))
      .get();
    if (!folderRow) {
      throw new LocalFolderError('本地音乐目录不存在', 404);
    }
    const rows = this.ctx.db
      .select()
      .from(localMusicTracks)
      .where(eq(localMusicTracks.folderId, folderId))
      .all();
    const tracks: ParsedTransferTrack[] = rows
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      .map((row, idx) => ({
        index: idx,
        title: row.title,
        artists: safeParseArtists(row.artistsJson),
        ...(row.album ? { album: row.album } : {}),
        ...(row.durationMs ? { durationMs: row.durationMs } : {}),
        ...(row.isrc ? { isrc: row.isrc } : {}),
      }));
    return { folderName: folderRow.name, tracks };
  }

  async matchPlaylistToFolder(
    folderId: string,
    input: MatchPlaylistToLocalFolderInput,
  ): Promise<MatchPlaylistToLocalFolderResultDto> {
    const folderRow = this.ctx.db
      .select()
      .from(localMusicFolders)
      .where(eq(localMusicFolders.id, folderId))
      .get();
    if (!folderRow) {
      throw new LocalFolderError('本地音乐目录不存在', 404);
    }

    let sourceAccount;
    try {
      sourceAccount = this.syncService.loadAccountContext(input.accountId);
    } catch {
      throw new LocalFolderError('源平台账号不存在', 404);
    }

    const adapter = this.adapters.get(sourceAccount.platform);
    const sourceTracks = await adapter.getPlaylistTracks(sourceAccount, input.playlistId);

    const localRows = this.ctx.db
      .select()
      .from(localMusicTracks)
      .where(eq(localMusicTracks.folderId, folderId))
      .all();
    const localDtos = localRows.map((r) => this.toTrackDto(r, folderRow.folderPath));

    const localByIsrc = new Map<string, LocalMusicTrackDto[]>();
    const localClassifications = new Map<string, string>();
    for (const loc of localDtos) {
      if (loc.isrc) {
        const key = loc.isrc.toUpperCase();
        const arr = localByIsrc.get(key) ?? [];
        arr.push(loc);
        localByIsrc.set(key, arr);
      }
      const cls = classifyTrackByRules({
        platform: 'navidrome',
        trackId: loc.id,
        title: loc.title,
        artists: loc.artists,
        album: loc.album ?? undefined,
      });
      localClassifications.set(loc.id, cls.versionType);
    }

    const items: LocalFolderMatchItemDto[] = [];
    const m3u8Lines: string[] = [
      '#EXTM3U',
      `#PLAYLIST:${input.playlistName?.trim() || input.playlistId}`,
    ];
    const missingTracks: CanonicalTrack[] = [];

    for (let i = 0; i < sourceTracks.length; i += 1) {
      const src = sourceTracks[i]!;
      const srcCls = classifyTrackByRules(src);

      // 1. Exact ISRC hit
      const isrcHits = src.isrc ? localByIsrc.get(src.isrc.toUpperCase()) : undefined;
      if (isrcHits && isrcHits.length > 0) {
        // Prefer lossless if multiple local copies share the ISRC
        const best = isrcHits.find((x) => x.lossless) ?? isrcHits[0]!;
        items.push({
          index: i,
          sourceTrack: src,
          matched: true,
          matchScore: 1,
          matchReason: `ISRC exact match (${best.format})`,
          localTrack: best,
        });
        const sec = best.durationMs ? Math.round(best.durationMs / 1000) : -1;
        m3u8Lines.push(`#EXTINF:${sec},${best.artists.join(', ')} - ${best.title}`);
        m3u8Lines.push(input.pathMode === 'relative' ? best.relativePath : best.absolutePath);
        continue;
      }

      // 2. Fuzzy title + artist + version + duration match
      let bestTrack: LocalMusicTrackDto | null = null;
      let bestScore = 0;

      for (const loc of localDtos) {
        const locCanonical: CanonicalTrack = {
          platform: 'navidrome',
          trackId: loc.id,
          title: loc.title,
          artists: loc.artists,
          ...(loc.album ? { album: loc.album } : {}),
          ...(loc.durationMs ? { durationMs: loc.durationMs } : {}),
          ...(loc.isrc ? { isrc: loc.isrc } : {}),
        };
        const tSim = titleSimilarity(src, locCanonical);
        if (tSim < 0.72) continue;
        const aSim = artistSimilarity(src.artists, loc.artists);
        if (src.artists.length > 0 && aSim < 0.45) continue;

        const locVer = localClassifications.get(loc.id) ?? 'UNKNOWN';
        const liveConflict =
          (srcCls.versionType === 'LIVE' && locVer === 'STUDIO') ||
          (srcCls.versionType === 'STUDIO' && locVer === 'LIVE');
        if (liveConflict) continue;

        let durBonus = 0;
        if (src.durationMs && loc.durationMs) {
          const diffSec = Math.abs(src.durationMs - loc.durationMs) / 1000;
          if (diffSec <= 5) durBonus = 0.08;
          else if (diffSec > 30) durBonus = -0.15;
        }
        const losslessBonus = loc.lossless ? 0.02 : 0;
        const score = Math.min(1, tSim * 0.62 + aSim * 0.38 + durBonus + losslessBonus);
        if (score > bestScore) {
          bestScore = score;
          bestTrack = loc;
        }
      }

      if (bestTrack && bestScore >= 0.78) {
        items.push({
          index: i,
          sourceTrack: src,
          matched: true,
          matchScore: Math.round(bestScore * 100) / 100,
          matchReason: `Metadata match ${Math.round(bestScore * 100)}% (${bestTrack.format})`,
          localTrack: bestTrack,
        });
        const sec = bestTrack.durationMs ? Math.round(bestTrack.durationMs / 1000) : -1;
        m3u8Lines.push(`#EXTINF:${sec},${bestTrack.artists.join(', ')} - ${bestTrack.title}`);
        m3u8Lines.push(
          input.pathMode === 'relative' ? bestTrack.relativePath : bestTrack.absolutePath,
        );
      } else {
        missingTracks.push(src);
        items.push({
          index: i,
          sourceTrack: src,
          matched: false,
          matchScore: bestTrack ? Math.round(bestScore * 100) / 100 : 0,
          matchReason: 'Not found in local music folder',
          localTrack: null,
          purchaseLinks: buildPurchaseLinks(src.title, src.artists),
        });
      }
    }

    const playlistLabel = input.playlistName?.trim() || input.playlistId;
    const matchedCount = items.filter((x) => x.matched).length;
    const missingCount = missingTracks.length;
    const matchRate =
      sourceTracks.length > 0 ? Math.round((matchedCount / sourceTracks.length) * 1000) / 10 : 0;

    // Generate clean Purchase Wishlist (Markdown & CSV) for missing tracks
    const wishlistMdLines = [
      `# Purchase Wishlist: ${playlistLabel}`,
      '',
      `- Local Folder: \`${folderRow.name}\` (${folderRow.folderPath})`,
      `- Matched Locally: ${matchedCount} / ${sourceTracks.length} (${matchRate}%)`,
      `- Missing Tracks to Acquire: ${missingCount}`,
      '',
      '| # | Title | Artists | Album | ISRC | Stores |',
      '| :--- | :--- | :--- | :--- | :--- | :--- |',
      ...missingTracks.map((tr, idx) => {
        const links = buildPurchaseLinks(tr.title, tr.artists);
        const safe = (s: string) => s.replace(/\|/g, '\\|');
        return `| ${idx + 1} | ${safe(tr.title)} | ${safe(tr.artists.join(' / '))} | ${safe(tr.album ?? '')} | ${tr.isrc ?? ''} | [Bandcamp](${links.bandcamp}) · [Qobuz](${links.qobuzStore}) · [Discogs](${links.discogs}) |`;
      }),
    ];

    const wishlistCsvLines = [
      ['Title', 'Artists', 'Album', 'ISRC', 'Bandcamp', 'Qobuz Store', 'Discogs'].join(','),
      ...missingTracks.map((tr) => {
        const links = buildPurchaseLinks(tr.title, tr.artists);
        return [
          tr.title,
          tr.artists.join('; '),
          tr.album ?? '',
          tr.isrc ?? '',
          links.bandcamp,
          links.qobuzStore,
          links.discogs,
        ]
          .map(escapeCsvCell)
          .join(',');
      }),
    ];

    return {
      folderId: folderRow.id,
      folderName: folderRow.name,
      folderPath: folderRow.folderPath,
      sourceAccountId: sourceAccount.id,
      sourcePlatform: sourceAccount.platform,
      sourcePlaylistId: input.playlistId,
      sourcePlaylistName: playlistLabel,
      totalTracks: sourceTracks.length,
      matchedCount,
      missingCount,
      matchRate,
      items,
      m3u8Content: `${m3u8Lines.join('\n')}\n`,
      m3u8FileName: sanitizeFileName(playlistLabel, 'm3u8'),
      wishlistMarkdown: `${wishlistMdLines.join('\n')}\n`,
      wishlistCsv: `\uFEFF${wishlistCsvLines.join('\n')}\n`,
    };
  }
}
