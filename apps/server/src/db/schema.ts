import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  displayName: text('display_name').notNull(),
  role: text('role').notNull().default('member'), // 'admin' | 'member'
  passwordHash: text('password_hash').notNull(),
  disabled: integer('disabled', { mode: 'boolean' }).notNull().default(false),
  tokenVersion: integer('token_version').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const platformAccounts = sqliteTable('platform_accounts', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('default'),
  platform: text('platform').notNull(), // 'qqmusic' | 'netease' | 'spotify' | 'apple_music' | 'youtube_music'
  displayName: text('display_name').notNull(),
  storefront: text('storefront'),
  authMode: text('auth_mode').notNull().default('default'),
  credentialsEncrypted: text('credentials_encrypted').notNull(),
  healthStatus: text('health_status').notNull().default('UNVERIFIED'),
  healthMessage: text('health_message'),
  lastCheckedAt: integer('last_checked_at'),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: integer('created_at').notNull(),
});

export const syncRules = sqliteTable('sync_rules', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('default'),
  name: text('name').notNull(),
  sourceAccountId: text('source_account_id')
    .notNull()
    .references(() => platformAccounts.id, { onDelete: 'cascade' }),
  sourcePlaylistId: text('source_playlist_id').notNull(),
  sourcePlaylistName: text('source_playlist_name'),
  extraSourcesJson: text('extra_sources_json'),
  targetAccountId: text('target_account_id')
    .notNull()
    .references(() => platformAccounts.id, { onDelete: 'cascade' }),
  targetPlaylistId: text('target_playlist_id').notNull(),
  targetPlaylistName: text('target_playlist_name'),
  syncMode: text('sync_mode').notNull().default('APPEND_ONLY'),
  versionPolicy: text('version_policy').notNull().default('PREFER_STUDIO'),
  versionPrioritiesJson: text('version_priorities_json'),
  strictVersionOnly: integer('strict_version_only', { mode: 'boolean' }).notNull().default(false),
  reviewOnVersionFallback: integer('review_on_version_fallback', { mode: 'boolean' })
    .notNull()
    .default(false),
  pollIntervalMinutes: integer('poll_interval_minutes').notNull().default(30),
  idleSyncOnly: integer('idle_sync_only', { mode: 'boolean' }).notNull().default(false),
  idleStartTime: text('idle_start_time').notNull().default('00:00'),
  idleEndTime: text('idle_end_time').notNull().default('07:00'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  notes: text('notes'),
  skipInstrumental: integer('skip_instrumental', { mode: 'boolean' }).notNull().default(false),
  skipRemix: integer('skip_remix', { mode: 'boolean' }).notNull().default(false),
  skipNonMusic: integer('skip_non_music', { mode: 'boolean' }).notNull().default(false),
  includeUnavailable: integer('include_unavailable', { mode: 'boolean' }).notNull().default(false),
  excludeKeywords: text('exclude_keywords'),
  deleteCircuitRatio: integer('delete_circuit_ratio').notNull().default(30),
  notFoundRetryDays: integer('not_found_retry_days').notNull().default(7),
  videoOptionsJson: text('video_options_json'),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: integer('created_at').notNull(),
});

export const trackCatalogCache = sqliteTable('track_catalog_cache', {
  cacheKey: text('cache_key').primaryKey(), // `${platform}:${trackId}`
  platform: text('platform').notNull(),
  trackId: text('track_id').notNull(),
  title: text('title').notNull(),
  localizedTitlesJson: text('localized_titles_json'),
  subtitle: text('subtitle'),
  artistsJson: text('artists_json').notNull(),
  album: text('album'),
  releaseDate: text('release_date'),
  durationMs: integer('duration_ms'),
  isrc: text('isrc'),
  previewUrl: text('preview_url'),
  coverUrl: text('cover_url'),
  externalUrl: text('external_url'),
  versionType: text('version_type').notNull().default('UNKNOWN'),
  classifierSource: text('classifier_source').notNull().default('RULE'),
  versionConfidence: real('version_confidence').notNull().default(0),
  updatedAt: integer('updated_at').notNull(),
});

