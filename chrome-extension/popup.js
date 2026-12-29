const input = document.getElementById('target')
const addButton = document.getElementById('add')
const currentButton = document.getElementById('current')
const statusBox = document.getElementById('status')
const sourceHint = document.getElementById('source-hint')
const apiInput = document.getElementById('api')

let currentTabUrl = ''

function setStatus(kind, message) {
  statusBox.className = `status show ${kind}`
  statusBox.textContent = message
}

function setBusy(busy) {
  addButton.disabled = busy
  currentButton.disabled = busy
  input.disabled = busy
  apiInput.disabled = busy
}

function renderResult(result) {
  if (!result.ok) {
    setStatus('error', result.error || 'Не удалось добавить')
    return
  }
  setStatus('ok', formatResult(result.data, { detailed: true }))
}

async function submit(target) {
  const value = String(target || '').trim()
  if (!value) {
    setStatus('error', 'Укажите URL или домен')
    input.focus()
    return
  }
  setBusy(true)
  setStatus('ok', 'Добавляю и сканирую страницу…')
  try {
    const result = await chrome.runtime.sendMessage({ type: 'sni-antizapret-add', target: value })
    renderResult(result || { ok: false, error: 'Нет ответа от расширения' })
  } catch (err) {
    setStatus('error', `Ошибка: ${err?.message || err}`)
  } finally {
    setBusy(false)
  }
}

async function loadApiBase() {
  try {
    const stored = await chrome.storage.local.get('apiBase')
    const value = normalizeApiBase(stored?.apiBase)
    apiInput.value = value === DEFAULT_API_BASE ? '' : value
    apiInput.placeholder = DEFAULT_API_BASE
  } catch {}
}

async function saveApiBase() {
  const raw = apiInput.value.trim()
  const normalized = normalizeApiBase(raw)
  if (normalized !== DEFAULT_API_BASE) {
    try {
      const origin = `${new URL(normalized).origin}/*`
      const granted = await chrome.permissions.request({ origins: [origin] })
      if (!granted) {
        setStatus('error', 'Нет разрешения на доступ к указанному адресу API')
        await loadApiBase()
        return
      }
    } catch {
      setStatus('error', 'Некорректный адрес API')
      await loadApiBase()
      return
    }
  }
  try {
    await chrome.storage.local.set({ apiBase: normalized === DEFAULT_API_BASE ? '' : normalized })
    apiInput.value = normalized === DEFAULT_API_BASE ? '' : normalized
    setStatus('ok', `API: ${normalized}`)
  } catch {}
}

async function init() {
  await loadApiBase()
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    const tab = tabs[0]
    if (tab?.url && /^https?:\/\//i.test(tab.url)) currentTabUrl = tab.url
  } catch {}

  let clipboardTarget = ''
  try {
    const clipboardText = await navigator.clipboard.readText()
    clipboardTarget = extractTargetFromText(clipboardText)
  } catch {}

  if (clipboardTarget) {
    input.value = clipboardTarget
    sourceHint.textContent = 'URL взят из буфера обмена — можно изменить'
  } else if (currentTabUrl) {
    input.value = currentTabUrl
    sourceHint.textContent = 'Текущая вкладка — можно изменить'
  } else {
    sourceHint.textContent = 'Вставьте URL или домен вручную'
  }
  input.focus()
  input.select()
}

addButton.addEventListener('click', () => void submit(input.value))
currentButton.addEventListener('click', () => {
  if (currentTabUrl) {
    input.value = currentTabUrl
    sourceHint.textContent = 'Текущая вкладка — можно изменить'
  }
  void submit(input.value)
})
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault()
    void submit(input.value)
  }
})
apiInput.addEventListener('change', () => void saveApiBase())

void init()
