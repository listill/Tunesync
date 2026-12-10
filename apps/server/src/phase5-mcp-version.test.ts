import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpSettingsDto, McpTokenRotateResponseDto, SystemVersionStatusDto } from '@tunesync/shared';
import { buildServer, type ServerBundle } from './app.js';
import { MCP_TOOL_COUNT } from './core/mcp-server.js';
import {
  compareSemver,
  getAppVersion,
  getSystemVersionStatus,
  resetVersionCheckCache,
} from './core/version.js';

const tmpDirs: string[] = [];
const bundles: ServerBundle[] = [];
const mockServers: http.Server[] = [];
const originalReleasesApiUrl = process.env.GITHUB_RELEASES_API_URL;

async function listenHttpServer(server: http.Server): Promise<string> {
  mockServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock HTTP server');
  }
  return `http://127.0.0.1:${addr.port}`;
}

async function createTestBundle(
  options: Parameters<typeof buildServer>[0] = {},
): Promise<ServerBundle> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-phase5-'));
  tmpDirs.push(dir);
  const bundle = await buildServer({
    dataDir: dir,
    enableScheduler: false,
    ...options,
  });
  bundles.push(bundle);
  return bundle;
}

afterEach(async () => {
  resetVersionCheckCache();
  if (originalReleasesApiUrl === undefined) {
    delete process.env.GITHUB_RELEASES_API_URL;
  } else {
    process.env.GITHUB_RELEASES_API_URL = originalReleasesApiUrl;
  }

  while (bundles.length > 0) {
    const b = bundles.pop()!;
    await b.app.close().catch(() => {});
  }
  while (mockServers.length > 0) {
    const srv = mockServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 5.1: SemVer X.Y.Z Version & Update Checker', () => {
  it('follows SemVer 2.0.0 precedence including beta prereleases', () => {
    expect(getAppVersion()).toBe('1.0.0-beta.3');
    expect(compareSemver('1.0.0-beta.1', '1.0.0-beta.2')).toBe(-1);
    expect(compareSemver('1.0.0-beta.2', '1.0.0-rc.1')).toBe(-1);
    expect(compareSemver('1.0.0-beta.2', '1.0.0')).toBe(-1);
    expect(compareSemver('1.0.0', '1.0.0-beta.9')).toBe(1);
    expect(compareSemver('v1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('1.0.1', '1.0.0')).toBe(1);
    expect(compareSemver('1.2.0', '1.1.9')).toBe(1);
    expect(compareSemver('2.0.0', '1.9.9')).toBe(1);
  });

  it('GET /api/system/version detects newer beta/stable releases and stays public under password lock', async () => {
    const releasesServer = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify([
          {
            tag_name: 'v1.0.0-beta.4',
            name: 'Tunesync v1.0.0-beta.4',
            html_url: 'https://github.com/listill/Tunesync/releases/tag/v1.0.0-beta.4',
            draft: false,
            prerelease: true,
            published_at: '2026-12-11T00:00:00Z',
          },
          {
            tag_name: 'v1.0.0-beta.3',
            name: 'Tunesync v1.0.0-beta.3',
            html_url: 'https://github.com/listill/Tunesync/releases/tag/v1.0.0-beta.3',
            draft: false,
            prerelease: true,
            published_at: '2026-12-10T00:00:00Z',
          },
        ]),
      );
    });
    process.env.GITHUB_RELEASES_API_URL = await listenHttpServer(releasesServer);

    const bundle = await createTestBundle({ envPassword: 'super-secret-password' });

    // /api/health reports SemVer version dynamically
    const healthRes = await bundle.app.inject({ method: 'GET', url: '/api/health' });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json<{ version: string }>().version).toBe('1.0.0-beta.3');

    // /api/system/version is accessible without session cookie even when lock screen is enabled
    const verRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/system/version?force=true',
    });
    expect(verRes.statusCode).toBe(200);
    const body = verRes.json<SystemVersionStatusDto>();
    expect(body.currentVersion).toBe('1.0.0-beta.3');
    expect(body.latestVersion).toBe('1.0.0-beta.4');
    expect(body.hasUpdate).toBe(true);
    expect(body.isPrerelease).toBe(true);
    expect(body.license).toBe('AGPL-3.0');

    // Stable version ignores prerelease tags
    const stableCheck = await getSystemVersionStatus({
      force: true,
      currentVersionOverride: '1.0.0',
    });
    expect(stableCheck.hasUpdate).toBe(false);
    expect(stableCheck.latestVersion).toBeNull();
  });
});

