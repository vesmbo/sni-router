import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { advertiseHost, expandHome, formatHostPort, isPlainObject, normalizeDomain, parseHostPort, readJsonFile, validateDomain, writeJsonAtomic } from './util.mjs'

export const DEFAULT_STRATEGIES = [
  // Проверенная комбинация для строгого SNI-фильтра (www.youtube.com,
  // redirector.googlevideo.com, i.ytimg.com, discord.com — 4/4, ~150 мс).
  { name: 'oob1-tlsrec-neg5se', args: ['--oob', '1', '--tlsrec', '-5+se'] },
  { name: 'oob1-tlsrec-neg5se-udp1', args: ['--oob', '1', '--tlsrec', '-5+se', '--udp-fake', '1'] },
  { name: 'split4s-tlsrec9s', args: ['--split', '4+s', '--tlsrec', '9+s'] },
  { name: 'oob-3s', args: ['--oob', '3+s'] },
  { name: 'split-2s', args: ['--split', '2+s'] },
  { name: 'disorder-2s', args: ['--disorder', '2+s'] },
  { name: 'disoob-3s', args: ['--disoob', '3+s'] },
  { name: 'tlsrec-3s', args: ['--tlsrec', '3+s'] },
  { name: 'disorder-1', args: ['--disorder', '1'] },
  { name: 'oob-1', args: ['--oob', '1'] },
  { name: 'disoob-1', args: ['--disoob', '1'] },
  { name: 'fake-1-ttl-8', args: ['--fake', '-1', '--ttl', '8'] },
  { name: 'fake-1-ttl-4', args: ['--fake', '-1', '--ttl', '4'] },
  { name: 'fake-1-md5sig', args: ['--fake', '-1', '--md5sig'] },
  { name: 'split-1-disorder-3s', args: ['--split', '1', '--disorder', '3+s'] },
  { name: 'disoob-3-disorder-7', args: ['--disoob', '3', '--disorder', '7'] },
  { name: 'split-1s-disorder-3s', args: ['--split', '1+s', '--disorder', '3+s'] },
  { name: 'disorder-3s-fake-7', args: ['--disorder', '3+s', '--fake', '7'] },
  { name: 'oob-3s-disorder-7', args: ['--oob', '3+s', '--disorder', '7'] },
  { name: 'tlsrec-3s-disorder-2s', args: ['--tlsrec', '3+s', '--disorder', '2+s'] },
  { name: 'tlsrec-3s-oob-3s', args: ['--tlsrec', '3+s', '--oob', '3+s'] },
  { name: 'tlsrec-3s-split-1s', args: ['--tlsrec', '3+s', '--split', '1+s'] },
  { name: 'tlsrec-1s-disorder-1s', args: ['--tlsrec', '1+s', '--disorder', '1+s'] },
  { name: 'disorder-1-auto-tlsrec', args: ['--disorder', '1', '--auto=torst', '--tlsrec', '1+s'] },
  { name: 'tlsrec-1s-auto-torst', args: ['--tlsrec', '1+s', '--auto=torst', '--timeout', '3'] },
  { name: 'split-2-disorder-5', args: ['--split', '2', '--disorder', '5'] },
]

export const DEFAULT_CONFIG = {
  listen: '127.0.0.1:1080',
  httpListen: '127.0.0.1:8765',
  // Пустая строка => "SOCKS5 <host>:<port>" из listen.
  pacProxy: '',
  directProbeTimeoutMs: 600,
  connectTimeoutMs: 5000,
  clientHelloTimeoutMs: 4000,
  maxHelloBytes: 65536,
  cacheTtlSeconds: 1800,
  // Домены (и их поддомены), для которых принудительно bypass/direct/antizapret.
  bypassDomains: [],
  directDomains: [],
  antizapretDomains: [],
  byedpi: {
    bin: 'ciadpi',
    upstream: '127.0.0.1:18081',
    manage: true,
    profileArgs: ['--oob', '1', '--tlsrec', '-5+se'],
  },
  // Периодическая проверка стратегий для bypass-доменов и учёт домен → стратегия.
  strategyCheck: {
    enabled: true,
    intervalSeconds: 3600,
    initialDelaySeconds: 30,
    timeoutMs: 4000,
    requests: 1,
    delayMs: 300,
    maxDomains: 8,
  },
  // Отдельные процессы ciadpi под выбранные стратегии (по индексу в config.strategies).
  strategyPool: {
    host: '127.0.0.1',
    basePort: 18100,
  },
  antizapret: {
    enabled: true,
    pacUrl: 'https://e.cen.rodeo:8443/proxy.pac',
    refreshSeconds: 21600,
    timeoutMs: 8000,
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
  },
  strategies: DEFAULT_STRATEGIES,
}

