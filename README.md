# sni-router — альфа 0.2.0-alpha.2

> **Статус: ранняя альфа.** API, формат конфигурации и поведение могут меняться без обратной совместимости. Используйте на свой риск.

Умный локальный SOCKS5-роутер для обхода SNI-DPI без VPN и без подмены сертификатов.

## Что нового в 0.2.0-alpha.2

- **Анализатор работы `sni-router analyze`**: сводный отчёт по демону, маршрутам, проблемным доменам, стратегиям пула, Antizapret и ошибкам за период из `/status`, `/antizapret`, `/strategy-state` и журнала systemd. Поддерживаются `--since`, `--top`, `--no-log` и `--json`.

## Что нового в 0.2.0-alpha.1

- **Antizapret fallback**: после неудачи direct и ByeDPI роутер открывает соединение через HTTP CONNECT-прокси из PAC Antizapret; маршрут `antizapret` кэшируется и отображается в `/status`, CLI и GUI.
- **Добавление сайтов в Antizapret**: `sni-router antizapret add <url|domain>` закрепляет корневой домен, сканирует HTML/CSS страницы и раскладывает CDN/статику по рабочим маршрутам direct / bypass (со стратегией) / antizapret.
- **Chrome-расширение «Antizapret URL»**: контекстное меню и горячая клавиша `Alt+Shift+A` вызывают `POST /antizapret/add` с выбранным URL, ссылкой или вкладкой.
- **Пул стратегий и проверка первого ответа**: роутер перебирает назначенную стратегию, все запущенные стратегии пула и default upstream; маршрут фиксируется и кэшируется только после первого ответа цели.
- **Обновлённый GUI-плагин Omarchy** (`vesmbo.snirouter`, 0.2.1): статус Antizapret, форма добавления сайта, ручные режимы и причины маршрутов.


Он слушает `127.0.0.1:1080`, смотрит SNI из TLS ClientHello (или `Host` у HTTP),
сначала пробует подключиться **напрямую**, а если прямое соединение не получило
ответ за `directProbeTimeoutMs` (по умолчанию 600 мс) — отправляет тот же
буферизованный ClientHello через **ByeDPI (`ciadpi`)**: назначенную для домена
стратегию, затем остальные запущенные стратегии пула и default upstream. Маршрут
считается рабочим только после первого ответа цели; если ByeDPI не смог
подключиться или не получил ответ, роутер пробует **Antizapret fallback** —
HTTP CONNECT-прокси из загружаемого PAC-файла (для доменов, которые не проходят
по IP). Решение запоминается для домена на `cacheTtlSeconds` (30 минут), чтобы
не платить задержкой на каждом соединении.

Дополнительно поднимается локальный HTTP-сервер `127.0.0.1:8765`:

- `/proxy.pac` — готовый PAC для Chrome/Firefox;
- `/health` — проверка живости;
- `/status` — состояние роутера, кэш доменов и последние подключения;
- `POST /mode` — закрепить домен (`auto`, `direct`, `bypass`, `antizapret`);
- `POST /recheck` — сбросить кэш домена;
- `GET /strategies`, `POST /strategy` — список стратегий и применение выбранной с перезапуском `ciadpi`;
- `GET /strategy-state`, `POST /strategy-check` — состояние пула стратегий и внеочередная проверка стратегий по доменам;
- `GET /antizapret`, `POST /antizapret/refresh` — состояние Antizapret fallback и принудительное обновление PAC;
- `POST /antizapret/add` — проверить URL/домен через Antizapret, закрепить его и разложить зависимые CDN/статику по рабочим маршрутам (используется Chrome-расширением и CLI).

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
        ├─ таймаут/ошибка → ByeDPI (ciadpi): стратегия домена → пул → default
        │     ├─ проверка первого ответа; успех → relay, домен → cache=bypass
        │     └─ ошибка/нет ответа → следующий кандидат
        └─ ошибка ByeDPI → HTTP CONNECT прокси из PAC Antizapret
              └─ Antizapret fallback ---> целевой сервер
                    домен → cache=antizapret
