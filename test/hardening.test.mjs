import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { DEFAULT_CONFIG, applyManualModeToConfig, normalizeManualMode, validateConfig } from '../src/config.mjs'
import { startHttpServer } from '../src/http.mjs'
import { validateDomain } from '../src/util.mjs'

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} }

function rawRequest(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

test('validateDomain принимает hostname/IP и отклоняет мусор', () => {
  assert.equal(validateDomain(' Example.COM '), 'example.com')
  assert.equal(validateDomain('sub.example.com'), 'sub.example.com')
  assert.equal(validateDomain('192.168.1.10'), '192.168.1.10')
  assert.equal(validateDomain('::1'), '::1')
  for (const bad of ['', '   ', 'http://example.com', 'exa mple.com', 'a/b', 'bad..domain', '-bad.com', 'x'.repeat(254)]) {
    assert.throws(() => validateDomain(bad), undefined, `ожидалось отклонение: ${JSON.stringify(bad)}`)
  }
})

test('applyManualModeToConfig переносит домен между списками', () => {
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.bypassDomains = ['example.com', 'other.com']
  cfg.directDomains = ['example.com']
  const applied = applyManualModeToConfig(cfg, 'Example.com', 'BYPASS')
  assert.deepEqual(applied, { domain: 'example.com', mode: 'bypass' })
  assert.deepEqual(cfg.bypassDomains, ['other.com', 'example.com'])
  assert.deepEqual(cfg.directDomains, [])
  assert.deepEqual(cfg.antizapretDomains, [])
  assert.throws(() => normalizeManualMode('proxy'))
  assert.throws(() => applyManualModeToConfig(cfg, 'bad domain', 'auto'))
})

test('validateConfig отклоняет byedpi:null и нестроковые args', () => {
  const nullByedpi = structuredClone(DEFAULT_CONFIG)
  nullByedpi.byedpi = null
  assert.throws(() => validateConfig(nullByedpi), /byedpi/i)
  const badArgs = structuredClone(DEFAULT_CONFIG)
  badArgs.strategies = [{ name: 'bad', args: [1, 2] }]
  assert.throws(() => validateConfig(badArgs))
})

test('HTTP API проверяет Origin, Host, Content-Type, JSON-объект и лимит тела', async (t) => {
  const calls = []
  const router = {
    getStatus: () => ({ ok: true }),
    async setManualMode(domain, mode) {
      calls.push([domain, mode])
      return { domain, mode }
    },
    recheck: () => ({ cleared: 0 }),
  }
  const server = await startHttpServer({
    router,
    config: { httpListen: '127.0.0.1:0', antizapret: {} },
    logger: quietLogger,
    applyStrategy: async () => ({ ok: true }),
  })
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  }))
  const port = server.address().port

  const evilOrigin = await rawRequest(port, {
    method: 'POST', path: '/mode',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ domain: 'example.com', mode: 'direct' }),
  })
  assert.equal(evilOrigin.status, 403)
  assert.equal(calls.length, 0)

  const plain = await rawRequest(port, {
    method: 'POST', path: '/mode',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ domain: 'example.com', mode: 'direct' }),
  })
  assert.equal(plain.status, 415)
  assert.equal(calls.length, 0)

  const nullBody = await rawRequest(port, {
    method: 'POST', path: '/recheck',
    headers: { 'Content-Type': 'application/json' },
    body: 'null',
  })
  assert.equal(nullBody.status, 400)

  const bigBody = JSON.stringify({ domain: 'example.com', pad: 'x'.repeat(70000) })
  const big = await rawRequest(port, {
    method: 'POST', path: '/recheck',
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(bigBody)) },
    body: bigBody,
  })
  assert.equal(big.status, 413)

  const evilHost = await rawRequest(port, { path: '/status', headers: { Host: 'evil.example' } })
  assert.equal(evilHost.status, 403)

  const ok = await rawRequest(port, {
    method: 'POST', path: '/mode',
    headers: { 'Content-Type': 'application/json; charset=utf-8', Origin: 'chrome-extension://abcdef' },
    body: JSON.stringify({ domain: 'Example.com', mode: 'direct' }),
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(calls, [['Example.com', 'direct']])

  const status = await rawRequest(port, { path: '/status' })
  assert.equal(status.status, 200)
})
