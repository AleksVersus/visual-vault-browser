# Проверка пакета 6: memory / detached DOM / object URL аудит

Дата: 2027-01-02
Статус: проверка выполнена; найден и исправлен дефект незавершающегося промиса при отмене подписчика `getThumbnail`. Утечек detached DOM, object URL, media-элементов и worker-ов плагина в проверенных сценариях не обнаружено.

## 1. Что и как проверялось

Цель: проверить жизненный цикл плагина на утечки JS heap, detached DOM, object URL, медиа-элементов, обработчиков/наблюдателей/таймеров, пула плиток и виртуальных слотов, приостановку скрытых вкладок и выгрузку плагина (`dispose`/`onClose`/`onunload`).

Проверки:

1. **Статический разбор** путей, склонных к удержанию памяти:
   - `views/VaultBrowserView.ts`: `onOpen` / `onClose`, `releaseViewDom`, `suspendView` / `resumeView`, пул плиток и виртуальные слоты, медиа-наблюдатели, `tileMediaCleanups` / `tileVideoStops`, drag-обработчики;
   - `utils/thumbnailService.ts`: LRU, `pending`, очередь, отмена по `AbortSignal`, IndexedDB-кэш, `dispose`;
   - `utils/rarWorkerClient.ts`: общий worker, blob URL воркера, отмена активной задачи, `disposeRarExtractor`;
   - `utils/imageThumbnails.ts`, `utils/archiveThumbnails.ts`, `utils/imageThumbnailEncoder.ts`, `utils/fileByteSource.ts`, `main.ts`.
2. **Инструментирование renderer через CDP** (изолированный профиль `obs-bench-profile`, порт 9222, vault `D:\my\projects\github\my_browse_image`, 19 684 файла; окно 1024×800, `devicePixelRatio=1`; Obsidian Electron 32.2.5 / Chrome 128.0.6613.186, UA `obsidian/1.7.7`):
   - обёртки над `URL.createObjectURL` / `URL.revokeObjectURL` и `Worker` (учёт созданных/отозванных URL по типу MIME, живых URL, созданных/остановленных worker-ов, ошибок обёртки); счётчики сбрасывались после отключения/включения плагина, чтобы старые URL не искажали результат;
   - принудительный GC (`HeapProfiler.collectGarbage` дважды) перед каждым снимком;
   - `Memory.getDOMCounters`, `Runtime.getHeapUsage`, `Performance.getMetrics`, heap snapshot (`HeapProfiler.takeHeapSnapshot`) с разбором native-узлов и строковых имён классов;
   - `Runtime.queryObjects(Node.prototype)` с фильтрацией только на `mfb-*` и media-элементы с `blob:`-источником (базовые detached-узлы Obsidian исключены; 39–41 узел, бросающий `Illegal invocation` на `nodeType`, пропускаются); remote-объекты освобождались после каждого замера;
   - `getEventListeners(window/document)`;
   - снимок состояния view (`tiles`, `tilePool`, `virtualSlots`, `virtualSpareTiles`, `tileBindings`, `tileMediaCleanups`, `tileVideoStops`, наблюдатели, таймеры, флаги) и сервисов (`cache`, `pending`, `queue`, `activeJobs`, `disposals`, URL/worker-статистика).
3. **Сценарии** (`p6_memory_audit.mjs`, сырые данные в `stage1_data/p6_memory_audit.json`):
   - **S1** `img-small-200`: прокрутка (8 шагов) и закрытие;
   - **S2** `archive-cbz-200`: очередь/активные задачи CBZ и закрытие;
   - **S3** `archive-cbr-200`: общий RAR worker, закрытие, затем отдельная отмена активного CBR-задания;
   - **S4** `mixed-200`: hover видео (enter / повторный enter / leave), две вкладки с переключением и приостановкой/возобновлением, закрытие;
   - **S5** `md-5000`: виртуализированный скролл (2×16 шагов), heap snapshot при открытой папке, закрытие;
   - **S6** `md-200`: 5 циклов открытие/закрытие;
   - **S7** `img-1000`: стресс LRU при временно уменьшенном `maxMemoryEntries=8` (затем восстановлено 400);
   - **S8** `mixed-200`: выгрузка плагина при открытой вкладке, финальный heap snapshot.
   - Дополнительно: точечная проверка отмены `getThumbnail` до и после исправления, контроль открытия/закрытия встроенной вкладки Markdown, выгрузка плагина при активном RAR worker.

