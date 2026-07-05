#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";

const tempHome = await mkdtemp(join(tmpdir(), "unified-memory-mcp-smoke-"));
const server = spawn(process.execPath, ["src/server.js"], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    MEMORY_MCP_HOME: tempHome,
  },
  stdio: ["pipe", "pipe", "pipe"],
});

let nextId = 1;
let buffer = "";
const responses = new Map();

server.stdout.on("data", (chunk) => {
  buffer += chunk.toString("utf8");

  while (buffer.includes("\n")) {
    const index = buffer.indexOf("\n");
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;

    const message = JSON.parse(line);
    if (message.id !== undefined) {
      const pending = responses.get(message.id);
      responses.delete(message.id);
      pending?.resolve(message);
    }
  }
});

server.stderr.on("data", (chunk) => {
  process.stderr.write(chunk);
});

try {
  const initialize = await send("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "unified-memory-mcp-smoke", version: "1.0.0" },
  });

  if (initialize.error) {
    throw new Error(`initialize failed: ${JSON.stringify(initialize.error)}`);
  }

  notify("notifications/initialized", {});

  const remember = await send("tools/call", {
    name: "remember",
    arguments: {
      content: "Smoke test memory: prefer pnpm in JavaScript projects.",
      type: "preference",
      scope: "personal",
      namespace: "smoke",
      tags: ["javascript", "package-manager"],
      source: "smoke-test",
    },
  });

  if (remember.error) {
    throw new Error(`remember failed: ${JSON.stringify(remember.error)}`);
  }

  const search = await send("tools/call", {
    name: "search_memory",
    arguments: {
      query: "pnpm",
      namespace: "smoke",
    },
  });

  if (search.error) {
    throw new Error(`search failed: ${JSON.stringify(search.error)}`);
  }

  const count = search.result.structuredContent.count;
  if (count !== 1) {
    throw new Error(`expected 1 search result, got ${count}`);
  }

  console.log("MCP smoke test passed");
} finally {
  server.kill("SIGTERM");
  await Promise.race([once(server, "exit"), delay(1000)]);
  await rm(tempHome, { recursive: true, force: true });
}

function send(method, params) {
  const id = nextId++;
  const message = { jsonrpc: "2.0", id, method, params };

  server.stdin.write(`${JSON.stringify(message)}\n`);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      responses.delete(id);
      reject(new Error(`Timed out waiting for ${method}`));
    }, 5000);

    responses.set(id, {
      resolve: (response) => {
        clearTimeout(timer);
        resolve(response);
      },
    });
  });
}

function notify(method, params) {
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
