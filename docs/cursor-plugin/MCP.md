# MCP в плагине ecc-cursor

По умолчанию бандл подключает один удалённый MCP-сервер: `context7` по `https://mcp.context7.com/mcp` (`type: http`). Без ключей, заголовков и плейсхолдеров. Источник сборки — `cursor-plugin/maps/mcp-servers.json`. `scripts/cursor-plugin/build.js` копирует в `mcp.json` только имена из `MCP_ALLOWLIST` (`scripts/lib/cursor-plugin/mcp.js`). Удалённая запись копируется как `type` и `url`. Запись stdio, если она снова попадёт в allowlist, копируется как `command`, `args`, `env`. Сейчас в allowlist одно имя — `context7`, и это удалённый сервер. Корневой `.mcp.json` и каталог `mcp-configs/` сборщик не читает.

В Cursor сервер плагина виден с префиксом плагина: `plugin-ecc-cursor-context7`. Транспорт Grok Build определяется по `command` или `url`.

## Что включено и почему

| Сервер | Куда ходит | Зачем в бандле |
| --- | --- | --- |
| `context7` | `https://mcp.context7.com/mcp` | Агент `ecc-docs-lookup` вызывает инструменты `resolve-library-id` и `query-docs`. Удалённый сервер отвечает без ключа. Анонимный доступ работает с меньшими лимитами: без токена Context7 относит вызов к anonymous, а текст для пользователя говорит «Continue anonymously with smaller limits». |

`chrome-devtools` в бандл не входит. Его добавляют только в свой `mcp.json`. Что он даёт и почему плагинным его делать бессмысленно — в разделе опциональных серверов.

### Почему не npx

В Grok Build 3.33.23 на этом ПК плагинные MCP-серверы поднимает процесс приложения (`plugin-mcp-host`) со сроком готовности около 1,5 с (`setListingDeadline(1500)`). Локальный context7 через `npx` стартует примерно за 3 с, попадает в список с 0 tools, список не перечитывается (`tools.listChanged: false`), и в сессию агента сервер не передаётся (`MCP server does not exist`). Удалённый `https://mcp.context7.com/mcp` с этого ПК отвечает примерно за 0,8 с. Это наблюдение на 3.33.23 и может измениться.

### Свои лимиты

Анонимного адреса в бандле хватает для меньших лимитов. Два способа поднять лимит, оба вне бандла. Документация Context7:

- OAuth: сменить url на `https://mcp.context7.com/mcp/oauth`. Так объявлен официальный плагин Context7 для Cursor (`plugins/cursor/context7/mcp.json` в репозитории upstash/context7: `type: http` и этот url). Вход — Customize → Configure. OAuth только для удалённого HTTP, не для stdio.
- Ключ в своём `.cursor/mcp.json`. Для Cursor документация даёт url `https://mcp.context7.com/mcp` и заголовок `Authorization: Bearer <ключ>`. Для Cursor Cloud проверен заголовок `Context7-API-Key`: имя с подчёркиваниями, такое как `CONTEXT7_API_KEY`, прокси Cursor Cloud отбрасывает. Если плагин уже регистрирует сервер `context7`, вторую запись с тем же именем не добавляйте. Документация Context7 для этого случая называет сервер `context7-api-key`.

```json
{
  "mcpServers": {
    "context7-api-key": {
      "url": "https://mcp.context7.com/mcp",
      "headers": {
        "Context7-API-Key": "${env:CONTEXT7_API_KEY}"
      }
    }
  }
}
```

Значение ключа — через `${env:CONTEXT7_API_KEY}`, не литералом в файле. Литерал `YOUR_API_KEY` в документации Context7 в репозиторий не копируем.

В апстрим-политике ECC (`docs/MCP-CONNECTOR-POLICY.md`) context7 не входит в набор по умолчанию для установки Claude: там его заменяет скилл `documentation-lookup`. В плагине Cursor сервер оставлен, потому что текст агента `ecc-docs-lookup` ссылается на MCP-инструменты context7. В той же политике `chrome-devtools` — единственный коннектор по умолчанию для Claude. В бандл этого плагина он не копируется.

## Запуск

Бандл отдаёт удалённый сервер. На Windows, macOS и Linux запись одна:

```json
{
  "type": "http",
  "url": "https://mcp.context7.com/mcp"
}
```

Если в allowlist снова появится stdio-сервер, у него `command` ровно `npx`, пакет с точной версией, без `cmd`, без `/c` и без `@latest`. Сейчас таких серверов в каталоге нет. Ключей в бандле нет.

## Опциональные серверы

Остальной каталог живёт в апстриме: `mcp-configs/mcp-servers.json`. Сборщик плагина его не копирует. Туда относятся github, exa-web-search, firecrawl, supabase, playwright, memory, sequential-thinking и остальные записи файла. В бандл они не входят: у части есть ключи и плейсхолдеры `YOUR_*`, у части — большие списки инструментов, которые грузятся в каждый сеанс.

