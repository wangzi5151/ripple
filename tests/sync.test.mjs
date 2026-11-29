import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub, createFakeNetwork } from '../server/hub.js';
import { MSG } from '../src/js/sync/protocol.js';
import { Doc } from '../src/js/crdt/doc.js';
import { OP } from '../src/js/crdt/ops.js';
import { createSyncEngine, STATUS } from '../src/js/sync/engine.js';
import { memoryStorage } from '../src/js/sync/storage.js';
import { waitFor, openWsClient, nodeWebSocketTransportFactory, mulberry32 } from './helpers/net.mjs';
import { createRippleServer } from '../server/index.js';

function envelope(node, q, type = 'lw', payload = {}) {
  return { i: `${node}@${q}`, n: node, q, h: [1000 + q, 0], t: type, ...payload };
}

function makeCtx(client = 'c1') {
  return { client, room: null };
}

test('hello / join / presence：房间中枢维护在线设备名单', () => {
  const hub = createHub({ serverId: 'test-server' });
  const first = hub.handle(makeCtx('a'), { t: MSG.HELLO, p: 1, room: 'room1', client: 'a', name: '手机', caps: [] });
  assert.equal(first[0].msg.t, MSG.WELCOME);
  assert.equal(first[0].msg.server, 'test-server');
  assert.deepEqual(first[0].msg.peers.map((p) => p.client), ['a']);

  const second = hub.handle(makeCtx('b'), { t: MSG.HELLO, p: 1, room: 'room1', client: 'b', name: '电脑', caps: [] });
  assert.deepEqual(second[0].msg.peers.map((p) => p.client).sort(), ['a', 'b']);
  assert.equal(second[1].to, '*');
  assert.equal(second[1].msg.t, MSG.PRESENCE);
  assert.equal(hub.stats().peers, 2);

  const leave = hub.disconnect({ client: 'a', room: 'room1' });
  assert.equal(leave[0].msg.peers.length, 1);
  assert.equal(leave[0].msg.peers[0].client, 'b');
});

test('房间隔离：不同 room 的 op 不互相广播', () => {
  const hub = createHub();
  const a = makeCtx('a');
  const b = makeCtx('b');
  hub.handle(a, { t: 'hello', p: 1, room: 'red', client: 'a' });
  hub.handle(b, { t: 'hello', p: 1, room: 'blue', client: 'b' });
  const out = hub.handle(a, { t: 'ops', ops: [envelope('a', 1)] });
  assert.equal(out.length, 0, '單人房無需廣播');
  assert.equal(hub.roomInfo('red').ops, 1);
  assert.equal(hub.roomInfo('blue').ops, 0);
});

test('op 去重、版本向量與增量同步', () => {
  const hub = createHub();
  const ctxA = makeCtx('a');
  const ctxB = makeCtx('b');
  hub.handle(ctxA, { t: 'hello', p: 1, room: 'r', client: 'a' });
  hub.handle(ctxB, { t: 'hello', p: 1, room: 'r', client: 'b' });

  const a1 = envelope('node-a', 1);
  const a2 = envelope('node-a', 2);
  const b1 = envelope('node-b', 1);
  let out = hub.handle(ctxA, { t: 'ops', ops: [a1, a2, a1] });
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].msg.ops.map((op) => op.i), ['node-a@1', 'node-a@2']);
  assert.deepEqual(hub.roomInfo('r').version, { 'node-a': 2 });

  out = hub.handle(ctxB, { t: 'ops', ops: [b1] });
  assert.equal(out[0].except, 'b');

  out = hub.handle(ctxB, { t: 'sync', have: { 'node-a': 1 }, reply: false });
  assert.deepEqual(
    out.filter((item) => item.msg.t === 'ops').flatMap((item) => item.msg.ops).map((op) => op.i).sort(),
    ['node-a@2', 'node-b@1'],
    'have 未包含 node-b，所以它的 op 也应补发',
  );
  assert.equal(out.at(-1).msg.done, true);
  assert.deepEqual(hub.exportRoom('r').ops.map((op) => op.i).sort(), ['node-a@1', 'node-a@2', 'node-b@1']);
  assert.equal(hub.stats().opsAccepted, 3);
});

