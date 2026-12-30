import net from 'node:net'
import { DEFAULT_ANALYZE_SINCE, DEFAULT_ANALYZE_TOP, buildReport, formatReport, readJournal, validateAnalyzeSince } from './analyzer.mjs'
import { AntizapretProxy } from './antizapret.mjs'
import { CiadpiManager } from './ciadpi.mjs'
import { StrategyManager } from './strategy-manager.mjs'
import { applyManualModeToConfig, configPath, loadConfig, normalizeManualMode, saveConfig, lastTestPath, validateConfig } from './config.mjs'
import { parseTarget } from './domain-scanner.mjs'
import { startHttpServer } from './http.mjs'
import { Router } from './router.mjs'
import { runStrategyTest } from './tester.mjs'
import { createLogger, errorMessage, formatHostPort, httpBaseFor, normalizeDomain, validateDomain, VERSION, writeJsonAtomic } from './util.mjs'

const BOOLEAN_FLAGS = new Set(['json', 'all', 'no-manage', 'no-scan', 'no-log', 'help', 'apply-best', 'url', 'version'])

export function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h') { flags.help = true; continue }
    if (arg === '--version') { flags.version = true; continue }
    if (!arg.startsWith('--')) { positionals.push(arg); continue }
    let key = arg.slice(2)
    let value
    const eq = key.indexOf('=')
    if (eq >= 0) {
      value = key.slice(eq + 1)
      key = key.slice(0, eq)
    } else if (!BOOLEAN_FLAGS.has(key) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      value = argv[++i]
    } else {
      value = true
    }
    if (flags[key] === undefined) flags[key] = value
    else if (Array.isArray(flags[key])) flags[key].push(value)
    else flags[key] = [flags[key], value]
  }
  return { positionals, flags }
}

function toList(value) {
  if (value === undefined || value === true) return []
  const arr = Array.isArray(value) ? value : [value]
  return arr.flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean)
}

function numberFlag(raw, name, fallback, { min, integer = false, exclusive = false } = {}) {
  if (raw === undefined) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || (exclusive ? n <= min : n < min)) {
    throw new Error(`флаг --${name} должен быть ${integer ? 'целым ' : ''}числом ${exclusive ? '>' : '>='} ${min}`)
  }
  return n
}

const DOMAIN_GROUPS = {
  youtube: ['www.youtube.com', 'm.youtube.com', 'i.ytimg.com', 'redirector.googlevideo.com'],
  googlevideo: ['redirector.googlevideo.com', 'rr1---sn-a5m7lnlz.googlevideo.com'],
  discord: ['discord.com', 'cdn.discordapp.com'],
  general: ['google.com', 'example.com', 'cloudflare.com'],
  all: ['www.youtube.com', 'm.youtube.com', 'i.ytimg.com', 'redirector.googlevideo.com', 'discord.com', 'google.com'],
}

function printHelp() {
  console.log(`sni-router ${VERSION} — умный SOCKS5-роутер direct/bypass для обхода SNI-DPI

Использование:
  sni-router daemon|run [--no-manage]
  sni-router test [--domains a.com,b.com | --group youtube] [--strategies name1,name2]
                 [--timeout 4] [--delay 500] [--requests 1] [--ciadpi PATH]
                 [--apply-best] [--json]
  sni-router status [--json]
  sni-router analyze [--since 24h] [--top 10] [--json] [--no-log]
  sni-router set <domain> <auto|direct|bypass|antizapret>
  sni-router recheck [domain]
  sni-router antizapret [status|refresh] [--json]
  sni-router antizapret add <url|domain>... [--no-scan] [--json]
  sni-router pac [--url]
  sni-router config

Команды:
  daemon     запустить SOCKS5-роутер, PAC/API HTTP-сервер, управляемый ciadpi и Antizapret fallback
  test       подобрать стратегию ByeDPI: проверяет домены через каждый профиль
  status     показать состояние демона, кэш доменов и последние маршруты
  analyze    разобрать работу демона и журнал: маршруты, проблемные домены, стратегии, ошибки
             --since <24h|7d|YYYY-MM-DD> период журнала, --top N — размер таблиц,
             --no-log — только /status без журнала, --json — машиночитаемый отчёт
  set        закрепить домен: auto (авто), direct (напрямую), bypass (через ByeDPI), antizapret (через HTTP-прокси из PAC)
  recheck    сбросить кэш домена (или всего кэша), чтобы перепроверить direct
  antizapret показать состояние Antizapret fallback, обновить PAC-прокси или добавить домены
             add <url|domain>... закрепляет домен в Antizapret и сканирует страницу:
             CDN и статика с других доменов (HTML/CSS) тоже добавляются
  pac        показать URL и содержимое proxy.pac
  config     показать путь и текущую конфигурацию

Переменные окружения:
  SNI_ROUTER_CONFIG_DIR   каталог конфигурации (по умолчанию ~/.config/sni-router)
  SNI_ROUTER_LOG_LEVEL    debug | info | warn | error (по умолчанию info)
`)
}

