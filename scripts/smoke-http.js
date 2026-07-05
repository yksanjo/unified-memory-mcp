#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const tempHome = await mkdtemp(join(tmpdir(), "unified-memory-mcp-http-smoke-"));
const port = await getFreePort();
const server = spawn(process.execPath, ["src/http-server.js"], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    MEMORY_MCP_HOME: tempHome,
    MEMORY_MCP_HOST: "127.0.0.1",
    MEMORY_MCP_PORT: String(port),
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let stdout = "";
server.stdout.on("data", (chunk) => {
  stdout += chunk.toString("utf8");
});

server.stderr.on("data", (chunk) => {
  process.stderr.write(chunk);
});

try {
  await waitFor(() => stdout.includes("Unified Memory MCP HTTP listening"));

  const client = new Client({ name: "unified-memory-mcp-http-smoke", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
  await client.connect(transport);

  await client.callTool({
    name: "remember",
    arguments: {
      content: "HTTP smoke test memory: unified memory supports streamable HTTP.",
      type: "fact",
      scope: "project",
      namespace: "smoke-http",
      tags: ["http", "mcp"],
      source: "http-smoke-test",
    },
  });

  const search = await client.callTool({
    name: "search_memory",
    arguments: {
      query: "streamable HTTP",
      namespace: "smoke-http",
    },
  });

  const count = search.structuredContent.count;
  if (count !== 1) {
    throw new Error(`expected 1 search result, got ${count}`);
  }

  await client.close();
  console.log("HTTP MCP smoke test passed");
} finally {
  server.kill("SIGTERM");
  await Promise.race([once(server, "exit"), delay(1000)]);
  await rm(tempHome, { recursive: true, force: true });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(predicate) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 5000) {
      throw new Error("Timed out waiting for HTTP server to start");
    }
    await delay(50);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
