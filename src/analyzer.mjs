import { spawnSync } from 'node:child_process'

export const DEFAULT_ANALYZE_SINCE = '24h'
export const DEFAULT_ANALYZE_TOP = 10
export const MAX_JOURNAL_LINES = 50000

const LOG_LINE_RE = /^(\d{4}-\d{2}-\d{2}T\S+)\s+(DEBUG|INFO|WARN|ERROR)\s+\[([^\]]+)\]\s?(.*)$/
const FIELD_RE = /^([A-Za-z_][A-Za-z0-9_.-]*)=/
const ROUTES = ['direct', 'bypass', 'antizapret']

export function validateAnalyzeSince(value = DEFAULT_ANALYZE_SINCE) {
  const raw = String(value ?? '').trim()
  const relative = /^\d+[smhdw]$/.test(raw)
  const date = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/.test(raw)
  if (!raw || (!relative && !date)) {
    throw new Error('флаг --since должен быть относительным периодом (например 24h, 7d) или датой YYYY-MM-DD[ HH:MM]')
  }
  return raw
}

export function journalSinceArg(value) {
  const raw = validateAnalyzeSince(value)
  const m = /^(\d+)([smhdw])$/.exec(raw)
  if (!m) return raw
  const units = { s: 'seconds', m: 'minutes', h: 'hours', d: 'days', w: 'weeks' }
  return `${m[1]} ${units[m[2]]} ago`
}

export function readJournal({ since = DEFAULT_ANALYZE_SINCE, maxLines = MAX_JOURNAL_LINES, unit = 'sni-router', spawn = spawnSync } = {}) {
  const args = ['--user', '-u', unit, '--since', journalSinceArg(since), '--no-pager', '-o', 'cat', '-n', String(maxLines)]
  const result = spawn('journalctl', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15000 })
  if (result.error) return { available: false, skipped: false, error: result.error.message || String(result.error), text: '', limit: maxLines }
  if (result.status !== 0) {
    const error = String(result.stderr || `journalctl завершился с кодом ${result.status}`).trim().slice(0, 300)
    return { available: false, skipped: false, error, text: '', limit: maxLines }
  }
  return { available: true, skipped: false, error: null, text: String(result.stdout || ''), limit: maxLines }
}

function parseFieldValue(rest, start) {
  const first = rest[start]
  if (first === '"') {
    let i = start + 1
    let escaped = false
    for (; i < rest.length; i++) {
      const ch = rest[i]
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === '"') break
    }
    const raw = rest.slice(start, Math.min(rest.length, i + 1))
    try { return { value: JSON.parse(raw), end: i + 1 } } catch { return { value: raw.slice(1, -1), end: i + 1 } }
  }
  if (first === '{' || first === '[') {
    const open = first
    const close = open === '{' ? '}' : ']'
    let depth = 0
    let inString = false
    let escaped = false
    let i = start
    for (; i < rest.length; i++) {
      const ch = rest[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') { inString = true; continue }
      if (ch === open) depth++
      else if (ch === close) {
        depth--
        if (depth === 0) { i++; break }
      }
    }
    const raw = rest.slice(start, i)
    try { return { value: JSON.parse(raw), end: i } } catch { return { value: raw, end: i } }
  }
  let end = start
  while (end < rest.length && !/\s/.test(rest[end])) end++
  return { value: rest.slice(start, end), end }
}

export function parseLogLine(line) {
  const m = LOG_LINE_RE.exec(String(line || '').trim())
  if (!m) return null
  const [, ts, level, scope, rest] = m
  const fields = {}
  let messageEnd = rest.length
  for (let i = 0; i < rest.length; i++) {
    if (i > 0 && !/\s/.test(rest[i - 1])) continue
    if (FIELD_RE.test(rest.slice(i))) { messageEnd = i; break }
  }
  const message = rest.slice(0, messageEnd).trim()
  let i = messageEnd
  while (i < rest.length) {
    while (i < rest.length && /\s/.test(rest[i])) i++
    if (i >= rest.length) break
    const fm = FIELD_RE.exec(rest.slice(i))
    if (!fm) {
      while (i < rest.length && !/\s/.test(rest[i])) i++
      continue
    }
    const key = fm[1]
    const parsed = parseFieldValue(rest, i + fm[0].length)
    fields[key] = parsed.value
    i = parsed.end
  }
  return { ts, level, scope, message, fields }
}

