# sni-router — альфа 0.1.0-alpha.1

> **Статус: ранняя альфа.** API, формат конфигурации и поведение могут меняться без обратной совместимости. Используйте на свой риск.

Умный локальный SOCKS5-роутер для обхода SNI-DPI без VPN и без подмены сертификатов.

Он слушает `127.0.0.1:1080`, смотрит SNI из TLS ClientHello (или `Host` у HTTP),
сначала пробует подключиться **напрямую**, а если прямое соединение не получило
ответ за `directProbeTimeoutMs` (по умолчанию 600 мс) — отправляет тот же
буферизованный ClientHello через **ByeDPI (`ciadpi`)**. Решение запоминается для
домена на `cacheTtlSeconds` (30 минут), чтобы не платить задержкой на каждом
соединении.

Дополнительно поднимается локальный HTTP-сервер `127.0.0.1:8765`:

- `/proxy.pac` — готовый PAC для Chrome/Firefox;
- `/health` — проверка живости;
- `/status` — состояние роутера, кэш доменов и последние подключения;
- `POST /mode` — закрепить домен (`auto`, `direct`, `bypass`);
- `POST /recheck` — сбросить кэш домена;
- `GET /strategies`, `POST /strategy` — список стратегий и применение выбранной с перезапуском `ciadpi`.

ByeDPI-стратегию можно подбирать встроенным тестером: он запускает `ciadpi` на
временном порту, проверяет домены настоящим HTTPS через SOCKS5 и сортирует
стратегии по проценту успеха и времени ответа.

---

## Архитектура

```text
Chrome / curl / yt-dlp
        │  SOCKS5 127.0.0.1:1080 (или PAC http://127.0.0.1:8765/proxy.pac)
        ▼
  sni-router (Node.js)
        │
        ├─ читает SNI / HTTP Host, буферизует первый запрос
        ├─ пробует DIRECT (таймаут 600 мс)
        │     └─ успех → relay, домен → cache=direct
        └─ таймаут/ошибка → SOCKS5 к ciadpi 127.0.0.1:18081
              └─ ciadpi (ByeDPI) ---> целевой сервер
                    домен → cache=bypass
```

Никакого MITM, расшифровки трафика и установки сертификатов нет: роутер
работает как обычный TCP-релей и меняет только исходящие пакеты ByeDPI.

---

## Быстрый старт

### 1. ByeDPI (`ciadpi`)

`ciadpi` — статический бинарник, лицензия MIT. Рекомендуемое место:

```bash
~/.local/bin/ciadpi
```

Установка:

```bash
yay -S --needed byedpi
# или скачать release hufrea/byedpi и положить бинарник как ~/.local/bin/ciadpi
```

Проверка: `~/.local/bin/ciadpi -v` → `17.3`.

Конфиг по умолчанию ищет `ciadpi` в `PATH`. В `~/.config/sni-router/config.json`
можно указать имя `ciadpi` (если оно есть в `PATH`) или путь, например
`~/.local/bin/ciadpi`.

### 2. Запуск демона вручную

```bash
cd ~/opencode_workflow/sni-router
node bin/sni-router.mjs daemon
```

Демон поднимет:

- SOCKS5 на `127.0.0.1:1080`;
- HTTP API/PAC на `127.0.0.1:8765`;
- управляемый `ciadpi` на `127.0.0.1:18081` с профилем `profileArgs`
  (по умолчанию `--oob 1 --tlsrec -5+se`).

Остановка: `Ctrl+C`. Логи идут в stdout/stderr.

### 3. Установка как пользовательский сервис systemd

```bash
cd ~/opencode_workflow/sni-router
./scripts/install.sh
```

Скрипт создаст:

- симлинк `~/.local/bin/sni-router` → `bin/sni-router.mjs`;
- пользовательский юнит `~/.config/systemd/user/sni-router.service`
  (сгенерирован под фактический путь проекта и `node`);
- выполнит `systemctl --user daemon-reload` и `enable --now`.

Полезные варианты:

```bash
./scripts/install.sh --no-start   # установить юнит, но не запускать
./scripts/install.sh --uninstall  # остановить, удалить юнит и симлинк
```

Управление:

```bash
systemctl --user status sni-router
journalctl --user -u sni-router -f
systemctl --user restart sni-router
```

Сервис пользовательский, поэтому запускается при входе пользователя в сессию
(в Omarchy/Hyprland это штатно). Если нужен старт до входа — отдельно
включается `loginctl enable-linger alex` (не требуется для обычной работы).

---

## Проверка работы