export const syncTrackMappings = sqliteTable('sync_track_mappings', {
  id: text('id').primaryKey(),
  ruleId: text('rule_id')
    .notNull()
    .references(() => syncRules.id, { onDelete: 'cascade' }),
  sourceTrackKey: text('source_track_key').notNull(),
  targetTrackKey: text('target_track_key'),
  direction: text('direction').notNull().default('FORWARD'), // FORWARD (A->B) | REVERSE (B->A unmatched)
  status: text('status').notNull(), // SYNCED | DEGRADED | NEEDS_REVIEW | NOT_FOUND | IGNORED
  matchScore: real('match_score').notNull().default(0),
  matchReason: text('match_reason'),
  retryCount: integer('retry_count').notNull().default(0),
  nextRetryAt: integer('next_retry_at'),
  lastSyncedAt: integer('last_synced_at').notNull(),
});

export const playlistSnapshots = sqliteTable('playlist_snapshots', {
  id: text('id').primaryKey(),
  ruleId: text('rule_id')
    .notNull()
    .references(() => syncRules.id, { onDelete: 'cascade' }),
  side: text('side').notNull(), // SOURCE | TARGET
  fingerprint: text('fingerprint').notNull(),
  trackIdsJson: text('track_ids_json').notNull(),
  capturedAt: integer('captured_at').notNull(),
});

