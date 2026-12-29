#!/usr/bin/env bash
# Намерение: собрать CRX расширения «Antizapret URL» и установить политику Chrome.
# Почему: Google Chrome игнорирует --load-extension, поэтому расширение ставится через managed policy.
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
src_dir="$repo_dir/chrome-extension"
install_dir="${XDG_CONFIG_HOME:-$HOME/.config}/sni-router-chrome-extension"
ext_dir="$install_dir/extension"
key_file="$install_dir/key.pem"
crx_file="$install_dir/antizapret-url.crx"
updates_file="$install_dir/updates.xml"
policy_file="$install_dir/policy.json"
policy_dir="/etc/opt/chrome/policies/managed"
policy_target="$policy_dir/zz-sni-router-antizapret.json"
legacy_target="$policy_dir/sni-router-antizapret.json"

install_policy=true
for arg in "$@"; do
  case "$arg" in
    --no-policy) install_policy=false ;;
    *) echo "Неизвестный аргумент: $arg" >&2; exit 2 ;;
  esac
done

[[ -f "$src_dir/manifest.json" ]] || { echo "Не найдено: $src_dir/manifest.json" >&2; exit 1; }
command -v google-chrome-stable >/dev/null || command -v google-chrome >/dev/null || { echo "Google Chrome не найден" >&2; exit 1; }
chrome_bin="$(command -v google-chrome-stable || command -v google-chrome)"

mkdir -p "$install_dir"
if [[ ! -f "$key_file" ]]; then
  openssl genrsa -out "$key_file" 2048 >/dev/null 2>&1
  chmod 600 "$key_file"
fi

rm -rf "$ext_dir"
mkdir -p "$ext_dir"
cp -a "$src_dir/." "$ext_dir/"

rm -f "$install_dir/extension.crx" "$crx_file"
pack_profile="$(mktemp -d "${TMPDIR:-/tmp}/sni-router-chrome-pack.XXXXXX")"
trap 'rm -rf "$pack_profile"' EXIT
"$chrome_bin" --user-data-dir="$pack_profile" --no-first-run --no-default-browser-check \
  --headless=new --pack-extension="$ext_dir" --pack-extension-key="$key_file" >/dev/null 2>&1
[[ -f "$install_dir/extension.crx" ]] || { echo "Chrome не собрал CRX" >&2; exit 1; }
mv "$install_dir/extension.crx" "$crx_file"
chmod 644 "$crx_file"

ext_id="$(python3 - "$key_file" <<'PY'
import hashlib, subprocess, sys
der = subprocess.check_output(['openssl', 'rsa', '-in', sys.argv[1], '-pubout', '-outform', 'DER'], stderr=subprocess.DEVNULL)
digest = hashlib.sha256(der).digest()[:16]
print(''.join(chr(ord('a') + (b >> 4)) + chr(ord('a') + (b & 0xf)) for b in digest))
PY
)"
version="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$ext_dir/manifest.json")"

crx_uri="$(python3 -c 'import sys; from pathlib import Path; print(Path(sys.argv[1]).resolve().as_uri())' "$crx_file")"
updates_uri="$(python3 -c 'import sys; from pathlib import Path; print(Path(sys.argv[1]).resolve().as_uri())' "$updates_file")"

python3 - "$updates_file" "$ext_id" "$crx_uri" "$version" <<'PY'
import sys
from xml.sax.saxutils import quoteattr
out_file, ext_id, crx_uri, version = sys.argv[1:]
xml = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">\n'
    f'  <app appid={quoteattr(ext_id)}><updatecheck codebase={quoteattr(crx_uri)} version={quoteattr(version)} /></app>\n'
    '</gupdate>\n'
)
with open(out_file, 'w', encoding='utf-8') as fh:
    fh.write(xml)
PY

python3 - "$policy_dir" "$policy_file" "$ext_id" "$updates_uri" <<'PY'
import glob, json, os, sys
policy_dir, out_file, ext_id, update_url = sys.argv[1:]
settings = {}
skip = {'zz-sni-router-antizapret.json', 'sni-router-antizapret.json'}
if os.path.isdir(policy_dir):
    for path in sorted(glob.glob(os.path.join(policy_dir, '*.json'))):
        if os.path.basename(path) in skip:
            continue
        try:
            data = json.load(open(path, encoding='utf-8'))
        except Exception:
            continue
        ext = data.get('ExtensionSettings') if isinstance(data, dict) else None
        if isinstance(ext, dict):
            settings.update(ext)
settings[ext_id] = {'installation_mode': 'force_installed', 'update_url': update_url}
with open(out_file, 'w', encoding='utf-8') as f:
    json.dump({'ExtensionSettings': settings}, f, ensure_ascii=False, indent=2)
    f.write('\n')
PY

echo "Расширение собрано: $crx_file"
echo "Extension ID: $ext_id"

if [[ "$install_policy" == true ]]; then
  if ! cmp -s "$policy_file" "$policy_target" 2>/dev/null; then
    sudo install -D -m 644 "$policy_file" "$policy_target"
  fi
  if [[ -f "$legacy_target" ]]; then
    sudo rm -f "$legacy_target"
  fi
  if pgrep -x chrome >/dev/null 2>&1; then
    "$chrome_bin" --refresh-platform-policy --no-startup-window >/dev/null 2>&1 || true
  fi
  echo "Политика Chrome установлена: $policy_target"
else
  echo "Политика не устанавливалась (--no-policy). Файл: $policy_file"
fi