```

Никакого MITM, расшифровки трафика и установки сертификатов нет: роутер
работает как обычный TCP-релей и меняет только исходящие пакеты ByeDPI.

---

## Установка и быстрый старт

### 1. Размещение репозитория

В примерах ниже каталог репозитория обозначается абстрактным путём
`$SNI_ROUTER_DIR` — каталог, в который клонирован или скопирован репозиторий.
Задайте его в текущей оболочке:

```bash
export SNI_ROUTER_DIR=/path/to/sni-router
git clone https://github.com/vesmbo/sni-router.git "$SNI_ROUTER_DIR"
```

Если репозиторий уже скачан, замените `/path/to/sni-router` на фактический путь.
При открытии нового терминала переменную нужно задать снова. Требования:
Node.js 18.17+, `ciadpi` (ByeDPI), а для автозапуска — systemd.

### 2. ByeDPI (`ciadpi`)

`ciadpi` — статический бинарник, лицензия MIT. Рекомендуемое место:

```bash
~/.local/bin/ciadpi
```

Установка:

```bash
# установите пакет byedpi штатным пакетным менеджером вашего дистрибутива
# или скачайте release hufrea/byedpi и положите бинарник как ~/.local/bin/ciadpi
```

Проверка: `~/.local/bin/ciadpi -v` → `17.3`.

Конфиг по умолчанию ищет `ciadpi` в `PATH`. В `~/.config/sni-router/config.json`
можно указать имя `ciadpi` (если оно есть в `PATH`) или путь, например
`~/.local/bin/ciadpi`.

### 3. Запуск демона вручную

```bash
node "$SNI_ROUTER_DIR/bin/sni-router.mjs" daemon
```

Демон поднимет:

- SOCKS5 на `127.0.0.1:1080`;
- HTTP API/PAC на `127.0.0.1:8765`;
- управляемый `ciadpi` на `127.0.0.1:18081` с профилем `profileArgs`
  (по умолчанию `--oob 1 --tlsrec -5+se`).

Остановка: `Ctrl+C`. Логи идут в stdout/stderr.

### 4. Установка как пользовательский сервис systemd

```bash
"$SNI_ROUTER_DIR/scripts/install.sh"
```

Скрипт создаст:

- симлинк `~/.local/bin/sni-router` → `bin/sni-router.mjs`;
- пользовательский юнит `~/.config/systemd/user/sni-router.service`
  (сгенерирован под фактический путь проекта и `node`);
- выполнит `systemctl --user daemon-reload` и `enable --now`.

Полезные варианты:

```bash
"$SNI_ROUTER_DIR/scripts/install.sh" --no-start   # установить юнит, но не запускать
"$SNI_ROUTER_DIR/scripts/install.sh" --uninstall  # остановить, удалить юнит и симлинк
```

Управление:

```bash
systemctl --user status sni-router
journalctl --user -u sni-router -f
systemctl --user restart sni-router
```

Сервис пользовательский, поэтому запускается при входе пользователя в сессию
(в большинстве графических сессий это штатно). Если нужен старт до входа —
отдельно включается `loginctl enable-linger "$USER"` (не требуется для обычной
работы).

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
2. Либо отключить/удалить YBoost в основном профиле и добавить три флага в
   ярлык или скрипт запуска Chrome вашей системы (вручную, осознанно; скрипт
   установки этого не делает).

Для Firefox можно указать PAC URL в настройках прокси (автоматическая
конфигурация) либо использовать SOCKS5 `127.0.0.1:1080` с удалённым DNS.

---

## GUI в баре Omarchy

Плагин Omarchy Shell (Quickshell / Qt Quick QML). Исходники лежат в репозитории:

```text
omarchy-plugin/vesmbo.snirouter/
├── manifest.json
├── Panel.qml
└── i18n/{en,ru}.json
```

Установка в домашний каталог Omarchy:

```bash
"$SNI_ROUTER_DIR/scripts/install-plugin.sh"
# или вручную:
cp -a "$SNI_ROUTER_DIR/omarchy-plugin/vesmbo.snirouter" ~/.config/omarchy/plugins/
omarchy plugin validate ~/.config/omarchy/plugins/vesmbo.snirouter
omarchy restart shell
omarchy bar put vesmbo.snirouter --section right
```

Значок — глиф Nerd Font `md-router_network` (󱂇); при работающем демоне он
подсвечивается акцентным цветом.

Клик по значку открывает попап:

- состояние демона и версия;
- статистика: direct, bypass, fallbacks, errors, active;
- состояние ByeDPI (`upstream`, слушает / не слушает, pid, управляемый /
  внешний) и текущий профиль `profileArgs`;
- кэш доменов (список с прокруткой; видны 4 строки): автоматически выбранный
  маршрут, причина, задержка и TTL; ручной выбор режимов убран — при
  необходимости режим задаётся CLI `sni-router set <domain> <mode>`;
- **Добавить в Antizapret**: поле URL/домена и кнопка «Добавить» вызывают
  `POST /antizapret/add`; плагин показывает проверку корня через Antizapret и
  маршруты зависимых CDN/статики (direct / bypass со стратегией / antizapret
  или ошибку, если ресурс не загрузился ни одним маршрутом).

Если демон остановлен, попап показывает подсказку, как его запустить
(`sni-router daemon` или `"$SNI_ROUTER_DIR/scripts/install.sh"`). Период опроса `/status`:
3 с при открытом попапе и 15 с в фоне.

Плагин ожидает демон на `http://127.0.0.1:8765` (константа `apiBase` в начале
`Panel.qml`; её можно переопределить переменной окружения
`SNI_ROUTER_API_BASE`). После изменения плагина:

