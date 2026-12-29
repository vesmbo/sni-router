importScripts('shared.js')

const MENU_ID = 'antizapret-add'
const REQUEST_TIMEOUT_MS = 95000

function setupContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Добавить в антизапрет',
      contexts: ['selection', 'link', 'page'],
    })
  })
}

chrome.runtime.onInstalled.addListener(setupContextMenu)
chrome.runtime.onStartup.addListener(setupContextMenu)

function shorten(text) {
  const value = String(text || '')
  return value.length > MAX_NOTIFICATION_MESSAGE ? `${value.slice(0, MAX_NOTIFICATION_MESSAGE - 1)}…` : value
}

function notify(title, message) {
  try {
    chrome.notifications.create(`antizapret-${Date.now()}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message: shorten(message),
    })
  } catch {}
}

async function requestAdd(target) {
  const base = await getApiBase()
  try {
    const response = await fetch(`${base}/antizapret/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target, scan: true }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    let data = {}
    try { data = await response.json() } catch {}
    if (!response.ok || !data.ok) {
      return { ok: false, error: data.error || `HTTP ${response.status}` }
    }
    return { ok: true, data }
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return { ok: false, error: `Запрос превысил ${Math.round(REQUEST_TIMEOUT_MS / 1000)} с. Проверьте sni-router на ${base}` }
    }
    return { ok: false, error: `Демон не отвечает. Проверьте, что sni-router запущен на ${base}` }
  }
}

async function addToAntizapret(target, { notifyResult = true } = {}) {
  const result = await requestAdd(target)
  if (notifyResult) {
    if (result.ok) notify('Антизапрет', formatResult(result.data))
    else notify('Антизапрет: ошибка', result.error)
  }
  return result
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'sni-antizapret-add') return false
  addToAntizapret(message.target, { notifyResult: false }).then(sendResponse)
  return true
})

chrome.commands?.onCommand.addListener(async (command) => {
  if (command !== 'add-current-page') return
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.url || !/^https?:\/\//i.test(tab.url)) {
    notify('Антизапрет: ошибка', 'Текущая вкладка не содержит HTTP/HTTPS-адрес')
    return
  }
  void addToAntizapret(tab.url, { notifyResult: true })
})

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId !== MENU_ID) return
  const target = extractTarget(info)
  if (!target) {
    notify('Антизапрет: ошибка', 'Не удалось определить URL')
    return
  }
  void addToAntizapret(target, { notifyResult: true })
})
