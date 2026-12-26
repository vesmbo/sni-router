#!/usr/bin/env bash
# Установка/обновление GUI-плагина Omarchy Shell из репозитория.
set -euo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${PROJECT_DIR}/omarchy-plugin/alex.snirouter"
DEST_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/omarchy/plugins"
DEST="${DEST_DIR}/alex.snirouter"

if [[ ! -d "${SRC}" ]]; then
  echo "Ошибка: не найден ${SRC}" >&2
  exit 1
fi

mkdir -p -- "${DEST_DIR}"

if [[ -e "${DEST}" || -L "${DEST}" ]]; then
  if diff -qr -- "${SRC}" "${DEST}" >/dev/null 2>&1; then
    echo "Плагин уже установлен и совпадает с репозиторием: ${DEST}"
  else
    BACKUP="${DEST}.bak.$(date +%Y%m%d-%H%M%S)"
    mv -- "${DEST}" "${BACKUP}"
    cp -a -- "${SRC}" "${DEST}"
    echo "Существующий плагин сохранён в ${BACKUP}"
    echo "Установлена новая версия: ${DEST}"
  fi
else
  cp -a -- "${SRC}" "${DEST}"
  echo "Плагин установлен: ${DEST}"
fi

if command -v omarchy >/dev/null 2>&1; then
  omarchy plugin validate "${DEST}" || true
  if ! omarchy bar put alex.snirouter --after alex.vpn >/dev/null 2>&1; then
    omarchy bar put alex.snirouter --section right >/dev/null 2>&1 || true
  fi
  echo "Если виджет не появился на баре: omarchy restart shell"
else
  echo "Команда omarchy не найдена: файлы скопированы, но плагин нужно подключить вручную."
fi
