# MCP в плагине ecc-cursor

Плагин MCP-серверов не поставляет. В бандле нет `mcp.json`, и в `.cursor-plugin/plugin.json` нет поля `mcpServers`. `MCP_ALLOWLIST` в `scripts/lib/cursor-plugin/mcp.js` пуст. Карта `cursor-plugin/maps/mcp-servers.json` тоже пуста. Корневой `.mcp.json` и каталог `mcp-configs/` сборщик не читает.

Агент `ecc-docs-lookup` по-прежнему называет инструменты `resolve-library-id` и `query-docs` сервера context7. Эти инструменты приходят из пользовательского MCP-файла, не из плагина.

## Совпадение с политикой ECC

Решение совпадает с `docs/MCP-CONNECTOR-POLICY.md`. Там context7 исключён из дефолтных коннекторов: аудит июня 2026 заменяет его навыком `documentation-lookup`. Политика не включает MCP в поставку автоматически. Дефолт — короткий список, остальное подключает сам пользователь. Единственный дефолтный коннектор upstream — `chrome-devtools`. Этот плагин осознанно поставляет 0 серверов: плагинный хост Grok Build ждёт список 1,5 с, и холодный старт в этот срок не укладывается. Поэтому в бандл не копируется даже единственный дефолт upstream.

Навык `documentation-lookup` из бандла и агент `docs-lookup` вызывают `resolve-library-id`, затем `query-docs`, у того context7, который пользователь подключил в `~/.cursor/mcp.json` (на этом ПК это `%USERPROFILE%\.cursor\mcp.json`). Без подключённого context7 оба отвечают из знаний модели и помечают, что документация может быть устаревшей. Навык: `skills/documentation-lookup/SKILL.md:56` — если после вызовов ответ неясен, сказать о неопределённости и взять лучшее из того, что уже есть, а не угадывать. Агент: `agents/docs-lookup.md:53` — если Context7 недоступен или ничего полезного не вернул, сказать об этом и ответить из знаний с пометкой, что документация может быть устаревшей.

## Почему не из плагина

Grok Build поднимает плагинные MCP-серверы в `startPluginMcpHost` и ждёт список инструментов 1,5 с (`setListingDeadline`). Удалённый context7 при холодном старте отвечал за 3,6–4,8 с. Сервер регистрировался как «Connected, 0 tools», список не перечитывался, и в сессии агента его не было: `MCP server does not exist`. Это видно в логе `molten\logs\mcp\plugin-ecc-cursor-context7.log`.

Серверы из `%USERPROFILE%\.cursor\mcp.json` грузит agent-host daemon. У этого пути лимита 1,5 с нет, и context7 там работает стабильно. Транспорт Grok Build определяется по `command` или `url`.

## Рекомендуемый context7

Файл `%USERPROFILE%\.cursor\mcp.json`:

```json
{
  "mcpServers": {
    "context7": {
      "url": "https://mcp.context7.com/mcp"
    }
  }
}
```

Это анонимный доступ. У Context7 без токена лимиты ниже: вызов относится к anonymous, текст для пользователя говорит «Continue anonymously with smaller limits».

Повышенные лимиты — один из двух вариантов, не оба сразу под тем же именем:

- OAuth: тот же блок, url `https://mcp.context7.com/mcp/oauth`. Так объявлен официальный плагин Context7 для Cursor. Вход — Customize → Configure. OAuth только для удалённого HTTP, не для stdio.
- Ключ заголовком `CONTEXT7_API_KEY`. Значение — `${env:CONTEXT7_API_KEY}`, не литерал в файле. Документация Context7 для Cursor Cloud называет тот же ключ заголовком `Context7-API-Key`: имя с подчёркиваниями прокси Cursor Cloud может отбросить.

```json
{
  "mcpServers": {
    "context7": {
      "url": "https://mcp.context7.com/mcp",
      "headers": {
        "CONTEXT7_API_KEY": "${env:CONTEXT7_API_KEY}"
      }
    }
  }
}
```

Если запись `context7` в этом файле уже есть, вторую не добавляйте.

### Локальный stdio

Запасной вариант, если удалённый url не подходит. Пакет закреплён как `@upstash/context7-mcp@4.9.4`. Ключ для stdio — переменная окружения `CONTEXT7_API_KEY`, не заголовок. Флаг `--api-key` в файл не кладём.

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

