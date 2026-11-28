# standoff-retake-bot

Сервис для Railway + Frida-агент + оркестратор ботов для Standoff 2.

Работает для всех игроков, а не только для одного: любой игрок пишет в личку любому боту `РЕТЕЙК СТАРТ`, бот-агент отправляет команду с полями `bot` и `sender`, сервер создаёт пул аккаунтов и инструкцию лобби, агент создаёт лобби, приглашает отправителя и ботов, запускает матч.

## Архитектура

```text
Игрок A -> DM боту 01: РЕТЕЙК СТАРТ
Игрок B -> DM боту 02: РЕТЕЙК СТАРТ
                |
      Frida-агент на каждом бот-аккаунте
                |
      POST /api/command { bot, sender, text }
                |
      Railway: accountPool + sessions + pending[bot]
                |
      GET /api/agent/poll?bot=<bot>
                |
      Агент создаёт лобби, инвайтит sender + bot accounts, стартует
```

Ключ очереди — `bot`, поэтому команды разных игроков не перемешиваются и каждый агент получает только свою инструкцию.

## Railway

Repo: `https://github.com/versus3927/standoff-retake-bot`

1. `New Project` → `Deploy from GitHub repo` → `versus3927/standoff-retake-bot`.
2. Variables:

```env
PORT=3000
COMMAND_SECRET=длинная_случайная_строка
ACCOUNT_MODE=mock
BOT_COUNT=5
FLEET_SIZE=5
ACCOUNT_KEY=64_hex_simvola
```

3. После деплоя взять домен вида `https://standoff-retake-bot.up.railway.app`.

Проверка:

```bash
curl https://ВАШ_ДОМЕН/api/health
```

Тест команды от имени любого игрока:

```bash
curl -X POST https://ВАШ_ДОМЕН/api/command \
  -H 'Content-Type: application/json' \
  -H 'x-bot-secret: ВАШ_SECRET' \
  -d '{"bot":"retakebot01","sender":"olivia","text":"РЕТЕЙК СТАРТ","source":"curl"}'
```

Проверка инструкции конкретного бота:

```bash
curl 'https://ВАШ_ДОМЕН/api/agent/poll?bot=retakebot01&secret=ВАШ_SECRET'
```

## Google-аккаунты

Для реального создания аккаунтов:

```env
ACCOUNT_MODE=google
GOOGLE_WORKSPACE_DOMAIN=example.com
GOOGLE_ADMIN_SUBJECT=admin@example.com
GOOGLE_SERVICE_ACCOUNT_JSON_BASE64=base64-of-service-account.json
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

Сервер создаёт пользователей через Directory API `users.insert`, пароли генерируются случайно и уходят в инструкции агента. Пул хранится в зашифрованном `state.json` и переиспользуется между сессиями.

## Телефон / запуск агента

Нужны root и запущенный `frida-server` на каждом устройстве, где крутится бот-аккаунт.

```bash
adb push frida-server-android-arm64 /data/local/tmp/frida-server
adb shell "chmod 755 /data/local/tmp/frida-server"
adb shell "/data/local/tmp/frida-server -D &"
```

Ручной запуск одного агента:

```bash
git clone https://github.com/versus3927/standoff-retake-bot.git
cd standoff-retake-bot
frida -U -f com.axlebolt.standoff2 -l agent/standoff_agent.js
```

В Frida-консоли:

```js
rpc.exports.configure('https://ВАШ_ДОМЕН', 'ВАШ_SECRET', 'retakebot01', 'retakebot01')
rpc.exports.status()
rpc.exports.hooks()
```

`rpc.exports.hooks()` показывает, какие methods нашлись для chat/lobby. Если чат-хук не попал — расширить `chatClassRe` / `chatMethodRe` в `agent/standoff_agent.js`.

## Fleet — запуск на всех ботах

На машине с adb/frida:

```bash
cd fleet
npm install
SERVER=https://ВАШ_ДОМЕН SECRET=ВАШ_SECRET FLEET_SIZE=5 MODE=spawn npm start
```

Настройки fleet через env:

```env
SERVER=https://ВАШ_ДОМЕН
SECRET=ВАШ_SECRET
FLEET_SIZE=5
MODE=spawn
PACKAGE=com.axlebolt.standoff2
SCRIPT=../agent/standoff_agent.js
PROVISION=1
RETRY_MS=5000
DEVICE_IDS=usb-id-1,usb-id-2,remote-id-3
ACCOUNTS_JSON=bot_accounts.example.json
```

- `PROVISION=1` — fleet сам дёргает `/api/fleet/provision` и получает аккаунты с сервера.
- `ACCOUNTS_JSON` — локальный файл аккаунтов, формат в `fleet/bot_accounts.example.json`.
- Импорт реальных ID на сервер: `POST /api/fleet/accounts/import` с телом `{"accounts":[...]}`. Поле `gameId` — ID аккаунта в Standoff 2; если оно есть, лобби и флот используют его, иначе `email`. Локальный файл с реальными аккаунтами держится в `fleet/bot_accounts.local.json` и в git не попадает.
- `DEVICE_IDS` — явные ID устройств из `frida.enumerateDevices()`. Без него берутся все usb/remote/local.
- `MODE=attach` — подключаться к уже запущенной игре; `MODE=spawn` — запускать игру самому.
- Для каждого бота нужен свой device/emulator/profile. Если устройств меньше, оркестратор предупредит и будет переиспользовать device по кругу.

## Старт

Любой игрок пишет боту в Standoff 2 личку:

```text
РЕТЕЙК СТАРТ
```

Или:

```text
RETAKE START
```

Агент ловит сообщение, определяет `sender` из аргументов чата, отправляет `{bot, sender, text}` на сервер. Сервер создаёт инструкцию, агент этого бота создаёт лобби, инвайтит отправителя и аккаунты пула, стартует матч. Остальные игроки делают то же самое со своими ботами — сессии не конфликтуют.

## Endpoint'ы

```text
GET  /api/health
GET  /api/agents?secret=SECRET
GET  /api/fleet/accounts?secret=SECRET
POST /api/fleet/provision
POST /api/fleet/accounts/import
POST /api/command
GET  /api/agent/poll?bot=BOT&secret=SECRET
POST /api/agent/status
GET  /api/sessions?secret=SECRET
WS   /ws/agent?bot=BOT&secret=SECRET
```