Ограничения:

- В базовом состоянии Obsidian уже держит ~60 000 detached DOM-элементов своего интерфейса (в основном File Explorer); поэтому для утверждений об утечках плагина использовались отфильтрованные `mfb-*` / media-узлы, а общий дрейф DOM/listener-ов сверялся с контрольным циклом встроенной вкладки.
- Heap snapshot включает объекты Obsidian; важны не абсолютные значения, а отсутствие `mfb`-узлов и blob-строк после закрытия/выгрузки и стабильность heap при циклах.
- Сценарий S5 прокручивал папку до конца; второй проход оставался на той же позиции (повторная прокрутка не добавляла работы).
- Проверка выполнялась на тестовом vault и фиксированных наборах файлов; длительный многочасовой soak и все типы сторонних плагинов не проверялись.

## 2. Найденный дефект и исправление

**Файл:** `utils/thumbnailService.ts`, `CachedThumbnailService.removeSubscriber()`.

**Симптом до исправления:** при отмене подписчика через `AbortSignal` подписчик удалялся из `job.subscribers`, abort-listener снимался, но его `resolve` не вызывался:

```ts
private removeSubscriber(job: ThumbnailJob, subscriber: ThumbnailSubscriber): void {
    if (!job.subscribers.delete(subscriber)) return;
    this.cleanupSubscriber(subscriber);
    if (job.subscribers.size === 0 && !job.settled) {
        this.cancelJob(job);
    }
}
```

В результате `getThumbnail(file, signal)` никогда не завершался:
- для задач в очереди / отменяемых задач `cancelJob` вызывает `finishJob`, но подписчик уже удалён из `job.subscribers`, поэтому `finishJob` его не разрешает;
- для активных задач с `keepActiveOnCancel: true` (изображения) задача дожидается завершения и кэширует результат, но удалённый подписчик всё равно не получает `null`.

Промис остаётся в состоянии pending навсегда; обработчики `.then`/ожидающий код не получают завершения (и удерживают связанные с ними замыкания/состояние плитки, пока на промис есть ссылка).

**Подтверждение до исправления** (`stage1_data/p6_memory_pre_fix_repro.json`):
- image abort (`_bench/img-large-200/large_199.jpg`): через 4 с `settled=false`, при этом сервис уже завершил задачу (`cache=1`, `pending=0`, `queue=0`, `activeJobs=0`);
- archive abort (`_bench/archive-cbz-200/comic_00199.cbz`): через 1,5 с `settled=false`, сервис пуст (`cache=0`, `pending=0`, `queue=0`, `activeJobs=0`).

**Исправление:** в `removeSubscriber()` добавлено `subscriber.resolve(null)` после снятия abort-listener и до возможной отмены задачи:

```ts
private removeSubscriber(job: ThumbnailJob, subscriber: ThumbnailSubscriber): void {
    if (!job.subscribers.delete(subscriber)) return;
    this.cleanupSubscriber(subscriber);
    // An aborted caller must still observe completion; otherwise its promise
    // (and the tile/media closures in its `.then` handlers) stays pending
    // forever even though the job is cancelled or finishes for other callers.
    subscriber.resolve(null);
    if (job.subscribers.size === 0 && !job.settled) {
        this.cancelJob(job);
    }
}
```

Повторная обработка исключена проверкой `delete` и `settled`/`cleanupSubscriber`.