describe('Phase 5.2 & 5.3: Streamable HTTP MCP Server & Stdio Bridge', () => {
  it('enforces disabled state, Bearer auth, read-only guardrails, and executes end-to-end MCP tools', async () => {
    const bundle = await createTestBundle();

    // 1) Disabled by default -> 503
    const disabledRes = await bundle.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(disabledRes.statusCode).toBe(503);

    // 2) Enable MCP & rotate token via settings API
    const enableRes = await bundle.app.inject({
      method: 'PUT',
      url: '/api/settings/mcp',
      payload: { enabled: true, readOnly: false },
    });
    expect(enableRes.statusCode).toBe(200);
    const enabledDto = enableRes.json<McpSettingsDto>();
    expect(enabledDto.enabled).toBe(true);
    expect(enabledDto.hasToken).toBe(true);
    expect(enabledDto.toolCount).toBe(MCP_TOOL_COUNT);

    const rotRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/settings/mcp/rotate-token',
    });
    expect(rotRes.statusCode).toBe(200);
    const { token } = rotRes.json<McpTokenRotateResponseDto>();
    expect(token.startsWith('ts_mcp_')).toBe(true);

    // 3) Missing or invalid Bearer token -> 401
    const unauthRes = await bundle.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer wrong-token',
      },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(unauthRes.statusCode).toBe(401);

    // 4) Connect real @modelcontextprotocol/sdk StreamableHTTPClientTransport over localhost
    await bundle.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = bundle.app.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind test Tunesync server');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const httpTransport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    });
    const client = new Client({ name: 'vitest-mcp-client', version: '1.0.0' }, { capabilities: {} });
    await client.connect(httpTransport);

    try {
      const toolsList = await client.listTools();
      expect(toolsList.tools).toHaveLength(MCP_TOOL_COUNT);
      const toolNames = toolsList.tools.map((t) => t.name);
      expect(toolNames).toContain('get_system_status');
      expect(toolNames).toContain('add_account');
      expect(toolNames).toContain('diff_and_deduplicate_rule');
      expect(toolNames).toContain('batch_approve_reviews');
      expect(toolNames).toContain('replace_or_ignore_dead_track');

      const resourcesList = await client.listResources();
      expect(resourcesList.resources.map((r) => r.uri)).toEqual(
        expect.arrayContaining(['tunesync://status', 'tunesync://rules', 'tunesync://insights']),
      );

      const promptsList = await client.listPrompts();
      expect(promptsList.prompts.map((p) => p.name)).toEqual(
        expect.arrayContaining([
          'audit_and_rescue_dead_tracks',
          'deduplicate_playlists',
          'library_health_report',
        ]),
      );

      // Call get_system_status
      const statusCall = await client.callTool({
        name: 'get_system_status',
        arguments: {},
      });
      expect(statusCall.isError).not.toBe(true);
      const statusText = (statusCall.content as Array<{ text?: string }>)[0]?.text ?? '{}';
      const statusJson = JSON.parse(statusText) as { version: { currentVersion: string }; mcpReadOnly: boolean };
      expect(statusJson.version.currentVersion).toBe('1.0.0-beta.3');
      expect(statusJson.mcpReadOnly).toBe(false);

      // Call add_account (public_only QQ Music account) and verify zero credential leakage on list_accounts
      const addCall = await client.callTool({
        name: 'add_account',
        arguments: {
          platform: 'qqmusic',
          displayName: 'MCP Demo QQ',
          payload: { mode: 'public_only' },
        },
      });
      expect(addCall.isError).not.toBe(true);

      const listCall = await client.callTool({ name: 'list_accounts', arguments: {} });
      const accountsText = (listCall.content as Array<{ text?: string }>)[0]?.text ?? '[]';
      expect(accountsText).toContain('MCP Demo QQ');
      expect(accountsText).not.toContain('credentialsEncrypted');

      // Switch to Read-Only mode -> mutating tools must be blocked, read-only tools still succeed
      await bundle.app.inject({
        method: 'PUT',
        url: '/api/settings/mcp',
        payload: { readOnly: true },
      });

      const blockedWrite = await client.callTool({
        name: 'add_account',
        arguments: {
          platform: 'netease',
          displayName: 'Should Be Blocked',
          payload: { mode: 'public_only' },
        },
      });
      expect(blockedWrite.isError).toBe(true);
      const blockedText = (blockedWrite.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(blockedText).toContain('MCP_READ_ONLY');

      const stillReadable = await client.callTool({ name: 'list_accounts', arguments: {} });
      expect(stillReadable.isError).not.toBe(true);

      // 5) Verify standalone stdio bridge package connects cleanly to the same /mcp endpoint
      const { createTunesyncStdioBridge } = await import('../../../packages/mcp/dist/index.js');
      const bridge = await createTunesyncStdioBridge({ url: baseUrl, token });
      try {
        const bridgedTools = await bridge.client.listTools();
        expect(bridgedTools.tools).toHaveLength(MCP_TOOL_COUNT);
      } finally {
        await bridge.close();
      }
    } finally {
      await client.close();
    }
  });
});
