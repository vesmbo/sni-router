import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  domainsFromUrls,
  extractCssImports,
  extractCssUrls,
  extractHtmlReferences,
  fetchTextDirect,
  fetchViaSocks,
  parseTarget,
  scanPage,
} from '../src/domain-scanner.mjs'

const execFileAsync = promisify(execFile)
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

async function getFreePort() {
  const probe = net.createServer()
  const port = await listen(probe)
  await new Promise((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())))
  return port
}

function closeServer(server, sockets) {
  for (const socket of sockets) socket.destroy()
  server.closeAllConnections?.()
  return new Promise((resolve) => server.close(() => resolve()))
}

async function withHttpServer(handler, fn) {
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    try {
      handler(req, res)
    } catch (err) {
      res.writeHead(500)
      res.end(String(err))
    }
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  const port = await listen(server)
  try {
    return await fn(port)
  } finally {
    await closeServer(server, sockets)
  }
}

async function withSocksProxy(fn) {
  const sockets = new Set()
  const server = net.createServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    client.on('error', () => {})
    let stage = 0
    let buf = Buffer.alloc(0)
    let upstream = null
    let onData
    const fail = () => {
      client.destroy()
      upstream?.destroy()
    }
    onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (stage === 0) {
        if (buf.length < 2) return
        const nmethods = buf[1]
        if (buf.length < 2 + nmethods) return
        buf = buf.subarray(2 + nmethods)
        client.write(Buffer.from([0x05, 0x00]))
        stage = 1
      }
      if (stage !== 1) return
      if (buf.length < 4) return
      if (buf[0] !== 0x05 || buf[1] !== 0x01) return fail()
      const atyp = buf[3]
      let host
      let offset
      if (atyp === 0x01) {
        if (buf.length < 8) return
        host = [...buf.subarray(4, 8)].join('.')
        offset = 8
      } else if (atyp === 0x03) {
        if (buf.length < 5) return
        const len = buf[4]
        if (buf.length < 5 + len + 2) return
        host = buf.subarray(5, 5 + len).toString('ascii')
        offset = 5 + len
      } else {
        return fail()
      }
      if (buf.length < offset + 2) return
      const port = buf.readUInt16BE(offset)
      const rest = buf.subarray(offset + 2)
      stage = 2
      client.pause()
      client.removeListener('data', onData)
      upstream = net.connect({ host, port })
      sockets.add(upstream)
      upstream.on('close', () => {
        sockets.delete(upstream)
        client.destroy()
      })
      upstream.on('error', () => client.destroy())
      client.on('close', () => upstream.destroy())
      upstream.once('connect', () => {
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
        if (rest.length) upstream.write(rest)
        client.pipe(upstream)
        upstream.pipe(client)
        client.resume()
      })
    }
    client.on('data', onData)
  })
  const port = await listen(server)
  try {
    return await fn(port)
  } finally {
    await closeServer(server, sockets)
  }
}

test('parseTarget нормализует URL и корневой домен', () => {
  assert.deepEqual(parseTarget('rutor.info'), { url: 'https://rutor.info/', domain: 'rutor.info' })
  assert.deepEqual(parseTarget('rutor.info/top'), { url: 'https://rutor.info/top', domain: 'rutor.info' })
  assert.equal(parseTarget('https://www.RuTor.info/top').domain, 'rutor.info')
  assert.equal(parseTarget('http://example.com:8080/a').url, 'http://example.com:8080/a')
  assert.throws(() => parseTarget(''), /пустой адрес/)
  assert.throws(() => parseTarget('ftp://example.com/file'), /только http\/https/)
  assert.throws(() => parseTarget('mailto:user@example.com'), /только http\/https/)
})

