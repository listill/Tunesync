import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

export interface TunesyncStdioBridgeOptions {
  /** Tunesync base URL (e.g. http://127.0.0.1:3000) or full /mcp URL */
  url: string;
  /** Tunesync MCP Bearer token */
  token: string;
  /** Optional version override for MCP server metadata */
  version?: string;
}

export function resolveMcpEndpointUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  const withEndpoint = /\/mcp$/i.test(trimmed) ? trimmed : `${trimmed}/mcp`;
  return new URL(withEndpoint);
}

/**
 * Creates a stdio <-> Streamable HTTP MCP bridge connected to a live Tunesync instance.
 * Guarantees 100% tool, resource, and prompt parity with Tunesync's built-in /mcp endpoint.
 */
export async function createTunesyncStdioBridge(options: TunesyncStdioBridgeOptions): Promise<{
  server: Server;
  client: Client;
  startStdio: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const endpointUrl = resolveMcpEndpointUrl(options.url);
  const token = options.token.trim();
  if (!token) {
    throw new Error('Missing TUNESYNC_MCP_TOKEN. Generate one in Tunesync Settings -> MCP.');
  }

  const version = options.version ?? '1.0.0-beta.6';

  const httpTransport = new StreamableHTTPClientTransport(endpointUrl, {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });

  const client = new Client(
    {
      name: 'tunesync-mcp-bridge',
      version,
    },
    {
      capabilities: {},
    },
  );

  await client.connect(httpTransport);

  const server = new Server(
    {
      name: 'tunesync',
      version,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (req) => {
    return client.listTools(req.params);
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    return client.callTool(req.params);
  });

  server.setRequestHandler(ListResourcesRequestSchema, async (req) => {
    return client.listResources(req.params);
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    return client.readResource(req.params);
  });

  server.setRequestHandler(ListPromptsRequestSchema, async (req) => {
    return client.listPrompts(req.params);
  });

  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    return client.getPrompt(req.params);
  });

  let stdioTransport: StdioServerTransport | null = null;

  return {
    server,
    client,
    async startStdio() {
      stdioTransport = new StdioServerTransport();
      await server.connect(stdioTransport);
    },
    async close() {
      await server.close().catch(() => {});
      await client.close().catch(() => {});
      if (stdioTransport) {
        await stdioTransport.close().catch(() => {});
      }
    },
  };
}
