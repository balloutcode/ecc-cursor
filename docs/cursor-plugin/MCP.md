# MCP в плагине ecc-cursor

Бандл плагина запускает два MCP-сервера: `chrome-devtools` и `context7`. Оба без ключей. Источник сборки — `cursor-plugin/maps/mcp-servers.json`. `scripts/cursor-plugin/build.js` копирует в `mcp.json` только имена из `MCP_ALLOWLIST` (`scripts/lib/cursor-plugin/mcp.js`): поля `command`, `args`, `env`. Корневой `.mcp.json` и каталог `mcp-configs/` сборщик не читает.

В Cursor серверы плагина видны с префиксом плагина: `plugin-ecc-cursor-chrome-devtools` и `plugin-ecc-cursor-context7`.

## Что включено и почему

| Сервер | Пакет | Зачем в бандле |
| --- | --- | --- |
| `chrome-devtools` | `chrome-devtools-mcp@1.15.0` | Живая сессия Chrome DevTools: консоль, сеть, отладка. Ключ не нужен. Это единственный коннектор по умолчанию в политике ECC. |
| `context7` | `@upstash/context7-mcp@4.9.4` | Агент `ecc-docs-lookup` вызывает инструменты `resolve-library-id` и `query-docs` сервера context7. Публичный пакет стартует без ключа. |

Версии сняты 5 декабря 2026 с dist-tag `latest` (`npm view chrome-devtools-mcp version` → `1.15.0`, `npm view @upstash/context7-mcp version` → `4.9.4`). В бандле нет плавающего тега `@latest`: `npx` не ходит в registry за метаданными «какой пакет сейчас latest», если точная версия уже есть в кэше.

У context7 ключ Upstash повышает лимит запросов. В бандл он не кладётся. Нужен больший лимит — добавьте свой сервер в проектный `.cursor/mcp.json` и передайте ключ через `${env:CONTEXT7_API_KEY}`.

В апстрим-политике ECC (`docs/MCP-CONNECTOR-POLICY.md`) context7 не входит в набор по умолчанию для установки Claude: там его заменяет скилл `documentation-lookup`. В плагине Cursor сервер оставлен, потому что текст агента `ecc-docs-lookup` ссылается на MCP-инструменты context7.

### Почему chrome-devtools больше не должен зависать на «Connected, 0 tools»

В окне агентов тот же сервер показывал «Connected, 0 tools» примерно через пять секунд после старта, а в редакторе уже прогретый процесс отдавал 30 tools. Старт упирался в сеть: `npx` проверял registry, а сам сервер делал update check.

В бандле это отключено:

- точная версия `chrome-devtools-mcp@1.15.0` вместо плавающего тега;
- `CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1` — сервер не опрашивает npm на тему новой версии (так описано в README пакета);
- `--no-usage-statistics` — без отправки статистики использования;
- `--no-performance-crux` — без запроса полевых данных CrUX при старте performance-инструментов.

Первый запуск всё равно скачает пакет, если его нет в кэше npm. Следующие старты идут из кэша.

## Windows: `cmd /c` — осознанное ограничение

Оба сервера в бандле запускаются так:

```json
{
  "command": "cmd",
  "args": ["/c", "npx", "-y", "<package>@<version>"]
}
```

Это форма только для Windows. Cursor стартует stdio-сервер через CreateProcess. Команда `npx` на Windows — это `npx.cmd`, и CreateProcess не раскрывает её через `PATHEXT`. Оболочка `cmd /c` находит `npx.cmd` и передаёт ей аргументы.

На macOS и Linux бинарника `cmd` нет, эти две записи плагина не стартуют. Там тот же пакет задаётся в проектном `.cursor/mcp.json` с `"command": "npx"` и теми же аргументами без `"/c"`. Запись проекта — отдельный сервер, она не подменяет `plugin-ecc-cursor-*`.

Плавающий тег и ключи в эту форму не добавляются: версия закреплена, секретов в бандле нет.

## Опциональные серверы

Остальной каталог живёт в апстриме: `mcp-configs/mcp-servers.json`. Сборщик плагина его не копирует. Туда относятся github, exa-web-search, firecrawl, supabase, playwright, memory, sequential-thinking и остальные записи файла. В бандл они не входят: у части есть ключи и плейсхолдеры `YOUR_*`, у части — большие списки инструментов, которые грузятся в каждый сеанс.

Держите включёнными меньше 10 серверов. Схемы инструментов каждого сервера попадают в контекст, даже если сервер простаивает. Два сервера плагина уже считаются. Лишние выключаются переключателем в Customize, без удаления конфигурации.

### Через `.cursor/mcp.json` проекта

Файл проекта — основной путь. Секрет остаётся в окружении, в репозиторий пишется только ссылка `${env:ИМЯ}`. Cursor подставляет `${env:NAME}`, `${userHome}`, `${workspaceFolder}` в `command`, `args`, `env`, `url` и `headers`.

