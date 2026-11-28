# standoff-retake-bot

Сервис для Railway + Frida-агент для Standoff 2.

Поток:

1. Игрок пишет в Standoff 2 личку/чат: `РЕТЕЙК СТАРТ`.
2. Frida-агент ловит сообщение и отправляет его на Railway.
3. Сервер создаёт пул бот-аккаунтов и лобби-инструкцию.
4. Агент получает инструкцию, создаёт лобби, приглашает ботов и запускает матч.

## Railway

Repo: `https://github.com/versus3927/standoff-retake-bot`

 railway:

1. `New Project` → `Deploy from GitHub repo` → `versus3927/standoff-retake-bot`.
2. В `Variables` выставить:

```env
PORT=3000
COMMAND_SECRET=длинная_случайная_строка
ACCOUNT_MODE=mock
BOT_COUNT=5
ACCOUNT_KEY=64_hex_simvola
```

3. После деплоя взять домен вида `https://standoff-retake-bot.up.railway.app`.

Проверка:

```bash
curl https://ВАШ_ДОМЕН/api/health
```

Тест команды без игры:

```bash
curl -X POST https://ВАШ_ДОМЕН/api/command \
  -H 'Content-Type: application/json' \
  -H 'x-bot-secret: ВАШ_SECRET' \
  -d '{"player":"olivia","text":"РЕТЕЙК СТАРТ","source":"curl"}'
```

## Google-аккаунты

Для реального создания аккаунтов:

```env
ACCOUNT_MODE=google
GOOGLE_WORKSPACE_DOMAIN=example.com
GOOGLE_ADMIN_SUBJECT=admin@example.com
GOOGLE_SERVICE_ACCOUNT_JSON_BASE64=base64Jackson
```

Подготовка:

1. Google Workspace → Admin Console → API access.
2. Включить Admin SDK API.
3. Создать service account.
4. Выдать domain-wide delegation на scope:

```text
https://www.googleapis.com/auth/admin.directory.user
```

5. JSON service account перевести в base64:

```bash
base64 -w0 service-account.json
```

Сервер сам создаёт пользователей через Directory API `users.insert`, пароли генерируются случайно и уходят в инструкции агента.

## Телефон

Нужны root и запущенный `frida-server`.

```bash
adb push frida-server-android-arm64 /data/local/tmp/frida-server
adb shell "chmod 755 /data/local/tmp/frida-server"
adb shell "/data/local/tmp/frida-server -D &"
```

Скопировать агент:

```bash
adb push agent/standoff_agent.js /data/local/tmp/standoff_agent.js
```

Запуск:

```bash
frida -U -f com.axlebolt.standoff2 -l agent/standoff_agent.js
```

После загрузки в Frida-консоли:

```js
rpc.exports.configure('https://ВАШ_ДОМЕН', 'ВАШ_SECRET', 'ВАШ_NICK')
rpc.exports.status()
rpc.exports.hooks()
```

`rpc.exports.hooks()` показывает, какие methods нашлись для chat/lobby. Если чат-хук не нашёлся — расширить `chatClassRe` / `chatMethodRe` в `agent/standoff_agent.js`.

## Старт

В Standoff 2 написать боту/себе в личку:

```text
РЕТЕЙК СТАРТ
```

Допустимо также:

```text
RETAKE START
```

Агент ловит команду, сервер создаёт лобби-задание, агент создаёт лобби, инвайтит аккаунты и стартует матч.

## Полезные endpoint'ы

```text
GET  /api/health
POST /api/command
GET  /api/agent/poll?player=NICK&secret=SECRET
POST /api/agent/status
GET  /api/sessions?secret=SECRET
WS   /ws/agent?player=NICK&secret=SECRET
```