```bash
# health и PAC
curl -fsS http://127.0.0.1:8765/health
curl -fsS http://127.0.0.1:8765/proxy.pac | head

# прямой домен: должен пойти DIRECT и ответить быстро
curl --socks5-hostname 127.0.0.1:1080 -o /dev/null -w 'google: %{http_code} tls=%{time_appconnect}\n' https://www.google.com/

# проблемный домен: первый запрос может занять ~0.6–1.5 с (probe DIRECT → BYPASS)
curl --socks5-hostname 127.0.0.1:1080 -o /dev/null -w 'youtube: %{http_code} tls=%{time_appconnect}\n' https://www.youtube.com/

# повторный запрос к youtube уже из кэша bypass, быстрее
curl --socks5-hostname 127.0.0.1:1080 -o /dev/null -w 'youtube2: %{http_code} tls=%{time_appconnect}\n' https://www.youtube.com/

# состояние, кэш доменов и последние подключения
sni-router status
```

В логе демона видно, куда ушло соединение:

```text
route=direct domain=www.google.com probeMs=72
direct failed, trying bypass domain=www.youtube.com error=таймаут 600 мс
route=bypass domain=www.youtube.com reason=fallback connectMs=58
route=bypass domain=www.youtube.com reason=cache:bypass connectMs=64
```

---

## Интеграция с Chrome

Chrome можно направить на PAC через флаги запуска:

```text
--proxy-pac-url=http://127.0.0.1:8765/proxy.pac
--disable-quic
--force-webrtc-ip-handling-policy=disable_non_proxied_udp
```

- `--disable-quic` нужен потому, что QUIC ходит по UDP, а альфа поддерживает
  только TCP `CONNECT` (SOCKS5 UDP ASSOCIATE пока не реализован).
- `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` не даёт WebRTC
  обходить прокси напрямую.

**Важно про YBoost и конфликтующие расширения.** Если в профиле Chrome есть
расширение «ЮБуст» (или другое VPN/прокси-расширение), оно через
`chrome.proxy.settings` перезаписывает настройки прокси, поэтому `--proxy-pac-url`
может не сработать. Варианты:

1. Отдельный профиль Chrome для теста/YouTube:
   ```bash
   google-chrome-stable \
     --user-data-dir="$HOME/.config/google-chrome-sni" \
     --proxy-pac-url=http://127.0.0.1:8765/proxy.pac \
     --disable-quic \
     --force-webrtc-ip-handling-policy=disable_non_proxied_udp
   ```
2. Либо отключить/удалить YBoost в основном профиле и прописать три флага в
   `~/.config/chrome-flags.conf` (вручную, осознанно; скрипт установки этого не
   делает).

Для Firefox можно указать PAC URL в настройках прокси (автоматическая
конфигурация) либо использовать SOCKS5 `127.0.0.1:1080` с удалённым DNS.

---

## GUI в баре Omarchy

Плагин Omarchy Shell (Quickshell / Qt Quick QML). Исходники лежат в репозитории:

```text
omarchy-plugin/alex.snirouter/
├── manifest.json
├── Panel.qml
└── i18n/{en,ru}.json
```

Установка в домашний каталог Omarchy:

```bash
./scripts/install-plugin.sh
# или вручную:
cp -a omarchy-plugin/alex.snirouter ~/.config/omarchy/plugins/
omarchy plugin validate ~/.config/omarchy/plugins/alex.snirouter
omarchy restart shell
omarchy bar put alex.snirouter --after alex.vpn
```

Значок — глиф Nerd Font `md-router_network` (󱂇); при работающем демоне он
подсвечивается акцентным цветом.

Клик по значку открывает попап:

- состояние демона и версия;
- статистика: direct, bypass, fallbacks, errors, active;
- состояние ByeDPI (`upstream`, слушает / не слушает, pid, управляемый /
  внешний) и текущий профиль `profileArgs`;
- кэш доменов (список с прокруткой; видны 4 строки): причина, задержка и TTL;
  для каждого домена кнопки **Авто / Напрямую / В обход** — вызывают
  `POST /mode` и сразу обновляют состояние;
- **Тест стратегий**: кнопка «Тест YouTube» запускает
  `sni-router test --group youtube --json --timeout 3 --delay 300` в фоне,
  показывает лучшую стратегию и топ-2 результатов; кнопка «Применить лучшую»
  вызывает `POST /strategy` (перезапускает `ciadpi` с новым профилем).

Если демон остановлен, попап показывает подсказку, как его запустить
(`sni-router daemon` или `./scripts/install.sh`). Период опроса `/status`:
3 с при открытом попапе и 15 с в фоне.

