import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';

// Test the JS that actually ships with the CLI. Android is built separately.
const base = '../../templates/billing-lab/';
const { validate, openLedger, hash } = await import(base + 'ledger.mjs');
const { bridge } = await import(base + 'bridge.mjs');
const { verify, play, remote } = await import(base + 'play.mjs');
const { accessToken, discover, parseSetup, profile } = await import(base + 'setup.mjs');
const config = {
  applicationId:'org.example.fixture.qa',mode:'mock',
  products:[
    {id:'energy',type:'consumable',amount:150},
    {id:'storage',type:'non_consumable',amount:4},
    {id:'premium',type:'subscription',basePlan:'monthly'},
  ],
};
const [energy,storage,sub] = config.products;
const folders: string[] = [];
function file() {
  const dir = mkdtempSync(join(tmpdir(),'onesub-lab-'));
  folders.push(dir);
  return join(dir,'wallet.json');
}
afterEach(() => {
  for (const path of folders.splice(0)) rmSync(path,{recursive:true,force:true});
});

describe('Billing Lab', () => {
  it('only signs for the fixed OAuth audience and never sends the private key', async () => {
    const path = file();
    const key = generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
    const data = {type:'service_account',client_email:'lab@example.iam.gserviceaccount.com',
      private_key:key,token_uri:'https://oauth2.googleapis.com/token'};
    writeFileSync(path,JSON.stringify(data));
    let calls = 0;
    const send = async (url:string, options:RequestInit) => {
      calls++;
      expect(url).toBe(data.token_uri);
      expect(options.redirect).toBe('error');
      expect(String(options.body)).not.toContain('PRIVATE');
      const jwt = (options.body as URLSearchParams).get('assertion')!;
      const claims = JSON.parse(Buffer.from(jwt.split('.')[1],'base64url').toString());
      expect(claims.aud).toBe(url);
      expect(claims.scope).toBe('https://www.googleapis.com/auth/androidpublisher');
      return Response.json({access_token:crypto.randomUUID(),expires_in:3600});
    };
    expect(await accessToken(path,send)).toBeTruthy();
    writeFileSync(path,JSON.stringify({...data,token_uri:'https://example.invalid'}));
    await expect(accessToken(path,send)).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it('checks all catalog pages, asks for grant semantics and preserves an existing profile', async () => {
    const pkg = config.applicationId;
    const paths:string[] = [];
    const items = await discover(pkg,crypto.randomUUID(),async (url:string) => {
      const path = url.split('/').at(-1)!;
      paths.push(path);
      const product = (productId:string,state:string) => ({productId,purchaseOptions:[{state}]});
      if (path === 'oneTimeProducts') return Response.json({
        oneTimeProducts:[product('inactive','INACTIVE'),product('energy','ACTIVE')],nextPageToken:'page2'});
      if (path.includes('pageToken')) return Response.json({oneTimeProducts:[product('storage','ACTIVE')]});
      if (path === 'subscriptions') return Response.json({subscriptions:[
        {productId:'premium',basePlans:[{state:'ACTIVE',basePlanId:'monthly'}]}]});
      return Response.json({});
    });
    expect(paths).toContain('voidedpurchases?type=1&maxResults=1');
    const answers = ['consumable 150','durable 4'];
    const generated = await profile(pkg,items,null,()=>answers.shift());
    expect(generated).toEqual({...config,mode:'play'});
    expect(await profile(pkg,items,generated)).toBe(generated);
    await expect(profile(pkg,items.slice(1),generated)).rejects.toThrow();
    await expect(profile(pkg,items,config)).rejects.toThrow();
    await expect(discover(pkg,'',async()=>new Response('',{status:403}))).rejects.toThrow(/403/);
    expect(()=>parseSetup(['--package','com.example.live'])).toThrow();
    expect(()=>parseSetup(['--package',pkg,'--license-tester','--check'])).toThrow();
  });
  it('validates the shipped profile and rejects production, injected build args and ambiguous grants', () => {
    const example = JSON.parse(readFileSync(new URL('../../templates/billing-lab/example.json',import.meta.url),'utf8'));
    expect(validate(example).mode).toBe('mock');
    expect(validate(config)).toEqual(config);
    for (const override of [{applicationId:'com.example.app'}, {applicationId:'x.y.qa --init-script'},
      {mode:'live'}, {url:'https://example.org'}, {products:[energy,energy]},
      {products:[{...storage,amount:-1}]}, {products:[{...sub,basePlan:''}]}]) {
      expect(() => validate({...config,...override})).toThrow();
    }
  });

  it('persists per-order revocations without storing receipts or double granting after restart', () => {
    const path = file();
    const a = openLedger(path,config);
    const first = crypto.randomUUID();
    a.grant(energy,first);
    a.grant(energy,'other');
    const b = openLedger(path,config);
    expect(b.owner).toBe(a.owner);
    expect(b.grant(energy,first)).toBe('restored');
    expect(() => b.grant(storage,first)).toThrow();
    expect(b.revoke(hash(first))).toBe(true);
    expect(b.revoke(hash(first))).toBe(false);
    expect(() => b.grant(energy,first)).toThrow();
    b.grant(storage,'one');
    b.grant(storage,'two');
    b.grant(sub,'plan',Date.now()+5000);
    expect(b.report().wallet).toEqual({energy:150,storage:4,premium:1});
    expect(b.report(Date.now()+6000).wallet.premium).toBe(0);
    expect(readFileSync(path,'utf8')).not.toContain(first);
    expect(() => openLedger(path,{...config,mode:'play'})).toThrow();
  });

  it('requires a test order bound to the intended customer, SKU and quantity', () => {
    const data = { testPurchaseContext:{}, obfuscatedExternalAccountId:'owner',
      productLineItem:[{productId:energy.id}], purchaseStateContext:{purchaseState:'PURCHASED'} };
    expect(verify(energy,data,'owner')).toEqual({});
    for (const change of [{testPurchaseContext:undefined},{obfuscatedExternalAccountId:'other'},
      {purchaseStateContext:{purchaseState:'PENDING'}}, {productLineItem:[{productId:storage.id}]},
      {productLineItem:[{productId:energy.id,productOfferDetails:{quantity:2}}]}]) {
      expect(() => verify(energy,{...data,...change},'owner')).toThrow();
    }
  });

  it('follows void pages and checks the latest subscription before reversing a renewal', async () => {
    const ledger = openLedger(file(),config);
    ledger.grant(energy,'order');
    ledger.grant(sub,'plan',Date.now()+60000);
    let active = true;
    expect(() => play(config,ledger,crypto.randomUUID(),'org.example.other.qa')).toThrow();
    expect(() => play(config,ledger,crypto.randomUUID(),undefined)).toThrow();
    const provider = play(config,ledger,crypto.randomUUID(),'org.example.fixture.qa',async (url:string) => {
      expect(url.startsWith('https://androidpublisher.googleapis.com/androidpublisher/v3/applications/org.example.fixture.qa/purchases/')).toBe(true);
      if (url.includes('subscriptionsv2')) return {
        testPurchase:{}, externalAccountIdentifiers:{obfuscatedExternalAccountId:ledger.owner},
        subscriptionState:active?'SUBSCRIPTION_STATE_ACTIVE':'SUBSCRIPTION_STATE_EXPIRED',
        lineItems:[{productId:sub.id,offerDetails:{basePlanId:sub.basePlan},expiryTime:new Date(Date.now()+60000).toISOString()}]
      };
      return url.includes('token=next') ? {voidedPurchases:[{purchaseToken:'plan'}]} :
        {voidedPurchases:[{purchaseToken:'order'}],tokenPagination:{nextPageToken:'next'}};
    });
    await provider.sync();
    expect(ledger.report().wallet).toEqual({energy:0,storage:0,premium:1});
    active = false;
    await provider.sync();
    expect(ledger.report().revoked).toBe(2);
  });

  it('rejects live hosts, missing sandbox flags, mismatched accounts and revoked acknowledgements', async () => {
    const env = { ONESUB_QA_URL:'https://example.invalid/qa/v1/play/', ONESUB_QA_SESSION:crypto.randomUUID() };
    await expect(remote({...env,ONESUB_QA_URL:'https://example.invalid/v1/play/'})).rejects.toThrow();
    const reply = {sandbox:true,customer:crypto.randomUUID(),assets:{coins:7},recorded:true,revoked:false,productId:energy.id};
    const adapter = await remote(env,async () => reply);
    expect(await adapter.wallet()).toEqual({coins:7});
    await adapter.grant(energy,'test');
    reply.revoked = true;
    await expect(adapter.grant(energy,'test')).rejects.toThrow();
    reply.sandbox = false;
    await expect(adapter.wallet()).rejects.toThrow();
    reply.sandbox = true;
    reply.customer = crypto.randomUUID();
    await expect(adapter.wallet()).rejects.toThrow();
  });

  it('pairs once, isolates the build, serializes retries and expires the session', async () => {
    let now = Date.now();
    const ledger = openLedger(file(),config);
    const {server,code} = bridge(config,ledger,null,()=>now);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    try {
      const url = 'http://127.0.0.1:' + server.address().port + '/qa';
      const post = (action:string,proof:string,session='',build=hash(JSON.stringify(config))) =>
        fetch(url,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+session},
          body:JSON.stringify({action,id:energy.id,proof,hash:build})});
      expect((await post('buy','x')).status).toBe(403);
      expect((await post('pair',code,'','wrong')).status).toBe(403);
      const {session} = await (await post('pair',code)).json() as {session:string};
      expect((await post('pair',code)).status).toBe(403);
      const replies = await Promise.all([post('buy','x',session),post('buy','x',session)]);
      expect(replies.every(r=>r.ok)).toBe(true);
      expect(ledger.report().wallet.energy).toBe(150);
      expect((await post('revoke','',session)).ok).toBe(true);
      expect(ledger.report().wallet.energy).toBe(0);
      now += 3300001;
      expect((await post('sync','',session)).status).toBe(403);
    } finally { server.close(); server.closeAllConnections(); }
  });
});
