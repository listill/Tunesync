import OpenAI from 'openai';
import { eq, inArray } from 'drizzle-orm';
import {
  isVideoPlatform,
  type AiSettings,
  type CanonicalTrack,
  type MatchCandidate,
  type Platform,
  type ReviewAiTriageItemDto,
  type ReviewAiTriageRequest,
  type ReviewAiTriageResultDto,
  type ReviewBucket,
  type ReviewReason,
  type TrackVersionType,
} from '@tunesync/shared';
import {
  reviewQueue,
  syncRules,
  syncTrackMappings,
  trackCatalogCache,
  type DbContext,
} from '../db/index.js';
import { chunkArray } from '../adapters/base.js';
import { classifyTrackByRules, isUnwantedSpamCandidate } from './classifier/rules.js';
import {
  areTitlesMutuallyExclusive,
  artistSimilarity,
  buildArtistAliasLookup,
  detectArtistKnockoffPair,
  evaluatePreSyncSanityGuard,
  getEnglishArtistAlias,
  isCrossScriptArtistPair,
  titleSimilarity,
} from './matcher.js';
import type { SyncService } from './sync-engine.js';

/**
 * Returns true when a candidate is deterministically unrelated to the source track:
 * - Same-script mutually exclusive song title (e.g. same artist / same album different song:
 *   "说谎" vs "全世界谁倾听你", "枫" vs "布拉格广场", "Staring At You" vs "Love and War"),
 * - Unwanted karaoke/instrumental/cover spam, or
 * - Completely unrelated artist (same script with <15% artist similarity, or CJK artist that
 *   already has a known English alias like "林宥嘉 -> Yoga Lin" vs unrelated Latin "WilB da water").
 */
