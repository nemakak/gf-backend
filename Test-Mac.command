#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
unset TGCLOUD_TOKEN TGCLOUD_DEBUG
command -v node >/dev/null && command -v npm >/dev/null && node -e 'if(+process.versions.node.split(".")[0]<24)process.exit(1)' || { echo 'Установи Node.js 24 или новее с https://nodejs.org/'; exit 1; }
front=../gf-front-feature-telegram-serverless
if [[ ! -f "$front/src/api.js" ]]; then echo "Рядом нужна распакованная папка gf-front-feature-telegram-serverless"; exit 1; fi
node test-tg/smoke.mjs
npm --prefix mac ci --ignore-scripts --no-audit --no-fund
(cd "$front" && npm install --ignore-scripts --no-audit --no-fund && npm run build)
if [[ -e dist ]]; then mv dist "dist.backup.$(date +%s)"; fi
cp -R "$front/dist" dist
cli=mac/node_modules/.bin/tgcloud
echo 'Введи CLI Access только нового пустого тестового бота. Не используй основной бот.'
"$cli" login
node mac/setup.mjs check
read -r -p 'Опубликовать на указанном тестовом боте? Введи TEST и нажми Enter. ' answer
[[ "$answer" == TEST ]] || exit 1
"$cli" push
"$cli" migrate
read -r -p 'Вставь адрес https://app…tgcloud.ai/ из вывода push выше. ' url
read -rs -p 'Ключ FAL для теста или Enter для пропуска. ' key
echo
printf '%s\n%s\n' "$url" "$key" | node mac/setup.mjs configure
unset key
"$cli" webhook
echo 'В BotFather у тестового бота укажи этот адрес для Mini App. Открой /start.'
