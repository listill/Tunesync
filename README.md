<p align="center">
  <img src="./docs/tunesync-lockup.svg" alt="Tunesync" height="64" />
</p>

<p align="center">
  <strong>Local-first, self-hosted cross-platform music &amp; video-music playlist sync hub</strong><br/>
  QQ Music · NetEase Cloud · Spotify · Apple Music · YouTube Music · Bilibili · YouTube · Tidal · Deezer · Qobuz · Navidrome · Jellyfin · Plex
</p>

<p align="center">
  <a href="https://github.com/listill/Tunesync/actions/workflows/ci.yml"><img src="https://github.com/listill/Tunesync/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/listill/Tunesync/actions/workflows/docker.yml"><img src="https://github.com/listill/Tunesync/actions/workflows/docker.yml/badge.svg" alt="Docker GHCR" /></a>
  <a href="https://github.com/listill/Tunesync/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-2563EB?style=flat-square" alt="License: AGPL-3.0" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-10B981?style=flat-square" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/platforms-13%20integrated-0EA5E9?style=flat-square" alt="13 Platforms" />
  <img src="https://img.shields.io/badge/video%20music-Bilibili%20%26%20YouTube-FB7299?style=flat-square" alt="Video Music: Bilibili & YouTube" />
  <img src="https://img.shields.io/badge/MCP-58%20tools-0284C7?style=flat-square" alt="MCP Server" />
  <img src="https://img.shields.io/badge/encryption-AES--256--GCM-0F172A?style=flat-square" alt="AES-256-GCM" />
</p>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

---

## Why Tunesync?

Tunesync keeps your playlists continuously synchronized across Chinese, international, Hi-Res, **video-music platforms (Bilibili & YouTube)**, and self-hosted NAS music libraries, running entirely on your own Mac, Linux server, NAS, or Docker host.

Unlike one-off cloud transfer subscriptions that require handing over credentials to third-party servers, Tunesync is engineered for **long-term automated synchronization**: it natively integrates **Bilibili Favorites / Watch Later** and **YouTube Playlists** into cross-platform music sync, distinguishes **Studio vs. Live / Official MV / Acoustic / Remix editions**, aligns **bilingual CJK/English metadata**, audits **duplicate/mismatched/grayed-out tracks**, bridges **streaming playlists to local lossless NAS servers**, and protects every playlist with **anti-wipe circuit breakers**.

### How Tunesync Compares

| Capability | Tunesync (Self-Hosted) | Typical Cloud Transfer Tools |
| --- | --- | --- |
| **Credential & Data Privacy** | 100% local SQLite + AES-256-GCM encryption | Credentials stored on third-party SaaS servers |
| **Platform Coverage** | Major Chinese & Global Streaming (incl. Hi-Res) + **2 Video Music (Bilibili & YouTube)** + 3 NAS servers + Discogs | No Bilibili/YouTube video curation; weak Chinese & NAS support |
| **Sync Topologies** | `APPEND_ONLY`, `MIRROR`, true 3-way `BIDIRECTIONAL`, `1 → N`, `N → 1` | Mostly one-way or basic paid sync |
| **Version & Video Intelligence** | Studio/Live/MV policies, artist/label priority, HD quality gate, OpenCC & pluggable AI | Basic title matching (frequent Live/Cover/low-res mismatches) |
| **Library Audit & Dead Rescue** | Duplicate/mismatch/cover-mill audit + gray-out scanner + one-click safe replacement | Rarely available |
| **Backups & Disaster Recovery** | Rolling local + WebDAV scheduled backups with passphrase encryption | No portable encrypted backup |
| **Cost & Licensing** | Free & Open Source (`AGPL-3.0`) | Monthly subscription & track caps |

---

## Spotlight: Video Music Ecosystem (Bilibili & YouTube Main Site)

Many listeners use **Bilibili** and **YouTube** as their primary music players: no recurring streaming paywalls, unmatched catalog coverage for regional releases, OSTs, rare live stages, and full high-bitrate uploads from official record labels (such as Sony Music China, Warner Music China, Universal Music China, JVR Music, and THE FIRST TAKE).

Tunesync natively integrates video sites alongside music apps, enabling continuous **two-way sync** between your music apps (QQ Music, NetEase, Spotify, Apple Music, etc.) and your Bilibili Favorite Folders / Watch Later (`toview`) or YouTube Playlists / Watch Later (`WL`) / Liked Videos (`LL`).