```bash
omarchy plugin validate ~/.config/omarchy/plugins/vesmbo.snirouter
omarchy restart shell
omarchy bar put vesmbo.snirouter --section right   # если ещё не на баре
```

Для работы формы «Добавить в Antizapret» демон должен быть запущен. Тестер стратегий из плагина убран — распределением зависимых доменов
занимается автоматический воркфлоу `POST /antizapret/add`.

---

## Команды CLI

После установки `sni-router` доступен в `~/.local/bin`; без установки —
`node "$SNI_ROUTER_DIR/bin/sni-router.mjs" <команда>`.

| Команда | Назначение |
| --- | --- |
| `sni-router daemon [--no-manage]` | Запустить SOCKS5-роутер, HTTP API/PAC и управляемый `ciadpi`. `--no-manage`: не запускать `ciadpi`, использовать уже слушающий upstream. |
| `sni-router test [--domains a,b \| --group youtube] [--strategies a,b] [--timeout 4] [--delay 500] [--requests 1] [--ciadpi PATH] [--apply-best] [--json]` | Подобрать стратегию ByeDPI. Результат сохраняется в `~/.config/sni-router/last-test.json`; `--apply-best` записывает args лучшей стратегии в конфиг. |
| `sni-router status [--json]` | Показать состояние демона, статистику, кэш доменов и последние подключения. |
| `sni-router analyze [--since 24h] [--top 10] [--json] [--no-log]` | Разобрать работу демона и журнал: маршруты, проблемные домены, стратегии, Antizapret и ошибки за период. `--since` — относительный период (`30m`, `2h`, `7d`) или дата; `--top` — размер таблиц; `--no-log` — только `/status` без журнала; `--json` — машиночитаемый отчёт. |
| `sni-router set <domain> <auto\|direct\|bypass\|antizapret>` | Закрепить правило: `bypass` — всегда через ByeDPI, `direct` — всегда напрямую, `antizapret` — всегда через HTTP-прокси Antizapret, `auto` — снять закрепление и сбросить кэш. Работает и при остановленном демоне (сохраняет в конфиг). |
| `sni-router recheck [domain]` | Сбросить кэш домена (или всего кэша), чтобы перепроверить direct. |
| `sni-router antizapret [status\|refresh] [--json]` | Показать состояние Antizapret fallback или принудительно обновить прокси из PAC. |
| `sni-router antizapret add <url\|domain>... [--no-scan] [--json]` | Проверить URL через Antizapret, закрепить его и разложить зависимые CDN/статику (HTML/CSS) по рабочим маршрутам direct/bypass/antizapret. `--no-scan` — проверить и закрепить только указанные домены. |
| `sni-router pac [--url]` | Показать URL и содержимое `proxy.pac`. |
| `sni-router config` | Показать путь и текущий JSON конфигурации. |
| `sni-router --version`, `sni-router --help` | Версия и справка. |

