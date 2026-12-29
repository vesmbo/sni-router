import test from 'node:test'
import assert from 'node:assert/strict'
import { addTargetToAntizapret } from '../src/antizapret-add.mjs'
import { startHttpServer } from '../src/http.mjs'

const quietLogger = { info() {}, warn() {}, error() {}, debug() {}, log() {} }

function closeServer(server) {
  server.closeAllConnections?.()
  return new Promise((resolve) => server.close(() => resolve()))
}

function mockRouter(initialDomains = []) {
  const calls = []
  return {
    calls,
    config: { antizapretDomains: [...initialDomains] },
    async setManualMode(domain, mode) {
      calls.push([domain, mode])
      this.config.antizapretDomains = this.config.antizapretDomains.filter((d) => d !== domain)
      if (mode === 'antizapret' && !this.config.antizapretDomains.includes(domain)) this.config.antizapretDomains.push(domain)
    },
  }
}

function mockStrategyManager() {
  const strategies = [
    { name: 'known-strategy', args: ['--tlsrec', '3+s'] },
    { name: 'other-strategy', args: ['--oob', '1'] },
  ]
  return {
    state: { domains: { 'cdn.example.net': { strategy: 'known-strategy', args: ['--tlsrec', '3+s'] } } },
    running: [
      { strategy: 'known-strategy', host: '127.0.0.1', port: 18100 },
      { strategy: 'other-strategy', host: '127.0.0.1', port: 18101 },
    ],
    assignments: [],
    listRunningStrategies() { return [...this.running] },
    findStrategy(name) { return strategies.find((s) => s.name === name) },
    async ensureStrategyRunning() {},
    async assignStrategy(domain, entry) {
      this.assignments.push([domain, entry])
      this.state.domains[domain] = entry
    },
  }
}

function hostOf(url) {
  return new URL(url).hostname.replace(/^www\./, '')
}

test('addTargetToAntizapret проверяет корень и маршрутизирует зависимости direct/bypass/antizapret', async () => {
  const router = mockRouter(['cdn.example.net'])
  const strategyManager = mockStrategyManager()
  const pages = {
    'https://example.com/page': {
      status: 200,
      headers: {},
      url: 'https://example.com/page',
      truncated: false,
      body: '<html><head><link rel="stylesheet" href="https://cdn.example.net/app.css"></head><body>'
        + '<img src="https://img.example.org/a.png">'
        + '<img src="https://azonly.example.org/a.png">'
        + '<img src="https://dead.example.org/a.png">'
        + '</body></html>',
    },
    'https://cdn.example.net/app.css': {
      status: 200,
      headers: {},
      url: 'https://cdn.example.net/app.css',
      truncated: false,
      body: '.x { background: url(https://bg.example.org/b.png); }',
    },
  }
  const fetched = []
  const fetchText = async (url) => {
    fetched.push(url)
    if (!pages[url]) throw new Error(`неожиданный URL ${url}`)
    return pages[url]
  }
  const directUrls = []
  const bypassUrls = []
  const antizapretUrls = []

  const result = await addTargetToAntizapret({
    router,
    config: { antizapret: {} },
    target: 'https://Example.com/page',
    scan: true,
    fetchText,
    strategyManager,
    probeDirect: async (url) => {
      directUrls.push(url)
      const host = hostOf(url)
      return { ok: host === 'img.example.org' || host === 'bg.example.org', status: host === 'img.example.org' || host === 'bg.example.org' ? 200 : null, ms: 5, error: 'connect timeout' }
    },
    probeBypass: async (url, candidate) => {
      bypassUrls.push([url, candidate.strategy])
      return { ok: hostOf(url) === 'cdn.example.net' && candidate.strategy === 'known-strategy', status: 200, ms: 7, error: null }
    },
    probeAntizapret: async (url) => {
      antizapretUrls.push(url)
      const host = hostOf(url)
      const ok = host === 'example.com' || host === 'azonly.example.org'
      return { ok, status: ok ? 200 : 403, ms: 9, error: ok ? null : 'HTTP 403' }
    },
  })

  assert.equal(result.ok, true)
  assert.equal(result.domain, 'example.com')
  assert.equal(result.rootAdded, true)
  assert.deepEqual(result.rootProbe, { route: 'antizapret', ok: true, status: 200, ms: 9, error: null })
  assert.equal(result.scanned, true)
  assert.equal(result.stylesheetsScanned, 1)
  assert.equal(result.scanError, null)
  assert.deepEqual(result.existing, ['cdn.example.net'])
  assert.deepEqual(result.discovered, [
    'azonly.example.org',
    'bg.example.org',
    'cdn.example.net',
    'dead.example.org',
    'img.example.org',
  ])
  assert.deepEqual(result.added, [
    'azonly.example.org',
    'bg.example.org',
    'dead.example.org',
    'img.example.org',
  ])
  assert.deepEqual(fetched, [
    'https://example.com/page',
    'https://cdn.example.net/app.css',
  ])
  assert.ok(antizapretUrls.includes('https://example.com/page'))
  assert.ok(directUrls.includes('https://img.example.org/a.png'))
  assert.ok(directUrls.includes('https://bg.example.org/b.png'))
  assert.ok(bypassUrls.some(([url, strategy]) => url === 'https://cdn.example.net/app.css' && strategy === 'known-strategy'))

  const routes = Object.fromEntries(result.routes.map((r) => [r.domain, r]))
  assert.equal(routes['img.example.org'].route, 'direct')
  assert.equal(routes['img.example.org'].mode, 'auto')
  assert.equal(routes['bg.example.org'].route, 'direct')
  assert.equal(routes['cdn.example.net'].route, 'bypass')
  assert.equal(routes['cdn.example.net'].mode, 'bypass')
  assert.equal(routes['cdn.example.net'].strategy, 'known-strategy')
  assert.equal(routes['azonly.example.org'].route, 'antizapret')
  assert.equal(routes['azonly.example.org'].mode, 'antizapret')
  assert.equal(routes['dead.example.org'].route, null)
  assert.equal(routes['dead.example.org'].mode, 'auto')
  assert.equal(routes['dead.example.org'].verified, false)
  assert.match(routes['dead.example.org'].error, /direct: connect timeout/)
  assert.match(routes['dead.example.org'].error, /antizapret: HTTP 403/)

  assert.equal(strategyManager.assignments.length, 1)
  const [assignedDomain, entry] = strategyManager.assignments[0]
  assert.equal(assignedDomain, 'cdn.example.net')
  assert.equal(entry.strategy, 'known-strategy')
  assert.deepEqual(entry.args, ['--tlsrec', '3+s'])
  assert.equal(strategyManager.state.domains['cdn.example.net'].strategy, 'known-strategy')

  assert.deepEqual(router.calls, [
    ['example.com', 'antizapret'],
    ['img.example.org', 'auto'],
    ['azonly.example.org', 'antizapret'],
    ['dead.example.org', 'auto'],
    ['cdn.example.net', 'bypass'],
    ['bg.example.org', 'auto'],
  ])
})

