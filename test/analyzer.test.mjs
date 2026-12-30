import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildReport,
  formatReport,
  journalSinceArg,
  parseLogLine,
  parseLogLines,
  readJournal,
  validateAnalyzeSince,
} from '../src/analyzer.mjs'

const sampleLog = [
  '2026-12-30T15:00:00.000Z INFO  [router] route=bypass domain=i.ytimg.com reason=fallback forced=false connectMs=120 upstream=127.0.0.1:18118 strategy=oob-3s-disorder-7',
  '2026-12-30T15:00:01.000Z WARN  [router] strategy upstream failed, trying fallback domain=i.ytimg.com strategy=dead-strategy upstream=127.0.0.1:18120 error="нет ответа за 1200 мс"',
  '2026-12-30T15:00:02.000Z INFO  [router] route=direct domain=example.com reason=auto forced=false probeMs=50 totalMs=100',
  '2026-12-30T15:00:03.000Z INFO  [router] route=antizapret domain=rutor.info reason=config-antizapret:rutor.info forced=true connectMs=900 upstream=antizapret:n.thenewone.lol:29976',
  '2026-12-30T15:00:04.000Z WARN  [router] connection failed target=dead.example:443 error="direct: таймаут 600 мс; bypass: ByeDPI недоступен: dead-strategy 127.0.0.1:18120: нет ответа за 1200 мс; antizapret: Antizapret прокси недоступны: n.thenewone.lol:29976: CONNECT отклонён: HTTP/1.1 403 Forbidden" client=127.0.0.1:12345',
  '2026-12-30T15:00:05.000Z INFO  [strategy] strategy pool ready oob-3s-disorder-7 127.0.0.1:18118 listening=true',
].join('\n')

const sampleStatus = {
  version: 'test-version',
  uptimeSeconds: 3661,
  listen: '127.0.0.1:1080',
  httpListen: '127.0.0.1:8765',
  pacUrl: 'http://127.0.0.1:8765/proxy.pac',
  pacProxy: 'SOCKS5 127.0.0.1:1080',
  upstream: '127.0.0.1:18081',
  ciadpi: { listening: true, managed: true, pid: 42, restarts: 1, upstream: '127.0.0.1:18081' },
  stats: { connections: 10, direct: 4, bypass: 5, antizapret: 1, fallbacks: 2, errors: 1, active: 0 },
  domains: [{ domain: 'example.com' }],
  recent: [
    { ts: '2026-12-30T15:00:00.000Z', domain: 'i.ytimg.com', route: 'bypass', reason: 'fallback', strategy: 'oob-3s-disorder-7', connectMs: 120 },
    { ts: '2026-12-30T15:00:03.000Z', domain: 'rutor.info', route: 'antizapret', reason: 'config-antizapret:rutor.info', upstream: 'antizapret:n.thenewone.lol:29976', connectMs: 900 },
  ],
  strategyManager: { domains: {}, pool: [] },
}

const sampleStrategyState = {
  lastCheckAt: '2026-12-30T14:00:00.000Z',
  domains: {
    'www.youtube.com': { strategy: 'oob-3s-disorder-7' },
    'dead.example': { strategy: 'dead-strategy' },
  },
  pool: [
    { strategy: 'oob-3s-disorder-7', upstream: '127.0.0.1:18118', listening: true, restarts: 0 },
    { strategy: 'dead-strategy', upstream: '127.0.0.1:18120', listening: true, restarts: 0 },
  ],
}

const sampleAntizapret = {
  enabled: true,
  proxyCount: 1,
  proxies: ['n.thenewone.lol:29976'],
  lastRefreshAt: '2026-12-30T11:00:00.000Z',
  lastError: null,
}

