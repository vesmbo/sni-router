import {
  domainsFromUrls,
  fetchTextDirect,
  fetchViaConnect,
  fetchViaSocks,
  parseTarget,
  scanPage,
} from './domain-scanner.mjs'
import { matchAssignedDomain } from './strategy-manager.mjs'
import { domainMatches, errorMessage, normalizeDomain, nowIso, parseHostPort } from './util.mjs'

export const WORKFLOW_DEFAULTS = {
  directTimeoutMs: 2500,
  bypassTimeoutMs: 3000,
  antizapretTimeoutMs: 6000,
  bypassConcurrency: 4,
  probeMaxBytes: 64 * 1024,
}

function isOkStatus(status) {
  return Number.isInteger(status) && status >= 200 && status < 400
}

function elapsedSince(started) {
  return Math.round(performance.now() - started)
}

async function safeProbe(fn) {
  const started = performance.now()
  try {
    const result = await fn()
    return {
      ok: Boolean(result?.ok),
      status: result?.status ?? null,
      ms: result?.ms ?? elapsedSince(started),
      error: result?.error ?? null,
    }
  } catch (err) {
    return { ok: false, status: null, ms: elapsedSince(started), error: errorMessage(err) }
  }
}

export async function probeDirect(url, { timeoutMs = WORKFLOW_DEFAULTS.directTimeoutMs, userAgent, maxBytes = WORKFLOW_DEFAULTS.probeMaxBytes } = {}) {
  const started = performance.now()
  try {
    const res = await fetchTextDirect(url, { timeoutMs, userAgent, maxBytes, accept: '*/*' })
    const ok = isOkStatus(res.status)
    return { ok, status: res.status, ms: elapsedSince(started), error: ok ? null : `HTTP ${res.status}` }
  } catch (err) {
    return { ok: false, status: null, ms: elapsedSince(started), error: errorMessage(err) }
  }
}

export async function probeAntizapret(url, antizapret, { timeoutMs = WORKFLOW_DEFAULTS.antizapretTimeoutMs, userAgent, maxBytes = WORKFLOW_DEFAULTS.probeMaxBytes } = {}) {
  if (!antizapret) return { ok: false, status: null, ms: 0, error: 'Antizapret не подключён' }
  const started = performance.now()
  try {
    const res = await fetchViaConnect(url, async (host, port, connectOptions = {}) => {
      return antizapret.connect(host, port, { timeoutMs: connectOptions.timeoutMs ?? timeoutMs })
    }, { timeoutMs, userAgent, maxBytes, accept: '*/*' })
    const ok = isOkStatus(res.status)
    return { ok, status: res.status, ms: elapsedSince(started), error: ok ? null : `HTTP ${res.status}` }
  } catch (err) {
    return { ok: false, status: null, ms: elapsedSince(started), error: errorMessage(err) }
  }
}

export async function probeBypass(url, candidate, { timeoutMs = WORKFLOW_DEFAULTS.bypassTimeoutMs, userAgent, maxBytes = WORKFLOW_DEFAULTS.probeMaxBytes } = {}) {
  const started = performance.now()
  try {
    const res = await fetchViaSocks(url, {
      proxyHost: candidate.host,
      proxyPort: candidate.port,
      timeoutMs,
      userAgent,
      maxBytes,
      accept: '*/*',
    })
    const ok = isOkStatus(res.status)
    return { ok, status: res.status, ms: elapsedSince(started), error: ok ? null : `HTTP ${res.status}` }
  } catch (err) {
    return { ok: false, status: null, ms: elapsedSince(started), error: errorMessage(err) }
  }
}

async function collectBypassCandidates(strategyManager, domain) {
  if (!strategyManager) return []
  const out = []
  const seen = new Set()
  const add = (candidate) => {
    if (!candidate?.strategy || seen.has(candidate.strategy)) return
    if (!candidate.host || !candidate.port) return
    seen.add(candidate.strategy)
    out.push(candidate)
  }
  const running = () => (typeof strategyManager.listRunningStrategies === 'function' ? strategyManager.listRunningStrategies() : [])

  try {
    const assignedDomains = strategyManager.state?.domains || {}
    const matched = matchAssignedDomain(domain, assignedDomains)
    const assigned = matched ? assignedDomains[matched] : null
    if (assigned?.strategy) {
      let candidate = running().find((c) => c.strategy === assigned.strategy)
      if (!candidate && typeof strategyManager.ensureStrategyRunning === 'function') {
        try {
          await strategyManager.ensureStrategyRunning(assigned.strategy)
        } catch (err) {
          strategyManager.logger?.warn?.(`strategy start failed ${assigned.strategy}: ${errorMessage(err)}`)
        }
        candidate = running().find((c) => c.strategy === assigned.strategy)
      }
      if (candidate) add({ ...candidate, assigned: true })
    }
    for (const candidate of running()) add(candidate)
  } catch {}
  return out
}

