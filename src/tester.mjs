import { spawn } from 'node:child_process'
import net from 'node:net'
import tls from 'node:tls'
import fs from 'node:fs'
import { connectViaSocks5 } from './socks.mjs'
import { waitTcpOpen } from './ciadpi.mjs'
import { errorMessage, expandHome, median, sleep } from './util.mjs'

export async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

async function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve()
    let done = false
    let timer = null
    const finish = () => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve()
    }
    child.once('exit', finish)
    try { child.kill('SIGTERM') } catch { finish(); return }
    timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish()
    }, 700)
  })
}

/**
 * Одна HTTPS-проверка домена через SOCKS5-прокси (ciadpi).
 * Успех: TLS-рукопожатие завершено и получена HTTP-строка статуса (2xx–5xx, кроме 407).
 */
export function checkHttpsViaSocks({ proxyHost = '127.0.0.1', proxyPort, domain, timeoutMs = 5000 }) {
  return new Promise((resolve) => {
    const started = performance.now()
    let socket = null
    let tlsSocket = null
    let settled = false
    let timer = null
    let tlsMs = null
    let data = Buffer.alloc(0)
    let bytesRead = 0

    const finish = (ok, extra = {}) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      const totalMs = Math.round(performance.now() - started)
      try { tlsSocket?.destroy() } catch {}
      try { socket?.destroy() } catch {}
      resolve({
        domain,
        ok,
        status: extra.status ?? null,
        tlsMs: extra.tlsMs ?? tlsMs,
        totalMs,
        bytesRead,
        error: extra.error ?? null,
      })
    }

    timer = setTimeout(() => finish(false, { error: 'timeout' }), timeoutMs)

    ;(async () => {
      try {
        const connected = await connectViaSocks5({
          proxyHost,
          proxyPort,
          targetHost: domain,
          targetPort: 443,
          timeoutMs,
        })
        socket = connected.socket
        tlsSocket = tls.connect({
          socket,
          servername: domain,
          rejectUnauthorized: false,
          ALPNProtocols: ['http/1.1'],
          minVersion: 'TLSv1.2',
        })
        tlsSocket.once('secureConnect', () => {
          if (settled) return
          tlsMs = Math.round(performance.now() - started)
          const req = `GET / HTTP/1.1\r\nHost: ${domain}\r\nUser-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36\r\nAccept: */*\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`
          tlsSocket.write(req)
        })
        tlsSocket.on('data', (chunk) => {
          bytesRead += chunk.length
          if (data.length < 16384) data = Buffer.concat([data, chunk])
          const idx = data.indexOf('\r\n\r\n')
          if (idx < 0) return
          const head = data.subarray(0, idx).toString('latin1')
          const m = head.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/)
          if (!m) return finish(false, { error: 'bad-http-status' })
          const status = Number(m[1])
          if (status === 407) return finish(false, { status, error: 'http-407' })
          if (status >= 200 && status <= 599) return finish(true, { status })
          return finish(false, { status, error: `http-${status}` })
        })
        tlsSocket.once('error', (err) => finish(false, { error: errorMessage(err) }))
        tlsSocket.once('close', () => finish(false, { error: 'closed-before-http' }))
        // connectViaSocks5 оставляет сокет на паузе; возобновляем для TLS-обмена.
        socket.resume()
      } catch (err) {
        finish(false, { error: errorMessage(err) })
      }
    })()
  })
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = next++
      if (idx >= items.length) return
      results[idx] = await fn(items[idx], idx)
    }
  })
  await Promise.all(workers)
  return results
}

function summarizeAttempts(strategy, attempts) {
  const total = attempts.length
  const success = attempts.filter((a) => a.ok)
  const failErrors = {}
  for (const a of attempts.filter((x) => !x.ok)) {
    const key = a.error || 'unknown'
    failErrors[key] = (failErrors[key] || 0) + 1
  }
  const byDomain = {}
  for (const a of attempts) {
    if (!byDomain[a.domain]) byDomain[a.domain] = { total: 0, success: 0, times: [] }
    byDomain[a.domain].total++
    if (a.ok) {
      byDomain[a.domain].success++
      if (a.tlsMs !== null) byDomain[a.domain].times.push(a.tlsMs)
    }
  }
  for (const d of Object.values(byDomain)) {
    d.successPercentage = Math.round((d.success / d.total) * 1000) / 10
    d.medianTlsMs = median(d.times)
    delete d.times
  }
  return {
    strategy: { name: strategy.name, args: [...strategy.args] },
    total,
    successCount: success.length,
    successPercentage: total ? Math.round((success.length / total) * 1000) / 10 : 0,
    medianTlsMs: median(success.map((a) => a.tlsMs)),
    medianTotalMs: median(success.map((a) => a.totalMs)),
    failures: failErrors,
    byDomain,
    attempts,
  }
}

