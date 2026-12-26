#!/bin/bash
set -eu
cd "$(dirname "$0")"
unset TGCLOUD_DEBUG TGCLOUD_TOKEN TG_CLOUD_API_URL TGCLOUD_BETA
echo "Копия из Neon tma в Telegram @GFstyleroom_bot. Neon останется без изменений."
IFS= read -r -s -p 'Вставь Connection string из Neon и нажми Enter (ввод скрыт). ' db
echo
printf '%s' "$db" | node mac/stage.mjs
unset db
