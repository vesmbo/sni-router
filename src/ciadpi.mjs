import { spawn } from 'node:child_process'
import net from 'node:net'
import { errorMessage, expandHome, parseHostPort, sleep } from './util.mjs'

const STABLE_RUN_MS = 60_000

export async function isTcpOpen(host, port, timeoutMs = 300) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port })
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

export async function waitTcpOpen(host, port, timeoutMs = 2000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isTcpOpen(host, port, Math.min(300, intervalMs))) return true
    await sleep(intervalMs)
  }
  return false
}

export class CiadpiManager {
  constructor({ config, logger, name = 'default', upstream = null, profileArgs = null, manage = null }) {
    this.config = config
    this.logger = logger
    this.name = name
    this.upstreamOverride = upstream
    this.profileArgsOverride = profileArgs
    this.manageOverride = manage
    this.child = null
    this.stopping = false
    this.restartTimer = null
    this.restarts = 0
    this.lastError = null
    this.lastExit = null
    this.startedAt = null
    this.external = false
    this.listening = false
  }

  upstreamString() {
    return this.upstreamOverride || this.config.byedpi.upstream
  }

  upstream() {
    return parseHostPort(this.upstreamString())
  }

  profileArgs() {
    return [...(this.profileArgsOverride || this.config.byedpi.profileArgs)]
  }

  manageEnabled() {
    return this.manageOverride === null ? this.config.byedpi.manage : this.manageOverride
  }

  async start() {
    this.stopping = false
    if (!this.manageEnabled()) {
      this.external = true
      this.logger.info('ciadpi: внешнее управление (byedpi.manage=false)', { upstream: this.upstreamString() })
      return
    }
    const { host, port } = this.upstream()
    if (await isTcpOpen(host, port, 200)) {
      this.external = true
      this.listening = true
      this.logger.warn('ciadpi: порт уже занят, использую существующий процесс', { upstream: `${host}:${port}` })
      return
    }
    this.spawnChild()
    const ok = await waitTcpOpen(host, port, 2500, 100)
    this.listening = ok
    if (ok) this.logger.info('ciadpi: запущен', { pid: this.child?.pid, upstream: `${host}:${port}`, args: this.profileArgs() })
    else this.logger.warn('ciadpi: не дождался открытия порта', { upstream: `${host}:${port}`, error: this.lastError })
  }

  spawnChild() {
    this.stopping = false
    this.external = false
    const { host, port } = this.upstream()
    const bin = expandHome(this.config.byedpi.bin)
    const args = ['-i', host, '-p', String(port), ...this.profileArgs()]
    this.logger.info('ciadpi: запуск', { bin, args })
    let child
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (err) {
      this.lastError = errorMessage(err)
      this.listening = false
      this.logger.error('ciadpi: ошибка запуска', { error: this.lastError })
      this.scheduleRestart()
      return
    }
    this.child = child
    this.startedAt = new Date().toISOString()
    this.lastError = null
    let stderrBuf = ''
    child.stderr?.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8')
      const lines = stderrBuf.split('\n')
      stderrBuf = lines.pop() || ''
      for (const line of lines) {
        if (line.trim()) this.logger.debug('ciadpi stderr', { line: line.trim().slice(0, 300) })
      }
    })
    child.once('error', (err) => {
      this.lastError = errorMessage(err)
      this.listening = false
      this.logger.error('ciadpi: процесс не стартовал', { error: this.lastError })
      if (this.child === child) this.child = null
      this.scheduleRestart()
    })
    child.once('exit', (code, signal) => {
      this.lastExit = { code, signal, at: new Date().toISOString() }
      this.listening = false
      if (this.child === child) this.child = null
      if (this.stopping) {
        this.logger.info('ciadpi: остановлен', { code, signal })
        return
      }
      this.logger.warn('ciadpi: завершился неожиданно', { code, signal })
      if (this.startedAt && Date.now() - Date.parse(this.startedAt) >= STABLE_RUN_MS) this.restarts = 0
      this.scheduleRestart()
    })
  }

  scheduleRestart() {
    if (this.stopping || !this.manageEnabled()) return
    if (this.restartTimer) return
    this.restarts++
    if (this.restarts > 50) {
      this.logger.error('ciadpi: слишком много перезапусков, прекращаю')
      return
    }
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.stopping) {
        this.spawnChild()
        const { host, port } = this.upstream()
        waitTcpOpen(host, port, 2000, 100).then((ok) => { this.listening = ok })
      }
    }, 1500)
  }

  async restart() {
    if (!this.manageEnabled()) return false
    await this.stop()
    this.stopping = false
    this.restarts = 0
    await this.start()
    return this.listening
  }

  async stop() {
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.child
    this.child = null
    this.listening = false
    if (!child || child.exitCode !== null) return
    await new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        resolve()
      }
      child.once('exit', finish)
      try { child.kill('SIGTERM') } catch { finish() }
      setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        finish()
      }, 1200).unref()
    })
  }

  info() {
    return {
      name: this.name,
      managed: this.manageEnabled() && !this.external,
      external: this.external,
      upstream: this.upstreamString(),
      listening: this.listening,
      pid: this.child?.pid || null,
      bin: this.config.byedpi.bin,
      profileArgs: [...this.profileArgs()],
      restarts: this.restarts,
      lastError: this.lastError,
      lastExit: this.lastExit,
      startedAt: this.startedAt,
    }
  }
}
