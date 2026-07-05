import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MEMORY_SCOPES, MEMORY_TYPES, MemoryStore } from "./store.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json");

export function getMemoryHome() {
  return process.env.MEMORY_MCP_HOME || join(homedir(), ".unified-memory-mcp");
}

export async function createMemoryMcpServer({ store, home = getMemoryHome() } = {}) {
  const memoryStore = store ?? new MemoryStore({ home });
  await memoryStore.init();

  const server = new McpServer(
    {
      name: "unified-memory-mcp",
      version: pkg.version,
    },
    {
      instructions: [
        "Use this server as an explicit, user-controlled memory vault.",
        "Search memory before relying on remembered preferences, project decisions, workflows, or company context.",
        "Store only stable, useful information. Do not store secrets, credentials, private keys, tokens, or raw sensitive personal data.",
        "Sensitive memories are hidden by default; request include_sensitive only when the user explicitly asks for sensitive memory.",
      ].join(" "),
    },
  );

  registerMemoryTools(server, memoryStore);
  return { server, store: memoryStore };
}

function registerMemoryTools(server, store) {
  const memoryTypeSchema = z.enum(MEMORY_TYPES);
  const memoryScopeSchema = z.enum(MEMORY_SCOPES);
  const tagsSchema = z.array(z.string().min(1).max(80)).max(50);
  const metadataSchema = z.record(z.string(), z.unknown());

  server.registerTool(
    "remember",
    {
      title: "Remember",
      description: "Create a durable memory entry in the local vault.",
      inputSchema: {
        content: z.string().min(1).max(20_000).describe("The memory content to store."),
        type: memoryTypeSchema.optional().describe("Kind of memory."),
        scope: memoryScopeSchema.optional().describe("Who or what this memory applies to."),
        namespace: z.string().min(1).max(80).optional().describe("Project, company, repo, or user namespace."),
        tags: tagsSchema.optional().describe("Lower-friction labels used for filtering."),
        source: z.string().max(500).optional().describe("Where this memory came from."),
        confidence: z.number().min(0).max(1).optional().describe("Confidence from 0 to 1."),
        sensitive: z.boolean().optional().describe("Hide from default search/list/get results."),
        expires_at: z.string().datetime().nullable().optional().describe("Optional ISO timestamp when the memory expires."),
        metadata: metadataSchema.optional().describe("Small JSON object for source references or app metadata."),
      },
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        readOnlyHint: false,
      },
    },
    async (input) => {
      const memory = await store.remember(input);
      return result({ memory }, `Saved memory ${memory.id}`);
    },
  );

  server.registerTool(
    "search_memory",
    {
      title: "Search Memory",
      description: "Search active memory entries by query and filters. Sensitive memories are excluded by default.",
      inputSchema: {
        query: z.string().optional().describe("Search text. Empty query returns recent matches for filters."),
        namespace: z.string().optional().describe("Restrict to a namespace."),
        scope: memoryScopeSchema.optional().describe("Restrict to a scope."),
        type: memoryTypeSchema.optional().describe("Restrict to a memory type."),
        tags: tagsSchema.optional().describe("Require all listed tags."),
        include_sensitive: z.boolean().optional().describe("Include memories marked sensitive."),
        include_expired: z.boolean().optional().describe("Include expired memories."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum results, up to 100."),
      },
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        readOnlyHint: true,
      },
    },
    async (input) => {
      const memories = await store.search(input);
      return result({ memories, count: memories.length }, formatMemories(memories));
    },
  );

  server.registerTool(
    "list_memories",
    {
      title: "List Memories",
      description: "List recent active memories with optional filters. Sensitive memories are excluded by default.",
      inputSchema: {
        namespace: z.string().optional().describe("Restrict to a namespace."),
        scope: memoryScopeSchema.optional().describe("Restrict to a scope."),
        type: memoryTypeSchema.optional().describe("Restrict to a memory type."),
        tags: tagsSchema.optional().describe("Require all listed tags."),
        include_sensitive: z.boolean().optional().describe("Include memories marked sensitive."),
        include_expired: z.boolean().optional().describe("Include expired memories."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum results, up to 100."),
      },
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        readOnlyHint: true,
      },
    },
    async (input) => {
      const memories = await store.list(input);
      return result({ memories, count: memories.length }, formatMemories(memories));
    },
  );

  server.registerTool(
    "get_memory",
    {
      title: "Get Memory",
      description: "Fetch one active memory by id. Sensitive memories are hidden unless include_sensitive is true.",
      inputSchema: {
        id: z.string().min(1),
        include_sensitive: z.boolean().optional(),
      },
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        readOnlyHint: true,
      },
    },
    async ({ id, include_sensitive }) => {
      const memory = await store.get(id, { include_sensitive });

      if (!memory) {
        return result({ memory: null }, `No visible active memory found for ${id}`);
      }

      return result({ memory }, JSON.stringify(memory, null, 2));
    },
  );

  server.registerTool(
    "update_memory",
    {
      title: "Update Memory",
      description: "Patch an existing memory entry by id.",
      inputSchema: {
        id: z.string().min(1),
        content: z.string().min(1).max(20_000).optional(),
        type: memoryTypeSchema.optional(),
        scope: memoryScopeSchema.optional(),
        namespace: z.string().min(1).max(80).optional(),
        tags: tagsSchema.optional(),
        source: z.string().max(500).optional(),
        confidence: z.number().min(0).max(1).optional(),
        sensitive: z.boolean().optional(),
        expires_at: z.string().datetime().nullable().optional(),
        metadata: metadataSchema.optional(),
      },
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        readOnlyHint: false,
      },
    },
    async ({ id, ...patch }) => {
      const memory = await store.update(id, patch);

      if (!memory) {
        return result({ memory: null }, `No memory found for ${id}`);
      }

      return result({ memory }, `Updated memory ${id}`);
    },
  );

  server.registerTool(
    "forget_memory",
    {
      title: "Forget Memory",
      description: "Hard-delete a memory entry from the local vault.",
      inputSchema: {
        id: z.string().min(1),
        reason: z.string().max(500).optional(),
      },
      annotations: {
        destructiveHint: true,
        idempotentHint: false,
        readOnlyHint: false,
      },
    },
    async ({ id, reason }) => {
      const deleted = await store.forget(id, reason);
      return result({ deleted, id }, deleted ? `Deleted memory ${id}` : `No memory found for ${id}`);
    },
  );

  server.registerTool(
    "memory_stats",
    {
      title: "Memory Stats",
      description: "Return vault paths and aggregate counts.",
      inputSchema: {},
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        readOnlyHint: true,
      },
    },
    async () => {
      const stats = await store.stats();
      return result({ stats }, JSON.stringify(stats, null, 2));
    },
  );
}

function result(structuredContent, text) {
  return {
    content: [{ type: "text", text }],
    structuredContent,
  };
}

function formatMemories(memories) {
  if (memories.length === 0) {
    return "No matching memories.";
  }

  return memories
    .map((memory) => {
      const tags = memory.tags.length > 0 ? ` tags=${memory.tags.join(",")}` : "";
      const score = Number.isFinite(memory.score) ? ` score=${memory.score}` : "";
      return [
        `- ${memory.id} [${memory.type}/${memory.scope}/${memory.namespace}]${score}${tags}`,
        `  ${memory.excerpt ?? memory.content}`,
      ].join("\n");
    })
    .join("\n");
}
