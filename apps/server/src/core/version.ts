import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SystemVersionStatusDto } from '@tunesync/shared';

const REPO_URL = 'https://github.com/listill/Tunesync';
const DEFAULT_RELEASES_API_URL = 'https://api.github.com/repos/listill/Tunesync/releases?per_page=10';
const LICENSE_NAME = 'AGPL-3.0';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const FETCH_TIMEOUT_MS = 5_000;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<string | number>;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part))
    : [];
  return { major, minor, patch, prerelease };
}

export function normalizeSemver(raw: string): string {
  return raw.trim().replace(/^[vV]/, '');
}

/**
 * Compares two SemVer strings according to SemVer 2.0.0 precedence.
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return 0;

  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1; // Stable > prerelease
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aIsNum = typeof ai === 'number';
    const bIsNum = typeof bi === 'number';
    if (aIsNum && bIsNum) return ai > bi ? 1 : -1;
    if (aIsNum) return -1; // Numeric identifiers always have lower precedence than non-numeric
    if (bIsNum) return 1;
    return String(ai) > String(bi) ? 1 : -1;
  }
  return 0;
}

let cachedAppVersion: string | null = null;

export function getAppVersion(): string {
  if (cachedAppVersion) return cachedAppVersion;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../package.json'),
    path.resolve(here, '../../../../package.json'),
  ];
  for (const pkgPath of candidates) {
    try {
      const raw = fs.readFileSync(pkgPath, 'utf8');
      const parsed = JSON.parse(raw) as { version?: string };
      if (parsed.version && parseSemver(parsed.version)) {
        cachedAppVersion = normalizeSemver(parsed.version);
        return cachedAppVersion;
      }
    } catch {
      // Try next candidate
    }
  }
  cachedAppVersion = '1.0.0-beta.3';
  return cachedAppVersion;
}

interface GitHubReleaseItem {
  tag_name?: string;
  name?: string;
  html_url?: string;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string;
}

let cachedStatus: SystemVersionStatusDto | null = null;
let cachedAtMs = 0;

export function resetVersionCheckCache(): void {
  cachedStatus = null;
  cachedAtMs = 0;
}

export async function getSystemVersionStatus(
  options: { force?: boolean; currentVersionOverride?: string } = {},
): Promise<SystemVersionStatusDto> {
  const currentVersion = normalizeSemver(options.currentVersionOverride || getAppVersion());
  const parsedCurrent = parseSemver(currentVersion);
  const currentIsPrerelease = Boolean(parsedCurrent && parsedCurrent.prerelease.length > 0);

  if (
    !options.force &&
    !options.currentVersionOverride &&
    cachedStatus &&
    Date.now() - cachedAtMs < CACHE_TTL_MS
  ) {
    return cachedStatus;
  }

  const baseStatus: SystemVersionStatusDto = {
    currentVersion,
    latestVersion: null,
    hasUpdate: false,
    isPrerelease: currentIsPrerelease,
    latestIsPrerelease: false,
    releaseUrl: `${REPO_URL}/releases`,
    releaseName: null,
    publishedAt: null,
    checkedAt: Date.now(),
    checkError: null,
    repoUrl: REPO_URL,
    license: LICENSE_NAME,
  };

  // Avoid hitting live GitHub API during tests unless explicitly pointed at a mock server
  if (process.env.VITEST && !process.env.GITHUB_RELEASES_API_URL) {
    return baseStatus;
  }

  const endpoint = process.env.GITHUB_RELEASES_API_URL || DEFAULT_RELEASES_API_URL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `Tunesync/${currentVersion} (+${REPO_URL})`,
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      const errStatus: SystemVersionStatusDto = {
        ...baseStatus,
        checkError: `GitHub API HTTP ${res.status}`,
      };
      if (!options.currentVersionOverride) {
        cachedStatus = errStatus;
        cachedAtMs = Date.now();
      }
      return errStatus;
    }

    const rawJson = (await res.json()) as GitHubReleaseItem[] | GitHubReleaseItem;
    const releases = Array.isArray(rawJson) ? rawJson : [rawJson];

    const candidates = releases
      .filter((rel) => !rel.draft && typeof rel.tag_name === 'string' && parseSemver(rel.tag_name))
      .filter((rel) => {
        const parsed = parseSemver(rel.tag_name!);
        const isPre = Boolean(rel.prerelease || (parsed && parsed.prerelease.length > 0));
        // If running a prerelease (e.g. 1.0.0-beta.1), consider both newer betas and stable releases.
        // If running a stable X.Y.Z release, only suggest stable releases.
        return currentIsPrerelease || !isPre;
      })
      .sort((a, b) => compareSemver(b.tag_name!, a.tag_name!));

    const best = candidates[0];
    if (!best?.tag_name) {
      if (!options.currentVersionOverride) {
        cachedStatus = baseStatus;
        cachedAtMs = Date.now();
      }
      return baseStatus;
    }

    const latestVersion = normalizeSemver(best.tag_name);
    const parsedLatest = parseSemver(latestVersion);
    const latestIsPrerelease = Boolean(
      best.prerelease || (parsedLatest && parsedLatest.prerelease.length > 0),
    );
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;

    const result: SystemVersionStatusDto = {
      ...baseStatus,
      latestVersion,
      hasUpdate,
      latestIsPrerelease,
      releaseUrl: best.html_url || `${REPO_URL}/releases/tag/${best.tag_name}`,
      releaseName: best.name || best.tag_name,
      publishedAt: best.published_at || null,
      checkedAt: Date.now(),
      checkError: null,
    };

    if (!options.currentVersionOverride) {
      cachedStatus = result;
      cachedAtMs = Date.now();
    }
    return result;
  } catch (err) {
    const errStatus: SystemVersionStatusDto = {
      ...baseStatus,
      checkError: err instanceof Error ? err.message : 'Update check failed',
    };
    return errStatus;
  } finally {
    clearTimeout(timer);
  }
}