### What Makes Video Sync Actually Accurate?

- **Artist Official Channel & Record Label Priority**: Automatically detects and prioritizes the artist's own official channel (`Vevo`, `Topic`, verified artist accounts) alongside curated official record label presets with verified UIDs / Channel IDs (**Sony Music China**, **Warner Music China**, **Universal Music China**, **JVR Music**, **HIM International**, **THE FIRST TAKE**, etc.).
- **Ordered Preferred Creators & Blacklist**: Configure multiple preferred uploaders / channels in ranked priority order (drag or arrow reorder) and maintain a per-rule creator blacklist to hard-exclude unwanted uploaders.
- **Mode-Aware Video Matching**: Choose per sync rule between:
  - `STUDIO_AUDIO`: Studio recordings, official audio uploads, lyric videos, and clean MVs (automatically demotes speaker re-recordings and fan edits)
  - `OFFICIAL_MV`: Official music videos and 4K/HD remasters
  - `LIVE_CONCERT`: Concerts, music festival stages, and live sessions
  - `ANY`: Broadest match across all video editions
- **HD Quality Gate & Duration Window Guard**: Automatically inspects video resolution to reject low-res / low-bitrate rips (`HD 720p+` or `FHD 1080p+`, configurable), enforces strict mode-aware duration windows to filter out commentary/medleys, prefers single-part (`1P`) videos, and factors in view counts, video tags, and sub-zones.
- **Dedicated Video Music Library, Official Embeds, Creator Auto-Follow & Chapters Extractor**: Browse connected Bilibili folders and YouTube playlists with instant cached tab switching, **official `<iframe>` embed previews** for A/B version comparison (zero media downloading), dead video alerts, and **safe add-before-remove replacement**; auto-follow new releases from favorite Bilibili uploaders & YouTube channels, and extract individual tracks from **Bilibili creator collections (`/lists`), multi-P albums, and YouTube concert chapters**.
- **Anti-Bot & Stability Engineering**: Built-in Bilibili `bili_ticket` + WBI signing, isolated read/write WAF cooldown channels, silent `v_voucher` soft-WAF detection, adaptive backoff auto-resume, empty-search circuit breakers, and YouTube multi-`SAPISIDHASH` InnerTube authentication.

---

## Interface Showcase

> All screenshots below are captured from an isolated demo instance populated with synthetic data, showcasing both Light and Dark themes with full English / Chinese (`i18n`) support.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/screenshots/dashboard-light.png" alt="Tunesync Overview Dashboard (Light)" />
      <br/><sub><b>Overview Dashboard (Light)</b>: Account health, quick sync triggers, and live SSE terminal</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/screenshots/library-grid-dark.png" alt="My Library Grid View (Dark)" />
      <br/><sub><b>My Library (Dark)</b>: Cross-platform deduplication, version grouping, 30s preview &amp; lyrics</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/screenshots/rules-light.png" alt="Sync Rules (Light)" />
      <br/><sub><b>Sync Rules (Light)</b>: Bidirectional, Mirror, Multi-Source (N → 1), Diff &amp; Dry Run</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/screenshots/insights-light.png" alt="Library Insights (Light)" />
      <br/><sub><b>Library Insights (Light)</b>: ECharts sync telemetry, platform coverage &amp; copyright gaps</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/screenshots/dead-tracks-dark.png" alt="Dead Track Monitor (Dark)" />
      <br/><sub><b>Dead Track Monitor (Dark)</b>: Detect grayed-out/removed tracks &amp; rescue across platforms</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/screenshots/transfer-light.png" alt="Playlist Import & Export (Light)" />
      <br/><sub><b>Import &amp; Export (Light)</b>: M3U8/CSV/TXT, public music app share links &amp; Discogs vinyl/CD</sub>
    </td>
  </tr>
</table>

---

## Supported Platforms & Ecosystem

### Online Streaming Platforms (8)

