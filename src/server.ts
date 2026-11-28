import type { Server as NodeHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Request, Response } from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { ChromeUpstream } from "./upstream.js";

export interface BrokerServerOptions {
  host?: string;
  port?: number;
  upstream: ChromeUpstream;
}

export interface RunningBrokerServer {
  host: string;
  port: number;
  mcpUrl: string;
  healthUrl: string;
  close(): Promise<void>;
}

export async function createBrokerServer(
  options: BrokerServerOptions,
): Promise<RunningBrokerServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8790;
  const app = createMcpExpressApp({ host });

  app.get("/healthz", (_req: Request, res: Response) => {
    const health = options.upstream.health;
    res.json({
      ok: true,
      upstream: options.upstream.status,
      transport: health.transport,
      chrome: health.chrome,
      consecutiveTimeouts: health.consecutiveTimeouts,
      lastSuccessfulToolCallAt: health.lastSuccessfulToolCallAt,
      backends: health.backends,
    });
  });

  app.post("/mcp", async (req: Request, res: Response) => {
    const protocolServer = createProtocolServer(options.upstream);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    try {
      await protocolServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    } finally {
      if (res.writableEnded) {
        await transport.close().catch(() => undefined);
        await protocolServer.close().catch(() => undefined);
      } else {
        res.once("close", () => {
          void transport.close().catch(() => undefined);
          void protocolServer.close().catch(() => undefined);
        });
      }
    }
  });

  app.get("/mcp", (_req: Request, res: Response) => {
    res.status(405).json(mcpMethodNotAllowed());
  });
  app.delete("/mcp", (_req: Request, res: Response) => {
    res.status(405).json(mcpMethodNotAllowed());
  });

  const httpServer = await listen(app.listen.bind(app), host, port);
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    await closeHttpServer(httpServer);
    throw new Error("Broker server did not expose a TCP address.");
  }

  const actualPort = (address as AddressInfo).port;
  let closed = false;
  return {
    host,
    port: actualPort,
    mcpUrl: `http://${host}:${actualPort}/mcp`,
    healthUrl: `http://${host}:${actualPort}/healthz`,
    async close() {
      if (closed) return;
      closed = true;
      await closeHttpServer(httpServer);
      await options.upstream.close();
    },
  };
}

function createProtocolServer(upstream: ChromeUpstream): Server {
  const server = new Server(
    { name: "chrome-mcp-broker", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: await upstream.listTools() as never[],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    return await upstream.callTool(request.params.name, args) as never;
  });
  return server;
}

function mcpMethodNotAllowed() {
  return {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32000, message: "Method not allowed." },
  };
}

function listen(
  start: (port: number, host: string, callback: () => void) => NodeHttpServer,
  host: string,
  port: number,
): Promise<NodeHttpServer> {
  return new Promise((resolve, reject) => {
    const server = start(port, host, () => resolve(server));
    server.once("error", reject);
  });
}

function closeHttpServer(server: NodeHttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (!error || (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING") {
        resolve();
        return;
      }
      reject(error);
    });
  });
}
