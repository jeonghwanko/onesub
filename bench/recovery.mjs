// Run only on dedicated, disposable databases. The two phases straddle a DB restart.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { GoogleAcknowledgements } from '@onesub/server';
import { connect } from './stores.mjs';

const [, , phase, run, only] = process.argv;
assert(!only || ['postgres', 'redis'].includes(only), 'Expected postgres or redis');
assert(['prepare', 'verify'].includes(phase) && run, 'Specify prepare|verify and a unique run ID');
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const packageName = 'com.onesub.bench';
const google = { packageName, serviceAccountKey: JSON.stringify({
  private_key: privateKey, client_email: 'test@example.invalid',
}) };

for (const backend of only ? [only] : ['postgres', 'redis']) {
  const { subs, purchases, close } = await connect(backend);
  const box = purchases.googleOutbox;
  const id = run + '-' + backend;
  const purchase = {
    transactionId: id, platform: 'google', type: 'consumable', productId: 'coins',
    quantity: 1, purchasedAt: new Date().toISOString(), userId: id,
  };
  try {
    if (phase === 'prepare') {
      await subs.initSchema?.();
      await purchases.initSchema?.();
      assert.equal(await purchases.getPurchaseByTransactionId(id), null);
      const job = { operation: 'consume', packageName, receipt: id, productId: 'coins', created: Date.now() };
      await purchases.savePurchase(purchase, { job });
      const claims = await Promise.all(Array.from({ length: 16 }, () => box.lease()));
      assert.deepEqual(claims.filter(Boolean).map(c => c.payload), [job]);
      // Exit without completing the lease. Leave another job ready for pickup.
      await subs.save({
        originalTransactionId: id, userId: id, productId: 'pro', platform: 'google',
        status: 'active', purchasedAt: purchase.purchasedAt, willRenew: true,
        expiresAt: '2099-01-01T00:00:00.000Z',
      }, { ...job, operation: 'subscription', productId: 'pro' });
      console.log(backend, 'one lease among 16, one pending', new Date().toISOString());
      continue;
    }
    assert.equal((await purchases.getPurchaseByTransactionId(id))?.userId, id);
    assert.equal((await subs.getByTransactionId(id))?.status, 'active');
    let duplicate = false;
    await purchases.savePurchase(purchase, { onDuplicate: () => { duplicate = true; } });
    assert(duplicate);
    const calls = [];
    // All HTTP here is synthetic. Never send tokens or contact a live provider.
    globalThis.fetch = async url => {
      const { hostname, pathname } = new URL(url);
      if (hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'local', expires_in: 3600 });
      assert.equal(hostname, 'androidpublisher.googleapis.com');
      assert(pathname.includes('/tokens/' + id + ':'));
      calls.push(pathname.split(':').pop());
      return new Response(null, { status: 204 });
    };
    const worker = new GoogleAcknowledgements();
    const start = Date.now();
    worker.start({ google, database: { url: '' } }, box, subs.googleOutbox);
    try {
      while (calls.length < 2 && Date.now() - start < 135000) await wait(200);
    } finally {
      await worker.close();
    }
    assert.deepEqual(calls.sort(), ['acknowledge', 'consume']);
    assert.equal(await box.lease(), undefined);
    assert.equal((await purchases.getPurchasesByUserId(id)).length, 1);
    console.log(backend, 'recovered both jobs, replay detected, one purchase', Date.now() - start, 'ms');
  } finally {
    await close();
  }
}
