import { createPrivateKey, sign } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { check, validate } from './ledger.mjs';
import { confirmPackage } from './play.mjs';

const endpoint = 'https://oauth2.googleapis.com/token';
const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');

// The only permitted audience is Google. Never follow token_uri, redirects or credential sources.
export async function accessToken(path, send = fetch) {
  check(typeof path === 'string' && isAbsolute(path),'Specify --key with an absolute service account JSON path');
  let email, key;
  try {
    const fd = openSync(path,'r');
    let data;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 32768) throw new Error();
      const bytes = Buffer.alloc(stat.size);
      try {
        if (readSync(fd,bytes,0,bytes.length,0) !== bytes.length) throw new Error();
        data = JSON.parse(bytes.toString());
      } finally { bytes.fill(0); }
    } finally { closeSync(fd); }
    if (data.type !== 'service_account' || data.token_uri !== endpoint ||
        typeof data.client_email !== 'string' || !/^[a-z0-9.-]+@[a-z0-9.-]+\.gserviceaccount\.com$/.test(data.client_email)) {
      throw new Error();
    }
    email = data.client_email;
    if (typeof data.private_key !== 'string' || !data.private_key.startsWith('-----BEGIN PRIVATE KEY-----')) throw new Error();
    key = createPrivateKey(data.private_key);
    if (key.asymmetricKeyType !== 'rsa') throw new Error();
  } catch { throw new Error('Cannot read Google service account JSON. Check the path and key type.'); }
  const iat = Math.floor(Date.now()/1000);
  const input = encode({alg:'RS256',typ:'JWT'}) + '.' + encode({
    iss:email, aud:endpoint, scope:'https://www.googleapis.com/auth/androidpublisher',iat,exp:iat+3600
  });
  const assertion = input + '.' + sign('sha256',Buffer.from(input),key).toString('base64url');
  const response = await send(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
    body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion})});
  check(response.ok,'Google rejected the service account. Check the key and computer clock.');
  const {access_token:token,expires_in:lifetime} = await response.json();
  check(typeof token === 'string' && token.length > 0 && Number.isInteger(lifetime) && lifetime >= 3300,
    'Invalid or short-lived OAuth response');
  return token;
}

export function parseSetup(args) {
  const result = {key:process.env.GOOGLE_APPLICATION_CREDENTIALS, package:process.env.ONESUB_QA_PLAY_PACKAGE};
  const seen = new Set();
  for (let i=0;i<args.length;i++) {
    const flag = args[i];
    check(!seen.has(flag),'Repeated qa play option');
    seen.add(flag);
    if (flag === '--license-tester' || flag === '--offline' || flag === '--check') result[flag.slice(2)] = true;
    else {
      check(['--key','--package'].includes(flag) && args[i+1] && !args[i+1].startsWith('-'),
        'Use qa play --package org.example.app.qa --key /absolute/path.json');
      result[flag.slice(2)] = args[++i];
    }
  }
  check(!(result.check && result['license-tester']),'Use --check or --license-tester separately');
  confirmPackage({applicationId:result.package},result.package);
  check(result.package.length <= 150,'QA package name is too long');
  return result;
}

export async function discover(pkg, token, send = fetch) {
  confirmPackage({applicationId:pkg},pkg);
  const base = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' + encodeURIComponent(pkg) + '/';
  async function read(suffix) {
    const r = await send(base + suffix,{headers:{authorization:'Bearer ' + token},
      redirect:'error',signal:AbortSignal.timeout(12000)});
    check(r.ok,'Google Play HTTP ' + r.status + ' for ' + suffix.split('?')[0] +
      '. Check the QA package, Android Publisher API and app-scoped catalog and order access.');
    return r.json();
  }
  const items = [];
  for (const kind of ['oneTimeProducts','subscriptions']) {
    let page;
    for (let n=0;n<20;n++) {
      const data = await read(kind + (page ? '?pageToken=' + encodeURIComponent(page) : ''));
      for (const row of data[kind] ?? []) {
        check(!row.packageName || row.packageName === pkg,'Wrong package in catalog');
        const plans = kind === 'subscriptions';
        const active = (plans ? row.basePlans : row.purchaseOptions)?.filter(p => p.state === 'ACTIVE') ?? [];
        if (!active.length) continue;
        const item = {id:row.productId,plans:plans ? active.map(p=>p.basePlanId) : []};
        validate({applicationId:pkg,mode:'play',products:[plans ?
          {id:item.id,type:'subscription',basePlan:item.plans[0]} : {id:item.id,type:'consumable',amount:1}]});
        if (plans) check(item.plans.every(id => typeof id === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(id)));
        items.push(item);
      }
      page = data.nextPageToken;
      if (!page) break;
    }
    check(!page,'Too many QA catalog pages');
  }
  check(items.length && new Set(items.map(p=>p.id)).size === items.length,'No active products or duplicate IDs');
  await read('purchases/voidedpurchases?type=1&maxResults=1');
  return items;
}

export async function profile(pkg, items, existing, ask) {
  if (existing) {
    validate(existing);
    confirmPackage(existing,pkg);
    check(existing.mode === 'play','Choose a new directory for Play. Existing profile is not Play.');
    for (const product of existing.products) {
      const live = items.find(i=>i.id === product.id);
      check(live && (product.type === 'subscription' ? live.plans.includes(product.basePlan) : !live.plans.length),
        'Missing or inactive QA item or plan: ' + product.id);
    }
    return existing;
  }
  const products = [];
  for (const {id,plans} of items) {
    if (plans.length) {
      const basePlan = plans.length === 1 ? plans[0] : await ask(id+' base plan ('+plans.join(', ')+') or skip: ');
      if (basePlan === 'skip') continue;
      check(plans.includes(basePlan),'Select an active base plan');
      products.push({id,type:'subscription',basePlan});
    } else {
      const value = await ask(id+' grant (consumable 150, durable 4, or skip): ');
      if (value === 'skip') continue;
      const match = /^(consumable|durable) ([1-9][0-9]{0,6})$/.exec(value);
      check(match,'Enter consumable or durable followed by a positive amount');
      products.push({id,type:match[1] === 'durable'?'non_consumable':'consumable',amount:Number(match[2])});
    }
  }
  return validate({applicationId:pkg,mode:'play',products});
}