| Platform | Auth Mode | Read Public & Private | Write / Remove / Create | Highlights |
| --- | --- | :---: | :---: | --- |
| **QQ Music** | Public (No Login) / Browser Cookie | ✅ | ✅ (Cookie) | Supports Favorites (`我喜欢`), custom playlists, share link/ID auto-parsing |
| **NetEase Cloud Music** | Public (No Login) / Browser Cookie | ✅ | ✅ (Cookie) | Pure `node:crypto` `weapi` signing (zero extra deps), multi-gateway search fallback |
| **Spotify** | OAuth 2.0 PKCE (+ optional Pathfinder cURL) | ✅ | ✅ | Adapted for 2026 Web API (`/items`, `limit <= 10`), `snapshot_id` cache, 429 cooldown gate |
| **Apple Music** | Browser Web Token | ✅ | ✅ | No `$99` Developer account needed; 25-track batch ISRC lookup, regional licensing checks |
| **YouTube Music** | Official OAuth 2.0 Hybrid / Cookie or cURL / Public | ✅ | ✅ | Official OAuth 2.0 auto-refreshing write + zero-quota search, or InnerTube Cookie mode (`LM` & Home mixes auto-archiving) |
| **Tidal** | OAuth 2.0 PKCE | ✅ | ✅ | Official OpenAPI v2 with native ISRC lookup and Hi-Res catalog support |
| **Deezer** | Public (No Login) / Access Token | ✅ | ✅ (Token) | Direct ISRC track lookup and public/personal playlist sync |
| **Qobuz** | User Auth Token / Email Login | ✅ | ✅ | Hi-Res API v0.2 with ISRC search and lossless catalog matching |

### Video Music Platforms (2)

| Platform | Auth Mode | Read Folders / Lists | Write / Remove / Create | Highlights |
| --- | --- | :---: | :---: | --- |
| **Bilibili** | Browser Cookie / Copy as cURL | ✅ | ✅ | Sync Favorite Folders & Watch Later (`toview`), official label UID presets, HD quality gate, WBI + `bili_ticket`, isolated read/write WAF cooldown & auto-resume |
| **YouTube (Main Site)** | Official OAuth 2.0 Hybrid / Cookie or cURL / Public | ✅ | ✅ | Official Data API v3 auto-refreshing write + zero-quota search, or Cookie mode (`WL`, `LL`, custom playlists) with official MV/Vevo priority |

### Local Lossless Media Servers (3)

| Platform | Auth Mode | Read & Write Playlists | Rate Limits | Highlights |
| --- | --- | :---: | :---: | --- |
| **Navidrome** | OpenSubsonic API (Salted MD5 Token) | ✅ | None (Local) | Sync streaming favorites straight into your NAS FLAC library; missing-track Webhook + instant rescan backfill |
| **Jellyfin / Emby** | API Key + User ID | ✅ | None (Local) | Full bidirectional playlist sync with local media server libraries |
| **Plex** | `X-Plex-Token` + Library Section | ✅ | None (Local) | Native Plex Music library matching, playlist creation, and item sync |

### Physical Media, Import & Metadata Ecosystem

- **Discogs**: Connect a Personal Access Token to expand your physical vinyl/CD **Collection**, **Wantlist**, or individual release into tracklists for importing into any streaming or NAS playlist.
- **MusicBrainz**: Free open metadata enrichment (WS/2) for automatic ISRC backfill and Studio/Live release disambiguation.
- **Public Share Link Parser**: Paste share messages or links from **QQ Music, NetEase Cloud, Spotify, Apple Music, YouTube Music, Qishui Music, Tidal, Deezer, Qobuz**, as well as **Bilibili folders / creator collections (`/lists`) / multi-P videos** and **YouTube playlists / concert chapters** without logging in; exporting video playlists automatically cleans noisy video suffixes.
- **Direct Local Music Folder Scanner & Apple Music XML Interop**: Zero-dependency native metadata tag scanner for **FLAC / ALAC / MP3 / M4A / OGG / Opus / WAV** directories (no external media server needed), streaming-to-local matching with playable `.m3u8` export and official purchase wishlists (Bandcamp / Qobuz / Discogs), plus full **Apple Music / iTunes `Library.xml`** bidirectional import/export with multi-playlist switching.
- **Multi-Source Lyrics**: Synced LRC and bilingual translation lyrics powered by **LRCLIB**, **NetEase Cloud**, and **QQ Music**, cached locally in SQLite.

---

## Core Capabilities

