import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../src/store.js";

test("remember, search, update, and forget memory", async () => {
  const home = await mkdtemp(join(tmpdir(), "memory-store-test-"));
  const store = new MemoryStore({ home });
  await store.init();

  try {
    const saved = await store.remember({
      content: "Prefer pnpm for JavaScript projects.",
      type: "preference",
      scope: "personal",
      namespace: "dev",
      tags: ["javascript", "package-manager"],
      source: "unit-test",
    });

    assert.match(saved.id, /^mem_/);
    assert.equal(saved.confidence, 0.8);

    const results = await store.search({ query: "pnpm", namespace: "dev" });
    assert.equal(results.length, 1);
    assert.equal(results[0].id, saved.id);

    const updated = await store.update(saved.id, {
      content: "Prefer pnpm for JS and TS projects.",
      tags: ["javascript", "typescript", "package-manager"],
    });

    assert.equal(updated.content, "Prefer pnpm for JS and TS projects.");
    assert.deepEqual(updated.tags, ["javascript", "package-manager", "typescript"]);

    const deleted = await store.forget(saved.id, "unit test cleanup");
    assert.equal(deleted, true);
    assert.equal(await store.get(saved.id), null);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("sensitive memories are hidden unless explicitly included", async () => {
  const home = await mkdtemp(join(tmpdir(), "memory-store-test-"));
  const store = new MemoryStore({ home });
  await store.init();

  try {
    const saved = await store.remember({
      content: "Sensitive project detail.",
      type: "context",
      scope: "project",
      namespace: "private-project",
      sensitive: true,
    });

    assert.equal((await store.search({ query: "Sensitive" })).length, 0);
    assert.equal((await store.search({ query: "Sensitive", include_sensitive: true })).length, 1);
    assert.equal(await store.get(saved.id), null);
    assert.equal((await store.get(saved.id, { include_sensitive: true })).id, saved.id);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("expired memories are hidden by default", async () => {
  const home = await mkdtemp(join(tmpdir(), "memory-store-test-"));
  const store = new MemoryStore({ home });
  await store.init();

  try {
    await store.remember({
      content: "Expired memory.",
      expires_at: "2000-01-01T00:00:00.000Z",
    });

    assert.equal((await store.search({ query: "Expired" })).length, 0);
    assert.equal((await store.search({ query: "Expired", include_expired: true })).length, 1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
