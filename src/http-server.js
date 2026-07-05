#!/usr/bin/env node

import { createServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMemoryMcpServer, getMemoryHome } from "./mcp.js";
import { MemoryStore } from "./store.js";

const host = process.env.MEMORY_MCP_HOST || "127.0.0.1";
const port = normalizePort(process.env.MEMORY_MCP_PORT || "3199");
const token = process.env.MEMORY_MCP_TOKEN || "";
const memoryHome = getMemoryHome();

if (!isLocalHost(host) && !token) {
  throw new Error("MEMORY_MCP_TOKEN is required when MEMORY_MCP_HOST is not localhost");
}

const sharedStore = new MemoryStore({ home: memoryHome });
await sharedStore.init();

const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);

  if (url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, memory_home: memoryHome }));
    return;
  }

  if (url.pathname !== "/mcp") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
    return;
  }

  if (!isAuthorized(req)) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  const { server } = await createMemoryMcpServer({ store: sharedStore });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    transport.close().catch((error) => console.error(error));
    server.close().catch((error) => console.error(error));
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      }));
    }
  }
});

httpServer.listen(port, host, () => {
  const address = httpServer.address();
  const boundPort = typeof address === "object" && address ? address.port : port;
  console.log(`Unified Memory MCP HTTP listening on http://${host}:${boundPort}/mcp`);
});

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function shutdown() {
  httpServer.close(() => process.exit(0));
}

function normalizePort(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new Error("MEMORY_MCP_PORT must be an integer from 0 to 65535");
  }
  return parsed;
}

function isLocalHost(value) {
  return value === "127.0.0.1" || value === "localhost" || value === "::1";
}

function isAuthorized(req) {
  if (!token) return true;
  return req.headers.authorization === `Bearer ${token}`;
}