export function configDir() {
  if (process.env.SNI_ROUTER_CONFIG_DIR) return expandHome(process.env.SNI_ROUTER_CONFIG_DIR)
  return path.join(os.homedir(), '.config', 'sni-router')
}

export function configPath() {
  return path.join(configDir(), 'config.json')
}

export function statePath() {
  return path.join(configDir(), 'state.json')
}

export function lastTestPath() {
  return path.join(configDir(), 'last-test.json')
}

export function strategyStatePath() {
  return path.join(configDir(), 'strategy-state.json')
}

export function antizapretStatePath() {
  return path.join(configDir(), 'antizapret-state.json')
}

export const MANUAL_MODES = ['auto', 'direct', 'bypass', 'antizapret']

export function normalizeManualMode(rawMode) {
  const mode = String(rawMode || '').trim().toLowerCase()
  if (!MANUAL_MODES.includes(mode)) {
    throw new Error('режим должен быть: auto, direct, bypass или antizapret')
  }
  return mode
}

export function applyManualModeToConfig(config, domain, rawMode) {
  const d = validateDomain(domain)
  const mode = normalizeManualMode(rawMode)
  const removeMatches = (list) => (Array.isArray(list) ? list : []).filter((item) => normalizeDomain(item) !== d)
  config.bypassDomains = removeMatches(config.bypassDomains)
  config.directDomains = removeMatches(config.directDomains)
  config.antizapretDomains = removeMatches(config.antizapretDomains)
  if (mode !== 'auto') {
    const key = mode === 'bypass' ? 'bypassDomains' : mode === 'direct' ? 'directDomains' : 'antizapretDomains'
    config[key].push(d)
  }
  return { domain: d, mode }
}

export function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override
  const out = { ...base }
  for (const [key, value] of Object.entries(override)) {
    if (isPlainObject(value) && isPlainObject(base[key])) out[key] = deepMerge(base[key], value)
    else out[key] = value
  }
  return out
}