Держите включёнными меньше 10 серверов. Схемы инструментов каждого сервера попадают в контекст, даже если сервер простаивает. Один сервер плагина уже считается. Лишние выключаются переключателем в Customize, без удаления конфигурации.

### chrome-devtools

Сервер не входит в `mcp.json` плагина. Пользователь добавляет его сам.

Он даёт живую сессию Chrome DevTools: консоль, сеть, Lighthouse, трассировку производительности, CSS, память и управление страницей. Базовое управление страницей уже есть во встроенном браузере Grok Build: навигация, снимок страницы, клики и ввод. `chrome-devtools` нужен, когда этого мало.

В окне агентов Grok Build плагинный `chrome-devtools` сначала регистрируется как «Connected, 0 tools». Список из 33 tools приходит примерно через 20 секунд. При каждом открытии Customize или новом чате сервер переподключается и снова показывает 0. Сессия агента держит пустой список и получает `MCP server does not exist: chrome-devtools`. Плагинным его делать бессмысленно из-за того же срока готовности около 1,5 с: stdio не успевает отдать список инструментов. Подключайте его только через свой `mcp.json`.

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

### context7 локально (stdio)

Удалённый сервер уже есть в бандле. Локальный пакет — запасной вариант в пользовательском `~/.cursor/mcp.json`, не в плагине. Версия закреплена той, что раньше стояла в бандле: `@upstash/context7-mcp@4.9.4`. Документация Context7 для локального Cursor пишет `npx -y @upstash/context7-mcp` и `--api-key`. Ключ для stdio — переменная `CONTEXT7_API_KEY`, не заголовок. Флаг `--api-key` в файл не кладём.

```json
{
  "mcpServers": {
    "context7": {
      "command": "npx",
      "args": ["-y", "@upstash/context7-mcp@4.9.4"],
      "env": {
        "CONTEXT7_API_KEY": "${env:CONTEXT7_API_KEY}"
      }
    }
  }
}
```

На Windows такой stdio-сервер открывает видимое окно консоли. Это известный баг Cursor: [forum.cursor.com/t/179678](https://forum.cursor.com/t/179678).

Вторую запись с именем `context7` не добавляйте, пока сервер плагина включён: бандл уже регистрирует это имя. Либо выключите сервер плагина в Customize, либо для ключа используйте имя `context7-api-key` из раздела выше.

### GitHub

Встроенная интеграция GitHub и Origin работает для облачных агентов и Bugbot. Локальному агенту она не даёт инструментов для issues и pull request. Если эти инструменты нужны в локальной сессии, поставьте официальный плагин [GitHub](https://cursor.com/marketplace/cursor/github). Отдельный MCP-сервер с personal access token не рекомендуем и в бандл ecc-cursor не кладём.

### Exa и Firecrawl

Оба опциональны. В бандле их нет: каждому нужен свой ключ (`EXA_API_KEY`, `FIRECRAWL_API_KEY`). Подключайте точечно в `.cursor/mcp.json` проекта, значение ключа — через `${env:ИМЯ}`, не литералом в файле. Удалённый context7 уже входит в бандл по умолчанию, вторую запись с именем `context7` добавлять не нужно.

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

Сборщик перезаписывает `mcp.json` из `cursor-plugin/maps/mcp-servers.json`. Ручная правка уже собранного файла не сохраняется. Чтобы плейсхолдер попал в бандл, его кладут в карту плагина и в `MCP_ALLOWLIST`. Сборщик отклоняет `YOUR_*`, плавающий `@latest`, флаги вида `--api-key` и `--access-token`, заголовок `Authorization` и любой `headers`, url вместе с `command`, и буквальное значение у env-ключа, похожего на секрет (`API_KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `KEY`, `PAT`). Url бандла — только `https`. Для stdio `command` ровно `npx`, без `cmd` и `/c`. Аргумент сразу после `npx -y` обязан быть пакетом с точной версией (`имя@x.y.z` или `@scope/имя@x.y.z`). Одиночная ссылка `${ИМЯ}` у секретного env-ключа допустима. В текущем allowlist таких ключей нет: бандл остаётся без секретов.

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

Удалённый context7 в карте плагина версии пакета не имеет: там url `https://mcp.context7.com/mcp`. Локальный запасной вариант в этом файле закреплён как `@upstash/context7-mcp@4.9.4` (снято 5 декабря 2026 с dist-tag `latest`). Константа `CONTEXT7_VERSION` в `tests/cursor-plugin/mcp.test.js` совпадает с этим запасным вариантом, не с бандлом.

```bash
npm view @upstash/context7-mcp version
```

В запасной stdio-блок пишется точная версия, не `canary` и не `@latest`. Затем `node scripts/cursor-plugin/build.js`, если менялась карта.

Версия опционального `chrome-devtools` в блоке выше — `chrome-devtools-mcp@1.15.0` (`npm view chrome-devtools-mcp version` на 5 декабря 2026 дал `1.15.0`). В карту плагина и в `MCP_ALLOWLIST` она не пишется.