test('addTargetToAntizapret без сканирования проверяет и закрепляет только корневой домен', async () => {
  const router = mockRouter(['example.com'])
  let probeCalls = 0
  const result = await addTargetToAntizapret({
    router,
    config: { antizapret: {} },
    target: 'https://example.com/path',
    scan: false,
    probeAntizapret: async () => {
      probeCalls += 1
      return { ok: true, status: 200, ms: 3, error: null }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.rootAdded, false)
  assert.equal(result.rootProbe.ok, true)
  assert.equal(result.scanned, false)
  assert.equal(probeCalls, 1)
  assert.deepEqual(result.discovered, [])
  assert.deepEqual(result.routes, [])
  assert.deepEqual(router.calls, [['example.com', 'antizapret']])
})

test('addTargetToAntizapret не меняет маршруты, если Antizapret не загрузил целевой URL', async () => {
  const router = mockRouter(['example.com'])
  const result = await addTargetToAntizapret({
    router,
    config: { antizapret: {} },
    target: 'https://example.com/page',
    scan: true,
    probeAntizapret: async () => ({ ok: false, status: 403, ms: 11, error: 'HTTP 403' }),
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /Antizapret не загрузил/)
  assert.match(result.error, /HTTP 403/)
  assert.equal(result.rootProbe.ok, false)
  assert.equal(result.rootProbe.status, 403)
  assert.equal(result.scanned, false)
  assert.deepEqual(router.calls, [])
})

test('POST /antizapret/add передаёт antizapret и strategyManager в воркфлоу', async () => {
  const router = mockRouter()
  const strategyManager = mockStrategyManager()
  const antizapret = { connect() {} }
  const captured = []
  const server = await startHttpServer({
    router,
    config: { httpListen: '127.0.0.1:0', antizapret: {} },
    logger: quietLogger,
    applyStrategy: async () => {},
    strategyManager,
    antizapret,
    addTarget: async (options) => {
      captured.push(options)
      return { ok: true, domain: 'rutor.info', rootAdded: true, routes: [] }
    },
  })
  const port = server.address().port
  try {
    const okRes = await fetch(`http://127.0.0.1:${port}/antizapret/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'https://rutor.info/top', scan: false }),
    })
    assert.equal(okRes.status, 200)
    const data = await okRes.json()
    assert.equal(data.ok, true)
    assert.equal(data.domain, 'rutor.info')
    assert.equal(captured.length, 1)
    assert.equal(captured[0].router, router)
    assert.equal(captured[0].target, 'https://rutor.info/top')
    assert.equal(captured[0].scan, false)
    assert.equal(captured[0].antizapret, antizapret)
    assert.equal(captured[0].strategyManager, strategyManager)

    const emptyRes = await fetch(`http://127.0.0.1:${port}/antizapret/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(emptyRes.status, 400)
  } finally {
    await closeServer(server)
  }
})

test('POST /antizapret/add без Antizapret возвращает ok:false и не закрепляет домен', async () => {
  const router = mockRouter()
  const server = await startHttpServer({
    router,
    config: { httpListen: '127.0.0.1:0', antizapret: {} },
    logger: quietLogger,
    applyStrategy: async () => {},
  })
  const port = server.address().port
  try {
    const res = await fetch(`http://127.0.0.1:${port}/antizapret/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'https://rutor.info/top', scan: false }),
    })
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.ok, false)
    assert.match(data.error, /Antizapret не подключён/)
    assert.deepEqual(router.calls, [])

    const invalidRes = await fetch(`http://127.0.0.1:${port}/antizapret/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'ftp://example.com/file', scan: false }),
    })
    assert.equal(invalidRes.status, 400)
    const invalid = await invalidRes.json()
    assert.equal(invalid.ok, false)
    assert.match(invalid.error, /только http\/https/)
  } finally {
    await closeServer(server)
  }
})
