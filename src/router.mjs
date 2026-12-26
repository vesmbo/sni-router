import { BufferedSocketReader } from './bufsocket.mjs'
import { acceptSocksClient, connectTcp, connectViaSocks5, socksReply } from './socks.mjs'
import { classifyInitial } from './sni.mjs'
import { domainMatches, errorMessage, normalizeDomain, VERSION } from './util.mjs'
import { pacProxyFor, saveConfig, validateConfig } from './config.mjs'

export class Router {
  constructor({ config, logger, getCiadpiInfo = () => ({}) }) {
    this.config = config
    this.logger = logger
    this.getCiadpiInfo = getCiadpiInfo
    const { listen, httpListen, upstream } = validateConfig(config)
    this.listen = listen
    this.httpListen = httpListen
    this.upstream = upstream
    this.pacProxy = pacProxyFor(config)
    this.cache = new Map()
    this.recent = []
    this.startedAt = Date.now()
    this.stats = { connections: 0, direct: 0, bypass: 0, fallbacks: 0, errors: 0, active: 0 }
  }

  remember(key, mode, reason, extra = {}) {
    if (!key) return
    const now = Date.now()
    const prev = this.cache.get(key)
    const entry = {
      domain: key,
      mode,
      reason,
      updatedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.config.cacheTtlSeconds * 1000).toISOString(),
      ...extra,
    }
    if (prev && prev.mode === mode) entry.createdAt = prev.createdAt || prev.updatedAt
    else entry.createdAt = entry.updatedAt
    this.cache.set(key, entry)
  }

  pushRecent(entry) {
    this.recent.unshift({ ts: new Date().toISOString(), ...entry })
    if (this.recent.length > 50) this.recent.length = 50
  }

  getRule(key) {
    const domain = normalizeDomain(key)
    if (!domain) return { mode: 'auto', forced: false, reason: 'no-domain' }
    for (const suffix of this.config.bypassDomains || []) {
      if (domainMatches(domain, suffix)) return { mode: 'bypass', forced: true, reason: `config-bypass:${suffix}` }
    }
    for (const suffix of this.config.directDomains || []) {
      if (domainMatches(domain, suffix)) return { mode: 'direct', forced: true, reason: `config-direct:${suffix}` }
    }
    const entry = this.cache.get(domain)
    if (entry) {
      if (Date.parse(entry.expiresAt) > Date.now()) {
        return { mode: entry.mode, forced: false, reason: `cache:${entry.mode}`, entry }
      }
      this.cache.delete(domain)
    }
    return { mode: 'auto', forced: false, reason: 'auto' }
  }

  async setManualMode(domain, rawMode) {
    const d = normalizeDomain(domain)
    const mode = String(rawMode || '').toLowerCase()
    if (!d) throw new Error('пустой домен')
    if (!['auto', 'direct', 'bypass'].includes(mode)) throw new Error('режим должен быть auto, direct или bypass')
    const removeMatches = (list, target) => (list || []).filter((x) => normalizeDomain(x) !== target)
    this.config.bypassDomains = removeMatches(this.config.bypassDomains, d)
    this.config.directDomains = removeMatches(this.config.directDomains, d)
    if (mode === 'bypass') this.config.bypassDomains.push(d)
    if (mode === 'direct') this.config.directDomains.push(d)
    if (mode === 'auto') {
      for (const key of [...this.cache.keys()]) {
        if (domainMatches(key, d)) this.cache.delete(key)
      }
    } else {
      this.cache.delete(d)
    }
    await saveConfig(this.config)
    this.logger.info('manual mode updated', { domain: d, mode })
    return { domain: d, mode }
  }

  recheck(domain) {
    if (!domain) {
      const n = this.cache.size
      this.cache.clear()
      return n
    }
    const d = normalizeDomain(domain)
    let n = 0
    for (const key of [...this.cache.keys()]) {
      if (domainMatches(key, d) || domainMatches(d, key)) {
        this.cache.delete(key)
        n++
      }
    }
    return n
  }

  getStatus() {
    const now = Date.now()
    return {
      version: VERSION,
      uptimeSeconds: Math.floor((now - this.startedAt) / 1000),
      listen: `${this.listen.host}:${this.listen.port}`,
      httpListen: `${this.httpListen.host}:${this.httpListen.port}`,
      pacUrl: `http://${this.httpListen.host}:${this.httpListen.port}/proxy.pac`,
      pacProxy: this.pacProxy,
      upstream: `${this.upstream.host}:${this.upstream.port}`,
      ciadpi: this.getCiadpiInfo(),
      stats: { ...this.stats },
      settings: {
        directProbeTimeoutMs: this.config.directProbeTimeoutMs,
        cacheTtlSeconds: this.config.cacheTtlSeconds,
        bypassDomains: [...this.config.bypassDomains],
        directDomains: [...this.config.directDomains],
        byedpiProfileArgs: [...this.config.byedpi.profileArgs],
      },
      domains: [...this.cache.values()].sort((a, b) => a.domain.localeCompare(b.domain)),
      recent: [...this.recent],
    }
  }

  async handleClient(clientSocket, clientInfo = '') {
    this.stats.connections++
    this.stats.active++
    let counted = true
    const done = () => {
      if (!counted) return
      counted = false
      this.stats.active = Math.max(0, this.stats.active - 1)
    }
    clientSocket.once('close', done)
    clientSocket.on('error', () => {})
    if (!clientSocket.destroyed) clientSocket.setNoDelay(true)

    const reader = new BufferedSocketReader(clientSocket)
    let target = null
    try {
      target = await acceptSocksClient(clientSocket, reader, { timeoutMs: this.config.connectTimeoutMs })
      const maxHello = this.config.maxHelloBytes
      const { info, buffer: initial } = await reader.collectUntil((buf) => classifyInitial(buf, target.host), {
        timeoutMs: this.config.clientHelloTimeoutMs,
        maxBytes: maxHello,
      })
      reader.detach()
      if (!initial.length) {
        this.logger.debug('client closed before initial data', { target: `${target.host}:${target.port}` })
        clientSocket.destroy()
        return
      }
      if (info.timeout || info.eof || info.tooLarge) {
        this.logger.warn('initial data incomplete', { target: `${target.host}:${target.port}`, reason: info.error })
        clientSocket.destroy()
        return
      }
      const domain = normalizeDomain(info.domain || target.host)
      const routeKey = domain || target.host
      const meta = {
        domain: routeKey,
        protocol: info.protocol || 'unknown',
        target: `${target.host}:${target.port}`,
        client: clientInfo,
      }
      if (info.protocol === 'tls' && info.error) {
        this.logger.debug('SNI parse fallback', { domain: routeKey, error: info.error })
      }

      const rule = this.getRule(routeKey)
      if (rule.mode === 'bypass') {
        try {
          this.stats.bypass++
          const infoBypass = await this.openBypass(clientSocket, target, initial, routeKey, { remember: false, reason: rule.reason })
          this.pushRecent({ ...meta, route: 'bypass', reason: rule.reason, ...infoBypass })
          this.logger.info('route=bypass', { domain: routeKey, reason: rule.reason, forced: rule.forced, ...infoBypass })
          return
        } catch (err) {
          if (rule.forced) throw err
          this.logger.warn('cached bypass failed, trying direct', { domain: routeKey, error: errorMessage(err) })
          this.stats.bypass = Math.max(0, this.stats.bypass - 1)
          this.cache.delete(routeKey)
          // Раньше домен шёл через bypass, но upstream сейчас недоступен — пробуем direct.
          this.stats.direct++
          try {
            const infoDirect = await this.openDirect(clientSocket, target, initial, routeKey, { remember: true, reason: 'bypass-failed-direct-ok' })
            this.pushRecent({ ...meta, route: 'direct', reason: 'bypass-failed', ...infoDirect })
            this.logger.info('route=direct', { domain: routeKey, reason: 'bypass-failed', ...infoDirect })
            return
          } catch (directErr) {
            this.stats.direct = Math.max(0, this.stats.direct - 1)
            throw new Error(`bypass: ${errorMessage(err)}; direct: ${errorMessage(directErr)}`)
          }
        }
      }

      if (rule.mode === 'direct') {
        try {
          this.stats.direct++
          const infoDirect = await this.openDirect(clientSocket, target, initial, routeKey, { remember: false })
          this.pushRecent({ ...meta, route: 'direct', reason: rule.reason, ...infoDirect })
          this.logger.info('route=direct', { domain: routeKey, reason: rule.reason, forced: rule.forced, ...infoDirect })
          return
        } catch (err) {
          if (rule.forced) throw err
          this.logger.warn('cached direct failed, switching to bypass', { domain: routeKey, error: errorMessage(err) })
          this.stats.direct = Math.max(0, this.stats.direct - 1)
        }
      } else if (rule.mode === 'auto') {
        try {
          this.stats.direct++
          const infoDirect = await this.openDirect(clientSocket, target, initial, routeKey, { remember: true, reason: 'auto-direct' })
          this.pushRecent({ ...meta, route: 'direct', reason: 'auto', ...infoDirect })
          this.logger.info('route=direct', { domain: routeKey, reason: 'auto', ...infoDirect })
          return
        } catch (err) {
          this.stats.direct = Math.max(0, this.stats.direct - 1)
          this.logger.info('direct failed, trying bypass', { domain: routeKey, error: errorMessage(err) })
        }
      }

      // Сюда попадаем: auto после неудачи direct либо cached direct после ошибки.
      this.stats.fallbacks++
      this.stats.bypass++
      try {
        const infoBypass = await this.openBypass(clientSocket, target, initial, routeKey, {
          remember: !rule.forced,
          reason: rule.mode === 'auto' ? 'fallback-direct-failed' : `${rule.reason}-fallback`,
        })
        this.pushRecent({ ...meta, route: 'bypass', reason: rule.mode === 'auto' ? 'fallback' : rule.reason, ...infoBypass })
        this.logger.info('route=bypass', { domain: routeKey, reason: 'fallback', ...infoBypass })
      } catch (err) {
        this.stats.bypass = Math.max(0, this.stats.bypass - 1)
        throw err
      }
    } catch (err) {
      this.stats.errors++
      if (target) {
        this.pushRecent({
          ts: new Date().toISOString(),
          domain: normalizeDomain(target.host),
          target: `${target.host}:${target.port}`,
          route: 'error',
          reason: errorMessage(err),
        })
      }
      this.logger.warn('connection failed', { target: target ? `${target.host}:${target.port}` : '?', error: errorMessage(err), client: clientInfo })
      try {
        if (!clientSocket.destroyed) {
          if (err?.replyCode !== undefined && !clientSocket.writableEnded) clientSocket.write(socksReply(err.replyCode))
          clientSocket.destroy()
        }
      } catch {}
    }
  }

  /**
   * Direct: подключаемся к цели, отправляем ClientHello, ждём первый ответ
   * не дольше directProbeTimeoutMs. Если ответ не пришёл — считаем, что DPI режет.
   */
  async openDirect(clientSocket, target, initial, key, { remember = false, reason = 'direct' } = {}) {
    const started = performance.now()
    const remote = await connectTcp(target.host, target.port, this.config.connectTimeoutMs)
    const remoteReader = new BufferedSocketReader(remote)
    try {
      remote.write(initial)
      const probeStart = performance.now()
      const firstData = await remoteReader.readSome(1, this.config.directProbeTimeoutMs)
      const probeMs = Math.round(performance.now() - probeStart)
      remoteReader.detach()
      if (clientSocket.destroyed) {
        remote.destroy()
        throw new Error('клиент закрыл соединение до ответа сервера')
      }
      if (remember) {
        this.remember(key, 'direct', reason, { probeMs, protocol: 'auto' })
      }
      relaySockets(clientSocket, remote, {
        toClient: firstData,
        logger: this.logger,
        domain: key,
        route: 'direct',
        onClose: null,
      })
      return { probeMs, totalMs: Math.round(performance.now() - started) }
    } catch (err) {
      remoteReader.detach()
      remote.destroy()
      throw err
    }
  }

  /**
   * Bypass: подключаемся к вышестоящему SOCKS5 (ciadpi) и передаём ClientHello.
   */
  async openBypass(clientSocket, target, initial, key, { remember = false, reason = 'bypass' } = {}) {
    const started = performance.now()
    if (!this.upstream) throw new Error('byeDPI upstream не настроен')
    let connected
    try {
      connected = await connectViaSocks5({
        proxyHost: this.upstream.host,
        proxyPort: this.upstream.port,
        targetHost: target.host,
        targetPort: target.port,
        timeoutMs: this.config.connectTimeoutMs,
      })
    } catch (err) {
      throw new Error(`ByeDPI (${this.upstream.host}:${this.upstream.port}) недоступен: ${errorMessage(err)}`)
    }
    const upstream = connected.socket
    if (clientSocket.destroyed) {
      upstream.destroy()
      throw new Error('клиент закрыл соединение до подключения к ByeDPI')
    }
    upstream.write(initial)
    if (connected.leftover?.length) clientSocket.write(connected.leftover)
    if (remember) {
      this.remember(key, 'bypass', reason, { upstream: `${this.upstream.host}:${this.upstream.port}` })
    }
    const connectMs = Math.round(performance.now() - started)
    relaySockets(clientSocket, upstream, {
      toClient: Buffer.alloc(0),
      logger: this.logger,
      domain: key,
      route: 'bypass',
      onClose: null,
    })
    return { connectMs }
  }
}

export function relaySockets(client, remote, { toClient, logger, domain, route }) {
  let finished = false
  const finish = (reason, destroy = false) => {
    if (finished) return
    finished = true
    if (destroy) {
      try { client.destroy() } catch {}
      try { remote.destroy() } catch {}
    }
  }
  client.on('error', (err) => {
    logger?.debug('relay client error', { domain, route, error: errorMessage(err) })
    finish('client-error', true)
  })
  remote.on('error', (err) => {
    if (err?.code !== 'ECONNRESET' && err?.code !== 'EPIPE') {
      logger?.debug('relay remote error', { domain, route, error: errorMessage(err) })
    }
    finish('remote-error', true)
  })
  client.once('close', () => {
    if (!remote.destroyed) remote.destroy()
    finished = true
  })
  remote.once('close', () => {
    if (!client.destroyed) client.destroy()
    finished = true
  })
  if (toClient?.length) client.write(toClient)
  client.pipe(remote)
  remote.pipe(client)
  client.resume()
  remote.resume()
}
