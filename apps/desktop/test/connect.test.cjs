const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { HostChannel } = require("../dist/connect/channel");
const { executeRemote } = require("../dist/connect/operations");

test("only the enrolling window can copy a pending link after browser launch fails", async t => {
  const { readFile } = require("node:fs/promises");
  const { createRequire } = require("node:module");
  const { runInNewContext } = require("node:vm");
  const file = require.resolve("../dist/connect/application");
  const load = createRequire(file);
  const handlers = new Map(), writes = [];
  const launched = Promise.withResolvers();
  const electron = {
    shell: { openExternal: async url => { launched.resolve(url); throw Error("No browser"); } },
    clipboard: { writeText: async url => { writes.push(url); } },
  };
  const ipc = {
    handleForWindow(channel, _trusted, handler) {
      handlers.set(channel, handler);
      return () => handlers.delete(channel);
    },
  };
  const app = {};
  runInNewContext(await readFile(file, "utf8"), {
    exports: app, AbortController,
    require: name => name === "electron" ? electron : name === "../ipc" ? ipc : load(name),
  });
  const id = "a".repeat(43);
  t.mock.method(globalThis, "fetch", async () => globalThis.Response.json({ id }));
  const connect = await app.registerConnect({}, () => true, "");
  t.after(() => connect.dispose());
  const access = handlers.get("connect:access");
  const copy = handlers.get("connect:copy-sign-in-link");
  await assert.rejects(copy(1));
  const pending = access(1, "google");
  const early = copy(1);
  const url = await launched.promise;
  assert.equal(url, "https://relay.elevenex.app/auth/google?device=" + id);
  await early;
  await assert.rejects(copy(2));
  await assert.rejects(copy(1, "other"));
  await copy(1);
  connect.reset(1);
  await assert.rejects(copy(1));
  assert.equal(await pending, "cancelled");
  assert.deepEqual(writes, [url, url]);
});

test("web and host agree on the machine and reject altered or replayed messages", async () => {
  const { channelKey, browserChannel } =
    await import("../../renderer/src/connect/link.ts");
  const key = randomBytes(32).toString("base64url");
  const browser = await channelKey(key);
  assert.equal(browser.extractable, false);
  const host = new HostChannel();
  const client = await browserChannel(browser, host.hello);
  host.accept(client.reply, key);
  assert.throws(() => host.accept(client.reply, key));
  assert.deepEqual(await client.open(host.seal({ ready: true })), {
    ready: true,
  });
  const request = await client.seal({ op: "projects" });
  assert.deepEqual(host.open(request), { op: "projects" });
  assert.throws(() => host.open(request));
  const data = Buffer.from(host.seal({ items: [] }), "base64");
  data[0] ^= 1;
  await assert.rejects(client.open(data.toString("base64")));
  const impostor = new HostChannel();
  const other = await browserChannel(browser, impostor.hello);
  impostor.accept(other.reply, randomBytes(32).toString("base64url"));
  await assert.rejects(other.open(impostor.seal({ ready: true })));
});

test("remote workspace rejects arbitrary paths, resource injection and large prompts", async () => {
  for (const request of [
    { op: "fetch", url: "file:///etc/hosts" },
    { op: "tasks", project: "1/.." },
    { op: "send", task: 1, session: 2, text: "x".repeat(60001) },
    { op: "projects", cursor: "1&limit=8000" },
  ]) {
    await assert.rejects(
      executeRemote({}, request, new AbortController().signal),
      /Unsupported request|Invalid ID|Bad prompt|Bad cursor/,
    );
  }
});

test("account directory enforces distinct IDs and known device types", () => {
  const { parseDirectory } = require("../dist/connect/directory");
  const machine = {
    id: "a".repeat(43),
    name: "Studio",
    kind: "computer",
    online: true,
    current: false,
  };
  assert.deepEqual(parseDirectory({ machines: [machine] }), [machine]);
  for (const machines of [
    [machine, machine],
    [{ ...machine, kind: "unknown" }],
    [{ ...machine, id: "https://example.com" }],
    Array(51).fill(machine),
  ]) {
    assert.throws(() => parseDirectory({ machines }));
  }
});

test("desktop relay validates resources, limits and replies before IPC", () => {
  const { operation, parseReply } = require("../dist/connect/workspace");
  assert.throws(() => operation({ op: "shell" }));
  assert.throws(() => operation({ op: "chat", task: 1, session: -1 }));
  assert.throws(() =>
    operation({ op: "send", task: 1, session: 2, text: "x".repeat(15001) }),
  );
  const read = operation({ op: "projects", url: "http://example.org" });
  assert.equal(read.url, undefined);
  assert.throws(() =>
    parseReply(read, {
      items: Array(41).fill({ id: 1, name: "A" }),
      nextCursor: null,
    }),
  );
  assert.deepEqual(
    parseReply(read, {
      items: [{ id: 1, name: "A", secret: true }],
      nextCursor: null,
    }),
    { items: [{ id: 1, name: "A" }], nextCursor: null },
  );
});