### 1. Flexible Sync Topologies & Anti-Wipe Guardrails
- **Append-Only (`APPEND_ONLY`)**: Deduplicates before writing and appends only new tracks without removing existing items.
- **Master-Slave Mirror (`MIRROR`)**: Mirrors additions and deletions from source to target, removing only tracks created by Tunesync (never touching manually added songs), protected by a configurable **anti-wipe circuit breaker** (default 30% + empty-source protection).
- **True Bidirectional Sync (`BIDIRECTIONAL`)**: 3-way snapshot diffing syncs additions and deletions in both directions (`A ↔ B`) with zero infinite loops, reverse review resolution, and dual-side circuit breakers.
- **Fan-Out (`1 → N`) & Multi-Source Aggregation (`N → 1`)**: Sync one master playlist out to many platforms, or aggregate multiple playlists across different platforms into a single deduplicated destination playlist.
- **Smart Dynamic Playlists (Smart Rules)**: Filter your merged local library by custom tags, version type (such as Live), language, decade, duration, artist, starred status, or platform, and automatically sync derived playlists to any music or video platform.
- **Ephemeral Official Playlist Auto-Archiver**: Automatically discover rotating official playlists (**NetEase Daily Recommendations & Radar, Apple Music Personalized Mixes, YouTube Music Home Mixes, Deezer Flow, QQ Music Radars, and Spotify Discover Weekly / Release Radar**, plus manual URL input) and preserve every track in `APPEND_ONLY` incremental archives before they get overwritten.
- **Zero-Disruption Account Updates & Cookie Sanitizer**: Automatically strips unrelated tracking cookies before local storage with transparent kept/dropped previews, and lets you refresh expired credentials in place without breaking rules or mappings.

### 2. Version Intelligence, Bilingual Matching & Pluggable AI
- **Per-Rule Version Policies**: `PREFER_STUDIO`, `PREFER_LIVE`, `KEEP_ORIGINAL`, `STRICT_STUDIO`, or `STRICT_LIVE`.
- **Cross-Language Alignment**: Built-in Traditional/Simplified Chinese normalization (`opencc-js`), translated subtitle stripping, ISRC pre-matching, MusicBrainz enrichment, and CJK/English artist alias resolution.
- **Pluggable AI Reranker**:
  - **Disabled**: Pure deterministic rules + ISRC + alias table (zero external AI calls).
  - **Local Ollama**: Fully offline privacy with local models (e.g. `qwen2.5:3b` / `qwen2.5:7b`).
  - **OpenAI-Compatible API**: Works with OpenAI, Gemini, DeepSeek, or any compatible endpoint.

### 3. My Library, Library Audit, Insights & Dead Track Monitor
- **My Library**: Multi-view **Tracks / Artists / Albums** hub with language, decade, duration, and coverage-gap filters, **full-text cached lyrics search**, custom tags & AI auto-tagging, floating batch organize workbench, 30s audio preview, and synced bilingual lyrics.
- **Library Audit & Mismatch Cleanup**: Scan any music or video playlist for exact duplicates, similar/alternate versions, low-quality covers/sped-up spam, and cross-platform mapping mismatches. Supports one-click batch cleanup, **Confirm Match** dismissal (with automatic cross-script artist alias learning), and pre-sync guardrails that stop cover-mill or duration/artist mismatches before they enter your playlists.
- **Video Music Library**: Dedicated workspace for connected Bilibili and YouTube libraries with instant cached tab switching, official iframe embed playback, creator release subscriptions, collections/multi-P/chapters extraction, and safe add-before-remove video replacement.
- **Library Insights & Listening Profile (Scrobble)**: Interactive **ECharts** telemetry dashboard displaying sync trends, platform coverage, and copyright gaps, paired with **ListenBrainz (free, zero API key)** & **Last.fm** integration to visualize real listening trends, measure library overlap, and sync Monthly Heavy Rotation / Yearly Rewind playlists to any platform.
- **Dead & Grayed-Out Track Monitor**: Scheduled scanner that detects unavailable, copyright-expired, or region-blocked tracks across playlists, notifies you automatically, and offers one-click **in-platform or cross-platform replacement search** with duplicate checks.

### 4. Playlist Diff, Import/Export & Review Queue
- **Live Playlist Diff & Safe Deduplication**: Inspect missing tracks, target-only tracks, and duplicate/alternate album editions in real time, with one-click safe deduplication and re-sync.
- **Playlist Import & Export**: Import from `.m3u8`, `.csv`, plain text, public music app share links, or Discogs vinyl/CD libraries with optional AI reranking; export any playlist to `.m3u8`, `.csv`, or Markdown.
- **High-Speed Review Queue**: Batch checkboxes with **Shift + Click** range selection, quick-select filters (`≥80%`), one-click threshold approval, and inline manual target-library search.

