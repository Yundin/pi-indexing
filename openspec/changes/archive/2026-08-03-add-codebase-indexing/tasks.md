## 1. Скаффолд расширения

- [x] 1.1 Создать структуру расширения в `~/.pi/agent/extensions/indexing/` (или в репо с установкой туда): `index.ts`, `worker/`, `shared/`, `package.json` с зависимостями (`@lancedb/lancedb`, `web-tree-sitter`, `tree-sitter-wasms`, `chokidar`, `openai`, `ignore`), `npm install`
- [x] 1.2 Перенести tree-sitter query-файлы и markdown-парсер из Kilo Code (MIT) в `worker/parser/` с сохранением attribution в LICENSE/NOTICE
- [x] 1.3 Скелет расширения: экспорт default-функции, регистрация команд `/indexing-on`/`/indexing-off` и тула `semantic_search` (заглушки), проверка загрузки через `pi -e`/`/reload`

## 2. Конфигурация и состояние (indexing-management)

- [x] 2.1 Модуль конфига: чтение/запись `.pi/indexing/config.json` (через `CONFIG_DIR_NAME` от `ctx.cwd`), дефолты (enabled:false, model `openai/text-embedding-3-small`, searchMinScore 0.4, searchMaxResults 50, embeddingBatchSize 60), atomic write
- [x] 2.2 Хелпер авто-игнора: при включении добавить правило `.pi/indexing/` в `.gitignore` проекта, если его нет (idempotent, не трогать другие строки)
- [x] 2.3 Реализовать `/indexing-on`: записать enabled:true, авто-игнор, запустить worker; повторное включение — no-op с notify
- [x] 2.4 Реализовать `/indexing-off`: записать enabled:false, dispose worker + watcher, notify
- [x] 2.5 Lifecycle pi: в `session_start` читать config, при enabled:true запускать индексацию; в `session_shutdown` dispose worker (кэш воркеров по абсолютному пути проекта)

## 3. RPC и worker-каркас

- [x] 3.1 Типизированный RPC-протокол между main и worker (запросы init/search/dispose, события status/error/log), маршрутизация по ключу проекта (по образцу indexing-worker-protocol из кило)
- [x] 3.2 `worker/indexing-worker.ts`: обработка init/search/dispose, сериализация ошибок, постановка запросов в очередь per-project
- [x] 3.3 Клиент worker в main: запуск `worker_threads` через `new URL(..., import.meta.url)`, промисы на запросы, обработка событий в колбэки (status → `ctx.ui.setStatus`, notify при смене состояния)

## 4. Сканирование и фильтрация файлов (codebase-indexing)

- [x] 4.1 DirectoryScanner: обход рабочей директории (glob), фильтрация по расширениям, исключение `.git`/`node_modules`/`vendor`, бинарных файлов и файлов >1MB
- [x] 4.2 Интеграция ignore: загрузка `.gitignore` + `.piignore` (если есть) через `ignore`-библиотеку, применение к скану
- [x] 4.3 Список поддерживаемых расширений из tree-sitter-языков; файлы с неподдерживаемыми расширениями в индекс не попадают

## 5. Парсинг семантических блоков

- [x] 5.1 CodeParser: ленивая загрузка web-tree-sitter + wasm по расширению, выполнение query-захватов, выделение блоков (функции/классы/методы) с startLine/endLine, min-лимит строк, сплит блоков >1000 символов
- [x] 5.2 Fallback чанкинг: построчная разбивка для языков без query (мин 100 / макс 1000 символов, перекрытие), markdown-парсер для .md
- [x] 5.3 Хэширование содержимого файла (sha256) и проброс в блоки для кэша

## 6. Эмбеддинги через OpenRouter

- [x] 6.1 Embedder: OpenAI-совместимый клиент (baseURL `https://openrouter.ai/api/v1`), модель из конфига, батчи (по умолчанию 60), лимит токенов на item (8191) и батч (100000), base64-декодирование эмбеддингов
- [x] 6.2 Retry-логика: retry ×3 на 429/5xx с экспоненциальной задержкой, глобальный rate-limit mutex
- [x] 6.3 Получение ключа: в main `ctx.modelRegistry.getProviderAuth("openrouter")`, передача в worker через init; при отсутствии ключа — статус Error с пояснением, индексация не стартует

## 7. LanceDB и поиск

