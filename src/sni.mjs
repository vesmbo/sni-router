import { isIp, normalizeDomain } from './util.mjs'

const TLS_HANDSHAKE = 0x16
const CLIENT_HELLO = 0x01
const EXT_SERVER_NAME = 0x0000

/**
 * Разбирает первый TLS-рекорд с ClientHello. Ничего не расшифровывает.
 * Возвращает { complete, needed?, isTls?, sni?, recordLen?, error? }.
 */
export function parseClientHello(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5) return { complete: false, needed: 5 }
  if (buf[0] !== TLS_HANDSHAKE) return { complete: true, isTls: false, sni: null }
  const recordLen = buf.readUInt16BE(3)
  if (recordLen > 0x4800) return { complete: true, isTls: false, sni: null, error: 'record-too-large' }
  if (buf.length < 5 + recordLen) return { complete: false, needed: 5 + recordLen, isTls: true }
  const record = buf.subarray(5, 5 + recordLen)
  if (record.length < 4 || record[0] !== CLIENT_HELLO) return { complete: true, isTls: true, sni: null }
  const hsLen = record.readUIntBE(1, 3)
  if (hsLen + 4 > record.length + 1) {
    // Некоторые клиенты режут ClientHello на несколько TLS-рекордов; для альфы это исчерпывающий случай.
    return { complete: true, isTls: true, sni: null, error: 'handshake-spans-records' }
  }
  let p = 4
  const end = Math.min(record.length, 4 + hsLen)
  try {
    if (p + 2 + 32 > end) return { complete: true, isTls: true, sni: null }
    p += 2 + 32 // legacy_version + random
    if (p + 1 > end) return { complete: true, isTls: true, sni: null }
    const sidLen = record[p]
    p += 1 + sidLen
    if (p + 2 > end) return { complete: true, isTls: true, sni: null }
    const csLen = record.readUInt16BE(p)
    p += 2 + csLen
    if (p + 1 > end) return { complete: true, isTls: true, sni: null }
    const compLen = record[p]
    p += 1 + compLen
    if (p === end) return { complete: true, isTls: true, sni: null }
    if (p + 2 > end) return { complete: true, isTls: true, sni: null }
    const extTotal = record.readUInt16BE(p)
    p += 2
    const extEnd = Math.min(end, p + extTotal)
    let sni = null
    while (p + 4 <= extEnd) {
      const type = record.readUInt16BE(p)
      const len = record.readUInt16BE(p + 2)
      p += 4
      if (p + len > extEnd) break
      if (type === EXT_SERVER_NAME && len >= 5) {
        const listLen = record.readUInt16BE(p)
        let q = p + 2
        const listEnd = Math.min(p + 2 + listLen, p + len)
        while (q + 3 <= listEnd) {
          const nameType = record[q]
          const nameLen = record.readUInt16BE(q + 1)
          q += 3
          if (q + nameLen > listEnd) break
          if (nameType === 0) {
            const candidate = record.subarray(q, q + nameLen).toString('ascii')
            if (candidate && !/[\x00-\x20\x7f]/.test(candidate)) sni = normalizeDomain(candidate)
            break
          }
          q += nameLen
        }
      }
      p += len
    }
    return { complete: true, isTls: true, sni, recordLen }
  } catch (err) {
    return { complete: true, isTls: true, sni: null, error: err.message }
  }
}

export function parseHttpHost(buf) {
  const text = buf.subarray(0, Math.min(buf.length, 32768)).toString('latin1')
  const m = text.match(/\r\nhost:[ \t]*([^\r\n]+)/i)
  if (!m) return null
  let host = m[1].trim()
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    if (end > 0) host = host.slice(1, end)
  } else {
    const colon = host.lastIndexOf(':')
    if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) host = host.slice(0, colon)
  }
  return host || null
}

/**
 * Определяет, достаточно ли данных для маршрутизации.
 * targetHost — адрес из SOCKS5-запроса (домен или IP).
 */
export function classifyInitial(buf, targetHost = '') {
  const targetDomain = isIp(targetHost) ? '' : normalizeDomain(targetHost)
  if (!buf || buf.length === 0) return { done: false }
  if (buf[0] === TLS_HANDSHAKE) {
    if (buf.length < 5) return { done: false }
    const recLen = buf.readUInt16BE(3)
    if (recLen > 0x4800) {
      return { done: true, protocol: 'tls', domain: targetDomain, sni: null, error: 'record-too-large' }
    }
    if (buf.length < 5 + recLen) return { done: false }
    const parsed = parseClientHello(buf)
    return {
      done: true,
      protocol: 'tls',
      sni: parsed.sni || null,
      domain: parsed.sni || targetDomain,
      error: parsed.error,
    }
  }
  const head = buf.subarray(0, 8).toString('latin1')
  if (/^(GET|HEAD|POST|PUT|OPTIONS|CONNECT|DELETE|PATCH) /.test(head)) {
    if (buf.length < 16384 && buf.indexOf('\r\n\r\n') < 0) return { done: false }
    const host = parseHttpHost(buf)
    return { done: true, protocol: 'http', sni: null, domain: normalizeDomain(host || targetDomain), error: null }
  }
  if (buf.length < 5) return { done: false }
  return { done: true, protocol: 'unknown', sni: null, domain: targetDomain, error: null }
}
