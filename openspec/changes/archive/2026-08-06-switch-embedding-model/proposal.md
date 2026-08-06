## Why

Текущая модель по умолчанию `openai/text-embedding-3-small` устарела по качеству и цене: `perplexity/pplx-embed-v1-0.6b` даёт существенно лучший retrieval (MTEB Code 75.85 против ~62, MTEB Multilingual v2 65.41) при цене $0.004/M против $0.02/M и размерности 1024 вместо 1536. Размерность эмбеддингов при этом становится настраиваемой (MRL-усечение), а каждый запрос к API несёт `input_type`, чтобы корректно работать и с моделями, требующими разделения запрос/документ (например, qwen3).

## What Changes

- Модель по умолчанию: `openai/text-embedding-3-small` (1536) → `perplexity/pplx-embed-v1-0.6b` (1024).
- Новый параметр конфига `embeddingDimensions` (по умолчанию 1024, допустимый диапазон 32–4096), пробрасывается через RPC в эмбеддер и в схему LanceDB-стора; смена размерности пересоздаёт индекс (существующая механика).
- Каждый запрос эмбеддингов отправляет `input_type` (`search_document` при индексации, `search_query` при поиске) и `dimensions`.
- `searchMinScore` по умолчанию остаётся 0.4 в коде; локальный порог настраивается через конфиг (в этом проекте выставлен 0.25 по результатам проверки шкалы скорей новой модели).

## Capabilities

### New Capabilities

### Modified Capabilities

- `codebase-indexing`: требование «Генерация эмбеддингов через OpenRouter» — смена модели по умолчанию, настраиваемая размерность, передача `input_type`/`dimensions` в каждом запросе.
- `indexing-management`: требование «Персистентное состояние конфигурации» — в состав конфига добавлен параметр `embeddingDimensions`.

## Impact

- `extension/shared/config.ts`, `extension/shared/protocol.ts` — новое поле конфига и его проброс в RPC.
- `extension/worker/embedder.ts` — `input_type` и `dimensions` в теле каждого запроса; дефолты модели/размерности.
- `extension/worker/index-manager.ts`, `extension/worker/directory-scanner.ts` — размерность из конфига, явный `input_type` на всех местах вызова.
- Тесты: mock-эмбеддер возвращает запрошенную размерность; новые проверки `input_type`/`dimensions` и дефолтов.
- Существующие индексы пересоздаются автоматически (профиль model+dimension изменился).