Плагин ожидает демон на `http://127.0.0.1:8765` и проект в каталоге
`~/opencode_workflow/sni-router` (константы `apiBase` и `projectDir` в начале
`Panel.qml`; их можно переопределить переменными окружения
`SNI_ROUTER_API_BASE` и `SNI_ROUTER_PROJECT_DIR`). После изменения плагина:

```bash
omarchy plugin validate ~/.config/omarchy/plugins/alex.snirouter
omarchy restart shell
omarchy bar put alex.snirouter --after alex.vpn   # если ещё не на баре
```

Для работы кнопок «Применить лучшую» и режимов доменов демон должен быть
запущен. Тестер стратегий работает и при остановленном демоне (он сам поднимает
временные `ciadpi` на свободных портах).

---

## Команды CLI

После установки `sni-router` доступен в `~/.local/bin`; без установки —
`node bin/sni-router.mjs <команда>`.

| Команда | Назначение |
| --- | --- |
| `sni-router daemon [--no-manage]` | Запустить SOCKS5-роутер, HTTP API/PAC и управляемый `ciadpi`. `--no-manage`: не запускать `ciadpi`, использовать уже слушающий upstream. |
| `sni-router test [--domains a,b \| --group youtube] [--strategies a,b] [--timeout 4] [--delay 500] [--requests 1] [--ciadpi PATH] [--apply-best] [--json]` | Подобрать стратегию ByeDPI. Результат сохраняется в `~/.config/sni-router/last-test.json`; `--apply-best` записывает args лучшей стратегии в конфиг. |
| `sni-router status [--json]` | Показать состояние демона, статистику, кэш доменов и последние подключения. |
| `sni-router set <domain> <auto\|direct\|bypass>` | Закрепить правило: `bypass` — всегда через ByeDPI, `direct` — всегда напрямую, `auto` — снять закрепление и сбросить кэш. Работает и при остановленном демоне (сохраняет в конфиг). |
| `sni-router recheck [domain]` | Сбросить кэш домена (или всего кэша), чтобы перепроверить direct. |
| `sni-router pac [--url]` | Показать URL и содержимое `proxy.pac`. |
| `sni-router config` | Показать путь и текущий JSON конфигурации. |
| `sni-router --version`, `sni-router --help` | Версия и справка. |

### Тестер стратегий

```bash
# группа YouTube (www.youtube.com, m.youtube.com, i.ytimg.com, redirector.googlevideo.com)
node bin/sni-router.mjs test --group youtube --timeout 3 --delay 300

# все основные домены
node bin/sni-router.mjs test --group all --timeout 3 --delay 300

# только одна стратегия, чтобы быстро проверить сеть
node bin/sni-router.mjs test --domains google.com --strategies oob1-tlsrec-neg5se --timeout 4 --delay 200

# применить лучшую найденную стратегию в конфиг
node bin/sni-router.mjs test --group youtube --apply-best
```

Тестер запускает `ciadpi` на свободном локальном порту для каждой стратегии,
ждёт `delay` мс, проверяет HTTPS-запросом через SOCKS5 каждый домен и вычисляет
`successCount/total`, медиану TLS и полного времени. Изменение профиля в
конфиге требует перезапуска демона (`systemctl --user restart sni-router` или
перезапуск `node bin/sni-router.mjs daemon`).

В этой машине полный перебор дал рабочую стратегию **4/4**:

```text
--oob 1 --tlsrec -5+se
```

Она и стоит по умолчанию в `byedpi.profileArgs`. Остальные стратегии из
`DEFAULT_STRATEGIES` — исследовательские кандидаты.

---

## Конфигурация

Файл: `~/.config/sni-router/config.json` (каталог переопределяется
`SNI_ROUTER_CONFIG_DIR`). При первом запуске создаётся автоматически с правами
`600`.

```jsonc
{
  "listen": "127.0.0.1:1080",          // SOCKS5-роутер
  "httpListen": "127.0.0.1:8765",      // PAC + HTTP API
  "pacProxy": "",                      // "" => "SOCKS5 <host>:<port>" из listen
  "directProbeTimeoutMs": 600,         // сколько ждать первый байт от direct
  "connectTimeoutMs": 5000,            // таймаут TCP-подключения
  "clientHelloTimeoutMs": 4000,        // ожидание первого пакета клиента
  "maxHelloBytes": 65536,              // максимум буферизуемого ClientHello
  "cacheTtlSeconds": 1800,             // TTL решения в кэше доменов
  "bypassDomains": [],                 // всегда через ByeDPI (суффиксы доменов)
  "directDomains": [],                 // всегда напрямую (суффиксы доменов)
  "byedpi": {
    "bin": "~/.local/bin/ciadpi",
    "upstream": "127.0.0.1:18081",
    "manage": true,                    // false: не спавнить ciadpi, использовать внешний
    "profileArgs": ["--oob", "1", "--tlsrec", "-5+se"],
    "startupDelayMs": 250
  },
  "strategies": [
    { "name": "oob1-tlsrec-neg5se", "args": ["--oob", "1", "--tlsrec", "-5+se"] }
    // ...
  ]
}
```

