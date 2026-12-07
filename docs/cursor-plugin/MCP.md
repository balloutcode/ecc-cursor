# MCP в плагине ecc-cursor

По умолчанию бандл запускает один MCP-сервер: `context7`. Без ключа. Источник сборки — `cursor-plugin/maps/mcp-servers.json`. `scripts/cursor-plugin/build.js` копирует в `mcp.json` только имена из `MCP_ALLOWLIST` (`scripts/lib/cursor-plugin/mcp.js`): поля `command`, `args`, `env`. В allowlist одно имя — `context7`. Корневой `.mcp.json` и каталог `mcp-configs/` сборщик не читает.

В Cursor сервер плагина виден с префиксом плагина: `plugin-ecc-cursor-context7`.

## Что включено и почему

| Сервер | Пакет | Зачем в бандле |
| --- | --- | --- |
| `context7` | `@upstash/context7-mcp@4.9.4` | Агент `ecc-docs-lookup` вызывает инструменты `resolve-library-id` и `query-docs` сервера context7. Публичный пакет стартует без ключа. |

`chrome-devtools` в бандл не входит. Его добавляют вручную в `.cursor/mcp.json` проекта. Что он даёт и почему его нет по умолчанию — в разделе опциональных серверов.

Версия context7 снята 5 декабря 2026 с dist-tag `latest` (`npm view @upstash/context7-mcp version` → `4.9.4`). В бандле нет плавающего тега `@latest`: `npx` не ходит в registry за метаданными «какой пакет сейчас latest», если точная версия уже есть в кэше.

У context7 ключ Upstash повышает лимит запросов. В бандл он не кладётся. Нужен больший лимит — добавьте свой сервер в проектный `.cursor/mcp.json` и передайте ключ через `${env:CONTEXT7_API_KEY}`. Второй раз сам context7 добавлять не нужно: он уже в бандле.

В апстрим-политике ECC (`docs/MCP-CONNECTOR-POLICY.md`) context7 не входит в набор по умолчанию для установки Claude: там его заменяет скилл `documentation-lookup`. В плагине Cursor сервер оставлен, потому что текст агента `ecc-docs-lookup` ссылается на MCP-инструменты context7. В той же политике `chrome-devtools` — единственный коннектор по умолчанию для Claude. В бандл этого плагина он не копируется.

## Запуск

Запись кроссплатформенная. Сервер стартует так на Windows, macOS и Linux:

```json
{
  "command": "npx",
  "args": ["-y", "<package>@<version>"]
}
```

Так же устроены официальные плагины (например Playwright). Grok Build сам находит `npx`, в том числе `npx.cmd` на Windows. Версия закреплена, ключей в записи нет.

## Опциональные серверы

Остальной каталог живёт в апстриме: `mcp-configs/mcp-servers.json`. Сборщик плагина его не копирует. Туда относятся github, exa-web-search, firecrawl, supabase, playwright, memory, sequential-thinking и остальные записи файла. В бандл они не входят: у части есть ключи и плейсхолдеры `YOUR_*`, у части — большие списки инструментов, которые грузятся в каждый сеанс.

Держите включёнными меньше 10 серверов. Схемы инструментов каждого сервера попадают в контекст, даже если сервер простаивает. Один сервер плагина уже считается. Лишние выключаются переключателем в Customize, без удаления конфигурации.

### chrome-devtools

Сервер не входит в `mcp.json` плагина. Пользователь добавляет его сам.

Он даёт живую сессию Chrome DevTools: консоль, сеть, Lighthouse, трассировку производительности, CSS, память и управление страницей. Базовое управление страницей уже есть во встроенном браузере Grok Build: навигация, снимок страницы, клики и ввод. `chrome-devtools` нужен, когда этого мало.

В окне агентов Grok Build плагинный `chrome-devtools` сначала регистрируется как «Connected, 0 tools». Список из 33 tools приходит примерно через 20 секунд. При каждом открытии Customize или новом чате сервер переподключается и снова показывает 0. Сессия агента держит пустой список и получает `MCP server does not exist: chrome-devtools`. Это поведение окна агентов Grok Build. Правка `mcp.json` плагина его не убирает.

