import fs from 'node:fs/promises'
import { CiadpiManager } from './ciadpi.mjs'
import { strategyStatePath } from './config.mjs'
import { runStrategyTest } from './tester.mjs'
import {
  domainMatches,
  errorMessage,
  isIp,
  isPrivateHost,
  normalizeDomain,
  nowIso,
  writeJsonAtomic,
} from './util.mjs'

function cleanDomains(list) {
  const out = []
  const seen = new Set()
  for (const raw of list || []) {
    const domain = normalizeDomain(raw)
    if (!domain || isIp(domain) || isPrivateHost(domain) || seen.has(domain)) continue
    seen.add(domain)
    out.push(domain)
  }
  return out
}

function domainMetrics(byDomain, domain) {
  if (!byDomain || !byDomain[domain]) return null
  const d = byDomain[domain]
  const successCount = Number(d.success ?? d.successCount ?? 0)
  const total = Number(d.total ?? 0)
  const successPercentage = Number(
    d.successPercentage ?? (total > 0 ? (successCount / total) * 100 : 0)
  )
  if (!successCount) return null
  return {
    successCount,
    total,
    successPercentage,
    medianTlsMs: d.medianTlsMs ?? null,
  }
}

// Pure helper: from a runStrategyTest() result choose the best working strategy for each domain.
export function pickBestByDomain(result, domains, strategies = []) {
  const order = new Map(strategies.map((s, i) => [s.name, i]))
  const assignments = {}
  for (const domain of domains) {
    const candidates = []
    for (const row of result?.results || []) {
      const metrics = domainMetrics(row.byDomain, domain)
      if (!metrics) continue
      const name = row.strategy?.name
      if (!name) continue
      candidates.push({
        strategy: name,
        args: [...(row.strategy?.args || [])],
        ...metrics,
      })
    }
    candidates.sort((a, b) => (
      (b.successPercentage - a.successPercentage)
      || ((a.medianTlsMs ?? Number.POSITIVE_INFINITY) - (b.medianTlsMs ?? Number.POSITIVE_INFINITY))
      || ((order.get(a.strategy) ?? 9999) - (order.get(b.strategy) ?? 9999))
    ))
    assignments[domain] = candidates[0] || null
  }
  return assignments
}

export function matchAssignedDomain(domain, assignedDomains) {
  const target = normalizeDomain(domain)
  if (!target) return null
  if (Object.prototype.hasOwnProperty.call(assignedDomains, target)) return target
  let best = null
  for (const candidate of Object.keys(assignedDomains)) {
    if (!domainMatches(target, candidate)) continue
    if (!best || candidate.length > best.length) best = candidate
  }
  return best
}

export class StrategyManager {
  constructor({ config, logger, getDomains = () => [] }) {
    this.config = config
    this.logger = logger
    this.getDomains = getDomains
    this.state = {
      version: 1,
      updatedAt: null,
      lastCheckAt: null,
      cursor: 0,
      domains: {},
      lastSummary: null,
    }
    this.pool = new Map()
    this.running = false
    this.started = false
    this.poolHost = config.strategyPool?.host || '127.0.0.1'
    this.basePort = Number(config.strategyPool?.basePort || 18100)
    this.strategyIndex = new Map((config.strategies || []).map((s, i) => [s.name, i]))
    this.poolQueue = Promise.resolve()
  }

  serialize(fn) {
    const run = this.poolQueue.then(fn, fn)
    this.poolQueue = run.catch(() => {})
    return run
  }

  get statePath() {
    return strategyStatePath()
  }

  findStrategy(name) {
    return (this.config.strategies || []).find((s) => s.name === name) || null
  }

  strategyPort(name) {
    const index = this.strategyIndex.get(name)
    if (index === undefined) return null
    return this.basePort + index
  }