**Проверка после исправления** (`stage1_data/p6_memory_abort_regression.json`):
- image abort: `settled=true`, `value=null`, гонка завершилась сразу (`raceImmediate="settled"`), сервис: `cache=1`, `pending=0`, `queue=0`, `activeJobs=0`;
- archive abort: `settled=true`, `value=null`, `raceImmediate="settled"`, сервис: `cache=0`, `pending=0`, `queue=0`, `activeJobs=0`;
- в полном аудите S3 прямая отмена активного CBR-задания также завершилась (`settled=true`, `value=null`), worker остановлен, blob URL отозван.

Сборка после исправления:
- `npm run typecheck` — без ошибок;
- `node esbuild.config.mjs production` — успешно, SHA-256 `dist/main.js` = `8DD9DE379C9E7F5075B4872572F0617C19AA929C8777B5F85ACB4C7BFEFEBE5B`;
- итоговый `main.js` задеплоен в тестовый vault, SHA-256 совпал с собранным.

## 3. Результаты полного аудита (`p6_memory_audit.json`)

### 3.1 Сводная таблица снимков

`mfb A/D` — присоединённые/отсоединённые элементы с классом `mfb-*`; `blob media A/D` — присоединённые/отсоединённые `IMG/VIDEO/AUDIO/CANVAS` с `blob:`-источником; `URL live` — живые object URL по данным обёртки; в скобках — сколько из них приходится на кэш миниатюр и на blob URL RAR worker.

| Снимок | DOM nodes | JS listeners | Heap used, МБ | mfb A/D | blob media A/D | URL live (кэш + worker) | Worker active (created/terminated) |
|---|---:|---:|---:|---:|---:|---:|---:|
| baseline | 61 921 | 1 198 | 36,65 | 0/0 | 0/0 | 0 (0 + 0) | 0 (0/0) |
| S1 img scrolled | 62 540 | 1 642 | 36,90 | 201/0 | 31/0 | 63 (63 + 0) | 0 (0/0) |
| S1 img closed | 62 033 | 1 233 | 36,44 | 0/0 | 0/0 | 63 (63 + 0) | 0 (0/0) |
| S2 CBZ loading | 62 772 | 1 694 | 36,57 | 260/0 | 17/0 | 94 (94 + 0) | 0 (0/0) |
| S2 CBZ closed | 62 130 | 1 268 | 36,35 | 0/0 | 0/0 | 95 (95 + 0) | 0 (0/0) |
| S3 CBR open | 62 964 | 1 757 | 36,50 | 295/0 | 10/0 | 106 (105 + 1) | 1 (1/0) |
| S3 CBR closed | 62 227 | 1 305 | 36,41 | 0/0 | 0/0 | 108 (107 + 1) | 1 (1/0) |
| S3 после прямой отмены CBR | 62 227 | 1 303 | 36,42 | 0/0 | 0/0 | 107 (107 + 0) | 0 (1/1) |
| S4 mixed open (после hover/leave) | 63 199 | 1 801 | 36,53 | 309/0 | 3/0 | 110 (110 + 0) | 0 (1/1) |
| S4 две вкладки | 63 307 | 1 877 | 36,60 | 310/0 | 3/0 | 110 (110 + 0) | 0 (1/1) |
| S4 mixed closed | 62 430 | 1 373 | 36,51 | 0/0 | 0/0 | 110 (110 + 0) | 0 (1/1) |
| S5 md-5000 scrolled | 63 319 | 1 817 | 36,69 | 278/0 | 0/0 | 110 (110 + 0) | 0 (1/1) |
| S5 md-5000 closed | 62 533 | 1 408 | 36,56 | 0/0 | 0/0 | 110 (110 + 0) | 0 (1/1) |
| S6 цикл 1 | 62 630 | 1 443 | 36,55 | 0/0 | 0/0 | 110 (110 + 0) | 0 (1/1) |
| S6 цикл 5 | 63 018 | 1 583 | 36,58 | 0/0 | 0/0 | 110 (110 + 0) | 0 (1/1) |
| S7 LRU closed | 63 115 | 1 618 | 36,62 | 0/0 | 0/0 | 55 (55 + 0) | 0 (1/1) |
| S8 до выгрузки (открыт mixed-200) | 64 078 | 2 116 | 36,66 | 309/0 | 3/0 | 55 (55 + 0) | 0 (1/1) |
| S8 после выгрузки | 63 244 | 1 670 | 35,93 | 0/0 | 0/0 | 0 (0 + 0) | 0 (1/1) |

