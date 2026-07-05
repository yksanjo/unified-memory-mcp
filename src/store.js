import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const MEMORY_TYPES = [
  "preference",
  "project",
  "workflow",
  "fact",
  "decision",
  "context",
  "rule",
];

export const MEMORY_SCOPES = [
  "personal",
  "company",
  "repo",
  "project",
  "global",
];

const STORE_VERSION = 1;
const MAX_CONTENT_LENGTH = 20_000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export class MemoryStore {
  constructor({ home }) {
    if (!home) {
      throw new Error("MemoryStore requires a home directory");
    }

    this.home = home;
    this.memoriesPath = join(home, "memories.json");
    this.eventsPath = join(home, "events.jsonl");
    this._queue = Promise.resolve();
  }

  async init() {
    await mkdir(this.home, { recursive: true });

    if (!existsSync(this.memoriesPath)) {
      await this._writeStore({ version: STORE_VERSION, memories: [] });
    }

    if (!existsSync(this.eventsPath)) {
      await writeFile(this.eventsPath, "", "utf8");
    }
  }

  async remember(input) {
    return this._withLock(async () => {
      const store = await this._readStore();
      const now = new Date().toISOString();
      const memory = normalizeMemory(input, now);

      store.memories.push(memory);
      await this._writeStore(store);
      await this._appendEvent({
        event: "remember",
        id: memory.id,
        type: memory.type,
        scope: memory.scope,
        namespace: memory.namespace,
        at: now,
      });

      return memory;
    });
  }

  async search(input = {}) {
    const store = await this._readStore();
    const filters = normalizeFilters(input);
    const queryTokens = tokenize(filters.query);

    const results = store.memories
      .filter((memory) => matchesFilters(memory, filters))
      .map((memory) => ({
        memory,
        score: scoreMemory(memory, filters.query, queryTokens),
      }))
      .filter((result) => filters.query.length === 0 || result.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.memory.updated_at.localeCompare(a.memory.updated_at);
      })
      .slice(0, filters.limit)
      .map(({ memory, score }) => ({
        ...memory,
        score,
        excerpt: makeExcerpt(memory.content, filters.query),
      }));

    return results;
  }

  async list(input = {}) {
    const store = await this._readStore();
    const filters = normalizeFilters(input);

    return store.memories
      .filter((memory) => matchesFilters(memory, { ...filters, query: "" }))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, filters.limit);
  }

  async get(id, { include_sensitive = false } = {}) {
    const store = await this._readStore();
    const memory = store.memories.find((item) => item.id === id);

    if (!memory) return null;
    if (memory.sensitive && !include_sensitive) return null;
    if (isExpired(memory)) return null;

    return memory;
  }

  async update(id, patch) {
    return this._withLock(async () => {
      const store = await this._readStore();
      const index = store.memories.findIndex((item) => item.id === id);

      if (index === -1) {
        return null;
      }

      const now = new Date().toISOString();
      const existing = store.memories[index];
      const updated = normalizePatch(existing, patch, now);
      store.memories[index] = updated;

      await this._writeStore(store);
      await this._appendEvent({
        event: "update",
        id,
        at: now,
        fields: Object.keys(patch ?? {}).sort(),
      });

      return updated;
    });
  }

  async forget(id, reason = "") {
    return this._withLock(async () => {
      const store = await this._readStore();
      const before = store.memories.length;
      store.memories = store.memories.filter((item) => item.id !== id);

      if (store.memories.length === before) {
        return false;
      }

      await this._writeStore(store);
      await this._appendEvent({
        event: "forget",
        id,
        reason: String(reason || "").slice(0, 500),
        at: new Date().toISOString(),
      });

      return true;
    });
  }

  async stats() {
    const store = await this._readStore();
    const active = store.memories.filter((memory) => !isExpired(memory));
    const sensitive = active.filter((memory) => memory.sensitive).length;

    return {
      home: this.home,
      memories_path: this.memoriesPath,
      events_path: this.eventsPath,
      total: store.memories.length,
      active: active.length,
      expired: store.memories.length - active.length,
      sensitive,
      by_type: countBy(active, "type"),
      by_scope: countBy(active, "scope"),
      by_namespace: countBy(active, "namespace"),
    };
  }

  async _readStore() {
    const raw = await readFile(this.memoriesPath, "utf8");
    const parsed = JSON.parse(raw || "{}");

    if (!Array.isArray(parsed.memories)) {
      throw new Error(`Invalid memory store at ${this.memoriesPath}`);
    }

    return {
      version: parsed.version ?? STORE_VERSION,
      memories: parsed.memories,
    };
  }

  async _writeStore(store) {
    const payload = `${JSON.stringify(
      {
        version: STORE_VERSION,
        memories: store.memories,
      },
      null,
      2,
    )}\n`;
    const tmpPath = `${this.memoriesPath}.${randomUUID()}.tmp`;

    await writeFile(tmpPath, payload, "utf8");
    await rename(tmpPath, this.memoriesPath);
  }

  async _appendEvent(event) {
    await writeFile(this.eventsPath, `${JSON.stringify(event)}\n`, {
      encoding: "utf8",
      flag: "a",
    });
  }

  async _withLock(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.catch(() => undefined);
    return run;
  }
}