test('协议版本、房间容量、op 验证与大小上限', () => {
  const hub = createHub({ limits: { maxPeersPerRoom: 1, maxOpBytes: 120 } });
  const first = hub.handle(makeCtx('a'), { t: 'hello', p: 99, room: 'r', client: 'a' });
  assert.equal(first[0].msg.code, 'unsupported_version');

  const a = makeCtx('a');
  const b = makeCtx('b');
  hub.handle(a, { t: 'hello', p: 1, room: 'r', client: 'a' });
  const full = hub.handle(b, { t: 'hello', p: 1, room: 'r', client: 'b' });
  assert.equal(full[0].msg.code, 'room_full');

  const bad = hub.handle(a, { t: 'ops', ops: [{ i: 'x', n: 'x', q: 1, h: [1, 0], t: 'x'.repeat(300) }] });
  assert.equal(bad[0].msg.code, 'bad_message');
  assert.equal(hub.stats().opsRejected, 1);
});

test('日志压缩与快照地平线：老客户端需要快照，新客户端仍可增量', () => {
  const hub = createHub({ limits: { maxOpsPerRoom: 5 } });
  const ctx = makeCtx('a');
  hub.handle(ctx, { t: 'hello', p: 1, room: 'r', client: 'a' });
  hub.handle(ctx, { t: 'ops', ops: Array.from({ length: 8 }, (_, i) => envelope('a', i + 1)) });
  assert.ok(hub.roomInfo('r').ops <= 5);
  assert.ok(hub.stats().opsPruned > 0);

  const snapshot = { v: 1, version: { a: 4 }, entities: [], sets: [], texts: [], clock: [10, 0] };
  hub.handle(ctx, { t: 'snapshot', snapshot });
  assert.equal(hub.roomInfo('r').horizon.a, 4);
  const stale = hub.handle(ctx, { t: 'sync', have: { a: 1 }, reply: false });
  assert.ok(stale.some((item) => item.msg.t === 'snapshot'));
  const current = hub.handle(ctx, { t: 'sync', have: { a: 4 }, reply: false });
  assert.ok(!current.some((item) => item.msg.t === 'snapshot'));
});

test('服务器可以只中继密文信封，不需要了解 payload', () => {
  const hub = createHub();
  const ctx = makeCtx('a');
  hub.handle(ctx, { t: 'hello', p: 1, room: 'private-room', client: 'a', e2e: true });
  const encrypted = { i: 'a@1', n: 'a', q: 1, h: [10, 0], z: 1, iv: 'iv', d: 'ciphertext' };
  // 单人房没有其他接收方，因此消息不广播；信封只进日志。
  const out = hub.handle(ctx, { t: 'ops', ops: [encrypted], enc: true });
  assert.equal(out.length, 0);
  assert.deepEqual(hub.exportRoom('private-room').ops, [encrypted]);
});