export function parseLogLines(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const parsed = parseLogLine(line)
    if (parsed) out.push(parsed)
  }
  return out
}

function asNumber(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function firstFinite(...values) {
  for (const value of values) {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return null
}

function medianOf(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return Math.round(value)
}

export function isFallbackReason(reason) {
  if (typeof reason !== 'string' || !reason) return false
  if (reason === 'fallback' || reason.includes('fallback')) return true
  if (reason.includes('-failed')) return true
  return false
}

function stripTargetPort(target) {
  const raw = String(target || '').trim()
  if (!raw) return ''
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    return (end > 0 ? raw.slice(1, end) : raw).toLowerCase()
  }
  const idx = raw.lastIndexOf(':')
  if (idx > 0 && /^\d+$/.test(raw.slice(idx + 1))) return raw.slice(0, idx).toLowerCase()
  return raw.toLowerCase()
}

export function categorizeError(text) {
  const s = String(text || '')
  const found = []
  if (/нет ответа за \d+ мс/i.test(s)) found.push('таймаут ответа ByeDPI')
  if (/таймаут\s+\d+\s*мс/i.test(s) || /timeout/i.test(s)) found.push('таймаут direct')
  if (/SOCKS5/i.test(s)) found.push('SOCKS5 ошибка')
  if (/CONNECT отклонён:\s*HTTP\/1\.1\s*403/i.test(s)) found.push('Antizapret CONNECT 403')
  else if (/Antizapret/i.test(s)) found.push('Antizapret недоступен')
  if (/ByeDPI недоступен/i.test(s)) found.push('ByeDPI: все кандидаты недоступны')
  if (!found.length && s.trim()) {
    const short = s.trim().length > 80 ? `${s.trim().slice(0, 77)}...` : s.trim()
    found.push(short)
  }
  return [...new Set(found)]
}

function portFromUpstream(upstream) {
  const raw = String(upstream || '')
  const idx = raw.lastIndexOf(':')
  if (idx < 0) return null
  const port = Number(raw.slice(idx + 1))
  return Number.isInteger(port) && port > 0 ? port : null
}

function ensureStrategy(map, name) {
  if (!map.has(name)) {
    map.set(name, {
      name,
      pool: false,
      listening: null,
      upstream: null,
      port: null,
      assignedDomains: 0,
      successes: 0,
      failures: 0,
      timeouts: 0,
      restarts: null,
      lastError: null,
      lastSuccessAt: null,
    })
  }
  return map.get(name)
}

function ensureDomain(map, name) {
  const key = String(name || '').trim().toLowerCase()
  if (!key) return null
  if (!map.has(key)) {
    map.set(key, {
      domain: key,
      attempts: 0,
      successes: 0,
      errors: 0,
      fallbacks: 0,
      strategyFailures: 0,
      timeouts: 0,
      routes: { direct: 0, bypass: 0, antizapret: 0 },
      lastRoute: null,
      lastReason: null,
      lastStrategy: null,
      lastUpstream: null,
      lastError: null,
      lastTs: null,
      latencies: [],
    })
  }
  return map.get(key)
}

export function buildReport({
  status = {},
  antizapret = null,
  strategyState = null,
  log = { available: false, skipped: false, error: 'журнал не передан', text: '' },
  since = DEFAULT_ANALYZE_SINCE,
  top = DEFAULT_ANALYZE_TOP,
  generatedAt = new Date().toISOString(),
} = {}) {
  const logAvailable = Boolean(log?.available)
  const logSkipped = Boolean(log?.skipped)
  const lines = String(log?.text || '').split(/\r?\n/).filter((line) => line.trim())
  const events = logAvailable ? parseLogLines(log?.text || '') : []
  const errorCategories = new Map()
  const addCategories = (text) => {
    for (const category of categorizeError(text)) {
      errorCategories.set(category, (errorCategories.get(category) || 0) + 1)
    }
  }

  const domains = new Map()
  const strategies = new Map()
  const logStats = {
    events: events.length,
    routeEvents: { direct: 0, bypass: 0, antizapret: 0 },
    fallbackRoutes: 0,
    strategyFailures: 0,
    connectionFailures: 0,
    directFailures: 0,
    antizapretFailures: 0,
  }
  const azLog = { routes: 0, failures: 0 }
  const scopes = {}

  const strategyInfo = strategyState || status?.strategyManager || null
  if (strategyInfo && typeof strategyInfo.domains === 'object' && strategyInfo.domains) {
    for (const entry of Object.values(strategyInfo.domains)) {
      if (entry?.strategy) ensureStrategy(strategies, entry.strategy).assignedDomains++
    }
  }
  if (Array.isArray(strategyInfo?.pool)) {
    for (const item of strategyInfo.pool) {
      const name = item?.strategy || String(item?.name || '').replace(/^strategy:/, '')
      if (!name) continue
      const s = ensureStrategy(strategies, name)
      s.pool = true
      s.listening = Boolean(item.listening)
      s.upstream = item.upstream || s.upstream
      s.port = portFromUpstream(item.upstream) ?? s.port
      s.restarts = item.restarts ?? s.restarts
      if (item.lastError && !s.lastError) s.lastError = item.lastError
    }
  }

  if (logAvailable) {
    for (const event of events) {
      scopes[event.scope] = (scopes[event.scope] || 0) + 1
      if (event.scope !== 'router') continue
      const f = event.fields || {}
      const message = event.message || ''
      const domainName = f.domain || (f.target ? stripTargetPort(f.target) : '')
      const domain = ensureDomain(domains, domainName)

      if (ROUTES.includes(f.route)) {
        const route = f.route
        logStats.routeEvents[route]++
        if (domain) {
          domain.attempts++
          domain.successes++
          domain.routes[route]++
          domain.lastRoute = route
          domain.lastReason = typeof f.reason === 'string' ? f.reason : null
          domain.lastStrategy = typeof f.strategy === 'string' ? f.strategy : null
          domain.lastUpstream = typeof f.upstream === 'string' ? f.upstream : null
          domain.lastTs = event.ts
          if (!domain.lastError) domain.lastError = null
          const latency = route === 'direct'
            ? firstFinite(f.totalMs, f.probeMs)
            : firstFinite(f.connectMs, f.totalMs, f.probeMs)
          if (latency !== null) domain.latencies.push(latency)
          if (isFallbackReason(f.reason)) {
            domain.fallbacks++
            logStats.fallbackRoutes++
          }
        }
        if (route === 'antizapret') azLog.routes++
        if (route === 'bypass' && typeof f.strategy === 'string' && f.strategy) {
          const s = ensureStrategy(strategies, f.strategy)
          s.successes++
          s.lastSuccessAt = event.ts
          if (typeof f.upstream === 'string') {
            s.upstream = f.upstream
            s.port = portFromUpstream(f.upstream) ?? s.port
          }
        }
        continue
      }

      if (/strategy upstream failed/i.test(message)) {
        logStats.strategyFailures++
        addCategories(f.error)
        if (domain) {
          domain.strategyFailures++
          if (/нет ответа|таймаут|timeout/i.test(String(f.error || ''))) domain.timeouts++
          domain.lastError = String(f.error || '')
          domain.lastTs = event.ts
        }
        if (typeof f.strategy === 'string' && f.strategy) {
          const s = ensureStrategy(strategies, f.strategy)
          s.failures++
          if (/нет ответа|таймаут|timeout/i.test(String(f.error || ''))) s.timeouts++
          s.lastError = String(f.error || '')
          if (typeof f.upstream === 'string') {
            s.upstream = f.upstream
            s.port = portFromUpstream(f.upstream) ?? s.port
          }
        }
        continue
      }

      if (/connection failed/i.test(message)) {
        logStats.connectionFailures++
        addCategories(f.error)
        if (/Antizapret/i.test(String(f.error || ''))) {
          azLog.failures++
          logStats.antizapretFailures++
        }
        if (domain) {
          domain.attempts++
          domain.errors++
          domain.lastRoute = 'error'
          domain.lastReason = null
          domain.lastError = String(f.error || '')
          domain.lastTs = event.ts
        }
        continue
      }

      if (/direct failed, trying bypass/i.test(message)) {
        logStats.directFailures++
        addCategories(f.error)
        if (domain) {
          if (/нет ответа|таймаут|timeout/i.test(String(f.error || ''))) domain.timeouts++
          domain.lastError = String(f.error || '')
          domain.lastTs = event.ts
        }
        continue
      }

      if (/Antizapret fallback failed/i.test(message)) {
        logStats.antizapretFailures++
        azLog.failures++
        addCategories(f.error)
        if (domain) {
          domain.lastError = String(f.error || '')
          domain.lastTs = event.ts
        }
      }
    }
  }

  const stats = status?.stats && typeof status.stats === 'object' ? { ...status.stats } : {}
  const routes = {
    connections: asNumber(stats.connections),
    direct: asNumber(stats.direct),
    bypass: asNumber(stats.bypass),
    antizapret: asNumber(stats.antizapret),
    fallbacks: asNumber(stats.fallbacks),
    errors: asNumber(stats.errors),
    active: asNumber(stats.active),
    cacheDomains: Array.isArray(status?.domains) ? status.domains.length : 0,
    recentCount: Array.isArray(status?.recent) ? status.recent.length : 0,
  }
  routes.routeTotal = routes.direct + routes.bypass + routes.antizapret
  routes.percentBase = routes.connections || routes.routeTotal

  const domainRows = [...domains.values()].map((d) => ({
    domain: d.domain,
    attempts: d.attempts,
    successes: d.successes,
    errors: d.errors,
    fallbacks: d.fallbacks,
    strategyFailures: d.strategyFailures,
    timeouts: d.timeouts,
    routes: d.routes,
    lastRoute: d.lastRoute,
    lastReason: d.lastReason,
    lastStrategy: d.lastStrategy,
    lastUpstream: d.lastUpstream,
    lastError: d.lastError,
    lastTs: d.lastTs,
    medianMs: medianOf(d.latencies),
    issueScore: d.errors * 100 + d.fallbacks * 10 + d.strategyFailures * 3 + (d.lastRoute === 'error' ? 50 : 0) + d.timeouts,
  }))
  domainRows.sort((a, b) => b.issueScore - a.issueScore || b.attempts - a.attempts || a.domain.localeCompare(b.domain))
  const problems = domainRows.filter((d) => d.errors > 0 || d.fallbacks > 0 || d.strategyFailures > 0 || d.timeouts > 0)

  const strategyRows = [...strategies.values()].map((s) => {
    let statusText
    if (!s.pool) statusText = s.assignedDomains > 0 ? 'нет в пуле' : 'есть в журнале'
    else if (!s.listening) statusText = 'не слушает'
    else if (s.failures > 0 && s.successes === 0) statusText = 'не отвечает'
    else if (s.failures > 0) statusText = 'есть сбои'
    else if (s.assignedDomains > 0) statusText = 'работает, назначена'
    else statusText = 'работает'
    return { ...s, statusText }
  })
  strategyRows.sort((a, b) => b.failures - a.failures || b.successes - a.successes || b.assignedDomains - a.assignedDomains || a.name.localeCompare(b.name))

  const errorBreakdown = [...errorCategories.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category))

  const azInfo = antizapret || status?.antizapret || null
  const ciadpi = status?.ciadpi && typeof status.ciadpi === 'object' ? status.ciadpi : null
  const pool = Array.isArray(strategyInfo?.pool) ? strategyInfo.pool : []
  const activePool = pool.filter((item) => item?.listening).length

  return {
    generatedAt,
    since,
    top,
    daemon: {
      version: status?.version || null,
      uptimeSeconds: asNumber(status?.uptimeSeconds),
      listen: status?.listen || null,
      httpListen: status?.httpListen || null,
      pacUrl: status?.pacUrl || null,
      pacProxy: status?.pacProxy || null,
      upstream: status?.upstream || null,
      ciadpi,
      poolActive: activePool,
      poolTotal: pool.length,
      stats: routes,
    },
    log: {
      available: logAvailable,
      skipped: logSkipped,
      error: log?.error || null,
      limit: Number(log?.limit) || MAX_JOURNAL_LINES,
      lines: lines.length,
      from: events.length ? events[0].ts : null,
      to: events.length ? events[events.length - 1].ts : null,
      ...logStats,
      scopes,
      errorBreakdown,
    },
    routes,
    domains: domainRows,
    problems,
    strategies: strategyRows,
    antizapret: azInfo
      ? {
          enabled: Boolean(azInfo.enabled),
          proxyCount: asNumber(azInfo.proxyCount),
          proxies: Array.isArray(azInfo.proxies) ? azInfo.proxies : [],
          lastRefreshAt: azInfo.lastRefreshAt || null,
          lastError: azInfo.lastError || null,
          refreshing: Boolean(azInfo.refreshing),
          statsRoutes: routes.antizapret,
          logRoutes: azLog.routes,
          logFailures: azLog.failures,
        }
      : null,
    recent: Array.isArray(status?.recent) ? status.recent : [],
    strategyState: {
      lastCheckAt: strategyInfo?.lastCheckAt || null,
      lastSummary: strategyInfo?.lastSummary || null,
      assignedDomains: strategyInfo?.domains && typeof strategyInfo.domains === 'object' ? Object.keys(strategyInfo.domains).length : 0,
    },
  }
}

