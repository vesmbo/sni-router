#!/usr/bin/env bash
# Установка/удаление пользовательского сервиса sni-router.
# Ничего не делает с /etc и Chrome; работает в домашнем каталоге пользователя.
set -euo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="${HOME}/.local/bin"
LINK="${BIN_DIR}/sni-router"
UNIT_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"
UNIT_FILE="${UNIT_DIR}/sni-router.service"
NODE_BIN="$(command -v node || true)"

usage() {
  cat <<'EOF'
Использование: scripts/install.sh [--no-start | --uninstall]

  без опций     создать симлинк и systemd user unit, включить и запустить сервис
  --no-start    создать симлинк и unit, но не включать/не запускать сервис
  --uninstall   остановить и удалить unit и симлинк
  -h, --help    показать эту справку
EOF
}

NO_START=0
UNINSTALL=0

while (($# > 0)); do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    *)
      echo "Неизвестный аргумент: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if (( UNINSTALL )); then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now sni-router.service >/dev/null 2>&1 || true
  fi
  rm -f -- "${UNIT_FILE}" "${LINK}"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  echo "sni-router удалён из автозапуска: ${UNIT_FILE} и ${LINK} удалены."
  exit 0
fi

if [[ -z "${NODE_BIN}" || ! -x "${NODE_BIN}" ]]; then
  echo "Ошибка: node не найден в PATH." >&2
  exit 1
fi
if [[ ! -f "${PROJECT_DIR}/bin/sni-router.mjs" ]]; then
  echo "Ошибка: не найден ${PROJECT_DIR}/bin/sni-router.mjs" >&2
  exit 1
fi
if ! command -v systemctl >/dev/null 2>&1; then
  echo "Ошибка: systemctl не найден." >&2
  exit 1
fi

mkdir -p -- "${BIN_DIR}" "${UNIT_DIR}"
chmod +x -- "${PROJECT_DIR}/bin/sni-router.mjs"
ln -sfn -- "${PROJECT_DIR}/bin/sni-router.mjs" "${LINK}"

cat > "${UNIT_FILE}" <<EOF
[Unit]
Description=sni-router — умный SOCKS5 direct/bypass роутер (ByeDPI)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="${NODE_BIN}" "${PROJECT_DIR}/bin/sni-router.mjs" daemon
Restart=on-failure
RestartSec=2
Environment="PATH=${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin"
Environment=SNI_ROUTER_LOG_LEVEL=info

[Install]
WantedBy=default.target
EOF

if ! command -v ciadpi >/dev/null 2>&1 && [[ ! -x "${HOME}/.local/bin/ciadpi" ]]; then
  echo "Внимание: ciadpi не найден в PATH и ~/.local/bin/ciadpi. Установите byedpi/ciadpi или укажите byedpi.bin в ~/.config/sni-router/config.json." >&2
fi

systemctl --user daemon-reload
echo "Установлено: ${LINK} -> ${PROJECT_DIR}/bin/sni-router.mjs"
echo "Юнит: ${UNIT_FILE}"

if (( NO_START )); then
  echo "Запуск пропущен (--no-start). Включить: systemctl --user enable --now sni-router.service"
  exit 0
fi

systemctl --user enable --now sni-router.service
if systemctl --user is-active --quiet sni-router.service; then
  echo "Сервис sni-router запущен и добавлен в автозапуск пользователя."
  echo "Проверка: sni-router status"
else
  echo "Сервис не активен. Диагностика: systemctl --user status sni-router; journalctl --user -u sni-router -n 50 --no-pager" >&2
  exit 1
fi