README `chrome-devtools-mcp@1.15.0` требует текущий стабильный Google Chrome или Chrome for Testing. Другие браузеры на Chromium пакет официально не поддерживает: они могут заработать, гарантии нет. Если Google Chrome в стандартных путях нет, сервер можно направить на уже запущенный Chromium-браузер (например Arc). Браузер запускают с `--remote-debugging-port=<порт>`. В аргументы сервера добавляют флаг пакета `--browser-url=http://127.0.0.1:<порт>`. В пакете 1.15.0 опция называется `browserUrl`. Скилл `skills/troubleshooting/SKILL.md` этой версии пишет её как `--browser-url=http://127.0.0.1:9222`. Примеры CLI той же версии пишут `--browserUrl http://127.0.0.1:9222`.

Готовый блок для `.cursor/mcp.json` проекта. Флага `--browser-url` в нём нет: его дописывают только когда подключаются к уже запущенному браузеру.

```json
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": ["-y", "chrome-devtools-mcp@1.15.0", "--no-usage-statistics", "--no-performance-crux"],
      "env": {
        "CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS": "1"
      }
    }
  }
}
```

`--no-usage-statistics`, `--no-performance-crux` и `CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS` взяты из README пакета: без статистики использования, без запроса CrUX и без проверки обновлений на npm. «Connected, 0 tools» в окне агентов они не лечат.

Если `chrome-devtools` уже есть в `.cursor/mcp.json` проекта, вторую запись не добавляйте. В `mcp.json` плагина этого сервера нет, поэтому проектная запись бандл не дублирует. Две записи с одним именем в проектном файле не нужны.

Для Arc (или другого уже запущенного Chromium) в `args` после пакета добавьте `--browser-url=http://127.0.0.1:<порт>`, где порт совпадает с `--remote-debugging-port`.

### GitHub