export function isObviouslyUnrelatedCandidate(
  sourceTrack: CanonicalTrack,
  cand: MatchCandidate,
): boolean {
  if (
    sourceTrack.isrc &&
    cand.track.isrc &&
    sourceTrack.isrc.toUpperCase() === cand.track.isrc.toUpperCase()
  ) {
    return false;
  }
  if (areTitlesMutuallyExclusive(sourceTrack, cand.track)) {
    return true;
  }
  // Cross-script 0%-title + >25s duration drift (e.g. homonymous band 动力火车 vs POWER STATION "Friend Zone Blues" +119s)
  if (
    !isVideoPlatform(cand.track.platform) &&
    titleSimilarity(sourceTrack, cand.track) < 0.15 &&
    sourceTrack.durationMs &&
    cand.track.durationMs &&
    Math.abs(sourceTrack.durationMs - cand.track.durationMs) / 1000 > 25
  ) {
    return true;
  }
  if (isUnwantedSpamCandidate(sourceTrack, cand.track, cand.versionType)) {
    return true;
  }
  if (!isVideoPlatform(cand.track.platform)) {
    if (detectArtistKnockoffPair(sourceTrack.artists, cand.track.artists).isKnockoff) {
      return true;
    }
    const artSim = artistSimilarity(sourceTrack.artists, cand.track.artists);
    if (artSim < 0.15) {
      const crossScript = isCrossScriptArtistPair(sourceTrack.artists, cand.track.artists);
      const hasKnownEnAlias = sourceTrack.artists.some((a) => Boolean(getEnglishArtistAlias(a)));
      if (!crossScript || hasKnownEnAlias) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Classifies a review queue row into one of 3 UX buckets:
 * - `resolved`: already handled (approved, ignored, or auto-archived)
 * - `unmatched`: 0 candidates, NOT_FOUND, low-score AI-rejected (< 48%), or items where EVERY
 *   candidate is deterministically a different song / unrelated artist
 * - `actionable`: genuine borderline items with plausible candidates requiring a decision
 */
export function classifyReviewBucket(params: {
  resolved: boolean;
  reason: string;
  matchScore: number;
  matchReason: string | null;
  candidates: MatchCandidate[];
  sourceTrack?: CanonicalTrack | null;
}): ReviewBucket {
  if (params.resolved) return 'resolved';
  if (params.reason === 'NOT_FOUND') return 'unmatched';
  if (params.candidates.length === 0) return 'unmatched';

  const topCandScore = params.candidates[0]?.score ?? 0;
  const effectiveScore = Math.max(params.matchScore || 0, topCandScore);
  const aiRejected = Boolean(params.matchReason && params.matchReason.includes('AI 认为候选均不匹配'));
  if (params.reason === 'LOW_CONFIDENCE' && (effectiveScore < 0.48 || (aiRejected && params.matchScore < 0.48))) {
    return 'unmatched';
  }
  if (
    params.reason === 'LOW_CONFIDENCE' &&
    params.sourceTrack &&
    params.candidates.every((c) => isObviouslyUnrelatedCandidate(params.sourceTrack!, c))
  ) {
    return 'unmatched';
  }
  return 'actionable';
}

function rowToCanonical(row: typeof trackCatalogCache.$inferSelect | undefined): CanonicalTrack | null {
  if (!row) return null;
  return {
    platform: row.platform as Platform,
    trackId: row.trackId,
    title: row.title,
    localizedTitles: row.localizedTitlesJson ? JSON.parse(row.localizedTitlesJson) : undefined,
    subtitle: row.subtitle ?? undefined,
    artists: JSON.parse(row.artistsJson) as string[],
    album: row.album ?? undefined,
    releaseDate: row.releaseDate ?? undefined,
    durationMs: row.durationMs ?? undefined,
    isrc: row.isrc ?? undefined,
    previewUrl: row.previewUrl ?? undefined,
    coverUrl: row.coverUrl ?? undefined,
    externalUrl: row.externalUrl ?? undefined,
    versionType: row.versionType as TrackVersionType,
    versionConfidence: row.versionConfidence,
  };
}

function compactTrackForTriage(track: CanonicalTrack) {
  return {
    platform: track.platform,
    title: track.title,
    artists: track.artists,
    ...(track.album ? { album: track.album } : {}),
    ...(track.releaseDate ? { releaseDate: track.releaseDate } : {}),
    ...(track.durationMs ? { durationSec: Math.round(track.durationMs / 1000) } : {}),
    ...(track.isrc ? { isrc: track.isrc } : {}),
    ...(track.channelName ? { channelName: track.channelName } : {}),
    ...(track.isOfficialChannel ? { isOfficialChannel: true } : {}),
    ...(typeof track.videoViewCount === 'number' ? { viewCount: track.videoViewCount } : {}),
    ...(track.videoZone ? { zone: track.videoZone } : {}),
    ...(track.videoMusicAttribution ? { musicAttribution: track.videoMusicAttribution } : {}),
    ...(track.videoTags && track.videoTags.length > 0 ? { tags: track.videoTags.slice(0, 5) } : {}),
  };
}

function extractJsonBlock(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

function isUnsupportedResponseFormatError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = (err as { status?: unknown }).status;
  if (status === 400 || status === 422) return true;
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b(401|403|429|500|502|503|504)\b|timeout|ECONNREFUSED|ENOTFOUND|AbortError/i.test(msg)) {
    return false;
  }
  return /response_format|json_object|unsupported.*format|HTTP 400|HTTP 422/i.test(msg);
}

interface PendingAiReviewWork {
  reviewId: string;
  ruleName: string;
  sourceTrack: CanonicalTrack;
  candidates: MatchCandidate[];
  targetIsVideo: boolean;
  versionPolicy: string;
}

interface BatchAiTriageHit {
  selectedCandidateIndex: number;
  confidence: number;
  reason: string;
}

async function runBatchLlmReviewTriage(
  settings: AiSettings,
  items: PendingAiReviewWork[],
): Promise<Map<string, BatchAiTriageHit>> {
  const out = new Map<string, BatchAiTriageHit>();
  if (settings.mode === 'disabled' || items.length === 0) return out;

  const baseURL =
    settings.mode === 'ollama'
      ? settings.baseUrl?.trim() || 'http://127.0.0.1:11434/v1'
      : settings.baseUrl?.trim() || 'https://api.openai.com/v1';
  const apiKey =
    settings.mode === 'ollama' ? settings.apiKey?.trim() || 'ollama' : settings.apiKey?.trim() || '';
  const model = settings.model?.trim() || (settings.mode === 'ollama' ? 'qwen2.5:3b' : 'gpt-4o-mini');

  const client = new OpenAI({ baseURL, apiKey, timeout: 45_000, maxRetries: 1 });

  const systemPrompt = [
    '你是专业音乐与视频音乐批量复审专家，帮助用户从待审核队列中自动通过高置信度正版匹配，并自动过滤山寨翻唱、不同歌或无版权项。',
    '铁律：',
    '1. 严禁匹配同音/近音/增减字山寨翻唱歌手！例如：姜姜 ≠ 蒋蒋、王菲 ≠ 王菲菲、林俊杰 ≠ 小林俊杰、陈奕迅 ≠ 陈一迅、周杰伦 ≠ 周杰轮、毛不易 ≠ 毛不二。此类必须返回 selectedCandidateIndex = -1。',
    '2. 简繁等价（失踪=失蹤），中英文艺名与译名（陈势安=Andrew Tan、晴天=Sunny Day）属于合法匹配，结合专辑名、时长、发行年与视频官号/播放量综合确认。',
    '3. 若候选中存在明确正版匹配（含官方 MV、- Topic 官方音源、原唱 Live 降级且符合规则），返回最佳下标与真实 confidence（0~1）。',
    '4. 若候选全部是翻唱、伴奏、DJ、不同歌或山寨歌手，必须返回 selectedCandidateIndex = -1 并给出简短原因。',
    '仅返回严格合法 JSON，格式：',
    '{"results":[{"index":0,"selectedCandidateIndex":0,"confidence":0.94,"reason":"简短中文原因"}]}',
  ].join('\n');

  const BATCH_SIZE = 15;
  for (const batch of chunkArray(items, BATCH_SIZE)) {
    const payload = {
      items: batch.map((it, idx) => ({
        index: idx,
        versionPolicy: it.versionPolicy,
        source: compactTrackForTriage(it.sourceTrack),
        candidates: it.candidates.slice(0, 4).map((c, cIdx) => ({
          candidateIndex: cIdx,
          ruleScore: c.score,
          versionType: c.versionType,
          ...compactTrackForTriage(c.track),
        })),
      })),
    };

    try {
      let completion;
      try {
        completion = await client.chat.completions.create({
          model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(payload) },
          ],
        });
      } catch (firstErr) {
        if (!isUnsupportedResponseFormatError(firstErr)) throw firstErr;
        completion = await client.chat.completions.create({
          model,
          temperature: 0.1,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(payload) },
          ],
        });
      }

      const content = completion.choices[0]?.message?.content;
      if (!content) continue;
      const parsed = JSON.parse(extractJsonBlock(content)) as {
        results?: Array<{
          index?: number;
          selectedCandidateIndex?: number;
          confidence?: number;
          reason?: string;
        }>;
      };
      for (const row of parsed.results ?? []) {
        if (typeof row.index !== 'number' || row.index < 0 || row.index >= batch.length) continue;
        const item = batch[row.index]!;
        const selIdx =
          typeof row.selectedCandidateIndex === 'number' && Number.isInteger(row.selectedCandidateIndex)
            ? row.selectedCandidateIndex
            : -1;
        const conf =
          typeof row.confidence === 'number' && Number.isFinite(row.confidence)
            ? Math.min(1, Math.max(0, row.confidence))
            : 0.5;
        const reason =
          typeof row.reason === 'string' && row.reason.trim()
            ? row.reason.trim().slice(0, 180)
            : selIdx >= 0
              ? 'AI 复审确认匹配'
              : 'AI 复审确认无合适匹配';
        out.set(item.reviewId, {
          selectedCandidateIndex: selIdx,
          confidence: conf,
          reason,
        });
      }
    } catch {
      // Non-fatal: keep item for human review if AI call fails
    }
  }

  return out;
}