function apiBaseFromConfig(config) {
  return httpBaseFor(config)
}

async function fetchJson(url, options) {
  const res = await fetch(url, options)
  const text = await res.text()
  let data
  try { data = JSON.parse(text) } catch { throw new Error(`неожиданный ответ ${res.status}: ${text.slice(0, 200)}`) }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

function fmtSeconds(total) {
  if (!Number.isFinite(total)) return '—'
  const s = Math.max(0, Math.floor(total))
  if (s < 60) return `${s}с`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}м ${s % 60}с`
  const h = Math.floor(m / 60)
  return `${h}ч ${m % 60}м`
}

function printTable(rows, headers) {
  const all = [headers, ...rows]
  const widths = headers.map((_, i) => Math.max(...all.map((r) => String(r[i] ?? '').length)))
  const line = (r) => r.map((c, i) => String(c ?? '').padEnd(widths[i])).join('  ')
  console.log(line(headers))
  console.log(widths.map((w) => '─'.repeat(w)).join('  '))
  for (const row of rows) console.log(line(row))
}

async function cmdDaemon(flags) {
  const config = await loadConfig()
  validateConfig(config)
  if (flags['no-manage']) config.byedpi.manage = false
  const logger = createLogger('daemon')
  const ciadpi = new CiadpiManager({ config, logger: createLogger('ciadpi') })
  const antizapret = new AntizapretProxy({ config, logger: createLogger('antizapret') })
  let strategyManager
  const router = new Router({
    config,
    logger: createLogger('router'),
    getCiadpiInfo: () => ciadpi.info(),
    resolveBypassUpstream: (domain) => strategyManager?.resolveBypassUpstream(domain) || null,
    getStrategyInfo: () => strategyManager?.getInfo() || null,
    getBypassCandidates: () => strategyManager?.listRunningStrategies() || [],
    antizapret,
    getAntizapretInfo: () => antizapret.getInfo(),
  })
  strategyManager = new StrategyManager({
    config,
    logger: createLogger('strategy'),
    getDomains: () => router.getObservedBypassDomains(),
  })

  const applyStrategy = async (name) => {
    const found = config.strategies.find((s) => s.name === name)
    if (!found) throw new Error(`стратегия не найдена: ${name}`)
    config.byedpi.profileArgs = [...found.args]
    await saveConfig(config)
    let restarted = false
    if (config.byedpi.manage) restarted = await ciadpi.restart()
    return { name: found.name, profileArgs: [...found.args], restarted }
  }
  const httpServer = await startHttpServer({ router, config, logger: createLogger('http'), applyStrategy, strategyManager, antizapret })
  const httpBase = httpBaseFor(config)
  logger.info('HTTP API/PAC запущен', { url: httpBase, pac: `${httpBase}/proxy.pac` })

  const socksServer = net.createServer((socket) => {
    const clientInfo = `${socket.remoteAddress || ''}:${socket.remotePort || ''}`
    router.handleClient(socket, clientInfo).catch((err) => logger.error('handleClient crashed', { error: errorMessage(err) }))
  })
  await new Promise((resolve, reject) => {
    socksServer.once('error', reject)
    socksServer.listen(router.listen.port, router.listen.host, () => {
      socksServer.removeListener('error', reject)
      resolve()
    })
  })
  socksServer.on('error', (err) => logger.error('SOCKS5 server error', { error: errorMessage(err) }))
  logger.info('SOCKS5-роутер запущен', { listen: formatHostPort(router.listen.host, router.listen.port), upstream: formatHostPort(router.upstream.host, router.upstream.port), proxy: router.pacProxy })

  await ciadpi.start()
  await strategyManager.start()
  try {
    await antizapret.start()
  } catch (err) {
    logger.warn('Antizapret не запущен', { error: errorMessage(err) })
  }
  const azInfo = antizapret.getInfo()
  if (azInfo.enabled && azInfo.proxyCount > 0) {
    logger.info('Antizapret fallback готов', {
      proxies: azInfo.proxyCount,
      lastRefreshAt: azInfo.lastRefreshAt,
      lastError: azInfo.lastError,
    })
  } else if (azInfo.enabled) {
    logger.warn('Antizapret включён, но прокси из PAC не загружены', { lastError: azInfo.lastError })
  }

  let strategyInitialTimer = null
  let strategyTimer = null
  const checkCfg = config.strategyCheck || {}
  if (checkCfg.enabled !== false) {
    const initialMs = Math.max(0, Number(checkCfg.initialDelaySeconds ?? 30) * 1000)
    const intervalMs = Math.max(10, Number(checkCfg.intervalSeconds ?? 3600) * 1000)
    const runStrategyCheck = async (trigger) => {
      try {
        const result = await strategyManager.runCheck()
        logger.info('плановая проверка стратегий завершена', { trigger, ...result })
      } catch (err) {
        logger.warn('плановая проверка стратегий не удалась', { trigger, error: errorMessage(err) })
      }
    }
    strategyInitialTimer = setTimeout(() => void runStrategyCheck('initial'), initialMs)
    strategyInitialTimer.unref?.()
    strategyTimer = setInterval(() => void runStrategyCheck('interval'), intervalMs)
    strategyTimer.unref?.()
  }
  if (ciadpi.info().listening) logger.info('готово: браузер → ', { pac: `${httpBase}/proxy.pac`, socks: formatHostPort(router.listen.host, router.listen.port) })
  else logger.warn('демон работает, но ciadpi пока не слушает upstream; direct-маршрут будет работать, bypass — нет', { upstream: formatHostPort(router.upstream.host, router.upstream.port) })

  let shuttingDown = false
  const shutdown = async (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info('остановка', { signal })
    try { socksServer.close() } catch {}
    try { httpServer.close() } catch {}
    if (strategyInitialTimer) clearTimeout(strategyInitialTimer)
    if (strategyTimer) clearInterval(strategyTimer)
    await antizapret.stop()
    await strategyManager.stop()
    await ciadpi.stop()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

async function cmdTest(flags) {
  const config = await loadConfig()
  let domains = toList(flags.domains)
  if (!domains.length) {
    const groups = toList(flags.group)
    if (groups.length) {
      for (const g of groups) {
        const list = DOMAIN_GROUPS[g.toLowerCase()]
        if (!list) throw new Error(`неизвестная группа доменов: ${g} (доступны: ${Object.keys(DOMAIN_GROUPS).join(', ')})`)
        domains.push(...list)
      }
    } else {
      domains = [...DOMAIN_GROUPS.youtube]
    }
  }
  domains = [...new Set(domains)]
  const requested = toList(flags.strategies)
  let strategies = config.strategies
  if (requested.length) {
    strategies = requested.map((name) => {
      const found = config.strategies.find((s) => s.name === name)
      if (!found) throw new Error(`стратегия не найдена: ${name} (есть: ${config.strategies.map((s) => s.name).join(', ')})`)
      return found
    })
  }
  const timeoutMs = Math.round(numberFlag(flags.timeout, 'timeout', 4, { min: 0, exclusive: true }) * 1000)
  const delayMs = numberFlag(flags.delay, 'delay', 500, { min: 0, integer: true })
  const requests = numberFlag(flags.requests, 'requests', 1, { min: 1, integer: true })
  const logger = createLogger('test', flags.json ? 'warn' : 'warn')
  if (!flags.json) {
    console.log(`Тест стратегий: домены=${domains.join(', ')}; стратегий=${strategies.length}; timeout=${timeoutMs} мс; ciadpi=${flags.ciadpi || config.byedpi.bin}`)
  }
  const result = await runStrategyTest({
    config,
    logger,
    domains,
    strategies,
    timeoutMs,
    requests,
    delayMs,
    ciadpiBin: flags.ciadpi || config.byedpi.bin,
    onProgress: ({ index, total, result: r }) => {
      const pct = r.successPercentage.toFixed(1).padStart(5)
      const t = r.medianTlsMs === null ? '—' : `${r.medianTlsMs}мс`
      console.error(`[${index}/${total}] ${r.strategy.name.padEnd(26)} ${r.successCount}/${r.total} ${pct}%  ${t}`)
    },
  })
  await writeJsonAtomic(lastTestPath(), result)
  if (flags['apply-best'] && result.best) {
    config.byedpi.profileArgs = [...result.best.strategy.args]
    await saveConfig(config)
  }
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log('')
    printTable(
      result.results.map((r, i) => [
        i + 1,
        r.strategy.name,
        `${r.successCount}/${r.total}`,
        `${r.successPercentage.toFixed(1)}%`,
        r.medianTlsMs === null ? '—' : `${r.medianTlsMs} мс`,
        r.medianTotalMs === null ? '—' : `${r.medianTotalMs} мс`,
        r.strategy.args.join(' '),
      ]),
      ['#', 'Стратегия', 'Успех', '%', 'TLS медиана', 'Полное вр.', 'Аргументы'],
    )
    if (result.best) {
      console.log(`\nЛучшая: ${result.best.strategy.name} (${result.best.strategy.args.join(' ')}) — ${result.best.successPercentage.toFixed(1)}%`)
      if (flags['apply-best']) console.log(`Профиль byedpi.profileArgs обновлён в ${configPath()}`)
      else console.log('Чтобы применить её как профиль роутера, добавьте --apply-best (или пропишите args в config.json).')
    } else {
      console.log('\nНи одна стратегия не дала успешного HTTPS-ответа. Проверьте доступность сети и ciadpi.')
    }
    console.log(`Результат сохранён: ${lastTestPath()}`)
  }
}

async function cmdStatus(flags) {
  const config = await loadConfig()
  const base = apiBaseFromConfig(config)
  let status
  try {
    status = await fetchJson(`${base}/status`)
  } catch (err) {
    console.error(`Демон sni-router не отвечает на ${base}: ${errorMessage(err)}`)
    console.error('Запустите: sni-router daemon')
    process.exitCode = 1
    return
  }
  if (flags.json) {
    console.log(JSON.stringify(status, null, 2))
    return
  }
  console.log(`sni-router ${status.version}  uptime ${fmtSeconds(status.uptimeSeconds)}`)
  console.log(`SOCKS5: ${status.listen}  PAC: ${status.pacUrl}  proxy=${status.pacProxy}`)
  console.log(`ByeDPI upstream: ${status.upstream}  managed=${status.ciadpi.managed}  listening=${status.ciadpi.listening}  pid=${status.ciadpi.pid ?? '—'}  restarts=${status.ciadpi.restarts}`)
  console.log(`Статистика: connections=${status.stats.connections} direct=${status.stats.direct} bypass=${status.stats.bypass} antizapret=${status.stats.antizapret ?? 0} fallbacks=${status.stats.fallbacks} errors=${status.stats.errors} active=${status.stats.active}`)
  console.log(`Настройки: probe=${status.settings.directProbeTimeoutMs}мс ttl=${status.settings.cacheTtlSeconds}с profile=${status.settings.byedpiProfileArgs.join(' ')}`)
  console.log(`Ручные правила: bypass=[${status.settings.bypassDomains.join(', ')}] direct=[${status.settings.directDomains.join(', ')}] antizapret=[${(status.settings.antizapretDomains || []).join(', ')}]`)
  const az = status.antizapret
  if (az) {
    const proxies = Array.isArray(az.proxies) && az.proxies.length ? az.proxies.join(', ') : '—'
    console.log(`Antizapret fallback: enabled=${az.enabled} прокси=${az.proxyCount ?? 0} [${proxies}] обновлён=${az.lastRefreshAt || '—'}${az.lastError ? ` ошибка=${az.lastError}` : ''}`)
  }
  const sm = status.strategyManager
  if (sm) {
    const pool = Array.isArray(sm.pool) ? sm.pool : []
    console.log(`Стратегии по доменам: проверка=${sm.lastCheckAt || '—'} running=${sm.running} пул=${pool.filter((p) => p.listening).length}/${pool.length}`)
    const entries = sm.domains && typeof sm.domains === 'object' ? Object.entries(sm.domains) : []
    if (entries.length) {
      printTable(entries.map(([domain, e]) => [
        domain,
        e.strategy || '—',
        e.successPercentage !== undefined ? `${e.successPercentage}%` : '—',
        e.medianTlsMs !== undefined ? `${e.medianTlsMs} мс` : '—',
        e.checkedAt || '—',
      ]), ['Домен', 'Стратегия', 'Успех', 'TLS', 'Проверено'])
    } else {
      console.log('Назначений стратегий пока нет.')
    }
  }
  console.log('')
  if (status.domains.length) {
    printTable(
      status.domains.map((d) => {
        const left = Math.max(0, Math.round((Date.parse(d.expiresAt) - Date.now()) / 1000))
        return [d.domain, d.mode, d.reason, d.probeMs !== undefined ? `${d.probeMs} мс` : d.connectMs !== undefined ? `${d.connectMs} мс` : '—', fmtSeconds(left)]
      }),
      ['Домен', 'Маршрут', 'Причина', 'Время', 'TTL осталось'],
    )
  } else {
    console.log('Кэш доменов пуст.')
  }
  if (status.recent.length) {
    console.log('\nПоследние подключения:')
    printTable(
      status.recent.slice(0, 10).map((r) => [r.ts.slice(11, 19), r.domain, r.route, r.reason || '', r.probeMs !== undefined ? `${r.probeMs} мс` : r.connectMs !== undefined ? `${r.connectMs} мс` : '—']),
      ['Время', 'Домен', 'Маршрут', 'Причина', 'Задержка'],
    )
  }
}

async function cmdAnalyze(flags) {
  const config = await loadConfig()
  const base = apiBaseFromConfig(config)
  const top = numberFlag(flags.top, 'top', DEFAULT_ANALYZE_TOP, { min: 1, integer: true })
  const since = validateAnalyzeSince(flags.since === undefined ? DEFAULT_ANALYZE_SINCE : flags.since)
  let status
  try {
    status = await fetchJson(`${base}/status`)
  } catch (err) {
    console.error(`Демон sni-router не отвечает на ${base}: ${errorMessage(err)}`)
    console.error('Запустите: sni-router daemon')
    process.exitCode = 1
    return
  }
  let antizapret = null
  try {
    antizapret = await fetchJson(`${base}/antizapret`)
  } catch {
    antizapret = status.antizapret || null
  }
  let strategyState = null
  try {
    strategyState = await fetchJson(`${base}/strategy-state`)
  } catch {
    strategyState = status.strategyManager || null
  }
  let log
  if (flags['no-log']) {
    log = { available: false, skipped: true, error: null, text: '' }
  } else {
    log = readJournal({ since })
  }
  const report = buildReport({ status, antizapret, strategyState, log, since, top })
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(formatReport(report, { top }))
}

function isConnectionRefused(err) {
  const codes = new Set(['ECONNREFUSED'])
  const seen = new Set()
  const stack = [err]
  while (stack.length) {
    const current = stack.pop()
    if (!current || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    if (codes.has(current.code)) return true
    if (Array.isArray(current.errors)) stack.push(...current.errors)
    if (current.cause) stack.push(current.cause)
  }
  return false
}

async function cmdSet(flags, positionals) {
  const config = await loadConfig()
  const base = apiBaseFromConfig(config)
  const domain = positionals[0]
  const modeRaw = positionals[1]
  if (!domain || !modeRaw) throw new Error('использование: sni-router set <domain> <auto|direct|bypass|antizapret>')
  const d = validateDomain(domain)
  const mode = normalizeManualMode(modeRaw)
  try {
    const result = await fetchJson(`${base}/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: d, mode }),
    })
    console.log(`Домен ${result.domain}: режим ${result.mode} сохранён в ${configPath()}`)
    return
  } catch (err) {
    if (!isConnectionRefused(err)) throw err
  }
  // Демон не запущен — перечитываем свежий config.json, чтобы не затереть изменения других команд.
  const latest = await loadConfig()
  const result = applyManualModeToConfig(latest, d, mode)
  await saveConfig(latest)
  console.log(`Демон не запущен; домен ${result.domain}: режим ${result.mode} сохранён в ${configPath()}`)
}