export const reviewQueue = sqliteTable('review_queue', {
  id: text('id').primaryKey(),
  mappingId: text('mapping_id')
    .notNull()
    .references(() => syncTrackMappings.id, { onDelete: 'cascade' }),
  candidatesJson: text('candidates_json').notNull(),
  reason: text('reason').notNull(),
  resolved: integer('resolved', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
});

export const syncRuns = sqliteTable('sync_runs', {
  id: text('id').primaryKey(),
  ruleId: text('rule_id')
    .notNull()
    .references(() => syncRules.id, { onDelete: 'cascade' }),
  dryRun: integer('dry_run', { mode: 'boolean' }).notNull().default(false),
  status: text('status').notNull(),
  addedCount: integer('added_count').notNull().default(0),
  removedCount: integer('removed_count').notNull().default(0),
  degradedCount: integer('degraded_count').notNull().default(0),
  reviewCount: integer('review_count').notNull().default(0),
  notFoundCount: integer('not_found_count').notNull().default(0),
  skippedCount: integer('skipped_count').notNull().default(0),
  errorMessage: text('error_message'),
  startedAt: integer('started_at').notNull(),
  finishedAt: integer('finished_at'),
});

export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  valueEncrypted: text('value_encrypted').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const deadTrackFindings = sqliteTable('dead_track_findings', {
  id: text('id').primaryKey(),
  accountId: text('account_id')
    .notNull()
    .references(() => platformAccounts.id, { onDelete: 'cascade' }),
  platform: text('platform').notNull(),
  playlistId: text('playlist_id').notNull(),
  playlistName: text('playlist_name').notNull(),
  trackId: text('track_id').notNull(),
  trackJson: text('track_json').notNull(),
  reason: text('reason').notNull(),
  detail: text('detail'),
  status: text('status').notNull().default('OPEN'),
  firstDetectedAt: integer('first_detected_at').notNull(),
  lastDetectedAt: integer('last_detected_at').notNull(),
  resolvedAt: integer('resolved_at'),
  replacementTrackJson: text('replacement_track_json'),
  replacementAccountId: text('replacement_account_id'),
  replacementPlaylistId: text('replacement_playlist_id'),
  replacementPlaylistName: text('replacement_playlist_name'),
});

export const lyricsCache = sqliteTable('lyrics_cache', {
  cacheKey: text('cache_key').primaryKey(),
  source: text('source').notNull(), // LRCLIB | NETEASE | QQMUSIC | NONE
  instrumental: integer('instrumental', { mode: 'boolean' }).notNull().default(false),
  syncedLyrics: text('synced_lyrics'),
  plainLyrics: text('plain_lyrics'),
  translatedLyrics: text('translated_lyrics'),
  updatedAt: integer('updated_at').notNull(),
});

export const libraryTrackAnnotations = sqliteTable('library_track_annotations', {
  cacheKey: text('cache_key').primaryKey(),
  tagsJson: text('tags_json').notNull().default('[]'),
  starred: integer('starred', { mode: 'boolean' }).notNull().default(false),
  archived: integer('archived', { mode: 'boolean' }).notNull().default(false),
  updatedAt: integer('updated_at').notNull(),
});

export const smartPlaylistRules = sqliteTable('smart_playlist_rules', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('default'),
  name: text('name').notNull(),
  description: text('description'),
  filtersJson: text('filters_json').notNull(),
  targetAccountId: text('target_account_id')
    .notNull()
    .references(() => platformAccounts.id, { onDelete: 'cascade' }),
  targetPlaylistId: text('target_playlist_id').notNull(),
  targetPlaylistName: text('target_playlist_name'),
  syncMode: text('sync_mode').notNull().default('APPEND_ONLY'),
  versionPolicy: text('version_policy').notNull().default('PREFER_STUDIO'),
  videoOptionsJson: text('video_options_json'),
  pollIntervalMinutes: integer('poll_interval_minutes').notNull().default(360),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  lastRunAt: integer('last_run_at'),
  lastMatchedCount: integer('last_matched_count').notNull().default(0),
  lastAddedCount: integer('last_added_count').notNull().default(0),
  lastRemovedCount: integer('last_removed_count').notNull().default(0),
  lastStatus: text('last_status'),
  lastError: text('last_error'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const localMusicFolders = sqliteTable('local_music_folders', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('default'),
  name: text('name').notNull(),
  folderPath: text('folder_path').notNull(),
  trackCount: integer('track_count').notNull().default(0),
  losslessCount: integer('lossless_count').notNull().default(0),
  totalSizeBytes: integer('total_size_bytes').notNull().default(0),
  lastScannedAt: integer('last_scanned_at'),
  lastScanDurationMs: integer('last_scan_duration_ms'),
  createdAt: integer('created_at').notNull(),
});

export const localMusicTracks = sqliteTable('local_music_tracks', {
  id: text('id').primaryKey(),
  folderId: text('folder_id')
    .notNull()
    .references(() => localMusicFolders.id, { onDelete: 'cascade' }),
  relativePath: text('relative_path').notNull(),
  fileName: text('file_name').notNull(),
  format: text('format').notNull(),
  lossless: integer('lossless', { mode: 'boolean' }).notNull().default(false),
  fileSizeBytes: integer('file_size_bytes').notNull().default(0),
  modifiedAtMs: integer('modified_at_ms').notNull().default(0),
  title: text('title').notNull(),
  artistsJson: text('artists_json').notNull(),
  album: text('album'),
  year: text('year'),
  durationMs: integer('duration_ms'),
  isrc: text('isrc'),
  sampleRateHz: integer('sample_rate_hz'),
  bitDepth: integer('bit_depth'),
  bitrateKbps: integer('bitrate_kbps'),
  updatedAt: integer('updated_at').notNull(),
});

export const mediaMusicClassifications = sqliteTable('media_music_classifications', {
  trackKey: text('track_key').primaryKey(), // `${platform}:${trackId}`
  platform: text('platform').notNull(),
  trackId: text('track_id').notNull(),
  verdict: text('verdict').notNull(), // 'MUSIC' | 'NON_MUSIC' | 'UNCERTAIN'
  confidence: real('confidence').notNull().default(0.7),
  category: text('category').notNull().default('other'),
  reason: text('reason').notNull().default(''),
  source: text('source').notNull().default('RULE'), // 'RULE' | 'AI' | 'MANUAL'
  updatedAt: integer('updated_at').notNull(),
});

export const videoPlaylistCache = sqliteTable('video_playlist_cache', {
  cacheKey: text('cache_key').primaryKey(), // `${accountId}:${playlistId}`
  videosJson: text('videos_json').notNull(),
  fetchedAt: integer('fetched_at').notNull(),
});

export const dailyDiscoveryConfigs = sqliteTable('daily_discovery_configs', {
  id: text('id').primaryKey(), // 'default'
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  scheduleTime: text('schedule_time').notNull().default('07:30'),
  trackCount: integer('track_count').notNull().default(25),
  maxPerArtist: integer('max_per_artist').notNull().default(2),
  cooldownDays: integer('cooldown_days').notNull().default(30),
  exploreRatio: integer('explore_ratio').notNull().default(25),
  minArtistTracks: integer('min_artist_tracks').notNull().default(2),
  useAiExplore: integer('use_ai_explore', { mode: 'boolean' }).notNull().default(true),
  preferStudioOnly: integer('prefer_studio_only', { mode: 'boolean' }).notNull().default(true),
  focusTagsJson: text('focus_tags_json').notNull().default('[]'),
  focusPrompt: text('focus_prompt').notNull().default(''),
  obscurityLevel: text('obscurity_level').notNull().default('balanced'),
  weeklyRotation: integer('weekly_rotation', { mode: 'boolean' }).notNull().default(false),
  rotationThemesJson: text('rotation_themes_json').notNull().default('[]'),
  sourceRuleIdsJson: text('source_rule_ids_json').notNull().default('[]'),
  targetsJson: text('targets_json').notNull().default('[]'),
  pinnedArtistsJson: text('pinned_artists_json').notNull().default('[]'),
  blockedArtistsJson: text('blocked_artists_json').notNull().default('[]'),
  blockedTracksJson: text('blocked_tracks_json').notNull().default('[]'),
  lastRunDate: text('last_run_date'),
  lastRunAt: integer('last_run_at'),
  updatedAt: integer('updated_at').notNull(),
});

export const dailyDiscoveryRuns = sqliteTable('daily_discovery_runs', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('default'),
  runDate: text('run_date').notNull(), // YYYY-MM-DD
  status: text('status').notNull().default('SUCCESS'),
  trackCount: integer('track_count').notNull().default(0),
  familiarArtistCount: integer('familiar_artist_count').notNull().default(0),
  exploreArtistCount: integer('explore_artist_count').notNull().default(0),
  aiUsed: integer('ai_used', { mode: 'boolean' }).notNull().default(false),
  themeLabel: text('theme_label'),
  vinylTitle: text('vinyl_title'),
  pushedTargetsJson: text('pushed_targets_json').notNull().default('[]'),
  summary: text('summary').notNull().default(''),
  createdAt: integer('created_at').notNull(),
});

export const dailyDiscoveryTracks = sqliteTable('daily_discovery_tracks', {
  id: text('id').primaryKey(),
  runId: text('run_id')
    .notNull()
    .references(() => dailyDiscoveryRuns.id, { onDelete: 'cascade' }),
  runDate: text('run_date').notNull(),
  position: integer('position').notNull(),
  title: text('title').notNull(),
  artistsJson: text('artists_json').notNull(),
  album: text('album'),
  durationMs: integer('duration_ms'),
  isrc: text('isrc'),
  coverUrl: text('cover_url'),
  previewUrl: text('preview_url'),
  sourceKind: text('source_kind').notNull(),
  seedArtist: text('seed_artist').notNull(),
  reason: text('reason').notNull(),
  platformLinksJson: text('platform_links_json').notNull().default('{}'),
  savedToPlaylistsJson: text('saved_to_playlists_json').notNull().default('[]'),
  createdAt: integer('created_at').notNull(),
});

export const artistDiscoveryCache = sqliteTable('artist_discovery_cache', {
  cacheKey: text('cache_key').primaryKey(),
  payloadJson: text('payload_json').notNull(),
  fetchedAt: integer('fetched_at').notNull(),
});

export const aiCuratedPlaylists = sqliteTable('ai_curated_playlists', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('default'),
  status: text('status').notNull().default('READY'), // 'GENERATING' | 'READY' | 'FAILED'
  progressMessage: text('progress_message'),
  errorMessage: text('error_message'),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  tasteAnalysis: text('taste_analysis').notNull().default(''),
  modelName: text('model_name').notNull().default(''),
  filtersJson: text('filters_json').notNull().default('{}'),
  requestedCount: integer('requested_count').notNull().default(20),
  verifiedCount: integer('verified_count').notNull().default(0),
  droppedUnverifiedCount: integer('dropped_unverified_count').notNull().default(0),
  droppedCandidatesJson: text('dropped_candidates_json').notNull().default('[]'),
  tracksJson: text('tracks_json').notNull().default('[]'),
  exportedTargetsJson: text('exported_targets_json').notNull().default('[]'),
  createdAt: integer('created_at').notNull(),
});

