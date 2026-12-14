import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { validate, smoke } from './preflight.mjs'

const sample = JSON.parse(await readFile(new URL('../assets/example.json', import.meta.url), 'utf8'))
const second = { ...sample, appId: 'other', namespace: 'other', stores: { google: 'com.example.other' } }

test('distinct apps can reuse SKUs and share one bundle name across their own platforms', () => {
  validate([sample, second])
})

test('reject cross-app aliases, shared namespaces and repeated product IDs', () => {
  assert.throws(() => validate([sample, { ...second, appId: sample.stores.apple }]), /collision/)
  assert.throws(() => validate([sample, { ...second, stores: { apple: sample.appId } }]), /collision/)
  assert.throws(() => validate([sample, { ...second, namespace: 'ORBIT' }]), /namespace/)
  assert.throws(() => validate([{ ...sample, products: [...sample.products, sample.products[0]] }]), /duplicate/)
})

test('reject unknown fields, unsafe defaults and incomplete mappings without echoing values', () => {
  for (const bad of [{ checkoutEnabled: true }, { checkoutEnabled: undefined }, { stores: {} },
    { products: [] }, { products: [{ id: 'a', type: 'unknown', grant: 'x' }] },
    { products: [{ id: 'a', type: 'subscription' }] }, { token: 'sensitive-example' }]) {
    assert.throws(() => validate([{ ...sample, ...bad }]), e => !e.message.includes('sensitive-example'))
  }
  assert.throws(() => validate([]))
})

test('non-mock health and redirects stop before any write', async t => {
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    if (requests > 1) res.writeHead(302, { Location: '/other' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()
  await assert.rejects(smoke([sample], port), /mock/)
  await assert.rejects(smoke([sample], port), /fetch failed/)
  assert.equal(requests, 2)
  await assert.rejects(smoke([sample], 0), /port/)
  await assert.rejects(smoke([sample], 65536), /port/)
})

test('reject mismatched validation, replay and stored records even when the SKU matches', async t => {
  let change
  let row
  const requests = []
  const server = createServer(async (req, res) => {
    requests.push(decodeURIComponent(req.url))
    const reply = data => res.end(JSON.stringify(data))
    if (req.url === '/health') return reply({ ok: true, mode: 'mock' })
    const sub = !req.url.includes('/purchase/')
    const field = sub ? 'subscription' : 'purchase'
    if (req.method === 'POST') {
      let text = ''
      for await (const chunk of req) text += chunk
      requests.push(text)
      const body = JSON.parse(text)
      if (body.receipt.startsWith('MOCK_NETWORK_ERROR_')) {
        res.statusCode = 503
        return reply({ errorCode: 'PROVIDER_UNAVAILABLE' })
      }
      const stage = row?.userId === body.userId ? 'replay' : 'first'
      row = { ...body, transactionId: 'purchase', originalTransactionId: 'subscription' }
      return reply({ valid: true, [field]: { ...row, ...change[stage] } })
    }
    const empty = req.url.endsWith('-other')
    const stored = { ...row, ...change.saved }
    return reply(sub ? { active: !empty, subscription: empty ? null : stored }
      : { purchases: empty ? [] : [stored] })
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  for (const product of second.products) {
    const run = () => smoke([{ appId: 'private_app', namespace: 'private_ns', checkoutEnabled: false,
      stores: { google: 'private_store' }, products: [{ ...product, id: 'private_sku', grant: 'private_grant' }]
    }], server.address().port)
    change = {}
    await run()
    for (const stage of ['first', 'replay', 'saved']) {
      change = { [stage]: { userId: 'different' } }
      await assert.rejects(run(), /owner/)
      change = { [stage]: { platform: 'apple' } }
      await assert.rejects(run(), /platform/)
    }
    change = { saved: { transactionId: 'different', originalTransactionId: 'different' } }
    await assert.rejects(run(), /transaction ID/)
  }
  assert.ok(requests.every(value => !value.includes('private_')), 'Plan identifier sent to mock')
})