Команда `daemon` также доступна под алиасом `run`.

### Анализ работы роутера

```bash
# отчёт за последние 24 часа (по умолчанию)
sni-router analyze

# только последние 2 часа, топ-5 в таблицах
sni-router analyze --since 2h --top 5

# без чтения журнала (только /status, /antizapret, /strategy-state)
sni-router analyze --no-log

# машиночитаемый отчёт для скриптов
sni-router analyze --since 7d --json | jq '{routes, problems: .problems[:3]}'
```

Анализатор собирает данные из HTTP API демона и журнала
`journalctl --user -u sni-router` за указанный период (`--since 24h` по
умолчанию; относительный период переводится в формат `journalctl`, например
`2h` → `2 hours ago`). В отчёте:

- **Демон** — версия, uptime, адреса SOCKS5/API/PAC, ByeDPI, Antizapret, пул стратегий;
- **Маршруты** — счётчики `/status` (`direct`, `bypass`, `antizapret`, fallback, ошибки, кэш) и итоги по журналу;
- **Проблемные домены** — домены с ошибками, fallback или сбоями стратегий: попытки, последний маршрут/стратегия, число ошибок и последняя причина;
- **Стратегии** — назначенные домены, успехи/ошибки из журнала и статус (`работает, назначена`, `есть сбои`, `не отвечает`, `не слушает`, `нет в пуле`);
- **Antizapret** — прокси из PAC, время обновления, маршруты и отказы;
- **Ошибки за период** — категории сбоев (таймауты ByeDPI/direct, SOCKS5, Antizapret CONNECT 403 и др.);
- **Последние события** — последние подключения из `/status`.

Журнал читается с ограничением 50 000 последних строк; при достижении лимита
это указывается в шапке. Если демон недоступен или журнал не читается,
команда сообщает об этом явно, а не показывает пустые таблицы как норму.

### Быстрое добавление доменов в Antizapret

```bash
# закрепить rutor.info и собрать CDN/статику со страницы https://rutor.info/top
sni-router antizapret add https://rutor.info/top

# только закрепить домен без сканирования страницы
sni-router antizapret add rutor.info --no-scan

# несколько целей и машиночитаемый вывод
sni-router antizapret add https://rutor.info/top https://example.org --json
```

Воркфлоу (работает при запущенном демоне; без него сохраняется только корень
в `config.json` с предупреждением):

1. Целевой URL сначала реально загружается через Antizapret. Если проверка не
   прошла, домен не закрепляется и команда возвращает понятную ошибку.
2. Корневой домен закрепляется в `antizapretDomains`.
3. Страница загружается через SOCKS5 демона; из HTML (`src`/`srcset`/`data-*`,
   `<link>`, `og:image`/`twitter:image`, встроенные стили) и подключённых CSS
   (`url()`, `@import`) собираются домены сторонних CDN/статики. Лимиты — 50
   доменов и 6 CSS-файлов; домены корня и его поддомены, IP и локальные адреса
   пропускаются.