Пример для Windows, GitHub из апстрим-каталога. Значение `GITHUB_PERSONAL_ACCESS_TOKEN` задаётся в окружении пользователя, не в файле:

```json
{
  "mcpServers": {
    "github": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "${env:GITHUB_PERSONAL_ACCESS_TOKEN}"
      }
    }
  }
}
```

На macOS и Linux уберите `cmd` и `"/c"`: `"command": "npx"`, `"args": ["-y", "@modelcontextprotocol/server-github"]`.

Тот же приём для остальных записей каталога: скопируйте `command` / `args` / `env`, замените каждый `YOUR_*` на `${env:ИМЯ}` или уберите запись, если сервер вам не нужен. Литерал ключа в файл не кладите.

Политика ECC по части этих серверов (см. `docs/MCP-CONNECTOR-POLICY.md`): `github` чаще закрывается CLI `gh` и скиллом `github-ops`; `playwright` — CLI `@playwright/cli`, а интерактивная отладка браузера уже есть у `chrome-devtools`; `memory` перекрывается памятью Cursor; `sequential-thinking` перекрывается обычным рассуждением модели. Это не запрет, а причина не включать их заранее.

### Через variables манифеста

Так сервер едет внутри плагина, а значение задаёт администратор в Dashboard → Plugins → Configure. В репозитории остаётся плейсхолдер `${ИМЯ}` (это не `${env:ИМЯ}`). Имя объявляется JSON Schema в `variables.properties` файла `.cursor-plugin/plugin.json`. `validate.js` (`validateMcp`) падает, если `mcp.json` ссылается на имя вне этой схемы. `${CURSOR_PLUGIN_ROOT}` и `${CLAUDE_PLUGIN_ROOT}` встроенные, их объявлять не нужно.

```json
{
  "variables": {
    "type": "object",
    "properties": {
      "GITHUB_PERSONAL_ACCESS_TOKEN": {
        "type": "string",
        "description": "GitHub personal access token for the github MCP server"
      }
    },
    "required": ["GITHUB_PERSONAL_ACCESS_TOKEN"]
  }
}
```

```json
"env": {
  "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_PERSONAL_ACCESS_TOKEN}"
}
```

Сборщик перезаписывает `mcp.json` из `cursor-plugin/maps/mcp-servers.json`. Ручная правка уже собранного файла не сохраняется. Чтобы плейсхолдер попал в бандл, его кладут в карту плагина и в `MCP_ALLOWLIST`. Сборщик отклоняет `YOUR_*`, плавающий `@latest`, флаги вида `--api-key` и `--access-token`, и буквальное значение у env-ключа, похожего на секрет (`API_KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `KEY`, `PAT`). Аргумент сразу после `npx -y` обязан быть пакетом с точной версией (`имя@x.y.z` или `@scope/имя@x.y.z`). Одиночная ссылка `${ИМЯ}` у секретного env-ключа допустима. В текущем allowlist таких ключей нет: бандл остаётся без секретов.

Для одного проекта этот путь не нужен. Хватает `.cursor/mcp.json`.

## Кому из каталога нужен ключ

Имена и плейсхолдеры — как в `mcp-configs/mcp-servers.json`.

| Сервер | Секрет | Что делает |
| --- | --- | --- |
| `github` | `GITHUB_PERSONAL_ACCESS_TOKEN` (`YOUR_GITHUB_PAT_HERE`) | PR, issues, репозитории |
| `exa-web-search` | `EXA_API_KEY` (`YOUR_EXA_API_KEY_HERE`) | Веб-поиск через Exa |
| `firecrawl` | `FIRECRAWL_API_KEY` (`YOUR_FIRECRAWL_KEY_HERE`) | Скрапинг и обход сайтов |
| `supabase` | В аргументах `--project-ref=YOUR_PROJECT_REF`. Пакет `@supabase/mcp-server-supabase` дополнительно требует personal access token (`--access-token`) | Операции с проектом Supabase |
| `playwright` | Нет в каталоге | Браузер через Playwright. Схемы тяжёлые; отладку страницы уже закрывает `chrome-devtools` |
| `memory` | Нет в каталоге | Граф памяти между сеансами. У Cursor есть своя память |
| `sequential-thinking` | Нет в каталоге | Пошаговое рассуждение отдельным сервером |

У остальных записей каталога (jira, cloudflare, vercel, fal-ai, confluence и другие) то же правило: смотрите, есть ли в блоке `YOUR_*`, `env` с ключом или заголовок `Authorization`. Такой сервер подключается точечно, в проектном файле, и не добавляется в allowlist плагина.

## Как сменить закреплённую версию

```bash
npm view chrome-devtools-mcp version
npm view @upstash/context7-mcp version
```

В карту пишется точная версия с dist-tag `latest`, не `canary` и не `@latest`. Константы `CHROME_VERSION` и `CONTEXT7_VERSION` в `tests/cursor-plugin/mcp.test.js` должны совпасть с картой. Затем `node scripts/cursor-plugin/build.js`.
