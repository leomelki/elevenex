const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { setTimeout: delay } = require("node:timers/promises");
const { WebSocketServer } = require("ws");
const { DesktopLink } = require("../dist/connect/client");
const { HostPeer } = require("../dist/connect/peer");
const { HostChannel } = require("../dist/connect/channel");
const {
  Frame,
  encodeReply,
  Reply,
  chunkSize,
} = require("../dist/connect/frames");
const { LinkHealth } = require("../dist/connect/health");

// Real WebSocket and loopback HTTP. Only the routing and backend are fixtures.
async function fixture(t, legacy = false) {
  const key = randomBytes(32).toString("base64url");
  const ticket = randomBytes(32).toString("base64url");
  const state = {
    joins: 0,
    reads: 0,
    posts: [],
    sockets: [],
    pause: false,
    drop: 0,
    after: [],
    bytes: 0,
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const reply = (value) =>
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(value));
    if (url.pathname === "/devices/join") {
      state.joins++;
      return reply({ key, ticket });
    }
    if (url.pathname === "/devices/redeem") return reply({ key });
    if (url.pathname === "/api/desktop-workspace/projects") {
      state.reads++;
      if (state.failRead) {
        state.failRead = false;
        state.sockets.at(-1).terminate();
        return;
      }
      return reply({
        items: [{ id: 1, name: "Elevenex", extra: "private" }],
        nextCursor: null,
      });
    }
    if (url.pathname.endsWith("/chat") && req.method === "POST") {
      let text = "";
      for await (const part of req) text += part;
      state.posts.push(JSON.parse(text));
      if (state.failSend) {
        state.sockets.at(-1).terminate();
        return;
      }
      return reply({ accepted: true });
    }
    if (url.pathname.includes("/delivery/")) {
      const deliveryId = url.pathname.split("/").pop();
      return reply({
        taskId: 2,
        sessionId: 3,
        deliveryId,
        status: state.posts.some((p) => p.deliveryId === deliveryId)
          ? "accepted"
          : null,
      });
    }
    if (url.pathname.endsWith("/chat")) {
      const after = url.searchParams.get("after");
      state.after.push(after);
      if (after === "hold") {
        state.held?.();
        res.on("close", () => state.cancelled?.());
        return;
      }
      return reply({
        cursor: String(Number(after) + 1),
        items: [],
        events: [],
        sample: state.sample,
      });
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = "127.0.0.1:" + server.address().port;
  const origin = "http://" + address;
  const wss = new WebSocketServer({ server, perMessageDeflate: false });
  wss.on("connection", (ws, req) => {
    state.sockets.push(ws);
    const drop = () => ws.terminate();
    const peer = new HostPeer(
      () => ({ url: origin, headers: {}, version: "test" }),
      (data) =>
        new Promise((resolve, reject) => {
          state.bytes += data.length;
          ws.send(data, (error) => (error ? reject(error) : resolve()));
        }),
      drop,
    );
    ws.on("error", drop);
    ws.once("close", () => peer.close());
    ws.on("message", (data, binary) => {
      if (state.drop > 0) {
        state.drop--;
        return;
      }
      if (state.pause) return;
      void peer.receive(data, binary).catch(drop);
    });
    void peer
      .start(
        "credential",
        origin,
        ticket,
        legacy ? undefined : req.headers["x-elevenex-key"],
      )
      .catch(drop);
  });
  const link = new DesktopLink(
    "credential",
    "target",
    origin,
    "ws://" + address + "/join",
  );
  t.after(() => {
    link.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
    server.closeAllConnections();
  });
  return { state, link };
}

const projects = { op: "projects" };
const chat = { op: "chat", task: 2, session: 3 };

test(
  "a single cold dial serves navigation, a held watch, and foreground prompts",
  { timeout: 10000 },
  async (t) => {
    const { state, link } = await fixture(t);
    link.warm();
    assert.deepEqual((await link.request(projects)).items, [
      { id: 1, name: "Elevenex" },
    ]);
    assert.equal(link.multiplexed, true);
    const start = Promise.withResolvers(),
      stop = Promise.withResolvers();
    state.held = start.resolve;
    state.cancelled = stop.resolve;
    const controller = new AbortController();
    const held = assert.rejects(
      link.request({ ...chat, after: "hold" }, controller.signal),
    );
    await start.promise;
    assert.deepEqual(
      await link.request({
        ...chat,
        op: "send",
        text: "hello",
        deliveryId: randomUUID(),
      }),
      { accepted: true },
    );
    controller.abort();
    await held;
    await stop.promise;
    await link.request(projects);
    assert.equal(state.joins, 1);
  },
);

test(
  "chat lookahead stops at its credit limit and resumes at the applied cursor after reconnect",
  { timeout: 10000 },
  async (t) => {
    const { state, link } = await fixture(t);
    const first = await link.request({ ...chat, after: "1" });
    assert.equal(first.cursor, "2");
    for (let i = 0; i < 100 && state.after.length < 2; i++) await delay(20);
    await delay(130);
    assert.deepEqual(state.after, ["1", "2"]);
    assert.equal(
      (await link.request({ ...chat, after: first.cursor })).cursor,
      "3",
    );
    const ended = once(state.sockets[0], "close");
    state.sockets[0].terminate();
    await ended;
    assert.equal((await link.request({ ...chat, after: "3" })).cursor, "4");
    assert.ok(state.after.includes("3"));
    link.cancelWait();
  },
);

test(
  "an interrupted read is retried once but a lost send acknowledgement is resolved by receipt only",
  { timeout: 10000 },
  async (t) => {
    const { state, link } = await fixture(t);
    state.failRead = true;
    await link.request(projects);
    assert.equal(state.reads, 2);
    const deliveryId = randomUUID();
    state.failSend = true;
    await assert.rejects(
      link.request({ ...chat, op: "send", deliveryId, text: "run once" }),
    );
    const receipt = await link.request({ ...chat, op: "delivery", deliveryId });
    assert.equal(receipt.status, "accepted");
    assert.equal(state.posts.length, 1);
    assert.equal(state.posts[0].deliveryId, deliveryId);
  },
);

test(
  "a missing record cannot wedge the open socket or cause a mutation replay",
  { timeout: 12000 },
  async (t) => {
    const { state, link } = await fixture(t);
    await link.request(projects);
    state.drop = 1;
    assert.equal((await link.request(projects)).items[0].id, 1);
    assert.equal(state.joins, 2);
    assert.equal(state.reads, 2);
  },
);

test("an authenticated link survives a productive slow transfer and backs off on silence", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const probes = [];
  let lost = 0,
    bytes = 0;
  const health = new LinkHealth(
    (id) => probes.push(id),
    () => lost++,
    () => bytes,
  );
  health.activity(true);
  t.mock.timers.tick(1500);
  assert.equal(probes.length, 1);
  bytes += 2048;
  t.mock.timers.tick(3200);
  assert.equal(lost, 0);
  health.received(probes[0]);
  health.probe();
  t.mock.timers.tick(13000);
  assert.equal(lost, 1);
  health.stop();
  t.mock.timers.tick(30000);
  assert.equal(lost, 1);
});

