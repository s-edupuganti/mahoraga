import assert from "node:assert/strict";
import { link, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JsonCatalogStore } from "../dist/node/index.js";

const timestamp = "2026-07-27T00:00:00.000Z";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-catalog-store-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

await test("same-path stores serialize concurrent workspace, session, and worktree mutations", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const workspaceWriter = new JsonCatalogStore({ catalogFilePath });
    const sessionWriter = new JsonCatalogStore({ catalogFilePath });
    const worktreeWriter = new JsonCatalogStore({ catalogFilePath });
    await Promise.all([
      workspaceWriter.workspaces.listWorkspaces(),
      sessionWriter.sessions.listSessions(),
      worktreeWriter.worktrees.listWorktrees(),
    ]);

    const writes = Array.from({ length: 12 }, (_, index) => {
      const workspaceId = `workspace-${index}`;
      return Promise.all([
        workspaceWriter.workspaces.upsertWorkspace({
          workspaceId,
          path: join(dir, workspaceId),
          displayName: `Workspace ${index}`,
          lastOpenedAt: timestamp,
          sortOrder: index,
        }),
        sessionWriter.sessions.upsertSession({
          sessionRef: { workspaceId, sessionId: `session-${index}` },
          workspaceId,
          title: `Session ${index}`,
          updatedAt: timestamp,
          status: "idle",
        }),
        worktreeWriter.worktrees.upsertWorktree({
          worktreeId: join(dir, `worktree-${index}`),
          workspaceId,
          path: join(dir, `worktree-${index}`),
          displayName: `Worktree ${index}`,
          kind: "linked",
          status: "ready",
          createdAt: timestamp,
          updatedAt: timestamp,
        }),
      ]);
    });
    await Promise.all(writes);

    const persisted = JSON.parse(await readFile(catalogFilePath, "utf8")) as {
      workspaces: unknown[];
      sessions: unknown[];
      worktrees: unknown[];
    };
    assert.equal(persisted.workspaces.length, 12);
    assert.equal(persisted.sessions.length, 12);
    assert.equal(persisted.worktrees.length, 12);

    const reopened = new JsonCatalogStore({ catalogFilePath });
    assert.equal((await reopened.workspaces.listWorkspaces()).workspaces.length, 12);
    assert.equal((await reopened.sessions.listSessions()).sessions.length, 12);
    assert.equal((await reopened.worktrees.listWorktrees()).worktrees.length, 12);
  });
});