### 5. Security, Automated Backups & Notifications
- **AES-256-GCM Local Encryption**: All credentials, cookies, OAuth tokens, and API keys are encrypted at rest in SQLite (WAL mode).
- **Scheduled Rolling Local + WebDAV Backups**: Automate daily/weekly snapshots to local rolling storage and **WebDAV** (Synology/fnOS NAS, Alist, Nextcloud, Jianguoyun), with optional independent **`scrypt + AES-256-GCM` passphrase encryption** for safe cloud storage.
- **Access Password & Desktop Lock Screen**: Enable in **Settings → Security** or force at boot via `TUNESYNC_PASSWORD` (`scrypt` hashing, `HMAC-SHA256` `HttpOnly` cookies, automatic HTTPS `Secure` detection, per-IP brute-force rate limiting, and Logout All Devices).
- **Push Notifications**: Built-in **Webhook (Feishu / DingTalk / Discord / Slack)**, **Telegram Bot**, **Bark (iOS)**, and **Missing-Track Automation Webhook** (for self-hosted NAS workflows).
- **Bilingual UI & Themes**: Full **English / 简体中文** switcher and **Light / Dark** theme persisted in the browser.
- **Built-in Version & Update Checker**: Follows SemVer (`X.Y.Z`) with automatic GitHub Releases update notifications and release changelog links.

---

## MCP Server (AI Agent Automation)

Tunesync includes a full **Model Context Protocol (MCP)** integration exposing **58 tools, 3 resources (`tunesync://status`, `tunesync://rules`, `tunesync://insights`), and 3 workflow prompts**, enabling AI clients such as **Antigravity**, **Claude Desktop**, **Cursor**, and **Windsurf** to manage Tunesync end-to-end through natural language.

### Tool Coverage Matrix

| Domain | Count | Key MCP Tools |
| --- | :---: | --- |
| **Accounts & Playlists** | 8 | `list_accounts`, `add_account` (all 13 platforms), `update_account_credentials`, `check_account_health`, `get_oauth_url`, `list_playlists`, `create_playlist`, `delete_account` |
| **Sync, Smart Rules & Ephemeral Archives** | 16 | `list_sync_rules`, `create_sync_rule`, `run_sync`, `diff_and_deduplicate_rule`, `list_smart_playlists`, `preview_smart_playlist`, `create_smart_playlist`, `run_smart_playlist`, `discover_ephemeral_playlists`, `create_ephemeral_archive`, etc. |
| **Reviews, Audit & Dead Track Rescue** | 11 | `list_reviews`, `batch_approve_reviews`, `scan_dead_tracks`, `replace_or_ignore_dead_track`, `scan_library_audit`, `clean_library_audit_items`, `confirm_library_audit_match`, etc. |
| **Video Library, Creator Feed & Chapters** | 7 | `list_video_library_items`, `search_video_candidates`, `replace_video_library_item`, `block_video_creator`, `list_creator_subscriptions`, `create_creator_subscription`, `parse_video_chapters` |
| **Library, Scrobble, Local Folders & Ops** | 16 | `query_library`, `organize_library_tracks`, `auto_tag_library_tracks`, `get_scrobble_insights`, `sync_scrobble_playlist`, `list_local_music_folders`, `scan_local_music_folder`, `match_playlist_to_local_folder`, `parse_playlist_source` (incl. XML), `export_playlist` (incl. XML), `trigger_auto_backup`, etc. |

### Mode 1: Built-in Streamable HTTP (`POST /mcp`, Recommended)

Enable the built-in MCP server in **Settings → MCP Server** (or set `TUNESYNC_MCP_TOKEN`), copy your Bearer token, and add the following to your AI client config:

```json
{
  "mcpServers": {
    "tunesync": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer ts_mcp_your_token_here"
      }
    }
  }
}
```

### Mode 2: Standalone `stdio` CLI Bridge (`packages/mcp`)

For desktop clients that require local `stdio` servers (such as Claude Desktop), run `pnpm build` once and connect to any local or remote Tunesync server:

