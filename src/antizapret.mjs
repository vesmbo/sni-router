import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { antizapretStatePath } from './config.mjs'
import { errorMessage, nowIso, readJsonFile, writeJsonAtomic } from './util.mjs'

const MAX_PROXIES = 32
const TARGET_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i

function validateTarget(host, port) {
  const raw = String(host ?? '').trim().replace(/^\[|\]$/g, '')
  const normalized = raw.toLowerCase()
  if (!normalized || (net.isIP(normalized) === 0 && (normalized.length > 253 || !TARGET_HOST_RE.test(normalized)))) {
    throw new Error(`некорректный адрес цели: ${host}`)
  }
  const p = Number(port)
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`некорректный порт цели: ${port}`)
  return { host: normalized, port: p }
}

function parseProxySpec(spec) {
  const value = String(spec || '').trim()
  if (!value) return null
  const idx = value.lastIndexOf(':')
  let host = value
  let port = 80
  if (idx > 0 && /^\d+$/.test(value.slice(idx + 1))) {
    host = value.slice(0, idx)
    port = Number(value.slice(idx + 1))
  }
  host = host.replace(/^\[|\]$/g, '').trim()
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

export function parsePacProxies(text) {
  const seen = new Set()
  const proxies = []
  const re = /PROXY\s+([^\s;"']+)/g
  let match
  while (proxies.length < MAX_PROXIES && (match = re.exec(String(text || '')))) {
    const proxy = parseProxySpec(match[1])
    if (!proxy) continue
    const source = match[1]
    const key = `${proxy.host}:${proxy.port}`
    if (seen.has(key)) continue
    seen.add(key)
    proxies.push(proxy)
    if (source && proxies.length >= MAX_PROXIES) break
  }
  return proxies
}

function fetchText(url, { timeoutMs = 8000, userAgent = '', redirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(value)
    }
    const u = new URL(url)
    const mod = u.protocol === 'https:' ? https : http
    const req = mod.get(u, {
      headers: {
        'User-Agent': userAgent || 'Mozilla/5.0',
        Accept: '*/*',
        'Accept-Encoding': 'identity',
        Connection: 'close',
      },
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        const next = new URL(res.headers.location, u).toString()
        res.resume()
        req.destroy()
        fetchText(next, { timeoutMs, userAgent, redirects: redirects - 1 }).then((v) => finish(null, v), (e) => finish(e))
        return
      }
      if (res.statusCode !== 200) {
        res.resume()
        return finish(new Error(`HTTP ${res.statusCode}`))
      }
      const chunks = []
      let size = 0
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > 4 * 1024 * 1024) {
          res.destroy()
          return finish(new Error('PAC слишком большой'))
        }
        chunks.push(chunk)
      })
      res.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')))
      res.on('error', (err) => finish(err))
    })
    req.on('timeout', () => req.destroy(new Error(`таймаут ${timeoutMs} мс`)))
    req.on('error', (err) => finish(err))
  })
}

function formatAuthority(host, port) {
  const h = String(host).includes(':') && !String(host).startsWith('[') ? `[${host}]` : String(host)
  return `${h}:${port}`
}

