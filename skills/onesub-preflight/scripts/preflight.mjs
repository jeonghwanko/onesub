import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { strict as assert } from 'node:assert'
import { pathToFileURL } from 'node:url'

const types = ['subscription', 'non_consumable', 'consumable']
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const id = v => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(v)

function fields(value, allowed, where) {
  assert(object(value), where + ' must be an object')
  assert(Object.keys(value).every(k => allowed.includes(k)), where + ' has unexpected fields')
}

// Use indices in errors so even an accidental secret in a manifest stays out of logs.
export function validate(plans) {
  assert(plans.length, 'Provide at least one JSON plan')
  const aliases = new Map()
  const namespaces = new Set()
  for (const [i, plan] of plans.entries()) {
    const at = 'Plan ' + (i + 1)
    fields(plan, ['appId', 'namespace', 'stores', 'checkoutEnabled', 'products'], at)
    assert(plan.checkoutEnabled === false, at + ' requires checkoutEnabled=false')
    assert(id(plan.namespace) && plan.namespace.length <= 48, at + ' invalid namespace')
    const ns = plan.namespace.toLowerCase()
    assert(!namespaces.has(ns), at + ' duplicate namespace')
    namespaces.add(ns)
    fields(plan.stores, ['apple', 'google'], at + ' stores')
    assert(Object.keys(plan.stores).length, at + ' missing store')
    for (const alias of [plan.appId, ...Object.values(plan.stores)]) {
      assert(id(alias), at + ' invalid appId or store ID')
      const key = alias.toLowerCase()
      assert(!aliases.has(key) || aliases.get(key) === i, at + ' app or store alias collision')
      aliases.set(key, i)
    }
    assert(Array.isArray(plan.products) && plan.products.length, at + ' missing products')
    const products = new Set()
    for (const [j, p] of plan.products.entries()) {
      const row = at + ' product ' + (j + 1)
      fields(p, ['id', 'type', 'grant'], row)
      assert(id(p.id) && id(p.grant), row + ' invalid id or grant')
      assert(types.includes(p.type), row + ' unknown type')
      const key = p.id.toLowerCase()
      assert(!products.has(key), row + ' duplicate product')
      products.add(key)
    }
  }
}

export async function smoke(plans, port) {
  validate(plans)
  assert(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Invalid mock port')
  const base = 'http://127.0.0.1:' + port
  async function call(path, body, expected = 200) {
    const res = await fetch(base + path, {
      redirect: 'error', signal: AbortSignal.timeout(5000),
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body) })
    })
    assert(res.status === expected, path.split('?')[0] + ' HTTP ' + res.status)
    return res.json().catch(() => { throw Error('Mock returned invalid JSON') })
  }
  const health = await call('/health')
  assert(health?.ok === true && health.mode === 'mock', 'Expected mock mode from a fresh onesub dev server')
  const run = randomUUID()
  for (const [i, plan] of plans.entries()) {
    for (const platform of ['apple', 'google']) {
      if (!Object.hasOwn(plan.stores, platform)) continue
      for (const [j, product] of plan.products.entries()) {
        // Plan values select cases offline. Never send app identifiers to the listener.
        const userId = 'mock' + i + ':' + run + '-' + platform + '-' + j
        const productId = 'mock_product_' + i + '_' + j
        const sub = product.type === 'subscription'
        const prefix = sub ? '/onesub' : '/onesub/purchase'
        const body = { platform, productId, userId, receipt: 'MOCK_VALID_' + userId }
        if (!sub) body.type = product.type === 'consumable' ? 'consumable' : 'non_consumable'
        const status = user => call(prefix + '/status?userId=' + encodeURIComponent(user))
        const first = await call(prefix + '/validate', body)
        const replay = await call(prefix + '/validate', body)
        const saved = await status(userId)
        const failed = await call(prefix + '/validate', {
          ...body, userId: userId + '-other', receipt: 'MOCK_NETWORK_ERROR_' + userId
        }, 503)
        assert(failed.errorCode === 'PROVIDER_UNAVAILABLE', 'Unexpected outage response')
        const other = await status(userId + '-other')
        assert(first.valid === true && replay.valid === true, 'Purchase or replay rejected')
        if (sub) {
          assert(saved.active === true, 'Inactive mock subscription')
          assert(other.active === false && other.subscription === null, 'Unexpected subscription')
        } else {
          assert(Array.isArray(saved.purchases) && saved.purchases.length === 1, 'Unexpected purchase history')
          assert(Array.isArray(other.purchases) && other.purchases.length === 0, 'Unexpected purchase')
        }
        const field = sub ? 'subscription' : 'purchase'
        const key = sub ? 'originalTransactionId' : 'transactionId'
        const transaction = first[field]?.[key]
        assert(typeof transaction === 'string' && transaction.trim(), 'Missing transaction ID')
        // Apple mock subscriptions always use a synthetic SKU.
        const sku = sub && platform === 'apple' ? 'mock_subscription' : productId
        for (const row of [first[field], replay[field], sub ? saved.subscription : saved.purchases[0]]) {
          assert(row?.userId === userId && row.platform === platform, 'Wrong owner or platform')
          assert(row[key] === transaction, 'Unstable transaction ID')
          assert(row.productId === sku && (sub || row.type === product.type), 'Wrong product')
        }
        console.log('PASS mock plan', i + 1, platform, 'product', j + 1)
      }
    }
  }
}

async function main(args) {
  const mock = args[0] === '--mock-port'
  const port = mock ? Number(args[1]) : undefined
  const files = mock ? args.slice(2) : args
  const plans = []
  for (const file of files) {
    try {
      plans.push(JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')))
    } catch {
      throw Error('Cannot read JSON plan ' + (plans.length + 1))
    }
  }
  validate(plans)
  console.log('PASS plan checks:', plans.length, 'plan(s)')
  if (plans.length === 1) console.log('NOT RUN: cross-app collision checks')
  if (mock) await smoke(plans, port)
  else console.log('NOT RUN: mock HTTP')
  console.log('NOT RUN: host authorization, sandbox, production. No release approval.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(err => {
    console.error('BLOCKED:', err.message)
    process.exitCode = 1
  })
}
