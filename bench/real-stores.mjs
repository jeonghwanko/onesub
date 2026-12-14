// Closed-loop HTTP test against two independent OneSub processes sharing one disposable database.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createOneSubServer } from '@onesub/server';
import express from 'express';
import { ROUTES, PURCHASE_TYPE } from '@onesub/shared';
import { connect } from './stores.mjs';

const [, , backend, mode] = process.argv;
const duration = Number(process.env.BENCH_SECONDS ?? 30);
assert(Number.isInteger(duration) && duration > 0 && duration <= 300);
const packageName = 'com.onesub.bench';
const run = mode === 'reads' ? process.argv[4] : randomUUID();
assert(run, 'Pass the ID from a previous full run when measuring reads');
const { subs, purchases, close, redis } = await connect(backend);
const tenant = process.env.ONESUB_BENCH_TENANT;
const apiKey = 'local-benchmark-only'.repeat(2);
const clients = [];
const workers = [];
const timing = backend === 'postgres' && process.env.BENCH_PG_TIMING === '1';
async function signal(event) {
  return Promise.all(workers.map(async worker => {
    const reply = once(worker, 'message', { signal: AbortSignal.timeout(30000) });
    worker.send(event);
    return (await reply)[0];
  }));
}
const user = i => run + '-' + i;
const token = i => 'sub-' + user(i);
const post = (port, path, body) => new Promise((resolve, reject) => {
  const req = request({
    host: '127.0.0.1', port, path: tenant ? '/' + tenant + path : path, method: body ? 'POST' : 'GET',
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(tenant && { 'x-onesub-api-key': apiKey }) },
    signal: AbortSignal.timeout(10000),
  }, res => {
    let data = '';
    res.setEncoding('utf8');
    res.on('data', c => { data += c; });
    res.on('error', reject);
    res.on('end', () => {
      try { resolve({ status: res.statusCode, body: data.startsWith('{') ? JSON.parse(data) : data }); }
      catch (e) { reject(e); }
    });
  });
  req.on('error', reject);
  req.end(body && JSON.stringify(body));
});

function buy(i, receipt, userId, type = PURCHASE_TYPE.CONSUMABLE, productId = 'coins') {
  return post(clients[i % 2], ROUTES.VALIDATE_PURCHASE, {
    platform: 'google', receipt, userId, productId, type,
  });
}

async function race() {
  const burst = fn => Promise.all(Array.from({ length: 64 }, (_, i) => fn(i)));
  function checkBurst(responses, expected) {
    const counts = {};
    for (const { status, body } of responses) {
      const key = status + ':' + (body?.action ?? body?.errorCode ?? 'unknown');
      counts[key] = (counts[key] ?? 0) + 1;
    }
    assert.deepEqual(counts, { '200:new': 1, [expected]: 63 });
  }
  for (let round = 0; round < 10; round++) {
    const owner = user('owner-' + round);
    const same = await burst(i => buy(i, owner, owner));
    checkBurst(same, '200:restored');
    assert.equal((await purchases.getPurchasesByUserId(owner)).length, 1);
    const clash = await burst(i => buy(i, owner + '-other', owner + '-' + i));
    checkBurst(clash, '409:TRANSACTION_BELONGS_TO_OTHER_USER');
    const nc = await burst(i => buy(i, owner + '-nc' + i, owner, PURCHASE_TYPE.NON_CONSUMABLE, 'lifetime'));
    checkBurst(nc, '200:restored');
    assert.equal(new Set(nc.map(r => r.body.purchase.transactionId)).size, 1);
    assert.equal((await purchases.getPurchasesForProduct(owner, 'lifetime')).length, 1);
  }
  console.log(JSON.stringify({ backend, run, concurrency: 64, rounds: 10, scenarios: 3, requests: 1920, passed: true }));
}

async function load(name, vus, send, check) {
  const latencies = [];
  let failures = 0;
  let firstFailure;
  let sequence = 0;
  if (timing) await signal('start');
  const start = performance.now();
  await Promise.all(Array.from({ length: vus }, async (_, slot) => {
    while (performance.now() - start < duration * 1000) {
      const i = sequence++;
      const before = performance.now();
      try {
        const result = await send(i, slot);
        if (result.status !== 200 || !check(result.body, i)) throw Error(JSON.stringify(result).slice(0, 180));
      } catch (e) {
        firstFailure ??= e.message;
        failures++;
      }
      latencies.push(performance.now() - before);
    }
  }));
  const seconds = (performance.now() - start) / 1000;
  if (timing) {
    const batches = await signal('stop');
    console.log(JSON.stringify({ name, vus, loopMsByWorker: batches.map(b => b.loop) }));
    for (const field of ['wait', 'sql']) {
      const times = batches.flatMap(b => b[field]).sort((a, b) => a-b);
      assert(times.length, 'Missing pg timing samples');
      const pct = q => +times[Math.ceil(times.length * q) - 1].toFixed(3);
      console.log(JSON.stringify({ name, vus, field, count: times.length, p50: pct(.5), p95: pct(.95), p99: pct(.99) }));
    }
  }
  latencies.sort((a,b) => a-b);
  const pct = n => +latencies[Math.ceil(latencies.length * n) - 1].toFixed(2);
  console.log(JSON.stringify({ backend, run, name, vus, seconds: +seconds.toFixed(2), requests: sequence,
    rps: +(sequence / seconds).toFixed(1), p50: pct(.5), p95: pct(.95), p99: pct(.99), failures, firstFailure }));
  if (failures) process.exitCode = 1;
  return sequence;
}

