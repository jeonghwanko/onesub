import { createServer } from 'node:http';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { check, hash } from './ledger.mjs';

function equal(a,b) {
  if (typeof a !== 'string') return false;
  const bytes = Buffer.from(a);
  return bytes.length === Buffer.byteLength(b) && timingSafeEqual(bytes,Buffer.from(b));
}

export function bridge(config, ledger, provider, now = Date.now) {
  const code = String(randomInt(1_000_000_000,10_000_000_000));
  const session = randomBytes(32).toString('hex');
  const fingerprint = hash(JSON.stringify(config));
  const started = now();
  const serverMode = config.mode === 'server';
  const wallet = async () => serverMode ? provider.wallet() : ledger.report().wallet;
  let attempts = 0;
  let paired = false;
  let queue = Promise.resolve();

  async function handle({action,id,proof,hash:build}, auth) {
    check(build === fingerprint && now() - started < 3300000);
    if (action === 'pair') {
      check(!paired && now() - started < 300000 && ++attempts <= 5 && equal(proof,code));
      const balances = await wallet();
      paired = true;
      return { ...config, session, owner:serverMode ? provider.owner : ledger.owner, wallet:balances };
    }
    check(paired && equal(auth,'Bearer ' + session));
    if (action === 'sync') {
      if (config.mode === 'play') await provider.sync();
      return { wallet:await wallet(), status:'synced' };
    }
    const item = config.products.find(p => p.id === id);
    check(item);
    if (action === 'ready') {
      check(config.mode !== 'mock' && now() - started < 3180000);
      if (serverMode) await provider.wallet();
      else await provider.sync();
      return { ready:true, wallet:await wallet() };
    }
    if (action === 'revoke') {
      check(config.mode === 'mock');
      const changed = ledger.revoke(ledger.latest(id));
      return { wallet:await wallet(), status:changed ? 'revoked' : 'no order' };
    }
    check(action === 'buy' && typeof proof === 'string' && proof.length > 0 && proof.length <= 4096);
    let status;
    if (serverMode) {
      await provider.grant(item,proof);
      status = 'recorded';
    } else {
      const result = config.mode === 'play' ? await provider.lookup(item,proof) :
        { until:item.type === 'subscription' ? now() + 300000 : undefined };
      if (result.revoked) {
        ledger.revoke(hash(proof));
        return { wallet:await wallet(), status:'revoked' };
      }
      status = ledger.grant(item,proof,result.until);
    }
    return { wallet:await wallet(), recorded:true, status };
  }

  const server = createServer({ requestTimeout:10000, headersTimeout:5000 }, async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Type','application/json');
    try {
      check(req.method === 'POST' && req.url === '/qa' && !req.headers.origin &&
        req.headers['content-type'] === 'application/json');
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        check(size <= 16384);
        chunks.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(chunks).toString());
      const job = queue.then(() => handle(data,req.headers.authorization));
      queue = job.catch(() => {});
      res.end(JSON.stringify(await job));
    } catch {
      res.writeHead(403);
      res.end('{}');
    }
  });
  server.maxConnections = 8;
  return {server,code};
}