test('extractHtmlReferences собирает CDN/статику, но не внешние ссылки <a>', () => {
  const html = `<!doctype html><html><head>
<base href="https://static.example.com/app/">
<link rel="stylesheet" href="/css/main.css">
<link rel="canonical" href="https://example.com/page">
<link rel="preconnect" href="//fonts.example.net">
<script src="https://www.cdn.example.org/app.js"></script>
<style>
  @import "https://css.example.net/theme.css";
  .a { background: url('/img/bg.png'); }
  .b { background: url(https://img.example.com/a.png); }
</style>
</head><body>
<a href="https://outbound.example.com/">link</a>
<img src="https://www.pics.example.com/1.jpg"
     srcset="https://p2.example.com/2.jpg 2x, https://www.p3.example.com/3.jpg 3x">
<img data-src="https://lazy.example.com/x.jpg">
<div style="background:url(&quot;https://bg.example.com/b.png&quot;)"></div>
<img src="data:image/png;base64,AAAA">
</body></html>`

  const refs = extractHtmlReferences(html, 'https://www.site.test/page')
  assert.equal(refs.baseUrl, 'https://static.example.com/app/')
  assert.ok(refs.stylesheetUrls.includes('https://static.example.com/css/main.css'))
  assert.ok(refs.stylesheetUrls.includes('https://css.example.net/theme.css'))

  const domains = domainsFromUrls(refs.resourceUrls, 'site.test')
  for (const expected of [
    'static.example.com',
    'fonts.example.net',
    'cdn.example.org',
    'css.example.net',
    'img.example.com',
    'pics.example.com',
    'p2.example.com',
    'p3.example.com',
    'lazy.example.com',
    'bg.example.com',
  ]) {
    assert.ok(domains.includes(expected), `ожидался домен ${expected}, получено: ${domains.join(', ')}`)
  }
  assert.ok(!domains.includes('outbound.example.com'), 'внешняя ссылка <a> не должна добавляться')
  assert.ok(!domains.includes('site.test'))
  const sameSite = domainsFromUrls([
    ...refs.resourceUrls,
    'https://cdn.site.test/app.js',
    'https://www.site.test/logo.png',
  ], 'site.test')
  assert.ok(!sameSite.includes('cdn.site.test'))
  assert.ok(!sameSite.includes('site.test'))
})

test('domainsFromUrls отбрасывает свои поддомены, IP, localhost и соблюдает лимит', () => {
  const urls = [
    'https://sub.example.com/x',
    'https://other.example.com/x',
    'https://cdn.example.net/a.png',
    'http://192.168.1.10/a.png',
    'http://10.0.0.1/b.png',
    'https://localhost/a',
    'https://www.shop.example.org/x',
    'https://two.example.org/x',
  ]
  assert.deepEqual(domainsFromUrls(urls, 'example.com'), [
    'cdn.example.net',
    'shop.example.org',
    'two.example.org',
  ])
  assert.deepEqual(domainsFromUrls(urls, 'example.com', { maxDomains: 1 }), ['cdn.example.net'])
  assert.deepEqual(domainsFromUrls(urls, 'example.com', { exclude: ['cdn.example.net'] }).slice(0, 1), ['shop.example.org'])
})

test('extractCssUrls и extractCssImports разбирают url(), @import и data:', () => {
  const css = `
    @import "https://fonts.example.com/css?family=Inter&display=swap";
    @import url('/more.css');
    .a { background: url("https://cdn.example.com/a.png"); }
    .b { background: url(data:image/png;base64,AAAA); }
    .c { src: url(../fonts/x.woff2) format('woff2'); }
  `
  const urls = extractCssUrls(css, 'https://site.example.com/css/main.css')
  assert.deepEqual(urls, [
    'https://fonts.example.com/css?family=Inter&display=swap',
    'https://site.example.com/more.css',
    'https://cdn.example.com/a.png',
    'https://site.example.com/fonts/x.woff2',
  ])
  assert.deepEqual(extractCssImports(css, 'https://site.example.com/css/main.css'), [
    'https://fonts.example.com/css?family=Inter&display=swap',
    'https://site.example.com/more.css',
  ])
})

