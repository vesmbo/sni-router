import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expandHome, parseHostPort, readJsonFile, writeJsonAtomic } from './util.mjs'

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
  // Домены (и их поддомены), для которых принудительно/bypass или direct.
  bypassDomains: [],
  directDomains: [],
  byedpi: {
    bin: 'ciadpi',
    upstream: '127.0.0.1:18081',
    manage: true,
    profileArgs: ['--oob', '1', '--tlsrec', '-5+se'],
    startupDelayMs: 250,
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

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v)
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
  const listen = parseHostPort(cfg.listen)
  const httpListen = parseHostPort(cfg.httpListen)
  const upstream = parseHostPort(cfg.byedpi.upstream)
  if (!Number.isFinite(cfg.directProbeTimeoutMs) || cfg.directProbeTimeoutMs < 50) throw new Error('directProbeTimeoutMs должен быть >= 50')
  if (!Number.isFinite(cfg.connectTimeoutMs) || cfg.connectTimeoutMs < 100) throw new Error('connectTimeoutMs должен быть >= 100')
  if (!Number.isFinite(cfg.cacheTtlSeconds) || cfg.cacheTtlSeconds < 1) throw new Error('cacheTtlSeconds должен быть >= 1')
  if (!Array.isArray(cfg.bypassDomains) || !Array.isArray(cfg.directDomains)) throw new Error('bypassDomains/directDomains должны быть массивами')
  if (!Array.isArray(cfg.byedpi.profileArgs)) throw new Error('byedpi.profileArgs должен быть массивом')
  if (!Array.isArray(cfg.strategies) || cfg.strategies.some((s) => !s?.name || !Array.isArray(s.args))) throw new Error('strategies должны иметь name и args[]')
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
  cfg.byedpi.bin = expandHome(cfg.byedpi.bin)
  validateConfig(cfg)
  return cfg
}

export async function saveConfig(cfg) {
  await writeJsonAtomic(configPath(), cfg)
}

export function pacProxyFor(cfg) {
  if (cfg.pacProxy && String(cfg.pacProxy).trim()) return String(cfg.pacProxy).trim()
  const { host, port } = parseHostPort(cfg.listen)
  const advertise = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  return `SOCKS5 ${advertise.includes(':') ? `[${advertise}]` : advertise}:${port}`
}
