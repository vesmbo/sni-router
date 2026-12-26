import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import tls from 'node:tls'
import { parseClientHello, classifyInitial, parseHttpHost } from '../src/sni.mjs'
import { generatePac } from '../src/http.mjs'
import { DEFAULT_CONFIG } from '../src/config.mjs'
import { encodeSocksAddress } from '../src/socks.mjs'
import { isPrivateHost, domainMatches, parseHostPort } from '../src/util.mjs'

async function captureTlsClientHello(servername) {
  return new Promise((resolve, reject) => {
    let client
    const server = net.createServer((sock) => {
      let buf = Buffer.alloc(0)
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        if (buf.length >= 5) {
          const recLen = buf.readUInt16BE(3)
          if (buf.length >= 5 + recLen) {
            sock.destroy()
            server.close()
            try { client?.destroy() } catch {}
            resolve(buf.subarray(0, 5 + recLen))
          }
        }
      })
      sock.on('error', () => {})
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      client = tls.connect({ host: '127.0.0.1', port, servername, rejectUnauthorized: false })
      client.on('error', () => {})
    })
    setTimeout(() => { try { server.close() } catch {} ; reject(new Error('timeout capturing ClientHello')) }, 3000).unref()
  })
}

test('parseClientHello извлекает SNI из настоящего TLS ClientHello', async () => {
  const hello = await captureTlsClientHello('test.example.com')
  const parsed = parseClientHello(hello)
  assert.equal(parsed.complete, true)
  assert.equal(parsed.isTls, true)
  assert.equal(parsed.sni, 'test.example.com')
  assert.equal(classifyInitial(hello, '93.184.216.34').domain, 'test.example.com')
  assert.equal(classifyInitial(hello, '93.184.216.34').protocol, 'tls')
})

test('parseClientHello запрашивает продолжение при неполном рекорде', () => {
  const partial = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x10, 0x01, 0x00, 0x00, 0x0c])
  assert.equal(parseClientHello(partial).complete, false)
  assert.equal(classifyInitial(partial, 'example.com').done, false)
})

test('classifyInitial разбирает HTTP Host и порт', () => {
  const req = Buffer.from('GET /path HTTP/1.1\r\nHost: Example.COM:8080\r\nUser-Agent: test\r\n\r\n')
  assert.equal(parseHttpHost(req), 'Example.COM')
  const info = classifyInitial(req, '')
  assert.equal(info.done, true)
  assert.equal(info.protocol, 'http')
  assert.equal(info.domain, 'example.com')
})

test('classifyInitial откатывается к адресу из SOCKS5', () => {
  const info = classifyInitial(Buffer.from('SSH-2.0-OpenSSH_9.0\r\n'), 'server.example.org')
  assert.equal(info.done, true)
  assert.equal(info.protocol, 'unknown')
  assert.equal(info.domain, 'server.example.org')
})

test('PAC: локальные сети DIRECT, остальное через локальный SOCKS5', () => {
  const pac = generatePac({ ...DEFAULT_CONFIG, listen: '127.0.0.1:1080' })
  assert.match(pac, /function FindProxyForURL/)
  assert.match(pac, /return "DIRECT"/)
  assert.match(pac, /SOCKS5 127\.0\.0\.1:1080/)
  const isPlainHostName = (h) => !h.includes('.')
  const shExpMatch = (value, pattern) => {
    const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
    return re.test(value)
  }
  const find = new Function('isPlainHostName', 'shExpMatch', `${pac}\nreturn FindProxyForURL`)(isPlainHostName, shExpMatch)
  assert.equal(find('http://192.168.1.1/', '192.168.1.1'), 'DIRECT')
  assert.equal(find('https://youtube.com/', 'youtube.com'), 'SOCKS5 127.0.0.1:1080')
  assert.equal(find('https://fdic.gov/', 'fdic.gov'), 'SOCKS5 127.0.0.1:1080')
  assert.equal(find('http://[fd00::1]/', 'fd00::1'), 'DIRECT')
  assert.equal(find('http://[fd00::1]/', '[fd00::1]'), 'DIRECT')
  assert.equal(find('http://[fe80::1]/', 'fe80::1'), 'DIRECT')
  assert.equal(find('http://172.20.1.1/', '172.20.1.1'), 'DIRECT')
  assert.equal(find('http://172.32.1.1/', '172.32.1.1'), 'SOCKS5 127.0.0.1:1080')
})

test('утилиты: приватные адреса и сопоставление доменов', () => {
  assert.equal(isPrivateHost('192.168.1.31'), true)
  assert.equal(isPrivateHost('10.0.0.5'), true)
  assert.equal(isPrivateHost('172.20.0.1'), true)
  assert.equal(isPrivateHost('172.32.0.1'), false)
  assert.equal(isPrivateHost('youtube.com'), false)
  assert.equal(domainMatches('rr1---sn.googlevideo.com', 'googlevideo.com'), true)
  assert.equal(domainMatches('notgooglevideo.com', 'googlevideo.com'), false)
  assert.equal(domainMatches('www.youtube.com', 'youtube.com'), true)
  assert.deepEqual(parseHostPort('[::1]:8765'), { host: '::1', port: 8765 })
  assert.deepEqual(parseHostPort('127.0.0.1:1080'), { host: '127.0.0.1', port: 1080 })
})

test('SOCKS5-адрес: домен, IPv4, IPv6', () => {
  const dom = encodeSocksAddress('example.com', 443)
  assert.equal(dom[0], 0x03)
  assert.equal(dom[1], 'example.com'.length)
  assert.equal(dom.readUInt16BE(dom.length - 2), 443)
  const v4 = encodeSocksAddress('1.2.3.4', 80)
  assert.deepEqual([...v4.subarray(0, 5)], [0x01, 1, 2, 3, 4])
  const v6 = encodeSocksAddress('::1', 8080)
  assert.equal(v6[0], 0x04)
  assert.equal(v6.length, 1 + 16 + 2)
})