Встроенная интеграция GitHub и Origin работает для облачных агентов и Bugbot. Локальному агенту она не даёт инструментов для issues и pull request. Если эти инструменты нужны в локальной сессии, поставьте официальный плагин [GitHub](https://cursor.com/marketplace/cursor/github). Отдельный MCP-сервер с personal access token не рекомендуем и в бандл ecc-cursor не кладём.

### Exa и Firecrawl

Оба опциональны. В бандле их нет: каждому нужен свой ключ (`EXA_API_KEY`, `FIRECRAWL_API_KEY`). Подключайте точечно в `.cursor/mcp.json` проекта, значение ключа — через `${env:ИМЯ}`, не литералом в файле. Context7 уже входит в бандл по умолчанию, второй раз его добавлять не нужно.

### Через `.cursor/mcp.json` проекта

Файл проекта — путь для опциональных серверов. Секрет остаётся в окружении, в репозиторий пишется только ссылка `${env:ИМЯ}`. Cursor подставляет `${env:NAME}`, `${userHome}`, `${workspaceFolder}` в `command`, `args`, `env`, `url` и `headers`.

```json
{
  "mcpServers": {
    "exa-web-search": {
      "command": "npx",
      "args": ["-y", "exa-mcp-server"],
      "env": {
        "EXA_API_KEY": "${env:EXA_API_KEY}"
      }
    }
  }
}
```

Тот же приём для остальных записей каталога: `"command": "npx"`, аргументы с `-y`, каждый `YOUR_*` замените на `${env:ИМЯ}`. Литерал ключа в файл не кладите.

Политика ECC по части этих серверов (см. `docs/MCP-CONNECTOR-POLICY.md`): `playwright` чаще закрывается CLI `@playwright/cli`, а базовое управление страницей уже есть во встроенном браузере Grok Build; `memory` перекрывается памятью Cursor; `sequential-thinking` перекрывается обычным рассуждением модели. Это причина не включать их заранее. Интерактивная сессия DevTools — опциональный `chrome-devtools` выше, не сервер бандла.

### Через variables манифеста

Так сервер едет внутри плагина, а значение задаёт администратор в Dashboard → Plugins → Configure. В репозитории остаётся плейсхолдер `${ИМЯ}` (это не `${env:ИМЯ}`). Имя объявляется JSON Schema в `variables.properties` файла `.cursor-plugin/plugin.json`. `validate.js` (`validateMcp`) падает, если `mcp.json` ссылается на имя вне этой схемы. `${CURSOR_PLUGIN_ROOT}` и `${CLAUDE_PLUGIN_ROOT}` встроенные, их объявлять не нужно.

```json
{
  "variables": {
    "type": "object",
    "properties": {
      "EXA_API_KEY": {
        "type": "string",
        "description": "Exa API key for the optional exa-web-search server"
      }
    },
    "required": ["EXA_API_KEY"]
  }
}
```

```json
"env": {
  "EXA_API_KEY": "${EXA_API_KEY}"
}
```

Сборщик перезаписывает `mcp.json` из `cursor-plugin/maps/mcp-servers.json`. Ручная правка уже собранного файла не сохраняется. Чтобы плейсхолдер попал в бандл, его кладут в карту плагина и в `MCP_ALLOWLIST`. Сборщик отклоняет `YOUR_*`, плавающий `@latest`, флаги вида `--api-key` и `--access-token`, и буквальное значение у env-ключа, похожего на секрет (`API_KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `KEY`, `PAT`). Аргумент сразу после `npx -y` обязан быть пакетом с точной версией (`имя@x.y.z` или `@scope/имя@x.y.z`). Одиночная ссылка `${ИМЯ}` у секретного env-ключа допустима. В текущем allowlist таких ключей нет: бандл остаётся без секретов.

Для одного проекта этот путь не нужен. Хватает `.cursor/mcp.json`.

## Кому из каталога нужен ключ

Имена и плейсхолдеры — как в `mcp-configs/mcp-servers.json`.

| Сервер | Секрет | Что делает |
| --- | --- | --- |
| `github` | Не используем сервер с PAT | Локальные issues/PR — официальный плагин [GitHub](https://cursor.com/marketplace/cursor/github). Облако и Bugbot закрывает встроенная интеграция GitHub/Origin |
| `exa-web-search` | `EXA_API_KEY` (`YOUR_EXA_API_KEY_HERE`) | Опциональный веб-поиск через Exa |
| `firecrawl` | `FIRECRAWL_API_KEY` (`YOUR_FIRECRAWL_KEY_HERE`) | Опциональный скрапинг и обход сайтов |
| `supabase` | В аргументах `--project-ref=YOUR_PROJECT_REF`. Пакет `@supabase/mcp-server-supabase` дополнительно требует personal access token (`--access-token`) | Операции с проектом Supabase |
| `playwright` | Нет в каталоге | Браузер через Playwright. Схемы тяжёлые; базовое управление страницей закрывает встроенный браузер Grok Build |
| `memory` | Нет в каталоге | Граф памяти между сеансами. У Cursor есть своя память |
| `sequential-thinking` | Нет в каталоге | Пошаговое рассуждение отдельным сервером |

У остальных записей каталога (jira, cloudflare, vercel, fal-ai, confluence и другие) то же правило: смотрите, есть ли в блоке `YOUR_*`, `env` с ключом или заголовок `Authorization`. Такой сервер подключается точечно, в проектном файле, и не добавляется в allowlist плагина.

## Как сменить закреплённую версию

```bash
npm view @upstash/context7-mcp version
```

В карту пишется точная версия с dist-tag `latest`, не `canary` и не `@latest`. Константа `CONTEXT7_VERSION` в `tests/cursor-plugin/mcp.test.js` должна совпасть с картой. Затем `node scripts/cursor-plugin/build.js`.

Версия опционального `chrome-devtools` в блоке выше — `chrome-devtools-mcp@1.15.0` (`npm view chrome-devtools-mcp version` на 5 декабря 2026 дал `1.15.0`). В карту плагина и в `MCP_ALLOWLIST` она не пишется.