function fmtUptime(total) {
  const s = Math.max(0, Math.floor(Number(total) || 0))
  if (s < 60) return `${s}с`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}м ${s % 60}с`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}ч ${m % 60}м`
  return `${Math.floor(h / 24)}д ${h % 24}ч`
}

function pct(part, base) {
  if (!base) return '0.0%'
  return `${((Number(part) || 0) * 100 / base).toFixed(1)}%`
}

function truncate(value, max = 80) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return '—'
  return s.length > max ? `${s.slice(0, max - 3)}...` : s
}

function timeShort(ts) {
  const s = String(ts || '')
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s.slice(11, 19)
  return s || '—'
}

function renderTable(headers, rows) {
  const all = [headers, ...rows]
  const widths = headers.map((_, i) => Math.max(...all.map((r) => String(r[i] ?? '').length)))
  const line = (r) => r.map((c, i) => String(c ?? '').padEnd(widths[i])).join('  ').trimEnd()
  return [line(headers), widths.map((w) => '─'.repeat(w)).join('  '), ...rows.map(line)]
}

function routeSummary(route, strategy, upstream) {
  if (route === 'bypass' && strategy) return `${route}/${strategy}`
  if (route === 'antizapret' && upstream) return `${route}/${upstream}`
  return route || '—'
}

