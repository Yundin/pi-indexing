# Tasks: json-fallback-chunking

## 1. Parser: JSON → fallback

- [x] 1.1 В `extension/worker/supported-extensions.ts` добавить `".json"` в `fallbackExtensions` (в алфавитно-логичное место списка)
- [x] 1.2 Проверить, что `CodeParser` действительно ведёт `.json` по fallback-пути: `shouldUseFallbackChunking(".json") === true` (константный тест или ручная проверка в 3.x)

## 2. Parser: фикс RangeError при обходе детей узла

- [x] 2.1 В `extension/worker/code-parser.ts` (`parseContent`, основной цикл блоков) заменить `queue.push(...currentNode.children.filter(...))` на пошаговый цикл по детям (порядок сохранить)
- [x] 2.2 Проверить аналогичные spread-паттерны в `chunkLeafNodeByLines`/рядом и заменить при наличии
- [x] 2.3 Убедиться по `grep`, что в `code-parser.ts` не осталось вызовов вида `push(...массив_непредсказуемой_длины)`

## 3. Store: версия схемы блоков

- [x] 3.1 В `extension/worker/lancedb-store.ts` добавить константу версии схемы блоков (например `BLOCK_SCHEME_VERSION`) и ключ метаданных `block_scheme`; записывать его при создании метаданных рядом с `KEY.schema`
- [x] 3.2 В `initialize()` добавить проверку: сохранённый `block_scheme` ≠ текущий → `needsRecreation = true` (пересоздание таблиц, `created=true` → сброс кэша менеджером)
- [x] 3.3 Проверить, что read-only путь (`openReadOnly`) не ломается при отсутствии `block_scheme` в старой базе (отсутствие ключа = устаревшая схема)

## 4. Тесты

- [x] 4.1 В `extension/test/unit/parser.test.ts` (или новом `*.test.ts`): тест «`.json` идёт по fallback» — `shouldUseFallbackChunking(".json") === true`, парсинг маленького `package.json`-подобного файла даёт блоки с `type: "fallback_chunk"` и корректными номерами строк
- [x] 4.2 Тест «большой однострочный JSON»: сгенерировать валидный JSON ~300 KB в одну строку (массивы чисел), распарсить — блоки нарезаны, время парсинга мало (не сравнивать со wall-clock tree-sitter; достаточно, что тест завершается быстро по таймауту тест-раннера и не падает)
- [x] 4.3 Тест устойчивости: узел с большим числом детей (файл с одним массивом на >100K элементов) — парсинг завершается без исключения (регресс `RangeError`)
- [x] 4.4 Тест lancedb-store (unit, рядом с существующими): при несовпадении `block_scheme` `initialize()` возвращает `created=true` и пересоздаёт таблицы; при совпадении — `false`

## 5. Верификация

- [x] 5.1 `cd extension && npm test` — весь набор зелёный
- [x] 5.2 Быстрая проверка вручную: на копии проекта с большим однострочным JSON убедиться, что полный скан не создаёт многосекундных пауз фазы Parsing (лог/статус двигается)
