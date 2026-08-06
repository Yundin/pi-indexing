## 1. Контракт статуса и единицы измерения

- [x] 1.1 Расширить `StatusSnapshot` в `state-manager.ts`: `currentItemUnit` принимает `"files" | "blocks"` (сейчас только `"files"`).
- [x] 1.2 Расширить `IndexingStatus` в `shared/protocol.ts`: добавить `processedItems`/`totalItems`/`currentItemUnit` рядом с существующими `processedFiles`/`totalFiles` (или заменить, обновив все использования).
- [x] 1.3 Обновить `normalizeIndexingStatus` в `state-manager.ts` и `statusText` в `index.ts`, чтобы футер рендерил единицы из статуса: «Indexing 42% (30210/72028 blocks)».

## 2. State manager: двухфазный прогресс

- [x] 2.1 Каждая фаза отчитывается по собственной шкале 0–100% (без общей константы split).
- [x] 2.2 В `CodeIndexStateManager` добавить состояние фазы (`parse`/`embed`) и методы `reportParseProgress(parsed, total)` и `reportEmbedProgress(committed, total)`; процент фазы: `parsed/total * 100` и `committed/total * 100`, сброс на переходе фаз.
- [x] 2.3 Добавить монотонность в пределах фазы: сохранять последний показанный процент и clamp'ить новые значения (`Math.max`); сбрасывать clamp при смене фазы и при выходе из Indexing.
- [x] 2.4 Сообщения фаз: «Parsing files… (x/y)» и «Embedding blocks… (a/b)»; финальный «Index up-to-date.» без изменений.

## 3. Scanner: эмиссия фаз

- [x] 3.1 В `directory-scanner.ts` расширить `ScanCallbacks`: `onParseProgress(parsed, totalFiles)`, `onEmbedPhase(totalBlocks)`, `onEmbedProgress(committedBlocks, totalBlocks)`.
- [x] 3.2 Отслеживать `queuedBlocks` (при постановке каждого батча) и `committedBlocks` (в `commitBatchCache`/`onBatchCommitted`).
- [x] 3.3 Эмитить `onParseProgress` из `processFile` вместо текущего `onProgress`.
- [x] 3.4 После завершения parse-пула и постановки flush-батча эмитить `onEmbedPhase(queuedBlocks)`; далее `onEmbedProgress` на каждом коммите.

## 4. Index manager: проброс

- [x] 4.1 В `runIndexingScan` пробросить новые колбэки: фаза Parsing сохраняет существующую логику дебаунса и `progressStarted`; фаза Embedding эмитится без дебаунса.
- [x] 4.2 Проверить, что кэш-хит реинит по-прежнему не мигает In Progress (deferred progress).

## 5. Тесты

- [x] 5.1 Unit-тесты `state-manager.test.ts`: фазы (каждая по шкале 0–100%, сброс на переходе), монотонность в пределах фазы (попытка отката игнорируется).
- [x] 5.2 Integration `pipeline.test.ts`: свежий скан показывает последовательность Parsing (0–100%) → Embedding (0–100%) → Complete только при завершении; deferred progress не мигает.
- [x] 5.3 Прогнать полный набор: `cd extension && npm test`.
