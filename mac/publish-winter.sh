#!/bin/bash
set -euo pipefail

cd "$HOME/Downloads/gf-backend-feature-telegram-serverless"
base="$PWD"
front=b08a5d3162ebcecef0b8efbc47facdb54c4789c8
backend=621001b6d5f8c72e384bc1123b06c3f4884876a5
cli="$base/mac/node_modules/.bin/tgcloud"
test -x "$cli"
status="$(node mac/status.mjs)"
printf '%s\n' "$status"
grep -q 'Основной бот да' <<< "$status"
grep -q 'Таблица records доступна да' <<< "$status"
"$cli" status

tmp="$(mktemp -d)"
echo "Рабочая папка и резервная копия: $tmp"
cd "$tmp"
curl -fsSL --retry 2 --max-time 60 "https://codeload.github.com/nemakak/gf-front/zip/$front" -o front.zip
unzip -q front.zip
cd "gf-front-$front"
shasum -a 256 -c <<'END'
23e2f9a60bc56bc59bec6a9729c7c2ec334568afc479b1995633a36e4acf8a8d  src/App.jsx
b710466e12b34a7ef6c2832df3ffd2ba016f745e93443f65e02ba5d272edcd6e  src/components/Wishes.jsx
b0ebf0d594d0f990c590a8117b4b90bd9ffc0a7d850af9b6cae45f170c4b85c9  src/winter.css
a208d8cdfff6325f29b1f1912c9ac9ef3a1973bbccd7ac677fd549487b556652  public/wish-fir.webp
END
npm install --ignore-scripts --no-audit --no-fund > "$tmp/install.log" 2>&1 || { tail -5 "$tmp/install.log";exit 1; }
npm run build >"$tmp/build.log" 2>&1 || { tail -8 "$tmp/build.log";exit 1; }

cd "$tmp"
mkdir -p tgcloud/handlers test-tg
for f in tgcloud/handlers/message.js test-tg/smoke.mjs; do
  curl -fsSL --retry 2 --max-time 30 "https://raw.githubusercontent.com/nemakak/gf-backend/$backend/$f" -o "$f"
done
shasum -a 256 -c <<'END'
d859819ba0a5409f697abc4d71ef788ed1ef72291462c15a8b23e0174667ff2e  tgcloud/handlers/message.js
e9697d9668e09930aec6a63760ad32b72594cf7b58a381c6ce65b43e1472c5b3  test-tg/smoke.mjs
END

cd "$base"
for f in tgcloud/handlers/message.js test-tg/smoke.mjs; do
  cp "$f" "$tmp/$f.old"
done
cp -R dist "$tmp/prev-dist"
for f in tgcloud/handlers/message.js test-tg/smoke.mjs; do
  cp "$tmp/$f" "$f"
done
if ! node test-tg/smoke.mjs >"$tmp/test.log" 2>&1; then
  tail -8 "$tmp/test.log"
  for f in tgcloud/handlers/message.js test-tg/smoke.mjs; do cp "$tmp/$f.old" "$f"; done
  exit 1
fi
tail -1 "$tmp/test.log"
mv dist "$tmp/original-dist"
cp -R "$tmp/gf-front-$front/dist" dist
"$cli" push tgcloud/handlers/message.js dist >"$tmp/push.log" 2>&1 || { tail -10 "$tmp/push.log";exit 1; }
tail -5 "$tmp/push.log"
node mac/status.mjs
file=$(grep -oE 'index-[a-zA-Z0-9_-]+\.js' dist/index.html)
curl -fsSL --max-time 30 https://app8657056616.tgcloud.ai/ |grep -F -o "$file"
curl -fsSL --max-time 30 https://app8657056616.tgcloud.ai/wish-fir.webp |cmp - dist/wish-fir.webp
echo 'DEPLOY OK'