test('FakeNetwork 上两个完整同步引擎：在线合并 + 断网离线编辑 + 重连收敛', async () => {
  const hub = createHub();
  const network = createFakeNetwork({ random: mulberry32(1) });
  network.attach(hub);

  const base = new Doc({ node: 'seed' });
  base.mint(OP.MAKE, { e: 'board', k: 'board' });
  base.mint(OP.SET, { e: 'board', p: 'title', v: '離線板' });
  const docA = base.clone('phone');
  const docB = base.clone('laptop');

  const a = createSyncEngine({ doc: docA, room: 'e2e-room', transportFactory: network.client('phone'), storage: memoryStorage(), random: () => 0 });
  const b = createSyncEngine({ doc: docB, room: 'e2e-room', transportFactory: network.client('laptop'), storage: memoryStorage(), random: () => 0 });
  const eventsA = [];
  const eventsB = [];
  a.on((event) => eventsA.push(event));
  b.on((event) => eventsB.push(event));
  a.start();
  b.start();
  await waitFor(() => a.status === STATUS.ONLINE && b.status === STATUS.ONLINE, { label: '两客户端首次同步在线' });

  const opA = a.doc.mint(OP.SET, { e: 'board', p: 'fromPhone', v: '好' });
  const opB = b.doc.mint(OP.SET, { e: 'board', p: 'fromLaptop', v: '也好' });
  await Promise.all([a.pushOps([opA]), b.pushOps([opB])]);
  await waitFor(() => a.doc.field('board', 'fromLaptop') === '也好' && b.doc.field('board', 'fromPhone') === '好', { label: '在线双向传播' });

  // 关闭连接后在两个设备上独立操作，再手动建立新一轮连接。
  await a.stop();
  await b.stop();
  const offA = a.doc.mint(OP.SET, { e: 'board', p: 'offlineA', v: 1 });
  const offB = b.doc.mint(OP.SET, { e: 'board', p: 'offlineB', v: 2 });
  await a.pushOps([offA]);
  await b.pushOps([offB]);
  a.start();
  b.start();
  await waitFor(
    () => a.status === STATUS.ONLINE && b.status === STATUS.ONLINE && a.doc.field('board', 'offlineB') === 2 && b.doc.field('board', 'offlineA') === 1,
    { label: '重连后离线操作收敛' },
  );
  assert.equal(a.doc.stateHash(), b.doc.stateHash());
  assert.ok(eventsA.some((event) => event.type === 'ops'));
  assert.ok(eventsB.some((event) => event.type === 'ops'));
  assert.ok(a.stats.received >= 2);
  await a.stop();
  await b.stop();
});

test('同步引擎：IndexedDB/localStorage 不可用时仍能内存运行并持久化快照接口', async () => {
  const storage = memoryStorage();
  const doc = new Doc({ node: 'local' });
  doc.mint(OP.MAKE, { e: 'x', k: 'card' });
  const engine = createSyncEngine({ doc, room: 'persist-test', storage });
  engine.pushOps([]);
  await engine.flush();
  const raw = storage._raw;
  assert.equal(raw.doc.ops.length, 1);
  assert.equal(raw.room, 'persist-test');

  const loaded = createSyncEngine({ doc: new Doc({ node: 'replacement' }), storage });
  await loaded.load();
  assert.equal(loaded.doc.hasOp('local@1'), true);
  assert.equal(loaded.doc.isAlive('x'), true);
});

test('真实 HTTP + WebSocket：握手、静态文件/API、同步消息往返', async () => {
  const app = createRippleServer({ dataDir: null, quiet: true });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    const health = await fetch(`${origin}/api/health`).then((response) => response.json());
    assert.equal(health.ok, true);
    assert.equal((await fetch(`${origin}/api/unknown`).then((r) => r.status)), 404);

    // 页面静态文件尚未做时允许 index 404，其余 HTTP 服务正常；WS 是实测重点
    const client = await openWsClient(`ws://127.0.0.1:${address.port}/ws`);
    client.send(JSON.stringify({ t: 'hello', p: 1, room: 'real-room', client: 'real-client', name: '真机' }));
    const welcome = await client.nextJson();
    assert.equal(welcome.t, 'welcome');
    assert.equal(welcome.peers[0].client, 'real-client');

    client.send(JSON.stringify({ t: 'sync', have: {}, reply: false }));
    const done = await client.nextJson();
    assert.equal(done.t, 'ops');
    assert.equal(done.done, true);

    client.send(JSON.stringify({ t: 'ops', ops: [envelope('real-client', 1)] }));
    await waitFor(() => app.hub.roomInfo('real-room')?.ops === 1, { label: '真 WebSocket op 写入' });
    const room = await fetch(`${origin}/api/rooms/real-room`).then((r) => r.json());
    assert.equal(room.ops, 1);
    assert.equal(JSON.stringify(room).includes('payload'), false, '只读 API 不应回传 op 内容');
    client.close();
  } finally {
    await app.close();
  }
});

