#!/bin/bash
set -eu
cd "$(dirname "$0")"
unset TGCLOUD_DEBUG TGCLOUD_TOKEN TG_CLOUD_API_URL TGCLOUD_BETA
IFS= read -rs -p 'Вставь FAL_KEY из Render и нажми Enter. Ввод скрыт. ' key
echo
printf '%s' "$key" | node mac/fal.mjs
unset key
