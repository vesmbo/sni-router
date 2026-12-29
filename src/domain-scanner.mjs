import dns from 'node:dns/promises'
import net from 'node:net'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { connectViaSocks5 } from './socks.mjs'
import { errorMessage, isIp, isPrivateHost, normalizeDomain } from './util.mjs'

export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36'

export const SCAN_LIMITS = {
  maxHtmlBytes: 2 * 1024 * 1024,
  maxCssBytes: 512 * 1024,
  maxCssFiles: 6,
  maxDomains: 50,
  maxRedirects: 5,
}

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

function decodeHtmlEntities(value) {
  return String(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === '#') {
      const isHex = code[1].toLowerCase() === 'x'
      const num = parseInt(isHex ? code.slice(2) : code.slice(1), isHex ? 16 : 10)
      if (Number.isFinite(num) && num >= 0 && num <= 0x10ffff) {
        try { return String.fromCodePoint(num) } catch {}
      }
      return match
    }
    const named = NAMED_ENTITIES[code.toLowerCase()]
    return named !== undefined ? named : match
  })
}

export function canonicalDomain(host) {
  let h = normalizeDomain(host)
  if (h.startsWith('www.') && h.slice(4).includes('.')) h = h.slice(4)
  return h
}

export function parseTarget(raw) {
  const input = String(raw ?? '').trim()
  if (!input) throw new Error('пустой адрес')
  let candidate = input
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    // Не принимаем mailto:, ftp: и т.п., но не путаем host:port со схемой.
    if (/^[a-z][a-z0-9+.-]*:/i.test(candidate) && !/^[^/:]+:\d+(?:[/?#]|$)/.test(candidate)) {
      throw new Error(`поддерживаются только http/https: ${input}`)
    }
    candidate = `https://${candidate}`
  }
  let url
  try {
    url = new URL(candidate)
  } catch {
    throw new Error(`некорректный адрес: ${input}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`поддерживаются только http/https: ${input}`)
  }
  const domain = canonicalDomain(url.hostname)
  if (!domain) throw new Error(`не удалось определить домен: ${input}`)
  return { url: url.toString(), domain }
}

function resolveHttpUrl(raw, baseUrl) {
  if (raw === undefined || raw === null) return null
  let value = decodeHtmlEntities(String(raw)).trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim()
  }
  if (!value || value.startsWith('#') || /^(?:data|blob|javascript|mailto|tel|about):/i.test(value)) return null
  try {
    const url = new URL(value, baseUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

function parseTagAttributes(tag) {
  const attrs = {}
  const re = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
  let m
  while ((m = re.exec(tag))) {
    attrs[m[1].toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return attrs
}

function extractBaseHref(html, pageUrl) {
  const m = /<base\b[^>]*>/i.exec(html)
  if (!m) return pageUrl
  const attrs = parseTagAttributes(m[0])
  if (!attrs.href) return pageUrl
  return resolveHttpUrl(attrs.href, pageUrl) || pageUrl
}

function extractSrcsetUrls(value, baseUrl) {
  const out = []
  const text = String(value || '').trim()
  if (!text) return out
  const add = (token) => {
    const url = resolveHttpUrl(token, baseUrl)
    if (url) out.push(url)
  }
  if (/^data:/i.test(text)) {
    // data: может содержать запятые; ищем только явные абсолютные URL.
    for (const m of text.matchAll(/(?:^|,\s*)((?:https?:)?\/\/[^\s,]+)/gi)) add(m[1])
    return out
  }
  for (const part of text.split(',')) {
    const token = part.trim().split(/\s+/)[0]
    if (token) add(token)
  }
  return out
}

export function extractCssUrls(css, baseUrl) {
  const text = String(css || '')
  const urls = []
  const add = (raw) => {
    const url = resolveHttpUrl(raw, baseUrl)
    if (url) urls.push(url)
  }
  const re = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)|@import\s+(?:"([^"]+)"|'([^']+)')/gi
  for (const m of text.matchAll(re)) {
    add(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5])
  }
  return [...new Set(urls)]
}

export function extractCssImports(css, baseUrl) {
  const text = String(css || '')
  const urls = []
  const re = /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)|"([^"]+)"|'([^']+)')/gi
  for (const m of text.matchAll(re)) {
    const url = resolveHttpUrl(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5], baseUrl)
    if (url) urls.push(url)
  }
  return [...new Set(urls)]
}

export function extractHtmlReferences(html, pageUrl) {
  const raw = String(html || '')
  // Не извлекаем ссылки из комментариев и JS: только разметка/стили.
  const text = raw
    .replace(/<!--[\s\S]*?-->/g, (m) => ' '.repeat(m.length))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, (m) => {
      const openEnd = m.indexOf('>') + 1
      const closeStart = m.toLowerCase().lastIndexOf('</script')
      if (openEnd <= 0 || closeStart < openEnd) return ' '.repeat(m.length)
      return m.slice(0, openEnd) + ' '.repeat(closeStart - openEnd) + m.slice(closeStart)
    })
  const baseUrl = extractBaseHref(text, pageUrl)
  const resourceUrls = []
  const stylesheetUrls = []
  const addResource = (raw) => {
    const url = resolveHttpUrl(raw, baseUrl)
    if (url) resourceUrls.push(url)
  }

  const attrRe = /\b(?:srcset|data-srcset|data-lazy-src|data-original|data-src|data-lazy|src|poster|background)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
  let m
  while ((m = attrRe.exec(text))) {
    const value = m[1] ?? m[2] ?? m[3] ?? ''
    const name = m[0].slice(0, m[0].indexOf('=')).trim().toLowerCase()
    if (name === 'srcset' || name === 'data-srcset') {
      resourceUrls.push(...extractSrcsetUrls(value, baseUrl))
    } else {
      addResource(value)
    }
  }

  const ignoredLinkRel = /\b(?:canonical|alternate|author|help|license|next|prev|search|me|bookmark)\b/
  for (const tagMatch of text.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = parseTagAttributes(tagMatch[0])
    if (!attrs.href) continue
    const rel = (attrs.rel || '').toLowerCase()
    if (ignoredLinkRel.test(rel)) continue
    const url = resolveHttpUrl(attrs.href, baseUrl)
    if (!url) continue
    resourceUrls.push(url)
    if (rel.split(/\s+/).includes('stylesheet') || (rel.includes('preload') && (attrs.as || '').toLowerCase() === 'style')) {
      stylesheetUrls.push(url)
    }
  }

  for (const tagMatch of text.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseTagAttributes(tagMatch[0])
    const key = (attrs.property || attrs.name || '').toLowerCase()
    if ((key === 'og:image' || key === 'twitter:image' || key === 'twitter:image:src') && attrs.content) {
      addResource(attrs.content)
    }
  }

  // Встроенные <style> и style="..." — обычные CSS-ссылки на шрифты/картинки.
  resourceUrls.push(...extractCssUrls(text, baseUrl))
  stylesheetUrls.push(...extractCssImports(text, baseUrl))

  return {
    baseUrl,
    resourceUrls: [...new Set(resourceUrls)],
    stylesheetUrls: [...new Set(stylesheetUrls)],
  }
}

export function domainsFromUrls(urls, rootDomain, { maxDomains = SCAN_LIMITS.maxDomains, exclude = [] } = {}) {
  const root = canonicalDomain(rootDomain)
  const seen = new Set((exclude || []).map(canonicalDomain).filter(Boolean))
  if (root) seen.add(root)
  const out = []
  for (const raw of urls) {
    if (out.length >= maxDomains) break
    let url
    try {
      url = new URL(raw)
    } catch {
      continue
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
    const host = normalizeDomain(url.hostname)
    if (!host || !host.includes('.') || isIp(host) || isPrivateHost(host)) continue
    if (root && (host === root || host.endsWith(`.${root}`))) continue
    const domain = canonicalDomain(host)
    if (!domain || seen.has(domain)) continue
    seen.add(domain)
    out.push(domain)
  }
  return out
}

function decodeChunked(buffer) {
  const chunks = []
  let offset = 0
  let sawChunk = false
  while (offset < buffer.length) {
    const lineEnd = buffer.indexOf('\r\n', offset)
    if (lineEnd < 0) break
    const line = buffer.subarray(offset, lineEnd).toString('latin1').split(';')[0].trim()
    const size = parseInt(line, 16)
    if (!Number.isFinite(size) || size < 0) return sawChunk ? Buffer.concat(chunks) : null
    offset = lineEnd + 2
    if (size === 0) break
    sawChunk = true
    if (offset + size > buffer.length) {
      chunks.push(buffer.subarray(offset))
      break
    }
    chunks.push(buffer.subarray(offset, offset + size))
    offset += size + 2
  }
  return Buffer.concat(chunks)
}

const MAX_DECODED_BYTES = 4 * 1024 * 1024

function decodeBody(buffer, headers) {
  let body = buffer
  const te = (headers['transfer-encoding'] || '').toLowerCase()
  if (te.includes('chunked')) {
    const decoded = decodeChunked(body)
    if (decoded !== null) body = decoded
  }
  const ce = (headers['content-encoding'] || '').toLowerCase()
  const limit = { maxOutputLength: MAX_DECODED_BYTES }
  try {
    if (ce.includes('gzip')) body = zlib.gunzipSync(body, limit)
    else if (ce.includes('deflate')) body = zlib.inflateSync(body, limit)
    else if (ce.includes('br')) body = zlib.brotliDecompressSync(body, limit)
  } catch (err) {
    if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|Cannot create a Buffer/i.test(errorMessage(err))) {
      throw new Error(`распакованный ответ превышает ${MAX_DECODED_BYTES} байт`)
    }
    throw new Error(`не удалось распаковать ответ (${ce.trim()}): ${errorMessage(err)}`)
  }
  return body
}

function parseHttpResponse(buffer, truncated) {
  const sep = buffer.indexOf('\r\n\r\n')
  if (sep < 0) throw new Error('сервер не вернул HTTP-заголовки')
  const lines = buffer.subarray(0, sep).toString('latin1').split('\r\n')
  const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(lines[0])
  if (!statusMatch) throw new Error(`некорректный HTTP-ответ: ${lines[0]}`)
  const headers = {}
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    headers[key] = headers[key] ? `${headers[key]}, ${value}` : value
  }
  const body = decodeBody(buffer.subarray(sep + 4), headers).toString('utf8')
  return { status: Number(statusMatch[1]), headers, body, truncated: Boolean(truncated) }
}

function collectSocket(socket, { maxBytes, timeoutMs, initial = null }) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    let truncated = false
    let timer = null

    const cleanup = () => {
      clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.removeListener('end', onEnd)
      socket.removeListener('close', onClose)
      socket.removeListener('error', onError)
    }
    const finish = (err) => {
      if (settled) return
      settled = true
      cleanup()
      const buffer = Buffer.concat(chunks)
      try { socket.destroy() } catch {}
      if (err) reject(err)
      else resolve({ buffer, truncated })
    }
    const onData = (chunk) => {
      if (settled) return
      if (total + chunk.length > maxBytes) {
        if (maxBytes > total) chunks.push(chunk.subarray(0, maxBytes - total))
        total = maxBytes
        truncated = true
        finish()
        return
      }
      chunks.push(chunk)
      total += chunk.length
    }
    const onEnd = () => finish()
    const onClose = () => finish()
    const onError = (err) => finish(err)

    timer = setTimeout(() => finish(new Error(`таймаут чтения ${timeoutMs} мс`)), timeoutMs)
    socket.on('data', onData)
    socket.on('end', onEnd)
    socket.on('close', onClose)
    socket.on('error', onError)
    if (initial?.length) onData(initial)
    if (!settled) socket.resume()
  })
}

function connectTls(socket, host, timeoutMs) {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({
      socket,
      servername: isIp(host) ? undefined : host,
      ALPNProtocols: ['http/1.1'],
    })
    socket.resume()
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      tlsSocket.destroy()
      reject(new Error(`таймаут TLS ${timeoutMs} мс`))
    }, timeoutMs)
    const onError = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    }
    tlsSocket.once('error', onError)
    tlsSocket.once('secureConnect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      tlsSocket.removeListener('error', onError)
      resolve(tlsSocket)
    })
  })
}

function remainingMs(deadline, fallback) {
  if (!deadline) return fallback
  const left = deadline - Date.now()
  if (left <= 0) throw new Error(`таймаут ${fallback} мс`)
  return left
}

async function requestOnce(urlString, { connect, userAgent = DEFAULT_USER_AGENT, accept = '*/*', timeoutMs = 8000, maxBytes = SCAN_LIMITS.maxHtmlBytes, deadline = null }) {
  const url = new URL(urlString)
  const host = normalizeDomain(url.hostname)
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80)
  const conn = await connect(host, port, { timeoutMs: remainingMs(deadline, timeoutMs) })
  let socket = conn?.socket || conn
  let leftover = conn?.leftover || null
  if (!socket) throw new Error('не удалось установить соединение')
  socket.setNoDelay?.(true)
  if (url.protocol === 'https:') {
    if (leftover?.length) {
      socket.unshift(leftover)
      leftover = null
    }
    socket = await connectTls(socket, host, remainingMs(deadline, timeoutMs))
  }
  const path = `${url.pathname || '/'}${url.search || ''}`
  const request = [
    `GET ${path} HTTP/1.1`,
    `Host: ${url.host}`,
    `User-Agent: ${userAgent}`,
    `Accept: ${accept}`,
    'Accept-Encoding: identity',
    'Connection: close',
    '',
    '',
  ].join('\r\n')
  socket.write(request)
  const { buffer, truncated } = await collectSocket(socket, {
    maxBytes,
    timeoutMs: remainingMs(deadline, timeoutMs),
    initial: leftover,
  })
  return parseHttpResponse(buffer, truncated)
}

async function fetchTextWithConnect(url, connect, options = {}) {
  const maxRedirects = options.maxRedirects ?? SCAN_LIMITS.maxRedirects
  const totalTimeoutMs = options.timeoutMs ?? 8000
  const deadline = Date.now() + totalTimeoutMs
  let current = url
  for (let i = 0; i <= maxRedirects; i++) {
    const res = await requestOnce(current, { ...options, connect, timeoutMs: totalTimeoutMs, deadline })
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      if (i === maxRedirects) throw new Error('слишком много редиректов')
      let next
      try {
        next = new URL(res.headers.location, current)
      } catch {
        throw new Error(`некорректный редирект: ${res.headers.location}`)
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error('редирект не на http/https')
      current = next.toString()
      continue
    }
    return { ...res, url: current }
  }
  throw new Error('слишком много редиректов')
}

export async function fetchViaConnect(url, connect, options = {}) {
  return fetchTextWithConnect(url, connect, { ...options })
}

export async function fetchViaSocks(url, options = {}) {
  const proxyHost = options.proxyHost
  const proxyPort = Number(options.proxyPort)
  if (!proxyHost || !Number.isInteger(proxyPort) || proxyPort <= 0) throw new Error('не указан SOCKS5-прокси')
  const timeoutMs = options.timeoutMs ?? 10000
  const connect = async (host, port, connectOptions = {}) => {
    return connectViaSocks5({
      proxyHost,
      proxyPort,
      targetHost: host,
      targetPort: port,
      timeoutMs: connectOptions.timeoutMs ?? options.connectTimeoutMs ?? timeoutMs,
    })
  }
  return fetchTextWithConnect(url, connect, { ...options, timeoutMs })
}

async function assertPublicTarget(url, allowPrivate) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('разрешены только http/https')
  const host = normalizeDomain(url.hostname)
  if (!host) throw new Error('пустой хост запроса')
  if (allowPrivate) return
  if (isPrivateHost(host)) throw new Error(`запрос к приватному адресу запрещён: ${host}`)
  if (net.isIP(host) !== 0) return
  let addresses
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true })
  } catch (err) {
    throw new Error(`не удалось разрешить ${host}: ${errorMessage(err)}`)
  }
  if (addresses.some((a) => isPrivateHost(a.address))) {
    throw new Error(`запрос к приватному адресу запрещён: ${host}`)
  }
}

export async function fetchTextDirect(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? 10000
  const maxBytes = options.maxBytes ?? SCAN_LIMITS.maxHtmlBytes
  const maxRedirects = options.maxRedirects ?? SCAN_LIMITS.maxRedirects
  const allowPrivate = options.allowPrivate === true
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let current = url
    for (let i = 0; i <= maxRedirects; i++) {
      const target = new URL(current)
      await assertPublicTarget(target, allowPrivate)
      const res = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': options.userAgent || DEFAULT_USER_AGENT,
          Accept: options.accept || '*/*',
          'Accept-Encoding': 'identity',
        },
      })
      const location = res.headers.get('location')
      if ([301, 302, 303, 307, 308].includes(res.status) && location) {
        try { await res.body?.cancel?.() } catch {}
        if (i === maxRedirects) throw new Error('слишком много редиректов')
        let next
        try {
          next = new URL(location, current)
        } catch {
          throw new Error(`некорректный редирект: ${location}`)
        }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error('редирект не на http/https')
        current = next.toString()
        continue
      }
      const headers = Object.fromEntries(res.headers.entries())
      const reader = res.body?.getReader?.()
      if (!reader) {
        const raw = Buffer.from(await res.arrayBuffer())
        const body = raw.subarray(0, maxBytes).toString('utf8')
        return { status: res.status, headers, body, url: current, truncated: raw.length > maxBytes }
      }
      const chunks = []
      let total = 0
      let truncated = false
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (total + value.length > maxBytes) {
          chunks.push(Buffer.from(value.subarray(0, maxBytes - total)))
          truncated = true
          try { await reader.cancel() } catch {}
          break
        }
        chunks.push(Buffer.from(value))
        total += value.length
      }
      return {
        status: res.status,
        headers,
        body: Buffer.concat(chunks).toString('utf8'),
        url: current,
        truncated,
      }
    }
    throw new Error('слишком много редиректов')
  } catch (err) {
    if (err?.name === 'AbortError') throw new Error(`таймаут ${timeoutMs} мс`)
    throw err
  } finally {
    clearTimeout(timer)
  }
}

export async function scanPage(pageUrl, options = {}) {
  const fetchFn = options.fetchText || fetchTextDirect
  const rootDomain = canonicalDomain(options.rootDomain || parseTarget(pageUrl).domain)
  const maxCssFiles = options.maxCssFiles ?? SCAN_LIMITS.maxCssFiles
  const maxDomains = options.maxDomains ?? SCAN_LIMITS.maxDomains
  const maxHtmlBytes = options.maxHtmlBytes ?? SCAN_LIMITS.maxHtmlBytes
  const maxCssBytes = options.maxCssBytes ?? SCAN_LIMITS.maxCssBytes
  const onDomains = typeof options.onDomains === 'function' ? options.onDomains : null
  const onUrls = typeof options.onUrls === 'function' ? options.onUrls : null
  const fetchOptions = {}
  if (options.allowPrivate === true) fetchOptions.allowPrivate = true
  if (options.userAgent !== undefined) fetchOptions.userAgent = options.userAgent
  if (options.timeoutMs !== undefined) fetchOptions.timeoutMs = options.timeoutMs
  if (options.maxRedirects !== undefined) fetchOptions.maxRedirects = options.maxRedirects

  const page = await fetchFn(pageUrl, {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    maxBytes: maxHtmlBytes,
    ...fetchOptions,
  })
  if (page.status >= 400) throw new Error(`HTTP ${page.status}`)
  const finalUrl = page.url || pageUrl
  const htmlRefs = extractHtmlReferences(page.body, finalUrl)

  const domains = []
  let notifiedCount = 0
  const notify = async () => {
    if (!onDomains || notifiedCount >= domains.length) return
    const fresh = domains.slice(notifiedCount)
    notifiedCount = domains.length
    await onDomains(fresh, [...domains])
  }
  const addDomainUrls = async (urls, kind = 'resource') => {
    if (onUrls) await onUrls(urls, kind)
    if (domains.length >= maxDomains) return
    const found = domainsFromUrls(urls, rootDomain, {
      maxDomains: maxDomains - domains.length,
      exclude: domains,
    })
    domains.push(...found)
    await notify()
  }

  await addDomainUrls(htmlRefs.resourceUrls, 'html')

  const queue = [...htmlRefs.stylesheetUrls]
  const visited = new Set()
  const errors = []
  let stylesheetsScanned = 0
  while (queue.length && stylesheetsScanned < maxCssFiles && domains.length < maxDomains) {
    const cssUrl = queue.shift()
    if (!cssUrl || visited.has(cssUrl)) continue
    visited.add(cssUrl)
    stylesheetsScanned++
    try {
      const res = await fetchFn(cssUrl, {
        accept: 'text/css,*/*;q=0.1',
        maxBytes: maxCssBytes,
        ...fetchOptions,
      })
      if (res.status >= 400) {
        errors.push({ url: cssUrl, error: `HTTP ${res.status}` })
        continue
      }
      const cssBase = res.url || cssUrl
      await addDomainUrls(extractCssUrls(res.body, cssBase), 'css')
      for (const imported of extractCssImports(res.body, cssBase)) {
        if (!visited.has(imported) && !queue.includes(imported)) queue.push(imported)
      }
    } catch (err) {
      errors.push({ url: cssUrl, error: errorMessage(err) })
    }
  }

  return {
    pageUrl: finalUrl,
    domains: [...domains].sort(),
    stylesheetsScanned,
    errors,
  }
}