- [x] 7.1 LanceDBVectorStore: подключение к `.pi/indexing/lancedb/<hash>`, создание таблицы (vector 1536 + payload), метаданные модели/размерности, пересоздание индекса при смене размерности
- [x] 7.2 Upsert/delete блоков: вставка векторов с payload (filePath, fileHash, codeChunk, startLine, endLine), удаление по filePath
- [x] 7.3 Search: cosine distance, distanceRange(0, 1−minScore), limit(maxResults), filter по directoryPrefix, score = 1 − distance
- [x] 7.4 Разрешение пути для поиска: валидация `path` внутри рабочей директории (ошибка при выходе за пределы)

## 8. Инкрементальные обновления

- [x] 8.1 CacheManager: загрузка/сохранение `.pi/indexing/cache.json` (absPath → sha256), debounced save
- [x] 8.2 FileWatcher (chokidar): подписка на create/change/unlink, debounce ~500ms, фильтр через ignore+расширения, обработка только поддерживаемых файлов
- [x] 8.3 Интеграция в конвейер: при старте — полный скан с пропуском файлов, чей sha256 совпадает с кэшем; по событиям watcher — переиндексация только изменённых/созданных/удалённых файлов; обновление кэша после каждого файла

## 9. Инструмент semantic_search

- [x] 9.1 Регистрация тула: typebox-схема (query: string обязательный, path: string опциональный), описание для агента (когда использовать, отличия от grep/glob — как в кило)
- [x] 9.2 Реализация execute: проверка состояния индекса (disabled → пояснение с /indexing-on; indexing in progress → частичные результаты или пояснение), вызов search в worker, форматирование результата (Found N results + file:start-end (score) + chunk)
- [x] 9.3 Пустой результат: «No relevant code found for "..."» без ошибки; обработка ошибок воркера → isError

## 10. Статус в TUI и отладка

- [x] 10.1 Маппинг статусов воркера (Standby/In Progress %/Complete/Error/Locked) в `ctx.ui.setStatus`; notify только при ошибках, блокировке и возобновлении (уточнено в 11.10)
- [x] 10.2 Логирование: проброс логов воркера в файл `.pi/indexing/indexing.log` (уровень, сообщение), диагностика ошибок инициализации (реализация без вывода в консоль — см. 11.9)
- [x] 10.3 Тест на живом проекте: `/indexing-on` → первичная индексация → `semantic_search` находит код по смыслу; правка файла → инкрементальное обновление; `/indexing-off` → остановка; перезапуск pi → автозапуск из конфига; проверка .gitignore-правила

## 11. Надёжность и UX (добавлено в ходе реализации)

- [x] 11.1 Завершение worker-потока на `session_shutdown` (иначе pi не выходит после `-p`/закрытия сессии в Node 26)
- [x] 11.2 Сериализация всех операций LanceDB (единая очередь) — устранение гонок записей и ошибки `lance error: Not found`
- [x] 11.3 Гейтинг инкрементальных обновлений во время полного скана (накопление в pending-очередь, применение после скана)
- [x] 11.4 Межпроцессная блокировка индексации (`indexing.lock`, pid владельца, stale-перехват); статус Locked; автоподхват блокировки с backoff
- [x] 11.5 Отложенный показ прогресса: без проскока `In Progress 0%` на актуальном индексе; прогресс при реальной работе или через 2с
- [x] 11.6 Прогресс инкрементальных обновлений (In Progress с количеством обработанных файлов пачки)
- [x] 11.7 Периодическая компактизация LanceDB после N инкрементальных батчей (по умолчанию 50, `PI_INDEXING_OPTIMIZE_INTERVAL`)
- [x] 11.8 Автолечение повреждённой базы LanceDB (проверочное чтение при открытии, пересоздание + повторная индексация)
- [x] 11.9 Логирование в файл `.pi/indexing/indexing.log` (ротация, без вывода в консоль/TUI; `PI_INDEXING_DEBUG=1` для отладки)
- [x] 11.10 Политика уведомлений: notify только при ошибках, Locked и возобновлении после блокировки
- [x] 11.11 Пояснение для `semantic_search` в состоянии Locked
- [x] 11.12 Тест-сьют: 59 офлайн-тестов (юнит + интеграционные с моком OpenRouter), покрытие требований спек и найденных corner cases
- [x] 11.13 Read-only поиск в заблокированной сессии: `semantic_search` работает по существующему индексу (`openReadOnly` без create/метаданных); пояснение — только если база недоступна (пересобирается владельцем)