test('scanPage проходит HTML и подключённые CSS, вызывая onDomains', async () => {
  await withHttpServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<html><head>
        <link rel="stylesheet" href="/style.css">
        <link rel="icon" href="https://www.icons.example.com/i.ico">
      </head><body>
        <a href="https://outbound.example.net/">x</a>
        <img src="https://cdn.example.com/a.png">
        <script src="//www.static.example.org/app.js"></script>
      </body></html>`)
      return
    }
    if (req.url === '/style.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' })
      res.end(`@import "/more.css"; @font-face { src: url("https://fonts.example.net/f.woff2"); }`)
      return
    }
    if (req.url === '/more.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' })
      res.end('.x { background: url(https://bg.example.com/x.png); }')
      return
    }
    res.writeHead(404)
    res.end('not found')
  }, async (port) => {
    const pageUrl = `http://127.0.0.1:${port}/`
    const batches = []
    const result = await scanPage(pageUrl, {
      rootDomain: '127.0.0.1',
      fetchText: fetchTextDirect,
      allowPrivate: true,
      onDomains: (fresh, all) => {
        batches.push({ fresh, all })
      },
    })
    assert.equal(result.pageUrl, pageUrl)
    assert.deepEqual(result.domains, [
      'bg.example.com',
      'cdn.example.com',
      'fonts.example.net',
      'icons.example.com',
      'static.example.org',
    ])
    assert.equal(result.stylesheetsScanned, 2)
    assert.deepEqual(result.errors, [])
    assert.ok(batches.length >= 2)
    assert.deepEqual([...batches.at(-1).all].sort(), result.domains)
  })
})

test('scanPage сообщает HTTP-ошибку страницы', async () => {
  await withHttpServer((req, res) => {
    res.writeHead(404)
    res.end('not found')
  }, async (port) => {
    await assert.rejects(
      scanPage(`http://127.0.0.1:${port}/`, { rootDomain: '127.0.0.1', fetchText: fetchTextDirect, allowPrivate: true }),
      /HTTP 404/,
    )
  })
})

test('fetchViaSocks загружает HTTP-страницу через локальный SOCKS5-прокси', async () => {
  await withHttpServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/page' })
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<html><body>socks-ok</body></html>')
  }, async (httpPort) => {
    await withSocksProxy(async (socksPort) => {
      const res = await fetchViaSocks(`http://127.0.0.1:${httpPort}/redirect`, {
        proxyHost: '127.0.0.1',
        proxyPort: socksPort,
        timeoutMs: 3000,
      })
      assert.equal(res.status, 200)
      assert.equal(res.url, `http://127.0.0.1:${httpPort}/page`)
      assert.match(res.body, /socks-ok/)
    })
  })
})

test('CLI antizapret add --no-scan сохраняет домен офлайн в конфиг', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sni-router-cli-'))
  try {
    const port = await getFreePort()
    const offlineListen = `127.0.0.1:${port}`
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({
      listen: offlineListen,
      httpListen: offlineListen,
    }))
    const { stdout } = await execFileAsync(process.execPath, [
      'bin/sni-router.mjs',
      'antizapret',
      'add',
      'https://www.Example.com/path',
      '--no-scan',
      '--json',
    ], {
      cwd: repoRoot,
      env: { ...process.env, SNI_ROUTER_CONFIG_DIR: dir, SNI_ROUTER_LOG_LEVEL: 'error' },
    })
    const data = JSON.parse(stdout)
    assert.equal(data.ok, true)
    assert.equal(data.offline, true)
    assert.equal(data.results.length, 1)
    assert.equal(data.results[0].domain, 'example.com')
    assert.equal(data.results[0].rootAdded, true)
    assert.equal(data.results[0].scanned, false)
    const cfg = JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8'))
    assert.deepEqual(cfg.antizapretDomains, ['example.com'])
    assert.ok(!cfg.bypassDomains.includes('example.com'))
    assert.ok(!cfg.directDomains.includes('example.com'))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