Во всех снимках:
- `detachedMfb = 0` — отсоединённых `mfb-*` элементов нет ни при открытой, ни при закрытой вкладке;
- `detachedBlobMedia = 0`; единственный detached media-элемент — базовый `IMG` с `data:image/gif` Obsidian, присутствующий и в baseline;
- `missingFromLive = 0`, `extraCount = 0`, `unknownRevoke = 0` — каждый живой object URL после сброса счётчиков соответствует либо ключу кэша миниатюр, либо blob URL общего RAR worker; вне этого списка URL не остаётся;
- `wrapError = null` — обёртка `Worker` установилась корректно.

### 3.2 Сценарии подробно

- **S1 (`img-small-200`).** При прокрутке: 31 плитка, 50 виртуальных слотов, 19 spare-плиток, 31 binding/cleanup, 31 `<img>`, DOM внутри view — 437 узлов. Все 63 созданных object URL (`image/jpeg`) совпадают с кэшем изображений (`cache=63`, `missing=0`, `extra=0`). После закрытия: view нет, `mfb A/D=0`, `blob media A/D=0`, DOM/listeners вернулись к baseline; 63 URL остаются в LRU-кэше по назначению (будут отозваны при вытеснении или выгрузке).
- **S2 (`archive-cbz-200`).** В момент загрузки: `archive.cache=31`, `pending=9`, `queue=7`, `activeJobs=2`; все 94 живых URL (63 image/jpeg + 31 image/webp) = кэш. После закрытия: `pending=0`, `queue=0`, `activeJobs=0`, `cache=32`, `live=95` (только кэш); одна уже активная задача успела завершиться и закэшироваться, очередь не продолжила работу после закрытия. Detached `mfb`/blob media — 0.
- **S3 (`archive-cbr-200`).** При открытии создан один общий RAR worker; его blob URL (`text/javascript`) живёт, пока жив worker (осознанное решение в `rarWorkerClient.ts`, чтобы отложенная загрузка скрипта не гонялась с немедленным `revoke`). В снимке: 105 URL кэша + 1 URL worker = 106. После закрытия: `pending=0`, `queue=0`, `activeJobs=0`, `cache=44`; worker остаётся активным (1/0) для переиспользования, 107 URL кэша + 1 URL worker = 108. При прямой отмене активного CBR-задания: промис завершился `null`, worker терминирован (`terminated=1`, `active=0`), его blob URL отозван (`revokedLive=1`), осталось 107 URL кэша = 107. Detached `mfb`/blob media — 0.
- **S4 (`mixed-200`, видео и вкладки).** Hover создаёт ровно один `<video>` и одну запись `tileVideoStops=1`; повторный `mouseenter` не размножает видео (остаётся 1); `mouseleave` удаляет `<video>` и запись (`videos=0`, `tileVideoStops=0`, DOM view 760→759 узлов). Источник видео — `app://`-ресурс Obsidian, не object URL. Две вкладки: неактивная вкладка приостановлена — `entries=0`, `tiles=0`, `slots=0`, `bindings=0`, `cleanups=0`, DOM внутри view 0, `mediaObserver=false`, `virtualResizeObserver=false`, остаётся только `visibilityObserver=true` и подписка на настройки; активная вкладка — 34 плитки, 759 узлов, 34 binding/cleanup. Переключение активной вкладки приостанавливает прежнюю и возобновляет новую в том же состоянии (проверено в обе стороны). После закрытия обеих вкладок: view нет, `mfb A/D=0`, `blob media A/D=0`, window/document listeners вернулись к 34/3 (при двух вкладках было 34/15).
- **S5 (`md-5000`).** При 5000 записях в DOM только 31 плитка (34 при открытии) и 50 слотов; DOM внутри view 685–742 узла. Heap snapshot при прокрутке: 1 207 111 узлов, self 45,88 МБ; native-строки с `mfb` — 294 (это имена классов/разметка видимых плиток: `mfb-name` 32, `mfb-file-icon` 32, `mfb-thumb` 32, `mfb-ext` 31, `mfb-fallback` 31 и т.п.), blob-строк — 0. Attached `mfb` 278, detached — 0. После закрытия: 0 `mfb`/blob media, view state пуст, heap snapshot не требуется (DOM/listeners вернулись к baseline).
- **S6 (5 циклов `md-200`).** После каждого закрытия — `mfb A/D=0`, blob media 0, кэш и 110 URL стабильны. Heap: 36,55→36,58 МБ (+0,03 МБ за 5 циклов). DOM nodes растут на 97/цикл, JS listeners — на 35/цикл; контрольный прогон встроенной вкладки Markdown (`p6_memory_control_leaves.json`) даёт +93 DOM-узла и +35 listeners на цикл (первый цикл — больше из-за создания leaf-инфраструктуры). Причина — Obsidian удерживает отсоединённые пустые оболочки leaf (`div.workspace-leaf-content[data-type="empty"]`, 97 узлов, 35 listeners), при этом содержимое плагина отсоединено (`contentConnected=false`, детей 0) и `mfb`-узлов среди них нет. Это поведение Obsidian, не утечка плагина.
- **S7 (стресс LRU).** При `maxMemoryEntries=8` и прокрутке `img-1000`: кэш изображений держится на 8, создано 137 URL, отозвано 82. После закрытия и восстановления лимита 400: `image.cache=8`, `archive.cache=47`, `live=55`, все 55 совпадают с кэшем (`missing=0`, `extra=0`). За весь прогон: создано 139, отозвано 84, из них 84 реально живых (`revokedLive=84`), `unknownRevoke=0` — вытесненные URL отзываются ровно один раз, остаются только актуальные ключи.
- **S8 (выгрузка плагина при открытой вкладке).** До выгрузки: view `mixed-200` с 34 плитками, `cache=55`, `live=55`. После `disablePlugin`: `pluginPresent=false`, view закрыт (`isOpen=false`, наблюдатели/таймеры/подписки выключены, в контейнере только 18 узлов пустой оболочки Obsidian), сервисы `null`, **все 139 созданных URL отозваны** (`live=0`, `revoked=139`, `revokedLive=139`), worker: `created=1`, `terminated=1`, `active=0`. `mfb A/D=0`, `blob media A/D=0`. Heap used 35,93 МБ (baseline 36,65), heap snapshot: self 45,18 МБ (baseline 45,28), native `mfb`-узлы 0, blob-строки 0; `EventListener` 1670 против 1198 в baseline — те же удерживаемые оболочки leaf от Obsidian, без `mfb`-содержимого.
- **Дополнительно: выгрузка при активном RAR worker** (`p6_memory_unload_active_worker.json`). Открыт `archive-cbr-200`: активен 1 worker, `cache=12` webp + 1 blob URL worker = 13 живых URL, `pending=11`, `queue=9`, `activeJobs=2`. Выгрузка плагина без предварительного закрытия вкладки: `live=0`, отозвано 13/13, `unknownRevoke=0`, worker `created=1`, `terminated=1`, `active=0`, `pluginPresent=false`. То есть выгрузка освобождает и активный worker, и все URL кэша/worker.