export function sortTestResults(results) {
  return [...results].sort((a, b) => {
    if (b.successPercentage !== a.successPercentage) return b.successPercentage - a.successPercentage
    if (b.successCount !== a.successCount) return b.successCount - a.successCount
    const am = a.medianTlsMs === null ? Infinity : a.medianTlsMs
    const bm = b.medianTlsMs === null ? Infinity : b.medianTlsMs
    if (am !== bm) return am - bm
    return a.strategy.name.localeCompare(b.strategy.name)
  })
}

/**
 * Последовательно проверяет стратегии; внутри стратегии домены проверяются параллельно.
 */
export async function runStrategyTest({
  config,
  logger,
  domains,
  strategies,
  timeoutMs = 4000,
  requests = 1,
  delayMs = 500,
  concurrency = 8,
  ciadpiBin,
  onProgress,
}) {
  const bin = expandHome(ciadpiBin || config.byedpi.bin || 'ciadpi')
  const cleanDomains = [...new Set(domains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))]
  if (!cleanDomains.length) throw new Error('не задан ни один домен для теста')
  if (!strategies?.length) throw new Error('не задан ни одной стратегии')
  if (bin.includes('/')) {
    try {
      await fs.promises.access(bin, fs.constants.X_OK)
    } catch {
      throw new Error(`ciadpi не найден или не исполняемый: ${bin}`)
    }
  }
  const results = []
  for (let i = 0; i < strategies.length; i++) {
    const strategy = strategies[i]
    const port = await getFreePort()
    const args = ['-i', '127.0.0.1', '-p', String(port), ...strategy.args]
    logger?.info?.('test: strategy start', { index: i + 1, total: strategies.length, strategy: strategy.name, args: strategy.args, port })
    let child
    let stderr = ''
    let spawnError = null
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] })
      child.stderr.on('data', (c) => { if (stderr.length < 8192) stderr += c.toString('utf8') })
      child.on('error', (err) => { spawnError = err })
    } catch (err) {
      spawnError = err
    }
    const listening = !spawnError && (await waitTcpOpen('127.0.0.1', port, 2200, 80))
    let attempts = []
    let strategyError = null
    if (!listening) {
      strategyError = spawnError ? errorMessage(spawnError) : `ciadpi не открыл порт ${port}`
      attempts = cleanDomains.flatMap((domain) => Array.from({ length: requests }, () => ({
        domain, request: 1, ok: false, status: null, tlsMs: null, totalMs: null, bytesRead: 0, error: strategyError,
      })))
    } else {
      await sleep(delayMs)
      const tasks = cleanDomains.flatMap((domain) => Array.from({ length: requests }, (_, n) => ({ domain, request: n + 1 })))
      attempts = await mapLimit(tasks, Math.max(1, Math.min(concurrency, 32)), async (task) => ({
        domain: task.domain,
        request: task.request,
        ...(await checkHttpsViaSocks({ proxyHost: '127.0.0.1', proxyPort: port, domain: task.domain, timeoutMs })),
      }))
    }
    await stopChild(child)
    const summary = summarizeAttempts(strategy, attempts)
    if (strategyError) summary.error = strategyError
    if (stderr.trim()) summary.stderrTail = stderr.trim().split('\n').slice(-3)
    results.push(summary)
    onProgress?.({ index: i + 1, total: strategies.length, result: summary })
  }
  const sorted = sortTestResults(results)
  return {
    timestamp: new Date().toISOString(),
    domains: cleanDomains,
    timeoutMs,
    requests,
    delayMs,
    ciadpi: bin,
    results: sorted,
    best: sorted.find((r) => r.successCount > 0) || null,
  }
}