```json
{
  "mcpServers": {
    "tunesync": {
      "command": "node",
      "args": ["/path/to/Tunesync/packages/mcp/dist/cli.js"],
      "env": {
        "TUNESYNC_URL": "http://127.0.0.1:3000",
        "TUNESYNC_MCP_TOKEN": "ts_mcp_your_token_here"
      }
    }
  }
}
```

### Example AI Prompts

- *"Check all open grayed-out or copyright-removed tracks, find playable replacements on Spotify or Apple Music, and summarize the rescue plan before replacing."*
- *"Run a dry-run diff on my QQ Music to Spotify rule, list duplicate or alternate-edition tracks, and safely deduplicate while keeping primary studio versions."*
- *"Batch approve all pending review items with a match score of at least 85%, then trigger an encrypted backup."*
- *"Generate a 30-day health report of my music library coverage, top artists, and platform copyright gaps."*

### MCP Security Guardrails

- **Dedicated Bearer Token**: Stored AES-256-GCM encrypted in SQLite with one-click rotation in **Settings → MCP Server** (or managed via `TUNESYNC_MCP_TOKEN`).
- **Read-Only Safety Mode**: Toggle on in **Settings → MCP Server** (or `TUNESYNC_MCP_READ_ONLY=true`) to lock all write/delete tools while keeping queries, diffs, insights, and dry-run previews available.
- **Zero Credential Leakage**: Raw cookies, OAuth tokens, and API keys are never returned to the LLM, and credential-bearing backup exports or full-database resets are permanently excluded from MCP.

---

## Quick Start

### Option 1: Docker / GHCR Prebuilt Image (Recommended, `amd64` & `arm64`)

Pull the multi-architecture image directly (works on x86_64 Linux servers, Apple Silicon, Synology/fnOS NAS, and Raspberry Pi):

```bash
docker run -d \
  --name tunesync \
  --restart unless-stopped \
  -p 3000:3000 \
  -v "$(pwd)/data:/app/data" \
  ghcr.io/listill/tunesync:latest
```

Or deploy with Docker Compose:

```bash
git clone https://github.com/listill/Tunesync.git
cd Tunesync

# Pull prebuilt GHCR image and start (add --build to compile locally)
docker compose pull && docker compose up -d

# View logs
docker compose logs -f

# Stop
docker compose down
```

Open `http://127.0.0.1:3000` in your browser.

> **Docker Tips**
> - **Host Ollama**: Set Base URL in **Settings → AI** to `http://host.docker.internal:11434/v1`.
> - **HTTP Proxy**: Uncomment `HTTP_PROXY` / `HTTPS_PROXY` in [docker-compose.yml](./docker-compose.yml) if your network requires a proxy for international platforms.

### Option 2: Run from Source (Node.js 22+ & pnpm 9+)

```bash
# 1. Install dependencies
pnpm install

# 2. Development mode (Fastify API :3000 + Vite Web UI :5173)
pnpm dev

# 3. Production build & single-port server (http://127.0.0.1:3000)
pnpm build
pnpm start

# 4. Run full unit & E2E integration test suite
pnpm test
```

### Public Cloud / VPS Deployment

When exposing Tunesync beyond `127.0.0.1`:

```bash
HOST=0.0.0.0 \
PORT=3000 \
TUNESYNC_PASSWORD="your-strong-passphrase" \
SPOTIFY_REDIRECT_URI="https://music.example.com/api/auth/spotify/callback" \
TIDAL_REDIRECT_URI="https://music.example.com/api/auth/tidal/callback" \
pnpm start
```

- Place Tunesync behind an **HTTPS reverse proxy** (Caddy, Nginx, or Cloudflare Tunnel) forwarding `X-Forwarded-Proto: https` and `X-Forwarded-For`, so session cookies automatically set `Secure` and brute-force rate limiting tracks real client IPs.
- If you forget a UI-configured password, set `TUNESYNC_PASSWORD` and restart to regain access.