test('parseLogLine разбирает поля, JSON-строки с пробелами и сообщение', () => {
  const parsed = parseLogLine('2026-12-30T15:00:01.000Z WARN  [router] strategy upstream failed, trying fallback domain=i.ytimg.com strategy=dead-strategy error="нет ответа за 1200 мс"')
  assert.equal(parsed.ts, '2026-12-30T15:00:01.000Z')
  assert.equal(parsed.level, 'WARN')
  assert.equal(parsed.scope, 'router')
  assert.equal(parsed.message, 'strategy upstream failed, trying fallback')
  assert.equal(parsed.fields.domain, 'i.ytimg.com')
  assert.equal(parsed.fields.error, 'нет ответа за 1200 мс')

  const route = parseLogLine('2026-12-30T15:00:00.000Z INFO  [router] route=bypass domain=i.ytimg.com reason=fallback connectMs=120 strategy=oob-3s-disorder-7')
  assert.equal(route.fields.route, 'bypass')
  assert.equal(route.fields.connectMs, '120')
  assert.equal(route.fields.strategy, 'oob-3s-disorder-7')
  assert.equal(parseLogLine('не строка лога'), null)
})

test('parseLogLines пропускает пустые строки и нелогируемые сообщения', () => {
  const events = parseLogLines(`${sampleLog}\n\nrandom text\n`)
  assert.equal(events.length, 6)
  assert.equal(events[0].scope, 'router')
  assert.equal(events[5].scope, 'strategy')
})

test('buildReport агрегирует маршруты, домены, стратегии, Antizapret и ошибки', () => {
  const report = buildReport({
    status: sampleStatus,
    antizapret: sampleAntizapret,
    strategyState: sampleStrategyState,
    log: { available: true, skipped: false, error: null, text: sampleLog },
    since: '1h',
    top: 5,
  })
  assert.equal(report.log.available, true)
  assert.equal(report.log.events, 6)
  assert.deepEqual(report.log.routeEvents, { direct: 1, bypass: 1, antizapret: 1 })
  assert.equal(report.log.fallbackRoutes, 1)
  assert.equal(report.log.strategyFailures, 1)
  assert.equal(report.log.connectionFailures, 1)
  assert.equal(report.daemon.poolActive, 2)
  assert.equal(report.daemon.poolTotal, 2)
  assert.equal(report.routes.connections, 10)
  assert.equal(report.routes.cacheDomains, 1)

  const ytimg = report.domains.find((d) => d.domain === 'i.ytimg.com')
  assert.equal(ytimg.successes, 1)
  assert.equal(ytimg.fallbacks, 1)
  assert.equal(ytimg.lastRoute, 'bypass')
  assert.equal(ytimg.lastStrategy, 'oob-3s-disorder-7')
  assert.equal(ytimg.medianMs, 120)

  const dead = report.domains.find((d) => d.domain === 'dead.example')
  assert.equal(dead.errors, 1)
  assert.equal(dead.lastRoute, 'error')
  assert.ok(report.problems.some((d) => d.domain === 'dead.example'))
  assert.ok(report.problems.some((d) => d.domain === 'i.ytimg.com'))

  const oob = report.strategies.find((s) => s.name === 'oob-3s-disorder-7')
  assert.equal(oob.assignedDomains, 1)
  assert.equal(oob.successes, 1)
  assert.equal(oob.statusText, 'работает, назначена')
  const deadStrategy = report.strategies.find((s) => s.name === 'dead-strategy')
  assert.equal(deadStrategy.failures, 1)
  assert.equal(deadStrategy.statusText, 'не отвечает')

  assert.equal(report.antizapret.statsRoutes, 1)
  assert.equal(report.antizapret.logRoutes, 1)
  assert.equal(report.antizapret.logFailures, 1)
  const categories = new Map(report.log.errorBreakdown.map((item) => [item.category, item.count]))
  assert.ok(categories.get('таймаут ответа ByeDPI') >= 1)
  assert.ok(categories.get('Antizapret CONNECT 403') >= 1)
  assert.ok(categories.get('ByeDPI: все кандидаты недоступны') >= 1)
})

