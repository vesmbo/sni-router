#!/usr/bin/env bash
# Установка/обновление GUI-плагина Omarchy Shell из репозитория.
set -euo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${PROJECT_DIR}/omarchy-plugin/vesmbo.snirouter"
DEST_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/omarchy/plugins"
BACKUP_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/omarchy/plugin-backups"
DEST="${DEST_DIR}/vesmbo.snirouter"

if [[ ! -d "${SRC}" ]]; then
  echo "Ошибка: не найден ${SRC}" >&2
  exit 1
fi

mkdir -p -- "${DEST_DIR}"

if [[ -e "${DEST}" || -L "${DEST}" ]]; then
  if diff -qr -- "${SRC}" "${DEST}" >/dev/null 2>&1; then
    echo "Плагин уже установлен и совпадает с репозиторием: ${DEST}"
  else
    mkdir -p -- "${BACKUP_DIR}"
    BACKUP="${BACKUP_DIR}/vesmbo.snirouter.bak.$(date +%Y%m%d-%H%M%S)"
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
  omarchy plugin validate "${DEST}"
  if ! omarchy bar put vesmbo.snirouter --section right >/dev/null 2>&1; then
    echo "Виджет не добавлен на бар автоматически; добавьте вручную: omarchy bar put vesmbo.snirouter --section right" >&2
  fi
  echo "Если виджет не появился на баре: omarchy restart shell"
else
  echo "Команда omarchy не найдена: файлы скопированы, но плагин нужно подключить вручную."
fi
