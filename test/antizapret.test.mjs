import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { AntizapretProxy, connectViaHttpProxy, parsePacProxies } from '../src/antizapret.mjs'
import { DEFAULT_CONFIG } from '../src/config.mjs'
import { startHttpServer } from '../src/http.mjs'
import { Router } from '../src/router.mjs'

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} }

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function closeServer(server) {
  server.closeAllConnections?.()
  return new Promise((resolve) => server.close(() => resolve()))
}

async function withEchoTarget(fn) {
  const sockets = new Set()
  const target = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.on('data', (chunk) => socket.write(Buffer.concat([Buffer.from('echo:'), chunk])))
  })
  const targetPort = await listenServer(target)
  try {
    return await fn(targetPort)
  } finally {
    for (const s of sockets) s.destroy()
    await closeServer(target)
  }
}

async function withConnectProxy(targetPort, fn) {
  const sockets = new Set()
  let connectLine = ''
  const proxy = net.createServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    client.on('error', () => {})
    let head = ''
    const onData = (chunk) => {
      head += chunk.toString('latin1')
      const idx = head.indexOf('\r\n\r\n')
      if (idx < 0) return
      client.off('data', onData)
      connectLine = head.split('\r\n')[0]
      const upstream = net.connect({ host: '127.0.0.1', port: targetPort })
      sockets.add(upstream)
      upstream.on('close', () => sockets.delete(upstream))
      upstream.on('error', () => client.destroy())
      client.on('close', () => upstream.destroy())
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        const rest = head.slice(idx + 4)
        if (rest) upstream.write(Buffer.from(rest, 'latin1'))
        client.pipe(upstream)
        upstream.pipe(client)
      })
    }
    client.on('data', onData)
  })
  const proxyPort = await listenServer(proxy)
  try {
    return await fn(proxyPort, () => connectLine)
  } finally {
    for (const s of sockets) s.destroy()
    await closeServer(proxy)
  }
}

function waitData(socket) {
  return new Promise((resolve, reject) => {
    socket.once('data', resolve)
    socket.once('error', reject)
  })
}

test('parsePacProxies извлекает PROXY host:port и дедуплицирует', () => {
  const pac = `function FindProxyForURL(url, host) {\n  if (x) return "PROXY n.thenewone.lol:29976; DIRECT";\n  if (y) return "PROXY n.thenewone.lol:29976";\n  return "DIRECT";\n}`
  assert.deepEqual(parsePacProxies(pac), [{ host: 'n.thenewone.lol', port: 29976 }])
})

test('parsePacProxies поддерживает несколько прокси и порт по умолчанию', () => {
  const pac = `var a = "PROXY p1.example:3128; PROXY p2.example";`
  assert.deepEqual(parsePacProxies(pac), [
    { host: 'p1.example', port: 3128 },
    { host: 'p2.example', port: 80 },
  ])
})

test('parsePacProxies игнорирует DIRECT и пустой текст', () => {
  assert.deepEqual(parsePacProxies('return "DIRECT";'), [])
  assert.deepEqual(parsePacProxies(''), [])
})

test('connectViaHttpProxy устанавливает CONNECT-туннель и проксирует данные', async () => {
  await withEchoTarget(async (targetPort) => {
    await withConnectProxy(targetPort, async (proxyPort, getConnectLine) => {
      const conn = await connectViaHttpProxy({
        proxyHost: '127.0.0.1',
        proxyPort,
        targetHost: 'example.test',
        targetPort: 443,
        timeoutMs: 2000,
      })
      try {
        assert.equal(getConnectLine(), 'CONNECT example.test:443 HTTP/1.1')
        assert.equal(conn.proxy, `127.0.0.1:${proxyPort}`)
        assert.equal(conn.leftover.length, 0)
        const reply = waitData(conn.socket)
        conn.socket.resume()
        conn.socket.write('ping')
        assert.equal((await reply).toString(), 'echo:ping')
      } finally {
        conn.socket.destroy()
      }
    })
  })
})