test('formatReport выводит все разделы, проблемные домены и последние события', () => {
  const report = buildReport({
    status: sampleStatus,
    antizapret: sampleAntizapret,
    strategyState: sampleStrategyState,
    log: { available: true, skipped: false, error: null, text: sampleLog },
    since: '1h',
    top: 5,
  })
  const text = formatReport(report)
  for (const expected of ['sni-router analyze', 'Демон', 'Маршруты', 'Проблемные домены', 'Стратегии', 'Antizapret', 'Ошибки за период', 'Последние события', 'dead.example', 'dead-strategy', 'не отвечает', 'rutor.info', 'fallback, 120 мс']) {
    assert.ok(text.includes(expected), `в отчёте нет подстроки: ${expected}`)
  }
  assert.ok(text.includes('Журнал: доступен'))
})

test('formatReport честно сообщает об отключённом или недоступном журнале', () => {
  const skipped = buildReport({
    status: sampleStatus,
    antizapret: sampleAntizapret,
    strategyState: sampleStrategyState,
    log: { available: false, skipped: true, error: null, text: '' },
  })
  const skippedText = formatReport(skipped)
  assert.ok(skippedText.includes('Журнал: отключён (--no-log)'))
  assert.ok(skippedText.includes('Журнал: не анализировался (--no-log)'))
  assert.ok(skippedText.includes('журнал не анализировался (--no-log)'))

  const failed = buildReport({
    status: sampleStatus,
    log: { available: false, skipped: false, error: 'journalctl not found', text: '' },
  })
  const failedText = formatReport(failed)
  assert.ok(failedText.includes('Журнал: недоступен (journalctl not found)'))
  assert.ok(failedText.includes('журнал недоступен'))
})

test('validateAnalyzeSince и journalSinceArg принимают безопасные периоды и даты', () => {
  assert.equal(validateAnalyzeSince('24h'), '24h')
  assert.equal(validateAnalyzeSince(' 7d '), '7d')
  assert.equal(validateAnalyzeSince('2026-12-30'), '2026-12-30')
  assert.equal(validateAnalyzeSince('2026-12-30 15:00'), '2026-12-30 15:00')
  for (const bad of ['', '2h; rm -rf /', '--all', '24 hours', '7d ago']) {
    assert.throws(() => validateAnalyzeSince(bad))
  }
  assert.equal(journalSinceArg('30s'), '30 seconds ago')
  assert.equal(journalSinceArg('15m'), '15 minutes ago')
  assert.equal(journalSinceArg('2h'), '2 hours ago')
  assert.equal(journalSinceArg('7d'), '7 days ago')
  assert.equal(journalSinceArg('2w'), '2 weeks ago')
  assert.equal(journalSinceArg('2026-12-30'), '2026-12-30')
})

test('readJournal передаёт безопасные аргументы в journalctl и обрабатывает ошибки', () => {
  let captured = null
  const ok = readJournal({
    since: '2h',
    spawn(command, args) {
      captured = { command, args }
      return { status: 0, stdout: sampleLog, stderr: '' }
    },
  })
  assert.equal(ok.available, true)
  assert.equal(ok.text, sampleLog)
  assert.equal(captured.command, 'journalctl')
  assert.ok(captured.args.includes('2 hours ago'))
  assert.deepEqual(captured.args.slice(0, 4), ['--user', '-u', 'sni-router', '--since'])

  const missing = readJournal({ since: '1h', spawn: () => ({ error: new Error('spawn journalctl ENOENT') }) })
  assert.equal(missing.available, false)
  assert.match(missing.error, /ENOENT/)

  const failed = readJournal({ since: '1h', spawn: () => ({ status: 1, stdout: '', stderr: 'Failed to parse timestamp' }) })
  assert.equal(failed.available, false)
  assert.match(failed.error, /Failed to parse timestamp/)
})