export function connectViaHttpProxy({ proxyHost, proxyPort, targetHost, targetPort, timeoutMs = 8000 }) {
  const target = validateTarget(targetHost, targetPort)
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxyHost, port: proxyPort })
    let settled = false
    const chunks = []
    let total = 0
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener('connect', onConnect)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      if (err) {
        socket.destroy()
        reject(err)
      } else {
        socket.pause()
        resolve(value)
      }
    }
    const onError = (err) => finish(err)
    const onClose = () => finish(new Error('прокси закрыл соединение до ответа CONNECT'))
    const timer = setTimeout(() => finish(new Error(`таймаут CONNECT ${timeoutMs} мс`)), timeoutMs)
    const onConnect = () => {
      const authority = formatAuthority(target.host, target.port)
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: Keep-Alive\r\n\r\n`)
    }
    const onData = (chunk) => {
      chunks.push(chunk)
      total += chunk.length
      if (total > 16384) return finish(new Error('слишком большой ответ CONNECT'))
      const buf = Buffer.concat(chunks, total)
      const idx = buf.indexOf('\r\n\r\n')
      if (idx < 0) return
      const head = buf.subarray(0, idx).toString('latin1')
      const first = head.split('\r\n')[0] || ''
      const match = first.match(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})/)
      if (!match || match[1] !== '200') return finish(new Error(`CONNECT отклонён: ${first}`))
      const leftover = buf.subarray(idx + 4)
      finish(null, { socket, leftover, proxy: `${proxyHost}:${proxyPort}` })
    }
    socket.on('connect', onConnect)
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
  })
}

export class AntizapretProxy {
  constructor({ config, logger }) {
    this.config = config
    this.logger = logger
    this.options = config.antizapret || {}
    this.enabled = Boolean(this.options.enabled)
    this.proxies = []
    this.lastRefreshAt = null
    this.lastError = null
    this.timer = null
    this.refreshing = false
  }

  async loadState() {
    let saved
    try {
      saved = await readJsonFile(antizapretStatePath(), null)
    } catch (err) {
      this.logger.warn('antizapret state read failed', { error: errorMessage(err) })
      return
    }
    if (!saved || typeof saved !== 'object') return
    if (Array.isArray(saved.proxies)) {
      this.proxies = saved.proxies
        .map((p) => parseProxySpec(p?.host && p?.port ? `${p.host}:${p.port}` : p))
        .filter(Boolean)
        .slice(0, MAX_PROXIES)
    }
    if (typeof saved.lastRefreshAt === 'string') this.lastRefreshAt = saved.lastRefreshAt
  }

  async saveState() {
    try {
      await writeJsonAtomic(antizapretStatePath(), {
        version: 1,
        updatedAt: nowIso(),
        lastRefreshAt: this.lastRefreshAt,
        proxies: this.proxies,
      })
    } catch (err) {
      this.logger.warn('antizapret state save failed', { error: errorMessage(err) })
    }
  }

  async refresh() {
    if (!this.enabled) return { ok: false, skipped: true, reason: 'Antizapret выключен' }
    if (this.refreshing) return { ok: false, skipped: true, reason: 'обновление PAC уже выполняется' }
    this.refreshing = true
    try {
      const text = await fetchText(this.options.pacUrl, {
        timeoutMs: this.options.timeoutMs,
        userAgent: this.options.userAgent,
      })
      const proxies = parsePacProxies(text)
      if (!proxies.length) throw new Error('PAC не содержит директив PROXY')
      this.proxies = proxies
      this.lastRefreshAt = nowIso()
      this.lastError = null
      await this.saveState()
      this.logger.info('antizapret PAC обновлён', {
        pacUrl: this.options.pacUrl,
        proxies: proxies.map((p) => `${p.host}:${p.port}`),
      })
      return { ok: true, proxies: proxies.length }
    } catch (err) {
      this.lastError = errorMessage(err)
      this.logger.warn('antizapret PAC refresh failed', { pacUrl: this.options.pacUrl, error: this.lastError })
      return { ok: false, error: this.lastError }
    } finally {
      this.refreshing = false
    }
  }

  async start() {
    if (!this.enabled) return
    await this.loadState()
    const intervalMs = Math.max(60, Number(this.options.refreshSeconds || 21600)) * 1000
    const last = this.lastRefreshAt ? Date.parse(this.lastRefreshAt) : NaN
    if (!this.proxies.length || !Number.isFinite(last) || Date.now() - last >= intervalMs) {
      await this.refresh()
    }
    this.timer = setInterval(() => { this.refresh().catch(() => {}) }, intervalMs)
    this.timer.unref?.()
  }

  async stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  getInfo() {
    return {
      enabled: this.enabled,
      pacUrl: this.options.pacUrl || '',
      proxies: this.proxies.map((p) => `${p.host}:${p.port}`),
      proxyCount: this.proxies.length,
      lastRefreshAt: this.lastRefreshAt,
      lastError: this.lastError,
      refreshing: this.refreshing,
    }
  }

  async connect(targetHost, targetPort, { timeoutMs } = {}) {
    if (!this.enabled) throw new Error('Antizapret выключен')
    if (!this.proxies.length) throw new Error('Antizapret: нет прокси (PAC не загружен)')
    const target = validateTarget(targetHost, targetPort)
    const timeout = Number(timeoutMs || this.options.timeoutMs || 8000)
    const deadline = Date.now() + timeout
    const errors = []
    for (const proxy of this.proxies) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        errors.push(`общий таймаут ${timeout} мс`)
        break
      }
      const started = performance.now()
      try {
        const conn = await connectViaHttpProxy({
          proxyHost: proxy.host,
          proxyPort: proxy.port,
          targetHost: target.host,
          targetPort: target.port,
          timeoutMs: remaining,
        })
        return { ...conn, connectMs: Math.round(performance.now() - started), proxy: `${proxy.host}:${proxy.port}` }
      } catch (err) {
        errors.push(`${proxy.host}:${proxy.port}: ${errorMessage(err)}`)
      }
    }
    throw new Error(`Antizapret прокси недоступны: ${errors.join('; ')}`)
  }
}