// 服务器 sync 回包使用 op 信封，因此也校验 hello/have 的语义。
test('hello 带版本向量时，服务器无需第二次往返即可判断快照需求', () => {
  const hub = createHub();
  const ctx = makeCtx('a');
  const [welcome] = hub.handle(ctx, { t: 'hello', p: 1, room: 'r', client: 'a', have: { old: 0 } });
  assert.equal(welcome.msg.t, 'welcome');
  assert.equal(welcome.msg.snapshotRequired, false);
});

// ---------------------------------------------------------------------------
// 自动快照：攒够 op 自动上传，服务器据此剪枝；落后客户端靠快照恢复
// ---------------------------------------------------------------------------

test('自动快照：攒够阈值后引擎自动上传，服务器剪掉被覆盖的历史', async () => {
  const hub = createHub({ limits: { maxOpsPerRoom: 50 } });
  const network = createFakeNetwork({ random: mulberry32(2) });
  network.attach(hub);

  const doc = new Doc({ node: 'writer' });
  const engine = createSyncEngine({
    doc,
    room: 'snap-room',
    transportFactory: network.client('writer'),
    storage: memoryStorage(),
    random: () => 0,
    snapshotEveryOps: 5,
    snapshotMinIntervalMs: 0,
  });
  engine.start();
  await waitFor(() => engine.status === STATUS.ONLINE, { label: '首连上线' });

  for (let i = 0; i < 6; i += 1) {
    const op = doc.mint(OP.SET, { e: 'board', p: `f${i}`, v: i });
    await engine.pushOps([op]);
  }
  await waitFor(() => hub.roomInfo('snap-room')?.hasSnapshot === true,
    { label: '自动快照抵达服务器' });
  assert.ok(engine.stats.snapshots >= 1, 'stats 要记下快照次数');
  await engine.stop();
});

test('自动快照有节流：间隔内不重复上传', async () => {
  const hub = createHub();
  const network = createFakeNetwork({ random: mulberry32(3) });
  network.attach(hub);

  const doc = new Doc({ node: 'writer' });
  const engine = createSyncEngine({
    doc,
    room: 'throttle-room',
    transportFactory: network.client('writer'),
    storage: memoryStorage(),
    random: () => 0,
    snapshotEveryOps: 1,
    snapshotMinIntervalMs: 600_000,
  });
  engine.start();
  await waitFor(() => engine.status === STATUS.ONLINE, { label: '首连上线' });

  for (let i = 0; i < 5; i += 1) {
    const op = doc.mint(OP.SET, { e: 'board', p: `f${i}`, v: i });
    await engine.pushOps([op]);
  }
  await engine.uploadSnapshot({ force: false });
  assert.equal(engine.stats.snapshots, 1, '第一次触发后，间隔没到就不再传');

  assert.equal(await engine.uploadSnapshot({ force: true }), true, 'force 忽略节流');
  assert.equal(engine.stats.snapshots, 2);
  await engine.stop();
});

test('快照恢复：历史被裁剪的房间，新客户端凭快照收敛到同一状态', async () => {
  const hub = createHub({ limits: { maxOpsPerRoom: 6 } });
  const network = createFakeNetwork({ random: mulberry32(4) });
  network.attach(hub);

  const doc = new Doc({ node: 'writer' });
  const writer = createSyncEngine({
    doc,
    room: 'recover-room',
    transportFactory: network.client('writer'),
    storage: memoryStorage(),
    random: () => 0,
    snapshotEveryOps: 4,
    snapshotMinIntervalMs: 0,
  });
  writer.start();
  await waitFor(() => writer.status === STATUS.ONLINE, { label: '写者上线' });
  for (let i = 0; i < 8; i += 1) {
    const op = doc.mint(OP.SET, { e: 'board', p: `f${i}`, v: i });
    await writer.pushOps([op]);
  }
  await waitFor(() => hub.roomInfo('recover-room')?.hasSnapshot === true,
    { label: '写者已上传快照' });
  await writer.stop();

  // 新客户端从零开始：它的 have 落在地平线之下，必须靠快照
  const late = createSyncEngine({
    doc: new Doc({ node: 'late' }),
    room: 'recover-room',
    transportFactory: network.client('late'),
    storage: memoryStorage(),
    random: () => 0,
    snapshotEveryOps: 0,
  });
  late.start();
  await waitFor(() => late.doc.field('board', 'f7') === 7, { label: '新客户端靠快照恢复' });
  assert.equal(late.doc.stateHash(), doc.stateHash(), '状态必须和写者一致');
  await late.stop();
});

