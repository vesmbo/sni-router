import http from 'node:http'
import net from 'node:net'
import { addTargetToAntizapret } from './antizapret-add.mjs'
import { pacProxyFor } from './config.mjs'
import { errorMessage, isPlainObject, parseHostPort, VERSION } from './util.mjs'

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

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message)
    this.statusCode = statusCode
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(data, null, 2) + '\n'
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

function isJsonContentType(value) {
  return typeof value === 'string' && value.split(';')[0].trim().toLowerCase() === 'application/json'
}

function hostHeaderAllowed(req, config) {
  const hostHeader = req.headers.host
  if (!hostHeader) return true
  let hostname
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase()
  } catch {
    return false
  }
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1)
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return true
  if (net.isIP(hostname) !== 0) return true
  try {
    const { host } = parseHostPort(config.httpListen, '127.0.0.1', true)
    const configured = host.toLowerCase()
    if (configured === hostname) return true
    if (configured === '0.0.0.0' || configured === '::') return true
  } catch {}
  return false
}

function originAllowed(req) {
  const origin = req.headers.origin
  if (!origin) return true
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.protocol === 'chrome-extension:' || parsed.protocol === 'moz-extension:') return true
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const hostHeader = req.headers.host
  if (!hostHeader) return false
  return parsed.host.toLowerCase() === hostHeader.toLowerCase()
}

function readBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const hasBody = Number(req.headers['content-length'] || 0) > 0 || Boolean(req.headers['transfer-encoding'])
    if ((hasBody || req.headers['content-type']) && !isJsonContentType(req.headers['content-type'])) {
      reject(new HttpError(415, 'Content-Type должен быть application/json'))
      return
    }
    const chunks = []
    let total = 0
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }
    req.on('data', (chunk) => {
      if (settled) return
      total += chunk.length
      if (total > maxBytes) {
        fail(new HttpError(413, 'слишком большое тело запроса'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => fail(err))
  })
}

function parseJsonObject(raw) {
  let payload
  try {
    payload = raw ? JSON.parse(raw) : {}
  } catch {
    throw new HttpError(400, 'ожидается JSON')
  }
  if (!isPlainObject(payload)) throw new HttpError(400, 'ожидается JSON-объект')
  return payload
}

export function startHttpServer({ router, config, logger, applyStrategy, strategyManager = null, antizapret = null, addTarget = addTargetToAntizapret }) {
  const httpListen = parseHostPort(config.httpListen, '127.0.0.1', true)
  const azProxy = antizapret || router.antizapret || null
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      if (!hostHeaderAllowed(req, config)) {
        return sendJson(res, 403, { ok: false, error: 'недопустимый Host' })
      }
      if (!originAllowed(req)) {
        return sendJson(res, 403, { ok: false, error: 'недопустимый Origin' })
      }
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

      if (req.method === 'POST' && url.pathname === '/antizapret/add') {
        const payload = parseJsonObject(await readBody(req))
        const rawTarget = payload.target ?? payload.url ?? payload.domain ?? url.searchParams.get('target')
        if ((typeof rawTarget !== 'string' && typeof rawTarget !== 'number') || !String(rawTarget).trim()) {
          return sendJson(res, 400, { ok: false, error: 'не указан URL или домен' })
        }
        if (payload.scan !== undefined && typeof payload.scan !== 'boolean') {
          return sendJson(res, 400, { ok: false, error: 'scan должен быть boolean' })
        }
        const target = String(rawTarget).trim()
        const scan = payload.scan !== false && url.searchParams.get('scan') !== '0'
        try {
          const result = await addTarget({
            router,
            config,
            target,
            scan,
            antizapret: azProxy,
            strategyManager,
          })
          return sendJson(res, 200, result)
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: errorMessage(err) })
        }
      }

      if (req.method === 'GET' && url.pathname === '/antizapret') {
        if (!azProxy) return sendJson(res, 501, { ok: false, error: 'Antizapret не подключён' })
        return sendJson(res, 200, azProxy.getInfo())
      }

      if (req.method === 'POST' && url.pathname === '/antizapret/refresh') {
        if (!azProxy) return sendJson(res, 501, { ok: false, error: 'Antizapret не подключён' })
        try {
          const result = await azProxy.refresh()
          if (!result?.ok) {
            const status = result?.skipped ? 409 : 502
            return sendJson(res, status, {
              ok: false,
              error: result?.reason || result?.error || 'не удалось обновить PAC',
              ...azProxy.getInfo(),
            })
          }
          return sendJson(res, 200, { ok: true, ...azProxy.getInfo() })
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: errorMessage(err), ...azProxy.getInfo() })
        }
      }

      if (req.method === 'GET' && url.pathname === '/strategy-state') {
        if (!strategyManager) return sendJson(res, 501, { ok: false, error: 'strategy manager не поддерживается' })
        return sendJson(res, 200, strategyManager.getInfo())
      }

      if (req.method === 'POST' && url.pathname === '/strategy-check') {
        if (!strategyManager) return sendJson(res, 501, { ok: false, error: 'strategy manager не поддерживается' })
        try {
          const result = await strategyManager.runCheck()
          return sendJson(res, 200, { ok: true, ...result })
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: errorMessage(err) })
        }
      }
      if (req.method === 'POST' && url.pathname === '/strategy') {
        const payload = parseJsonObject(await readBody(req))
        const rawName = url.searchParams.get('name') ?? payload.name
        if (rawName !== undefined && typeof rawName !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'name должен быть строкой' })
        }
        if (!applyStrategy) return sendJson(res, 501, { ok: false, error: 'применение стратегии не поддерживается' })
        try {
          const result = await applyStrategy(String(rawName || ''))
          return sendJson(res, 200, { ok: true, ...result })
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: errorMessage(err) })
        }
      }
      if (req.method === 'POST' && url.pathname === '/mode') {
        const payload = parseJsonObject(await readBody(req))
        const rawDomain = url.searchParams.get('domain') ?? payload.domain
        const rawMode = url.searchParams.get('mode') ?? payload.mode
        if (rawDomain !== undefined && typeof rawDomain !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'domain должен быть строкой' })
        }
        if (rawMode !== undefined && typeof rawMode !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'mode должен быть строкой' })
        }
        try {
          const result = await router.setManualMode(rawDomain, rawMode)
          return sendJson(res, 200, { ok: true, ...result })
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: errorMessage(err) })
        }
      }
      if (req.method === 'POST' && url.pathname === '/recheck') {
        const payload = parseJsonObject(await readBody(req))
        const domain = url.searchParams.get('domain') || payload.domain || undefined
        if (domain !== undefined && typeof domain !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'domain должен быть строкой' })
        }
        try {
          const cleared = router.recheck(domain)
          return sendJson(res, 200, { ok: true, domain: domain || null, cleared })
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: errorMessage(err) })
        }
      }
      return sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500
      if (status >= 500) logger.error('http handler failed', { error: errorMessage(err) })
      else logger.debug('http request rejected', { error: errorMessage(err) })
      if (!res.headersSent && !res.destroyed) {
        const headers = status === 413 ? { Connection: 'close' } : {}
        sendJson(res, status, { ok: false, error: errorMessage(err) }, headers)
      } else if (!res.writableEnded) {
        res.end()
      }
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
