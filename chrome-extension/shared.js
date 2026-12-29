const DEFAULT_API_BASE = 'http://127.0.0.1:8765'
const MAX_NOTIFICATION_MESSAGE = 350

function normalizeApiBase(value) {
  let raw = String(value || '').trim()
  if (!raw) return DEFAULT_API_BASE
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return DEFAULT_API_BASE
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    return DEFAULT_API_BASE
  }
}

async function getApiBase() {
  try {
    if (globalThis.chrome?.storage?.local) {
      const stored = await chrome.storage.local.get('apiBase')
      return normalizeApiBase(stored?.apiBase)
    }
  } catch {}
  return DEFAULT_API_BASE
}

function stripPunctuation(value) {
  return String(value || '')
    .trim()
    .replace(/^[\s"'«»„“”<(\[]+/, '')
    .replace(/[\s"'«»„“”>)\],.;:!?]+$/u, '')
}

function looksLikeTarget(value) {
  const text = String(value || '').trim()
  if (!text || /\s/.test(text)) return false
  if (/^https?:\/\/[^/]/i.test(text)) return true
  return /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/\S*)?$/i.test(text)
}

function extractTargetFromText(text) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  const urlMatch = raw.match(/https?:\/\/[^\s<>"']+/i)
  if (urlMatch) return stripPunctuation(urlMatch[0])
  const candidate = raw
    .split(/\s+/)
    .map((part) => stripPunctuation(part))
    .find((part) => part && !part.startsWith('@') && looksLikeTarget(part))
  return candidate ? candidate.replace(/^\/\//, 'https://') : ''
}

function extractTarget(info) {
  if (info.linkUrl) return info.linkUrl
  const selection = String(info.selectionText || '').trim()
  if (selection) {
    const extracted = extractTargetFromText(selection)
    if (extracted) return extracted
    const token = selection.split(/\s+/).find((part) => part.includes('.') && !part.startsWith('@'))
    if (token) return stripPunctuation(token).replace(/^\/\//, 'https://')
    return stripPunctuation(selection.split(/\s+/)[0])
  }
  return info.pageUrl || null
}

function formatRoute(route, { detailed = false } = {}) {
  const meta = detailed && route.status != null && route.ms != null ? ` (${route.status}, ${route.ms} мс)` : ''
  if (route.route === 'direct') return `${route.domain} → напрямую${meta}`
  if (route.route === 'bypass') {
    const strategy = route.strategy || (detailed ? '—' : 'стратегия не указана')
    return `${route.domain} → bypass (${strategy})${meta}`
  }
  if (route.route === 'antizapret') return `${route.domain} → Antizapret${meta}`
  const mode = detailed ? ' (режим auto)' : ''
  return `${route.domain} → рабочий маршрут не найден: ${route.error || 'ошибка проверки'}${mode}`
}

function formatResult(data, { detailed = false } = {}) {
  const lines = [`${data.domain}: ${data.rootAdded ? 'проверен и добавлен' : 'проверен, уже был'} в Antizapret`]
  if (data.rootProbe?.ok) {
    lines.push(`Корень через Antizapret: HTTP ${data.rootProbe.status}, ${data.rootProbe.ms} мс`)
  }
  if (data.scanError) {
    lines.push(`Не удалось просканировать страницу: ${data.scanError}`)
  } else if (data.routes && data.routes.length) {
    if (detailed) lines.push(`Проверка зависимостей (${data.routes.length}):`)
    for (const route of data.routes) lines.push(formatRoute(route, { detailed }))
  } else if (data.scanned) {
    lines.push('Внешних CDN/статики на других доменах не найдено')
  } else if (detailed) {
    lines.push('Сканирование страницы отключено')
  }
  return lines.join('\n')
}