await test("new stores reload an externally replaced catalog and preserve it on mutation", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const firstStore = new JsonCatalogStore({ catalogFilePath });
    await firstStore.workspaces.upsertWorkspace({
      workspaceId: "stale-workspace",
      path: join(dir, "stale-workspace"),
      displayName: "Stale workspace",
      lastOpenedAt: timestamp,
      sortOrder: 0,
    });

    const replacementPath = `${catalogFilePath}.external-replacement`;
    await writeFile(
      replacementPath,
      `${JSON.stringify(
        {
          version: 2,
          workspaces: [
            {
              workspaceId: "repaired-workspace",
              path: join(dir, "repaired-workspace"),
              displayName: "Repaired workspace",
              lastOpenedAt: timestamp,
              sortOrder: 0,
            },
          ],
          sessions: [],
          worktrees: [],
          sessionFiles: {},
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await rename(replacementPath, catalogFilePath);

    const reopened = new JsonCatalogStore({ catalogFilePath });
    assert.deepEqual(
      (await reopened.workspaces.listWorkspaces()).workspaces.map((entry) => entry.workspaceId),
      ["repaired-workspace"],
    );

    await reopened.workspaces.upsertWorkspace({
      workspaceId: "new-workspace",
      path: join(dir, "new-workspace"),
      displayName: "New workspace",
      lastOpenedAt: timestamp,
      sortOrder: 1,
    });

    const persisted = JSON.parse(await readFile(catalogFilePath, "utf8")) as {
      workspaces: Array<{ workspaceId: string }>;
    };
    assert.deepEqual(persisted.workspaces.map((entry) => entry.workspaceId).sort(), [
      "new-workspace",
      "repaired-workspace",
    ]);
    assert.deepEqual(
      (await firstStore.workspaces.listWorkspaces()).workspaces
        .map((entry) => entry.workspaceId)
        .sort(),
      ["new-workspace", "repaired-workspace"],
    );
  });
});

await test("an interrupted temp write leaves the last committed catalog readable", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const catalog = new JsonCatalogStore({ catalogFilePath });
    await catalog.workspaces.upsertWorkspace({
      workspaceId: "workspace",
      path: join(dir, "workspace"),
      displayName: "Workspace",
      lastOpenedAt: timestamp,
      sortOrder: 0,
    });

    await writeFile(`${catalogFilePath}.interrupted.tmp`, '{"version":2,"workspaces":[', "utf8");

    const reopened = new JsonCatalogStore({ catalogFilePath });
    assert.deepEqual(
      (await reopened.workspaces.listWorkspaces()).workspaces.map((entry) => entry.workspaceId),
      ["workspace"],
    );
    const persisted = JSON.parse(await readFile(catalogFilePath, "utf8")) as {
      workspaces: unknown[];
    };
    assert.equal(persisted.workspaces.length, 1);
  });
});

const validWorkspace = {
  workspaceId: "workspace",
  path: "/workspace",
  displayName: "Workspace",
  lastOpenedAt: timestamp,
  sortOrder: 0,
};
const validSession = {
  workspaceId: "workspace",
  sessionRef: { workspaceId: "workspace", sessionId: "session" },
  title: "Session",
  updatedAt: timestamp,
  status: "idle",
};
const validWorktree = {
  worktreeId: "worktree",
  workspaceId: "workspace",
  path: "/worktree",
  displayName: "Worktree",
  kind: "linked",
  status: "ready",
  createdAt: timestamp,
  updatedAt: timestamp,
};
const validCatalog = {
  version: 2,
  workspaces: [validWorkspace],
  sessions: [validSession],
  worktrees: [validWorktree],
  sessionFiles: { "workspace:session": "/session.jsonl" },
};

await test("invalid catalog data rejects reads and writes without dropping any saved records", async (t) => {
  const cases: Record<string, unknown> = {
    "future version": { ...validCatalog, version: 3 },
    "null document": null,
    "array document": [],
    "missing v2 collection": { ...validCatalog, sessions: undefined },
    "wrong collection shape": { ...validCatalog, workspaces: {} },
    "null workspace among valid records": { ...validCatalog, workspaces: [validWorkspace, null] },
    "workspace timestamp": {
      ...validCatalog,
      workspaces: [{ ...validWorkspace, lastOpenedAt: 12 }],
    },
    "workspace sort order": {
      ...validCatalog,
      workspaces: [{ ...validWorkspace, sortOrder: "0" }],
    },
    "workspace pinned": { ...validCatalog, workspaces: [{ ...validWorkspace, pinned: "yes" }] },
    "session reference": { ...validCatalog, sessions: [{ ...validSession, sessionRef: {} }] },
    "session workspace mismatch": {
      ...validCatalog,
      sessions: [{ ...validSession, workspaceId: "other" }],
    },
    "session status": { ...validCatalog, sessions: [{ ...validSession, status: "unknown" }] },
    "session optional field": {
      ...validCatalog,
      sessions: [{ ...validSession, archivedAt: false }],
    },
    "worktree kind": { ...validCatalog, worktrees: [{ ...validWorktree, kind: "unknown" }] },
    "worktree status": { ...validCatalog, worktrees: [{ ...validWorktree, status: "unknown" }] },
    "worktree optional field": {
      ...validCatalog,
      worktrees: [{ ...validWorktree, branchName: [] }],
    },
    "file map array": { ...validCatalog, sessionFiles: [] },
    "file map value": { ...validCatalog, sessionFiles: { "workspace:session": null } },
    "legacy malformed collection": { version: 1, sessions: null },
  };
  for (const [name, contents] of Object.entries(cases)) {
    await t.test(name, async () => {
      await withTempDir(async (dir) => {
        const catalogFilePath = join(dir, "catalogs.json");
        const original = `${JSON.stringify(contents, null, 2)}\n`;
        await writeFile(catalogFilePath, original);
        const store = new JsonCatalogStore({ catalogFilePath });
        const error = /(?:Invalid catalog file contents|Unsupported catalog file format)/;
        await assert.rejects(store.workspaces.listWorkspaces(), error);
        await assert.rejects(store.sessions.listSessions(), error);
        await assert.rejects(store.worktrees.listWorktrees(), error);
        await assert.rejects(store.workspaces.deleteWorkspace("workspace"), error);
        await assert.rejects(store.setSessionFile(validSession.sessionRef, "/new.jsonl"), error);
        assert.equal(await readFile(catalogFilePath, "utf8"), original);
      });
    });
  }
});

await test("legacy catalogs retain records and upgrade only when a mutation succeeds", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const original = JSON.stringify({
      version: 1,
      workspaces: [validWorkspace],
      sessions: [validSession],
    });
    await writeFile(catalogFilePath, original);
    const store = new JsonCatalogStore({ catalogFilePath });
    assert.deepEqual((await store.sessions.listSessions()).sessions, [validSession]);
    assert.deepEqual((await store.worktrees.listWorktrees()).worktrees, []);
    assert.equal(await store.getSessionFile(validSession.sessionRef), undefined);
    assert.equal(await readFile(catalogFilePath, "utf8"), original);
    await store.setSessionFile(validSession.sessionRef, "/session.jsonl");
    const reopened = new JsonCatalogStore({ catalogFilePath });
    assert.deepEqual((await reopened.workspaces.listWorkspaces()).workspaces, [validWorkspace]);
    assert.deepEqual((await reopened.sessions.listSessions()).sessions, [validSession]);
    assert.equal(await reopened.getSessionFile(validSession.sessionRef), "/session.jsonl");
  });
});

await test("a failed load can be retried after the original catalog is repaired", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    await writeFile(catalogFilePath, JSON.stringify({ ...validCatalog, sessions: [null] }));
    const store = new JsonCatalogStore({ catalogFilePath });
    await assert.rejects(store.sessions.listSessions(), /Invalid catalog file contents/);
    await writeFile(catalogFilePath, JSON.stringify(validCatalog));
    assert.deepEqual((await store.sessions.listSessions()).sessions, [validSession]);
  });
});

await test("session writes that change nothing leave the catalog file alone", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const store = new JsonCatalogStore({ catalogFilePath });
    const session = { ...validSession, status: "running" as const, previewSnippet: "Working" };
    await store.sessions.upsertSession(session);
    await store.setSessionFile(session.sessionRef, "/session.jsonl");
    // A committed write renames a new file into place, which drops this extra hard link.
    await link(catalogFilePath, join(dir, "watch.json"));
    const linkCount = async () => (await stat(catalogFilePath)).nlink;

    await store.sessions.upsertSession({ ...session, sessionRef: { ...session.sessionRef } });
    await store.setSessionFile(session.sessionRef, "/session.jsonl");
    assert.equal(await linkCount(), 2);

    await store.sessions.upsertSession({ ...session, previewSnippet: undefined });
    assert.equal(await linkCount(), 1);
    const reopened = new JsonCatalogStore({ catalogFilePath });
    assert.equal(
      (await reopened.sessions.getSession(session.sessionRef))?.previewSnippet,
      undefined,
    );
    assert.equal(await reopened.getSessionFile(session.sessionRef), "/session.jsonl");
  });
});

await test("only setStoppedReplyId changes a stopped-reply mark; entry writes and syncs keep it", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const entry = (sessionId: string) => ({
      sessionRef: { workspaceId: "ws", sessionId },
      workspaceId: "ws",
      title: sessionId,
      updatedAt: timestamp,
      status: "idle" as const,
    });
    const store = new JsonCatalogStore({ catalogFilePath });
    await store.sessions.upsertSession(entry("a"));
    // A mark can be saved before its session has an entry (a session an extension just made).
    await store.sessions.setStoppedReplyId(entry("b").sessionRef, "reply-b");
    await store.sessions.upsertSession(entry("b"));
    // A sync that scanned before either mark, and before b existed, writes only a.
    await store.sessions.setStoppedReplyId(entry("a").sessionRef, "reply-a");
    await store.replaceWorkspaceSessions("ws", [{ ...entry("a"), title: "a (synced)" }], {});
    // b's entry was dropped by that stale sync; its next snapshot brings it back, marked.
    await store.sessions.upsertSession({ ...entry("b"), stoppedReplyId: "ignored" });
    const reopened = new JsonCatalogStore({ catalogFilePath });
    assert.equal((await reopened.sessions.getSession(entry("a").sessionRef))?.title, "a (synced)");
    assert.equal(
      (await reopened.sessions.getSession(entry("a").sessionRef))?.stoppedReplyId,
      "reply-a",
    );
    assert.equal(
      (await reopened.sessions.getSession(entry("b").sessionRef))?.stoppedReplyId,
      "reply-b",
    );
    await reopened.sessions.setStoppedReplyId(entry("a").sessionRef, undefined);
    await reopened.sessions.deleteSession(entry("b").sessionRef);
    const cleared = new JsonCatalogStore({ catalogFilePath });
    const listed = (await cleared.sessions.listSessions("ws")).sessions;
    assert.deepEqual(
      listed.map((session) => [session.sessionRef.sessionId, session.stoppedReplyId]),
      [["a", undefined]],
    );
  });
});

await test("a catalog that kept the stopped-reply mark on its entry still reads it", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const sessionRef = { workspaceId: "ws", sessionId: "child" };
    await writeFile(
      catalogFilePath,
      JSON.stringify({
        version: 2,
        workspaces: [],
        sessions: [
          {
            sessionRef,
            workspaceId: "ws",
            title: "Child",
            updatedAt: timestamp,
            status: "idle",
            stoppedReplyId: "reply-1",
          },
        ],
        worktrees: [],
        sessionFiles: {},
      }),
    );
    const store = new JsonCatalogStore({ catalogFilePath });
    assert.equal((await store.sessions.getSession(sessionRef))?.stoppedReplyId, "reply-1");
    await store.sessions.upsertSession({
      sessionRef,
      workspaceId: "ws",
      title: "Child (renamed)",
      updatedAt: timestamp,
      status: "idle",
    });
    const reopened = new JsonCatalogStore({ catalogFilePath });
    assert.equal((await reopened.sessions.getSession(sessionRef))?.stoppedReplyId, "reply-1");
  });
});

await test("a stale workspace scan keeps the latest archive state of the same file", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const store = new JsonCatalogStore({ catalogFilePath });
    const other = new JsonCatalogStore({ catalogFilePath });
    const entry = { ...validSession, sessionFilePath: join(dir, "one.jsonl") };
    const { sessionRef, sessionFilePath, workspaceId } = entry;
    await store.sessions.upsertSession(entry);
    await other.sessions.setArchivedAtForFile(sessionRef, sessionFilePath, timestamp);
    await store.replaceWorkspaceSessions(workspaceId, [entry], {});
    assert.equal((await other.sessions.getSession(sessionRef))?.archivedAt, timestamp);
    await other.sessions.setArchivedAtForFile(sessionRef, sessionFilePath, undefined);
    await store.replaceWorkspaceSessions(workspaceId, [{ ...entry, archivedAt: timestamp }], {});
    assert.equal((await other.sessions.getSession(sessionRef))?.archivedAt, undefined);
    await other.sessions.setArchivedAtForFile(sessionRef, sessionFilePath, timestamp);
    const replaced = { ...entry, sessionFilePath: join(dir, "other.jsonl") };
    await store.replaceWorkspaceSessions(workspaceId, [replaced], {});
    assert.deepEqual(await other.sessions.getSession(sessionRef), replaced);
  });
});

for (const restoring of [false, true]) {
  await test(`a stale scan keeps an index-only ${restoring ? "restore" : "archive"}`, async () => {
    await withTempDir(async (dir) => {
      const catalogFilePath = join(dir, "catalogs.json");
      const store = new JsonCatalogStore({ catalogFilePath });
      const other = new JsonCatalogStore({ catalogFilePath });
      const { sessionRef, workspaceId } = validSession;
      const file = join(dir, "one.jsonl");
      const row = restoring ? { ...validSession, archivedAt: timestamp } : validSession;
      await store.sessions.upsertSession(row);
      await store.setSessionFile(sessionRef, file);
      const scanned = { ...row, sessionFilePath: file, title: "Scanned" };
      const committed = restoring ? undefined : timestamp;
      await other.sessions.setArchivedAtForFile(sessionRef, undefined, committed);
      await store.replaceWorkspaceSessions(workspaceId, [scanned], { "workspace:session": file });
      const current = await other.sessions.getSession(sessionRef);
      assert.equal(current?.archivedAt, committed);
      assert.equal(current?.title, scanned.title);
      assert.equal(current?.sessionFilePath, file);
    });
  });
}

await test("an index-only archive stays with its original file during replacement", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonCatalogStore({ catalogFilePath: join(dir, "catalogs.json") });
    const { sessionRef, workspaceId } = validSession;
    const other = join(dir, "other.jsonl");
    await store.sessions.upsertSession({ ...validSession, archivedAt: timestamp });
    await store.setSessionFile(sessionRef, join(dir, "one.jsonl"));
    const replaced = { ...validSession, sessionFilePath: other };
    await store.replaceWorkspaceSessions(workspaceId, [replaced], { "workspace:session": other });
    assert.deepEqual(await store.sessions.getSession(sessionRef), replaced);
    assert.equal(await store.getSessionFile(sessionRef), other);
  });
});

await test("a cold archive checks the index in the write queue without promoting it", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const store = new JsonCatalogStore({ catalogFilePath });
    const writer = new JsonCatalogStore({ catalogFilePath });
    const { sessionRef } = validSession;
    const file = join(dir, "one.jsonl");
    await store.sessions.upsertSession(validSession);
    const archive = (expectedIndex: string | null) =>
      store.sessions.setArchivedAtForFile(sessionRef, undefined, timestamp, { expectedIndex });
    const creating = writer.setSessionFile(sessionRef, file);
    assert.equal(await archive(null), undefined);
    await creating;
    assert.deepEqual(await archive(file), { ...validSession, archivedAt: timestamp });
    const replacement = join(dir, "two.jsonl");
    const redirecting = writer.setSessionFile(sessionRef, replacement);
    assert.equal(
      await store.sessions.setArchivedAtForFile(sessionRef, undefined, undefined, {
        expectedIndex: file,
      }),
      undefined,
    );
    await redirecting;
    assert.deepEqual(await store.sessions.getSession(sessionRef), {
      ...validSession,
      archivedAt: timestamp,
    });
    assert.equal(await store.getSessionFile(sessionRef), replacement);
  });
});

await test("only a matching index binding promotes a row, even on a no-op restore", async () => {
  await withTempDir(async (dir) => {
    const store = new JsonCatalogStore({ catalogFilePath: join(dir, "catalogs.json") });
    const { sessionRef } = validSession;
    const file = join(dir, "one.jsonl");
    const restore = () =>
      store.sessions.setArchivedAtForFile(sessionRef, file, undefined, { allowIndex: true });
    await store.sessions.upsertSession(validSession);
    assert.equal(await restore(), undefined);
    await store.setSessionFile(sessionRef, join(dir, "other.jsonl"));
    assert.equal(await restore(), undefined);
    await store.setSessionFile(sessionRef, file);
    assert.equal(await store.sessions.setArchivedAtForFile(sessionRef, file, undefined), undefined);
    assert.deepEqual(await store.sessions.getSession(sessionRef), validSession);
    assert.equal((await restore())?.sessionFilePath, file);
    assert.equal(
      (await store.sessions.getSession(sessionRef, { fresh: true }))?.sessionFilePath,
      file,
    );
    const changed = {
      ...validSession,
      archivedAt: timestamp,
      sessionFilePath: join(dir, "new.jsonl"),
    };
    await store.sessions.upsertSession(changed);
    assert.equal(await restore(), undefined);
    assert.deepEqual(await store.sessions.getSession(sessionRef), changed);
  });
});

await test("idle archive checks the bound file, workspace and Stop in the same mutation", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const { sessions } = new JsonCatalogStore({ catalogFilePath });
    const writer = new JsonCatalogStore({ catalogFilePath });
    const entry = {
      ...validSession,
      sessionRef: { workspaceId: "workspace", sessionId: "alt:session" },
      sessionFilePath: join(dir, "one.jsonl"),
    };
    const { sessionRef, sessionFilePath } = entry;
    const archive = () =>
      sessions.archiveSessionUnlessStopped(sessionRef, timestamp, "last", {
        file: sessionFilePath,
      });
    await sessions.upsertSession(entry);
    for (const changed of [
      // This other workspace produces the same colon-delimited catalog key.
      {
        ...entry,
        workspaceId: "workspace:alt",
        sessionRef: { workspaceId: "workspace:alt", sessionId: "session" },
      },
      { ...entry, sessionFilePath: join(dir, "other.jsonl") },
      { ...validSession, sessionRef },
    ]) {
      await writer.sessions.upsertSession(changed);
      assert.equal(await archive(), false);
      assert.deepEqual(await sessions.getSession(sessionRef), changed);
    }
    await writer.sessions.upsertSession(entry);
    await writer.sessions.setStoppedReplyId(sessionRef, "last");
    assert.equal(await archive(), false);
    assert.equal((await sessions.getSession(sessionRef))?.archivedAt, undefined);
    await writer.sessions.setStoppedReplyId(sessionRef, "older");
    assert.equal(await archive(), true);
    assert.equal((await sessions.getSession(sessionRef))?.archivedAt, timestamp);
    await writer.sessions.deleteSession(sessionRef);
    assert.equal(await archive(), false);
    await writer.sessions.upsertSession({ ...validSession, sessionRef });
    const noFile = () =>
      sessions.archiveSessionUnlessStopped(sessionRef, timestamp, undefined, { file: undefined });
    await writer.setSessionFile(sessionRef, sessionFilePath);
    assert.equal(await archive(), false, "a stale index cannot stand in for a removed row path");
    assert.equal(await noFile(), false);
    await writer.deleteSessionFile(sessionRef);
    assert.equal(await noFile(), true);
    assert.equal(
      await sessions.archiveSessionUnlessStopped(sessionRef, timestamp, undefined),
      true,
    );
  });
});

await test("a matching snapshot repairs the file index even if the entry did not change", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const store = new JsonCatalogStore({ catalogFilePath });
    const entry = { ...validSession, sessionFilePath: join(dir, "one.jsonl") };
    await store.sessions.upsertSession(entry);
    assert.equal(await store.sessions.updateSessionKeepingArchive(entry), true);
    const reopened = new JsonCatalogStore({ catalogFilePath });
    assert.equal(await reopened.getSessionFile(entry.sessionRef), entry.sessionFilePath);
  });
});

await test("snapshots during an archive write preserve the committed flag and file owner", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const { sessions } = new JsonCatalogStore({ catalogFilePath });
    const other = new JsonCatalogStore({ catalogFilePath });
    const entry = { ...validSession, sessionFilePath: join(dir, "one.jsonl") };
    const { sessionRef, sessionFilePath } = entry;
    await sessions.upsertSession(entry);
    await sessions.setStoppedReplyId(sessionRef, "held");
    const renamed = { ...entry, title: "Renamed" };
    assert.equal(typeof sessions.updateSessionKeepingArchive, "function");
    await Promise.all([
      other.sessions.setArchivedAtForFile(sessionRef, sessionFilePath, timestamp),
      sessions.updateSessionKeepingArchive(renamed),
    ]);
    assert.deepEqual(await sessions.getSession(sessionRef), {
      ...renamed,
      archivedAt: timestamp,
      stoppedReplyId: "held",
    });
    await other.sessions.setArchivedAtForFile(sessionRef, sessionFilePath, undefined);
    assert.equal(
      await sessions.updateSessionKeepingArchive({ ...entry, archivedAt: timestamp }),
      true,
    );
    assert.deepEqual(await sessions.getSession(sessionRef), { ...entry, stoppedReplyId: "held" });
    const replaced = { ...entry, sessionFilePath: join(dir, "other.jsonl") };
    await other.sessions.upsertSession(replaced);
    assert.equal(await sessions.updateSessionKeepingArchive(renamed), false);
    assert.deepEqual(await sessions.getSession(sessionRef), {
      ...replaced,
      stoppedReplyId: "held",
    });
    await other.sessions.deleteSession(sessionRef);
    assert.equal(await sessions.updateSessionKeepingArchive(renamed), false);
    assert.equal(await sessions.getSession(sessionRef), undefined);
  });
});

await test("archive changes merge with the latest entry only for the expected file", async () => {
  await withTempDir(async (dir) => {
    const catalogFilePath = join(dir, "catalogs.json");
    const { sessions } = new JsonCatalogStore({ catalogFilePath });
    const other = new JsonCatalogStore({ catalogFilePath });
    const sessionRef = { workspaceId: "ws", sessionId: "one" };
    const sessionFilePath = join(dir, "one.jsonl");
    const original = {
      sessionRef,
      workspaceId: "ws",
      title: "Original",
      updatedAt: timestamp,
      status: "idle" as const,
      sessionFilePath,
    };
    await sessions.upsertSession(original);
    const newer = { ...original, title: "New", previewSnippet: "Saved reply" };
    const expected = { ...newer, stoppedReplyId: "reply" };
    const results = await Promise.all([
      other.sessions.upsertSession(newer),
      other.sessions.setStoppedReplyId(sessionRef, "reply"),
      sessions.setArchivedAtForFile(sessionRef, sessionFilePath, timestamp),
    ]);
    assert.deepEqual(results[2], { ...expected, archivedAt: timestamp });
    assert.equal(
      await sessions.setArchivedAtForFile(sessionRef, join(dir, "different"), undefined),
      undefined,
    );
    assert.deepEqual(await other.sessions.getSession(sessionRef), results[2]);
    assert.deepEqual(
      await sessions.setArchivedAtForFile(sessionRef, sessionFilePath, undefined),
      expected,
    );
    await other.sessions.deleteSession(sessionRef);
    assert.equal(
      await sessions.setArchivedAtForFile(sessionRef, sessionFilePath, timestamp),
      undefined,
    );
    assert.equal(await sessions.getSession(sessionRef), undefined);
  });
});
