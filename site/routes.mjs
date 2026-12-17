import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const page = readFileSync(new URL('./index.html', import.meta.url))
const integration = readFileSync(new URL('./integration.html', import.meta.url))
const preview = readFileSync(new URL('./og.png', import.meta.url))
function hash(body, tag) {
  const source = body.toString('utf8').replaceAll('\r\n', '\n')
  const content = source.match(new RegExp('<' + tag + '>([\\s\\S]+?)</' + tag + '>'))?.[1]
  if (!content) throw Error('Missing inline ' + tag)
  return "'sha256-" + createHash('sha256').update(content).digest('base64') + "'"
}
const policy = [
  "default-src 'none'", "img-src 'self' data:", "frame-ancestors 'none'", "base-uri 'none'",
  "form-action 'none'", 'script-src ' + hash(page, 'script'), 'style-src ' + hash(page, 'style')
].join('; ')
const integrationPolicy = [
  "default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'",
  "form-action 'none'", 'style-src ' + hash(integration, 'style')
].join('; ')
const sections = new Map([
  ['/docs', 'docs'], ['/docs/', 'docs'], ['/setup', 'setup'], ['/setup/', 'setup'],
  ['/api', 'api'], ['/api/', 'api']
])

// Call after host, HTTPS and body checks. Only exact GET aliases enter the existing API handler.
export function route(method, url) {
  if (method !== 'GET' && method !== 'HEAD') return { error: 405 }
  const path = url.split('?', 1)[0]
  if (path === '/' || path === '/og.png') {
    return path === '/' ? { body: page, type: 'text/html; charset=utf-8' }
      : { body: preview, type: 'image/png' }
  }
  if (path === '/integration') return { body: integration, type: 'text/html; charset=utf-8', policy: integrationPolicy }
  if (path === '/integration/') return { location: '/integration' }
  if (sections.has(path)) return { location: '/#' + sections.get(path) }
  if (method !== 'GET') return { error: 405 }
  if (url === '/api/health' || path === '/api/onesub/status' || path === '/api/onesub/purchase/status') {
    return { upstream: url.slice(4) }
  }
  return { upstream: url }
}

export function serveSite(req, res, fail) {
  const result = route(req.method, req.url)
  if (result.error) { fail(result.error); return true }
  if (result.upstream) { req.url = result.upstream; return false }
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Content-Security-Policy', result.policy ?? policy)
  res.setHeader('X-Frame-Options', 'DENY')
  if (result.location) {
    res.statusCode = 302
    res.setHeader('Location', result.location)
    res.end()
  } else {
    res.setHeader('Content-Type', result.type)
    res.setHeader('Content-Length', result.body.length)
    res.end(req.method === 'HEAD' ? undefined : result.body)
  }
  return true
}
