#!/usr/bin/env bash
# Архив для сдачи: исходники + .git, без node_modules и без секретов/БД.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${ROOT}/wb-stocks-sync-submit.zip"
cd "$ROOT"

rm -f "$OUT"
zip -r "$OUT" . \
  -x "./node_modules/*" \
  -x "./node_modules/**/*" \
  -x "./data/sync.db*" \
  -x "./data/local.settings.json" \
  -x "./.env" \
  -x "./.env.local" \
  -x "./*.zip" \
  -x "./data/exchange/.~lock.*"

SIZE=$(stat -c%s "$OUT" 2>/dev/null || stat -f%z "$OUT")
MB=$((SIZE / 1024 / 1024))
echo "Created: $OUT (${MB} MiB, limit 20 MiB)"
if [ "$SIZE" -gt 20971520 ]; then
  echo "WARNING: archive exceeds 20 MiB — remove large files or history." >&2
  exit 1
fi