async function cmdRecheck(flags, positionals) {
  const config = await loadConfig()
  const base = apiBaseFromConfig(config)
  const domain = positionals[0] ? validateDomain(positionals[0]) : undefined
  const result = await fetchJson(`${base}/recheck`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(domain ? { domain } : {}),
  })
  console.log(domain ? `Кэш ${result.domain} сброшен (записей: ${result.cleared})` : `Кэш очищен (записей: ${result.cleared})`)
}

function printAntizapretInfo(info) {
  const proxies = Array.isArray(info.proxies) && info.proxies.length ? info.proxies.join(', ') : '—'
  console.log(`Antizapret fallback: enabled=${info.enabled} прокси=${info.proxyCount ?? 0} [${proxies}] обновлён=${info.lastRefreshAt || '—'}${info.refreshing ? ' (идёт обновление)' : ''}${info.lastError ? ` ошибка=${info.lastError}` : ''}`)
}

async function cmdAntizapretAdd(flags, rawTargets, config) {
  const base = apiBaseFromConfig(config)
  const targets = rawTargets.map((raw) => ({ raw, ...parseTarget(raw) }))
  const scan = !flags['no-scan']
  const results = []
  let offline = false
  let offlineConfig = null

  for (const target of targets) {
    if (!offline) {
      try {
        const result = await fetchJson(`${base}/antizapret/add`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target: target.raw, scan }),
        })
        results.push(result)
        continue
      } catch (err) {
        if (!isConnectionRefused(err)) throw err
        offline = true
      }
    }

    if (!offlineConfig) offlineConfig = await loadConfig()
    const initial = new Set((offlineConfig.antizapretDomains || []).map(normalizeDomain))
    const applied = applyManualModeToConfig(offlineConfig, target.domain, 'antizapret')
    const rootAdded = !initial.has(applied.domain)
    await saveConfig(offlineConfig)
    results.push({
      ok: true,
      target: target.raw,
      url: target.url,
      domain: applied.domain,
      rootAdded,
      rootProbe: null,
      scanned: false,
      pageUrl: null,
      discovered: [],
      added: [],
      existing: [],
      routes: [],
      stylesheetsScanned: 0,
      scanError: null,
      errors: [],
      warning: 'демон не запущен: проверка маршрутов и сканирование зависимостей недоступны, сохранён только корневой домен',
    })
  }

  const ok = results.every((r) => r.ok !== false)
  if (flags.json) {
    console.log(JSON.stringify({ ok, offline, results }, null, 2))
    return
  }

  for (const r of results) {
    if (r.ok === false) {
      console.log(`${r.domain || r.target}: ошибка — ${r.error || 'не удалось добавить'}`)
      continue
    }
    const probe = r.rootProbe
      ? ` (Antizapret: ${r.rootProbe.ok ? `HTTP ${r.rootProbe.status}` : r.rootProbe.error}, ${r.rootProbe.ms} мс)`
      : ''
    console.log(`${r.domain}: ${r.rootAdded ? 'добавлен' : 'уже был'} в Antizapret${probe}`)
    if (r.warning) console.log(`  ${r.warning}`)
    if (flags['no-scan']) {
      console.log('  сканирование страницы отключено (--no-scan)')
      continue
    }
    if (r.scanError) {
      console.log(`  не удалось просканировать ${r.url}: ${r.scanError}`)
      continue
    }
    if (!r.discovered.length) {
      console.log(`  страница ${r.pageUrl}: внешних CDN/статики на других доменах не найдено`)
      continue
    }
    console.log(`  страница ${r.pageUrl}: внешних доменов ${r.discovered.length} (CSS: ${r.stylesheetsScanned})`)
    for (const route of r.routes || []) {
      const mode = route.mode ? `, режим ${route.mode}` : ''
      const strategy = route.strategy ? `, стратегия ${route.strategy}` : ''
      if (route.route) {
        console.log(`  ${route.domain} → ${route.route}${strategy}${mode} (${route.status}, ${route.ms} мс)`)
      } else {
        console.log(`  ${route.domain} → рабочий маршрут не найден: ${route.error || 'ошибка проверки'} (оставлен auto)`)
      }
    }
    if (r.errors.length) console.log(`  не удалось загрузить CSS: ${r.errors.length}`)
  }
  if (offline) {
    console.log(`Демон не запущен: изменения сохранены в ${configPath()}.`)
  }
}