На Windows такой stdio-сервер открывает видимое окно консоли. Это известный баг Cursor, он только про окно: [forum.cursor.com/t/179678](https://forum.cursor.com/t/179678) и [forum.cursor.com/t/179919](https://forum.cursor.com/t/179919). К лимиту 1,5 с эти темы не относятся.

Совпадение с `docs/MCP-CONNECTOR-POLICY.md` разобрано выше: context7 не дефолтный коннектор, единственный дефолт upstream — `chrome-devtools`, плагин поставляет 0 серверов из-за лимита 1,5 с.

## Как вернуть сервер в плагин

Когда Grok Build перестанет обрывать список плагинных MCP на 1,5 с:

1. Добавьте объект сервера в `mcpServers` файла `cursor-plugin/maps/mcp-servers.json`.
2. Добавьте его имя в `MCP_ALLOWLIST` в `scripts/lib/cursor-plugin/mcp.js`.
3. Запустите `node scripts/cursor-plugin/build.js`.

Пока список пуст, сборщик не пишет `mcp.json` и убирает `mcpServers` из манифеста. Шаблон `cursor-plugin/plugin.template.json` по-прежнему содержит `"mcpServers": "./mcp.json"`: при непустом allowlist сборщик оставляет это поле и пишет файл. Валидация в `mcp.js` уже готова. Удалённый сервер: `type` равен `http`, url только `https`, без userinfo, фрагмента, query вроде `api_key`/`token`/`secret`/`auth`, без `command`, `args` и заголовков. Stdio: `command` ровно `npx`, args строго `["-y", "<пакет>@<точная-версия>", ...]` — до `-y` ничего нет. Отклоняются `-c`, `--call`, `-p`, `--package`, `--registry`, `--userconfig`, `--prefix` (и формы с `=`), env `NODE_OPTIONS` и `NPM_CONFIG_*` / `npm_config_*` без учёта регистра, а также `cmd`, `/c`, `@latest`, секреты и плейсхолдеры.

## Опциональные серверы

Остальной каталог живёт в апстриме: `mcp-configs/mcp-servers.json`. Сборщик плагина его не копирует. Туда относятся github, exa-web-search, firecrawl, supabase, playwright, memory, sequential-thinking и остальные записи файла. В бандл они не входят: у части есть ключи и плейсхолдеры `YOUR_*`, у части — большие списки инструментов, которые грузятся в каждый сеанс.

Держите включёнными меньше 10 серверов. Схемы инструментов каждого сервера попадают в контекст, даже если сервер простаивает. Плагин своих серверов не добавляет. Лишние выключаются переключателем в Customize, без удаления конфигурации.

### chrome-devtools

Сервер не входит в плагин. Его добавляют в тот же `%USERPROFILE%\.cursor\mcp.json`, что и context7. Плагинный хост для него так же бесполезен: список обрывается на 1,5 с.

Он даёт живую сессию Chrome DevTools: консоль, сеть, Lighthouse, трассировку производительности, CSS, память и управление страницей. Базовое управление страницей уже есть во встроенном браузере Grok Build: навигация, снимок страницы, клики и ввод. `chrome-devtools` нужен, когда этого мало.

Плагинным его делать бессмысленно из-за того же срока 1,5 с. Подключайте его только через свой `mcp.json`. В окне агентов Grok Build плагинный `chrome-devtools` сначала регистрировался как «Connected, 0 tools». Список из 33 tools приходил примерно через 20 секунд. При каждом открытии Customize или новом чате сервер переподключался и снова показывал 0. Сессия агента держала пустой список и получала `MCP server does not exist: chrome-devtools`.

README `chrome-devtools-mcp@1.15.0` требует текущий стабильный Google Chrome или Chrome for Testing. Другие браузеры на Chromium пакет официально не поддерживает: они могут заработать, гарантии нет. Если Google Chrome в стандартных путях нет, сервер можно направить на уже запущенный Chromium-браузер (например Arc). Браузер запускают с `--remote-debugging-port=<порт>`. В аргументы сервера добавляют флаг пакета `--browser-url=http://127.0.0.1:<порт>`. В пакете 1.15.0 опция называется `browserUrl`. Скилл `skills/troubleshooting/SKILL.md` этой версии пишет её как `--browser-url=http://127.0.0.1:9222`. Примеры CLI той же версии пишут `--browserUrl http://127.0.0.1:9222`.

Готовый блок для `%USERPROFILE%\.cursor\mcp.json`, рядом с context7. Флага `--browser-url` в нём нет: его дописывают только когда подключаются к уже запущенному браузеру.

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

Если `chrome-devtools` уже есть в `%USERPROFILE%\.cursor\mcp.json`, вторую запись не добавляйте. В плагине этого сервера нет.

Для Arc (или другого уже запущенного Chromium) в `args` после пакета добавьте `--browser-url=http://127.0.0.1:<порт>`, где порт совпадает с `--remote-debugging-port`.

### GitHub

Встроенная интеграция GitHub и Origin работает для облачных агентов и Bugbot. Локальному агенту она не даёт инструментов для issues и pull request. Если эти инструменты нужны в локальной сессии, поставьте официальный плагин [GitHub](https://cursor.com/marketplace/cursor/github). Отдельный MCP-сервер с personal access token не рекомендуем и в бандл ecc-cursor не кладём.

### Exa и Firecrawl

Оба опциональны. В бандле их нет: каждому нужен свой ключ (`EXA_API_KEY`, `FIRECRAWL_API_KEY`). Подключайте точечно в `%USERPROFILE%\.cursor\mcp.json`, значение ключа — через `${env:ИМЯ}`, не литералом в файле. Context7 из раздела выше уже занимает имя `context7`; вторую запись с этим именем не добавляйте.

### Через `.cursor/mcp.json` проекта

Файл проекта — путь для опциональных серверов. Секрет остаётся в окружении, в репозиторий пишется только ссылка `${env:ИМЯ}`. Cursor подставляет `${env:NAME}`, `${userHome}`, `${workspaceFolder}` в `command`, `args`, `env`, `url` и `headers`.

```json
{
  "mcpServers": {
    "exa-web-search": {
      "command": "npx",
      "args": ["-y", "exa-mcp-server@3.5.1"],
      "env": {
        "EXA_API_KEY": "${env:EXA_API_KEY}"
      }
    }
  }
}
```

Тот же приём для остальных записей каталога: `"command": "npx"`, аргументы `["-y", "<пакет>@<точная-версия>"]`. Версия `exa-mcp-server@3.5.1` снята `npm view exa-mcp-server version` 8 декабря 2026. Каждый `YOUR_*` замените на `${env:ИМЯ}`. Литерал ключа в файл не кладите.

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

Пока `MCP_ALLOWLIST` пуст, сборщик не пишет `mcp.json` и не оставляет поле `mcpServers` в манифесте. Ручная правка уже собранного файла не сохраняется. Чтобы сервер снова поехал в плагине, его кладут в карту и в `MCP_ALLOWLIST` (раздел «Как вернуть сервер в плагин»). Сборщик отклоняет `YOUR_*`, плавающий `@latest`, флаги вида `--api-key` и `--access-token`, заголовок `Authorization` и любой `headers`, url вместе с `command`, userinfo, фрагмент и секретный query, и буквальное значение у env-ключа, похожего на секрет (`API_KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `KEY`, `PAT`). Url бандла — только `https`. Для stdio `command` ровно `npx`, args начинаются с `-y` и точной версии, без `-c`/`--call`/`-p`/`--package`/`--registry`/`--userconfig`/`--prefix`, без `cmd` и `/c`, без env `NODE_OPTIONS` и `NPM_CONFIG_*`. Одиночная ссылка `${ИМЯ}` у секретного env-ключа допустима. Сейчас allowlist пуст: бандл без серверов и без секретов.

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

Карта плагина сейчас без серверов, версии пакета в ней нет. Локальный запасной stdio в этом файле закреплён как `@upstash/context7-mcp@4.9.4` (снято 5 декабря 2026 с dist-tag `latest`). Константа `CONTEXT7_VERSION` в `tests/cursor-plugin/mcp.test.js` совпадает с этим запасным вариантом, не с бандлом.

```bash
npm view @upstash/context7-mcp version
```

В запасной stdio-блок пишется точная версия, не `canary` и не `@latest`. Затем `node scripts/cursor-plugin/build.js`, если менялась карта.

Версия опционального `chrome-devtools` в блоке выше — `chrome-devtools-mcp@1.15.0` (`npm view chrome-devtools-mcp version` на 5 декабря 2026 дал `1.15.0`). В карту плагина и в `MCP_ALLOWLIST` она не пишется.
