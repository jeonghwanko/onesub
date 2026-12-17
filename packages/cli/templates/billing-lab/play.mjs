import { check, hash } from './ledger.mjs';

async function request(url, bearer, body) {
  const response = await fetch(url, {
    redirect:'error', signal:AbortSignal.timeout(10000),
    headers:{ authorization:'Bearer ' + bearer, 'content-type':'application/json' },
    method:body ? 'POST' : 'GET', body:body && JSON.stringify(body)
  });
  check(response.ok, 'QA provider refused the request');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 1024 * 1024) { await reader.cancel(); throw new Error('Oversized response'); }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export function verify(item, data, owner) {
  if (item.type === 'subscription') {
    const line = data.lineItems?.[0];
    check(data.testPurchase != null && typeof data.testPurchase === 'object' &&
      data.externalAccountIdentifiers?.obfuscatedExternalAccountId === owner &&
      data.lineItems.length === 1 && line.productId === item.id &&
      line.offerDetails?.basePlanId === item.basePlan && !line.offerDetails.offerId);
    if (data.subscriptionState === 'SUBSCRIPTION_STATE_EXPIRED') return { revoked:true };
    check(['SUBSCRIPTION_STATE_ACTIVE','SUBSCRIPTION_STATE_CANCELED',
      'SUBSCRIPTION_STATE_IN_GRACE_PERIOD'].includes(data.subscriptionState));
    const until = Date.parse(line.expiryTime);
    check(until > Date.now());
    return { until };
  }
  const line = data.productLineItem?.[0];
  check(data.testPurchaseContext != null && typeof data.testPurchaseContext === 'object' &&
    data.obfuscatedExternalAccountId === owner && data.productLineItem.length === 1 &&
    line.productId === item.id && (line.productOfferDetails?.quantity ?? 1) === 1);
  if (data.purchaseStateContext?.purchaseState === 'CANCELLED') return { revoked:true };
  check(data.purchaseStateContext?.purchaseState === 'PURCHASED');
  return {};
}

// A downloaded catalog cannot select the package queried with the operator's credentials.
export function confirmPackage(config, approved) {
  check(typeof approved === 'string' && /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+\.qa$/.test(approved)
    && approved === config.applicationId, 'Set ONESUB_QA_PLAY_PACKAGE to the independently verified QA package');
}

export function play(config, ledger, access, approved, get = request) {
  confirmPackage(config, approved);
  check(access, 'Set ONESUB_QA_PLAY_TOKEN to a short-lived Android Publisher access token');
  const base = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' +
    encodeURIComponent(approved) + '/purchases/';
  async function lookup(item, proof) {
    check(typeof proof === 'string' && proof.length > 0 && proof.length <= 4096 && !/^\.+$/.test(proof));
    const path = item.type === 'subscription' ? 'subscriptionsv2' : 'productsv2';
    return verify(item, await get(base + path + '/tokens/' + encodeURIComponent(proof), access), ledger.owner);
  }
  async function sync() {
    let token;
    for (let n = 0; n < 20; n++) {
      const query = new URLSearchParams({ type:'1', maxResults:'100' });
      if (token) query.set('token',token);
      const page = await get(base + 'voidedpurchases?' + query,access);
      for (const row of page.voidedPurchases ?? []) {
        if (!row.purchaseToken) continue;
        const key = hash(row.purchaseToken);
        const item = config.products.find(p => p.id === ledger.find(key));
        if (!item) continue;
        // Renewals can share a token. An old void alone cannot cancel an active plan.
        if (item.type !== 'subscription' || (await lookup(item,row.purchaseToken)).revoked) ledger.revoke(key);
      }
      token = page.tokenPagination?.nextPageToken;
      if (!token) return;
    }
    throw new Error('Incomplete refund scan');
  }
  return { lookup, sync };
}

// Operators opt in with an HTTPS QA adapter. Never infer its URL from a downloaded catalog.
export async function remote(env, send = request) {
  const origin = new URL(env.ONESUB_QA_URL);
  const auth = env.ONESUB_QA_SESSION;
  check(auth && origin.protocol === 'https:' && !origin.username && !origin.password &&
    !origin.search && !origin.hash && /(?:\/qa|_qa)\/v1\/play\/$/.test(origin.pathname));
  const call = (name, body) => send(new URL(name,origin),auth,body);
  const first = await call('session',{});
  const owner = first.customer;
  check(first.sandbox === true && typeof owner === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(owner));
  async function scoped(name,body) {
    const data = await call(name,body);
    check(data.sandbox === true && data.customer === owner);
    return data;
  }
  return {
    owner,
    async wallet() {
      const data = await scoped('economy');
      const raw = data.wallet ?? data.balances ?? data.assets;
      check(raw && typeof raw === 'object' && !Array.isArray(raw));
      return Object.fromEntries(Object.entries({ ...raw, ...(typeof data.adFree === 'boolean' ? { adFree:data.adFree } : {}) }).filter(([key,value]) =>
        /^[a-zA-Z0-9_.:-]{1,80}$/.test(key) && (Number.isSafeInteger(value) || typeof value === 'boolean')));
    },
    async grant(item,receipt) {
      const data = await scoped('test',{platform:'google',productId:item.id,receipt});
      check(data.recorded === true && data.productId === item.id && data.revoked === false && !data.pending);
    }
  };
}