4. Каждый зависимый домен проверяется по реальному URL ресурса: сначала
   `direct`, затем `bypass` (назначенная стратегия и уже запущенные стратегии
   пула, параллельно), затем `antizapret`. Выбирается первый рабочий маршрут:
   `direct` → режим `auto`; `bypass` → стратегия сохраняется в
   `strategy-state.json` и домен закрепляется в `bypassDomains`; `antizapret` →
   `antizapretDomains`. Если ничего не загрузило ресурс, домен остаётся в
   `auto`, а ошибка попадает в отчёт.
5. В результате и уведомлении расширения показываются проверка корня и
   маршрут/стратегия каждого зависимого домена.

### Chrome: «Добавить в антизапрет»

Расширение `chrome-extension/` вызывает `POST http://127.0.0.1:8765/antizapret/add`:
проверяет загрузку URL через Antizapret, закрепляет корневой домен, сканирует
страницу и раскладывает зависимые CDN/статику по рабочим маршрутам, а результат
показывает уведомлением или в окне расширения.

- **Контекстное меню страницы**: пункт **«Добавить в антизапрет»** для
  выделенного текста, ссылки или фона страницы.
- **Кнопка на панели Chrome**: открывает окно с полем URL. При открытии оно
  подставляет URL из буфера обмена (если там ссылка) или адрес текущей вкладки;
  можно изменить и нажать «Добавить в антизапрет».
- **Горячая клавиша `Alt+Shift+A`**: сразу добавляет URL текущей вкладки.

Важное ограничение Chrome: расширения **не могут** добавлять свои пункты в
контекстное меню адресной строки (omnibox). Поэтому для URL, выделенного в
адресной строке, используйте кнопку расширения (URL читается из буфера обмена
после `Ctrl+C`) или горячую клавишу для текущей вкладки.

Сборка и установка (Chrome игнорирует `--load-extension`, поэтому используется
managed policy):

```bash
"$SNI_ROUTER_DIR/scripts/install-chrome-extension.sh"
```

Скрипт собирает подписанный CRX в `~/.config/sni-router-chrome-extension/`
и устанавливает объединённую политику
`/etc/opt/chrome/policies/managed/zz-sni-router-antizapret.json`, сохраняя
`ExtensionSettings` остальных расширений.
`--no-policy` собирает CRX без установки системной политики. После установки
политика применяется командой `google-chrome-stable --refresh-platform-policy`;
если пункт меню не появился — перезапустите Chrome.

### Тестер стратегий

```bash
# группа YouTube (www.youtube.com, m.youtube.com, i.ytimg.com, redirector.googlevideo.com)
node "$SNI_ROUTER_DIR/bin/sni-router.mjs" test --group youtube --timeout 3 --delay 300

# все основные домены
node "$SNI_ROUTER_DIR/bin/sni-router.mjs" test --group all --timeout 3 --delay 300

# только одна стратегия, чтобы быстро проверить сеть
node "$SNI_ROUTER_DIR/bin/sni-router.mjs" test --domains google.com --strategies oob1-tlsrec-neg5se --timeout 4 --delay 200

# применить лучшую найденную стратегию в конфиг
node "$SNI_ROUTER_DIR/bin/sni-router.mjs" test --group youtube --apply-best
```

Тестер запускает `ciadpi` на свободном локальном порту для каждой стратегии,
ждёт `delay` мс, проверяет HTTPS-запросом через SOCKS5 каждый домен и вычисляет
`successCount/total`, медиану TLS и полного времени. Изменение профиля в
конфиге требует перезапуска демона (`systemctl --user restart sni-router` или
перезапуск `node "$SNI_ROUTER_DIR/bin/sni-router.mjs" daemon`).