### 3.3 Проверенные инварианты

- **Detached DOM:** `mfb-*` detached = 0 во всех снимках; после закрытия/приостановки view `contentEl` освобождён, `tileBindings`, `tileMediaCleanups`, `tileVideoStops`, `virtualSlots`, `virtualSpareTiles`, `tilePool` пусты/равны 0; наблюдатели и таймеры отключены (`mediaObserver=false`, `virtualResizeObserver=false`, `virtualSpareTiles=0`, `initialRenderTimer=null`, `virtualScrollFrame=null`, `tileDrag=null`).
- **Object URLs:** инвариант `live == cache keys + (1, если жив shared RAR worker)` выполняется на каждом снимке (`missingFromLive=0`, `extraCount=0`, `unknownRevoke=0`); LRU-вытеснение и `dispose` отзывают URL; после выгрузки `created == revoked == revokedLive`.
- **Media:** attached blob-media есть только у видимых плиток; после закрытия/leave/выгрузки — 0; detached blob-media — 0; видео создаётся только на hover, в одном экземпляре, и удаляется при уходе.
- **Observers/listeners/timers:** window/document listeners возвращаются к baseline 34/3 после закрытия одной вкладки; при двух вкладках — 34/15 (обработчики второй вкладки), после закрытия обеих — снова 34/3. Утечек обработчиков на `window`/`document` нет; родительская плитка `..` получает drag-listeners без tile-binding, но после закрытия detached `mfb` = 0 и native-`mfb` в heap нет — удержания нет.
- **Worker:** плагин создаёт только общий RAR worker по требованию (1 за весь прогон); он переиспользуется между задачами, терминируется при отмене активного извлечения и при выгрузке плагина; его blob URL освобождается вместе с worker.
- **Hidden tabs:** приостановка скрытой вкладки освобождает DOM/наблюдатели/медиа и не оставляет detached `mfb`/blob media; возобновление восстанавливает только активную вкладку.