export const releaseRadarRuns = sqliteTable('release_radar_runs', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('default'),
  status: text('status').notNull().default('COMPLETED'), // 'RUNNING' | 'COMPLETED' | 'FAILED'
  progressMessage: text('progress_message'),
  errorMessage: text('error_message'),
  scannedAt: integer('scanned_at').notNull(),
  windowDays: integer('window_days').notNull().default(30),
  scannedArtists: integer('scanned_artists').notNull().default(0),
  releaseCount: integer('release_count').notNull().default(0),
  trackCount: integer('track_count').notNull().default(0),
  tracksJson: text('tracks_json').notNull().default('[]'),
  pushedTargetsJson: text('pushed_targets_json').notNull().default('[]'),
  notified: integer('notified', { mode: 'boolean' }).notNull().default(false),
  summary: text('summary').notNull().default(''),
});

export const playlistUpgradeRuns = sqliteTable('playlist_upgrade_runs', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('default'),
  trigger: text('trigger').notNull().default('MANUAL'), // 'MANUAL' | 'SCHEDULED'
  status: text('status').notNull().default('COMPLETED'), // 'RUNNING' | 'COMPLETED' | 'FAILED'
  progressMessage: text('progress_message'),
  errorMessage: text('error_message'),
  accountId: text('account_id').notNull(),
  platform: text('platform').notNull(),
  accountName: text('account_name').notNull(),
  playlistId: text('playlist_id').notNull(),
  playlistName: text('playlist_name').notNull(),
  scannedCount: integer('scanned_count').notNull().default(0),
  totalTracks: integer('total_tracks').notNull().default(0),
  findingCount: integer('finding_count').notNull().default(0),
  findingsJson: text('findings_json').notNull().default('[]'),
  scannedAt: integer('scanned_at').notNull(),
  finishedAt: integer('finished_at'),
});