export function validateConfig(cfg) {
  if (!isPlainObject(cfg)) throw new Error('конфиг должен быть объектом')
  const listen = parseHostPort(cfg.listen)
  const httpListen = parseHostPort(cfg.httpListen)
  if (!isPlainObject(cfg.byedpi)) throw new Error('byedpi должен быть объектом')
  const upstream = parseHostPort(cfg.byedpi.upstream)
  if (typeof cfg.byedpi.bin !== 'string' || !cfg.byedpi.bin.trim()) throw new Error('byedpi.bin должен быть строкой')
  if (typeof cfg.byedpi.manage !== 'boolean') throw new Error('byedpi.manage должен быть boolean')
  if (!Number.isFinite(cfg.directProbeTimeoutMs) || cfg.directProbeTimeoutMs < 50) throw new Error('directProbeTimeoutMs должен быть >= 50')
  if (!Number.isFinite(cfg.connectTimeoutMs) || cfg.connectTimeoutMs < 100) throw new Error('connectTimeoutMs должен быть >= 100')
  if (!Number.isFinite(cfg.clientHelloTimeoutMs) || cfg.clientHelloTimeoutMs < 100) throw new Error('clientHelloTimeoutMs должен быть >= 100')
  if (!Number.isFinite(cfg.maxHelloBytes) || cfg.maxHelloBytes < 1024 || cfg.maxHelloBytes > 16 * 1024 * 1024) throw new Error('maxHelloBytes должен быть в диапазоне 1024..16777216')
  if (!Number.isFinite(cfg.cacheTtlSeconds) || cfg.cacheTtlSeconds < 1) throw new Error('cacheTtlSeconds должен быть >= 1')
  if (cfg.antizapret !== undefined) {
    const az = cfg.antizapret
    if (!isPlainObject(az)) throw new Error('antizapret должен быть объектом')
    if (typeof az.enabled !== 'boolean') throw new Error('antizapret.enabled должен быть boolean')
    if (typeof az.pacUrl !== 'string' || !az.pacUrl.trim()) throw new Error('antizapret.pacUrl должен быть строкой')
    if (!Number.isFinite(az.refreshSeconds) || az.refreshSeconds < 60) throw new Error('antizapret.refreshSeconds должен быть >= 60')
    if (!Number.isFinite(az.timeoutMs) || az.timeoutMs < 500) throw new Error('antizapret.timeoutMs должен быть >= 500')
    if (typeof az.userAgent !== 'string' || !az.userAgent.trim()) throw new Error('antizapret.userAgent должен быть строкой')
  }
  if (cfg.strategyCheck !== undefined) {
    const sc = cfg.strategyCheck
    if (!isPlainObject(sc)) throw new Error('strategyCheck должен быть объектом')
    if (typeof sc.enabled !== 'boolean') throw new Error('strategyCheck.enabled должен быть boolean')
    if (!Number.isFinite(sc.intervalSeconds) || sc.intervalSeconds < 10) throw new Error('strategyCheck.intervalSeconds должен быть >= 10')
    if (!Number.isFinite(sc.initialDelaySeconds) || sc.initialDelaySeconds < 0) throw new Error('strategyCheck.initialDelaySeconds должен быть >= 0')
    if (!Number.isFinite(sc.timeoutMs) || sc.timeoutMs < 500) throw new Error('strategyCheck.timeoutMs должен быть >= 500')
    if (!Number.isFinite(sc.requests) || sc.requests < 1) throw new Error('strategyCheck.requests должен быть >= 1')
    if (!Number.isFinite(sc.delayMs) || sc.delayMs < 0) throw new Error('strategyCheck.delayMs должен быть >= 0')
    if (!Number.isFinite(sc.maxDomains) || sc.maxDomains < 1) throw new Error('strategyCheck.maxDomains должен быть >= 1')
  }
  if (cfg.strategyPool !== undefined) {
    const sp = cfg.strategyPool
    if (!isPlainObject(sp)) throw new Error('strategyPool должен быть объектом')
    if (typeof sp.host !== 'string' || !sp.host.trim() || !Number.isFinite(sp.basePort) || sp.basePort < 1024 || sp.basePort > 65000) throw new Error('strategyPool должен иметь host и basePort 1024..65000')
  }
  for (const name of ['bypassDomains', 'directDomains', 'antizapretDomains']) {
    const list = cfg[name]
    if (!Array.isArray(list) || list.some((d) => typeof d !== 'string' || !d.trim())) {
      throw new Error(`${name} должен быть массивом непустых строк`)
    }
  }
  if (!Array.isArray(cfg.byedpi.profileArgs) || cfg.byedpi.profileArgs.some((a) => typeof a !== 'string')) throw new Error('byedpi.profileArgs должен быть массивом строк')
  if (!Array.isArray(cfg.strategies) || cfg.strategies.some((s) => !isPlainObject(s) || typeof s.name !== 'string' || !s.name.trim() || !Array.isArray(s.args) || s.args.some((a) => typeof a !== 'string'))) {
    throw new Error('strategies должны иметь name и args[]')
  }
  return { listen, httpListen, upstream }
}

export async function loadConfig({ create = true } = {}) {
  const file = configPath()
  let raw = null
  try {
    raw = await readJsonFile(file, null)
  } catch (err) {
    throw new Error(`Не удалось прочитать ${file}: ${err.message}`)
  }
  if (raw === null) {
    if (!create) return structuredClone(DEFAULT_CONFIG)
    await fs.promises.mkdir(configDir(), { recursive: true })
    await writeJsonAtomic(file, DEFAULT_CONFIG)
    raw = structuredClone(DEFAULT_CONFIG)
  }
  const cfg = deepMerge(DEFAULT_CONFIG, raw)
  validateConfig(cfg)
  cfg.byedpi.bin = expandHome(cfg.byedpi.bin)
  return cfg
}

export async function saveConfig(cfg) {
  await writeJsonAtomic(configPath(), cfg)
}

export function pacProxyFor(cfg) {
  if (cfg.pacProxy && String(cfg.pacProxy).trim()) return String(cfg.pacProxy).trim()
  const { host, port } = parseHostPort(cfg.listen)
  return `SOCKS5 ${formatHostPort(advertiseHost(host), port)}`
}
