import http from 'node:http'
import { pacProxyFor } from './config.mjs'
import { errorMessage, parseHostPort, VERSION } from './util.mjs'

export function generatePac(config) {
  const proxy = pacProxyFor(config).replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  return `// sni-router ${VERSION} — автоматически сгенерированный PAC
function FindProxyForURL(url, host) {
  host = (host || "").toLowerCase();
  if (host.charAt(0) === "[" && host.charAt(host.length - 1) === "]") {
    host = host.substring(1, host.length - 1);
  }
  if (host.indexOf(":") >= 0) {
    var first = host.substring(0, host.indexOf(":"));
    if (host === "::" || host === "::1" ||
        first.substring(0, 2) === "fc" || first.substring(0, 2) === "fd" ||
        first.substring(0, 3) === "fe8" || first.substring(0, 3) === "fe9" ||
        first.substring(0, 3) === "fea" || first.substring(0, 3) === "feb") {
      return "DIRECT";
    }
  }
  if (host === "localhost" || host === "127.0.0.1" ||
      host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".lan") ||
      host.endsWith(".home.arpa") || isPlainHostName(host) ||
      shExpMatch(host, "10.*") || shExpMatch(host, "127.*") ||
      shExpMatch(host, "192.168.*") || shExpMatch(host, "169.254.*") ||
      shExpMatch(host, "172.16.*") || shExpMatch(host, "172.17.*") ||
      shExpMatch(host, "172.18.*") || shExpMatch(host, "172.19.*") ||
      shExpMatch(host, "172.2?.*") || shExpMatch(host, "172.30.*") || shExpMatch(host, "172.31.*")) {
    return "DIRECT";
  }
  return "${proxy}";
}
`
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2) + '\n'
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function readBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('слишком большое тело запроса'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function startHttpServer({ router, config, logger, applyStrategy }) {
  const httpListen = parseHostPort(config.httpListen)
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, version: VERSION, uptimeSeconds: Math.floor(process.uptime()) })
      }
      if (req.method === 'GET' && url.pathname === '/proxy.pac') {
        const body = generatePac(config)
        res.writeHead(200, {
          'Content-Type': 'application/x-ns-proxy-autoconfig; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
        })
        return res.end(body)
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        return sendJson(res, 200, router.getStatus())
      }
      if (req.method === 'GET' && url.pathname === '/strategies') {
        return sendJson(res, 200, { strategies: config.strategies })
      }
      if (req.method === 'POST' && url.pathname === '/strategy') {
        const raw = await readBody(req)
        let payload
        try { payload = JSON.parse(raw || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'ожидается JSON' }) }
        if (url.searchParams.get('name')) payload.name = url.searchParams.get('name')
        if (!applyStrategy) return sendJson(res, 501, { ok: false, error: 'применение стратегии не поддерживается' })
        try {
          const result = await applyStrategy(String(payload.name || ''))
          return sendJson(res, 200, { ok: true, ...result })
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: errorMessage(err) })
        }
      }
      if (req.method === 'POST' && url.pathname === '/mode') {
        const raw = await readBody(req)
        let payload
        try { payload = JSON.parse(raw || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'ожидается JSON' }) }
        if (url.searchParams.get('domain')) payload.domain = url.searchParams.get('domain')
        if (url.searchParams.get('mode')) payload.mode = url.searchParams.get('mode')
        try {
          const result = await router.setManualMode(payload.domain, payload.mode)
          return sendJson(res, 200, { ok: true, ...result })
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: errorMessage(err) })
        }
      }
      if (req.method === 'POST' && url.pathname === '/recheck') {
        const raw = await readBody(req)
        let payload = {}
        try { payload = raw ? JSON.parse(raw) : {} } catch { return sendJson(res, 400, { ok: false, error: 'ожидается JSON' }) }
        const domain = payload.domain || url.searchParams.get('domain') || undefined
        const cleared = router.recheck(domain)
        return sendJson(res, 200, { ok: true, domain: domain || null, cleared })
      }
      return sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (err) {
      logger.error('http handler failed', { error: errorMessage(err) })
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: errorMessage(err) })
      else res.end()
    }
  })
  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(httpListen.port, httpListen.host, () => {
      server.removeListener('error', reject)
      server.on('error', (err) => logger.error('http server error', { error: errorMessage(err) }))
      resolve(server)
    })
  })
}
