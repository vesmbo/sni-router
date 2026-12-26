import net from 'node:net'
import { CiadpiManager } from './ciadpi.mjs'
import { configPath, loadConfig, saveConfig, lastTestPath, validateConfig } from './config.mjs'
import { startHttpServer } from './http.mjs'
import { Router } from './router.mjs'
import { runStrategyTest } from './tester.mjs'
import { createLogger, errorMessage, normalizeDomain, parseHostPort, VERSION, writeJsonAtomic } from './util.mjs'

const BOOLEAN_FLAGS = new Set(['json', 'all', 'no-manage', 'help', 'apply-best', 'url', 'version'])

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
  sni-router daemon [--no-manage] [--config-json]
  sni-router test [--domains a.com,b.com | --group youtube] [--strategies name1,name2]
                 [--timeout 4] [--delay 500] [--requests 1] [--ciadpi PATH]
                 [--apply-best] [--json]
  sni-router status [--json]
  sni-router set <domain> <auto|direct|bypass>
  sni-router recheck [domain]
  sni-router pac [--url]
  sni-router config

Команды:
  daemon     запустить SOCKS5-роутер, PAC/API HTTP-сервер и управляемый ciadpi
  test       подобрать стратегию ByeDPI: проверяет домены через каждый профиль
  status     показать состояние демона, кэш доменов и последние маршруты
  set        закрепить домен: auto (авто), direct (всегда напрямую), bypass (всегда через ByeDPI)
  recheck    сбросить кэш домена (или всего кэша), чтобы перепроверить direct
  pac        показать URL и содержимое proxy.pac
  config     показать путь и текущую конфигурацию

Переменные окружения:
  SNI_ROUTER_CONFIG_DIR   каталог конфигурации (по умолчанию ~/.config/sni-router)
  SNI_ROUTER_LOG_LEVEL    debug | info | warn | error (по умолчанию info)
`)
}

function apiBaseFromConfig(config) {
  const { host, port } = parseHostPort(config.httpListen)
  const h = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  return `http://${h.includes(':') ? `[${h}]` : h}:${port}`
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
  const router = new Router({ config, logger: createLogger('router'), getCiadpiInfo: () => ciadpi.info() })

  const applyStrategy = async (name) => {
    const found = config.strategies.find((s) => s.name === name)
    if (!found) throw new Error(`стратегия не найдена: ${name}`)
    config.byedpi.profileArgs = [...found.args]
    await saveConfig(config)
    let restarted = false
    if (config.byedpi.manage) restarted = await ciadpi.restart()
    return { name: found.name, profileArgs: [...found.args], restarted }
  }
  const httpServer = await startHttpServer({ router, config, logger: createLogger('http'), applyStrategy })
  const httpListen = parseHostPort(config.httpListen)
  logger.info('HTTP API/PAC запущен', { url: `http://${httpListen.host}:${httpListen.port}`, pac: `http://${httpListen.host}:${httpListen.port}/proxy.pac` })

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
  logger.info('SOCKS5-роутер запущен', { listen: `${router.listen.host}:${router.listen.port}`, upstream: `${router.upstream.host}:${router.upstream.port}`, proxy: router.pacProxy })

  await ciadpi.start()
  if (ciadpi.info().listening) logger.info('готово: браузер → ', { pac: `http://${router.httpListen.host}:${router.httpListen.port}/proxy.pac`, socks: `${router.listen.host}:${router.listen.port}` })
  else logger.warn('демон работает, но ciadpi пока не слушает upstream; direct-маршрут будет работать, bypass — нет', { upstream: `${router.upstream.host}:${router.upstream.port}` })

  let shuttingDown = false
  const shutdown = async (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info('остановка', { signal })
    try { socksServer.close() } catch {}
    try { httpServer.close() } catch {}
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
  const timeoutMs = flags.timeout ? Number(flags.timeout) * 1000 : 4000
  const delayMs = flags.delay ? Number(flags.delay) : 500
  const requests = flags.requests ? Number(flags.requests) : 1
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
  if (flags.json || flags['config-json']) {
    console.log(JSON.stringify(status, null, 2))
    return
  }
  console.log(`sni-router ${status.version}  uptime ${fmtSeconds(status.uptimeSeconds)}`)
  console.log(`SOCKS5: ${status.listen}  PAC: ${status.pacUrl}  proxy=${status.pacProxy}`)
  console.log(`ByeDPI upstream: ${status.upstream}  managed=${status.ciadpi.managed}  listening=${status.ciadpi.listening}  pid=${status.ciadpi.pid ?? '—'}  restarts=${status.ciadpi.restarts}`)
  console.log(`Статистика: connections=${status.stats.connections} direct=${status.stats.direct} bypass=${status.stats.bypass} fallbacks=${status.stats.fallbacks} errors=${status.stats.errors} active=${status.stats.active}`)
  console.log(`Настройки: probe=${status.settings.directProbeTimeoutMs}мс ttl=${status.settings.cacheTtlSeconds}с profile=${status.settings.byedpiProfileArgs.join(' ')}`)
  console.log(`Ручные правила: bypass=[${status.settings.bypassDomains.join(', ')}] direct=[${status.settings.directDomains.join(', ')}]`)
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

function isConnectionRefused(err) {
  const code = err?.cause?.code
  return ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENOTFOUND', 'ETIMEDOUT'].includes(code)
}

async function cmdSet(flags, positionals) {
  const config = await loadConfig()
  const base = apiBaseFromConfig(config)
  const domain = positionals[0]
  const modeRaw = positionals[1]
  if (!domain || !modeRaw) throw new Error('использование: sni-router set <domain> <auto|direct|bypass>')
  const mode = String(modeRaw).toLowerCase()
  if (!['auto', 'direct', 'bypass'].includes(mode)) throw new Error('режим должен быть auto, direct или bypass')
  try {
    const result = await fetchJson(`${base}/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain, mode }),
    })
    console.log(`Домен ${result.domain}: режим ${result.mode} сохранён в ${configPath()}`)
    return
  } catch (err) {
    if (!isConnectionRefused(err)) throw err
  }
  // Демон не запущен — сохраняем правило в config.json, оно применится при старте.
  const d = normalizeDomain(domain)
  const remove = (list) => (list || []).filter((x) => normalizeDomain(x) !== d)
  config.bypassDomains = remove(config.bypassDomains)
  config.directDomains = remove(config.directDomains)
  if (mode === 'bypass') config.bypassDomains.push(d)
  if (mode === 'direct') config.directDomains.push(d)
  await saveConfig(config)
  console.log(`Демон не запущен; домен ${d}: режим ${mode} сохранён в ${configPath()}`)
}

async function cmdRecheck(flags, positionals) {
  const config = await loadConfig()
  const base = apiBaseFromConfig(config)
  const domain = positionals[0]
  const result = await fetchJson(`${base}/recheck`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(domain ? { domain } : {}),
  })
  console.log(domain ? `Кэш ${result.domain} сброшен (записей: ${result.cleared})` : `Кэш очищен (записей: ${result.cleared})`)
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
    case 'set':
      await cmdSet(flags, rest)
      break
    case 'recheck':
      await cmdRecheck(flags, rest)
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
