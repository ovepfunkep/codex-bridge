# Codex Bridge 1.7.0-rc.56

## RC56: MCP contracts

`prepare_patch` and `run_check_profile` now publish explicit object input schemas, including nested fields and descriptions of each supported argument variant. Strict branch-specific validation, authorization, input limits and hash checks remain intact. Invalid requests identify the failing field. The contract test exercises workspace creation, patch preparation and application, checks and integration.

При чтении разрешённого исходника код `FILE_NOT_FOUND` означает, что файл отсутствует в проекте или выбранной ревизии workspace.

При захвате изолированного checkpoint Bridge пропускает каталоги `.npm-cache` и `.npm-*-cache`, содержащие только проверенные журналы npm и пустой маркер проверки обновлений. Незнакомые файлы в таком каталоге оставляют снимок неполным. Правила чтения, записи и передачи через MCP продолжают действовать.

Каждая изменяющая задача и каждое её продолжение получают собственный каталог `task-scratch` в локальном состоянии Bridge. Внутри песочницы он назначен для временных файлов и стандартных кешей npm, pip, uv, Python и pytest. Bridge выдаёт доступ к каталогу только текущей задаче и хранит его отдельно от рабочего дерева и checkpoint. Для инструментов, которые задают собственные пути вывода, используйте `TEMP` или `XDG_CACHE_HOME`. Неизвестные защищённые файлы в рабочем дереве по-прежнему помечаются как пропуски.

ChatGPT обращается к существующему Codex Bridge Tunnel, а туннель передаёт MCP-запросы локальному серверу через stdin/stdout. Этот же сервер можно запустить как личный плагин в локальном чате Work. Bridge возвращает ID сразу, поэтому ChatGPT может проверять ход задачи отдельными вызовами.

Bridge выполняет ходы через установленный `codex exec --json` с `--ignore-user-config` и `--ignore-rules`. Так правила Desktop, разрешающие отдельные команды вне песочницы, не переходят к онлайн-задачам. App Server используется отдельно для чтения метаданных и создания развилки без запуска хода. Задачи ограничены рабочей копией, а Bridge проверяет события и завершает процессы при отмене. Пакет `@openai/codex-sdk` не используется. Bridge обращается к официальному CLI и App Server напрямую.



## RC49 owner-enabled Bridge maintenance

The Windows tools `request_bridge_maintenance` and `get_bridge_maintenance_status` queue and inspect one exact bundle upgrade. The trusted owner-local tunnel manager applies a queued request from an interactive terminal. The target is the manager's existing `plugins/codex-bridge/dist/index.mjs`, with the native addon pinned to its installed bytes.

1. Use the existing owner-registered `codex-bridge` Windows recipes to run `bridge-build`, `bridge-tests-core` and `bridge-tests` in isolation on the same reviewed HEAD and workspace revision. Review the successful results, matching `checkedSourceHash`, and the retained build artifact `build-checks/<buildRunId>/artifacts/codex-bridge.mjs` in the Bridge state directory. Keep the artifact until maintenance has finished.
2. From the owner account, create physical directories `candidate`, `requests` and `results` under `$env:USERPROFILE\.codex-bridge-maintenance`. Keep the inbox outside every project's grants. The owner writes `candidate/candidate.json` and `approval.json`. The Bridge process needs read access to these files and `results`, and write access to `requests`. Where the executor and worker use distinct principals, grant writes to `candidate`, `approval.json`, `results` and the trusted manager only to the owner. The normal isolated project executors need no access to the inbox.
3. Use the RC47 candidate receipt format below. Pin the exact registered artifact bytes as `bundleSha256`. Use the source snapshot digest from the independently reviewed RC47 source preparation as `sourceSha256`. The build checks use a separate registered input digest, `checkedSourceHash`, which the owner records alongside that source pin. Hash the current installed bundle and native addon in the owner environment and review the candidate version. Save both records as UTF-8. Obtain each file's exact lowercase SHA-256 with `(Get-FileHash -LiteralPath <file> -Algorithm SHA256).Hash.ToLowerInvariant()`.

```json
{
  "format": "codex-bridge-bundle-candidate-v1",
  "bridgeVersion": "<approved version>",
  "sourceSha256": "<reviewed RC47 source snapshot digest>",
  "bundleSha256": "<registered artifact digest>",
  "baseBundleSha256": "<installed bundle digest>",
  "addonSha256": "<installed native addon digest>"
}
```

```json
{
  "buildRunId": "<bridge-build run UUID>",
  "coreRunId": "<bridge-tests-core run UUID>",
  "regressionRunId": "<bridge-tests run UUID>",
  "bridgeVersion": "<approved version>",
  "receiptSha256": "<candidate.json digest>",
  "sourceSha256": "<same reviewed source snapshot digest>",
  "checkedSourceHash": "<matching registered input digest>"
}
```

4. Record the `approval.json` digest independently in the owner terminal. Call `request_bridge_maintenance` with the exact `buildRunId`, `receiptSha256` and `bridgeVersion`. The returned `requestId` must equal that independently recorded approval digest. Repeated calls return the same request and its current status.
5. Use the independently reviewed RC49 manager in the existing owner-local launcher directory. When Bridge is idle, stop the managed tunnel through that manager and close any direct session. Use the same Bridge state root as the launcher. Pass the independently recorded digest as `$approvedId`.

```powershell
& $trustedManager -Action Stop
& $trustedManager -Action ApplyMaintenanceRequest -RequestId $approvedId -OwnerApproved -StartAfter
```

The executor checks activity and evidence again after the tunnel stops. It keeps the receipt-pinned backup, runs the existing bounded bundle version probe, and optionally waits for a fresh tunnel-ready signal. A failed bundle probe attempts rollback while idle. If readiness times out or the owner process is interrupted, inspect the manager and the request outcome before proceeding. The owner can restore the pinned backup with the same trusted manager while the tunnel is stopped.

```powershell
& $trustedManager -Action RollbackMaintenanceRequest -RequestId $approvedId -ReceiptSha256 $reviewedReceiptSha256 -OwnerApproved -StartAfter
```

Keep the candidate receipt and its independently recorded digest through the rollback window. Removing `approval.json` disables new requests and queued activation. The RC47 `RollbackCandidate` action also works from the owner terminal with its separately pinned candidate receipt. After reconnect, `get_bridge_maintenance_status` takes only `requestId`. It reads `pending`, `starting`, `activated`, `rolled_back`, `review_required` or `unknown`, with owner-recorded health when available. `starting` after an interrupted owner run requires local review. A consumed request stays consumed.

RC49 source acceptance calls for the exact registered checks and a disposable owner-runner rehearsal before enabling the inbox. On that runner, verify the reopened MCP version and run a no-model preflight as separate acceptance checks.

## Native C/C++ · 1.7.0-rc.45

