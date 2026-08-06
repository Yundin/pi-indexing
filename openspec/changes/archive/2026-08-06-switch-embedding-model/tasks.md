## 1. Конфиг и протокол

- [x] 1.1 `shared/config.ts`: дефолтная модель `perplexity/pplx-embed-v1-0.6b`, дефолтная размерность 1024, поле `embeddingDimensions` в `IndexingConfig`/`defaultConfig`/`toConfigInput`/`normalizeConfig` (clamp 32–4096)
- [x] 1.2 `shared/protocol.ts`: поле `embeddingDimensions` в `IndexingConfigInput`

## 2. Эмбеддер и вызовы

- [x] 2.1 `worker/embedder.ts`: опции `inputType`/`dimensions` в `createEmbeddings`, дефолты модели и размерности, параметры `input_type`/`dimensions` в каждом запросе и в `validateConfiguration`
- [x] 2.2 `worker/index-manager.ts`: размерность из конфига (эмбеддер + LanceDB-стор в обоих путях), удаление константы `EMBEDDING_DIMENSION = 1536`
- [x] 2.3 `worker/index-manager.ts` + `worker/directory-scanner.ts`: явный `input_type` — `search_document` при индексации (скан и инкрементальные обновления), `search_query` при поиске

## 3. Тесты

- [x] 3.1 `test/helpers/mock-openrouter.ts`: размерность 1024 по умолчанию, учёт `dimensions` из тела запроса
- [x] 3.2 `test/integration/embedder.test.ts`: длина векторов 1024, тест передачи `input_type`/`dimensions`, дефолтная модель
- [x] 3.3 `test/unit/config.test.ts`: новые дефолты и clamp `embeddingDimensions`

## 4. Документация

- [x] 4.1 `extension/README.md`: пример конфига с новой моделью и `embeddingDimensions`
- [x] 4.2 Проверка `AGENTS.md` — изменений не требуется