async function probeAnyCandidate(url, candidates, probeBypassFn, { timeoutMs, concurrency = WORKFLOW_DEFAULTS.bypassConcurrency }) {
  if (!candidates.length) return null
  let next = 0
  let found = null
  const worker = async () => {
    while (!found && next < candidates.length) {
      const candidate = candidates[next++]
      const result = await safeProbe(() => probeBypassFn(url, candidate, { timeoutMs }))
      if (result.ok && !found) found = { ...candidate, ...result }
    }
  }
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), candidates.length) }, () => worker())
  await Promise.all(workers)
  return found
}

function isManuallyConfigured(config, domain) {
  const lists = [config?.antizapretDomains, config?.bypassDomains, config?.directDomains]
  return lists.some((list) => (Array.isArray(list) ? list : []).some((suffix) => domainMatches(domain, normalizeDomain(suffix))))
}

async function clearAssignedStrategy(strategyManager, domain) {
  if (!strategyManager) return
  if (typeof strategyManager.unassignStrategy === 'function') {
    await strategyManager.unassignStrategy(domain)
    return
  }
  if (strategyManager.state?.domains?.[domain]) {
    delete strategyManager.state.domains[domain]
    await strategyManager.saveState?.()
    await strategyManager.reconcile?.()
  }
}

async function routeDependency({ domain, url, router, config, antizapret, strategyManager, options }) {
  const checks = []
  const userAgent = config?.antizapret?.userAgent

  const direct = await safeProbe(() => options.probeDirect(url, {
    timeoutMs: options.directTimeoutMs,
    userAgent,
  }))
  checks.push({ route: 'direct', ...direct })
  if (direct.ok) {
    await router.setManualMode(domain, 'auto')
    await clearAssignedStrategy(strategyManager, domain)
    return { domain, url, route: 'direct', mode: 'auto', strategy: null, verified: true, status: direct.status, ms: direct.ms, checks }
  }

  let bypass = null
  const candidates = await collectBypassCandidates(strategyManager, domain)
  if (!candidates.length) {
    checks.push({ route: 'bypass', ok: false, status: null, ms: 0, error: 'нет запущенных стратегий bypass' })
  } else {
    bypass = await probeAnyCandidate(url, candidates, options.probeBypass, {
      timeoutMs: options.bypassTimeoutMs,
      concurrency: options.bypassConcurrency,
    })
    if (bypass) {
      checks.push({ route: 'bypass', ok: true, status: bypass.status, ms: bypass.ms, strategy: bypass.strategy, error: null })
    } else {
      checks.push({ route: 'bypass', ok: false, status: null, ms: 0, error: 'ни одна стратегия не загрузила ресурс' })
    }
  }
  if (bypass) {
    const strategyDef = typeof strategyManager.findStrategy === 'function' ? strategyManager.findStrategy(bypass.strategy) : null
    const entry = {
      strategy: bypass.strategy,
      args: [...(strategyDef?.args || [])],
      successPercentage: 100,
      medianTlsMs: bypass.ms ?? null,
      successCount: 1,
      total: 1,
      checkedAt: nowIso(),
    }
    if (typeof strategyManager.assignStrategy === 'function') {
      await strategyManager.assignStrategy(domain, entry)
    } else if (strategyManager.state) {
      strategyManager.state.domains[domain] = entry
      await strategyManager.saveState?.()
      await strategyManager.reconcile?.()
    }
    await router.setManualMode(domain, 'bypass')
    return { domain, url, route: 'bypass', mode: 'bypass', strategy: bypass.strategy, verified: true, status: bypass.status, ms: bypass.ms, checks }
  }

  const viaAntizapret = await safeProbe(() => options.probeAntizapret(url, antizapret, {
    timeoutMs: options.antizapretTimeoutMs,
    userAgent,
  }))
  checks.push({ route: 'antizapret', ...viaAntizapret })
  if (viaAntizapret.ok) {
    await router.setManualMode(domain, 'antizapret')
    await clearAssignedStrategy(strategyManager, domain)
    return { domain, url, route: 'antizapret', mode: 'antizapret', strategy: null, verified: true, status: viaAntizapret.status, ms: viaAntizapret.ms, checks }
  }

  let mode = 'kept'
  if (!isManuallyConfigured(config, domain)) {
    await router.setManualMode(domain, 'auto')
    await clearAssignedStrategy(strategyManager, domain)
    mode = 'auto'
  }
  const errors = checks.filter((c) => !c.ok).map((c) => `${c.route}: ${c.error || 'недоступен'}`).join('; ')
  return {
    domain,
    url,
    route: null,
    mode,
    strategy: null,
    verified: false,
    status: null,
    ms: null,
    checks,
    error: errors || 'нет рабочего маршрута',
  }
}