async function cmdAntizapret(flags, positionals) {
  const config = await loadConfig()
  const base = apiBaseFromConfig(config)
  const action = String(positionals[0] || 'status').toLowerCase()
  if (action === 'add') {
    const targets = positionals.slice(1)
    if (!targets.length) throw new Error('использование: sni-router antizapret add <url|domain>... [--no-scan] [--json]')
    await cmdAntizapretAdd(flags, targets, config)
    return
  }
  if (!['status', 'refresh'].includes(action)) {
    throw new Error('использование: sni-router antizapret [status|refresh] [--json] | antizapret add <url|domain>... [--no-scan] [--json]')
  }
  if (action === 'refresh') {
    const info = await fetchJson(`${base}/antizapret/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (flags.json) {
      console.log(JSON.stringify(info, null, 2))
      return
    }
    console.log('PAC обновлён.')
    printAntizapretInfo(info)
    return
  }
  const info = await fetchJson(`${base}/antizapret`)
  if (flags.json) {
    console.log(JSON.stringify(info, null, 2))
    return
  }
  printAntizapretInfo(info)
}

async function cmdPac(flags) {
  const config = await loadConfig()
  const base = apiBaseFromConfig(config)
  if (flags.url) {
    console.log(`${base}/proxy.pac`)
    return
  }
  const res = await fetch(`${base}/proxy.pac`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  console.log(`${base}/proxy.pac\n`)
  console.log(await res.text())
}

async function cmdConfig() {
  const config = await loadConfig()
  console.log(configPath())
  console.log(JSON.stringify(config, null, 2))
}

export async function main(argv) {
  const { positionals, flags } = parseArgs(argv)
  if (flags.version) {
    console.log(VERSION)
    return
  }
  const command = positionals[0]
  const rest = positionals.slice(1)
  if (!command || command === 'help' || flags.help) {
    printHelp()
    return
  }
  switch (command) {
    case 'daemon':
    case 'run':
      await cmdDaemon(flags)
      break
    case 'test':
      await cmdTest(flags)
      break
    case 'status':
      await cmdStatus(flags)
      break
    case 'analyze':
      await cmdAnalyze(flags)
      break
    case 'set':
      await cmdSet(flags, rest)
      break
    case 'recheck':
      await cmdRecheck(flags, rest)
      break
    case 'antizapret':
      await cmdAntizapret(flags, rest)
      break
    case 'pac':
      await cmdPac(flags)
      break
    case 'config':
      await cmdConfig()
      break
    default:
      console.error(`Неизвестная команда: ${command}\n`)
      printHelp()
      process.exitCode = 2
  }
}
