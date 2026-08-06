## 1. Константа параллельности

- [x] 1.1 Добавить `EMBEDDING_CONCURRENCY = 3` в `constants.ts`; в `DirectoryScanner` считывать переопределение `PI_INDEXING_EMBEDDING_CONCURRENCY` из env (снэпшотится при спавне воркера, как `PI_INDEXING_OPTIMIZE_INTERVAL`).

## 2. Пул воркеров вместо цепочки

- [x] 2.1 В `directory-scanner.ts` заменить `batchPromiseChain` на очередь батчей + N воркеров: каждый воркер берёт батч из очереди, выполняет `processBatch`, переходит к следующему.
- [x] 2.2 Ожидание завершения: все батчи обработаны и воркеры простаивают → `await` воркер-лупов (Promise.all), затем существующий хвост (delete stale, flush cache).
- [x] 2.3 Сохранить семантику ошибок: `failedBatches++` и фиксация `lastBatchError` при провале батча; финальный Error при ненулевом счётчике.

## 3. Сериализация записи в LanceDB

- [x] 3.1 Добавить promise-chain мьютекс (как `Mutex` в `embedder.ts`) и обернуть в `processBatch` блок `deletePointsByMultipleFilePaths(!isNew)` + `upsertPoints` + `onBatchCommitted`.
- [x] 3.2 Убедиться, что HTTP-эмбеддинг выполняется вне мьютекса (параллельно), а запись — строго последовательно.

## 4. Тесты

- [x] 4.1 Проверить/адаптировать `test/helpers/mock-openrouter.ts`: конкурентная обработка запросов, логирование таймстемпов начала/конца каждого запроса.
- [x] 4.2 Новый integration-тест: при concurrency=3 запросы эмбеддингов перекрываются во времени, итоговый индекс полон (поиск находит все блоки).
- [x] 4.3 Новый integration-тест: при concurrency=1 (env override) поведение совпадает с прежним последовательным (порядок/количество запросов).
- [x] 4.4 Пересмотреть тесты, зависящие от порядка вызовов mock-эмбеддера; прогнать полный набор: `cd extension && npm test`.