  async loadState() {
    try {
      const raw = await fs.readFile(this.statePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        this.state = {
          ...this.state,
          ...parsed,
          domains: parsed.domains && typeof parsed.domains === 'object' ? parsed.domains : {},
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        this.logger.warn(`strategy state read failed: ${errorMessage(err)}`)
      }
    }
  }

  async saveState() {
    this.state.updatedAt = nowIso()
    await writeJsonAtomic(this.statePath, this.state)
  }

  usedStrategies() {
    const used = new Set()
    for (const entry of Object.values(this.state.domains || {})) {
      if (entry?.strategy) used.add(entry.strategy)
    }
    return used
  }

  async ensureStrategyRunning(name) {
    return this.serialize(() => this._ensureStrategyRunning(name))
  }

  async _ensureStrategyRunning(name) {
    if (!name || !this.findStrategy(name)) return null
    let manager = this.pool.get(name)
    if (!manager) {
      const strategy = this.findStrategy(name)
      const port = this.strategyPort(name)
      if (!port) return null
      const upstream = `${this.poolHost}:${port}`
      manager = new CiadpiManager({
        config: this.config,
        logger: this.logger,
        name: `strategy:${name}`,
        upstream,
        profileArgs: [...(strategy.args || [])],
        manage: this.config.byedpi.manage,
      })
      this.pool.set(name, manager)
    }
    if (!manager.listening) {
      await manager.start()
    }
    return manager
  }

  async reconcile() {
    return this.serialize(() => this._reconcile())
  }

  async _reconcile() {
    const used = this.usedStrategies()
    for (const name of used) {
      try {
        const manager = await this._ensureStrategyRunning(name)
        if (manager) {
          this.logger.info(`strategy pool ready ${name} ${manager.upstreamString()} listening=${manager.listening}`)
        }
      } catch (err) {
        this.logger.error(`strategy pool start failed ${name}: ${errorMessage(err)}`)
      }
    }
    for (const [name, manager] of [...this.pool.entries()]) {
      if (used.has(name)) continue
      try {
        await manager.stop()
      } catch {}
      this.pool.delete(name)
      this.logger.info(`strategy pool stopped unused ${name}`)
    }
  }

  async start() {
    this.started = true
    await this.loadState()
    await this.reconcile()
  }

  async stop() {
    return this.serialize(async () => {
      this.started = false
      for (const manager of this.pool.values()) {
        try {
          await manager.stop()
        } catch {}
      }
      this.pool.clear()
    })
  }

  listRunningStrategies() {
    const out = []
    for (const [name, manager] of this.pool.entries()) {
      if (!manager?.listening) continue
      let upstream = null
      try { upstream = manager.upstream() } catch {}
      if (!upstream) continue
      out.push({ strategy: name, host: upstream.host, port: upstream.port })
    }
    return out
  }

  async assignStrategy(domain, entry) {
    return this.serialize(async () => {
      const key = normalizeDomain(domain)
      if (!key || !entry?.strategy) return null
      this.state.domains[key] = {
        ...entry,
        checkedAt: entry.checkedAt || nowIso(),
      }
      await this.saveState()
      await this._reconcile()
      return this.state.domains[key]
    })
  }

  async unassignStrategy(domain) {
    return this.serialize(async () => {
      const key = normalizeDomain(domain)
      if (!key || !this.state.domains?.[key]) return false
      delete this.state.domains[key]
      await this.saveState()
      await this._reconcile()
      return true
    })
  }

  resolveBypassUpstream(domain) {
    const key = matchAssignedDomain(domain, this.state.domains || {})
    if (!key) return null
    const entry = this.state.domains[key]
    if (!entry?.strategy) return null
    const manager = this.pool.get(entry.strategy)
    if (!manager || !manager.listening) return null
    const upstream = manager.upstream()
    return {
      strategy: entry.strategy,
      host: upstream.host,
      port: upstream.port,
      domain: key,
    }
  }

  candidateDomains() {
    const direct = cleanDomains(this.config.directDomains || [])
    const fromRouter = typeof this.getDomains === 'function' ? this.getDomains() : []
    const all = cleanDomains([
      ...(this.config.bypassDomains || []),
      ...(fromRouter || []),
      ...Object.keys(this.state.domains || {}),
    ])
    return all.filter((d) => !direct.some((suffix) => domainMatches(d, suffix)))
  }

  async runCheck() {
    if (this.running) {
      return {
        skipped: true,
        reason: 'strategy check already running',
        running: true,
        lastCheckAt: this.state.lastCheckAt,
      }
    }
    this.running = true
    const startedAt = Date.now()
    try {
      await this.loadState()
      const cfg = this.config.strategyCheck || {}
      const allDomains = this.candidateDomains()
      const maxDomains = Math.max(1, Number(cfg.maxDomains || 8))
      if (!allDomains.length) {
        this.state.lastCheckAt = nowIso()
        await this.saveState()
        return { ok: true, skipped: true, reason: 'no candidate domains', checked: 0 }
      }
      const start = allDomains.length ? (Number(this.state.cursor || 0) % allDomains.length) : 0
      const count = Math.min(maxDomains, allDomains.length)
      const domains = []
      for (let i = 0; i < count; i++) domains.push(allDomains[(start + i) % allDomains.length])
      const nextCursor = (start + count) % allDomains.length

      this.logger.info(`strategy check start domains=${domains.length} strategies=${this.config.strategies.length} ${domains.join(',')}`)
      const result = await runStrategyTest({
        config: this.config,
        logger: this.logger,
        domains,
        strategies: this.config.strategies,
        timeoutMs: cfg.timeoutMs,
        requests: cfg.requests,
        delayMs: cfg.delayMs,
        ciadpiBin: this.config.byedpi.bin,
        onProgress: (event) => {
          if (!event) return
          const result = event.result || event
          const strategy = result?.strategy?.name || result?.strategy || event.strategy || ''
          this.logger.debug(`strategy check progress ${strategy} (${event.index ?? '?'}/${event.total ?? '?'})`)
        },
      })
      const picked = pickBestByDomain(result, domains, this.config.strategies)
      const checkedAt = result.timestamp || nowIso()
      const summaryDomains = {}
      for (const domain of domains) {
        const best = picked[domain]
        if (best) {
          this.state.domains[domain] = {
            strategy: best.strategy,
            args: best.args,
            successPercentage: best.successPercentage,
            medianTlsMs: best.medianTlsMs,
            successCount: best.successCount,
            total: best.total,
            checkedAt,
          }
          summaryDomains[domain] = {
            strategy: best.strategy,
            successPercentage: best.successPercentage,
            medianTlsMs: best.medianTlsMs,
          }
        } else {
          this.state.domains[domain] = {
            strategy: null,
            args: [],
            successPercentage: 0,
            medianTlsMs: null,
            successCount: 0,
            total: 0,
            checkedAt,
          }
          summaryDomains[domain] = { strategy: null, successPercentage: 0, medianTlsMs: null }
        }
      }
      this.state.cursor = nextCursor
      this.state.lastCheckAt = checkedAt
      const durationMs = Date.now() - startedAt
      const working = Object.values(summaryDomains).filter((x) => x.strategy).length
      this.state.lastSummary = {
        checkedAt,
        durationMs,
        domains: domains.length,
        working,
        batch: domains,
      }
      await this.saveState()
      await this.reconcile()
      this.logger.info(`strategy check done checked=${domains.length} working=${working} durationMs=${durationMs}`)
      return {
        ok: true,
        timestamp: checkedAt,
        durationMs,
        domains: summaryDomains,
        checked: domains.length,
        working,
        strategiesTested: this.config.strategies.length,
        cursor: nextCursor,
      }
    } finally {
      this.running = false
    }
  }

  getState() {
    return {
      ...this.state,
      running: this.running,
      statePath: this.statePath,
    }
  }

  getInfo() {
    const assignedByStrategy = new Map()
    for (const [domain, entry] of Object.entries(this.state.domains || {})) {
      if (!entry?.strategy) continue
      if (!assignedByStrategy.has(entry.strategy)) assignedByStrategy.set(entry.strategy, [])
      assignedByStrategy.get(entry.strategy).push(domain)
    }
    const strategies = []
    for (const [name, manager] of this.pool.entries()) {
      strategies.push({
        ...manager.info(),
        strategy: name,
        domains: assignedByStrategy.get(name) || [],
      })
    }
    return {
      enabled: Boolean(this.config.strategyCheck?.enabled),
      intervalSeconds: Number(this.config.strategyCheck?.intervalSeconds || 3600),
      running: this.running,
      lastCheckAt: this.state.lastCheckAt,
      updatedAt: this.state.updatedAt,
      cursor: this.state.cursor,
      lastSummary: this.state.lastSummary,
      domains: this.state.domains,
      pool: strategies,
    }
  }
}