/**
 * Runs deterministic + optional AI batch triage across unresolved review queue items.
 * Supports `dryRun: true` (preview counts & item plan) and `dryRun: false` (applies approvals & archives).
 */
export async function runReviewAiTriage(
  ctx: DbContext,
  syncService: SyncService,
  input: ReviewAiTriageRequest,
): Promise<ReviewAiTriageResultDto> {
  const dryRun = input.dryRun ?? true;
  const aiSettings = syncService.getAiSettings();
  const aiAvailable = aiSettings.mode !== 'disabled';
  const useAi = (input.useAi ?? true) && aiAvailable;
  const autoApproveThreshold = input.autoApproveThreshold ?? 0.85;
  const archiveUnmatched = input.archiveUnmatched ?? true;
  const maxAiItems = input.maxAiItems ?? 200;

  const unresolvedRows = ctx.db
    .select()
    .from(reviewQueue)
    .where(eq(reviewQueue.resolved, false))
    .all();

  if (unresolvedRows.length === 0) {
    return {
      dryRun,
      aiAvailable,
      aiUsed: false,
      ...(aiAvailable && aiSettings.model ? { aiModel: aiSettings.model } : {}),
      scanned: 0,
      autoApproveCount: 0,
      autoResolveDegradedCount: 0,
      autoArchiveUnmatchedCount: 0,
      keepForHumanCount: 0,
      appliedApprovedCount: 0,
      appliedArchivedCount: 0,
      failedCount: 0,
      items: [],
    };
  }

  const mappingIds = [...new Set(unresolvedRows.map((r) => r.mappingId))];
  const mappingMap = new Map<string, typeof syncTrackMappings.$inferSelect>();
  for (const chunk of chunkArray(mappingIds, 400)) {
    const rows = ctx.db
      .select()
      .from(syncTrackMappings)
      .where(inArray(syncTrackMappings.id, chunk))
      .all();
    for (const m of rows) mappingMap.set(m.id, m);
  }

  const rules = ctx.db.select().from(syncRules).all();
  const ruleMap = new Map(rules.map((r) => [r.id, r]));

  const sourceKeys = [...new Set([...mappingMap.values()].map((m) => m.sourceTrackKey))];
  const cacheMap = new Map<string, typeof trackCatalogCache.$inferSelect>();
  for (const chunk of chunkArray(sourceKeys, 400)) {
    const rows = ctx.db
      .select()
      .from(trackCatalogCache)
      .where(inArray(trackCatalogCache.cacheKey, chunk))
      .all();
    for (const c of rows) cacheMap.set(c.cacheKey, c);
  }

  const customAliasLookup = buildArtistAliasLookup(syncService.getArtistAliases());
  const blockedArtists = syncService.getBlockedCoverArtistsSet();

  const decisions: ReviewAiTriageItemDto[] = [];
  const pendingAi: PendingAiReviewWork[] = [];

  for (const row of unresolvedRows) {
    const mapping = mappingMap.get(row.mappingId);
    if (!mapping) continue;
    if (input.ruleId && mapping.ruleId !== input.ruleId) continue;

    const rule = ruleMap.get(mapping.ruleId);
    const ruleName = rule?.name ?? mapping.ruleId;
    const sourceTrack = rowToCanonical(cacheMap.get(mapping.sourceTrackKey));
    if (!sourceTrack) continue;

    let candidates: MatchCandidate[] = [];
    try {
      const parsed = JSON.parse(row.candidatesJson) as unknown;
      if (Array.isArray(parsed)) candidates = parsed as MatchCandidate[];
    } catch {
      candidates = [];
    }

    const bucket = classifyReviewBucket({
      resolved: row.resolved,
      reason: row.reason,
      matchScore: mapping.matchScore,
      matchReason: mapping.matchReason,
      candidates,
      sourceTrack,
    });
    if (input.bucket === 'actionable' && bucket !== 'actionable') continue;
    if (input.bucket === 'unmatched' && bucket !== 'unmatched') continue;

    const reason = row.reason as ReviewReason;

    // 1) Already-synced VERSION_DEGRADED item -> resolve cleanly (keeps target track synced)
    if (reason === 'VERSION_DEGRADED' && mapping.status === 'DEGRADED' && mapping.targetTrackKey) {
      decisions.push({
        reviewId: row.id,
        ruleName,
        sourceTitle: sourceTrack.title,
        sourceArtists: sourceTrack.artists,
        decision: 'AUTO_RESOLVE_DEGRADED',
        candidateIndex: null,
        confidence: mapping.matchScore || 0.85,
        usedAi: false,
        reason: '已按顺位完成版本降级同步，自动关闭冗余提醒',
      });
      continue;
    }

    // 2) Clear unmatched / 0-candidate / AI-already-rejected items -> archive out of inbox
    if (bucket === 'unmatched') {
      decisions.push({
        reviewId: row.id,
        ruleName,
        sourceTitle: sourceTrack.title,
        sourceArtists: sourceTrack.artists,
        decision: archiveUnmatched ? 'AUTO_ARCHIVE_UNMATCHED' : 'KEEP_FOR_HUMAN',
        candidateIndex: null,
        confidence: mapping.matchScore || 0,
        usedAi: false,
        reason:
          candidates.length === 0
            ? '目标平台无可用候选（无版权或被画质/时长过滤），自动归档'
            : mapping.matchReason || '置信度过低或 AI 已判定无匹配，自动归档',
      });
      continue;
    }

    // 3) Evaluate candidates deterministically with knockoff & sanity guards
    const targetIsVideo = candidates.some((c) => isVideoPlatform(c.track.platform));
    const srcVersion = classifyTrackByRules(sourceTrack).versionType;

    const validCandidateEntries = candidates
      .map((cand, idx) => {
        const blockReason = evaluatePreSyncSanityGuard({
          sourceTrack,
          sourceVersion: srcVersion,
          candidate: cand,
          isrcMatched: Boolean(
            sourceTrack.isrc &&
              cand.track.isrc &&
              sourceTrack.isrc.toUpperCase() === cand.track.isrc.toUpperCase(),
          ),
          dynamicAliases: [],
          customAliasLookup,
          blockedArtists,
          targetIsVideo,
        });
        const spam = isUnwantedSpamCandidate(sourceTrack, cand.track, cand.versionType);
        const exclusive = areTitlesMutuallyExclusive(sourceTrack, cand.track);
        return { cand, idx, blockReason, spam, exclusive };
      });

    const topValid = validCandidateEntries.find(
      (e) => !e.blockReason && !e.spam && !e.exclusive,
    );

    // All candidates failed knockoff / spam / mutually-exclusive / unrelated-artist guard -> archive as unmatched!
    if (
      !topValid &&
      validCandidateEntries.every(
        (e) =>
          e.spam ||
          e.exclusive ||
          isObviouslyUnrelatedCandidate(sourceTrack, e.cand) ||
          Boolean(e.blockReason?.includes('山寨')) ||
          Boolean(e.blockReason?.includes('拉黑')),
      )
    ) {
      decisions.push({
        reviewId: row.id,
        ruleName,
        sourceTitle: sourceTrack.title,
        sourceArtists: sourceTrack.artists,
        decision: archiveUnmatched ? 'AUTO_ARCHIVE_UNMATCHED' : 'KEEP_FOR_HUMAN',
        candidateIndex: null,
        confidence: 0,
        usedAi: false,
        reason: validCandidateEntries[0]?.blockReason || '所有候选均为翻唱/山寨或歌名不符，自动归档',
      });
      continue;
    }

    // High-confidence deterministic winner that passes all guards -> auto-approve!
    if (topValid && topValid.cand.score >= autoApproveThreshold && reason !== 'STRICT_MISMATCH') {
      decisions.push({
        reviewId: row.id,
        ruleName,
        sourceTitle: sourceTrack.title,
        sourceArtists: sourceTrack.artists,
        decision: 'AUTO_APPROVE',
        candidateIndex: topValid.idx,
        candidateTitle: topValid.cand.track.title,
        candidateArtists: topValid.cand.track.artists,
        confidence: topValid.cand.score,
        usedAi: false,
        reason: `规则复核高置信度 (${Math.round(topValid.cand.score * 100)}%) 且通过防山寨校验`,
      });
      continue;
    }

    // Queue for AI batch triage if enabled and within budget
    if (useAi && pendingAi.length < maxAiItems) {
      pendingAi.push({
        reviewId: row.id,
        ruleName,
        sourceTrack,
        candidates,
        targetIsVideo,
        versionPolicy: rule?.versionPolicy ?? 'PREFER_STUDIO',
      });
    } else {
      decisions.push({
        reviewId: row.id,
        ruleName,
        sourceTitle: sourceTrack.title,
        sourceArtists: sourceTrack.artists,
        decision: 'KEEP_FOR_HUMAN',
        candidateIndex: topValid?.idx ?? 0,
        candidateTitle: (topValid?.cand ?? candidates[0])?.track.title,
        candidateArtists: (topValid?.cand ?? candidates[0])?.track.artists,
        confidence: (topValid?.cand ?? candidates[0])?.score ?? 0,
        usedAi: false,
        reason: topValid ? '置信度处于灰色区间，留待人工核对' : (validCandidateEntries[0]?.blockReason ?? '需人工核对'),
      });
    }
  }

  let aiUsed = false;
  if (pendingAi.length > 0 && useAi) {
    aiUsed = true;
    const aiHits = await runBatchLlmReviewTriage(aiSettings, pendingAi);

    for (const work of pendingAi) {
      const hit = aiHits.get(work.reviewId);
      if (!hit) {
        decisions.push({
          reviewId: work.reviewId,
          ruleName: work.ruleName,
          sourceTitle: work.sourceTrack.title,
          sourceArtists: work.sourceTrack.artists,
          decision: 'KEEP_FOR_HUMAN',
          candidateIndex: 0,
          candidateTitle: work.candidates[0]?.track.title,
          candidateArtists: work.candidates[0]?.track.artists,
          confidence: work.candidates[0]?.score ?? 0,
          usedAi: true,
          reason: 'AI 未返回明确结论，保留供人工确认',
        });
        continue;
      }

      if (hit.selectedCandidateIndex === -1) {
        decisions.push({
          reviewId: work.reviewId,
          ruleName: work.ruleName,
          sourceTitle: work.sourceTrack.title,
          sourceArtists: work.sourceTrack.artists,
          decision: archiveUnmatched ? 'AUTO_ARCHIVE_UNMATCHED' : 'KEEP_FOR_HUMAN',
          candidateIndex: null,
          confidence: hit.confidence,
          usedAi: true,
          reason: `AI 复审排除：${hit.reason}`,
        });
        continue;
      }

      const chosen = work.candidates[hit.selectedCandidateIndex];
      if (!chosen) {
        decisions.push({
          reviewId: work.reviewId,
          ruleName: work.ruleName,
          sourceTitle: work.sourceTrack.title,
          sourceArtists: work.sourceTrack.artists,
          decision: 'KEEP_FOR_HUMAN',
          candidateIndex: 0,
          confidence: 0,
          usedAi: true,
          reason: 'AI 返回下标越界，保留人工核对',
        });
        continue;
      }

      // Deterministic safety gate on AI's pick (blocks knockoff singers & hallucinations!)
      const srcVersion = classifyTrackByRules(work.sourceTrack).versionType;
      const sanityBlock = evaluatePreSyncSanityGuard({
        sourceTrack: work.sourceTrack,
        sourceVersion: srcVersion,
        candidate: chosen,
        isrcMatched: Boolean(
          work.sourceTrack.isrc &&
            chosen.track.isrc &&
            work.sourceTrack.isrc.toUpperCase() === chosen.track.isrc.toUpperCase(),
        ),
        dynamicAliases: [],
        customAliasLookup,
        blockedArtists,
        targetIsVideo: work.targetIsVideo,
      });
      const mutuallyExcl = areTitlesMutuallyExclusive(work.sourceTrack, chosen.track);
      const spam = isUnwantedSpamCandidate(work.sourceTrack, chosen.track, chosen.versionType);

      if (sanityBlock || mutuallyExcl || spam) {
        decisions.push({
          reviewId: work.reviewId,
          ruleName: work.ruleName,
          sourceTitle: work.sourceTrack.title,
          sourceArtists: work.sourceTrack.artists,
          decision: 'KEEP_FOR_HUMAN',
          candidateIndex: hit.selectedCandidateIndex,
          candidateTitle: chosen.track.title,
          candidateArtists: chosen.track.artists,
          confidence: hit.confidence,
          usedAi: true,
          reason: sanityBlock || '安全护栏拦截了 AI 推荐候选，留待人工复核',
        });
        continue;
      }

      if (hit.confidence >= autoApproveThreshold) {
        decisions.push({
          reviewId: work.reviewId,
          ruleName: work.ruleName,
          sourceTitle: work.sourceTrack.title,
          sourceArtists: work.sourceTrack.artists,
          decision: 'AUTO_APPROVE',
          candidateIndex: hit.selectedCandidateIndex,
          candidateTitle: chosen.track.title,
          candidateArtists: chosen.track.artists,
          confidence: hit.confidence,
          usedAi: true,
          reason: `AI 复审通过 (${Math.round(hit.confidence * 100)}%)：${hit.reason}`,
        });
      } else {
        decisions.push({
          reviewId: work.reviewId,
          ruleName: work.ruleName,
          sourceTitle: work.sourceTrack.title,
          sourceArtists: work.sourceTrack.artists,
          decision: 'KEEP_FOR_HUMAN',
          candidateIndex: hit.selectedCandidateIndex,
          candidateTitle: chosen.track.title,
          candidateArtists: chosen.track.artists,
          confidence: hit.confidence,
          usedAi: true,
          reason: `AI 置信度不足 (${Math.round(hit.confidence * 100)}%)：${hit.reason}`,
        });
      }
    }
  }

  let autoApproveCount = 0;
  let autoResolveDegradedCount = 0;
  let autoArchiveUnmatchedCount = 0;
  let keepForHumanCount = 0;
  let appliedApprovedCount = 0;
  let appliedArchivedCount = 0;
  let failedCount = 0;

  for (const d of decisions) {
    if (d.decision === 'AUTO_APPROVE') autoApproveCount++;
    else if (d.decision === 'AUTO_RESOLVE_DEGRADED') autoResolveDegradedCount++;
    else if (d.decision === 'AUTO_ARCHIVE_UNMATCHED') autoArchiveUnmatchedCount++;
    else keepForHumanCount++;
  }

  if (!dryRun) {
    const now = Date.now();
    for (const d of decisions) {
      if (d.decision === 'KEEP_FOR_HUMAN') continue;
      try {
        if (d.decision === 'AUTO_APPROVE' && d.candidateIndex !== null) {
          await syncService.resolveReview(d.reviewId, {
            action: 'select_candidate',
            candidateIndex: d.candidateIndex,
          });
          d.applied = true;
          appliedApprovedCount++;
        } else if (d.decision === 'AUTO_RESOLVE_DEGRADED') {
          ctx.db
            .update(reviewQueue)
            .set({ resolved: true })
            .where(eq(reviewQueue.id, d.reviewId))
            .run();
          d.applied = true;
          appliedArchivedCount++;
        } else if (d.decision === 'AUTO_ARCHIVE_UNMATCHED') {
          const rev = ctx.db
            .select({ mappingId: reviewQueue.mappingId })
            .from(reviewQueue)
            .where(eq(reviewQueue.id, d.reviewId))
            .get();
          if (rev) {
            ctx.db
              .update(syncTrackMappings)
              .set({
                status: 'IGNORED',
                matchReason: d.reason,
                lastSyncedAt: now,
              })
              .where(eq(syncTrackMappings.id, rev.mappingId))
              .run();
          }
          ctx.db
            .update(reviewQueue)
            .set({ resolved: true })
            .where(eq(reviewQueue.id, d.reviewId))
            .run();
          d.applied = true;
          appliedArchivedCount++;
        }
      } catch (err) {
        d.applied = false;
        d.error = err instanceof Error ? err.message : String(err);
        failedCount++;
      }
    }
  }

  const decisionPriority: Record<string, number> = {
    AUTO_APPROVE: 0,
    KEEP_FOR_HUMAN: 1,
    AUTO_RESOLVE_DEGRADED: 2,
    AUTO_ARCHIVE_UNMATCHED: 3,
  };
  const sortedDecisions = [...decisions].sort(
    (a, b) =>
      (decisionPriority[a.decision] ?? 9) - (decisionPriority[b.decision] ?? 9) ||
      b.confidence - a.confidence,
  );

  return {
    dryRun,
    aiAvailable,
    aiUsed,
    ...(aiAvailable && aiSettings.model ? { aiModel: aiSettings.model } : {}),
    scanned: decisions.length,
    autoApproveCount,
    autoResolveDegradedCount,
    autoArchiveUnmatchedCount,
    keepForHumanCount,
    appliedApprovedCount,
    appliedArchivedCount,
    failedCount,
    items: sortedDecisions,
  };
}