RC48 adds the isolated, owner-registered FableShot `cam05-windows-x64` and `cam05-android-arm64` checks. Both run from an exact reviewed checkout and prepared offline toolchain. [Registration and acceptance](checks/bridge-release-source.md#rc48-fableshot-cam-05)

Bridge treats C/C++ implementations and headers (`.c`, `.h`, `.cpp`, `.hpp`, `.cc`, `.cxx`, `.hh`), CMake files (`.cmake`, `CMakeLists.txt`), and `SHA256SUMS` as project text. Existing scope, size, encoding, content screening, and approval rules apply. New files can enter Freedom Mode patches and checkpoints without per-file registration. For build snapshots, use the existing explicit inputs or a registered dynamic source root. An existing check must still define the command it executes.

Use the owner-local project key `readOnlyRoots` to protect whole directories across Direct Mode, workspace edits, integration, Git actions and structural operations. It does not grant read access. When a protected subtree lies under a Direct Mode write root, the ancestors stay read-only and existing eligible siblings receive write access. Put new work under a writable sibling or create new paths using an isolated workspace. A project may choose to register separate development roots.

FableShot should list `vision-lab/reference/cam05/1.0.0` under `readOnlyRoots`. Keep the reference bytes and checksum manifest intact. This setting must be prepared and deployed with the new bundle since older Bridge releases reject this field.


## Direct Mode

`read_local_experiment_artifact` открывает локальные отчёты JSON и оверлеи PNG, которые владелец перечислил по точным относительным путям в `mcpArtifactFiles` проекта. Файлы должны находиться внутри разрешённого корня Direct Mode. Файловые запреты проекта продолжают действовать. JSON возвращается страницами с SHA-256 исходника. Для следующей страницы передайте `nextOffset` как `offset` и SHA-256 как `expectedSha256`. PNG возвращается нативным блоком MCP image, без комментариев и EXIF. Лимит исходного файла составляет 4 МиБ. Зарегистрировать файл через MCP нельзя.

`inspect_direct_development` проверяет только запрошенные пути и их родительские каталоги. Успешный ответ содержит `requestId`. Локальный `tool-requests.ndjson` фиксирует начало и завершение проверки. Полный обход для формирования правил MXC выполняется отдельно, при запуске задачи.

Для безопасного повтора `start_task` с `executionMode: "direct"` передайте UUID в `idempotencyKey` и повторяйте те же аргументы с тем же ключом. Bridge сохраняет связь ключа и задачи до запуска. Повтор возвращает или запускает ту же задачу в зависимости от её состояния. Для новой задачи используйте новый ключ. Если уже получен `taskId`, можно повторить запрос только с ним. Ошибки Bridge содержат код, этап, `requestId` и ID задачи, если запись уже создана. Локальный журнал `tool-errors.ndjson` сохраняет эти поля без промптов и содержимого файлов.

Существующие проекты и сохранённые задачи продолжают пользоваться Isolated Mode. Чтобы разрешить Direct Mode, владелец добавляет отдельную политику проекта. Для прямой записи нужны `trustedDeveloper`, разрешения на создание и удаление, зарегистрированная Git-ветка и отдельные каталоги записи. Пример структуры для нового синтетического проекта:

```json
{
  "directDevelopment": {
    "readOnly": true,
    "files": ["README.md"],
    "readRoots": ["docs"],
    "writeRoots": ["src"],
    "runtimeRoots": ["C:/tools/python312", "C:/tools/project-venv"],
    "executableDirectories": ["C:/tools/project-venv/Scripts"]
  }
}
```

`ask_codex` и `start_task` принимают `executionMode: "direct"`. В этом режиме CWD указывает на живой Git-каталог, а MXC выдаёт настроенные владельцем права на каталоги. Перед ходом Bridge хеширует индекс и сохраняет доступные исходные версии файлов из областей записи. `send_feedback` наследует профиль и режим, повторно читает актуальные файлы и останавливается при смене HEAD или ветки. `inspect_direct_development` показывает области доступа, состояние блокировки и диагностику файлов. Сеть и Docker API выключены в Direct Mode.

Один реальный каталог может иметь одного писателя Bridge. Если каталог занят, повторите `start_task` с полученным ID очереди после завершения активной задачи. Подтверждённая отмена освобождает каталог. При аварии с неподтверждённой остановкой Bridge сохраняет блокировку. После локальной проверки остановки всех дочерних процессов владелец может освободить её через `release-interrupted-direct-project <task-id> --confirmed-workers-stopped` в терминале после завершения процесса, владевшего блокировкой.

`get_diff` для Direct Mode показывает изменения, наблюдавшиеся между исходным и итоговым состояниями областей записи. Параллельные ручные правки внутри этих областей могут попасть в diff. `recover_direct_task` сначала возвращает превью, а применение принимает точный checksum. Восстановление сверяет исходную политику, актуальные SHA-256 файлов, Git HEAD и индекс. Если применение прервано после начала записи, блокировка остаётся для локальной проверки. Не используйте Direct Mode одновременно с ручным редактированием тех же файлов.

Корни Direct Mode выдают Codex доступ к обычным файлам любого формата, в том числе к скрытым каталогам, окружениям и бинарным артефактам. `runtimeRoots` предоставляют чтение установленных зависимостей, а `executableDirectories` задают пути поиска инструментов. `excludedPaths` задаёт явный запрет MXC, `readOnlyPaths` защищает выбранные входы от записи. Границы проекта, защищённые имена, ссылки и найденные в небольших текстовых файлах учётные данные проверяются отдельно от checkpoint. Храните секреты за границей выданных каталогов. Доступ MCP к содержимому продолжает подчиняться отдельной файловой политике.

Checkpoint сохраняет разрешённые текстовые изменения. Для бинарных, скрытых и других файлов, которые Bridge не умеет автоматически восстановить, он сравнивает SHA-256 и показывает изменившиеся пути и хеши, когда они доступны. Неполный checkpoint содержит доступную часть и блокирует автоматическое восстановление. Бюджет на один обход снимка составляет 20 000 записей, до 512 МиБ для хеширования и отдельный проектный лимит для текста. Эти лимиты относятся к снимку. Для прямого доступа действуют правила MXC.

`run_project_checks` с `executionMode: "direct"` использует зарегистрированные рецепты Windows App Server `typecheck` и `unit-tests`, установленные зависимости и текущую ревизию. Код исполняется с доступом только для чтения. TypeScript получает список проверенных файлов из манифеста без обхода родительского каталога наугад. Артефактные сборки, Playwright и штатное ревью остаются в Isolated Mode.


## Восстановление завершённой задачи · 1.7.0-rc.27

Для захвата синтетического JSON из каталога `fixtures` владелец добавляет точный путь файла в `files` проекта. Это разрешает обход до зарегистрированного файла. Остальные файлы каталога подчиняются обычной политике, а защита секретов продолжает действовать. Импорт и продолжение различают неполный снимок, несовпадение контрольной суммы и отсутствие обязательной суммы.

Снимок Freedom Mode включает новые разрешённые текстовые файлы, созданные агентом в изолированном каталоге, включая новые деревья вне первоначального списка. `get_task_status.integrationReady` показывает готовность снимка для импорта, а `completed` означает завершение модельного хода. `get_task_checkpoint_omissions` показывает путь, причину и доступное действие для восстановления. У старых неполных снимков детали могут отсутствовать.

Чтобы повторно захватить сохранённую рабочую копию завершённой задачи, запустите локально:

```powershell
node ./plugins/codex-bridge/dist/index.mjs recover-task-checkpoint <task-id> <неполный-checkpoint-sha256>
```

Команда проверяет текущую политику, завершение задачи, отсутствие более поздних владельцев рабочей копии и совпадение всех уже известных до- и послеснимков. Полный результат получает новый номер и checksum. Импорт через `prepare_codex_import` проверяет SHA-256 исходных файлов и ревизию целевого workspace. Применение остаётся отдельной операцией.

## Freedom Mode · 1.7.0-rc.26

Владелец включает режим для конкретного проекта через `"freedomMode": {}` в локальном `projects.json`. Режим использует существующие правила рабочего каталога, профилей, подписания, защищённых CI-файлов, секретов, разрешений на создание и удаление. `get_bridge_limits` показывает основные действующие лимиты, их источник и возможность настройки.

- `create_workspace` и изолированные агентные задачи принимают `scope: "project"` или смешанный список существующих каталогов и файлов, например `["web", "docs/design/vision-lab.md"]`. Каталоги раскрываются через Git, включая неигнорируемые новые файлы. Точечный путь включает только выбранный файл. Для него действуют те же правила доступа и проверки содержимого, что и для `files`. Если явно выбранный путь отсутствует или небезопасен, Bridge возвращает диагностику на этапе `scope_resolution`. Пропущенные при раскрытии каталогов пути отмечены в ответе `create_workspace`. Через `get_workspace_info` можно листать файлы по `nextFileOffset`. Для создания обычного текстового файла `prepare_patch` принимает путь, которого ещё нет в снимке и в проекте.
- `start_task` использует либо `scope`, либо все выбранные файлы существующего `engineering` workspace, если `files` опущено. `promptFile` читает утверждённое ТЗ из разрешённого пути и сохраняет содержимое в записи задачи. Используйте checkpoints и `prepare_codex_import` для переноса сохранённых изменений. Границы исходного проекта при этом проверяются повторно.
- В Trusted Developer checkpoint изолированной задачи сохраняет разрешённые бинарные ресурсы отдельно от текста. `read_task_file` возвращает Base64 по страницам с байтовым смещением. После импорта `get_workspace_diff` возвращает общий checksum для текста и ресурсов. `apply_workspace_to_project` проверяет этот checksum, HEAD и исходные хеши всех путей. Прерывание оставляет журнал для восстановления. Текстовый экспорт смешанного workspace недоступен. Полную копию можно материализовать командой `materialize-workspace`.
- Локальный владелец может выполнить `node plugins/codex-bridge/dist/index.mjs approve-task-input fableshot "C:/path/to/capture.jpg"` и передать возвращённый UUID в `inputIds` для `preflight_task` и `start_task`. Bridge хранит утверждённые байты семь дней, проверяет SHA-256 и передаёт их через отдельный каталог изолированной задачи, исключённый из checkpoint. Чтобы удалить копию и отозвать разрешение, используйте `remove-task-input <UUID>`. Операции доступны только в локальном терминале. URL и пути в удалённом запросе сами по себе не дают доступа к файлу.
- Передайте `requirements.files: [{ "path": "src/index.ts" }]` для обязательного файла в выбранном снимке. Поле `required: false` переводит условие в предупреждение. Для `requirements.tools` укажите `name`, например `javac`. Если среда агента не проверена, обязательный инструмент блокирует запуск. Доступность зарегистрированного исполнителя проверок не подтверждает наличие инструмента в среде агента.
- Если исходник блокируется политикой содержимого, `preflight_task` возвращает код, путь, правило и позицию без найденного значения. При запуске изолированной задачи с `scope: "project"` Bridge проверяет снимок до создания записи задачи, даже без явных требований preflight.
- Для длинных файлов и строк используйте `read_file_content`, затем передавайте `nextOffset` и `checksum` как `expectedHash`. Для уже сохранённых патчей используйте `get_diff` и `read_task_file`.
- `prepare_workspace_export` сравнивает каждый изменённый путь с начальным снимком workspace. Новый файл можно экспортировать, пока путь отсутствует в исходном checkout. Если файл по этому пути уже появился, экспорт сообщит о конфликте даже при совпадающем содержимом.
- Для рецепта `browser-tests` владелец может установить `fullBrowserTimeoutSeconds` в `directEngineering.localChecks`. При фильтре по файлу, названию или результатам прошлой проверки действует `timeoutSeconds`. Количество воркеров и повторов само по себе не ограничивает выбор тестов.
- Сборочный снимок включает зарегистрированные входы, динамические каталоги и подходящие файлы в каталогах зарегистрированных `package.json`. Изменения вне этого набора перечисляются в результате проверки, не передаются исполнителю и не меняют хеш сборочного снимка. Изменения внутри набора проверяются на конфликт, даже если файл был создан только в workspace. Рецепты исполняются прежними изолированными App Server и Docker. Для локальных рецептов владелец может задать `timeoutSeconds: null`. Параллельность App Server задаётся через `buildRunner.appServerParallelism`.
- `taskParallelism` задаётся владельцем на верхнем уровне. `null` убирает фиксированные слоты для Freedom Mode. Bridge при этом проверяет свободную память. По умолчанию остаются два слота. Лимиты поставщика модели действуют независимо.

### Что ограничивает операции

- Количество сохраняемых задач, рабочих копий и патчей в Freedom Mode больше не ограничено счётчиком. Размер страниц MCP ограничен независимо от хранилища. Для Git, журнала, отчётов и транспорта остаются собственные пределы вывода.
- SQLite хранит полные текстовые ревизии. Поэтому по умолчанию есть ресурсные бюджеты 4 МиБ на файл и 40 МиБ на снимок. Владелец может изменить `freedomMode.fileBytes` и `freedomMode.snapshotBytes` до 64 МиБ и 256 МиБ соответственно. Сборочный снимок пока ограничен 4000 входами и 40 МиБ, а отдельный вход сборки 4 МиБ. Обычный текстовый MCP-патч по-прежнему передаётся порциями. Импорт из сохранённой задачи работает сервером.
- Проверки сохраняют ограничения на разрешённые рецепты, изоляцию, сеть, секреты и зависимости. Docker использует лимиты CPU и памяти и настройки параллельности. Публикация и защищённый CI по-прежнему подчиняются отдельной политике. Архивированные каталоги и ссылки исключаются.
- Распространённые изображения и шрифты можно копировать и перемещать штатными структурными операциями без перечисления каждого пути. Они остаются вне текстовых ревизий SQLite. На структурные операции остаётся предел 4 МиБ на ресурс. Бинарная передача больших файлов, видео и моделей требует отдельного транспорта и проверки форматов.

## Длительные задачи и восстановление · 1.7.0-rc.24

`start_task`, `ask_codex`, `start_review` и `send_feedback` принимают `timeoutSeconds` от 1 до 604800. Передайте `null` для работы без дедлайна. Значение записывается вместе с задачей, включая запросы, ожидающие свободного слота. Новая задача получает 3600 секунд по умолчанию. Владелец может установить независимые значения в локальном `projects.json`:

```json
"taskTimeouts": { "edit": 3600, "ask": 3600, "review": 3600 }
```

Переменная `CODEX_BRIDGE_TIMEOUT_SECONDS` остаётся резервным источником для отсутствующих значений. `get_project_capabilities` показывает действующие значения и отдельные дедлайны рецептов `directEngineering.localChecks[].timeoutSeconds`. В RC23 проверенный случай остановил собственный дедлайн Bridge в 600 секунд. CLI завершал дерево процесса при исчерпании дедлайна. Штатное ревью использует тот же бюджет задачи и передаёт отмену в App Server. Служебные запросы к профилям и запуск App Server для командных проверок имеют отдельные короткие ограничения. Модельный ход не привязан к одному MCP-запросу. `wait_for_task` удерживает запрос максимум 15 секунд, а очередь даёт 30 минут на повторный `start_task` или `start_review` с одним `taskId`, если оба места заняты.

Bridge атомарно сохраняет в SQLite последнюю ревизию проверенных текстовых изменений приблизительно раз в пять секунд и ещё раз после подтверждённой остановки дочернего процесса. Снимок хранит прежние и новые байты и связан с задачей и её профилем. Сохраняются только выбранные пути в рамках существующих ограничений размера и политики секретов. Если новый снимок получить не удаётся, предыдущая ревизия остаётся доступной. При жёстком прерывании доступны изменения, попавшие в последний зафиксированный снимок. Файл, изменённый после этого момента, может отсутствовать в снимке. После внезапной остановки Bridge продолжение запускается из сохранённых файлов с `mode: "new_session"`. Ручная отмена действует и при `timeoutSeconds: null`.

1. Отслеживайте `state`, `elapsedMs`, `lastCodexActivityAt`, `lastMessage` и `checkpoint` через `get_task_status` или `wait_for_task`. `partialResult` в diff отмечает результат, который может содержать незавершённую разработку.
2. Запросите `get_diff({ taskId })`. Ответ содержит список файлов с SHA-256 исходных и новых байтов. Для продолжения передайте `offset: nextOffset` и `expectedHash: patchSha256`. Для отдельного файла добавьте `path`. Смещения считаются в единицах UTF-16. `storageComplete` относится к доступности diff, `truncated` относится к текущей странице, а `applicable` относится к безопасному полному патчу. Для текста изменённого файла используйте `read_task_file({ taskId, path })`.
3. Для восстановления в исходном изолированном workspace вызовите `prepare_codex_import({ taskId, checkpointChecksum })`, затем штатный `apply_patch` с полученным `approvalHash`. Для другой рабочей копии передайте `target: { workspaceId, baseRevision }`. Bridge сверяет исходные хеши всех переносимых файлов и отклоняет конфликт. Размер ответа `get_diff` не ограничивает перенос. Для переноса в основной репозиторий действует отдельная процедура.
4. Чтобы продолжить с дополнительными инструкциями, вызовите `send_feedback({ taskId, prompt, checkpointChecksum })`. Если исходная сессия или её рабочий каталог недоступны, передайте `mode: "new_session"`. Bridge восстановит файлы в новом изолированном каталоге под тем же разрешённым профилем. Для продолжения уже применённого изменения можно запустить новую задачу с актуальной ревизией workspace.

Для проверки с синтетическим процессом установите `CODEX_BRIDGE_FIXTURE_CLI` на абсолютный путь к собранному `test/fake-codex.cs` и запустите `npm test`. Дополнительный сценарий, пересекающий старый 600-секундный дедлайн, включается отдельно через `CODEX_BRIDGE_LONG_SMOKE=1`.

## Разрешённые проекты и запуск через туннель

1. Скопируйте `projects.example.json` в `$env:USERPROFILE/.codex-bridge/projects.json`. Укажите абсолютный путь, конкретные файлы в `files` и ограниченные каталоги в `readRoots`. Для относительных путей используйте `/`. Выбирайте данные, которые готовы передать в ChatGPT и Codex. Без конфигурации список проектов пуст. `allowTasks` по умолчанию выключен.
2. Запустите собранный Bridge через тот же профиль Secure MCP Tunnel, который уже используется. Если он был создан через скрипт проекта, запустите из корня Bridge `./tunnel/Start-CodexBridgeTunnel.ps1 -TunnelId <ваш-ID>`. Скрипт запрашивает ключ скрытым вводом, если ключ ещё отсутствует в окружении. Оставьте окно туннеля открытым. При необходимости скрипт принимает абсолютные `-ProjectConfig` и `-StateDirectory`.
3. Откройте настройки **Codex Bridge Tunnel** в ChatGPT и обновите список инструментов через **Manage / Refresh**, затем разрешите нужные действия в существующем приложении. Для опубликованного приложения обновление требует прав владельца или администратора. Запустите новый чат и вызовите `ping`, `get_bridge_info`, `get_runtime_info` и `list_projects`. Ожидается версия `1.3.0` или новее. Доступность CLI и вход в аккаунт проверяются раздельно.

Для локального Work используйте пакет `plugins/codex-bridge/` и существующую запись в личном каталоге `~/.agents/plugins/marketplace.json`. При обновлении сохраните параметры запуска Node и Codex в установленном `mcp.json`. Путь `./.codex/plugins/codex-bridge` в личном каталоге уже указывает на установленный пакет.

## Два профиля Codex

Один туннель использует независимые каталоги `~/.codex-bridge/codex-profiles/ivan` и `~/.codex-bridge/codex-profiles/sonya`. Оба процесса Codex получают точные `CODEX_HOME` и `sqlite_home` и используют файловую авторизацию. Переменная `CODEX_BRIDGE_SONYA_HOME` позволяет владельцу указать другой независимый каталог. История Desktop остаётся в прежнем каталоге.

Для отдельной авторизации Сони запустите в корне Bridge:

```powershell
./tunnel/Manage-CodexBridgeProfile.ps1 -ProfileId sonya -Action Login
./tunnel/Manage-CodexBridgeProfile.ps1 -ProfileId sonya -Action Status
./tunnel/Manage-CodexBridgeProfile.ps1 -ProfileId sonya -Action Bind -ExpectedFingerprint <acct_из_Status>
```

`Login` сохраняет существующий файл учётных данных. При осознанной смене логина владелец завершает активные задачи и отдельно переносит прежний файл в защищённую локальную резервную копию. `Bind` после локального подтверждения записывает `expectedAccountFingerprint` в политику Bridge. Ключ HMAC и учётные данные остаются локально.

`list_codex_profiles` показывает `matchingProfiles`. Поле `identityVerified` подтверждает совпадение фактического и ожидаемого отпечатков. У непривязанного профиля можно диагностировать фактические лимиты. При несовпадении аккаунта Bridge блокирует чтение лимитов и модельные запуски. Поддерживается проверяемая авторизация ChatGPT. Модельное ревью проверяет аккаунт в том же процессе, а CLI проверяет его через официальный App Server и сверяет неизменность файла непосредственно перед запуском. CLI не сообщает аккаунт отдельно для каждого запроса.

Продолжение исходной сессии требует отпечатка, записанного при запуске. Для старой задачи на изменения доступно продолжение через `new_session` из проверенного снимка. Старые прикрепления к сессиям нужно создать заново.

Если оба профиля показывают одну метку и менять нужно `ivan`, дождитесь завершения его задач. В локальном PowerShell выполните `logout` только с `CODEX_HOME`, явно выставленным в каталог Ивана:

```powershell
$previousCodexHome = [Environment]::GetEnvironmentVariable('CODEX_HOME', 'Process')
$cli = (Get-Content -Raw (Join-Path $env:USERPROFILE '.codex/plugins/codex-bridge/mcp.json') | ConvertFrom-Json).mcpServers.'codex-bridge'.env.CODEX_BRIDGE_CLI
try {
    $env:CODEX_HOME = Join-Path $env:USERPROFILE '.codex-bridge/codex-profiles/ivan'
    & $cli -c 'cli_auth_credentials_store="file"' logout
    if ($LASTEXITCODE -ne 0) { throw 'Не удалось выйти из профиля ivan.' }
} finally {
    [Environment]::SetEnvironmentVariable('CODEX_HOME', $previousCodexHome, 'Process')
}
pwsh -NoProfile -File .\tunnel\Manage-CodexBridgeProfile.ps1 -ProfileId ivan -Action Login
```

Для нестандартного каталога состояния подставьте его при выборе каталога Ивана. Откройте страницу входа в отдельном профиле браузера и выберите нужный аккаунт. Если менять требуется `sonya`, смените аккаунт именно в Codex Desktop, затем сравните обе метки повторно.

В этой установке профиль по умолчанию — `ivan`. Для прежнего диалога передавайте `profileId: "sonya"` в `list_sessions`, `get_session_info` и `attach_session`. Запрос с `attachmentId` наследует профиль привязки. Задача и её продолжения сохраняют профиль по ID задачи. Старые записи относятся к `sonya`. Для переноса контекста вручную отберите и обезличьте нужную выжимку, проверьте её локально и передайте её как новый запрос. Автоматической миграции диалогов между аккаунтами нет.

Настройка на домашнем компьютере в PowerShell 7 из папки Bridge:

```powershell
.\tunnel\Manage-CodexBridgeProfile.ps1 -ProfileId sonya -Action Status
.\tunnel\Manage-CodexBridgeProfile.ps1 -ProfileId ivan -Action Login
.\tunnel\Manage-CodexBridgeProfile.ps1 -ProfileId ivan -Action Enable
.\tunnel\Manage-CodexBridgeProfile.ps1 -ProfileId ivan -Action Status
```

Откройте страницу, показанную командой Login, и войдите в аккаунт Ивана. Код входа вводите только на странице авторизации. `Enable` отдельно разрешает использование этого профиля личным коннектором. `SetAccess -ReadProjects fableshot,bridge-demo -EditProjects bridge-demo` меняет доступ к проектам, `SetDefault` меняет профиль по умолчанию, `Disable` отключает новые вызовы профиля с сохранением авторизации и сессий. В этой установке `ivan` может редактировать разрешённые копии FableShot и `bridge-demo`. Права `sonya` на редактирование FableShot не расширены.

Обновите действия существующего приложения в ChatGPT и вызовите `list_codex_profiles`, затем `ask_codex` с `projectId: "bridge-demo"`, `profileId: "ivan"` и `files: ["README.md"]`. Для Сони повторите с `profileId: "sonya"`. `get_codex_profile_usage` суммирует измеренные задачи Bridge только для выбранного профиля. Поля стоимости и лимитов имеют статус `unavailable`. При отказе входа используйте `get_codex_profile_status` и локальный `Status`. Если ПК, клиент туннеля или соединение недоступны, запрос может завершиться ошибкой доставки на стороне ChatGPT.

Этот stdio-коннектор рассчитан на личное подключение. Он не получает проверяемый идентификатор человека, поэтому `profileId` выбирает исполнителя и не заменяет авторизацию вызывающей стороны. Не делитесь этим приложением через общий проект и не добавляйте чужие рабочие пространства к туннелю. Для независимого доступа двух пользователей нужен проверяемый OAuth-контекст на стороне MCP-сервера и сопоставление с ACL. Bridge 1.2 сохраняет один туннель и не расширяет список его пользователей. На телефоне нужен клиент ChatGPT, который поддерживает этот конкретный пользовательский коннектор. Возможность его установки или вызова зависит от клиента и настроек аккаунта.

[Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) · [Авторизация Codex](https://learn.chatgpt.com/docs/auth) · [Обновление действий](https://developers.openai.com/plugins/deploy/connect-chatgpt#refresh-metadata)

## Модель, reasoning effort и расход

`list_codex_models(profileId)` спрашивает официальный App Server выбранного профиля без запуска хода. Ответ показывает идентификаторы, названия, вариант по умолчанию, reasoning effort и режимы обслуживания, если их сообщил каталог. Bridge может переиспользовать ответ до минуты. `refresh: true` запрашивает новый ответ у App Server. Свежесть вышестоящего кэша и пригодность модели при исчерпанных лимитах каталог не подтверждает.

`ask_codex`, подготовка `start_task` и `send_feedback` принимают необязательные `model` и `reasoningEffort`. Применяются явные параметры хода, затем настройки предыдущего хода Bridge, затем настройки профиля, затем прежний общий `model` и стандартные значения Codex. При настройке только effort Bridge подставляет модель, которую официальный каталог пометил как дефолтную, и проверяет пару. Допустимые варианты берутся из каталога для конкретной модели. Если параметры не заданы и ограничений модели или effort нет, первоначальный выбор остаётся у Codex.

В объекте профиля в локальном `projects.json` можно добавить `defaultModel`, `defaultReasoningEffort`, `allowedModels` и `allowedReasoningEfforts`. Можно оставить все четыре поля пустыми, просто опустив их. Для правки выбранная модель и усилие видны в статусе задачи. На этапе запуска задача повторно проверяет действующие локальные ограничения. Глобальный `config.toml` не редактируется.

- Для чтения файла, поиска, структуры проекта и Git используйте прямые MCP-вызовы. Они не запускают Codex.
- Для простого технического вопроса передавайте только нужные файлы. Режим `contextMode: "inline"` передаёт их текст в одном запросе, отключает shell и ограничивает исходные данные 48 КиБ. Он доступен для новых read-only вопросов без привязки к исходной истории. При продолжении текст повторно не передаётся.
- Обычной разработке часто подходит `medium`, сложной отладке и рефакторингу — `high`, архитектуре и глубокому ревью — максимальный доступный уровень. Для лёгкого вопроса начните с `low`, если он поддерживается.
- В `get_task_result` и `get_task_usage` различаются запрошенные, выбранные и фактические параметры. Фактический effort остаётся пустым, если Codex его не зарегистрировал. Перенаправление показывается, когда CLI сообщил его явно.
- В `get_codex_account_limits` доступны серверная классификация лимита и окна с временем сброса, если их вернул App Server. Поле `usedPercent` показывает использованную долю окна. При показе остатка вычитайте её из 100%. Bridge не переключает аккаунты и не делает автоматический повтор при лимите.

При работе агента между ответом, чтением и проверкой могут происходить несколько модельных запросов. Каждый может снова учитывать системный контекст, схемы инструментов и историю. Кэшированные входные токены уже входят во входные, reasoning tokens входят в выходные. Bridge не прибавляет их повторно, берёт последний накопительный счётчик и вычитает сохранённую базу для продолжения. Codex не разбивает счётчик по инструкциям, схемам и файлам, поэтому оценить вклад каждого источника отдельно нельзя.

[Каталог моделей и лимиты Codex App Server](https://learn.chatgpt.com/docs/app-server)

## Агент и штатное ревью репозитория

Проверка содержимого отделена от политики путей. Анализатор JavaScript, TypeScript, JSX, TSX и JSON использует синтаксическое дерево TypeScript. Для нативных исходников используется лексический анализ строковых литералов, для конфигураций проверяются поля и скалярные значения. Объявление, вызов, ссылка на окружение и литерал регулярного выражения сами по себе не считаются секретами. Узнаваемые токены, блоки приватных ключей, JWT и пароли в адресах блокируются независимо от контекста. Обычный строковый литерал в чувствительном поле требует разбора. Известные заглушки в тестах учитываются отдельно.

При блокировке Bridge возвращает код, правило и путь. Для значения указываются строка и столбец, а для `secret_review_required` также `findingId`. Если владелец сверил указанное значение локально и подтвердил его безопасность, он может внести идентификатор в `reviewedContent` соответствующего проекта в локальном `projects.json` в формате `{"src/example.ts":["<findingId>"]}`. Идентификатор привязан к пути, содержимому файла и одному месту. Любое изменение байтов требует новой проверки. Подтверждённые форматы секретов через это поле разрешить нельзя. Старые `buildRunner.reviewedInputs` принимаются для совместимости конфигурации и больше не отключают анализ содержимого. Значения секретов в диагностике отсутствуют.

Для проекта с `trustedDeveloper: true` вызовите `ask_codex` с `contextMode: "agent"` без `files`. Агент самостоятельно читает исходники и смотрит `git status`, `git diff` и `git log` в отдельном read-only снимке. В запрос к модели Bridge передаёт формулировку задачи. Для точечного вопроса по-прежнему можно указать `contextMode: "inline"` и `files`.

Git for Windows может отказать в выполнении команд рабочего дерева внутри MXC. Bridge формирует в снимке `.git/bridge-context/status.txt`, `staged.patch` и `unstaged.patch` из вывода Git. Агент может прочитать их в песочнице по мере необходимости и открыть новые файлы, отмеченные `??`. Штатное ревью на Windows получает этот путь в инструкциях. При недоступном или слишком длинном diff поле `gitEvidenceIncomplete` отмечает неполноту сохранённого вывода.

`start_review` запускает штатный `review/start` в Codex App Server. Передайте `projectId`, `reviewTarget` и при необходимости `profileId`, `model`, `reasoningEffort`. Полученный `taskId` используйте в `wait_for_task`, `get_task_usage` и `cancel_task`. Для задачи, оставшейся в очереди из-за занятых слотов, повторите `start_review` с одним `taskId`.

- `{"type":"uncommitted"}` охватывает staged, unstaged и неигнорируемые untracked-файлы.
- `{"type":"operation","operationId":"<uuid>"}` проверяет только записанные изменения операции переноса или прямого патча из журнала проекта. Последующие правки того же файла и соседние изменения в checkout в это ревью не входят.
- `{"type":"commit","commit":"<полный SHA>"}` сравнивает коммит с первым родителем. Для начального коммита базой служит пустое дерево.
- `{"type":"range","from":"<полный SHA>","to":"<полный SHA>"}` сравнивает два дерева Git в указанном порядке.

Снимок не содержит исходного `.git`, remotes, хуков или настроек авторизации. `git log` агента показывает до пяти последних разрешённых снимков по первым родителям и исходные SHA в сообщениях синтетических коммитов. `result.repositoryContext` сообщает число доступных, изменённых и исключённых путей, хеш снимка и исходный HEAD, SHA диапазона или контрольную сумму операции. Значение `coverage: "partial"` означает, что часть путей скрыта политикой или не могла быть представлена в снимке. Причинами могут быть защищённый путь, бинарный файл, ссылка или обнаруженное содержимое с секретом. Путь исключённого файла не раскрывается. При смене исходников во время сборки снимка запустите новую задачу.

## Вопрос, правка и ревью

1. Вызовите `list_projects` и выберите `projectId`. `get_project_context` вернёт список явно заданных файлов и корней. `list_project_tree` перечислит доступные пути в выбранном разделе, а `search_project_docs` найдёт документацию. `read_project_files` читает выбранное. Ответ структуры различает документацию, реализацию и тесты. `get_project_git_status` показывает ветку и изменения в разрешённых путях. `get_project_git_diff` показывает Git diff выбранных отслеживаемых файлов, отдельно для рабочего дерева и индекса. Для изменений Bridge используйте `get_diff`.
2. Для исследования передайте в `ask_codex` `projectId`, `files` и `prompt`. Сохраните `taskId`. Проверяйте `get_task_status` с паузами, а после завершения вызовите `get_task_result`.
3. Для правки передайте те же поля в `start_task`. Bridge запускает задачу в изолированной копии по текущей политике проекта и выбранного профиля. Если заняты оба слота, статус `queued` и `queueExpiresAt` показывают до какого времени можно повторить `start_task` с одним `taskId`.
4. Возьмите ответ из `get_task_result` и накопительный патч из `get_diff`. Когда `applicable: true`, выполните `./tunnel/Export-CodexBridgePatch.ps1 -TaskId <ID> -Destination <абсолютный-путь>` и подтвердите экспорт, введя ID. Из исходного проекта проверьте файл командой `git apply --check -p2 <путь-к-патчу>`. После проверки и ревью владелец сам решает, выполнить ли `git apply -p2 <путь-к-патчу>`. Если исходный файл после создания копии изменился, Git может отклонить патч.
5. Передайте в `send_feedback` `taskId` последнего хода и новый `prompt`. Для прерванной правки укажите проверенный `checkpointChecksum`. Для правок Bridge повторно проверяет разрешения проекта и профиля. Для вопросов ход остаётся в режиме чтения. Codex продолжает ту же сессию в той же копии файлов. `cancel_task` отменяет задачу в очереди или запрашивает остановку дочерних процессов. При отмене и ошибке в копии могут остаться частичные правки.

Пример запроса из ChatGPT: «Через Codex Bridge Tunnel покажи доступные проекты. Выбери demo и попроси Codex объяснить логику из src/main.ts. Дождись результата и покажи ответ Codex». Для теста правки можно попросить изменить одну строку в синтетическом проекте, дождаться результата и показать патч.

## История Codex Desktop

На Windows локальные Desktop и CLI обычно используют общий `%USERPROFILE%/.codex`. Codex хранит транскрипты в `$CODEX_HOME/sessions`, архивы в `$CODEX_HOME/archived_sessions`. К истории существующего диалога Bridge обращается через официальный App Server. Чаты из другого Codex home, WSL, Cloud и другого компьютера могут отсутствовать.

Для существующего чата внесите его UUID и нейтральную подпись в массив `sessions` соответствующего проекта. `list_sessions` и `get_session_info` проверяют точное совпадение записанного рабочего каталога с разрешённым каталогом и возвращают метаданные. Флаги `readHistory` и `allowFork` независимы и по умолчанию выключены. Включайте `readHistory`, когда готовы показать ChatGPT последние текстовые реплики. Включайте `allowFork`, когда готовы передать весь контекст до выбранного завершённого хода в отдельную Codex-сессию. Снимите флаг, чтобы остановить новые обращения к этой истории.

1. Вызовите `list_sessions(projectId)`, выберите UUID и вызовите `attach_session(projectId, sessionId)`. Bridge фиксирует последний завершённый ход и выдаёт `attachmentId`.
2. Передайте `attachmentId` в `ask_codex` или `start_task`. App Server создаст отдельную сессию на выбранном ходе и проверит её ID и рабочую копию. Затем безопасный запуск CLI продолжит эту развилку. В ответе Bridge доступны `sessionId`, `sourceSessionId`, `sourceTurnId` и режим задачи. Исходный диалог Desktop останется без новых сообщений. `send_feedback` продолжает созданную сессию Bridge.
3. `get_active_session(projectId, attachmentId)` возвращает выбранную точку и последнюю связанную задачу. `detach_session(attachmentId)` отзывает выбор для создания новых развилок. Выбор действует 24 часа. Для продолжения созданной развилки используйте ID её последней задачи. Если владелец выключит `allowFork`, Bridge остановит новые ходы, использующие эту историю. Раздельные ID позволяют двум чатам ChatGPT работать независимо.

Состояние `observerStatus` относится к App Server, запущенному Bridge. Оно не подтверждает, что другой клиент Desktop сейчас бездействует. Работа пользователя в Desktop может продолжаться параллельно. Bridge берёт фиксированный завершённый ход, сохраняет новый результат в собственной сессии и не выполняет `resume` для исходного UUID. При необходимости откройте сохранённую развилку по её ID в совместимом клиенте с тем же Codex home. Отображение в боковом списке Desktop зависит от клиентских фильтров.

## Модель и расход

- `get_runtime_info` показывает версию установленного CLI, тип входа из `account/read`, наличие заданной владельцем модели и используемый протокол. Наличие SDK у Bridge отмечено явно. Содержимое ключей и полей учётной записи в ответ не включается.
- `get_task_result.result.runtime` показывает модель и effort из записи Codex о завершённом ходе. Если CLI явно сообщил о перенаправлении, выводятся исходная и новая модели. Владелец может задать корневой `model` в `projects.json`. В остальных случаях выбор делает неинтерактивный Codex. До завершения хода данные о фактической модели могут отсутствовать.
- `get_task_usage` отдаёт подтверждённые Codex `input`, `cachedInput`, `output`, `reasoning` и `total`, когда эти поля присутствуют. Для продолжения используется разница двух накопительных снимков, когда известна исходная точка. При неизвестной точке показываются доступный накопительный счётчик и последний запрос. `get_session_usage` показывает последний накопительный счётчик, который наблюдал Bridge. Подписка учитывается отдельно.
- Для полей, которых нет в JSONL-выводе CLI, Bridge может прочитать ограниченный хвост собственного журнала хода. Путь берётся из App Server и проверяется по корню хранилища, ID, рабочему каталогу и времени задачи. Bridge извлекает только сведения о модели, ходе и токенах. При несовместимом формате эти сведения могут отсутствовать.
- Стоимость и ограничения подписки возвращаются как `unavailable`. Версия 1.0 не собирала эти метрики, поэтому старые задачи могут не иметь показаний.

## Изоляция и эксплуатация

- Codex получает копию указанных файлов. Для вопросов профиль разрешает чтение копии, для правок — запись в неё. Ссылки, скрытые пути, зарезервированные имена Windows, бинарные файлы и файлы с распознанными секретами исключаются из запуска. Прямое чтение редактирует распознанные секреты. Локальные файлы должны проходить выбор владельца, поскольку распознавание секретов основано на шаблонах.
- Bridge не принимает удалённые команды оболочки, пути к программам или флаги запуска. CLI запускается без промежуточной оболочки, с запретом повышения прав и сетевого доступа для команд. MCP-серверы, плагины, браузер, хуки, поиск, субагенты и наследование переменных оболочки отключаются настройками процесса. На Windows нужен работающий Windows MXC. Для развилки нужна версия App Server, которая подтверждает именованный профиль и отдельный рабочий каталог.
- Журнал stderr содержит фиксированные типы событий, время, ID и статус. Сырые stdout/stderr дочернего Codex, содержимое файлов и ключ туннеля в журнал не пишутся. Для связи с Codex выбранные данные передаются действующему провайдеру Codex.
- Используйте туннель в доверенном личном подключении. Разрешение на операции в копиях задаёт владелец в локальном `projects.json`. Чтобы отозвать правки, выключите `allowTasks`. Чтобы отозвать правки через один профиль Codex, удалите проект из его `editProjects`. Уже запущенную задачу можно отменить через `cancel_task`. Все клиенты, имеющие доступ к этому Bridge и знающие ID, могут получать результаты и отменять задачи в общих пределах конфигурации. Для разных групп доступа используйте отдельные профили, конфигурации и каталоги состояния.
- Состояние находится в `$env:USERPROFILE/.codex-bridge`. SQLite хранит ID, решения, отредактированные результаты и отзывы. В этом же каталоге находятся копии выбранных файлов. Две задачи могут выполняться одновременно. Дедлайн новой задачи по умолчанию составляет 3600 секунд. Активный лимит и способы его задания описаны в разделе «Длительные задачи и восстановление». После аварийного завершения процесса запись становится `interrupted`; Bridge не повторяет её автоматически. Код `CODEX_TERMINATION_UNCONFIRMED` означает, что остановку нельзя подтвердить.
- Доступны 64 файла на запрос, до 128 КиБ на файл, до 96 КиБ на прямое чтение и до 512 КиБ на рабочую копию. Патч ограничен примерно 80 тысячами символов. Сокращённый или отредактированный патч помечается как неприменимый. Достигнув 200 записей, остановите Bridge, сохраните нужные результаты и заархивируйте каталог состояния отдельно от `projects.json`. Исправления можно продолжать, пока сохранены рабочая копия и сессия Codex.

Переменные владельца `CODEX_BRIDGE_CLI`, `CODEX_BRIDGE_GIT`, `CODEX_BRIDGE_CONFIG` и `CODEX_BRIDGE_STATE` принимают абсолютные пути. Если Git отсутствует в PATH процесса туннеля, укажите абсолютный `gitExecutable` в корне `projects.json`. При запуске из отдельного каталога состояния используйте его же для локальных команд.

## Сборка и проверки

Требуются Node.js 24.22 или совместимый Node.js 24 со встроенным SQLite, pnpm, Git и установленный Codex CLI. Тестируемая версия CLI указана в выводе `codex --version`.

```powershell
pnpm install --frozen-lockfile --ignore-scripts --config.enable-global-virtual-store=false
pnpm build
$env:CODEX_BRIDGE_TEST_CLI = (Get-Command codex.exe).Source
$env:CODEX_BRIDGE_GIT = (Get-Command git.exe).Source
pnpm test
```

Для полного теста протокола с синтетическим процессом на Windows:

```powershell
$env:CODEX_BRIDGE_FIXTURE_CLI = Join-Path (Get-Location) 'test\fake-codex.exe'
$fixture = Join-Path (Get-Location) 'test\fake-codex.cs'
& "$env:WINDIR/Microsoft.NET/Framework64/v4.0.30319/csc.exe" /nologo /target:exe /reference:System.Web.Extensions.dll "/out:$env:CODEX_BRIDGE_FIXTURE_CLI" $fixture
pnpm test
```

Для реального вопроса установите `$env:CODEX_BRIDGE_REAL_E2E = '1'`. Для реальной правки и продолжения в тестовом проекте установите `$env:CODEX_BRIDGE_REAL_EDIT_E2E = '1'`. Для проверки развилки синтетической истории установите `$env:CODEX_BRIDGE_REAL_FORK_E2E = '1'`. Эти сценарии используют текущий вход Codex. Детерминированные тесты патчей выполняются без модели, а тесты запуска, продолжения и импорта используют синтетический CLI, если он задан. После обновления действий туннеля повторите вопрос и правку из ChatGPT.

[Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) · [Обновление MCP-инструментов](https://developers.openai.com/plugins/deploy/connect-chatgpt) · [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Codex SDK](https://learn.chatgpt.com/docs/codex-sdk) · [Windows MXC](https://learn.chatgpt.com/docs/windows/windows-sandbox) · [Общее хранилище Desktop и CLI](https://learn.chatgpt.com/docs/windows/windows-app)

## Bridge 1.4.1 — Direct Engineering

Use `search_project_code`, `read_file_range`, `get_file_info` and the existing Git tools for code inspection. They run locally without Codex. Search reads approved files through the same path checks as an explicit read. Regex supports literals, anchors, dots and simple unquantified character classes. Responses and inventory are bounded. File hashes describe raw UTF-8 bytes, while snippets may be redacted.

### Direct changes

1. The owner enables `allowTasks` and `directEngineering` for the project. Use `bridge-demo` for experiments. FableShot is editable only in snapshots of approved source paths. Scope roots allow supported source types and new source paths when `allowCreate` is enabled. Build configuration and JSON data use exact file entries.
2. Call `create_workspace` with exact project-relative files. Bridge stores a bounded UTF-8 snapshot, file hashes and the available Git HEAD in `engineering.sqlite`. Existing tasks and approvals stay in their existing databases.
3. Call `prepare_patch` with `workspaceId`, `baseRevision`, `description`, `reason` and `changes`. Supply complete contents per file, or `null` for a deletion. Creation requires an exact owner-listed path and `allowCreate`. Deletion requires `allowDelete`. Apply a small change per request to fit the full diff limit.
4. Call `apply_patch` with the returned `patchId` and `approvalHash` within 30 minutes. Bridge checks the owner’s current policy, SHA-256 and revision again. Replay and stale patches are rejected. SQLite commits the entire revision, patch consumption and audit together. The audit records `local_project_policy`. To roll back a file, retrieve it with `read_file_range` at an older `revision`, then prepare and apply a patch against the current revision.
5. Inspect `get_workspace_diff`, then call `prepare_workspace_export` for upstream conflicts and the export checksum. Call it again with `workspaceId` and `save: { revision, checksum }` to save a new patch in the existing `workspaceExportDirectory` set by the owner. Bridge chooses the filename. Run `git apply --check <patch>` in the project before independently applying it. Workspace patches use strip level 1.

Codex handoff uses the existing restricted runner. Supply the `engineering` object with `workspaceId` and `baseRevision` to `ask_codex` for review or `start_task` for approved edits. Codex receives a separate copy of the named files. Use `get_diff` and `prepare_codex_import` to stage a complete result, then use `apply_patch` with its ID and hash. `send_feedback` continues an existing handoff while its base revision is current. After importing edits or making other changes, start a fresh handoff from the new revision. Stale results cannot overwrite newer revisions. A full Git worktree can execute project-controlled hooks and code and needs a separately provisioned isolation policy. It is outside this release.

### Checks on Windows

`list_project_checks` and `run_project_checks` resolve owner-defined check IDs and return local instructions with the checked-out revision. There is no remote shell or automatic process execution for project checks. The CLI's current Windows sandbox entry point did not establish an independently supported, verifiable runner for arbitrary project build scripts. Use `node .\plugins\codex-bridge\dist\index.mjs materialize-workspace <workspaceId> C:\path\new-empty-location` from a local terminal, review the code, and run the check in an owner-managed isolated environment. The destination must be a new directory. Keep the revision in your check notes. Bridge reports no automated check evidence and does not infer passing tests from shell exit status.

### Usage

Set `readUsageMetadata: true` on an exact owner-approved session share and profile to enable `list_recent_codex_sessions`, `get_session_token_usage` and `get_turn_usage`. Authorization is independent of transcript access. The fallback verifies App Server metadata, project directory, profile session storage and file identity before reading up to 8 MiB of an ordinary session. It returns counters and selected metadata only. Missing baselines, incomplete and forked histories, and larger logs can yield unavailable. `get_usage_summary` aggregates completed Bridge tasks by UTC day, project, model and context mode. `compare_task_usage` takes existing Bridge task IDs or explicit ordinary session turn references. Usage aggregation never adds ordinary session totals to Bridge tasks. The tool also identifies a matching observed turn when both sides report its ID.

The [Codex credit rate card](https://learn.chatgpt.com/docs/pricing?codex-pricing-plans=individual#token-rates), checked 2026-11-30, provides credits per million tokens. The reference equals (input minus cached input) × input rate + cached input × cached rate + output × output rate, divided by 1,000,000 and multiplied by the selected reference speed factor. Cache writes have no separate Codex credit charge. Reasoning tokens already included in output stay included once. The comparison uses the published rate card for the requested reference speed. Unknown models and detected reroutes can make the estimate unavailable. Subscription usage and API billing follow their own rates. The optional top-level `captureRateLimits: true` records official before/after observations around turns. Other account activity and delayed reporting can change those observations.

Recorded README experiment (Standard, GPT-6.2 Sol Low). Inline measured 14,716 total, 14,711 uncached input, and an estimated 0.73680 credits. Desktop measured 61,234 total, 15,619 uncached input, and an estimated 0.90662 credits under the same reference rates. Both returned 37. The total-token ratio is 4.16× and the reference credit ratio is 1.23×. Desktop read the file itself, while Inline received prepared text. These measurements alone cannot establish a quota or speed advantage for other workloads.

### Managed Secure MCP Tunnel

The legacy shortcut remains usable. To switch, close the original tunnel window after active tasks finish. Use PowerShell 7 and the saved per-user DPAPI key:

```powershell
pwsh -NoProfile -File .\tunnel\Manage-CodexBridgeTunnel.ps1 Status
pwsh -NoProfile -File .\tunnel\Manage-CodexBridgeTunnel.ps1 Doctor
pwsh -NoProfile -File .\tunnel\Manage-CodexBridgeTunnel.ps1 Start
pwsh -NoProfile -File .\tunnel\Manage-CodexBridgeTunnel.ps1 Stop
pwsh -NoProfile -File .\tunnel\Manage-CodexBridgeTunnel.ps1 Restart
```

The manager uses loopback `/readyz`, gives the native client time to reconnect, and bounds process-level recovery to three retries. Stop waits for tracked work before terminating the client tree. A process or machine failure may interrupt tasks. They are never automatically rerun. Doctor reports a coarse category and never prints its raw diagnostic. Refresh MCP actions or open a fresh ChatGPT conversation if the remote MCP session remains stale. Local readiness cannot prove that an existing ChatGPT session is usable. See the [Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels).

Only if you want login startup, run `pwsh -NoProfile -File .\tunnel\Manage-CodexBridgeTunnel.ps1 InstallStartup -Confirm`. To reverse, use `UninstallStartup -Confirm`. The task runs as the current interactive Windows user with limited privileges. Rotate the saved key locally with the stopped tunnel and `Start-CodexBridgeTunnelShortcut.ps1 -Setup`. Use `ForgetKey -Confirm` to delete it. The manager uses the existing ID and preserves the personal connector, profile homes, access policies and credentials.

### Windows task sounds

RC46 plays local Windows system sounds from the Bridge host launched by the interactive tunnel. Both the managed tunnel (including its optional at-logon startup) and the shortcut use this launcher. The playback process checks that it is in an interactive session with a nonzero Windows session ID. Delivery requires a signed-in user's audio session and an enabled sound scheme. Session-zero and service launches have no supported audio delivery.

The default cues are `Asterisk` for success, `Hand` for failure or timeout, `Exclamation` when Codex reports a usage or rate limit, and `Question` when the saved result says worker termination could not be verified and owner action is required. Bridge reads only committed terminal events with a recorded result. Completed edits and normal edit results after execution also need a final checkpoint. Early setup failures and the explicit termination warning use the durable result. Expired approvals, cancellation and owner-loss records without a result are silent. No project names, task text, profile information or paths enter the sound command.

For owner settings, place `windows-notifications.json` in the Bridge state directory, normally `%USERPROFILE%\.codex-bridge` or the tunnel's `-StateDirectory`. Bridge reads it when the host starts. Defaults apply to omitted fields. The following example changes the success cue and silences the intervention cue.

```json
{
  "sound": true,
  "quietHours": { "start": "22:00", "end": "07:00" },
  "cues": { "success": "Beep", "intervention": false }
}
```

Set `sound` to `false` to mute all cues, `quietHours` to `false` to play at any time, or any of `success`, `failure`, `quota` and `intervention` to `false` to mute that cue. Allowed sound names are `Asterisk`, `Beep`, `Exclamation`, `Hand` and `Question`. Quiet hours use Windows local time, include the start minute and exclude the end minute. Invalid settings disable notification dispatch for that host run. Toast and quota-reset notifications are deferred.

From the signed-in owner's terminal, run `node .\plugins\codex-bridge\dist\index.mjs test-windows-notification success`. You can substitute `failure`, `quota` or `intervention`. The command plays the selected default cue directly, bypasses quiet hours and uses no task, account or model calls. Listen for the cue on the PC. A successful command confirms that Windows accepted the playback request.

Bridge persists its position in `windows-notifications.sqlite` in the same state directory. Keep this file across reconnects and upgrades. Quiet events and events older than 30 seconds are skipped. A newly initialized notification store skips preexisting completions. A completion claimed before a crash or playback error is consumed. The watcher processes at most the last 32 events per project and uses one bounded playback process at a time.

## Bridge 1.5 — рабочее дерево и Git

Обычный цикл из ChatGPT: `get_project_git_status` → чтение нужных файлов → `create_workspace` → `prepare_patch` → `apply_patch` → `get_workspace_diff`. Для небольшой правки используйте те же операции. Все перечисленные вызовы работают без модели Codex.

### Перенос в репозиторий

1. Сверьте ветку и `head` из `get_project_git_status`. Политика записи FableShot рассчитана на `main`. До включения `workflow` доступен только предварительный просмотр переноса. Bridge показывает фактическую ветку и отказывает в записи при несовпадении. Переключение ветки выполняет владелец.
2. Передайте `workspaceId`, `baseRevision`, `checksum` из `get_workspace_diff`, `expectedHead` и краткое `description` в `apply_workspace_to_project`. По умолчанию это предварительная проверка. При `applicable: true` повторите тот же вызов с `previewOnly: false`.
3. Bridge сверяет хеши затронутых файлов, проверяет патч с Git и сохраняет журнал исходного состояния до записи. Посторонние изменения сохраняются. Внешний редактор или отдельный Codex не подчиняются блокировке Bridge. Если файл меняется во время операции, Bridge проверяет результат и откатывает только состояния, которые узнаёт по сохранённым данным.
4. `revert_project_operation` принимает `operationId` и текущий `expectedHead`. Откат меняет только записанные пути. При конфликте возвращаются затронутые пути. Откат опубликованной или закоммиченной операции оставляет историю Git и формирует изменения рабочего дерева. Активные либо прерванные операции записи видны в `get_workspace_info`.

### Коммиты и публикация

`get_project_git_log` и `get_commit_info` показывают историю текущей ветки. `create_project_commit` принимает ID применённой операции, тот же исходный HEAD и сообщение. Он коммитит её пути, сохраняя посторонний staging. Если один из выбранных файлов уже содержал правки на момент переноса, автоматический коммит отклоняется. При редком сбое между созданием коммита и установкой индекса статус `commit_index_recovery` означает, что владелец должен сверить HEAD и staged-файлы перед продолжением.

`push_project_changes` вызывается только по явному указанию пользователя. Он требует `confirmPush: true`, ID операции и текущий SHA её коммита. Локальная политика закрепляет имя и HTTPS URL существующего remote. Bridge сверяет удалённый HEAD с родителем выбранного коммита, чтобы не включить цепочку посторонних неопубликованных коммитов. Если Git Credential Manager не может авторизоваться без диалога, push завершается ошибкой. Сетевой push в настоящий remote FableShot в проверку Bridge не входит.

### Проверки и сборки FableShot

Используйте `list_project_checks` и `run_project_checks`. Для основного репозитория передайте `projectId`, `checkId` и `expectedHead`. Bridge вернёт фактическую ветку, HEAD, признак незакоммиченных изменений и фиксированную инструкцию. Статус `requires_local_owner` означает, что выполнение только подготовлено. Bridge не запускает произвольные скрипты проекта, пока на этом узле нет проверенной песочницы для запуска этих команд.

- TypeScript: из `web` выполнить `node node_modules/typescript/bin/tsc --noEmit`.
- Модульные тесты: из `web` выполнить `npm test`.
- Веб-сборка: из `web` выполнить `npm run build`.
- Браузерные тесты: из `web` выполнить `npm run test:ui`.
- Android: из корня выполнить `./scripts/android-build.ps1 -Tasks assembleDebug` или `./scripts/android-build.ps1 -Tasks testDebugUnitTest`. Для сборки нужен локальный Android toolchain. Скрипт работает через отдельное зеркало и копирует некоторые сгенерированные результаты обратно, поэтому запускайте его в проверенном отдельном checkout с синтетическими данными.
- Отдельного lint-скрипта в текущем `web/package.json` нет.

Резервный путь с телефона: передайте в обычный Codex только check ID, показанную команду, ветку, HEAD и нужные файлы. Попросите вернуть код завершения, список ошибок и короткий очищенный фрагмент вывода. Перенесите этот результат в ChatGPT без включения доступа к полной истории сессии. Исправляйте ошибки прямыми инструментами. Используйте Codex для сложной разработки и проверки, которой нужен полный репозиторий.

`list_build_artifacts` показывает только конкретные пути из политики владельца. Для существующего файла возвращаются размер, SHA-256 и времена файла. Для внешней сборки Bridge оставляет `sourceRevision: null`, поскольку по имени файла или текущему Git HEAD нельзя восстановить ревизию сборки. Передача `copy: { path, checksum }` сохраняет совпадающий файл в локальный каталог экспорта. Скачивания APK через MCP и автоматической публикации нет.

После установки обновите список действий в существующем Codex Bridge Tunnel. Из нового чата вызовите `get_bridge_info`, `get_project_git_status` для `fableshot` и `list_project_checks`. Для проверки записи используйте выделенный тестовый Git-репозиторий. Предварительный просмотр возвращает `workflow_not_configured`, если запись в репозиторий ещё не разрешена, либо `branch_not_authorized`, если открыта другая ветка.

## Bridge 1.5.1 — Local Build Runner

`run_project_checks` принимает имя проверки с `projectId` и `expectedHead`, либо `workspaceId` с точной `revision`. При зарегистрированном исполнителе запрос возвращает `checkRunId` и статус `queued`. Один исполнитель поддерживает одну активную проверку. Из чата проверяйте `get_check_status`, затем `get_check_results`. Для оставшегося вывода используйте `get_check_logs` с `stream` и `nextOffset`. `cancel_check` запрашивает остановку контейнера, а `containerCleanupConfirmed` сообщает подтверждение очистки. Модель Codex не запускается.

Bridge сохраняет историю в SQLite, ограничивает каждый поток 256 КиБ и редактирует известные форматы секретов. Логи доступны после завершения. Хеш охватывает точные байты зарегистрированного набора файлов, включая их незакоммиченное состояние и наложенные изменения рабочей копии. Проверка работает со снимком. Если внешний редактор изменил зарегистрированные входы или HEAD, результат получает `potentiallyStale`. Прерванные проверки никогда не перезапускаются автоматически.

### Однократная настройка владельцем

1. Используйте локальный Docker Desktop в режиме Linux-контейнеров, если такой вариант разрешён на ПК. Для запуска должен быть доступен локальный канал Docker `npipe:////./pipe/docker_engine`. Не предоставляйте доступ к Docker API через TCP для Bridge.
2. Подготовьте доверенный базовый образ с PowerShell по адресу `/usr/bin/pwsh` и нужными инструментами. Для веб-проверок поместите зависимости в `/opt/bridge/web-node_modules`, а SHA‑256 соответствующего `web/package-lock.json` в `/opt/bridge/web-package-lock.sha256`. Для браузерных тестов также установите браузеры Playwright и системные библиотеки внутри образа. Для Android подготовьте JDK 17, Android SDK, Gradle, а также заполненный кеш `/opt/bridge/gradle-cache`; рецепт использует штатные Gradle-задачи в гостевой системе. Проверьте, что UID 10001 может читать этот инструментарий. Секреты, учётные данные и релизные ключи в образ не включайте.
3. Из каталога Bridge соберите слой-обёртку из известного локального базового образа. На машине с доступным Docker выполните `docker build --pull=false --build-arg BASE_IMAGE=<проверенный-локальный-образ> -t codex-bridge-checks:local -f checks/Dockerfile checks`, затем `docker image inspect --format '{{.Id}}' codex-bridge-checks:local`.
4. В локальном `projects.json` добавьте на верхнем уровне `"buildRunner": { "dockerExecutable": "C:/Program Files/Docker/Docker/resources/bin/docker.exe" }`. Для проекта добавьте `"buildRunner": { "imageId": "sha256:<64 hex>", "inputs": ["web/package.json", "web/package-lock.json", "..."] }`. Вместо многоточия укажите проверенный список относительных путей исходников, тестов, ресурсов и конфигурации сборки. Файлы из списка могут быть незакоммиченными. Кэши, базы и пользовательские данные в список не включайте. В нужных записях `directEngineering.localChecks` добавьте `recipe` из перечня ниже и при необходимости `timeoutSeconds` от 1 до 1800. Для новой зависимости требуется обновить локальный образ и его ID.
5. Первую проверку выполните на синтетическом проекте. Убедитесь, что ответ показывает реальный выход команды и подтверждённую очистку контейнера. После регистрации проверка запускается без отдельного согласования каждого вызова. Чтобы отозвать разрешение, удалите `buildRunner` у проекта. Активную проверку предварительно отмените.

Рецепты используют `typecheck`, `unit-tests`, `web-build`, `browser-tests`, `android-debug-build` и `android-unit-tests`. Только снимок выбранных файлов передаётся в контейнер как папка для чтения. Сеть отключена, запуск идёт от UID 10001 без Linux capabilities, с ограничениями памяти, CPU и числа процессов. Запись возможна внутри гостевого контейнера. Ключ туннеля, сеансы Codex, пользовательские папки и настройки Git на хосте не монтируются. Фиксированные параметры запуска соответствуют штатным параметрам Docker. [Docker run](https://docs.docker.com/reference/cli/docker/container/run/)

`list_build_artifacts` с `checkRunId` возвращает результаты проверенного запуска. Копирование требует совпадающего SHA‑256 и использует существующий локальный каталог разрешённого экспорта. Архив Docker разбирается как один ожидаемый обычный файл без распаковки путей на хосте. Для прежних внешних сборок по-прежнему можно вызвать этот инструмент без ID запуска.

Если исполнитель отсутствует, статус `unavailable` сопровождается штатной инструкцией. На этом ПК встроенная песочница Codex не запустилась при проверке службы подготовки, WSL вернул ошибку регистрации, Docker и Windows Sandbox не обнаружены. Bridge сохраняет запасной путь через обычный Codex или уже доверенный владельцем локальный запуск. Выход команды, результаты тестов и успешную сборку следует сообщать только после её фактического выполнения.

## Bridge 1.6 · перенос и восстановление

- Для точечных правок используйте `prepare_text_edits` с ревизией снимка, исходным SHA‑256 файла и независимыми однозначными заменами. Неизменённые байты, BOM и вид переводов строк сохраняются. `prepare_patch` остаётся доступен для полного содержимого, создания и удаления.
- При переносе Git проверяет применимость патча и атрибуты. Bridge записывает согласованные байты во временный соседний файл и заменяет конечный файл. Поэтому `core.autocrlf` и `eol` Git не меняют физические байты снимка во время записи. Для текстовых файлов с внешним фильтром или `working-tree-encoding` перенос запрещён. Git продолжает применять свою нормализацию при staging. Полное содержимое в `prepare_patch` задаёт ожидаемые байты явно.
- `list_project_operations` перечисляет операции. `inspect_project_operation` и `get_project_operation` показывают SHA‑256 исходного, ожидаемого и фактического содержимого, а также отдельный хеш нормализованного текста. `recover_project_operation` сначала принимает `operationId`, `expectedHead`, контрольную сумму актуального просмотра и действие `confirm`, `continue` или `rollback`. Для выполнения отправьте тот же запрос с `previewOnly: false`. Подтверждение сохраняет уже записанные байты в журнале, проверив их повторно. При конфликте файлы остаются доступными для анализа, а исходный патч можно посмотреть через `get_workspace_diff` даже если экспорт для применения заблокирован. После частичного сбоя состояние сохраняется в журнале.
- `read_project_files` возвращает доступные файлы и отдельные ошибки на путь. `readOnlyFiles` расширяет только чтение. Git-конфигурация рабочего дерева и файлы Actions, разрешённые на чтение, защищены от редактирования Bridge. `get_project_capabilities` показывает включённые разрешения и незавершённые операции.
- `list_project_changed_files`, `get_project_staged_diff` и `get_project_sync_status` дают отдельное представление статуса. Параметр `live: true` получает фактический SHA ветки закреплённого HTTPS remote. `fetch_project_remote` обновляет только её локальную tracking-ссылку. Существующие `create_project_commit` и `push_project_changes` работают с собственной операцией Bridge. Автоматический pull и отправка произвольного локального HEAD этой версией не включены.

### GitHub Actions и релизы

Используйте `list_project_ci_runs` с точным SHA для публичных запусков Actions, включая запуски от push. Для релизных запусков локальный владелец закрепляет `workflow.releaseWorkflows.sign` и `workflow.releaseWorkflows.publish` с полями `file` и `sha256` файла workflow из Git. Bridge использует существующую авторизацию Git Credential Manager для закреплённого GitHub-репозитория. Токен не возвращается через MCP. Для подписи вызовите `preview_release_dispatch` с `kind: "sign"`, `sign: true` и `expectedHead`. По явному поручению владельца примените превью через `apply_release_dispatch`, передав `dispatchId`, `checksum` и `confirmDispatch: true`. GitHub продолжает требовать одобрение защищённого окружения. `get_release_dispatch_status` сверяет фактические workflow, ветку и SHA. GitHub принимает имя ветки и не предлагает атомарное условие на SHA при dispatch. После подтверждения отправки не повторяйте её автоматически при сетевой ошибке.

Найдите подготовленный черновик через `get_project_release_draft` по `tag` и `expectedHead`. Для `kind: "publish"` превью принимает `releaseId`, `tag`, `expectedHead` и `assetSha256`. Bridge повторно сверяет, что черновик указывает на этот коммит и содержит единственный загруженный файл с указанным хешем. Публикация выполняется самим разрешённым workflow GitHub после отдельного явного поручения владельца. [GitHub Actions API](https://docs.github.com/en/rest/actions/workflow-runs)

У FableShot обычные проверки находятся в `ci.yml` и `android-ci.yml`. Подготовка релиза использует `android-release.yml`. Опция `sign` включает защищённое подписание и в текущей ветке может подготовить черновик с ID релиза и SHA‑256. Сверяйте SHA запуска и хеш APK с итогом workflow. Отдельный `pages.yml` принимает `release_id` и публикует. Запуск подписи и публикации производится владельцем по их отдельным разрешениям в GitHub. Bridge не создаёт и не меняет токены, ключи или защищённые окружения. Локальные проверки используют существующий исполнитель 1.5.1 и состояние его настройки.

## Bridge 1.7 RC1 — проверка изображения и App Server

`probe_mcp_image` не принимает параметров и возвращает один нативный MCP-блок `image/png`. Случайные шесть цифр присутствуют только в пикселях. В основном чате FableShot обновите действия существующего Codex Bridge Tunnel, вызовите `get_bridge_info`, затем `probe_mcp_image` один раз. Попросите назвать цифры в порядке слева направо по изображению. Отдельно отметьте, виден ли сам снимок в Web и на телефоне. При ошибке сохраните сообщение клиента и повторите в новом сеансе после обновления действий.

Вспомогательная локальная проба с указанием пути к установленному исходному проекту Bridge:

```powershell
node "C:/path/to/Codex Bridge/checks/probe-app-server.mjs" (Get-Command codex.exe).Source --named-profile
```

Запускайте её из отдельного пустого каталога, передав абсолютный путь к скрипту Bridge. Проба создаёт синтетические данные рядом с текущей директорией, использует отдельный CODEX_HOME, постоянную команду и локальный временный порт. Она не отправляет `turn/start`.

На Windows с Codex CLI 0.171.0-alpha.13.2 обычная `workspaceWrite` позволила прочитать синтетический файл вне рабочего каталога. Именованный профиль чтение и запись вне каталога заблокировал, при этом разрешил запись внутри. При отключённом наследовании окружения нужны `SYSTEMROOT` и `WINDIR`. С именованным профилем подтверждены отсутствие синтетических секретов в окружении, получение stdout, код 7, таймаут с кодом 124, остановка дочернего процесса и `command/exec/terminate`. В этой конфигурации соединение по loopback блокировалось как к хосту, так и внутри обычной проверки. Это результаты синтетических проб, а не измерение полноценной изоляции FableShot или квоты аккаунта.

Интерактивный локальный предпросмотр должен использовать отдельную проверенную границу для пары dev-сервер + браузер. Права на сеть песочницы для этой пробы не расширялись. Подключение проектных команд к App Server и выполнение Git-операций из плана 1.7 не входят в RC1.

## Bridge 1.7 RC2 — проверки проекта и визуальный предпросмотр

Через туннель для PNG используйте нативный блок из `content_items`. Поле `content` может содержать только уведомление о мультимодальном результате.

### Проверки FableShot через App Server

`list_project_checks` показывает зарегистрированный исполнитель по каждому рецепту. `run_project_checks` принимает `projectId` и точный `expectedHead` или `workspaceId` и точный `revision`. Затем используйте `get_check_status`, `get_check_results`, `get_check_logs` и `cancel_check`. В результате сохраняются Git HEAD, номер снимка при наличии, SHA‑256 зарегистрированных входов, статус, код выхода и источник выполнения.

На Windows App Server выполняет только `typecheck`, `unit-tests` и `web-build` по фиксированным командам. Указывается локально проверенный абсолютный путь и SHA‑256 Codex CLI в `buildRunner.appServer` (поля `executable`, `checksum`). Политика проекта задаёт каталог доверенных автономных зависимостей и SHA‑256 существующего lockfile в `buildRunner.appServer` (поля `dependencies`, `lockfileSha256`), а также явный манифест `buildRunner.inputs`. Используется отдельный CODEX_HOME, временная копия входов и именованный MXC-профиль без сети. Git-репозиторий, профили Codex и пользовательские npm-настройки не монтируются. Обновление двоичного CLI требует подготовки владельцем. Для автоматической подготовки npm включите проектный `buildRunner.dependencyCache`. Проекты без этого параметра используют прежнюю проверку полного SHA‑256 lockfile. Рецепт `web-build` собирает Vite, готовит автономные ресурсы и регистрирует `web.zip`.

### Кеш npm-зависимостей

`buildRunner.dependencyCache.update` принимает `offline` или `public_registry`. Первый вариант переиспользует готовые установки. Второй, для Trusted Developer, разрешает автоматическую подготовку нового графа из публичного npm registry. Владельцу не нужно обновлять кеш при повышении версии приложения. Fingerprint учитывает дерево npm v3 lock, URL и SHA‑512 каждого пакета, поля манифеста установки, фиксированные параметры `npm ci` и среду исполнения. Версия корневого приложения исключена. `checkedSourceHash` по-прежнему включает точные исходные файлы и версию приложения.

Для Windows укажите `windowsNpm.script` и `windowsNpm.checksum` для локального доверенного `npm-cli.js`, расположенного вне репозиториев. Для переиспользования ранее созданной установки укажите `seed.manifest`, `seed.lockfile` и `seed.sha256`. Bridge сверяет сохранённый lockfile и граф с установленным набором. Для прежней Windows-установки также укажите `seed.windowsRuntime` с исходными `platform`, `architecture`, `node` и `abi`. При смене среды Windows подготовит отдельный набор. Для Docker целевой fingerprint дополнительно включает ID закреплённого базового образа. Изменившийся граф создаёт отдельный образ с тем же базовым инструментарием. Замена системных инструментов, Chromium или SDK остаётся локальной настройкой владельца.

В подготовку попадают только очищенные npm-манифесты. Lifecycle-скрипты, произвольные реестры, локальные зависимости, workspaces и проектные `.npmrc` исключены этой политикой. Проверки продолжают выполняться без сети. Windows-каталог и квитанция Docker публикуются атомарно после завершения подготовки. Результат проверки сообщает `dependencyFingerprint`, `dependencyCache` и при отказе код вида `NPM_…`.

`reviewedInputs` предназначен для точечного подтверждения ложных срабатываний проверки секретов. Каждая запись указывает путь из манифеста и SHA‑256 конкретного файла. Любое изменение его байтов требует повторной проверки владельцем, если поиск по-прежнему находит совпадение. Для основного рабочего каталога HEAD относится к базе, а SHA‑256 описывает реально проверенные байты, включая незакоммиченные правки. Незарегистрированные файлы не включаются.

### Playwright

`start_browser_preview` принимает `workspaceId`, точный `revision`, `checkId: "visual-preview"` и объект `preview`. Внутри одного запуска сохраняется браузерный сеанс. Для следующего запуска повторите предыдущие действия, которые нужны для воспроизведения состояния. Отправляйте только тестовые значения. Например:

```json
{
  "workspaceId": "<workspace-ID>",
  "revision": 0,
  "checkId": "visual-preview",
  "preview": {
    "device": "mobile",
    "theme": "light",
    "fixture": "synthetic-trainings",
    "actions": [
      {"kind":"click","target":{"testId":"nav-history"}},
      {"kind":"click","target":{"testId":"session-synthetic-second"}},
      {"kind":"inspect"},
      {"kind":"screenshot"},
      {"kind":"viewport","width":390,"height":844},
      {"kind":"theme","color":"dark"},
      {"kind":"screenshot"}
    ]
  }
}
```

По ID запуска дождитесь готовности через `get_check_status`. `get_preview_report` без `actionIndex` показывает выполненные шаги, ошибки браузера и сети. С `actionIndex` возвращает конкретный шаг, в том числе ограниченные DOM и ARIA для `inspect`. `get_preview_image` принимает `checkRunId` и одно из имён снимков `preview-1.png` … `preview-4.png`, указанных в отчёте. Рецепт `browser-tests` остаётся отдельной регрессионной проверкой.

На Windows MXC блокирует loopback. Для `visual-preview` и `browser-tests` нужна отдельно зарегистрированная среда с собственным loopback. В RC2 поддерживается существующий необязательный Linux Docker-исполнитель с локальным образом, закреплённым по SHA‑256. Образ должен включать актуальные файлы из `checks/Dockerfile`, доверенные зависимости проекта и Chromium Playwright. Контейнер не публикует порты и запускается с `--network none` под UID 10001. Chromium работает внутри границы контейнера. Для запуска на Windows необходим доступный Docker Linux engine и зарегистрированный образ.


## Bridge 1.7 RC3 — Git previews and browser image preparation

### Git

`preview_git_action` принимает `projectId` и вложенный объект `action`. `apply_git_action` принимает возвращённые `actionId` и `checksum`. Просмотр действует 15 минут. `get_git_action` возвращает состояние, итог и постраничный список выбранных файлов через `nextOffset`. В `get_project_git_status` передайте `nextCursor` неизменным, чтобы прочитать следующую страницу. При изменении списка путей или Git HEAD начните с первой страницы. Действующие инструменты переноса и коммита рабочей копии сохраняются.

- `{"kind":"pull","expectedHead":"<HEAD>","expectedTrackingHead":"<FETCHED-SHA>"}`. Сначала вызовите `fetch_project_remote` и проверьте возвращённый `trackingHead`. Для применения нужны чистый индекс и рабочая папка, та же tracking-ссылка и движение вперёд по истории. Bridge использует точный загруженный SHA, сохраняет игнорируемые файлы и прерывает операцию при конфликте.
- `{"kind":"commit","expectedHead":"<HEAD>","paths":["web/src/exercise-rank.css"],"message":"Describe the exact change"}`. Выберите до 1000 разрешённых изменённых путей без уже подготовленных staged-правок. При необходимости передайте `operationIds` для удаления дерева, копирования ресурса или правки CI/CD. По умолчанию Bridge находит применённые структурные операции того же проекта и HEAD. Содержимое и индекс привязаны к checksum превью. Временный индекс формирует только выбранное дерево. Независимые staged и unstaged изменения сохраняются.
- `{"kind":"push","expectedHead":"<HEAD>"}`. Просмотр показывает исходящие SHA, файлы и текущий SHA на закреплённой ветке. Поддерживается линейный fast-forward исходящих изменений, включая наборы, сохранённые Bridge с разрешёнными бинарными и структурными правками. В Trusted Developer после явного поручения на push вызовите `apply_git_action` с теми же ID и checksum и `confirmPush: true`. Локальное подтверждение остаётся доступно владельцу.

```powershell
node "C:/Users/your-user/.codex/plugins/codex-bridge/dist/index.mjs" approve-git-push <actionId> <checksum>
```

При прерывании во время записи остановитесь и проверьте `get_git_action`, текущую ветку, индекс и состояние удалённой ветки. Bridge сохраняет незавершённую операцию и блокирует новую запись, пока владелец не разберёт состояние. После ручной сверки `resolve-git-action <actionId> <observedHead>` фиксирует результат проверки. Команда восстановления не меняет Git HEAD и файлы.

### Подготовка изолированного браузерного исполнителя

В Windows требуется работающий локальный Docker Linux engine. Перед его установкой проверьте **Диспетчер задач → Производительность → ЦП → Виртуализация**. WSL 2 и Hyper-V требуют аппаратной виртуализации. При отсутствии исполнителя Bridge возвращает `unavailable` и не запускает браузер в обычной сессии Windows. Настройки App Server сохраняются.

`checks/Prepare-BrowserImage.ps1` подготавливает локальный образ из закреплённых образов Node, PowerShell и Playwright. В контекст передаются манифесты разрешённых публичных npm-пакетов и скрипты Bridge. Установка зависимостей в образ выполняется без lifecycle-скриптов. Перед выдачей ID образа проба проверяет реальный Chromium, собственный loopback и PNG с отключённой внешней сетью.

```powershell
& "C:/path/to/Codex Bridge/checks/Prepare-BrowserImage.ps1" -Web "C:/path/to/FableShot/web"
```

После успешной пробы добавьте полученные поля `DockerExecutable` и `ImageId` в существующую локальную политику по ключам `buildRunner.dockerExecutable` и `projects[fableshot].buildRunner.imageId`. Сохраните настройки App Server в обоих объектах. Файлы приложения, его локальное окружение и ключи в образ не входят. На этом ПК Docker Desktop использует WSL 2. Проверьте Docker Desktop и личный туннель после перезагрузки. Предпросмотр FableShot проверен через туннель с тестовыми тренировками и двумя PNG.

После регистрации выполните сценарий RC2 с синтетическими тренировками. Укажите `workspaceId` и точную ревизию, проверьте `get_preview_report`, затем вызовите `get_preview_image` для каждого нужного снимка и передайте нативный блок из `content_items` в визуальный контекст. Отдельно запустите `browser-tests` через `run_project_checks` на той же ревизии. Сверьте `checkedSourceHash`, код выхода и JUnit-артефакт.

В RC4 браузерные E2E запускаются с одним рабочим процессом Playwright. Для контейнера E2E включён Docker init и установлен предел 512 процессов и потоков. Исходники подключаются на чтение, внешний сетевой доступ отключён. Если тесты завершаются ошибкой, Bridge сохраняет JUnit, когда Playwright успел сформировать отчёт.

### Новые файлы в снимке проверок

Политика проекта может указать `buildRunner.workspaceSourceRoots` внутри уже разрешённых каталогов чтения. Bridge добавляет в снимок новые файлы JavaScript, TypeScript, CSS и SCSS из указанной ревизии рабочей копии. Для добавления по-прежнему нужны разрешения на создание и редактирование пути. Существующие файлы берутся по манифесту. Bridge отклоняет новые файлы, если их путь уже занят в основном проекте, и указывает путь в ошибке. Файл вне манифеста, восстановленный до исходных байтов, не блокирует проверку.


### Trusted Developer

Локальный владелец включает профиль для проекта полем `trustedDeveloper: true`. Профиль расширяет доступ к обычным текстовым файлам проекта. Действующие проверки секретов, защищённых путей, ссылок, размера и локальной политики остаются частью каждой операции.

Для прямой правки вызовите `prepare_patch` с `projectId`, `expectedHead` и списком `changes`. Для каждого файла укажите `path`, полное `content` и `expectedHash`. Для нового файла передайте `expectedHash: null`. Затем вызовите `apply_patch` с полученным ID и контрольной суммой. Создание отдельной рабочей копии вручную не требуется. Bridge ведёт журнал существующего механизма переноса и возвращает `operationId`. Прямое удаление не входит в этот контракт. Обычные рабочие копии доступны для независимых экспериментов.

Сборочный снимок в Trusted Developer включает зарегистрированные входы и автоматически обнаруженные файлы в `workspaceSourceRoots`. Bridge учитывает Git-игнорирование неотслеживаемых файлов и накладывает изменения выбранной ревизии. Для новых файлов в этих каталогах отдельная запись в манифесте не нужна. Исполнение по-прежнему использует зарегистрированные рецепты, отмену и таймауты проверки. Предпросмотр управляет браузером и локальным dev-сервером в изолированном контейнере. Публикация Git требует отдельного подтверждения.

### Проверки, ревью и поиск в 1.7.0-rc.14

`describe_bridge_tool` возвращает схему MCP и примеры вызовов. Без аргументов он перечисляет инструменты. Передавайте поля проверки на верхнем уровне.

```json
{"workspaceId":"<workspace-id>","revision":2,"checkId":"typecheck"}
```

```json
{"projectId":"fableshot","expectedHead":"<full-git-head>","checkId":"browser-tests","selection":{"file":"web/e2e/android-updates.spec.ts","workers":2}}
```

Для патчей используется `baseRevision`. Для тестов рабочей копии используется `revision`. Для локального checkout требуется полный `expectedHead`. `checkedSourceHash` относится к байтам, фактически переданным исполнителю. Если источники изменились во время проверки, результат помечается `potentiallyStale`.

Очередь сохраняется в SQLite. У App Server и Docker отдельные слоты. `wait_for_check` возвращает результат по готовности или текущий статус через заданный таймаут. `get_check_logs` можно читать по `nextOffset` во время выполнения. Состояние `cleaning_up` видно до завершения. Прерванную проверку Bridge помечает как недоступную и повторяет очистку контейнера по его записанному имени. Новый запуск требует отдельного вызова.

Для выборочных E2E передайте `selection.file` и при необходимости буквальный фрагмент заголовка в `selection.name`. `repeat` принимает от 1 до 5, `workers` от 1 до 3. Для повтора упавших тестов передайте только `selection.failedFromCheckRunId` из предыдущего прогона того же проекта с сохранённым отчётом. Полный прогон запускается без `selection`. В отчёте доступны JUnit XML, вывод и диагностический архив Playwright при наличии. Bridge хранит до 256 КиБ на поток и явно помечает обрезку. Общий предел сохранённых логов и артефактов составляет 16 ГиБ. При заполнении очередь перестаёт принимать новые проверки. Результаты остаются доступны владельцу для локального архивирования.

`search_project_code` возвращает `nextCursor`. Передайте его с теми же параметрами, даже если на первой странице нет совпадений. `complete` подтверждает завершение сканирования, а `inventoryIncomplete` указывает на предел обхода дерева. При изменении ревизии снимка начните поиск заново.

`list_workspaces` показывает `open`, `stale_open`, `applied` и `archived`. При просмотре списка Bridge архивирует старые рабочие копии, если точная ревизия уже перенесена и с ней нет незавершённых операций. Архивация сохраняет снимок, отчёты и артефакты.

Git для ревью задаётся абсолютным локальным путём `gitExecutable`. Если Git поставлялся вместе со средой Codex, проверьте его путь после обновления среды. Ревью использует собственный индекс, а при сбое сообщает этап Git и причину. Подготовка снимка проходит без модельного вызова. `start_review` запускает выбранную модель после подготовки.

Android на Windows требует отдельной приёмки. Необязательная конфигурация `buildRunner.android` задаёт пути к SDK, JDK 17, Gradle, выделенному кешу зависимостей и PowerShell с SHA-256. Для Capacitor также требуются JDK 21, офлайн-дистрибутив Gradle wrapper, npm и зарегистрированные входы для проектного скрипта `web/scripts/build-android.ps1`. Кеш должен содержать только зависимости Gradle `modules-2` без записей блокировки и пользовательских настроек. Сборка выполняется по зафиксированному снимку без сети и релизных ключей. На текущем Windows MXC Gradle не смог соединиться со своим локальным daemon даже в режиме `--no-daemon`, который всё равно создал одноразовый JVM-процесс. До успешной приёмки оставляйте соответствующий `recipe` незарегистрированным. Linux-образ с Android SDK и приватным loopback остаётся альтернативой для нативных проверок.

После сборки обновите манифест и bundle в проекте и установленном пакете, сохранив установленный `mcp.json` со своими параметрами. Проверьте доступность указанного там Node, локального Git и совпадение SHA-256 двух bundle. Перезапустите существующий персональный туннель командой `pwsh -NoProfile -File .\tunnel\Manage-CodexBridgeTunnel.ps1 Restart`, затем вызовите `get_bridge_info` и `describe_bridge_tool` из ChatGPT.

### Android-проверки в 1.7.0-rc.15

Bridge использует отдельный, закреплённый по ID Android-образ Docker Linux. Контейнер запускается с `--network none`, собственным loopback, UID 10001, без дополнительных capabilities и с ограничениями памяти, CPU и процессов. В контейнер передаётся только снимок разрешённых файлов на чтение и параметры зарегистрированного рецепта. Gradle работает в режиме `--offline`, читает выделенный кеш зависимостей, создаёт свои рабочие каталоги внутри контейнера и может соединяться со своими дочерними JVM по локальному loopback. Установленные инструменты Windows MXC и Web-исполнители сохраняют свои политики.

На Windows контрольное соединение с `127.0.0.1` успешно вне MXC и получает `EACCES` внутри действующего именованного профиля. Gradle с `--no-daemon` запускает одноразовый daemon для заданных JVM-параметров и завершается с `SocketException: Permission denied: getsockopt`. Docker на этой машине уже работает в WSL2. Отдельный неограниченный WSL-дистрибутив и локальный процесс Windows не предоставляют тех же границ для сети и файлов без дополнительной настройки.

Для локальной подготовки образа запустите `checks/Prepare-AndroidImage.ps1` с путями к `web`, выделенному кешу зависимостей Gradle и каталогу проверенных архивов. Имена и SHA-256 архивов перечислены в скрипте. Образ использует JDK 17 для нативного проекта, JDK 21 для Capacitor, Android SDK 36, Build Tools 35.0.0 и 36.0.0, дистрибутивы Gradle 8.14.3 и 9.3.1. Версию Gradle определяет `gradle/wrapper/gradle-wrapper.properties` из снимка. Wrapper не скачивает дистрибутивы во время выполнения. Ключ `-WarmFableShotLint` при подготовке кеша загружает JVM-вариант DataStore и Android Lint 32.1.1 через отдельный синтетический Gradle-проект. Обновление lockfile или версий Gradle, SDK и AGP требует отдельно провизировать и проверить новый образ.

В локальной политике проекта укажите `buildRunner.androidDocker.imageId`, точные `inputs` и `sourceRoots` для нативного Android, а также `capacitorInputs` и `capacitorSourceRoots` для Capacitor. `debugMode` задаёт тип сборки APK, `testMode` задаёт тип проекта для тестов и Lint. Пресет `layout: "fableshot"` применяется только к этому проекту и сохраняет локальные Java-плагины, разрешения и атрибуты debug-приложения. Иконка берётся из `web/native/android/fableshot_icon.png`. Добавьте этот путь в `capacitorInputs` и укажите закреплённый образ с актуальным скриптом `checks/run-android-check.mjs`. Capacitor выполняет Web build и добавляет либо синхронизирует Android-проект внутри одноразового снимка. Для других проектов используется `layout: "standard"`. Регистрируйте в `directEngineering.localChecks` только проверенные рецепты. `android-instrumented-tests` требует отдельного образа с авторизованным внутриконтейнерным эмулятором и локальной политики `instrumented: true`. Подключение устройства хоста и установка APK в рецепты Bridge не входят.

Вызовите `list_project_checks`, затем `run_project_checks` для нужного Android-рецепта с `projectId` и полным `expectedHead` либо с `workspaceId` и `revision`. `wait_for_check` возвращает результат или текущую стадию. Вывод доступен через `get_check_logs`. `get_check_results` указывает SHA-256 снимка, версию приложения, счётчики JUnit, структурированные ошибки компиляции и подтверждение очистки. В `list_build_artifacts` доступен debug APK, XML тестов или отчёты Lint. Для локального экспорта APK передайте `copy: {"path":"app-debug.apk","checksum":"<SHA-256 из метаданных>"}` вместе с `projectId` и `checkRunId`. Bridge сверяет контрольную сумму перед записью в разрешённый каталог экспорта.

### Проверки, перенос и архивы в 1.7.0-rc.16

`get_check_status` и `get_check_results` возвращают `queuedMs` и `timingsMs`. Стадии измеряются отдельно для проверки политики, чтения и хеширования снимка, записи снимка, подготовки зависимостей App Server, старта исполнителя, выполнения, повторной проверки источников, сбора артефактов и очистки. Playwright дополнительно возвращает `browserTimingsMs` с фазами внутри контейнера. Значения старых прогонов могут отсутствовать.

В локальной настройке `buildRunner.dockerParallelism` укажите от одного до трёх контейнеров. Перед параллельным запуском Bridge проверяет ресурсы Docker и свободную память Windows. Если ресурсов недостаточно или очистка ранее запущенного контейнера ещё не подтверждена, проверки остаются в очереди. Playwright принимает до шести workers при достаточной ёмкости Docker. Ошибка подготовки Docker возвращает классифицированный `errorCode`. Тесты после ошибки автоматически не перезапускаются.

`directEngineering.checkProfiles` задаёт профили проверок. Каждый профиль перечисляет `checkId` и массив обязательных предшественников `after`. `run_check_profile` принимает `profileId` с парой `projectId` и `expectedHead` либо `workspaceId` и `revision`. `get_check_profile_status` показывает результат группы и ID отдельных проверок. Зависимая проверка ожидает успешного результата, а изменение входов делает запланированный снимок недействительным. Профили выполняют каждый рецепт отдельно. Начиная с RC19 старые запущенные версии Bridge не могут забрать новые задания из общей очереди. В MCP состояние ожидания по-прежнему называется `queued`.

`apply_workspace_to_project` переносит всю выбранную ревизию одной журналируемой операцией, в пределах существующего лимита размера снимка. `diffTruncated` и `patchBytes` относятся к отображению. Список файлов и контрольные суммы включают все изменения. `prepare_workspace_export` показывает `checkEvidence` только для успешного прогона того же workspace и ревизии с совпадающими текущими HEAD и хешем входов. Выборочный браузерный прогон сохраняет в квитанции условия выборки.

Локальный владелец может исключить пути через `archivedPaths`. Исключения действуют на обычное чтение, поиск, ревью и входы проверок. Настройки остаются в локальной политике владельца. Они не изменяют Git и файлы проекта.

`preview_project_archive` выбирает существующие рабочие версии разрешённых файлов, включая незакоммиченные правки и разрешённые неотслеживаемые файлы. Сверьте список и число исключений. При `state: "ready"` вызовите `apply_project_archive` с `archiveId`, `checksum` и тем же `expectedHead`. Bridge заново проверяет текущую локальную политику, HEAD, индекс и содержимое. Параметр `gitBranch: true` также создаёт локальную ветку `bridge-archive/<id>` с деревом выбранных файлов и исходным HEAD в качестве родителя. Операция сохраняет текущую ветку и индекс. Если файл имеет разные staged и unstaged версии, архив содержит рабочую версию, а staged версия остаётся в индексе.

`get_project_archive_status` проверяет SHA‑256 экспорта, хеш каждого извлечённого файла и Git-ссылку, если она запрошена. `restorable` сообщает, можно ли восстановить экспорт, а `branchVerified` подтверждает локальную ветку. `restore_project_archive` принимает ту же квитанцию и `archiveSha256`, повторно проверяет текущую политику для каждого файла и восстанавливает байты в разрешённый каталог экспорта. Повторный MCP-вызов сверяет уже восстановленные файлы. События применения и восстановления содержат `authorization: "local_project_policy"`. Локальные команды остаются доступны владельцу.

```powershell
node .\plugins\codex-bridge\dist\index.mjs save-project-archive <archiveId> <previewChecksum>
node .\plugins\codex-bridge\dist\index.mjs restore-project-archive <archiveId> <archiveSha256>
node .\plugins\codex-bridge\dist\index.mjs apply-structural-operation <operationId> <previewChecksum>
node .\plugins\codex-bridge\dist\index.mjs recover-structural-operation <operationId> <previewChecksum>
```

`preview_structural_operation` принимает `projectId`, точный `expectedHead` и одну из операций. При `state: "ready"` передайте `operationId`, `checksum` и `expectedHead` в `apply_structural_operation`. Эти же поля принимает `recover_structural_operation`. Текущие разрешения проверяются при применении и восстановлении. Превью действует 30 минут. `get_structural_operation` показывает состояние и журнал.

- `copy_binary` и `move_binary` требуют точных путей из `binaryResources` для источника и назначения. Назначение должно быть свободно.
- `rename_tree` и `remove_tree` требуют `archiveId` и `archiveSha256`. Каждый физический файл дерева должен совпасть с проверенным архивом. Если есть непокрытые, игнорируемые или запрещённые файлы, операция останавливается. Windows должен позволять атомарное перемещение на одном томе между проектом и хранилищем Bridge. Исходное дерево сохраняется в хранилище Bridge либо в проверенном новом каталоге.
- `write_workflow` принимает точный путь из `workflowWriteFiles`, ожидаемый SHA‑256 и новый текст YAML. При создании передайте `expectedSha256: null`. Обычные операции редактирования по-прежнему защищают эти файлы.
- `update_project_policy` меняет указанные поля проекта после локального подтверждения владельца. Через MCP доступно превью, применение и восстановление выполняются локальными командами. `archivedPaths`, `binaryResources`, `structuralTextFiles`, `workflowWriteFiles` и `localChecks` заменяются целиком при передаче. `structuralTextFiles` разрешает точные пути к обычным исходникам для структурных операций, например Kotlin-файл в пакете `backup`. Проверки содержимого действуют и для этих файлов. `localChecks` принимает зарегистрированные рецепты Bridge и проверяет ссылки из профилей.

Восстановление сравнивает текущий HEAD, индекс и состояние затронутых путей с квитанцией. При конфликте с более свежими правками операция остаётся в `recovery_required`, а резервные байты доступны владельцу. Для архивации дерева сначала оставьте локальные файлы вне перемещаемого дерева, затем сделайте архив, проверьте его и только после переноса зарегистрируйте `archivedPaths`.


### Переиспользование Web-сборок

Браузерный и Android Docker-образы берут Node из одного закреплённого образа и фиксируют SHA‑256 `web/package-lock.json`. Браузерные проверки и Capacitor сейчас каждый запускают Web-сборку внутри своего снимка. Артефакт `web.zip` уже снабжён SHA‑256, HEAD и `checkedSourceHash`. Достаточный ключ общего локального кеша должен дополнительно учитывать манифест Web-входов, образ и его архитектуру, версию рецепта и переданные параметры Vite. Для потребителей следует сверять ключ и хеш содержимого, распаковывать только обычные файлы в одноразовый каталог, а при несовпадении собирать заново. Gradle имеет отдельный механизм кеширования задач. Переиспользование Web-выходов требует проверки одинаковых файлов из двух чистых сборок, прогона браузерных тестов и сборки Capacitor с этим артефактом. Общий кеш в RC17 выключен. Для Playwright по умолчанию остаётся один worker.

### Диагностика запуска модели Codex в Windows

После перезапуска туннеля проверьте `ask_codex` на `bridge-demo` в режимах `inline` и `agent`. RC8 передаёт системный диск Windows в окружение запуска CLI и App Server. Именованный профиль MXC продолжает задавать разрешённые пути и отключать сеть для запускаемых команд.

В `get_task_result.result` код `CODEX_MXC_HOST_SYSTEM_DRIVE_MISSING` указывает на отсутствие системного диска в окружении запуска. `CODEX_MXC_STARTUP_FAILED` описывает другие отказы инициализации MXC, а `CODEX_CONFIG_REJECTED` относится к конфигурации запуска и профилю разрешений. Поле `errorDetail` содержит краткое описание распознанной причины, составленное Bridge.


### Ожидание существующих операций

`wait_for_task({ taskId, timeoutMs })` и `wait_for_check({ checkRunId, timeoutMs })` возвращают итоговый результат, как только операция заканчивается. При истечении времени возвращается свежий статус с `waitTimedOut: true`. Повторите вызов с тем же ID, чтобы продолжить ожидание. Диапазон `timeoutMs` от 0 до 15000 мс, по умолчанию 15000 мс. Значение 0 возвращает текущий статус сразу.

Bridge получает событие завершения от своего процесса. Если операцию ведёт другой процесс Bridge, состояние сверяется с общей базой раз в 1,5 секунды. Отмена MCP-запроса освобождает ожидание. Сама операция продолжает выполняться. Вызовы ожидания не запускают сборку или модельный ход.


For Docker cold starts, Bridge briefly retries the read-only engine probe and allows up to 40 seconds to create the isolated container. A recipe that has started is never retried automatically.

Регистрация проверок Windows MXC, проверка снимка задачи и порядок приёмки RC42.1 описаны в [RC42 / RC42.1](checks/RC42.md).

### Read-only dependencies · 1.7.0-rc.45.1

Include files protected by `readOnlyRoots` or `readOnlyFiles` in workspace or task `files`. A required `requirements.files` entry protected by either policy also enters an isolated task snapshot automatically, including handoffs from a workspace that predates the dependency. Preflight reports the resolved paths as `readOnlyInputs` without invoking the model. Workspace file metadata uses `readOnly: true`.

The isolated runner preserves relative paths and makes the ancestor chain read-only to protect against directory moves. It grants writes to the other selected subtrees. Put new files under a writable subtree. Protected bytes are checked against the baseline. Unchanged dependencies are omitted from integration patches, and a changed dependency makes the checkpoint incomplete and ineligible for automatic import.

### Declared isolated edit output

Pass `outputRoots` to both `preflight_task` and `start_task` when generating files in an isolated checkout. Entries are literal project-relative directories and may have missing components. Existing narrow projects use their owner-local `isolatedOutputRoots`, Freedom Mode and `directEngineering.allowCreate`.

An owner can enable project engineering once per already-authorized Trusted Developer project by adding `"projectEngineering": true` to its `freedomMode` object. Selected ordinary files can use any source language or build-file name within the path policy. Bridge uses strict UTF-8 and secret scanning for text, and its validated resource policy for supported binary output. Existing size limits, read-only Reference roots, owner exclusions and protected paths still apply. The mode authorizes creation and deletion in the isolated checkout and its workspace import. Direct Mode and live repository operations retain their existing policy.

Within project engineering, ordinary code such as `drive-backup.ts` or `DiaryNotesSheet.tsx` can be selected and used to reopen a saved checkpoint. Filename checks still protect private data files and directories, and the content scanner still applies to source code.

For example, select the CAM-05 Reference files in `files` and pass `outputRoots: ["vision-lab/ports/cam05-core"]`. Use `scope` to select existing project inputs. Edits in project engineering mode get write access to selected editable files and the declared output directories. Select the affected ordinary directory in `outputRoots` when the task needs to create, rename or delete files there. The workspace patch workflow also accepts ordinary file additions and deletions at the project root.

The default preflight kind is `edit`. It requires an editable selection or declared output root. Pass `kind: "ask"` to check a read-only question. Prompts convey instructions and confer no permissions. With declared output roots, Bridge verifies output access and protected boundaries in a disposable sandbox before model selection, then checks the staged checkout again before the turn. If the executor is unavailable or refuses a requested grant, preflight returns `output_root_unavailable` and `modelInvoked: false`. Import and patch application recheck current owner policy. A valid no-op edit can finish with an empty checkpoint.

### Local migration and release gate

1. In the owner-maintained next configuration, add `freedomMode.projectEngineering: true` to the existing FableShot and codex-bridge project entries. Keep their root, task and Trusted Developer permissions, account bindings, Reference and exclusion policy, and exact reviewed findings. Keep the existing Freedom Mode byte limits. The setting is off when omitted or false.
2. Verify the exact candidate workspace revision with `list_project_checks`, then use `run_project_checks` for `bridge-build`, `bridge-tests-core` and `bridge-tests`. Rebuild and pin the synthetic CLI first. Use `wait_for_check` and `get_check_results` and record the checked source hash and complete results. On a separate disposable Windows fixture, set `CODEX_BRIDGE_REAL_MXC_OUTPUT_CLI` to the absolute owner-vetted Codex CLI path and `TEMP` and `TMP` to physical fixture scratch. Run `node --test --test-name-pattern "real Windows MXC verifies output" test/stdio.test.mjs` from its built candidate snapshot. Require successful create, edit, rename and delete inside the declared directory and denial of protected Reference writes and ancestor renames. The synthetic CLI checks Bridge orchestration. [Registered check setup](checks/RC42.md)
3. Use the existing owner-local installation plan against the exact accepted package and next config. Record the source, bundle, manifest, native and config digests required by the deployment and retain the rollback record. The owner can give the local maintainer standing authority to install future routine candidates that meet these gates. Use that authority for the installer's existing `-OwnerApproved` switch with each verified manifest digest. Keep the switch and install credentials in the local maintainer workflow. After installation, check the running version, project capability and a model-free preflight. [Installation and rollback](checks/windows/RC44-installation-gates.md) · [Source receipt](checks/bridge-release-source.md)

### Локальные экспериментальные артефакты

Владелец может указать в локальном проекте `"mcpArtifactRoots": ["vision-lab/.cam05-local"]`. Разрешение действует рекурсивно, в том числе для будущих файлов. Прежняя настройка `mcpArtifactFiles` продолжает действовать для индивидуально разрешённых JSON и PNG.

1. Вызовите `list_local_experiment_artifacts` с `projectId`, чтобы получить разрешённые корни. Передайте `path`, чтобы прочитать текущий уровень дерева. Для следующей страницы того же каталога передайте `nextAfter` как `after`.
2. Вызовите `read_local_experiment_artifact` с `projectId` и путём. Для следующей страницы передайте `nextOffset` и полученный `sha256` как `expectedSha256`. Хеш охватывает исходные байты, включая невидимые на странице.
3. JSON, JSONL, Markdown, текст, CSV, HTML и логи передаются как текст. HTML не исполняется. Лимит текста составляет 32 МиБ на исходный файл и 16 000 символов на страницу. Файл проверяется целиком до выдачи страницы.
4. PNG и JPEG возвращаются нативным MCP-блоком. Допускаются файлы до 4 МиБ и изображения до 4096 × 4096. Встроенные комментарии и метаданные отбрасываются. SHA‑256 относится к файлу на диске.
5. Инструменты не меняют права записи, Git и публикации. Защищённые имена, секреты, ссылки и неразрешённые форматы остаются закрытыми.

