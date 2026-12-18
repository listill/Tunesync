import type { FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  CanonicalTrackSchema,
  EphemeralPlaylistKindSchema,
  LibraryAuditCategorySchema,
  LibraryAuditRemoveItemSchema,
  LibraryAuditScopeSchema,
  LibraryOrganizeActionSchema,
  MusicContentCategorySchema,
  MusicContentVerdictSchema,
  PlatformSchema,
  PreferredCreatorSchema,
  ScrobbleRangeSchema,
  SmartPlaylistFilterSchema,
  SyncModeSchema,
  VersionPolicySchema,
  VideoContentModeSchema,
  VideoMatchOptionsSchema,
  type RuleDiffDto,
} from '@tunesync/shared';
import { getAppVersion, getSystemVersionStatus } from './version.js';

export const MCP_TOOL_COUNT = 62;

export interface McpRuntimeDeps {
  app: FastifyInstance;
  internalSecret: string;
  isReadOnly: () => boolean;
}

interface InternalApiResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T;
  error?: string;
}

function formatJsonResult(data: unknown, isError = false) {
  return {
    isError,
    content: [
      {
        type: 'text' as const,
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

function readOnlyBlockedResult() {
  return formatJsonResult(
    {
      error:
        'Tunesync MCP server is currently in read-only mode. Disable read-only mode in Settings -> MCP to allow write operations.',
      code: 'MCP_READ_ONLY',
    },
    true,
  );
}

async function callInternalApi<T = unknown>(
  deps: McpRuntimeDeps,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
): Promise<InternalApiResult<T>> {
  const headers: Record<string, string> = {
    'x-tunesync-mcp-internal': deps.internalSecret,
    accept: 'application/json',
  };
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
  }

  const res = await deps.app.inject({
    method,
    url,
    headers,
    payload: payload !== undefined ? JSON.stringify(payload) : undefined,
  });

  let parsed: unknown = null;
  const contentType = String(res.headers['content-type'] ?? '');
  if (contentType.includes('application/json')) {
    try {
      parsed = res.json();
    } catch {
      parsed = res.body;
    }
  } else {
    parsed = res.body;
  }

  if (res.statusCode >= 200 && res.statusCode < 300) {
    return { ok: true, status: res.statusCode, data: parsed as T };
  }

  const errObj = parsed as { error?: unknown; message?: unknown } | null;
  const errMsg =
    typeof errObj?.error === 'string'
      ? errObj.error
      : typeof errObj?.message === 'string'
        ? errObj.message
        : errObj?.error
          ? JSON.stringify(errObj.error)
          : `HTTP ${res.statusCode}`;

  return {
    ok: false,
    status: res.statusCode,
    data: parsed as T,
    error: errMsg,
  };
}

function toToolResponse<T>(res: InternalApiResult<T>) {
  if (res.ok) {
    return formatJsonResult(res.data, false);
  }
  return formatJsonResult({ error: res.error ?? `HTTP ${res.status}`, status: res.status }, true);
}

const ACCOUNT_CONNECT_ENDPOINTS: Record<string, string> = {
  qqmusic: '/api/accounts/qqmusic',
  netease: '/api/accounts/netease',
  youtube_music: '/api/accounts/youtubemusic',
  apple_music: '/api/accounts/applemusic',
  spotify: '/api/accounts/spotify',
  navidrome: '/api/accounts/navidrome/connect',
  jellyfin: '/api/accounts/jellyfin/connect',
  plex: '/api/accounts/plex/connect',
  tidal: '/api/accounts/tidal/connect',
  deezer: '/api/accounts/deezer/connect',
  qobuz: '/api/accounts/qobuz/connect',
  bilibili: '/api/accounts/bilibili/connect',
  youtube: '/api/accounts/youtube/connect',
};

export function createTunesyncMcpServer(deps: McpRuntimeDeps): McpServer {
  const server = new McpServer(
    {
      name: 'tunesync',
      version: getAppVersion(),
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  // ===========================================================================
  // 1. System & Overview Tools (1)
  // ===========================================================================
  server.registerTool(
    'get_system_status',
    {
      title: 'Get System Status',
      description:
        'Get Tunesync server version, update availability, connected account summary, active sync rules, pending review count, and open dead tracks count.',
      inputSchema: {
        checkUpdate: z
          .boolean()
          .optional()
          .describe('Force a fresh check against GitHub Releases for newer versions'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ checkUpdate }) => {
      const [versionStatus, accountsRes, rulesRes, reviewsRes, deadRes] = await Promise.all([
        getSystemVersionStatus({ force: Boolean(checkUpdate) }),
        callInternalApi<Array<{ healthStatus: string; platform: string }>>(deps, 'GET', '/api/accounts'),
        callInternalApi<Array<{ enabled: boolean; isRunning?: boolean }>>(deps, 'GET', '/api/rules'),
        callInternalApi<unknown[]>(deps, 'GET', '/api/reviews?resolved=false'),
        callInternalApi<{ summary?: { open?: number } }>(deps, 'GET', '/api/dead-tracks/status'),
      ]);

      const accounts = accountsRes.ok ? accountsRes.data : [];
      const rules = rulesRes.ok ? rulesRes.data : [];
      const pendingReviews = reviewsRes.ok ? reviewsRes.data.length : 0;
      const openDeadTracks = deadRes.ok ? (deadRes.data.summary?.open ?? 0) : 0;

      return formatJsonResult({
        version: versionStatus,
        mcpReadOnly: deps.isReadOnly(),
        summary: {
          totalAccounts: accounts.length,
          activeAccounts: accounts.filter((a) => a.healthStatus === 'ACTIVE').length,
          totalRules: rules.length,
          enabledRules: rules.filter((r) => r.enabled).length,
          runningRules: rules.filter((r) => r.isRunning).length,
          pendingReviews,
          openDeadTracks,
        },
      });
    },
  );

  // ===========================================================================
  // 2. Account & Playlist Management Tools (8)
  // ===========================================================================
  server.registerTool(
    'list_accounts',
    {
      title: 'List Connected Accounts',
      description:
        'List all connected music platform and local media library accounts (without exposing raw credentials).',
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => toToolResponse(await callInternalApi(deps, 'GET', '/api/accounts')),
  );

  server.registerTool(
    'add_account',
    {
      title: 'Add Music Platform Account',
      description:
        'Connect a new music platform, video music platform, or local media library account (supports all 13 platforms: qqmusic, netease, spotify, apple_music, youtube_music, tidal, deezer, qobuz, bilibili, youtube, navidrome, jellyfin, plex). Credentials are encrypted locally and never returned in responses.',
      inputSchema: {
        platform: PlatformSchema.describe('Target music platform identifier'),
        displayName: z.string().min(1).max(80).describe('Friendly account display name'),
        payload: z
          .record(z.unknown())
          .describe(
            'Platform-specific connection fields (e.g. { mode: "cookie" | "public_only", cookie } for qqmusic/netease/bilibili/youtube; { developerToken, musicUserToken, storefront } for apple_music; { clientId } for spotify; { serverUrl, username, password } for navidrome; { serverUrl, apiKey, userId } for jellyfin; { serverUrl, token } for plex; { authMode, accessToken } for deezer; { authMode, userAuthToken } or { authMode: "login", email, password } for qobuz; { clientId } for tidal).',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ platform, displayName, payload }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      const endpoint = ACCOUNT_CONNECT_ENDPOINTS[platform];
      if (!endpoint) {
        return formatJsonResult({ error: `Unsupported platform: ${platform}` }, true);
      }
      const res = await callInternalApi(deps, 'POST', endpoint, {
        ...payload,
        displayName,
      });
      return toToolResponse(res);
    },
  );

  server.registerTool(
    'update_account_credentials',
    {
      title: 'Update Account Credentials In-Place',
      description:
        'Refresh expired cookies/tokens or update displayName/storefront for an existing account without breaking sync rules or track mappings.',
      inputSchema: {
        accountId: z.string().min(1).describe('Existing account ID'),
        payload: z
          .record(z.unknown())
          .describe('Fields to update (e.g. displayName, cookie, developerToken, musicUserToken, accessToken, serverUrl, password, apiKey, token).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ accountId, payload }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(
          deps,
          'PATCH',
          `/api/accounts/${encodeURIComponent(accountId)}/credentials`,
          payload,
        ),
      );
    },
  );

  server.registerTool(
    'check_account_health',
    {
      title: 'Check Account Auth Health',
      description: 'Verify whether an account session/token is still active and update its health status.',
      inputSchema: {
        accountId: z.string().min(1).describe('Account ID to verify'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ accountId }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', `/api/accounts/${encodeURIComponent(accountId)}/check`),
      );
    },
  );

  server.registerTool(
    'get_oauth_url',
    {
      title: 'Get OAuth Authorization URL',
      description:
        'Generate a browser OAuth 2.0 PKCE authorization URL for a Spotify or Tidal account so the user can sign in once.',
      inputSchema: {
        accountId: z.string().min(1).describe('Spotify or Tidal account ID'),
        platform: z.enum(['spotify', 'tidal']).describe('OAuth platform'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ accountId, platform }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(
          deps,
          'GET',
          `/api/accounts/${encodeURIComponent(accountId)}/${platform}/auth-url`,
        ),
      );
    },
  );

  server.registerTool(
    'delete_account',
    {
      title: 'Delete Account',
      description:
        'Permanently delete a connected account and cascade-delete its associated sync rules. Confirm with the user before calling.',
      inputSchema: {
        accountId: z.string().min(1).describe('Account ID to delete'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ accountId }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'DELETE', `/api/accounts/${encodeURIComponent(accountId)}`),
      );
    },
  );

  server.registerTool(
    'list_playlists',
    {
      title: 'List Account Playlists',
      description: 'Fetch all readable playlists for a connected music platform or local media library account.',
      inputSchema: {
        accountId: z.string().min(1).describe('Account ID'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ accountId }) =>
      toToolResponse(
        await callInternalApi(
          deps,
          'GET',
          `/api/accounts/${encodeURIComponent(accountId)}/playlists`,
        ),
      ),
  );

  server.registerTool(
    'create_playlist',
    {
      title: 'Create Playlist',
      description: 'Create a new playlist on a connected music platform or local media server.',
      inputSchema: {
        accountId: z.string().min(1).describe('Target account ID'),
        name: z.string().min(1).max(120).describe('New playlist name'),
        description: z.string().max(400).optional().describe('Optional playlist description'),
        isPublic: z.boolean().optional().describe('Whether the playlist should be public (default false)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ accountId, name, description, isPublic }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(
          deps,
          'POST',
          `/api/accounts/${encodeURIComponent(accountId)}/playlists`,
          { name, description, isPublic },
        ),
      );
    },
  );

  // ===========================================================================
  // 3. Sync Rules, Execution, Live Diff & Safe Deduplication Tools (9)
  // ===========================================================================
  server.registerTool(
    'list_sync_rules',
    {
      title: 'List Sync Rules',
      description:
        'List all configured playlist synchronization rules, including sync modes, version policies, multi-source setups, schedules, and last run status.',
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => toToolResponse(await callInternalApi(deps, 'GET', '/api/rules')),
  );

  server.registerTool(
    'create_sync_rule',
    {
      title: 'Create Sync Rule',
      description:
        'Create a new playlist sync rule supporting APPEND_ONLY, MIRROR, BIDIRECTIONAL, and Multi-Source (N -> 1 via extraSources).',
      inputSchema: {
        name: z.string().min(1).max(120).describe('Rule name'),
        sourceAccountId: z.string().min(1).describe('Primary source account ID'),
        sourcePlaylistId: z.string().min(1).describe('Primary source playlist ID or URL'),
        sourcePlaylistName: z.string().optional(),
        extraSources: z
          .array(
            z.object({
              accountId: z.string().min(1),
              playlistId: z.string().min(1),
              playlistName: z.string().nullable().optional(),
            }),
          )
          .optional()
          .describe('Optional additional source playlists for N -> 1 aggregation (APPEND_ONLY or MIRROR only)'),
        targetAccountId: z.string().min(1).describe('Target account ID'),
        targetPlaylistId: z.string().min(1).describe('Target playlist ID or URL'),
        targetPlaylistName: z.string().optional(),
        syncMode: SyncModeSchema.optional().default('APPEND_ONLY'),
        versionPolicy: VersionPolicySchema.optional().default('PREFER_STUDIO'),
        pollIntervalMinutes: z.number().int().min(0).max(10080).optional().default(30),
        enabled: z.boolean().optional().default(true),
        skipInstrumental: z.boolean().optional().default(false),
        skipRemix: z.boolean().optional().default(false),
        skipNonMusic: z
          .boolean()
          .optional()
          .default(false)
          .describe('Auto-exclude non-music videos (podcasts, vlogs, commentary, tutorials) via AI + rules'),
        includeUnavailable: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'Allow matching platform-unavailable (copyright-grey) candidates as a fallback when no playable version is available',
          ),
        excludeKeywords: z.string().optional(),
        deleteCircuitRatio: z.number().int().min(5).max(100).optional().default(30),
        videoOptions: VideoMatchOptionsSchema.optional().describe(
          'Optional video matching preferences when targeting bilibili or youtube (contentPriorities, contentMode, preferOfficialLabels, preferredCreators, blockedCreators, strictCreatorsOnly, preferSinglePart, minQuality)',
        ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(await callInternalApi(deps, 'POST', '/api/rules', args));
    },
  );

  server.registerTool(
    'update_sync_rule',
    {
      title: 'Update Sync Rule',
      description:
        'Update an existing sync rule (enable/disable, change syncMode, versionPolicy, pollIntervalMinutes, filters, or extraSources).',
      inputSchema: {
        ruleId: z.string().min(1).describe('Sync rule ID'),
        updates: z.record(z.unknown()).describe('Partial rule fields to update'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ ruleId, updates }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'PATCH', `/api/rules/${encodeURIComponent(ruleId)}`, updates),
      );
    },
  );

  server.registerTool(
    'delete_sync_rule',
    {
      title: 'Delete Sync Rule',
      description:
        'Delete a sync rule and its local mapping history (does not delete playlists on music platforms).',
      inputSchema: {
        ruleId: z.string().min(1).describe('Sync rule ID to delete'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ ruleId }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'DELETE', `/api/rules/${encodeURIComponent(ruleId)}`),
      );
    },
  );

  server.registerTool(
    'run_sync',
    {
      title: 'Run Sync or Dry Run',
      description:
        'Execute a playlist sync rule immediately, or run a safe read-only dry-run preview when dryRun=true.',
      inputSchema: {
        ruleId: z.string().min(1).describe('Sync rule ID'),
        dryRun: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, previews planned changes without modifying any playlist'),
        force: z
          .boolean()
          .optional()
          .default(false)
          .describe('Force re-evaluation even if playlist fingerprint is unchanged'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ ruleId, dryRun, force }) => {
      if (dryRun) {
        return toToolResponse(
          await callInternalApi(deps, 'POST', `/api/rules/${encodeURIComponent(ruleId)}/dry-run`),
        );
      }
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', `/api/rules/${encodeURIComponent(ruleId)}/sync`, {
          force,
        }),
      );
    },
  );

  server.registerTool(
    'sync_all_rules',
    {
      title: 'Sync All Enabled Rules',
      description: 'Trigger a batch sync across all enabled rules (or a specific list of ruleIds).',
      inputSchema: {
        ruleIds: z.array(z.string().min(1)).optional().describe('Optional subset of rule IDs to sync'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ ruleIds }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/rules/sync-all', { ruleIds }),
      );
    },
  );

  server.registerTool(
    'cancel_sync',
    {
      title: 'Cancel Running Sync',
      description: 'Gracefully cancel an in-progress sync rule after saving completed batches.',
      inputSchema: {
        ruleId: z.string().min(1).describe('Sync rule ID currently running'),
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async ({ ruleId }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', `/api/rules/${encodeURIComponent(ruleId)}/cancel`),
      );
    },
  );

  server.registerTool(
    'list_sync_runs',
    {
      title: 'List Sync History Runs',
      description: 'Retrieve recent sync execution runs with added/removed/degraded/review/notFound counts and errors.',
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().default(20),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ limit }) => {
      const res = await callInternalApi<unknown[]>(deps, 'GET', '/api/runs');
      if (!res.ok) return toToolResponse(res);
      return formatJsonResult(res.data.slice(0, limit));
    },
  );

  server.registerTool(
    'diff_and_deduplicate_rule',
    {
      title: 'Diff & Safely Deduplicate Playlist Rule',
      description:
        'Inspect real-time differences and duplicate tracks on a sync rule. Set action="diff" to inspect missing/target-only/duplicate tracks, or action="deduplicate" (with dryRun=true first, then dryRun=false) to safely remove duplicate tracks while preserving the primary edition.',
      inputSchema: {
        ruleId: z.string().min(1).describe('Sync rule ID'),
        action: z.enum(['diff', 'deduplicate']).default('diff'),
        side: z
          .enum(['TARGET', 'SOURCE', 'BOTH'])
          .optional()
          .default('TARGET')
          .describe('Which playlist side to deduplicate when action="deduplicate"'),
        dryRun: z
          .boolean()
          .optional()
          .default(true)
          .describe('When action="deduplicate", preview duplicate removals without deleting unless set to false'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ ruleId, action, side, dryRun }) => {
      const diffRes = await callInternalApi<RuleDiffDto>(
        deps,
        'GET',
        `/api/rules/${encodeURIComponent(ruleId)}/diff`,
      );
      if (!diffRes.ok) return toToolResponse(diffRes);
      const diff = diffRes.data;
      const sourceDuplicates = diff.duplicateInSource ?? [];
      const targetDuplicates = diff.duplicateInTarget ?? [];

      if (action === 'diff') {
        return formatJsonResult({
          ruleId: diff.ruleId,
          ruleName: diff.ruleName,
          sourcePlatform: diff.sourcePlatform,
          targetPlatform: diff.targetPlatform,
          sourceCount: diff.sourceCount,
          targetCount: diff.targetCount,
          matchedCount: diff.matchedCount,
          onlyInSourceCount: diff.onlyInSource.length,
          onlyInTargetCount: diff.onlyInTarget.length,
          duplicateInSourceCount: sourceDuplicates.length,
          duplicateInTargetCount: targetDuplicates.length,
          onlyInSourceSample: diff.onlyInSource.slice(0, 30),
          onlyInTargetSample: diff.onlyInTarget.slice(0, 30),
          duplicateInSource: sourceDuplicates,
          duplicateInTarget: targetDuplicates,
        });
      }

      const plan: Array<{
        side: 'SOURCE' | 'TARGET';
        trackIds: string[];
        keepOneTrackIds: string[];
        tracks: Array<{
          trackId: string;
          title: string;
          artists: string[];
          sameTrackIdDuplicate: boolean;
          reason: string;
        }>;
      }> = [];

      const collectSidePlan = (
        sideName: 'SOURCE' | 'TARGET',
        dupes: typeof targetDuplicates,
      ) => {
        if (dupes.length === 0) return;
        const trackIds = [...new Set(dupes.map((d) => d.track.trackId))];
        const keepOneTrackIds = [
          ...new Set(dupes.filter((d) => d.sameTrackIdDuplicate).map((d) => d.track.trackId)),
        ];
        plan.push({
          side: sideName,
          trackIds,
          keepOneTrackIds,
          tracks: dupes.map((d) => ({
            trackId: d.track.trackId,
            title: d.track.title,
            artists: d.track.artists,
            sameTrackIdDuplicate: Boolean(d.sameTrackIdDuplicate),
            reason: d.reason,
          })),
        });
      };

      if (side === 'TARGET' || side === 'BOTH') {
        collectSidePlan('TARGET', targetDuplicates);
      }
      if (side === 'SOURCE' || side === 'BOTH') {
        collectSidePlan('SOURCE', sourceDuplicates);
      }

      if (dryRun || plan.length === 0) {
        return formatJsonResult({
          dryRun: true,
          ruleId,
          totalDuplicateTracksFound: plan.reduce((acc, p) => acc + p.trackIds.length, 0),
          plan,
        });
      }

      if (deps.isReadOnly()) return readOnlyBlockedResult();

      const results = [];
      for (const item of plan) {
        const remRes = await callInternalApi(
          deps,
          'POST',
          `/api/rules/${encodeURIComponent(ruleId)}/diff/remove-tracks`,
          {
            side: item.side,
            trackIds: item.trackIds,
            keepOneTrackIds: item.keepOneTrackIds.length > 0 ? item.keepOneTrackIds : undefined,
          },
        );
        results.push({
          side: item.side,
          requestedCount: item.trackIds.length,
          keepOneCount: item.keepOneTrackIds.length,
          ok: remRes.ok,
          result: remRes.ok ? remRes.data : remRes.error,
        });
      }
      return formatJsonResult({ dryRun: false, ruleId, results });
    },
  );

  // ===========================================================================
  // 4. Review Queue Automation Tools (4)
  // ===========================================================================
  server.registerTool(
    'list_reviews',
    {
      title: 'List Review Queue Items',
      description:
        'List pending (or resolved) manual review queue items along with source track metadata, ranked target candidates, and confidence scores.',
      inputSchema: {
        resolved: z.boolean().optional().default(false),
        limit: z.number().int().min(1).max(200).optional().default(50),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ resolved, limit }) => {
      const res = await callInternalApi<unknown[]>(
        deps,
        'GET',
        `/api/reviews?resolved=${resolved ? 'true' : 'false'}`,
      );
      if (!res.ok) return toToolResponse(res);
      return formatJsonResult({ total: res.data.length, items: res.data.slice(0, limit) });
    },
  );

  server.registerTool(
    'resolve_review',
    {
      title: 'Approve or Ignore Review Item',
      description:
        'Resolve a single pending review item by approving a candidate track (by targetTrackId) or ignoring it.',
      inputSchema: {
        reviewId: z.string().min(1).describe('Review item ID'),
        action: z.enum(['approve', 'ignore']),
        targetTrackId: z
          .string()
          .optional()
          .describe('Target track ID to approve (defaults to top candidate if omitted)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ reviewId, action, targetTrackId }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(
          deps,
          'POST',
          `/api/reviews/${encodeURIComponent(reviewId)}/resolve`,
          { action, targetTrackId },
        ),
      );
    },
  );

  server.registerTool(
    'batch_approve_reviews',
    {
      title: 'Batch Resolve Reviews by ID or Score Threshold',
      description:
        'Batch approve or ignore multiple pending review items by explicit reviewIds, OR automatically approve all pending items whose top candidate score meets minScore (e.g. 0.85 for >=85%).',
      inputSchema: {
        action: z.enum(['approve_top', 'ignore']).default('approve_top'),
        reviewIds: z.array(z.string().min(1)).optional().describe('Explicit review IDs to process'),
        minScore: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe('When reviewIds is omitted and action="approve_top", auto-select pending items with top candidate score >= minScore (e.g. 0.85)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ action, reviewIds, minScore }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      let targetIds = reviewIds ?? [];

      if (targetIds.length === 0 && minScore !== undefined && action === 'approve_top') {
        const listRes = await callInternalApi<
          Array<{ id: string; candidates?: Array<{ score?: number }> }>
        >(deps, 'GET', '/api/reviews?resolved=false');
        if (!listRes.ok) return toToolResponse(listRes);
        targetIds = listRes.data
          .filter((item) => {
            const topScore = item.candidates?.[0]?.score ?? 0;
            return topScore >= minScore;
          })
          .map((item) => item.id);
      }

      if (targetIds.length === 0) {
        return formatJsonResult({ matched: 0, succeeded: 0, message: 'No matching review items found' });
      }

      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/reviews/batch-resolve', {
          reviewIds: targetIds,
          action,
        }),
      );
    },
  );

  server.registerTool(
    'ai_triage_review_queue',
    {
      title: 'AI Batch Triage Review Queue',
      description:
        'Runs deterministic knockoff/degraded cleanup + optional batch AI review across unresolved review queue items. Default dryRun=true previews auto-approvals and unmatched archives before applying.',
      inputSchema: {
        ruleId: z.string().optional().describe('Optional rule ID filter'),
        bucket: z.enum(['actionable', 'unmatched', 'all_unresolved']).default('all_unresolved'),
        dryRun: z.boolean().default(true).describe('When true, previews decisions without modifying playlists or DB'),
        useAi: z.boolean().default(true).describe('Use configured AI model for borderline items'),
        autoApproveThreshold: z.number().min(0.75).max(0.99).default(0.85),
        archiveUnmatched: z.boolean().default(true),
        maxAiItems: z.number().int().min(1).max(500).default(200),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (!args.dryRun && deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(await callInternalApi(deps, 'POST', '/api/reviews/ai-triage', args));
    },
  );

  server.registerTool(
    'search_account_tracks',
    {
      title: 'Search Tracks on Platform Account',
      description: 'Search a connected platform catalog for tracks by keyword (useful for manual review or replacement).',
      inputSchema: {
        accountId: z.string().min(1).describe('Account ID to search'),
        query: z.string().min(1).max(200).describe('Track title and/or artist query'),
        limit: z.number().int().min(1).max(25).optional().default(10),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ accountId, query, limit }) =>
      toToolResponse(
        await callInternalApi(
          deps,
          'GET',
          `/api/accounts/${encodeURIComponent(accountId)}/search?q=${encodeURIComponent(query)}&limit=${limit}`,
        ),
      ),
  );

  // ===========================================================================
  // 5. Dead & Grayed-Out Track Monitor & Rescue Tools (4)
  // ===========================================================================
  server.registerTool(
    'list_dead_tracks',
    {
      title: 'List Dead / Grayed-Out Tracks',
      description:
        'List copyright-expired, region-blocked, or removed tracks detected across playlists, with optional status/platform/search filters.',
      inputSchema: {
        status: z.enum(['OPEN', 'REPLACED', 'RECOVERED', 'IGNORED', 'ALL']).optional().default('OPEN'),
        platform: PlatformSchema.optional(),
        search: z.string().optional(),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ status, platform, search }) => {
      const qs = new URLSearchParams();
      if (status) qs.set('status', status);
      if (platform) qs.set('platform', platform);
      if (search) qs.set('search', search);
      return toToolResponse(await callInternalApi(deps, 'GET', `/api/dead-tracks?${qs.toString()}`));
    },
  );

  server.registerTool(
    'scan_dead_tracks',
    {
      title: 'Scan Playlists for Dead Tracks',
      description:
        'Trigger a dead/grayed-out track scan across all configured playlists or a single specified account/playlist.',
      inputSchema: {
        accountId: z.string().optional().describe('Optional single account ID to scan'),
        playlistId: z.string().optional().describe('Optional single playlist ID to scan'),
        playlistName: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ accountId, playlistId, playlistName }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      const body = accountId && playlistId ? { accountId, playlistId, playlistName } : {};
      return toToolResponse(await callInternalApi(deps, 'POST', '/api/dead-tracks/scan', body));
    },
  );

  server.registerTool(
    'find_dead_track_alternatives',
    {
      title: 'Find Playable Alternatives for Dead Track',
      description:
        'Search for playable replacement versions of a dead/grayed-out track on the same platform or across another connected platform.',
      inputSchema: {
        findingId: z.string().min(1).describe('Dead track finding ID'),
        targetAccountId: z
          .string()
          .optional()
          .describe('Optional alternate connected account ID for cross-platform rescue'),
        targetPlaylistId: z.string().optional(),
        query: z.string().optional().describe('Optional custom search keyword override'),
        limit: z.number().int().min(1).max(20).optional().default(8),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ findingId, targetAccountId, targetPlaylistId, query, limit }) =>
      toToolResponse(
        await callInternalApi(
          deps,
          'POST',
          `/api/dead-tracks/${encodeURIComponent(findingId)}/alternatives`,
          { targetAccountId, targetPlaylistId, query, limit },
        ),
      ),
  );

  server.registerTool(
    'replace_or_ignore_dead_track',
    {
      title: 'Replace or Ignore Dead Track',
      description:
        'Replace a dead track with a playable alternative (in-place or cross-platform) or mark the finding as IGNORED.',
      inputSchema: {
        findingId: z.string().min(1).describe('Dead track finding ID'),
        action: z.enum(['replace', 'ignore']),
        replacementTrack: z
          .record(z.unknown())
          .optional()
          .describe('CanonicalTrack candidate object returned by find_dead_track_alternatives (required when action="replace")'),
        targetAccountId: z.string().optional(),
        targetPlaylistId: z.string().optional(),
        targetPlaylistName: z.string().optional(),
        removeDeadFromOriginal: z.boolean().optional().default(true),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({
      findingId,
      action,
      replacementTrack,
      targetAccountId,
      targetPlaylistId,
      targetPlaylistName,
      removeDeadFromOriginal,
    }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      if (action === 'ignore') {
        return toToolResponse(
          await callInternalApi(
            deps,
            'PATCH',
            `/api/dead-tracks/${encodeURIComponent(findingId)}/status`,
            { status: 'IGNORED' },
          ),
        );
      }
      return toToolResponse(
        await callInternalApi(
          deps,
          'POST',
          `/api/dead-tracks/${encodeURIComponent(findingId)}/replace`,
          {
            replacementTrack,
            targetAccountId,
            targetPlaylistId,
            targetPlaylistName,
            removeDeadFromOriginal,
          },
        ),
      );
    },
  );

  // ===========================================================================
  // 6. My Library, Lyrics & Insights Tools (3)
  // ===========================================================================
  server.registerTool(
    'query_library',
    {
      title: 'Query My Library',
      description:
        'Browse and search the unified, deduplicated cross-platform music library with filters for platform, account, rule, versionType, dead status, and keyword.',
      inputSchema: {
        q: z.string().optional().describe('Search by title, artist, album, or ISRC'),
        platform: PlatformSchema.optional(),
        accountId: z.string().optional(),
        ruleId: z.string().optional(),
        versionType: z.enum(['STUDIO', 'LIVE', 'ACOUSTIC', 'REMIX', 'INSTRUMENTAL', 'UNKNOWN']).optional(),
        onlyDead: z.boolean().optional().default(false),
        sort: z.enum(['recent', 'title', 'artist', 'duration']).optional().default('recent'),
        page: z.number().int().min(1).optional().default(1),
        pageSize: z.number().int().min(1).max(50).optional().default(20),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      const qs = new URLSearchParams();
      if (args.q) qs.set('q', args.q);
      if (args.platform) qs.set('platform', args.platform);
      if (args.accountId) qs.set('accountId', args.accountId);
      if (args.ruleId) qs.set('ruleId', args.ruleId);
      if (args.versionType) qs.set('versionType', args.versionType);
      if (args.onlyDead) qs.set('onlyDead', 'true');
      qs.set('sort', args.sort);
      qs.set('page', String(args.page));
      qs.set('pageSize', String(args.pageSize));
      return toToolResponse(
        await callInternalApi(deps, 'GET', `/api/library/tracks?${qs.toString()}`),
      );
    },
  );

  server.registerTool(
    'get_track_lyrics',
    {
      title: 'Get Multi-Source Synced Lyrics',
      description: 'Fetch cached or live synced LRC and bilingual translation lyrics (LRCLIB / NetEase / QQ Music) for a track.',
      inputSchema: {
        title: z.string().min(1).max(300),
        artist: z.string().max(200).optional().default(''),
        album: z.string().max(200).optional(),
        durationMs: z.number().int().nonnegative().optional(),
        refresh: z.boolean().optional().default(false),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ title, artist, album, durationMs, refresh }) => {
      const qs = new URLSearchParams({ title });
      if (artist) qs.set('artist', artist);
      if (album) qs.set('album', album);
      if (durationMs !== undefined) qs.set('durationMs', String(durationMs));
      if (refresh) qs.set('refresh', 'true');
      return toToolResponse(
        await callInternalApi(deps, 'GET', `/api/library/lyrics?${qs.toString()}`),
      );
    },
  );

  server.registerTool(
    'get_insights_overview',
    {
      title: 'Get Library Insights & Analytics',
      description:
        'Retrieve cross-platform coverage rates, Top 10 artists, Studio/Live version distribution, copyright gaps, and sync activity trend over 7d, 30d, or all time.',
      inputSchema: {
        range: z.enum(['7d', '30d', 'all']).optional().default('30d'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ range }) =>
      toToolResponse(
        await callInternalApi(deps, 'GET', `/api/insights/overview?range=${encodeURIComponent(range)}`),
      ),
  );

  // ===========================================================================
  // 7. Playlist Import / Export & Backup Tools (4)
  // ===========================================================================
  server.registerTool(
    'parse_playlist_source',
    {
      title: 'Parse Playlist File or Public Share Link',
      description:
        'Parse tracks from an M3U8/CSV/TXT/Apple Music Library XML string OR from a public share link/message (QQ Music, NetEase, Spotify, Apple Music, YouTube Music, Qishui, Tidal, Deezer, Qobuz, Bilibili, YouTube) without writing anything yet.',
      inputSchema: {
        sourceType: z.enum(['file_text', 'share_link']),
        content: z
          .string()
          .min(1)
          .describe('Raw playlist file content (M3U8/CSV/TXT/XML) or share link text'),
        format: z.enum(['auto', 'm3u8', 'csv', 'txt', 'xml']).optional().default('auto'),
        xmlPlaylistName: z.string().max(200).optional(),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ sourceType, content, format, xmlPlaylistName }) => {
      if (sourceType === 'share_link') {
        return toToolResponse(
          await callInternalApi(deps, 'POST', '/api/transfer/parse-link', { url: content }),
        );
      }
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/transfer/parse-file', {
          content,
          format,
          ...(xmlPlaylistName ? { xmlPlaylistName } : {}),
        }),
      );
    },
  );

  server.registerTool(
    'import_tracks_to_playlist',
    {
      title: 'Match & Import Tracks Into Playlist',
      description:
        'Match parsed tracks against a target account catalog (optionally using AI reranking) and either preview matches (dryRun=true) or commit matched tracks into a target playlist (dryRun=false).',
      inputSchema: {
        targetAccountId: z.string().min(1).describe('Destination platform account ID'),
        targetPlaylistId: z.string().min(1).describe('Destination playlist ID'),
        tracks: z
          .array(
            z.object({
              title: z.string().min(1),
              artists: z.array(z.string()).default([]),
              album: z.string().optional(),
              durationMs: z.number().int().optional(),
              isrc: z.string().optional(),
            }),
          )
          .min(1)
          .max(200),
        versionPolicy: VersionPolicySchema.optional().default('PREFER_STUDIO'),
        minScore: z.number().min(0.5).max(1).optional().default(0.75),
        dryRun: z.boolean().optional().default(true),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ targetAccountId, targetPlaylistId, tracks, versionPolicy, minScore, dryRun }) => {
      const matchRes = await callInternalApi<{
        items: Array<{
          status: string;
          bestCandidate?: { track?: { trackId: string; title: string; artists: string[] }; score?: number };
        }>;
      }>(deps, 'POST', '/api/transfer/match', {
        targetAccountId,
        targetPlaylistId,
        tracks,
        versionPolicy,
      });
      if (!matchRes.ok) return toToolResponse(matchRes);

      const matchedTrackIds = [
        ...new Set(
          matchRes.data.items
            .filter(
              (item) =>
                item.status === 'MATCHED' &&
                (item.bestCandidate?.score ?? 0) >= minScore &&
                item.bestCandidate?.track?.trackId,
            )
            .map((item) => item.bestCandidate!.track!.trackId),
        ),
      ];

      if (dryRun || matchedTrackIds.length === 0) {
        return formatJsonResult({
          dryRun: true,
          totalInput: tracks.length,
          readyToImportCount: matchedTrackIds.length,
          items: matchRes.data.items,
        });
      }

      if (deps.isReadOnly()) return readOnlyBlockedResult();

      const commitRes = await callInternalApi(deps, 'POST', '/api/transfer/commit', {
        targetAccountId,
        targetPlaylistId,
        trackIds: matchedTrackIds,
      });
      return toToolResponse(commitRes);
    },
  );

  server.registerTool(
    'export_playlist',
    {
      title: 'Export Playlist to M3U8 / CSV / TXT / Apple Music XML',
      description:
        'Export a playlist from any connected platform account into M3U8, CSV, plain text, or Apple Music / iTunes XML format.',
      inputSchema: {
        accountId: z.string().min(1),
        playlistId: z.string().min(1),
        format: z.enum(['m3u8', 'csv', 'txt', 'xml']).optional().default('m3u8'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ accountId, playlistId, format }) =>
      toToolResponse(
        await callInternalApi(deps, 'POST', '/api/transfer/export', {
          sourceType: 'ACCOUNT_PLAYLIST',
          accountId,
          playlistId,
          format,
        }),
      ),
  );

  server.registerTool(
    'trigger_auto_backup',
    {
      title: 'Trigger Encrypted Local & WebDAV Backup',
      description:
        'Immediately run Tunesync automated backup (saves a rolling snapshot locally and uploads to WebDAV if configured). Never exposes backup credentials to the LLM.',
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async () => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/settings/auto-backup/run'),
      );
    },
  );

  // ===========================================================================
  // 8. Library Audit Tools (3)
  // ===========================================================================
  server.registerTool(
    'scan_library_audit',
    {
      title: 'Scan Library & Playlists for Duplicates or Mismatches',
      description:
        'Audit the cached library or a live playlist for exact duplicates, similar versions, low-quality covers, and cross-platform mapping mismatches.',
      inputSchema: {
        scope: LibraryAuditScopeSchema.optional().default('library_cache'),
        platform: PlatformSchema.optional(),
        ruleId: z.string().min(1).optional(),
        accountId: z.string().min(1).optional(),
        playlistId: z.string().min(1).optional(),
        playlistName: z.string().max(200).optional(),
        category: LibraryAuditCategorySchema.optional(),
        q: z.string().max(200).optional(),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      const qs = new URLSearchParams();
      if (args.scope) qs.set('scope', args.scope);
      if (args.platform) qs.set('platform', args.platform);
      if (args.ruleId) qs.set('ruleId', args.ruleId);
      if (args.accountId) qs.set('accountId', args.accountId);
      if (args.playlistId) qs.set('playlistId', args.playlistId);
      if (args.playlistName) qs.set('playlistName', args.playlistName);
      if (args.category) qs.set('category', args.category);
      if (args.q) qs.set('q', args.q);
      return toToolResponse(
        await callInternalApi(deps, 'GET', `/api/library/audit?${qs.toString()}`),
      );
    },
  );

  server.registerTool(
    'clean_library_audit_items',
    {
      title: 'Remove Flagged Audit Items from Target Playlists',
      description:
        'Remove duplicate, cover-spam, or mismatched tracks flagged by scan_library_audit from their target platform playlists and optionally reset mappings.',
      inputSchema: {
        items: z.array(LibraryAuditRemoveItemSchema).min(1).max(100),
        resetMappings: z.boolean().optional().default(true),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ items, resetMappings }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/library/audit/remove', {
          items,
          resetMappings,
        }),
      );
    },
  );

  server.registerTool(
    'confirm_library_audit_match',
    {
      title: 'Confirm Accurate Match (Dismiss Audit False Positive)',
      description:
        'Dismiss one or more audit groups as accurate matches and optionally learn a bilingual artist alias pair so future audits and syncs recognize them automatically.',
      inputSchema: {
        groupIds: z.array(z.string().min(1)).min(1).max(200),
        learnArtistAlias: z
          .object({
            sourceArtist: z.string().min(1).max(120),
            targetArtist: z.string().min(1).max(120),
          })
          .optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ groupIds, learnArtistAlias }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/library/audit/dismiss', {
          groupIds,
          learnArtistAlias,
        }),
      );
    },
  );

  // ===========================================================================
  // 9. Video Music Library, Creator Subscriptions & Chapters Tools (7)
  // ===========================================================================
  server.registerTool(
    'list_video_library_items',
    {
      title: 'List Video Music Library Items',
      description:
        'List videos inside a connected Bilibili favorite folder / Watch Later or YouTube playlist along with their linked music app tracks and availability status.',
      inputSchema: {
        accountId: z.string().min(1),
        playlistId: z.string().min(1),
        playlistName: z.string().max(200).optional(),
        refresh: z.boolean().optional().default(false),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ accountId, playlistId, playlistName, refresh }) => {
      const qs = new URLSearchParams({ accountId, playlistId });
      if (playlistName) qs.set('playlistName', playlistName);
      if (refresh) qs.set('refresh', 'true');
      return toToolResponse(
        await callInternalApi(deps, 'GET', `/api/video-library/items?${qs.toString()}`),
      );
    },
  );

  server.registerTool(
    'search_video_candidates',
    {
      title: 'Search Video Music Candidates',
      description:
        'Search Bilibili or YouTube candidate videos scored by official artist/label channel priority, HD quality gate, duration accuracy, and content mode.',
      inputSchema: {
        accountId: z.string().min(1),
        query: z.string().min(1).max(300),
        contentMode: VideoContentModeSchema.optional().default('STUDIO_AUDIO'),
        preferredCreator: PreferredCreatorSchema.optional(),
        preferOfficialLabels: z.boolean().optional().default(true),
        preferSinglePart: z.boolean().optional().default(true),
        limit: z.number().int().min(1).max(20).optional().default(12),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) =>
      toToolResponse(
        await callInternalApi(deps, 'POST', '/api/video-library/search-candidates', args),
      ),
  );

  server.registerTool(
    'replace_video_library_item',
    {
      title: 'Safely Replace Video in Folder or Playlist',
      description:
        'Replace a video in a Bilibili favorite folder or YouTube playlist with a higher-quality or available candidate (adds new video first before removing old and updates mappings).',
      inputSchema: {
        accountId: z.string().min(1),
        playlistId: z.string().min(1),
        oldTrackId: z.string().min(1),
        newTrack: CanonicalTrackSchema,
        removeOld: z.boolean().optional().default(true),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/video-library/replace', args),
      );
    },
  );

  server.registerTool(
    'block_video_creator',
    {
      title: 'Block Bilibili UP or YouTube Channel',
      description:
        'Add an unwanted Bilibili uploader or YouTube channel to the creator blocklist on matching video sync rules so future syncs never select their videos.',
      inputSchema: {
        accountId: z.string().min(1),
        playlistId: z.string().min(1).optional(),
        creatorId: z.string().max(120).optional(),
        creatorName: z.string().min(1).max(120),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/video-library/creators/block', args),
      );
    },
  );

  server.registerTool(
    'list_creator_subscriptions',
    {
      title: 'List Video Creator Auto-Follow Subscriptions',
      description:
        'List all configured Bilibili UP / YouTube channel auto-follow sync subscriptions that pull newly uploaded music videos into music app playlists.',
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () =>
      toToolResponse(await callInternalApi(deps, 'GET', '/api/video-library/subscriptions')),
  );

  server.registerTool(
    'create_creator_subscription',
    {
      title: 'Create Video Creator Auto-Follow Subscription',
      description:
        'Subscribe to a Bilibili UP (by UID) or YouTube channel (by UC... channelId) to automatically clean new upload titles and sync them into a target music playlist.',
      inputSchema: {
        name: z.string().min(1).max(120).optional(),
        sourceAccountId: z.string().min(1),
        creatorId: z.string().min(1).max(120),
        creatorName: z.string().min(1).max(120),
        musicOnly: z.boolean().optional().default(true),
        limit: z.number().int().min(5).max(50).optional().default(20),
        targetAccountId: z.string().min(1),
        targetPlaylistId: z.string().min(1),
        targetPlaylistName: z.string().max(200).optional(),
        versionPolicy: VersionPolicySchema.optional().default('PREFER_STUDIO'),
        scheduleCron: z.string().max(100).nullable().optional(),
        enabled: z.boolean().optional().default(true),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/video-library/subscriptions', args),
      );
    },
  );

  server.registerTool(
    'parse_video_chapters',
    {
      title: 'Extract Multi-Part Album, Bilibili Collection, or Concert Chapters Tracklist',
      description:
        'Parse a Bilibili multi-P album video, Bilibili UP space collection/series (/lists), or YouTube concert/album chapter timestamps into a clean tracklist ready for matching and playlist import.',
      inputSchema: {
        url: z.string().min(1).max(500),
        accountId: z.string().min(1).optional(),
        mode: z.enum(['auto', 'multi_part', 'chapters', 'collection']).optional().default('auto'),
        collectionId: z.string().min(1).max(64).optional(),
        collectionType: z.enum(['season', 'series']).optional(),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) =>
      toToolResponse(
        await callInternalApi(deps, 'POST', '/api/video-library/parse-chapters', args),
      ),
  );

  // ===========================================================================
  // 10. Library Tags, Starring, Archiving & Batch Organization Tools (3)
  // ===========================================================================
  server.registerTool(
    'organize_library_tracks',
    {
      title: 'Tag, Star, or Archive Library Tracks',
      description:
        'Batch add/remove/set custom tags, star/unstar, or archive/unarchive cached library tracks by their cacheKeys.',
      inputSchema: {
        cacheKeys: z.array(z.string().min(1)).min(1).max(200),
        action: LibraryOrganizeActionSchema,
        tags: z.array(z.string().min(1).max(40)).max(20).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/library/tracks/organize', args),
      );
    },
  );

  server.registerTool(
    'auto_tag_library_tracks',
    {
      title: 'Auto-Classify & Tag Library Tracks',
      description:
        'Automatically classify and tag library tracks (language, decade, edition, optional AI genre/mood tags).',
      inputSchema: {
        cacheKeys: z.array(z.string().min(1)).max(200).optional(),
        useAi: z.boolean().optional().default(false),
        limit: z.number().int().min(1).max(200).optional().default(80),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/library/tracks/auto-tag', args),
      );
    },
  );

  server.registerTool(
    'add_library_tracks_to_playlist',
    {
      title: 'Add Library Tracks to Connected Playlist',
      description:
        'Match selected cached library tracks onto a target platform account and add them directly to the specified target playlist.',
      inputSchema: {
        cacheKeys: z.array(z.string().min(1)).min(1).max(50),
        targetAccountId: z.string().min(1),
        targetPlaylistId: z.string().min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/library/tracks/add-to-playlist', args),
      );
    },
  );

  // ===========================================================================
  // 12. Phase 9: Smart Playlists, Ephemeral Official Archives & Scrobble Tools (9)
  // ===========================================================================
  server.registerTool(
    'list_smart_playlists',
    {
      title: 'List Smart Dynamic Playlists',
      description:
        'List all configured metadata-driven smart playlist rules with live matched-track counts and last run summaries.',
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => toToolResponse(await callInternalApi(deps, 'GET', '/api/smart-playlists')),
  );

  server.registerTool(
    'preview_smart_playlist',
    {
      title: 'Preview Smart Playlist Filter',
      description:
        'Preview which cached library tracks match a set of dynamic filter criteria (tags, versionTypes, languages, decades, platforms, artists, starred) without writing anything.',
      inputSchema: {
        filters: SmartPlaylistFilterSchema,
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) =>
      toToolResponse(await callInternalApi(deps, 'POST', '/api/smart-playlists/preview', args)),
  );

  server.registerTool(
    'create_smart_playlist',
    {
      title: 'Create Smart Dynamic Playlist Rule',
      description:
        'Create a dynamic smart playlist rule that filters the local library by tags/version/language/decade/artist/starred and syncs matched tracks to any connected music or video playlist.',
      inputSchema: {
        name: z.string().min(1).max(120),
        description: z.string().max(400).optional(),
        filters: SmartPlaylistFilterSchema,
        targetAccountId: z.string().min(1),
        targetPlaylistId: z.string().max(200).optional(),
        targetPlaylistName: z.string().max(200).optional(),
        createPlaylistName: z.string().max(120).optional(),
        syncMode: z.enum(['APPEND_ONLY', 'MIRROR']).optional(),
        versionPolicy: VersionPolicySchema.optional(),
        videoOptions: VideoMatchOptionsSchema.nullable().optional(),
        pollIntervalMinutes: z.number().int().min(0).max(10080).optional(),
        enabled: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(await callInternalApi(deps, 'POST', '/api/smart-playlists', args));
    },
  );

  server.registerTool(
    'run_smart_playlist',
    {
      title: 'Run or Dry-Run Smart Playlist Rule',
      description:
        'Execute (or preview with dryRun=true) a smart dynamic playlist rule to sync matching library tracks into its target playlist.',
      inputSchema: {
        ruleId: z.string().min(1),
        dryRun: z.boolean().optional().default(true),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ ruleId, dryRun }) => {
      if (!dryRun && deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(
          deps,
          'POST',
          `/api/smart-playlists/${encodeURIComponent(ruleId)}/run`,
          { dryRun },
        ),
      );
    },
  );

  server.registerTool(
    'delete_smart_playlist',
    {
      title: 'Delete Smart Playlist Rule',
      description: 'Delete a smart dynamic playlist rule by ID (does not delete target playlist tracks).',
      inputSchema: {
        ruleId: z.string().min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ ruleId }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'DELETE', `/api/smart-playlists/${encodeURIComponent(ruleId)}`),
      );
    },
  );

  server.registerTool(
    'discover_ephemeral_playlists',
    {
      title: 'Discover Ephemeral Official Playlists & Archives',
      description:
        'Scan connected accounts for time-limited official playlists (Spotify Discover Weekly / Release Radar, NetEase Daily Recommendations, QQ/Apple/YTM mixes) and list active permanent archive rules.',
      inputSchema: {
        accountId: z.string().min(1).optional(),
        scan: z.boolean().optional().default(true),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ accountId, scan }) => {
      const qs = new URLSearchParams();
      if (!scan) qs.set('scan', '0');
      if (accountId) qs.set('accountId', accountId);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return toToolResponse(await callInternalApi(deps, 'GET', `/api/ephemeral-archives${suffix}`));
    },
  );

  server.registerTool(
    'create_ephemeral_archive',
    {
      title: 'Create Permanent Ephemeral Playlist Archive',
      description:
        'Set up an automatic APPEND_ONLY incremental archive rule from a rotating official playlist (such as Discover Weekly or NetEase Daily Recommendations) to a permanent playlist.',
      inputSchema: {
        name: z.string().min(1).max(120).optional(),
        sourceAccountId: z.string().min(1),
        sourcePlaylistId: z.string().min(1),
        sourcePlaylistName: z.string().max(200).optional(),
        ephemeralKind: EphemeralPlaylistKindSchema.optional(),
        targetAccountId: z.string().min(1),
        targetPlaylistId: z.string().max(200).optional(),
        targetPlaylistName: z.string().max(200).optional(),
        createTargetPlaylistName: z.string().max(120).optional(),
        versionPolicy: VersionPolicySchema.optional(),
        videoOptions: VideoMatchOptionsSchema.nullable().optional(),
        pollIntervalMinutes: z.number().int().min(30).max(10080).optional(),
        enabled: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/ephemeral-archives', args),
      );
    },
  );

  server.registerTool(
    'get_scrobble_insights',
    {
      title: 'Get Last.fm / ListenBrainz Listening Profile',
      description:
        'Fetch personal listening statistics (top tracks, top artists, recent plays, listening activity trend, and local library overlap) from the configured Last.fm or ListenBrainz profile.',
      inputSchema: {
        range: ScrobbleRangeSchema.optional().default('1month'),
        limit: z.number().int().min(5).max(100).optional().default(30),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ range, limit }) => {
      const qs = new URLSearchParams({ range, limit: String(limit) });
      return toToolResponse(
        await callInternalApi(deps, 'GET', `/api/insights/scrobble?${qs.toString()}`),
      );
    },
  );

  server.registerTool(
    'sync_scrobble_playlist',
    {
      title: 'Generate & Sync Listening Chart Playlist',
      description:
        'Fetch top played tracks from Last.fm or ListenBrainz for a time window (7day, 1month, 12month, overall) and match/sync them into a target playlist on any connected platform.',
      inputSchema: {
        range: ScrobbleRangeSchema.optional().default('1month'),
        limit: z.number().int().min(5).max(100).optional().default(30),
        targetAccountId: z.string().min(1),
        targetPlaylistId: z.string().max(200).optional(),
        createPlaylistName: z.string().max(120).optional(),
        versionPolicy: VersionPolicySchema.optional(),
        videoOptions: VideoMatchOptionsSchema.nullable().optional(),
        dryRun: z.boolean().optional().default(true),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (!args.dryRun && deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/insights/scrobble/sync-playlist', args),
      );
    },
  );

  // ===========================================================================
  // 13. Phase 10: Local Music Folder Direct Scanner & Compliant Interop (3)
  // ===========================================================================
  server.registerTool(
    'list_local_music_folders',
    {
      title: 'List Indexed Local Music Folders',
      description:
        'List all mounted local music directories indexed directly by Tunesync (FLAC/ALAC/MP3/M4A/OGG/WAV metadata without a separate media server).',
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => toToolResponse(await callInternalApi(deps, 'GET', '/api/local-folders')),
  );

  server.registerTool(
    'scan_local_music_folder',
    {
      title: 'Scan or Re-Index Local Music Folder',
      description:
        'Run an incremental metadata tag scan (FLAC/ALAC/MP3/M4A/OGG/WAV) on an indexed local music folder.',
      inputSchema: {
        folderId: z.string().min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ folderId }) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', `/api/local-folders/${encodeURIComponent(folderId)}/scan`),
      );
    },
  );

  server.registerTool(
    'match_playlist_to_local_folder',
    {
      title: 'Match Streaming Playlist Against Local Music Folder',
      description:
        'Compare a playlist from any connected platform against an indexed local music folder, returning matched local files, a ready-to-play M3U8 playlist, and a missing-tracks purchase wishlist with Bandcamp/Qobuz/Discogs links.',
      inputSchema: {
        folderId: z.string().min(1),
        accountId: z.string().min(1),
        playlistId: z.string().min(1),
        playlistName: z.string().max(200).optional(),
        pathMode: z.enum(['absolute', 'relative']).optional().default('absolute'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ folderId, accountId, playlistId, playlistName, pathMode }) =>
      toToolResponse(
        await callInternalApi(
          deps,
          'POST',
          `/api/local-folders/${encodeURIComponent(folderId)}/match-playlist`,
          {
            accountId,
            playlistId,
            ...(playlistName ? { playlistName } : {}),
            pathMode,
          },
        ),
      ),
  );

  // ===========================================================================
  // 14. AI Music Content Classifier & Purifier (3)
  // ===========================================================================
  server.registerTool(
    'scan_playlist_music_content',
    {
      title: 'Scan Playlist for Music vs Non-Music Content (AI + Rules)',
      description:
        'Classify tracks/videos in a YouTube, YouTube Music, Bilibili, or any connected playlist into MUSIC, NON_MUSIC (podcasts, vlogs, commentary, tutorials, gaming), or UNCERTAIN using cached manual overrides, fast heuristics, and the configured AI model.',
      inputSchema: {
        accountId: z.string().min(1),
        playlistId: z.string().min(1),
        playlistName: z.string().max(200).optional(),
        useAi: z.boolean().optional().default(true),
        forceReclassify: z.boolean().optional().default(false),
        maxItems: z.number().int().min(1).max(5000).optional(),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(await callInternalApi(deps, 'POST', '/api/music-purifier/scan', args));
    },
  );

  server.registerTool(
    'override_music_content_classification',
    {
      title: 'Manually Mark Items as Music or Non-Music',
      description:
        'Persist manual MUSIC or NON_MUSIC overrides for specific platform track/video IDs. Manual overrides are never overwritten by future scans and are automatically respected by sync rules with skipNonMusic enabled.',
      inputSchema: {
        overrides: z
          .array(
            z.object({
              platform: PlatformSchema,
              trackId: z.string().min(1),
              verdict: MusicContentVerdictSchema,
              category: MusicContentCategorySchema.optional(),
              reason: z.string().max(300).optional(),
            }),
          )
          .min(1)
          .max(500),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/music-purifier/override', args),
      );
    },
  );

  server.registerTool(
    'extract_pure_music_playlist',
    {
      title: 'Extract Pure Music Items to Standalone Playlist',
      description:
        'Write verified pure-music track/video IDs into a standalone playlist (either create a new playlist or append to an existing one). Supports instant direct ID copy on the same platform (YouTube / YouTube Music / Bilibili) or cross-platform smart matching.',
      inputSchema: {
        sourceAccountId: z.string().min(1),
        sourcePlaylistId: z.string().min(1),
        targetAccountId: z.string().min(1),
        targetPlaylistId: z.string().max(200).optional(),
        createNewPlaylist: z.boolean().optional().default(false),
        newPlaylistName: z.string().max(150).optional(),
        newPlaylistPublic: z.boolean().optional().default(false),
        trackIds: z.array(z.string().min(1)).min(1).max(5000),
        versionPolicy: VersionPolicySchema.optional(),
        videoOptions: VideoMatchOptionsSchema.nullable().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (args) => {
      if (deps.isReadOnly()) return readOnlyBlockedResult();
      return toToolResponse(
        await callInternalApi(deps, 'POST', '/api/music-purifier/extract', args),
      );
    },
  );

  // ===========================================================================
  // MCP Resources (3)
  // ===========================================================================
  server.registerResource(
    'system-status',
    'tunesync://status',
    {
      title: 'Tunesync System Status',
      description: 'Live version, update status, connected accounts, and rule counts.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const [versionStatus, accountsRes, rulesRes] = await Promise.all([
        getSystemVersionStatus(),
        callInternalApi<unknown[]>(deps, 'GET', '/api/accounts'),
        callInternalApi<unknown[]>(deps, 'GET', '/api/rules'),
      ]);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                version: versionStatus,
                accounts: accountsRes.ok ? accountsRes.data : [],
                rulesCount: rulesRes.ok ? rulesRes.data.length : 0,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerResource(
    'sync-rules',
    'tunesync://rules',
    {
      title: 'Configured Sync Rules',
      description: 'All playlist synchronization rules and their schedules.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const res = await callInternalApi(deps, 'GET', '/api/rules');
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(res.ok ? res.data : { error: res.error }, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    'library-insights',
    'tunesync://insights',
    {
      title: 'Library Insights (30d)',
      description: '30-day cross-platform sync coverage, top artists, and copyright gap analytics.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const res = await callInternalApi(deps, 'GET', '/api/insights/overview?range=30d');
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(res.ok ? res.data : { error: res.error }, null, 2),
          },
        ],
      };
    },
  );

  // ===========================================================================
  // MCP Prompts (3)
  // ===========================================================================
  server.registerPrompt(
    'audit_and_rescue_dead_tracks',
    {
      title: 'Audit & Rescue Dead Tracks',
      description:
        'Scan or list unavailable/grayed-out tracks, find playable replacements across connected platforms, and present a clear rescue plan before replacing.',
    },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: 'Use Tunesync MCP tools to list all open dead/grayed-out tracks (`list_dead_tracks`), find playable alternatives (`find_dead_track_alternatives`) for the top open issues, summarize the best replacements clearly, and ask for confirmation before calling `replace_or_ignore_dead_track`.',
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'deduplicate_playlists',
    {
      title: 'Audit & Deduplicate Playlists',
      description:
        'Check configured sync rules for duplicate or alternate-edition tracks and safely deduplicate after a dry-run preview.',
    },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: 'List all sync rules (`list_sync_rules`), run `diff_and_deduplicate_rule` with `action: "deduplicate", dryRun: true` on enabled rules to find duplicate tracks, report what will be kept vs removed, and perform safe deduplication once confirmed.',
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'library_health_report',
    {
      title: 'Generate Music Library Health Report',
      description:
        'Produce a concise health report covering connected accounts, sync coverage, pending reviews, copyright gaps, and top artists.',
    },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: 'Call `get_system_status` and `get_insights_overview` (30d), then write a concise, structured Music Library & Sync Health Report highlighting account health, platform coverage gaps, pending review counts, and actionable next steps.',
          },
        },
      ],
    }),
  );

  return server;
}