export async function addTargetToAntizapret({
  router,
  config,
  target,
  scan = true,
  fetchText = null,
  antizapret = null,
  strategyManager = null,
  probeDirect: probeDirectFn = probeDirect,
  probeAntizapret: probeAntizapretFn = probeAntizapret,
  probeBypass: probeBypassFn = probeBypass,
  directTimeoutMs = WORKFLOW_DEFAULTS.directTimeoutMs,
  bypassTimeoutMs = WORKFLOW_DEFAULTS.bypassTimeoutMs,
  antizapretTimeoutMs = WORKFLOW_DEFAULTS.antizapretTimeoutMs,
  bypassConcurrency = WORKFLOW_DEFAULTS.bypassConcurrency,
}) {
  const parsed = parseTarget(target)
  const matchedConfig = router?.config || config || {}
  const initialAntizapret = new Set((matchedConfig.antizapretDomains || config?.antizapretDomains || []).map(normalizeDomain))
  const rootAdded = !initialAntizapret.has(parsed.domain)
  const userAgent = config?.antizapret?.userAgent

  const rootProbe = await safeProbe(() => probeAntizapretFn(parsed.url, antizapret, {
    timeoutMs: antizapretTimeoutMs,
    userAgent,
  }))
  const rootProbeResult = { route: 'antizapret', ...rootProbe }
  if (!rootProbe.ok) {
    return {
      ok: false,
      error: `Antizapret не загрузил ${parsed.url}: ${rootProbe.error || 'ошибка проверки'}`,
      target: String(target),
      url: parsed.url,
      domain: parsed.domain,
      rootAdded: false,
      rootProbe: rootProbeResult,
      scanned: false,
      pageUrl: null,
      discovered: [],
      added: [],
      existing: [],
      routes: [],
      stylesheetsScanned: 0,
      scanError: null,
      errors: [],
    }
  }

  await router.setManualMode(parsed.domain, 'antizapret')
  await clearAssignedStrategy(strategyManager, parsed.domain)

  const routes = []
  const routeByDomain = new Map()
  const resourceUrlByDomain = new Map()
  const routeOptions = {
    probeDirect: probeDirectFn,
    probeAntizapret: probeAntizapretFn,
    probeBypass: probeBypassFn,
    directTimeoutMs,
    bypassTimeoutMs,
    antizapretTimeoutMs,
    bypassConcurrency,
  }

  const onUrls = async (urls) => {
    for (const raw of urls || []) {
      const found = domainsFromUrls([raw], parsed.domain, { maxDomains: 1 })
      if (!found.length) continue
      if (!resourceUrlByDomain.has(found[0])) resourceUrlByDomain.set(found[0], raw)
    }
  }
  const onDomains = async (fresh) => {
    for (const raw of fresh || []) {
      const domain = normalizeDomain(raw)
      if (!domain || routeByDomain.has(domain)) continue
      const url = resourceUrlByDomain.get(domain) || `https://${domain}/`
      let route
      try {
        route = await routeDependency({
          domain,
          url,
          router,
          config: matchedConfig,
          antizapret,
          strategyManager,
          options: routeOptions,
        })
      } catch (err) {
        route = {
          domain,
          url,
          route: null,
          mode: null,
          strategy: null,
          verified: false,
          status: null,
          ms: null,
          error: errorMessage(err),
        }
      }
      routeByDomain.set(domain, route)
      routes.push(route)
    }
  }

  let scanResult = null
  let scanError = null
  if (scan) {
    let scanFetch = fetchText
    if (!scanFetch) {
      const listen = parseHostPort(config.listen)
      const proxyHost = listen.host === '0.0.0.0' || listen.host === '::' ? '127.0.0.1' : listen.host
      const timeoutMs = Math.max(5000, Number(config.antizapret?.timeoutMs) || 8000)
      scanFetch = (url, options = {}) => fetchViaSocks(url, {
        proxyHost,
        proxyPort: listen.port,
        userAgent,
        timeoutMs,
        ...options,
      })
    }
    try {
      scanResult = await scanPage(parsed.url, {
        rootDomain: parsed.domain,
        fetchText: scanFetch,
        onUrls,
        onDomains,
      })
    } catch (err) {
      scanError = errorMessage(err)
    }
  }

  const discovered = scanResult ? scanResult.domains : [...routeByDomain.keys()].sort()
  return {
    ok: true,
    target: String(target),
    url: parsed.url,
    domain: parsed.domain,
    rootAdded,
    rootProbe: rootProbeResult,
    scanned: Boolean(scanResult),
    pageUrl: scanResult?.pageUrl || null,
    discovered,
    added: discovered.filter((domain) => !initialAntizapret.has(domain)),
    existing: discovered.filter((domain) => initialAntizapret.has(domain)),
    routes,
    stylesheetsScanned: scanResult?.stylesheetsScanned ?? 0,
    scanError,
    errors: scanResult?.errors || [],
  }
}