function normalizeMemory(input, now) {
  const content = normalizeContent(input?.content);
  const type = normalizeEnum(input?.type, MEMORY_TYPES, "fact", "type");
  const scope = normalizeEnum(input?.scope, MEMORY_SCOPES, "personal", "scope");
  const namespace = normalizeNamespace(input?.namespace);
  const tags = normalizeTags(input?.tags);
  const source = normalizeOptionalString(input?.source, "manual");
  const confidence = normalizeConfidence(input?.confidence);
  const sensitive = Boolean(input?.sensitive);
  const expires_at = normalizeDate(input?.expires_at);
  const metadata = normalizeMetadata(input?.metadata);

  return {
    id: `mem_${randomUUID()}`,
    type,
    scope,
    namespace,
    content,
    tags,
    source,
    confidence,
    sensitive,
    created_at: now,
    updated_at: now,
    expires_at,
    metadata,
  };
}

function normalizePatch(existing, patch, now) {
  if (!patch || typeof patch !== "object") {
    throw new Error("Patch must be an object");
  }

  const allowed = new Set([
    "content",
    "type",
    "scope",
    "namespace",
    "tags",
    "source",
    "confidence",
    "sensitive",
    "expires_at",
    "metadata",
  ]);
  const keys = Object.keys(patch).filter((key) => allowed.has(key));

  if (keys.length === 0) {
    throw new Error(`Patch must include at least one of: ${[...allowed].join(", ")}`);
  }

  const updated = { ...existing };

  if (Object.hasOwn(patch, "content")) updated.content = normalizeContent(patch.content);
  if (Object.hasOwn(patch, "type")) updated.type = normalizeEnum(patch.type, MEMORY_TYPES, existing.type, "type");
  if (Object.hasOwn(patch, "scope")) updated.scope = normalizeEnum(patch.scope, MEMORY_SCOPES, existing.scope, "scope");
  if (Object.hasOwn(patch, "namespace")) updated.namespace = normalizeNamespace(patch.namespace);
  if (Object.hasOwn(patch, "tags")) updated.tags = normalizeTags(patch.tags);
  if (Object.hasOwn(patch, "source")) updated.source = normalizeOptionalString(patch.source, existing.source);
  if (Object.hasOwn(patch, "confidence")) updated.confidence = normalizeConfidence(patch.confidence);
  if (Object.hasOwn(patch, "sensitive")) updated.sensitive = Boolean(patch.sensitive);
  if (Object.hasOwn(patch, "expires_at")) updated.expires_at = normalizeDate(patch.expires_at);
  if (Object.hasOwn(patch, "metadata")) updated.metadata = normalizeMetadata(patch.metadata);

  updated.updated_at = now;
  return updated;
}

function normalizeFilters(input) {
  return {
    query: normalizeOptionalString(input.query, ""),
    namespace: normalizeOptionalString(input.namespace, ""),
    scope: normalizeOptionalString(input.scope, ""),
    type: normalizeOptionalString(input.type, ""),
    tags: normalizeTags(input.tags),
    include_sensitive: Boolean(input.include_sensitive),
    include_expired: Boolean(input.include_expired),
    limit: normalizeLimit(input.limit),
  };
}