async function benchmark() {
  const count = 1000;
  const base = Date.now() - 60000;
  for (let i = 0; i < count; i += 20) {
    await Promise.all(Array.from({length: 20}, (_, j) => subs.save({
      originalTransactionId: token(i+j), userId: user(i+j), productId: 'pro_monthly',
      status: 'active', platform: 'google', willRenew: true, expiresAt: '2099-01-01T00:00:00.000Z',
      purchasedAt: new Date(base).toISOString(),
    })));
  }
  const read = i => post(clients[i%2], ROUTES.STATUS + '?userId=' + user(i%count));
  for (let i = 0; i < 5; i++) await Promise.all(Array.from({length: 20}, (_, j) => read(i*20+j)));
  let n = 0;
  if (mode !== 'webhook') {
    await load('status', 50, read, (body,i) => body.active && body.subscription.userId === user(i%count));
    n = await load('purchase', 20, i => buy(i, user('p'+i), user('buyer'+(i%count))),
      (body,i) => body.action === 'new' && body.purchase.userId === user('buyer'+(i%count)));
  }
  const last = new Map();
  await load('webhook', 20, (i, slot) => {
    // Each client owns 50 separate keys so two writes cannot overtake each other.
    const key = slot + 20 * (Math.floor(i/20) % 50);
    const when = Math.max(Date.now(), (last.get(key) || 0) + 1);
    last.set(key, when);
    const data = Buffer.from(JSON.stringify({
      version: '1.0', packageName, eventTimeMillis: String(when),
      subscriptionNotification: {
        version: '1.0', notificationType: 5, purchaseToken: token(key), subscriptionId: 'pro_monthly',
      },
    })).toString('base64');
    return post(clients[i%2], ROUTES.WEBHOOK_GOOGLE, { message: { data, messageId: user('m'+i) } });
  }, () => true);
  let rows = 0;
  for (let i = 0; i < count; i += 20) {
    await Promise.all(Array.from({ length: 20 }, async (_, j) => {
      const k = i+j;
      const list = await purchases.getPurchasesByUserId(user('buyer'+k));
      rows += list.length;
      if (!last.has(k)) return;
      const sub = await subs.getByTransactionId(token(k));
      assert.equal(sub.status, 'on_hold');
      assert.equal(Date.parse(sub.stateAsOf), last.get(k));
    }));
  }
  assert.equal(rows, n);
  console.log(JSON.stringify({ backend, run, verifiedPurchases: rows, verifiedSubscriptionSnapshots: last.size }));
}

if (mode === 'child') {
  if (timing) (await import('./pg-timing.mjs')).observePostgres();
  const isolated = tenant && await (await import('@onesub/server')).createTenantMiddleware({
    redis,
    apps: [{ id: tenant, apiKey, adminSecret: 'local-admin-only-'.repeat(2),
      google: { mockMode: true, packageName },
      storage: backend === 'redis' ? { kind: 'redis' } : { kind: 'postgres', url: process.env.ONESUB_BENCH_POSTGRES },
    }],
    logger: { info() {}, warn() {}, error() {} },
  });
  const app = isolated ? express().use(isolated.router) : createOneSubServer({
    database: { url: '' }, store: subs, purchaseStore: purchases,
    google: { mockMode: true, packageName, allowUnauthenticatedWebhook: true },
    logger: { info() {}, warn() {}, error() {} },
  });
  const server = app.listen(0, '127.0.0.1', () => process.send(server.address().port));
  process.once('disconnect', () => server.close(async () => {
    if (isolated) await isolated.close();
    await close();
    process.exit();
  }));
} else {
  try {
    await Promise.all([subs.initSchema?.(), purchases.initSchema?.()]);
    for (let i = 0; i < 2; i++) {
      const child = fork(fileURLToPath(import.meta.url), [backend, 'child']);
      workers.push(child);
      const [port] = await once(child, 'message', { signal: AbortSignal.timeout(30000) });
      clients.push(port);
    }
    if (mode === 'reads') {
      const read = i => post(clients[i%2], ROUTES.STATUS + '?userId=' + user(i%1000));
      for (const vus of [5, 20, 50]) {
        await load('status-after-webhooks', vus, read,
          (body, i) => body.subscription?.userId === user(i%1000)
            && body.active === (body.subscription.status === 'active'));
      }
    } else {
      if (mode !== 'load' && mode !== 'webhook') await race();
      if (mode !== 'race') await benchmark();
    }
  } finally {
    for (const child of workers) if (child.connected) child.disconnect();
    await close();
  }
}