Переменные окружения:

- `SNI_ROUTER_CONFIG_DIR` — другой каталог конфига (например, для теста);
- `SNI_ROUTER_LOG_LEVEL=debug` — подробные логи.

---

## HTTP API

Примеры:

```bash
# статус
curl -fsS http://127.0.0.1:8765/status | jq .

# список стратегий
curl -fsS http://127.0.0.1:8765/strategies | jq .

# применить стратегию по имени (перезапускает управляемый ciadpi)
curl -fsS -X POST http://127.0.0.1:8765/strategy \
  -H 'Content-Type: application/json' \
  -d '{"name":"oob1-tlsrec-neg5se"}'

# закрепить домен
curl -fsS -X POST http://127.0.0.1:8765/mode \
  -H 'Content-Type: application/json' \
  -d '{"domain":"youtube.com","mode":"auto"}'

# сбросить кэш домена
curl -fsS -X POST http://127.0.0.1:8765/recheck \
  -H 'Content-Type: application/json' \
  -d '{"domain":"www.youtube.com"}'
```

API слушает только `127.0.0.1` и не имеет аутентификации — не публикуйте его
наружу.

---

## Ограничения альфы

- Только TCP `CONNECT`; UDP ASSOCIATE нет — **отключайте QUIC** в браузере.
- Это не системный VPN и не прозрачный TUN: приложения должны использовать
  SOCKS5/PAC (Chrome, Firefox, curl, yt-dlp и т.п.).
- Автовыбор ловит только явный сбой direct (таймаут первого байта / ошибка).
  Медленное, но формально рабочее соединение (throttling) пока не распознаётся
  по скорости — для таких доменов можно вручную `sni-router set <domain> bypass`.
- Кэш доменов хранится в памяти и теряется при перезапуске демона. Ручные
  правила (`bypassDomains`/`directDomains`) сохраняются в `config.json`.
- Нет ECH-обхода: при ECH SNI может быть скрыт, тогда решение принимается по
  адресу из SOCKS5.
- SOCKS5-роутер не аутентифицирует клиентов, поэтому слушает только loopback.
- Один управляемый профиль `ciadpi` на все bypass-домены; мультипрофили и
  автоподбор по скорости — в следующих версиях.
- GUI реализован как bar-widget Omarchy (`alex.snirouter`) со статусом, кэшем
  доменов, переключением режимов и запуском теста YouTube. В GUI пока
  фиксированы группа `youtube`, timeout 3 с и delay 300 мс; произвольные
  домены/стратегии/таймауты доступны в CLI `sni-router test`.

---

## Тесты и разработка

```bash
node --test test/*.test.mjs
```

Структура проекта:

```text
sni-router/
├── bin/sni-router.mjs      # точка входа CLI
├── src/
│   ├── cli.mjs             # команды daemon/test/status/set/recheck/pac/config
│   ├── config.mjs          # конфиг, default-стратегии, валидация
│   ├── router.mjs          # SOCKS5-роутер, direct/bypass, кэш доменов
│   ├── socks.mjs           # SOCKS5 сервер/клиент
│   ├── sni.mjs             # парсинг TLS ClientHello (SNI) и HTTP Host
│   ├── bufsocket.mjs       # буферизованное чтение сокета
│   ├── ciadpi.mjs          # управление процессом ByeDPI
│   ├── tester.mjs          # тестер стратегий
│   ├── http.mjs            # PAC и HTTP API
│   └── util.mjs            # утилиты
├── test/sni.test.mjs       # unit-тесты (node:test)
├── scripts/
│   ├── install.sh          # установка/удаление пользовательского сервиса
│   └── install-plugin.sh   # установка GUI-плагина Omarchy Shell
├── omarchy-plugin/alex.snirouter/
│   ├── manifest.json
│   ├── Panel.qml
│   └── i18n/{en,ru}.json
├── systemd/sni-router.service
├── LICENSE
└── README.md
```

---

## Лицензия

MIT, Copyright (c) 2026 Alekseenko A. См. `LICENSE`.

`ciadpi` (ByeDPI) распространяется по лицензии MIT, автор hufrea:
<https://github.com/hufrea/byedpi>. Исходники и списки стратегий ByeByeDPI
(GPL-3.0) в проект не копировались; стратегии в `DEFAULT_STRATEGIES` —
собственные/экспериментальные комбинации аргументов `ciadpi`.