Пример результата полного перебора — рабочая стратегия **4/4**:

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
  "antizapretDomains": [],             // всегда через Antizapret fallback (суффиксы доменов)
  "byedpi": {
    "bin": "ciadpi",                   // или абсолютный путь, ~ раскрывается
    "upstream": "127.0.0.1:18081",
    "manage": true,                    // false: не спавнить ciadpi, использовать внешний
    "profileArgs": ["--oob", "1", "--tlsrec", "-5+se"]
  },
  "strategyCheck": {                   // автоподбор стратегии ByeDPI для bypass-доменов
    "enabled": true,
    "intervalSeconds": 3600,
    "initialDelaySeconds": 30,
    "timeoutMs": 4000,
    "requests": 1,
    "delayMs": 300,
    "maxDomains": 8
  },
  "strategyPool": {
    "host": "127.0.0.1",
    "basePort": 18100
  },
  "antizapret": {
    "enabled": true,                   // дополнительный fallback для доменов, не проходящих по IP
    "pacUrl": "https://e.cen.rodeo:8443/proxy.pac",
    "refreshSeconds": 21600,           // период обновления PAC
    "timeoutMs": 8000,
    "userAgent": "Mozilla/5.0 ..."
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

# состояние Antizapret и обновление PAC
curl -fsS http://127.0.0.1:8765/antizapret | jq .
curl -fsS -X POST http://127.0.0.1:8765/antizapret/refresh | jq .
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
  правила (`bypassDomains`/`directDomains`/`antizapretDomains`) сохраняются в `config.json`.
- Нет ECH-обхода: при ECH SNI может быть скрыт, тогда решение принимается по
  адресу из SOCKS5.
- SOCKS5-роутер не аутентифицирует клиентов, поэтому слушает только loopback.
- Для bypass-доменов используется базовый профиль `profileArgs` и пул
  стратегий (`strategyPool`), запускаемый `strategyCheck`; автоподбор по
  скорости для каждого соединения — в следующих версиях.
- GUI реализован как bar-widget Omarchy (`vesmbo.snirouter`) со статусом, кэшем
  доменов и формой «Добавить в Antizapret»; переключение режимов, тест и
  подбор стратегий выполняются через CLI `sni-router test` и автоматический
  воркфлоу `POST /antizapret/add`.

---

## Тесты и разработка

```bash
cd "$SNI_ROUTER_DIR"
node --test test/*.test.mjs
```

Структура проекта:

```text
sni-router/
├── bin/sni-router.mjs      # точка входа CLI
├── src/
│   ├── cli.mjs             # команды daemon/test/status/analyze/set/recheck/antizapret/pac/config
│   ├── analyzer.mjs        # анализатор работы: журнал, агрегация, текстовый отчёт
│   ├── config.mjs          # конфиг, default-стратегии, валидация
│   ├── router.mjs          # SOCKS5-роутер, direct/bypass/antizapret, кэш доменов
│   ├── antizapret.mjs      # Antizapret fallback: PAC и HTTP CONNECT-прокси
│   ├── antizapret-add.mjs  # серверная логика добавления URL/домена в Antizapret
│   ├── domain-scanner.mjs  # сканер страницы: сбор CDN/статики из HTML и CSS
│   ├── strategy-manager.mjs # автоподбор стратегий по доменам
│   ├── socks.mjs           # SOCKS5 сервер/клиент
│   ├── sni.mjs             # парсинг TLS ClientHello (SNI) и HTTP Host
│   ├── bufsocket.mjs       # буферизованное чтение сокета
│   ├── ciadpi.mjs          # управление процессом ByeDPI
│   ├── tester.mjs          # тестер стратегий
│   ├── http.mjs            # PAC и HTTP API
│   └── util.mjs            # утилиты
├── test/                   # unit-тесты (node:test)
├── scripts/
│   ├── install.sh          # установка/удаление пользовательского сервиса
│   ├── install-plugin.sh   # установка GUI-плагина Omarchy Shell
│   └── install-chrome-extension.sh  # сборка CRX и политика Chrome
├── chrome-extension/       # расширение Chrome «Antizapret URL»
│   ├── manifest.json
│   ├── background.js
│   ├── shared.js
│   ├── popup.html
│   ├── popup.js
│   ├── popup.css
│   └── icons/
├── omarchy-plugin/vesmbo.snirouter/
│   ├── manifest.json
│   ├── Panel.qml
│   └── i18n/{en,ru}.json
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
