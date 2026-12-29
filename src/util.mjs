import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
export const VERSION = PKG.version

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function expandHome(p) {
  if (typeof p !== 'string') return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

export function parseHostPort(value, defaultHost = '127.0.0.1', allowZero = false) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('пустой адрес host:port')
  const s = value.trim()
  const minPort = allowZero ? 0 : 1
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    if (end < 0 || s[end + 1] !== ':') throw new Error(`неверный адрес: ${value}`)
    const host = s.slice(1, end)
    const port = Number(s.slice(end + 2))
    if (!Number.isInteger(port) || port < minPort || port > 65535) throw new Error(`неверный порт: ${value}`)
    return { host, port }
  }
  const idx = s.lastIndexOf(':')
  if (idx < 0) {
    const port = Number(s)
    if (!Number.isInteger(port) || port < minPort || port > 65535) throw new Error(`неверный адрес: ${value}`)
    return { host: defaultHost, port }
  }
  const host = s.slice(0, idx) || defaultHost
  const port = Number(s.slice(idx + 1))
  if (!Number.isInteger(port) || port < minPort || port > 65535) throw new Error(`неверный порт: ${value}`)
  return { host, port }
}

export function normalizeDomain(value) {
  if (!value) return ''
  let s = String(value).trim().toLowerCase()
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1)
  while (s.endsWith('.')) s = s.slice(0, -1)
  return s
}

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/

export function validateDomain(value) {
  const domain = normalizeDomain(value)
  if (!domain) throw new Error('пустой домен')
  if (net.isIP(domain) !== 0) return domain
  if (domain.length > 253 || !HOSTNAME_RE.test(domain)) throw new Error(`некорректный домен: ${value}`)
  return domain
}

export function isIp(host) {
  return net.isIP(String(host || '').replace(/^\[|\]$/g, '')) !== 0
}

export function advertiseHost(host) {
  const h = String(host || '127.0.0.1')
  return h === '0.0.0.0' || h === '::' ? '127.0.0.1' : h
}

export function formatHostPort(host, port) {
  const h = String(host || '127.0.0.1')
  return `${h.includes(':') ? `[${h}]` : h}:${port}`
}

export function httpBaseFor(config) {
  const { host, port } = parseHostPort(config.httpListen)
  return `http://${formatHostPort(advertiseHost(host), port)}`
}

export function isPrivateHost(rawHost) {
  const host = normalizeDomain(rawHost)
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home.arpa')) return true
  if (net.isIPv4(host)) {
    const parts = host.split('.').map(Number)
    if (parts[0] === 10) return true
    if (parts[0] === 127) return true
    if (parts[0] === 169 && parts[1] === 254) return true
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
    if (parts[0] === 192 && parts[1] === 168) return true
    if (parts[0] === 0) return true
    return false
  }
  if (net.isIPv6(host)) {
    const h = host.replace(/^\[|\]$/g, '')
    if (h === '::1' || h === '::') return true
    if (h.startsWith('fc') || h.startsWith('fd')) return true
    if (h.startsWith('fe80:')) return true
    return false
  }
  return false
}

export function domainMatches(host, suffix) {
  const h = normalizeDomain(host)
  const s = normalizeDomain(suffix)
  if (!h || !s) return false
  return h === s || h.endsWith(`.${s}`)
}

export function median(values) {
  const a = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).slice().sort((x, y) => x - y)
  if (!a.length) return null
  const mid = Math.floor(a.length / 2)
  return a.length % 2 ? a[mid] : Math.round((a[mid - 1] + a[mid]) / 2)
}

export function nowIso() {
  return new Date().toISOString()
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }

export function createLogger(scope = 'sni-router', level = process.env.SNI_ROUTER_LOG_LEVEL || 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info
  const emit = (lvl, msg, fields) => {
    if ((LEVELS[lvl] ?? 20) < threshold) return
    const extra = fields && Object.keys(fields).length
      ? ' ' + Object.entries(fields).map(([k, v]) => `${k}=${typeof v === 'string' && !v.includes(' ') ? v : JSON.stringify(v)}`).join(' ')
      : ''
    const line = `${nowIso()} ${lvl.toUpperCase().padEnd(5)} [${scope}] ${msg}${extra}`
    if (lvl === 'error' || lvl === 'warn') console.error(line)
    else console.log(line)
  }
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function readJsonFile(file, fallback = null) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return fallback
    throw err
  }
}

export async function writeJsonAtomic(file, data) {
  const dir = path.dirname(file)
  await fs.promises.mkdir(dir, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  await fs.promises.rename(tmp, file)
}

export function errorMessage(err) {
  if (!err) return 'unknown error'
  return err.code ? `${err.code}: ${err.message}` : String(err.message || err)
}