test('E2E 快照：服务器只见密文，有密钥的客户端能恢复', async () => {
  const { randomKey } = await import('../src/js/sync/crypto.js');
  const key = await randomKey();

  const hub = createHub();
  const network = createFakeNetwork({ random: mulberry32(5) });
  network.attach(hub);

  const doc = new Doc({ node: 'writer' });
  const writer = createSyncEngine({
    doc,
    room: 'secret-room',
    key,
    transportFactory: network.client('writer'),
    storage: memoryStorage(),
    random: () => 0,
    snapshotEveryOps: 3,
    snapshotMinIntervalMs: 0,
  });
  writer.start();
  await waitFor(() => writer.status === STATUS.ONLINE, { label: '写者上线' });
  for (let i = 0; i < 5; i += 1) {
    const op = doc.mint(OP.SET, { e: 'board', p: `secret${i}`, v: '不可外传' });
    await writer.pushOps([op]);
  }
  await waitFor(() => hub.roomInfo('secret-room')?.hasSnapshot === true,
    { label: '密文快照抵达服务器' });

  const raw = JSON.stringify(hub.exportRoom('secret-room').snapshot ?? {});
  assert.equal(raw.includes('不可外传'), false, '中继不能看到明文内容');
  assert.equal((hub.exportRoom('secret-room').snapshot ?? {}).enc, 1);
  await writer.stop();

  const late = createSyncEngine({
    doc: new Doc({ node: 'late' }),
    room: 'secret-room',
    key,
    transportFactory: network.client('late'),
    storage: memoryStorage(),
    random: () => 0,
    snapshotEveryOps: 0,
  });
  late.start();
  await waitFor(() => late.doc.field('board', 'secret4') === '不可外传',
    { label: '有密钥的客户端解密快照恢复' });
  await late.stop();
});

test('history_pruned：服务器推快照时引擎合并它并广播事件', async () => {
  const hub = createHub({ limits: { maxOpsPerRoom: 6 } });
  const network = createFakeNetwork({ random: mulberry32(6) });
  network.attach(hub);

  // 写者攒历史 + 上传快照，让服务器剪掉老 op
  const doc = new Doc({ node: 'writer' });
  const writer = createSyncEngine({
    doc,
    room: 'prune-room',
    transportFactory: network.client('writer'),
    storage: memoryStorage(),
    random: () => 0,
    snapshotEveryOps: 3,
    snapshotMinIntervalMs: 0,
  });
  writer.start();
  await waitFor(() => writer.status === STATUS.ONLINE, { label: '写者上线' });
  for (let i = 0; i < 8; i += 1) {
    const op = doc.mint(OP.SET, { e: 'board', p: `f${i}`, v: i });
    await writer.pushOps([op]);
  }
  await waitFor(() => hub.roomInfo('prune-room')?.hasSnapshot === true,
    { label: '写者已上传快照' });
  await writer.stop();

  // 落后客户端：have 在地平线之下，服务器要求快照恢复
  const events = [];
  const engine = createSyncEngine({
    doc: new Doc({ node: 'late' }),
    room: 'prune-room',
    transportFactory: network.client('late'),
    storage: memoryStorage(),
    random: () => 0,
    snapshotEveryOps: 0,
  });
  engine.on((event) => events.push(event));
  engine.start();
  await waitFor(() => events.some((event) => event.type === 'snapshot'),
    { label: '快照事件广播' });
  const snapEvent = events.find((event) => event.type === 'snapshot');
  assert.equal(snapEvent.reason, 'history_pruned');
  await waitFor(() => engine.doc.field('board', 'f7') === 7, { label: '快照合并生效' });
  await engine.stop();
});