test(
  "a route change accelerates recovery without dropping a healthy in-flight operation",
  { timeout: 10000 },
  async (t) => {
    const { state, link } = await fixture(t);
    const changes = [];
    link.warm((connected) => changes.push(connected));
    await link.request(projects);
    link.networkChanged();
    await link.request(projects);
    assert.equal(state.joins, 1);
    const closed = once(state.sockets[0], "close");
    state.sockets[0].terminate();
    await closed;
    link.networkChanged();
    for (let i = 0; i < 100 && state.joins < 2; i++) await delay(20);
    assert.equal(state.joins, 2);
    await link.request(projects);
    assert.deepEqual(changes, [true, false, true]);
    link.close();
    link.networkChanged();
    await delay(350);
    assert.equal(state.joins, 2);
  },
);

test("legacy text framing remains interoperable", async (t) => {
  const { link } = await fixture(t, true);
  assert.equal((await link.request(projects)).items[0].name, "Elevenex");
  assert.equal(link.multiplexed, false);
});

test("binary framing bounds memory, chunks replies and compresses only worthwhile payloads", async (t) => {
  const { state, link } = await fixture(t);
  state.sample = randomBytes(120000).toString("base64");
  assert.equal((await link.request(chat)).sample, state.sample);
  const before = state.bytes;
  state.sample = "a".repeat(900000);
  assert.equal((await link.request(chat)).sample, state.sample);
  assert.ok(state.bytes - before < 10000);
  assert.equal((await encodeReply({ id: 3 })).end, Frame.end);
  assert.throws(() => new Reply().add(Buffer.alloc(chunkSize + 1), Frame.end));
  const record = new Reply();
  await record.add(Buffer.from("{}"), Frame.end);
  assert.throws(() => record.add(Buffer.from("{}"), Frame.end));
  const bomb = require("node:zlib").deflateRawSync(Buffer.alloc(4194305));
  await assert.rejects(new Reply().add(bomb, Frame.compressedEnd));
  const left = new HostChannel("desktop"),
    right = new HostChannel(),
    key = randomBytes(32).toString("hex");
  left.accept(right.hello, key, 2);
  right.accept(left.hello, key, 2);
  const frame = left.encrypt(Buffer.from("frame"));
  assert.equal(right.decrypt(frame).toString(), "frame");
  assert.throws(() => right.decrypt(frame));
});

test("closing the workspace aborts a blocked transfer and returns its credits", async () => {
  const { CreditWindow } = require("../dist/connect/flow-control");
  const window = new CreditWindow(2);
  const controller = new AbortController();
  await window.take(controller.signal);
  await window.take(controller.signal);
  const blocked = window.take(controller.signal);
  controller.abort();
  await assert.rejects(blocked);
  window.grant();
  window.grant();
  assert.throws(() => window.grant());
});

test("incompatible handshake roles cannot authenticate a v2 confirmation with v1 keys", () => {
  const host = new HostChannel(),
    client = new HostChannel("desktop"),
    key = randomBytes(32).toString("base64url");
  host.accept(client.hello, key, 2);
  client.accept(host.hello, key, 1);
  assert.throws(() => client.open(host.seal({ ready: true })));
});

test("legacy writes get a transfer window without muting a later network change", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const probes = [];
  let lost = 0;
  const health = new LinkHealth(
    (id) => probes.push(id),
    () => lost++,
  );
  health.probe();
  health.legacyTransfer();
  health.received(probes[0]);
  t.mock.timers.tick(25000);
  assert.equal(lost, 0);
  assert.equal(probes.length, 1);
  health.probe();
  t.mock.timers.tick(4000);
  assert.equal(lost, 1);
  health.stop();
});
