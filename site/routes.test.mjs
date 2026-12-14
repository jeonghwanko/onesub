import test from 'node:test'
import assert from 'node:assert/strict'
import { route, serveSite } from './routes.mjs'

test('only the three read paths gain aliases and preserve the original query', () => {
  for (const url of ['/health', '/onesub/status?userId=x%2By', '/onesub/purchase/status?userId=1&productId=x']) {
    assert.deepEqual(route('GET', '/api' + url), { upstream: url })
    assert.deepEqual(route('GET', url), { upstream: url })
  }
  for (const url of ['/api/ready', '/api/onesub/admin', '/api/onesub/webhook/apple',
    '/api/onesub/validate', '/api/onesub/status/', '/api/health?debug', '/api/api/health']) {
    assert.deepEqual(route('GET', url), { upstream: url })
  }
  for (const method of ['POST', 'HEAD', 'PUT', 'DELETE']) {
    assert.equal(route(method, '/api/onesub/status').error, 405)
  }
})

test('links resolve to static sections without forwarding query strings', () => {
  const html = route('GET', '/').body.toString()
  for (const section of ['docs', 'setup', 'api']) {
    assert.ok(html.includes('id="' + section + '"'))
    assert.equal(route('GET', '/' + section + '/?x=1').location, '/#' + section)
  }
  assert.equal(route('GET', '/og.png').type, 'image/png')
  assert.equal(route('POST', '/').error, 405)
})

test('HEAD returns headers only and GET status passes through to the existing auth handler', () => {
  const headers = {}
  const response = { setHeader(k, v) { headers[k] = v }, end(body) { assert.equal(body, undefined) } }
  assert.equal(serveSite({ method: 'HEAD', url: '/' }, response, assert.fail), true)
  assert.match(headers['Content-Security-Policy'], /script-src 'sha256-/)
  assert.equal(headers['Content-Length'], route('GET', '/').body.length)
  const request = { method: 'GET', url: '/api/onesub/status?userId=1' }
  assert.equal(serveSite(request, response, assert.fail), false)
  assert.equal(request.url, '/onesub/status?userId=1')
})

test('the integration pitch is static, canonical, and does not add an API alias', () => {
  const url = '/integration'
  const page = route('GET', url)
  assert.equal(route('GET', url + '?source=mail').body, page.body)
  assert.match(page.body.toString(), /href="https:\/\/onesub\.oddbout\.com\/integration"/)
  assert.match(page.body.toString(), /href="#contact"/)
  assert.doesNotMatch(page.body.toString(), /<script|<form/)
  assert.equal(route('GET', url + '/').location, url)
  assert.equal(route('POST', url).error, 405)
  assert.deepEqual(route('GET', '/api/integration'), { upstream: '/api/integration' })
  const headers = {}
  const response = { setHeader(k, v) { headers[k] = v }, end(body) { assert.equal(body, undefined) } }
  assert.equal(serveSite({ method: 'HEAD', url }, response, assert.fail), true)
  assert.equal(headers['Content-Length'], page.body.length)
  assert.match(headers['Content-Security-Policy'], /style-src 'sha256-/)
  assert.doesNotMatch(headers['Content-Security-Policy'], /script-src/)
})