export const inboxItems = sqliteTable('inbox_items', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('default'),
  sourceType: text('source_type').notNull(), // 'single' | 'playlist' | 'video' | 'text' | 'manual'
  sourcePlatform: text('source_platform'),
  canonicalKey: text('canonical_key'),
  rawInput: text('raw_input').notNull(),
  sourceUrl: text('source_url'),
  title: text('title').notNull(),
  coverUrl: text('cover_url'),
  parseStatus: text('parse_status').notNull().default('PARSING'), // 'PARSING' | 'READY' | 'NEEDS_INFO'
  parseError: text('parse_error'),
  lastViewedIndex: integer('last_viewed_index').notNull().default(0),
  leaseExpiresAt: integer('lease_expires_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const inboxTracks = sqliteTable('inbox_tracks', {
  id: text('id').primaryKey(),
  itemId: text('item_id')
    .notNull()
    .references(() => inboxItems.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().default('default'),
  sourceIndex: integer('source_index').notNull(),
  trackJson: text('track_json').notNull(),
  selected: integer('selected', { mode: 'boolean' }).notNull().default(false),
  status: text('status').notNull().default('PENDING'), // 'PENDING' | 'COMMITTING' | 'VERIFYING' | 'ADDED' | 'ALREADY_EXISTS' | 'ARCHIVED'
  lastError: text('last_error'),
  committedAccountId: text('committed_account_id'),
  committedPlaylistId: text('committed_playlist_id'),
  committedPlaylistName: text('committed_playlist_name'),
  committedTrackId: text('committed_track_id'),
  committedAt: integer('committed_at'),
  updatedAt: integer('updated_at').notNull(),
});

export const dailyMixConfigs = sqliteTable('daily_mix_configs', {
  userId: text('user_id').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  scheduleTime: text('schedule_time').notNull().default('08:00'),
  timezone: text('timezone').notNull().default('Asia/Shanghai'),
  sourceAccountsJson: text('source_accounts_json').notNull().default('[]'),
  updatedAt: integer('updated_at').notNull(),
});

export const dailyMixSources = sqliteTable('daily_mix_sources', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('default'),
  dateKey: text('date_key').notNull(), // YYYY-MM-DD in user's configured timezone
  platform: text('platform').notNull(), // 'netease' | 'qqmusic'
  accountId: text('account_id').notNull(),
  accountName: text('account_name').notNull(),
  playlistId: text('playlist_id').notNull(),
  status: text('status').notNull().default('SUCCESS'), // 'SUCCESS' | 'FAILED'
  tracksJson: text('tracks_json').notNull().default('[]'),
  fingerprint: text('fingerprint'),
  trackCount: integer('track_count').notNull().default(0),
  lastSuccessAt: integer('last_success_at'),
  lastAttemptAt: integer('last_attempt_at').notNull(),
  lastError: text('last_error'),
});

export const dailyLinerNotes = sqliteTable('daily_liner_notes', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().default('default'),
  dateKey: text('date_key').notNull(),
  locale: text('locale').notNull().default('zh'),
  trackKey: text('track_key').notNull(),
  source: text('source').notNull().default('local'), // 'ai' | 'web' | 'local'
  sourceName: text('source_name'),
  sourceUrl: text('source_url'),
  category: text('category').notNull().default('library_memory'),
  headline: text('headline').notNull(),
  story: text('story').notNull(),
  funFact: text('fun_fact'),
  tagsJson: text('tags_json').notNull().default('[]'),
  trackJson: text('track_json').notNull(),
  createdAt: integer('created_at').notNull(),
});