## 4. Выводы и остатки

- **Исправлен реальный дефект:** отменённый подписчик `getThumbnail` теперь получает `null`, промис завершается, зависших ожиданий и удерживаемых ими замыканий нет. Точечная регрессия подтверждает завершение для image и archive сервисов; полный аудит подтверждает отсутствие `pending`/`activeJobs` после закрытия и выгрузки.
- **Утечек плагина не найдено:** detached `mfb`/blob media, лишние object URL, незавершённые worker-ы, оставшиеся наблюдатели/таймеры и медиа-элементы после закрытия, приостановки и выгрузки отсутствуют. Остаточный рост DOM/listeners при повторных open/close (+97 узлов, +35 listeners на цикл) воспроизводится на встроенной вкладке Markdown Obsidian (+93/+35) и относится к удерживаемым пустым оболочкам leaf самого Obsidian, не к содержимому плагина.
- **Остатки после пакета 6:** профилирование CBR pipeline (производительность, не утечки памяти) из предыдущих этапов; при желании — длительный soak-прогон на `mixed-5000`/тысячах циклов, но в рамках текущего аудита признаки утечек плагина отсутствуют.

## 5. Артефакты

- Отчёт: `package6_memory_verify_report.md`.
- Сырые данные:
  - `stage1_data/p6_memory_audit.json` — полный аудит после исправления (S1–S8, heap snapshot-ы, detached DOM, object URL/worker статистика);
  - `stage1_data/p6_memory_pre_fix_repro.json` — воспроизведение зависания промиса до исправления;
  - `stage1_data/p6_memory_abort_regression.json` — регрессия отмены после исправления;
  - `stage1_data/p6_memory_control_leaves.json` — контрольный прогон встроенной вкладки Markdown vs вкладка плагина;
  - `stage1_data/p6_memory_unload_active_worker.json` — выгрузка плагина при активном RAR worker.
- Скрипты стенда (вне репозитория): `C:\Users\aleks\AppData\Local\Temp\opencode\p6_memory_audit.mjs` (полный аудит), плюс временные точечные прогоны через `bench_lib.mjs`.
- Сборка: `npm run typecheck` — успешно; `node esbuild.config.mjs production` — успешно; SHA-256 `dist/main.js` = `8DD9DE379C9E7F5075B4872572F0617C19AA929C8777B5F85ACB4C7BFEFEBE5B`; тестовый vault получил тот же `main.js` (SHA-256 совпал).