function matchesFilters(memory, filters) {
  if (!filters.include_sensitive && memory.sensitive) return false;
  if (!filters.include_expired && isExpired(memory)) return false;
  if (filters.namespace && memory.namespace !== filters.namespace) return false;
  if (filters.scope && memory.scope !== filters.scope) return false;
  if (filters.type && memory.type !== filters.type) return false;
  if (filters.tags.length > 0) {
    const memoryTags = new Set(memory.tags);
    if (!filters.tags.every((tag) => memoryTags.has(tag))) return false;
  }

  return true;
}

function scoreMemory(memory, query, queryTokens) {
  if (!query) return 1;

  const haystack = [
    memory.content,
    memory.tags.join(" "),
    memory.source,
    memory.namespace,
    memory.type,
    memory.scope,
  ].join(" ").toLowerCase();

  let score = 0;
  const normalizedQuery = query.toLowerCase();

  if (haystack.includes(normalizedQuery)) {
    score += 10;
  }

  for (const token of queryTokens) {
    if (memory.content.toLowerCase().includes(token)) score += 3;
    if (memory.tags.includes(token)) score += 4;
    if (memory.source.toLowerCase().includes(token)) score += 1;
    if (memory.namespace.toLowerCase().includes(token)) score += 1;
    if (memory.type === token || memory.scope === token) score += 1;
  }

  return score;
}

function makeExcerpt(content, query) {
  if (!query) return content.slice(0, 240);

  const lower = content.toLowerCase();
  const index = lower.indexOf(query.toLowerCase());

  if (index === -1) {
    return content.slice(0, 240);
  }

  const start = Math.max(0, index - 80);
  const end = Math.min(content.length, index + query.length + 160);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < content.length ? "..." : "";

  return `${prefix}${content.slice(start, end)}${suffix}`;
}

function tokenize(value) {
  return normalizeOptionalString(value, "")
    .toLowerCase()
    .split(/[^a-z0-9_/-]+/u)
    .map((token) => token.trim())
    .filter(Boolean);
}

function normalizeContent(value) {
  const content = String(value ?? "").trim();

  if (!content) {
    throw new Error("Memory content is required");
  }

  if (content.length > MAX_CONTENT_LENGTH) {
    throw new Error(`Memory content must be ${MAX_CONTENT_LENGTH} characters or less`);
  }

  return content;
}

function normalizeEnum(value, allowed, fallback, label) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  const normalized = String(value).trim().toLowerCase();

  if (!allowed.includes(normalized)) {
    throw new Error(`Invalid ${label}: ${value}. Expected one of: ${allowed.join(", ")}`);
  }

  return normalized;
}

function normalizeNamespace(value) {
  const namespace = normalizeOptionalString(value, "default").toLowerCase();

  if (!/^[a-z0-9][a-z0-9_.:-]{0,79}$/u.test(namespace)) {
    throw new Error("Namespace must start with a letter or number and contain only letters, numbers, _, ., :, or -");
  }

  return namespace;
}

function normalizeTags(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error("tags must be an array of strings");
  }

  return [...new Set(
    value
      .map((tag) => String(tag).trim().toLowerCase())
      .filter(Boolean)
      .map((tag) => tag.slice(0, 80)),
  )].sort();
}

function normalizeOptionalString(value, fallback) {
  if (value === undefined || value === null) return fallback;
  return String(value).trim();
}

function normalizeConfidence(value) {
  if (value === undefined || value === null || value === "") return 0.8;

  const confidence = Number(value);

  if (!Number.isFinite(confidence)) {
    throw new Error("confidence must be a number between 0 and 1");
  }

  return Math.min(1, Math.max(0, confidence));
}

function normalizeDate(value) {
  if (value === undefined || value === null || value === "") return null;

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new Error("expires_at must be a valid date string");
  }

  return date.toISOString();
}

function normalizeMetadata(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("metadata must be an object");
  }

  return JSON.parse(JSON.stringify(value));
}

function normalizeLimit(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_LIMIT;

  const limit = Number(value);

  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("limit must be a positive integer");
  }

  return Math.min(limit, MAX_LIMIT);
}

function isExpired(memory) {
  return Boolean(memory.expires_at && Date.parse(memory.expires_at) <= Date.now());
}

function countBy(items, key) {
  return items.reduce((counts, item) => {
    const value = item[key] || "unknown";
    counts[value] = (counts[value] ?? 0) + 1;
    return counts;
  }, {});
}
