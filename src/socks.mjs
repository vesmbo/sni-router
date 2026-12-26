import net from 'node:net'
import { BufferedSocketReader, RouterTimeoutError } from './bufsocket.mjs'
import { isIp, normalizeDomain } from './util.mjs'

export class SocksError extends Error {
  constructor(message, replyCode = 0x01) {
    super(message)
    this.name = 'SocksError'
    this.replyCode = replyCode
  }
}

export function connectTcp(host, port, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new RouterTimeoutError(timeoutMs))
    }, timeoutMs)
    socket.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.setNoDelay(true)
      resolve(socket)
    })
    socket.once('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
  })
}

function ipv4ToBuffer(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) throw new Error(`некорректный IPv4: ${ip}`)
  return Buffer.from(parts)
}

function ipv6ToBuffer(ip) {
  const clean = ip.replace(/^\[|\]$/g, '')
  const halves = clean.split('::')
  if (halves.length > 2) throw new Error(`некорректный IPv6: ${ip}`)
  const parseSide = (side) => (side ? side.split(':') : [])
  let left = parseSide(halves[0])
  let right = halves.length === 2 ? parseSide(halves[1]) : []
  const expandV4 = (arr) => {
    const last = arr[arr.length - 1]
    if (last && last.includes('.')) {
      const b = ipv4ToBuffer(last)
      arr = arr.slice(0, -1).concat([((b[0] << 8) | b[1]).toString(16), ((b[2] << 8) | b[3]).toString(16)])
    }
    return arr
  }
  left = expandV4(left)
  right = expandV4(right)
  if (halves.length === 1) {
    if (left.length !== 8) throw new Error(`некорректный IPv6: ${ip}`)
  } else {
    const missing = 8 - left.length - right.length
    if (missing < 0) throw new Error(`некорректный IPv6: ${ip}`)
    left = left.concat(new Array(missing).fill('0'), right)
  }
  const out = Buffer.alloc(16)
  for (let i = 0; i < 8; i++) {
    const val = parseInt(left[i], 16)
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) throw new Error(`некорректный IPv6: ${ip}`)
    out.writeUInt16BE(val, i * 2)
  }
  return out
}

export function formatIpv6(buf) {
  const groups = []
  for (let i = 0; i < 8; i++) groups.push(buf.readUInt16BE(i * 2).toString(16))
  return groups.join(':')
}

export function encodeSocksAddress(host, port) {
  const h = String(host || '').replace(/^\[|\]$/g, '')
  let addr
  let atyp
  const v = net.isIP(h)
  if (v === 4) {
    atyp = 1
    addr = ipv4ToBuffer(h)
  } else if (v === 6) {
    atyp = 4
    addr = ipv6ToBuffer(h)
  } else {
    const domain = Buffer.from(h, 'ascii')
    if (domain.length === 0 || domain.length > 255) throw new Error(`некорректный домен: ${host}`)
    atyp = 3
    addr = Buffer.concat([Buffer.from([domain.length]), domain])
  }
  const portBuf = Buffer.alloc(2)
  portBuf.writeUInt16BE(port)
  return Buffer.concat([Buffer.from([atyp]), addr, portBuf])
}

export function socksReply(code = 0x00, bindHost = '0.0.0.0', bindPort = 0) {
  if (code !== 0x00) {
    // Для ошибок достаточно IPv4 0.0.0.0:0.
    return Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
  }
  return Buffer.concat([Buffer.from([0x05, 0x00, 0x00]), encodeSocksAddress(bindHost, bindPort)])
}

async function readSocksReply(reader, timeoutMs = 5000) {
  const head = await reader.readExact(4, timeoutMs)
  if (head[0] !== 0x05) throw new SocksError('неверная версия ответа SOCKS5', 0x01)
  const rep = head[1]
  const atyp = head[3]
  if (atyp === 0x01) {
    await reader.readExact(4, timeoutMs)
  } else if (atyp === 0x04) {
    await reader.readExact(16, timeoutMs)
  } else if (atyp === 0x03) {
    const len = (await reader.readExact(1, timeoutMs))[0]
    await reader.readExact(len, timeoutMs)
  } else {
    throw new SocksError(`неизвестный ATYP в ответе SOCKS5: ${atyp}`)
  }
  await reader.readExact(2, timeoutMs)
  return rep
}

/**
 * Серверная часть SOCKS5 (без аутентификации), команда CONNECT.
 * Возвращает {host, port, atyp}; reader остаётся привязанным к сокету.
 */
export async function acceptSocksClient(socket, reader, { timeoutMs = 10000 } = {}) {
  const head = await reader.readExact(2, timeoutMs)
  if (head[0] !== 0x05) throw new SocksError(`поддерживается только SOCKS5 (получено ${head[0]})`, 0x01)
  const nmethods = head[1]
  const methods = await reader.readExact(nmethods, timeoutMs)
  if (!methods.includes(0x00)) throw new SocksError('клиент не предложил метод без аутентификации', 0x07)
  socket.write(Buffer.from([0x05, 0x00]))

  const req = await reader.readExact(4, timeoutMs)
  if (req[0] !== 0x05) throw new SocksError('неверная версия SOCKS5-запроса', 0x01)
  const cmd = req[1]
  const atyp = req[3]
  let host
  if (atyp === 0x01) {
    const b = await reader.readExact(4, timeoutMs)
    host = Array.from(b).join('.')
  } else if (atyp === 0x04) {
    const b = await reader.readExact(16, timeoutMs)
    host = formatIpv6(b)
  } else if (atyp === 0x03) {
    const lenBuf = await reader.readExact(1, timeoutMs)
    const b = await reader.readExact(lenBuf[0], timeoutMs)
    host = normalizeDomain(b.toString('ascii'))
  } else {
    throw new SocksError(`неизвестный ATYP: ${atyp}`, 0x08)
  }
  const portBuf = await reader.readExact(2, timeoutMs)
  const port = portBuf.readUInt16BE(0)
  if (cmd !== 0x01) {
    throw new SocksError(`поддерживается только CONNECT (команда ${cmd})`, 0x07)
  }
  if (!host || !port) {
    throw new SocksError('пустой адрес назначения', 0x01)
  }
  // Отвечаем сразу: TLS ClientHello клиент пришлёт после успешного ответа.
  socket.write(socksReply(0x00))
  return { host, port, atyp }
}

/**
 * Подключается к вышестоящему SOCKS5-прокси (ciadpi) и делает CONNECT.
 * Возвращает {socket, leftover}. Сокет в paused-состоянии после detach.
 */
export async function connectViaSocks5({ proxyHost, proxyPort, targetHost, targetPort, timeoutMs = 5000 }) {
  const socket = await connectTcp(proxyHost, proxyPort, timeoutMs)
  const reader = new BufferedSocketReader(socket)
  try {
    socket.write(Buffer.from([0x05, 0x01, 0x00]))
    const method = await reader.readExact(2, timeoutMs)
    if (method[0] !== 0x05 || method[1] !== 0x00) throw new SocksError(`upstream SOCKS5 отказал в методе (${method[1]})`)
    const request = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), encodeSocksAddress(targetHost, targetPort)])
    socket.write(request)
    const rep = await readSocksReply(reader, timeoutMs)
    if (rep !== 0x00) throw new SocksError(`upstream SOCKS5 вернул ошибку ${rep}`, rep)
    const leftover = reader.detach()
    return { socket, leftover }
  } catch (err) {
    reader.detach()
    socket.destroy()
    throw err
  }
}

export { isIp }