test('AntizapretProxy.connect перебирает прокси и использует рабочий', async () => {
  await withEchoTarget(async (targetPort) => {
    await withConnectProxy(targetPort, async (proxyPort) => {
      const config = structuredClone(DEFAULT_CONFIG)
      config.antizapret = { ...config.antizapret, enabled: true, timeoutMs: 1000 }
      const proxy = new AntizapretProxy({ config, logger: quietLogger })
      proxy.proxies = [
        { host: '127.0.0.1', port: 1 },
        { host: '127.0.0.1', port: proxyPort },
      ]
      const conn = await proxy.connect('example.test', 443, { timeoutMs: 1000 })
      try {
        assert.equal(conn.proxy, `127.0.0.1:${proxyPort}`)
        const reply = waitData(conn.socket)
        conn.socket.resume()
        conn.socket.write('hello')
        assert.equal((await reply).toString(), 'echo:hello')
      } finally {
        conn.socket.destroy()
      }
    })
  })
})

test('Router: ручной режим antizapret сохраняется в конфиг и действует как правило', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sni-router-antizapret-'))
  const prevDir = process.env.SNI_ROUTER_CONFIG_DIR
  process.env.SNI_ROUTER_CONFIG_DIR = tmpDir
  try {
    const config = structuredClone(DEFAULT_CONFIG)
    const router = new Router({ config, logger: quietLogger })
    assert.equal(router.getRule('sub.example.com').mode, 'auto')

    await router.setManualMode('example.com', 'antizapret')
    const rule = router.getRule('sub.example.com')
    assert.equal(rule.mode, 'antizapret')
    assert.equal(rule.forced, true)
    assert.equal(rule.reason, 'config-antizapret:example.com')
    assert.deepEqual(router.getStatus().settings.antizapretDomains, ['example.com'])

    const saved = JSON.parse(await fs.readFile(path.join(tmpDir, 'config.json'), 'utf8'))
    assert.deepEqual(saved.antizapretDomains, ['example.com'])

    await router.setManualMode('example.com', 'auto')
    assert.equal(router.getRule('sub.example.com').mode, 'auto')
    assert.deepEqual(router.getStatus().settings.antizapretDomains, [])
  } finally {
    if (prevDir === undefined) delete process.env.SNI_ROUTER_CONFIG_DIR
    else process.env.SNI_ROUTER_CONFIG_DIR = prevDir
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('HTTP API: GET /antizapret и POST /antizapret/refresh', async () => {
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const p = probe.address().port
      probe.close(() => resolve(p))
    })
  })
  const config = structuredClone(DEFAULT_CONFIG)
  config.httpListen = `127.0.0.1:${port}`
  let refreshCalls = 0
  let refreshResult = { ok: true }
  const info = { enabled: true, proxyCount: 2, proxies: ['p1:80', 'p2:81'], lastRefreshAt: null, lastError: null }
  const az = {
    getInfo: () => ({ ...info }),
    refresh: async () => {
      refreshCalls++
      return refreshResult
    },
  }
  const server = await startHttpServer({
    router: { getStatus: () => ({ ok: true }) },
    config,
    logger: quietLogger,
    applyStrategy: async () => ({ ok: true }),
    antizapret: az,
  })
  try {
    const res = await fetch(`http://127.0.0.1:${port}/antizapret`)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), info)

    const refreshed = await fetch(`http://127.0.0.1:${port}/antizapret/refresh`, { method: 'POST' })
    assert.equal(refreshed.status, 200)
    assert.equal((await refreshed.json()).ok, true)
    assert.equal(refreshCalls, 1)

    refreshResult = { ok: false, error: 'PAC недоступен' }
    const failed = await fetch(`http://127.0.0.1:${port}/antizapret/refresh`, { method: 'POST' })
    assert.equal(failed.status, 502)
    const body = await failed.json()
    assert.equal(body.ok, false)
    assert.equal(body.error, 'PAC недоступен')
  } finally {
    await closeServer(server)
  }
})
