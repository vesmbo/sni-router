import { BufferedSocketReader } from './bufsocket.mjs'
import { acceptSocksClient, connectTcp, connectViaSocks5, socksReply } from './socks.mjs'
import { classifyInitial } from './sni.mjs'
import { domainMatches, errorMessage, formatHostPort, httpBaseFor, normalizeDomain, validateDomain, VERSION } from './util.mjs'
import { applyManualModeToConfig, pacProxyFor, saveConfig, validateConfig } from './config.mjs'

const MAX_CACHE_ENTRIES = 2000

function waitFirstResponse(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      socket.removeListener('end', onEnd)
    }
    const fail = (message) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(message))
    }
    const onData = (chunk) => {
      if (settled) return
      settled = true
      cleanup()
      socket.pause()
      resolve(chunk)
    }
    const onError = (err) => fail(errorMessage(err))
    const onClose = () => fail('соединение закрыто без ответа')
    const onEnd = () => fail('соединение закрыто без ответа')
    timer = setTimeout(() => fail(`нет ответа за ${timeoutMs} мс`), timeoutMs)
    timer.unref?.()
    socket.once('data', onData)
    socket.once('error', onError)
    socket.once('close', onClose)
    socket.once('end', onEnd)
    socket.resume()
  })
}

export class Router {
  constructor({
    config,
    logger,
    getCiadpiInfo = () => ({}),
    resolveBypassUpstream = () => null,
    getStrategyInfo = () => null,
    antizapret = null,
    getAntizapretInfo = null,
    getBypassCandidates = () => [],
  }) {
    this.config = config
    this.logger = logger
    this.getCiadpiInfo = getCiadpiInfo
    this.resolveBypassUpstream = resolveBypassUpstream
    this.getStrategyInfo = getStrategyInfo
    this.antizapret = antizapret
    this.getAntizapretInfo = getAntizapretInfo
    this.getBypassCandidates = getBypassCandidates
    const { listen, httpListen, upstream } = validateConfig(config)
    this.listen = listen
    this.httpListen = httpListen
    this.upstream = upstream
    this.pacProxy = pacProxyFor(config)
    this.cache = new Map()
    this.recent = []
    this.startedAt = Date.now()
    this.stats = { connections: 0, direct: 0, bypass: 0, antizapret: 0, fallbacks: 0, errors: 0, active: 0 }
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
    if (this.cache.has(key)) {
      this.cache.delete(key)
    } else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      this.pruneCache(now)
      while (this.cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = this.cache.keys().next().value
        if (oldest === undefined) break
        this.cache.delete(oldest)
      }
    }
    this.cache.set(key, entry)
  }

  pruneCache(now = Date.now()) {
    let removed = 0
    for (const [key, entry] of this.cache) {
      if (!entry || Date.parse(entry.expiresAt) <= now) {
        this.cache.delete(key)
        removed++
      }
    }
    return removed
  }

  pushRecent(entry) {
    this.recent.unshift({ ts: new Date().toISOString(), ...entry })
    if (this.recent.length > 50) this.recent.length = 50
  }

  getRule(key) {
    const domain = normalizeDomain(key)
    if (!domain) return { mode: 'auto', forced: false, reason: 'no-domain' }
    const lists = [
      ['bypass', this.config.bypassDomains],
      ['direct', this.config.directDomains],
      ['antizapret', this.config.antizapretDomains],
    ]
    for (const [mode, list] of lists) {
      const match = (list || []).find((item) => normalizeDomain(item) === domain)
      if (match) return { mode, forced: true, reason: `config-${mode}:${normalizeDomain(match)}` }
    }
    for (const [mode, list] of lists) {
      const suffix = (list || []).find((item) => domainMatches(domain, item))
      if (suffix) return { mode, forced: true, reason: `config-${mode}:${normalizeDomain(suffix)}` }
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
    const result = applyManualModeToConfig(this.config, domain, rawMode)
    const { domain: d, mode } = result
    if (mode === 'auto') {
      for (const key of [...this.cache.keys()]) {
        if (domainMatches(key, d)) this.cache.delete(key)
      }
    } else {
      this.cache.delete(d)
    }
    await saveConfig(this.config)
    this.logger.info('manual mode updated', { domain: d, mode })
    return result
  }

  recheck(domain) {
    if (!domain) {
      const n = this.cache.size
      this.cache.clear()
      return n
    }
    const d = validateDomain(domain)
    let n = 0
    for (const key of [...this.cache.keys()]) {
      if (domainMatches(key, d) || domainMatches(d, key)) {
        this.cache.delete(key)
        n++
      }
    }
    return n
  }

  getObservedBypassDomains() {
    const out = new Set()
    for (const raw of this.config.bypassDomains || []) {
      const domain = normalizeDomain(raw)
      if (domain) out.add(domain)
    }
    const now = Date.now()
    for (const [domain, entry] of this.cache.entries()) {
      if (entry?.mode === 'bypass' && Date.parse(entry.expiresAt) > now) out.add(domain)
    }
    return [...out]
  }

  getStatus() {
    const now = Date.now()
    this.pruneCache(now)
    return {
      version: VERSION,
      uptimeSeconds: Math.floor((now - this.startedAt) / 1000),
      listen: formatHostPort(this.listen.host, this.listen.port),
      httpListen: formatHostPort(this.httpListen.host, this.httpListen.port),
      pacUrl: `${httpBaseFor(this.config)}/proxy.pac`,
      pacProxy: this.pacProxy,
      upstream: formatHostPort(this.upstream.host, this.upstream.port),
      ciadpi: this.getCiadpiInfo(),
      strategyManager: this.getStrategyInfo ? this.getStrategyInfo() : null,
      antizapret: this.getAntizapretInfo
        ? this.getAntizapretInfo()
        : (this.antizapret?.getInfo?.() || null),
      stats: { ...this.stats },
      settings: {
        directProbeTimeoutMs: this.config.directProbeTimeoutMs,
        cacheTtlSeconds: this.config.cacheTtlSeconds,
        bypassDomains: [...this.config.bypassDomains],
        directDomains: [...this.config.directDomains],
        antizapretDomains: [...this.config.antizapretDomains],
        byedpiProfileArgs: [...this.config.byedpi.profileArgs],
      },
      domains: [...this.cache.values()].filter((e) => Date.parse(e.expiresAt) > now).sort((a, b) => a.domain.localeCompare(b.domain)),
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
      const errors = []
      let fallbackCounted = false
      const countFallback = () => {
        if (fallbackCounted) return
        fallbackCounted = true
        this.stats.fallbacks++
      }
      const attempt = async (route, opts) => {
        this.stats[route]++
        try {
          if (route === 'direct') return await this.openDirect(clientSocket, target, initial, routeKey, opts)
          if (route === 'bypass') return await this.openBypass(clientSocket, target, initial, routeKey, opts)
          return await this.openAntizapret(clientSocket, target, initial, routeKey, opts)
        } catch (err) {
          this.stats[route] = Math.max(0, this.stats[route] - 1)
          throw err
        }
      }
      const succeed = (route, reason, info) => {
        this.pushRecent({ ...meta, route, reason, ...info })
        this.logger.info(`route=${route}`, { domain: routeKey, reason, forced: rule.forced, ...info })
      }

      if (rule.mode === 'bypass') {
        try {
          const info = await attempt('bypass', { remember: false, reason: rule.reason })
          succeed('bypass', rule.reason, info)
          return
        } catch (err) {
          if (rule.forced) throw err
          errors.push(`bypass: ${errorMessage(err)}`)
          this.logger.warn('cached bypass failed, trying direct', { domain: routeKey, error: errorMessage(err) })
          this.cache.delete(routeKey)
          countFallback()
        }
        // Раньше домен шёл через bypass, но upstream сейчас недоступен — пробуем direct.
        try {
          const info = await attempt('direct', { remember: true, reason: 'bypass-failed-direct-ok' })
          succeed('direct', 'bypass-failed', info)
          return
        } catch (err) {
          errors.push(`direct: ${errorMessage(err)}`)
          this.logger.warn('cached bypass/direct failed, trying antizapret', { domain: routeKey, error: errorMessage(err) })
        }
        try {
          const info = await attempt('antizapret', { remember: true, reason: 'bypass-direct-failed-antizapret-ok' })
          succeed('antizapret', 'fallback', info)
          return
        } catch (err) {
          errors.push(`antizapret: ${errorMessage(err)}`)
          throw new Error(errors.join('; '))
        }
      }

      if (rule.mode === 'antizapret') {
        try {
          const info = await attempt('antizapret', { remember: false, reason: rule.reason })
          succeed('antizapret', rule.reason, info)
          return
        } catch (err) {
          if (rule.forced) throw err
          errors.push(`antizapret: ${errorMessage(err)}`)
          this.logger.warn('cached antizapret failed, trying direct', { domain: routeKey, error: errorMessage(err) })
          this.cache.delete(routeKey)
          countFallback()
        }
        try {
          const info = await attempt('direct', { remember: true, reason: 'antizapret-failed-direct-ok' })
          succeed('direct', 'antizapret-failed', info)
          return
        } catch (err) {
          errors.push(`direct: ${errorMessage(err)}`)
          this.logger.warn('cached antizapret/direct failed, trying bypass', { domain: routeKey, error: errorMessage(err) })
        }
        try {
          const info = await attempt('bypass', { remember: true, reason: 'antizapret-direct-failed-bypass-ok' })
          succeed('bypass', 'fallback', info)
          return
        } catch (err) {
          errors.push(`bypass: ${errorMessage(err)}`)
          throw new Error(errors.join('; '))
        }
      }

      if (rule.mode === 'direct') {
        try {
          const info = await attempt('direct', { remember: false, reason: rule.reason })
          succeed('direct', rule.reason, info)
          return
        } catch (err) {
          if (rule.forced) throw err
          errors.push(`direct: ${errorMessage(err)}`)
          this.logger.warn('cached direct failed, switching to bypass', { domain: routeKey, error: errorMessage(err) })
        }
      } else if (rule.mode === 'auto') {
        try {
          const info = await attempt('direct', { remember: true, reason: 'auto-direct' })
          succeed('direct', 'auto', info)
          return
        } catch (err) {
          errors.push(`direct: ${errorMessage(err)}`)
          this.logger.info('direct failed, trying bypass', { domain: routeKey, error: errorMessage(err) })
        }
      }

      // Сюда попадаем: auto после неудачи direct либо cached direct после ошибки.
      countFallback()
      try {
        const info = await attempt('bypass', {
          remember: !rule.forced,
          reason: rule.mode === 'auto' ? 'fallback-direct-failed' : `${rule.reason}-fallback`,
        })
        succeed('bypass', rule.mode === 'auto' ? 'fallback' : rule.reason, info)
        return
      } catch (err) {
        errors.push(`bypass: ${errorMessage(err)}`)
        this.logger.warn('bypass failed, trying antizapret', { domain: routeKey, error: errorMessage(err) })
      }

      countFallback()
      try {
        const info = await attempt('antizapret', {
          remember: !rule.forced,
          reason: rule.mode === 'auto' ? 'fallback-direct-bypass-failed' : `${rule.reason}-bypass-failed-antizapret`,
        })
        succeed('antizapret', rule.mode === 'auto' ? 'fallback' : rule.reason, info)
      } catch (err) {
        errors.push(`antizapret: ${errorMessage(err)}`)
        throw new Error(errors.join('; '))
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
    const selected = this.resolveBypassUpstream ? this.resolveBypassUpstream(key) : null
    const candidates = []
    const addCandidate = (host, port, strategy) => {
      if (!host || !port) return
      if (candidates.some((c) => c.host === host && c.port === port)) return
      candidates.push({ host, port, strategy: strategy || null })
    }
    const cached = this.cache.get(key)
    if (cached?.mode === 'bypass' && typeof cached.upstream === 'string') {
      const sep = cached.upstream.lastIndexOf(':')
      if (sep > 0) {
        const cachedHost = cached.upstream.slice(0, sep)
        const cachedPort = Number(cached.upstream.slice(sep + 1))
        if (cachedHost && Number.isInteger(cachedPort) && cachedPort > 0) {
          addCandidate(cachedHost, cachedPort, cached.strategy || null)
        }
      }
    }
    if (selected?.host && selected?.port) addCandidate(selected.host, selected.port, selected.strategy || null)
    const pool = this.getBypassCandidates ? this.getBypassCandidates(key) : []
    for (const item of Array.isArray(pool) ? pool : []) {
      if (item?.strategy && item.host && item.port) addCandidate(item.host, item.port, item.strategy)
    }
    if (this.upstream) addCandidate(this.upstream.host, this.upstream.port, null)
    if (!candidates.length) throw new Error('byeDPI upstream не настроен')
    const errors = []
    const probeMs = Math.max(500, Math.min(1500, (this.config.directProbeTimeoutMs || 600) * 2))
    for (const candidate of candidates) {
      const upstreamLabel = `${candidate.host}:${candidate.port}`
      let connected = null
      try {
        connected = await connectViaSocks5({
          proxyHost: candidate.host,
          proxyPort: candidate.port,
          targetHost: target.host,
          targetPort: target.port,
          timeoutMs: this.config.connectTimeoutMs,
        })
        const upstream = connected.socket
        if (clientSocket.destroyed) {
          upstream.destroy()
          throw new Error('клиент закрыл соединение до подключения к ByeDPI')
        }
        upstream.write(initial)
        let firstData = connected.leftover?.length ? connected.leftover : null
        if (!firstData) firstData = await waitFirstResponse(upstream, probeMs)
        const changed = !selected || candidate.host !== selected.host || candidate.port !== selected.port || (candidate.strategy || null) !== (selected.strategy || null)
        if (remember || changed) this.remember(key, 'bypass', reason, { upstream: upstreamLabel, strategy: candidate.strategy || null })
        const connectMs = Math.round(performance.now() - started)
        relaySockets(clientSocket, upstream, { toClient: firstData, logger: this.logger, domain: key, route: 'bypass', onClose: null })
        return { connectMs, upstream: upstreamLabel, strategy: candidate.strategy || null }
      } catch (err) {
        if (connected?.socket && !connected.socket.destroyed) connected.socket.destroy()
        if (clientSocket.destroyed) throw err
        const message = errorMessage(err)
        if (candidate.strategy) {
          this.logger.warn('strategy upstream failed, trying fallback', {
            domain: key, strategy: candidate.strategy, upstream: upstreamLabel, error: message,
          })
        } else {
          this.logger.debug('bypass upstream failed', { domain: key, upstream: upstreamLabel, error: message })
        }
        errors.push(`${candidate.strategy ? `${candidate.strategy} ` : ''}${upstreamLabel}: ${message}`)
      }
    }
    throw new Error(`ByeDPI недоступен: ${errors.join('; ')}`)
  }

  async openAntizapret(clientSocket, target, initial, key, { remember = false, reason = 'antizapret' } = {}) {
    if (!this.antizapret) throw new Error('Antizapret не настроен')
    const started = performance.now()
    const connected = await this.antizapret.connect(target.host, target.port, {
      timeoutMs: this.config.connectTimeoutMs,
    })
    const upstream = connected.socket
    if (clientSocket.destroyed) {
      upstream.destroy()
      throw new Error('клиент закрыл соединение до подключения к Antizapret')
    }
    upstream.write(initial)
    if (connected.leftover?.length) clientSocket.write(connected.leftover)
    const proxy = connected.proxy || 'antizapret'
    if (remember) {
      this.remember(key, 'antizapret', reason, { proxy, upstream: proxy })
    }
    const connectMs = Math.round(performance.now() - started)
    relaySockets(clientSocket, upstream, {
      toClient: Buffer.alloc(0),
      logger: this.logger,
      domain: key,
      route: 'antizapret',
      onClose: null,
    })
    return { connectMs, proxy, upstream: proxy }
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
