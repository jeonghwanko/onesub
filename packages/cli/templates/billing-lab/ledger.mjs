import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export const hash = value => createHash('sha256').update(value).digest('hex');
export function check(ok, reason = 'Invalid QA configuration') {
  if (!ok) throw new Error(reason);
}

function fields(value, allowed) {
  check(value && typeof value === 'object' && !Array.isArray(value));
  check(Object.keys(value).every(k => allowed.includes(k)));
}

// Never evaluate project code, trust grants from Android or accept arbitrary hosts in a config.
export function validate(config) {
  fields(config, ['applicationId','mode','products']);
  const { applicationId, mode, products } = config;
  check(typeof applicationId === 'string' && applicationId.length <= 150 &&
    /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+\.qa$/.test(applicationId), 'Use a dedicated .qa applicationId');
  check(['mock','play','server'].includes(mode));
  check(Array.isArray(products) && products.length > 0 && products.length <= 20);
  const ids = new Set();
  for (const item of products) {
    fields(item,['id','type','amount','basePlan']);
    const { id, type, amount, basePlan } = item;
    check(typeof id === 'string' && /^[a-z][a-z0-9_.]{0,39}$/.test(id) && !ids.has(id));
    ids.add(id);
    if (type === 'subscription') {
      check(typeof basePlan === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(basePlan) && amount === undefined);
    } else {
      check(['consumable','non_consumable'].includes(type) && basePlan === undefined);
      check(Number.isSafeInteger(amount) && amount >= 1 && amount <= 1000000);
    }
  }
  return config;
}

export function openLedger(file, config) {
  const fingerprint = hash(JSON.stringify(config));
  function commit(value) {
    const tmp = file + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, file);
    return value;
  }
  let db;
  try { db = JSON.parse(readFileSync(file,'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    db = commit({ fingerprint, owner:hash(randomUUID()), orders:[], events:[] });
  }
  check(db.fingerprint === fingerprint, 'Wallet belongs to another catalog. Restore the original config.');
  function update(changes) {
    const next = structuredClone(db);
    changes(next);
    db = commit(next);
  }
  function report(now = Date.now()) {
    const wallet = Object.create(null);
    for (const p of config.products) {
      const count = db.orders.filter(o => o.id === p.id && !o.revoked && (!o.until || o.until > now)).length;
      wallet[p.id] = p.type === 'consumable' ? count * p.amount : count ? (p.amount ?? 1) : 0;
    }
    return { mode:config.mode, wallet, orders:db.orders.length, revoked:db.orders.filter(o => o.revoked).length,
      events:db.events.slice(-30) };
  }
  return {
    report, owner:db.owner,
    // Order tokens never enter the file. A tombstone survives a stale Play callback.
    grant(p, proof, until) {
      const key = hash(proof);
      const old = db.orders.find(o => o.key === key);
      check(!old || (old.id === p.id && !old.revoked), 'Rejected order');
      if (p.type === 'subscription') check(Number.isFinite(until) && until > Date.now());
      else check(until === undefined);
      if (old && (!until || old.until >= until)) return 'restored';
      update(next => {
        if (old) next.orders.find(o => o.key === key).until = until;
        else next.orders.push({ key, id:p.id, until });
        next.events.push({ at:Date.now(), id:p.id, action:old ? 'renewed' : 'granted' });
      });
      return old ? 'renewed' : 'granted';
    },
    revoke(key) {
      const row = db.orders.find(o => o.key === key && !o.revoked);
      if (!row) return false;
      update(next => {
        next.orders.find(o => o.key === key).revoked = true;
        next.events.push({ at:Date.now(), id:row.id, action:'revoked' });
      });
      return true;
    },
    latest(id) { return db.orders.findLast(o => o.id === id && !o.revoked)?.key; },
    find(key) { return db.orders.find(o => o.key === key && !o.revoked)?.id; }
  };
}
