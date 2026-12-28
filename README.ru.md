<p align="center"><img src="assets/banner.svg" width="100%" alt="Road-map Journal + Atlas"></p>

# Road-map Journal + Atlas

<p align="center">
  <a href="https://github.com/Lujker/road-map-journal/actions/workflows/ci.yml"><img src="https://github.com/Lujker/road-map-journal/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI в main"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="Лицензия MIT"></a>
</p>

<p align="center"><a href="README.md">English</a> · <strong>Русский</strong> · <a href="https://lujker.github.io/road-map-journal/">Сайт</a> · <a href="https://github.com/Lujker/road-map-journal/blob/p6.21-atlas/examples/observe/README.md">Руководство Atlas</a> · <a href="https://github.com/Lujker/road-map-journal/issues">Issues</a> · <a href="https://web.tribute.tg/d/WsB">♥ Tribute</a></p>

**Спросите агента «Где мы остановились?»** Road-map Journal хранит план, решения и результаты проверок рядом с задачами. Следующая сессия может продолжить работу, даже если у неё нет предыдущей переписки.

| Компонент | Когда пригодится |
| --- | --- |
| [Навык RMJ](skills/road-map-journal/SKILL.md) | У вас уже есть план. Агент читает и обновляет его в принятом формате. |
| [roadctl](docs/roadctl.md) | Нужна доска в Git, очередь заданий или проверка рутин по расписанию. |
| [Atlas](https://github.com/Lujker/road-map-journal/tree/p6.21-atlas) | Вы выбираете роль помощника, подключаете проекты и задаёте часы работы. |
| [Social MCP Hub](https://github.com/Lujker/social-mcp-hub-public) | Вы хотите подключить мессенджеры через локальный шлюз с отдельными правами для агентов. |

> Atlas доступен для предварительной проверки в ветке `p6.21-atlas`. Начать можно с одного навыка. Перед запуском по расписанию проверьте права исполнителя и [план проекта](ROADMAP.md).

## Быстрый старт

### Skill и необязательный roadctl

Установите skill из основной ветки и спросите агента: «Что дальше по плану?»

```sh
npx skills add Lujker/road-map-journal --skill road-map-journal
```

Для необязательного помощника `roadctl` клонируйте основную ветку и установите его из рабочей копии:

```sh
git clone https://github.com/Lujker/road-map-journal.git
cd road-map-journal
node scripts/update-installed.mjs --roadctl --apply
export PATH="$HOME/.local/bin:$PATH"
export ROADCTL_AS='codex@my-machine'  # укажите своё имя из реестра
roadctl doctor
```

При необходимости добавьте `~/.local/bin` в `PATH`. Расположение доски, реестр, хуки, ежедневная работа и обновление описаны в [руководстве по настройке](skills/road-map-journal/references/setup.md). Skill работает без помощника и хуков.

### Начать с одной доски в этой ветке

Для пробы достаточно `./atlas try`. Вы увидите, какие запросы дают быстрый ответ, требуют одного действия или запускают длительную работу. Передайте свою фразу в кавычках вместо примеров. Команда не выполняет запрос и не вызывает модель. Команда `./atlas clients` ищет программы без запуска и показывает способы подключения.

В Linux или WSL с Node 24+ запустите `./atlas` в каталоге ветки `p7.2-managed`. Выберите **0** для установки только `roadctl`. Если уже работаете с агентом, можно открыть ему чтение карточек одного проекта без роли и расписания.

1. Выполните `./atlas tools`. Проверьте план и примените его командой `./atlas tools --apply`.
2. Выполните `./atlas mcp --root ~/projects/demo` с путём к вашему проекту с доской. Для установки добавьте `--apply`. Понадобятся npm и доступ к реестру.
3. Проверьте `./atlas doctor`. Выполните `./atlas connect codex` или выберите `claude`, `openclaw`, `hermes` либо `dsh`. Изменения вносятся только с `--apply`. Для другого клиента `./atlas connect mcp` напечатает настройки.
4. В новой сессии попросите агента прочитать знакомую карточку по номеру. [Подробности и отмена подключения](examples/observe/README.md#register-one-client).

### Проверить сайт без доски или бота

На Linux x64 или в WSL с Node.js 24+ попробуйте `./atlas browser search "Playwright locators"`. Фразу получит Parallel. Для поиска по Википедии или GitHub укажите последним аргументом `wiki` или `github`. Не вводите личные данные.

Для работы со страницами установите необязательный модуль командой `./atlas browser install` (около 130 МБ). Проверьте `./atlas browser doctor` и откройте `./atlas browser open https://demo.playwright.dev/todomvc/`. [Инструкция для бота и клиентов MCP](examples/observe/README.md#browser-for-a-foreground-owner-or-an-mcp-client) описывает временный профиль, разрешения, проверку формы и завершение сеанса.

Для проверки существующего TOML у Codex Atlas ищет в PATH Python 3.11+ или использует tomli с Python 3.10. Для YAML нужен PyYAML. Проверка ничего не скачивает.

Команда `./atlas clients` показывает найденные программы и записи Atlas. Чтобы отключить один модуль, оставив остальные, сначала добавьте к его команде `--undo`. Проверьте имя и путь. Для подтверждения добавьте `--apply`. Для скриптов есть `--json`. Если во время сохранения пропала связь, повторите ту же команду. Если настройки менялись извне, проверьте их перед повторной записью.

Для агента запустите `./atlas browser install --mcp`, затем `./atlas connect codex browser`. Подставьте имя из `./atlas clients`. Посмотрите, какие файлы изменятся, и добавьте `--apply` только для подключения. Удалить запись можно командой `./atlas connect codex browser --undo --apply`. Для другого клиента `./atlas connect mcp browser` выводит JSON. Для браузера не нужны доска, роли и расписание.

### Попробовать Atlas (предварительная ветка)

Для Linux или WSL с Node 24+:

```sh
git clone --branch p6.21-atlas https://github.com/Lujker/road-map-journal.git road-map-journal-atlas
cd road-map-journal-atlas
./atlas
```

Мастер настройки работает на русском языке. Для настройки через агента используйте `./atlas --discover`, для проверки установки — `./atlas doctor`. В [руководстве Atlas](https://github.com/Lujker/road-map-journal/blob/p6.21-atlas/examples/observe/README.md#first-setup) описаны профили, подключения клиентов, резервные копии и необязательные интеграции. Перед применением просматривайте предлагаемые изменения; доступ к проектам и подключения остаются под контролем владельца. Hub устанавливается отдельно. Стандартный профиль чтения видит все чаты выбранного аккаунта.

## Что он делает

- Находит существующую дорожную карту и следует соглашениям проекта, а не заменяет их.
- Держит текущее состояние и следующие шаги краткими; решения и свидетельства при необходимости записывает отдельно.
- Возобновляет работу по реальному состоянию проекта и различает реализованное, проверенное и принятое.
- Поддерживает начало, принятие (adopt), возобновление и обновление плана, а также вопросы о состоянии только на чтение.
- Использует язык, уже принятый в проекте, а для нового плана договаривается с пользователем.

Skill — это набор инструкций, а не трекер задач и не гарантия того, что агент выполнит каждое правило. Результат зависит от модели, среды запуска, прав и инструкций проекта. Он не добавляет сервисов, хуков, заданий по расписанию и исполняемых помощников. Необязательный скрипт обслуживания лежит в `scripts/` вне папки skill и вместе с ним не устанавливается.

## Как это работает

Верх схемы — это сам skill: сессия агента читает и записывает план. Всё ниже — необязательные доска и помощник `roadctl` для работы без присмотра, построенные по циклу always-on агента: сон, пробуждение по таймеру, решение без модели, один ограниченный запуск, запись результата, отчёт владельцу.

```mermaid
flowchart LR
  owner(["👤 Owner"])
  board[("📋 Board in git<br/>plan · cards · routines")]
  timer(["⏰ Timer"])
  tick{"roadctl tick<br/>work to do?<br/>limits OK?"}
  sleep(["💤 Sleep<br/>no tokens spent"])
  run["🤖 One bounded agent run<br/>routine · orchestrator · task"]
  digest["✉️ Short digest<br/>problems · questions · daily"]

  owner -- "plans, approves<br/>(agent session + skill)" --> board
  timer --> tick
  board -.-> tick
  tick -- no --> sleep
  tick -- yes --> run
  run -- "results, evidence" --> board
  board --> digest
  digest --> owner

  classDef person fill:#fde68a,stroke:#b45309,color:#1f2937
  classDef store fill:#bfdbfe,stroke:#1d4ed8,color:#1f2937
  classDef step fill:#ddd6fe,stroke:#6d28d9,color:#1f2937
  classDef rest fill:#e5e7eb,stroke:#6b7280,color:#1f2937
  class owner person
  class board store
  class timer,tick,run,digest step
  class sleep rest
```

Устройство работы без присмотра сверено и доработано по статье Anthropic [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) (13.11.2026); в [docs/always-on-model.ru.md](docs/always-on-model.ru.md) — какие её примитивы у нас чему соответствуют и что мы сознательно делаем иначе.

## Использование

Попросите агента, например:

- «Прими существующий план проекта и не меняй нашу структуру.»
- «Что дальше по дорожной карте?»
- «Продолжай разработку по согласованному пункту, но не начинай другой.»
- «Запиши решение и обнови, что осталось.»
- «Сверь статус этого пункта с кодом и имеющимися свидетельствами.»
- “What is next on the roadmap?”
- “Continue the agreed item, but don't start another one.”

При начале нового плана skill обсуждает желаемый способ работы и задаёт вопросы по тому, что нельзя вывести самому. Составление, ревью и улучшение плана, трека или правил автономной работы идут интервью в духе «grilling», которое заранее выявляет риски и противоречия: skill использует `grilling` из [mattpocock/skills](https://github.com/mattpocock/skills) (команды владельца `/grill-me` или `/grill-with-docs` вместе с `domain-modeling`, если план надо сверить с кодом), предлагает установить их, если их нет (`npx skills@latest add mattpocock/skills -g --skill grilling --skill grill-me`), а при отказе проводит такой же опрос сам. Без разрешения необязательный skill не устанавливается. Обычный вопрос только на чтение не должен запускать опрос или создавать файлы.

Синтетические примеры на русском и английском с ожидаемым поведением — в [examples/](examples/README.md). Это предлагаемые проверки, а не результаты прогонов.

## Установка

```sh
npx skills add Lujker/road-map-journal --skill road-map-journal
```

Перед установкой просмотрите исходники и выберите нужного агента и область установки. Неинтерактивная установка в область проекта с `--agent claude-code --yes --copy` проверена в WSL. Отдельно проверены обнаружение skill и явный вызов в пользовательской области на выбранных установках Claude Code и Codex; это не доказывает автоматическую активацию и совместимость на любой среде.

Для ручной установки скопируйте **всю** папку `skills/road-map-journal/` вместе с `references/` в каталог skill, указанный в документации вашего агента. Одно лишь наличие файлов не доказывает, что агент их обнаружит и будет им следовать.

Необязательный формат доски с карточками и помощник для крупных проектов описаны в [docs/board-spec.md](docs/board-spec.md), [docs/roadctl.md](docs/roadctl.md) и [docs/pointer-templates.md](docs/pointer-templates.md) (на английском); для работы со skill они не нужны.

**Обновление** — ручное действие на каждой среде; переустановка может перезаписать локальные правки. Подробности и необязательный скрипт обновления — в [docs/updating.md](docs/updating.md) (на английском).

## Состав

```text
skills/road-map-journal/
├── SKILL.md
└── references/
    ├── autonomy.md
    ├── board.md
    ├── executors.md
    ├── handoff.md
    ├── long-running.md
    ├── multi-repo-sync.md
    ├── routines.md
    ├── scenarios.md
    ├── setup.md
    └── templates.md
```

Исходный skill не привязан к модели. У конкретного агента могут быть свои правила обнаружения skill и свои инструменты. Инструкции проекта и пользователя важнее настроек skill по умолчанию.

## Развитие и ограничения

План — в [ROADMAP.md](ROADMAP.md), релизы — в [CHANGELOG.md](CHANGELOG.md), предлагаемые поведенческие проверки — в [evals/scenarios.md](evals/scenarios.md). Эти сценарии не являются результатами. Превосходство над альтернативами и совместимость между агентами не заявляются без сопоставимых прогонов.

Происхождение материалов репозитория описано в [PROVENANCE.md](PROVENANCE.md). Замечания и вклад приветствуются. Не включайте в отчёты закрытые планы проектов, токены, данные клиентов и стенограммы сессий. Публичный черновик распространяется по [лицензии MIT](LICENSE). Не копируйте существенный сторонний материал без совместимого разрешения и указания авторства.