---

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` for Docker / remote access) |
| `PORT` | `3000` | Unified Web UI & REST API port |
| `DATA_DIR` | `./data` | Directory storing `tunesync.db`, `.master.key`, and rolling `backups/` |
| `TUNESYNC_MASTER_KEY` | *(auto-generated)* | Optional 32-byte hex or passphrase for AES-256-GCM local encryption |
| `TUNESYNC_PASSWORD` | *(disabled)* | Optional global access password (enforces lock screen on boot) |
| `SPOTIFY_REDIRECT_URI` | `http://127.0.0.1:3000/api/auth/spotify/callback` | Spotify OAuth 2.0 PKCE callback URL |
| `TIDAL_REDIRECT_URI` | `http://127.0.0.1:3000/api/auth/tidal/callback` | Tidal OAuth 2.0 PKCE callback URL |
| `TUNESYNC_MCP_TOKEN` | *(managed in UI)* | Optional Bearer token to force-enable and manage the `/mcp` server via env |
| `TUNESYNC_MCP_READ_ONLY` | `false` | Optional `true` to lock MCP into read-only mode |
| `HTTP_PROXY` / `HTTPS_PROXY` | *(unset)* | Optional outbound proxy for external music platform APIs |

---

## Project Structure

```text
Tunesync/
├── packages/shared      # Shared TypeScript types & Zod validation schemas
├── packages/mcp         # Standalone stdio MCP CLI bridge (@tunesync/mcp)
├── apps/server          # Node.js + Fastify + Drizzle/SQLite + 13 platform adapters & /mcp server
│   ├── src/adapters/    # QQ Music, NetEase, Spotify, Apple Music, YouTube Music, Bilibili,
│   │                    # YouTube, Tidal, Deezer, Qobuz, Navidrome, Jellyfin, Plex
│   ├── src/core/        # Sync engine, matcher, video-matcher, version classifier, library,
│   │                    # library-audit, insights, lyrics, dead-track monitor, transfer,
│   │                    # Discogs, auto-backup, auth
│   └── src/routes/      # REST API, video-library cache, stream preview proxy & SSE progress
├── apps/web             # React 19 + Vite 6 + Tailwind CSS v4 + ECharts 6 Web UI
│   └── src/locales/     # Strict typed zh-CN & en-US i18n packs
├── docs/                # Brand assets & redacted UI showcase screenshots
├── Dockerfile           # Multi-stage multi-arch container image
└── docker-compose.yml   # Single-command self-hosted deployment
```

---

## Tech Stack

- **Backend**: TypeScript, Node.js 22+, Fastify, Drizzle ORM, `better-sqlite3`, Zod, `croner`, `opencc-js`
- **Frontend**: React 19, Vite 6, Tailwind CSS v4, ECharts 6, Lucide Icons
- **Testing & CI**: Vitest (142 unit & end-to-end integration tests across 12 test suites, including Bilibili/YouTube video sync, library audit, MCP protocol E2E, and AST i18n parity guards)

---

## Contributing

Contributions, bug reports, and platform adapter improvements are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening an issue or pull request.

---

## Legal & Compliance Disclaimer

- **Unofficial Independent Project**: Tunesync is an independent, non-commercial, self-hosted open-source project. It is **not** affiliated with, sponsored by, endorsed by, or officially connected to **QQ Music (Tencent Music Entertainment)**, **NetEase Cloud Music**, **Spotify**, **Apple Music / iTunes (Apple Inc.)**, **YouTube / YouTube Music (Google LLC)**, **Bilibili**, **Tidal**, **Deezer**, **Qobuz**, **Qishui Music**, **Navidrome**, **Jellyfin**, **Plex**, **Discogs**, **MusicBrainz**, or **LRCLIB**.
- **Trademarks & Brand Assets**: All third-party product names, service marks, trademarks, and brand logos displayed in the UI or documentation are the property of their respective owners and are used strictly for descriptive identification of compatible platforms.
- **No Copyrighted Media Redistribution**: Tunesync only synchronizes playlist and favorite metadata (titles, artists, albums, ISRCs, and playlist/video item references) and plays official 30-second public catalog preview clips where provided by public preview endpoints. It does **not** rip, download, transcode, host, or redistribute full copyrighted audio or video files, nor does it circumvent DRM or paywalls.
- **User Responsibility**: All authentication, API requests, credential storage, and playlist synchronization run locally on the user's own hardware. Users are solely responsible for complying with each platform's Terms of Service and applicable local laws.

---

## License

Tunesync is free software released under the [**GNU Affero General Public License v3.0 (AGPL-3.0)**](./LICENSE).

You are free to use, study, modify, and self-host Tunesync under the terms of the AGPL-3.0. If you modify Tunesync and run it as a network service for others, you must make the complete corresponding source code available under the same license.

<p align="center">
  <sub>© 2026 Tunesync Contributors · Licensed under <a href="./LICENSE">AGPL-3.0</a></sub>
</p>
