#!/usr/bin/env node
import { createTunesyncStdioBridge } from './index.js';

function parseCliArgs(argv: string[]): { url?: string; token?: string; help?: boolean } {
  const result: { url?: string; token?: string; help?: boolean } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if ((arg === '--url' || arg === '-u') && argv[i + 1]) {
      result.url = argv[++i];
    } else if (arg?.startsWith('--url=')) {
      result.url = arg.slice('--url='.length);
    } else if ((arg === '--token' || arg === '-t') && argv[i + 1]) {
      result.token = argv[++i];
    } else if (arg?.startsWith('--token=')) {
      result.token = arg.slice('--token='.length);
    }
  }
  return result;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    process.stderr.write(
      [
        'Tunesync MCP stdio bridge (v1.0.0-beta.6)',
        '',
        'Usage:',
        '  tunesync-mcp --url http://127.0.0.1:3000 --token ts_mcp_...',
        '',
        'Environment Variables:',
        '  TUNESYNC_URL        Tunesync server URL (default: http://127.0.0.1:3000)',
        '  TUNESYNC_MCP_TOKEN  Bearer token generated in Tunesync Settings -> MCP',
        '',
      ].join('\n'),
    );
    process.exit(0);
  }

  const url = args.url || process.env.TUNESYNC_URL || 'http://127.0.0.1:3000';
  const token = args.token || process.env.TUNESYNC_MCP_TOKEN || '';

  if (!token.trim()) {
    process.stderr.write(
      'Error: Missing TUNESYNC_MCP_TOKEN (or --token). Enable MCP and copy a token in Tunesync Settings -> MCP.\n',
    );
    process.exit(1);
  }

  const bridge = await createTunesyncStdioBridge({ url, token });
  const shutdown = async () => {
    await bridge.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await bridge.startStdio();
  process.stderr.write(`Tunesync MCP stdio bridge connected to ${url}\n`);
}

main().catch((err) => {
  process.stderr.write(
    `Tunesync MCP bridge failed: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