export function formatReport(report, { top = report?.top ?? DEFAULT_ANALYZE_TOP } = {}) {
  const r = report
  const lines = []
  const daemon = r.daemon || {}
  const routes = r.routes || {}
  const log = r.log || {}
  const az = r.antizapret
  const limit = Math.max(1, Number(top) || DEFAULT_ANALYZE_TOP)

  lines.push(`sni-router analyze  версия ${daemon.version || '—'}  период: ${r.since}`)
  lines.push(`Сформировано: ${r.generatedAt}`)
  if (log.skipped) lines.push('Журнал: отключён (--no-log)')
  else if (!log.available) lines.push(`Журнал: недоступен${log.error ? ` (${truncate(log.error, 120)})` : ''}`)
  else {
    const range = log.from && log.to ? `${log.from} … ${log.to}` : 'событий нет'
    const cap = log.lines >= log.limit ? ` (достигнут лимит ${log.limit} строк — показаны последние)` : ''
    lines.push(`Журнал: доступен, строк ${log.lines}, событий ${log.events}, ${range}${cap}`)
  }
  lines.push('')

  lines.push('Демон')
  lines.push(`  Версия: ${daemon.version || '—'}   Uptime: ${fmtUptime(daemon.uptimeSeconds)}`)
  lines.push(`  SOCKS5: ${daemon.listen || '—'}   API: ${daemon.httpListen ? `http://${daemon.httpListen}` : '—'}`)
  if (daemon.pacUrl) lines.push(`  PAC: ${daemon.pacUrl}   proxy=${daemon.pacProxy || '—'}`)
  if (daemon.ciadpi) {
    const c = daemon.ciadpi
    lines.push(`  ByeDPI: ${c.listening ? 'listening' : 'не слушает'}   managed=${Boolean(c.managed)}   pid=${c.pid ?? '—'}   restarts=${c.restarts ?? 0}   upstream=${c.upstream || daemon.upstream || '—'}`)
  } else {
    lines.push(`  ByeDPI upstream: ${daemon.upstream || '—'}`)
  }
  if (az) {
    const proxies = az.proxies.length ? az.proxies.slice(0, 3).join(', ') : '—'
    lines.push(`  Antizapret: enabled=${az.enabled}   прокси=${az.proxyCount} [${proxies}]   refresh=${az.lastRefreshAt || '—'}${az.lastError ? `   ошибка=${truncate(az.lastError, 80)}` : ''}`)
  } else {
    lines.push('  Antizapret: нет данных')
  }
  lines.push(`  Стратегии в пуле: ${daemon.poolActive}/${daemon.poolTotal}   назначено доменов: ${r.strategyState?.assignedDomains ?? 0}   последняя проверка: ${r.strategyState?.lastCheckAt || '—'}`)
  lines.push('')

  lines.push('Маршруты (с момента запуска)')
  lines.push(`  Всего: ${routes.connections ?? 0}   direct: ${routes.direct ?? 0} (${pct(routes.direct, routes.percentBase)})   bypass: ${routes.bypass ?? 0} (${pct(routes.bypass, routes.percentBase)})   antizapret: ${routes.antizapret ?? 0} (${pct(routes.antizapret, routes.percentBase)})`)
  lines.push(`  Fallback: ${routes.fallbacks ?? 0}   Ошибки: ${routes.errors ?? 0}   Активных: ${routes.active ?? 0}   Кэш доменов: ${routes.cacheDomains ?? 0}`)
  if (log.available) {
    lines.push(`  Журнал: direct=${log.routeEvents?.direct ?? 0} bypass=${log.routeEvents?.bypass ?? 0} antizapret=${log.routeEvents?.antizapret ?? 0}   fallback-успехов=${log.fallbackRoutes ?? 0}   сбоев стратегий=${log.strategyFailures ?? 0}   ошибок соединений=${log.connectionFailures ?? 0}`)
  } else if (log.skipped) {
    lines.push('  Журнал: не анализировался (--no-log)')
  } else {
    lines.push('  Журнал: недоступен, статистика только из /status')
  }
  lines.push('')

  lines.push(`Проблемные домены (топ ${limit})`)
  if (!r.problems?.length) {
    lines.push(log.available ? '  не найдено' : '  нет данных журнала (анализ по /status.recent и счётчикам недоступен)')
  } else {
    const rows = r.problems.slice(0, limit).map((d) => [
      d.domain,
      String(d.attempts),
      routeSummary(d.lastRoute, d.lastStrategy, d.lastUpstream),
      String(d.errors),
      String(d.fallbacks),
      String(d.strategyFailures),
      truncate(d.lastError || d.lastReason || d.lastRoute || '—', 72),
    ])
    lines.push(...renderTable(['Домен', 'Попыток', 'Маршрут/стратегия', 'Ошибок', 'Fallback', 'Сбоев страт.', 'Последняя причина'], rows).map((l) => `  ${l}`))
  }
  lines.push('')

  lines.push(`Стратегии (топ ${limit})`)
  if (!r.strategies?.length) {
    lines.push('  нет данных')
  } else {
    const rows = r.strategies.slice(0, limit).map((s) => [
      s.name,
      s.port != null ? String(s.port) : '—',
      String(s.assignedDomains),
      String(s.successes),
      String(s.failures),
      s.statusText,
    ])
    lines.push(...renderTable(['Стратегия', 'Порт', 'Доменов', 'Успех', 'Ошибки', 'Статус'], rows).map((l) => `  ${l}`))
  }
  lines.push('')

  lines.push('Antizapret')
  if (az) {
    lines.push(`  Прокси: ${az.proxies.length ? az.proxies.slice(0, 3).join(', ') : '—'}   Последний refresh: ${az.lastRefreshAt || '—'}`)
    lines.push(`  Маршрутов (stats): ${az.statsRoutes}   В журнале: маршрутов ${az.logRoutes}, отказов ${az.logFailures}${az.lastError ? `   Ошибка: ${truncate(az.lastError, 80)}` : ''}`)
  } else {
    lines.push('  нет данных')
  }
  lines.push('')

  lines.push('Ошибки за период')
  if (!log.available) {
    lines.push(log.skipped ? '  журнал не анализировался (--no-log)' : '  журнал недоступен')
  } else if (!log.errorBreakdown?.length) {
    lines.push('  ошибок нет')
  } else {
    for (const item of log.errorBreakdown.slice(0, limit)) lines.push(`  ${item.category}: ${item.count}`)
  }
  lines.push('')

  const recent = Array.isArray(r.recent) ? r.recent.slice(0, limit) : []
  lines.push(`Последние события (${recent.length})`)
  if (!recent.length) {
    lines.push('  нет данных')
  } else {
    const rows = recent.map((e) => {
      const latency = firstFinite(e.connectMs, e.probeMs, e.totalMs)
      const result = [e.reason || e.route || '—', latency !== null ? `${latency} мс` : null].filter(Boolean).join(', ')
      return [
        timeShort(e.ts),
        e.domain || '—',
        e.route || '—',
        e.strategy || e.upstream || '—',
        result,
      ]
    })
    lines.push(...renderTable(['Время', 'Домен', 'Маршрут', 'Стратегия/upstream', 'Результат'], rows).map((l) => `  ${l}`))
  }
  return lines.join('\n')
}
