# Контракт данных: Telegram-бот → Supabase → веб

Документ описывает только то, что реализовано и проверено в коде (`backend/src/*`, `supabase/schema.sql`, миграции, `web/*.js`).

## 1. Поток данных

```text
ТП в Telegram ──нажатие──▶ bot-app.ts ──rpc record_field_event──▶ Supabase: field_events (+ field_event_meta) ──Realtime──▶ веб
                                                                    ▲
seed.ts (upsert агрегатов из ml/ и submission/) ────────────────────┘   ◀── веб читает таблицы напрямую (publishable/anon)
```

- **Веб** читает Supabase напрямую браузерным ключом (`web/supabase-config.js`) и подписывается на Realtime `field_events`. REST API для веба не обязателен.
- **Бот** пишет в Supabase серверным ключом (secret / service_role) через функцию `record_field_event`.
- **REST API** (`npm run dev:server`) нужен для локального режима без Supabase, для админских сводок и как запасной источник для веба.

## 2. Доступ

| Кто | Что может | Откуда права |
|---|---|---|
| Администратор | подтверждать заявки (`/requests`), работать от имени любого ТП, отмечать любые строки, `/team`, `/events` | только `TELEGRAM_ADMIN_IDS` в `backend/.env`; в коде ID нет |
| ТП из `TELEGRAM_REP_MAP` | свой план, свои точки, свои отметки — сразу | `backend/.env` |
| Остальные | выбирают ТП кнопкой → **заявка** → администратор подтверждает или отклоняет; до решения план закрыт | `tg_users` (Supabase) или `backend/.local/tg_users.json` (локально) |

- Обычный пользователь не видит чужие точки и строки плана и не может их отметить (проверка и в боте, и в API).
- Если заявку не удалось сохранить, бот показывает ошибку и **не** присылает подтверждение; администратор её не получает.
- Права берутся из `.env` и `tg_users` при каждом действии, а не из сессии бота.

## 3. Таблицы Supabase

| Таблица | Кто пишет | Кто читает | Поля, которые реально запрашиваются | Доступ anon |
|---|---|---|---|---|
| `reps` | seed | веб, бот | `rep_id, rep_name, supervisor_id, returns_count` | чтение |
| `skus` | seed | веб, бот | `sku_id, name, sku_group, price_kzt, weight_kg, min_pack` | чтение |
| `outlets` | seed | веб, бот | `outlet_id, rep_id, type, district, …` (бот — все поля карточки) | чтение |
| `plan_items` | seed (upsert) | веб, бот | `id, rep_id, outlet_id, sku_id, action, units, amount_kzt, kg, reason, prob_pass_min_pack, expected_value_kzt` | чтение **только `is_active = true`** |
| `outlet_sku_categories` | seed | веб, бот | `outlet_id, sku_id, category` | чтение |
| `model_report` | seed | веб | `id='latest', payload, updated_at` | чтение |
| `field_events` | `record_field_event` | веб (+Realtime), бот | `id, plan_item_id, rep_id, outlet_id, sku_id, status, note, created_at` | чтение (служебных полей в таблице нет) |
| `field_event_meta` | `record_field_event` | только сервер | `event_id, tg_user_id, tg_callback_id, created_at` | **нет** (RLS без политик + revoke) |
| `tg_users` | бот | бот, сервер | `telegram_id, rep_id, requested_rep_id, status, username, full_name, decided_by, decided_at` | **нет** |
| `supervisors` | `apply_supervisor_changes`, `set_supervisor_status` | веб, сервер | `supervisor_id, supervisor_name, status, created_at, updated_at` | чтение |
| `supervisor_change_log` | те же функции | только сервер | `change_id, source, changed_by, file_name, rows_total, supervisors_created, supervisors_updated, reps_reassigned, rows_unchanged, created_at` | **нет** |
| `rep_supervisor_history` | `apply_supervisor_changes` | только сервер | `rep_id, from_supervisor_id, to_supervisor_id, change_id, changed_by, changed_at` | **нет** |

`field_events.status`: `placed` (поставил) · `rejected_space` (нет места) · `rejected_price` (цена) · `revisit` (перенести визит).

### Изменения схемы
Файлы: `supabase/schema.sql` (новая база) и `supabase/migrations/20261212210000_telegram_bot_reliability.sql` (существующая база). Оба идемпотентны, данные не удаляют.
- `field_event_meta` — Telegram ID и id нажатия вынесены из публичной `field_events`. Если колонки `tg_user_id` / `tg_callback_id` уже были в `field_events`, миграция переносит значения и удаляет колонки. RLS по столбцам не работает, поэтому служебные данные лежат в отдельной закрытой таблице.
- `plan_items.is_active`, `plan_items.updated_at`, уникальный индекс `(rep_id, outlet_id, sku_id, action)`; политика чтения для сайта — `using (is_active)`.
- `tg_users` — заявки и подтверждённые привязки (`status`: `pending` / `approved` / `rejected`). Прежний выбор без подтверждения миграция превращает в заявку.
- `record_field_event(plan_item_id, status, tg_user_id, tg_callback_id, note)` — `security definer`, выполнять может только `service_role`.
- Миграция `20261212180000_add_tg_user_id.sql` заменена на пустую, чтобы колонка не возвращалась в публичную таблицу.

### Правила записи отметки (`record_field_event`; в локальном режиме — то же в памяти сервера)
1. Блокировка по строке плана (`pg_advisory_xact_lock`) — одновременные нажатия выполняются по очереди.
2. То же нажатие (`tg_callback_id`) уже записано → новая строка не создаётся (`duplicate: true`).
3. Строки нет → `PLAN_ITEM_NOT_FOUND`; `action ≠ 'new'` → `PLAN_ITEM_NOT_NEW`; `is_active = false` → `PLAN_ITEM_INACTIVE`.
4. Последняя отметка по строке имеет тот же статус → дубль не создаётся.
5. Иначе — INSERT в `field_events` и `field_event_meta`. Смена статуса создаёт новую строку: история сохраняется.

Права (своя строка / администратор) проверяют бот и `POST /api/field-events` до вызова функции.

### Устаревшие строки плана
`npm run seed` делает upsert актуальных строк с `is_active = true`. Строки, которых нет в новом `plan.csv`, получают `is_active = false`: сайт (RLS) и бот их не показывают, отметить их нельзя, а отметки по ним остаются в `field_events`. Если строка вернётся в `plan.csv`, она снова станет активной с тем же `id`.

### Как веб получает отметки (фактический код)
```js
client.from('field_events')
  .select('id, plan_item_id, rep_id, outlet_id, sku_id, status, note, created_at')
  .eq('rep_id', repId).order('created_at');
client.channel('metrix-all-screens')
  .on('postgres_changes', { event: '*', schema: 'public', table: 'field_events' }, handler)
  .subscribe();
client.from('model_report').select('payload, updated_at').eq('id', 'latest').maybeSingle();
```
Веб не менялся: он и раньше запрашивал только публичные колонки.

## 4. Супервайзеры

Миграция `supabase/migrations/20261212230000_supervisors_admin.sql` (после `20261212210000`). Идемпотентна, ничего не удаляет.

- **Текущее закрепление ТП по-прежнему хранится в `reps.supervisor_id`.** Сайт, бот и сводки читают его как раньше. Справочник `supervisors` добавляет имя и статус; внешний ключ `reps_supervisor_fk` не даёт закрепить ТП за несуществующим ID.
- SV1–SV5 создаются из текущих `reps.supervisor_id` с именем, равным ID (настоящие имена в данных кейса отсутствуют) — задайте их CSV-импортом или вручную.
- Прежние закрепления не удаляются: каждое переназначение пишет строку в `rep_supervisor_history`. Каждое изменение (CSV, ручное добавление, переназначение, смена статуса) пишет `supervisor_change_log`: кто (логин администратора), когда, файл, сколько создано/обновлено/переназначено/без изменений. Ключей и паролей в журнале нет.
- Статусы: `active`, `archived`. В архив — только супервайзера без ТП; в архивного нельзя назначить ТП. Автоматически ничего не архивируется: если после импорта у супервайзера не останется ТП, preview показывает предупреждение.
- `seed.ts` больше не перезаписывает `reps.supervisor_id` у существующих ТП: новые ТП вставляются целиком, у существующих обновляются только `rep_name` и `returns_count`.
- Супервайзер без ТП: `GET /api/supervisors/:id` отдаёт пустую команду и нулевые KPI (раньше 404), сайт показывает «пока нет представителей». ТП без точек: 0 в столбце «Точек», план пустой.

### Атомарность
`apply_supervisor_changes(p_supervisors, p_assignments, p_actor, p_source, p_file_name, p_rows_total, p_unchanged)` — `security definer`, только `service_role`, одна транзакция с блокировкой `pg_advisory_xact_lock`:
1. для каждого супервайзера: `create` (ошибка, если уже есть), `rename` (только если имя в базе совпадает с `expected_name`), `keep` (должен существовать и быть активным);
2. для каждого ТП: строка `reps` блокируется `for update`; если текущий супервайзер не равен `from_supervisor_id` — `STALE_REP`, откат всего;
3. журнал и история пишутся в той же транзакции.

Любая ошибка откатывает всё: половины переназначений не бывает. В локальном режиме то же выполняется в памяти сервера с последовательной очередью; файл `backend/.local/supervisors.json` записывается до изменения состояния.

### Формат CSV
```csv
supervisor_id,supervisor_name,rep_id
SV6,Аружан,R01
SV6,Аружан,R02
SV7,Данияр,R03
```
Шаблон: `GET /api/supervisors/import-template.csv` или `backend/templates/supervisors-template.csv`.

- Одна строка — один ТП у одного супервайзера. ТП, не упомянутые в файле, остаются на месте (файл — это изменения, а не полный список).
- Кодировка UTF-8, с BOM или без. Разделитель `,` или `;` (определяется по заголовку, отображается в preview). Значения можно брать в кавычки. Порядок столбцов любой; лишние столбцы игнорируются с предупреждением.
- Ошибки (каждая — с номером строки файла, заголовок = строка 1): пустое поле; `supervisor_id` не в формате `SV<n>` без ведущих нулей (`sv6`, `SV06` — ошибка, автоматически не исправляется); имя короче 2 или длиннее 60 символов, без букв, с `<`/`>`; неизвестный или неверный `rep_id`; повтор строки; один ТП у двух разных супервайзеров (отмечаются обе строки); разные имена у одного `supervisor_id`; супервайзер в архиве; неверное число столбцов; строка не в UTF-8 (например, Windows-1251) или с символом `�`; UTF-16; нет обязательных столбцов.
- Предупреждения: разделитель `;`, лишние столбцы, пустые строки, переименование существующего супервайзера, супервайзер останется без ТП.
- Лимиты: 512 КБ, 5 000 строк.

### Сценарий импорта
1. `POST /api/admin/supervisors/import/preview` — сервер разбирает файл и сравнивает с базой. **База не меняется.** Ответ: сведения о файле, `errors`, `warnings`, кто будет создан/переименован, какие ТП переназначены, `plan_hash`, `results_csv`.
2. Подтвердить можно, только если `errors` пуст. Если есть переназначения — обязательно `confirm_reassign: true` (в интерфейсе отдельная галочка).
3. `POST /api/admin/supervisors/import/commit` с тем же файлом и `plan_hash`. Сервер **проверяет файл заново** (проверке браузера не доверяет) и сравнивает план: если файл или база изменились после preview — `409`, ничего не сохранено.
4. Повторная загрузка тех же данных: 0 изменений, без дубликатов (запись в журнал с нулями).

## 5. Авторизация администраторов сайта

Раньше авторизации для сайта не было. Добавлен минимальный вариант с проверкой на сервере:
- учётные записи — `WEB_ADMINS=login:scrypt:<salt>:<hash>` в `backend/.env` (`npm run admin:hash -- <логин>`); пароли в открытом виде нигде не хранятся;
- `POST /api/admin/login` → cookie `metrix_admin`: случайный токен, `HttpOnly`, `SameSite=Strict`, `Path=/api/admin`, 8 часов (`Secure` при `COOKIE_SECURE=1`); на сервере хранится только SHA-256 токена; перезапуск сервера завершает сессии;
- после 5 неверных паролей для пары «IP + логин» вход блокируется на 15 минут (`429`);
- все маршруты `/api/admin/*`, кроме `login`/`logout`/`me`, требуют сессию; изменяющие запросы — ещё и заголовок `X-Requested-With: metrix-web` (защита от CSRF). Telegram ID, роль и любые поля тела запроса прав не дают;
- сайт раздаётся тем же сервером (`http://localhost:4000/`), поэтому cookie работает без CORS и без секретов в JavaScript. Раздаются только `index.html`, `*.css`, `*.js` и `assets/*`; `.env`, `package.json`, `generate-config.js` недоступны. Выключить раздачу: `SERVE_WEB=0`.

## 6. REST API (`backend/src/server.ts`)

Базовый адрес: `http://localhost:4000/api` (порт — `PORT`). Ответы — JSON. Ошибки: `{ "error": "текст для пользователя" }`.

| Метод и путь | Параметры | Ответ |
|---|---|---|
| `GET /health` | — | `{ "ok": true, "mode": "supabase" \| "local" }` |
| `GET /status` | — | время обновления данных и последней отметки |
| `GET /reps` | — | `Rep[]` |
| `GET /supervisors/:svId` | `SV1…SV5` | KPI команды, строки ТП, последние 50 отметок; 404 |
| `GET /reps/:repId/plan` | `R01…R30` | активный план ТП с текущими статусами; 404 |
| `GET /outlets/:outletId` | `O0001…` | карточка точки, категории, активный план; 404 |
| `GET /insights` | — | `model_report.payload` |
| `GET /search?q=` | ≥ 2 символа | `{ reps: [...], outlets: [...] }` |
| `GET /events` | `svId`, `repIds=R01,R02`, `limit` (1–500, по умолчанию 50) | `FieldEvent[]`, новые сверху, без служебных полей Telegram |
| `POST /field-events` | заголовок `X-Internal-Token`, тело ниже | `201` · `200` дубль · `400` · `401` · `403` · `404` · `409` · `503` · `500` |
| `GET /supervisors` | — | `{ supervisors: [{ supervisor_id, supervisor_name, status, reps, reps_count, outlets_count, updated_at }], updated_at, loaded_at }` |
| `GET /supervisors/:svId` | — | сводка команды (как раньше) + `supervisor: { …, reps: [{ rep_id, rep_name, outlets_count }] }`; пустая команда — нули, а не 404 |
| `GET /supervisors/import-template.csv` | — | шаблон CSV |
| `POST /admin/login` | `{ login, password }` + `X-Requested-With` | `200` · `401` · `403` · `429` · `503` (не настроено) |
| `POST /admin/logout` · `GET /admin/me` | — | `{ ok }` · `{ configured, authenticated, login }` |
| `POST /admin/supervisors/import/preview` | `{ file_name, content_base64 }` | preview (база не меняется) |
| `POST /admin/supervisors/import/commit` | `{ file_name, content_base64, plan_hash, confirm_reassign }` | `201 { result, preview, results_csv }` · `400` нет подтверждения · `409` данные изменились · `422` ошибки в файле |
| `POST /admin/supervisors` | `{ supervisor_id, supervisor_name, rep_ids, dry_run }` | `200` проверка · `201` создан · `422 { errors }` — ничего не сохранено |
| `PATCH /admin/supervisors/:svId` | `{ status: "active" \| "archived" }` | `200` · `409` есть ТП |
| `PATCH /admin/reps/:repId` | `{ supervisor_id, expected_supervisor_id }` | `200` · `409` закрепление уже другое / цель в архиве |
| `GET /admin/supervisors/free-reps` | — | ТП, чей супервайзер в архиве (можно назначить без переназначения) |
| `GET /admin/supervisors/changes` · `GET /admin/supervisors/:svId/history` | `limit` | журнал изменений · история закреплений |

Все `/admin/*` без сессии → `401`; изменения без `X-Requested-With` → `403`.

### `GET /api/status`
```json
{ "mode": "local", "data_updated_at": "2026-12-12T13:05:44Z",
  "last_event_at": "2026-12-12T16:26:56.867Z", "server_time": "2026-12-12T16:27:20.301Z" }
```

### `GET /api/events?repIds=R05&limit=1`
```json
[ { "id": 5, "plan_item_id": 7721, "rep_id": "R05", "outlet_id": "O1932", "sku_id": "S11",
    "status": "placed", "note": null, "created_at": "2026-12-12T16:26:56.867Z" } ]
```
В Supabase `id` — uuid (строка), в локальном режиме — число.

### `POST /api/field-events` — только для бота
Заголовок `X-Internal-Token: <INTERNAL_API_TOKEN>` (общий секрет бота и сервера, сравнивается за постоянное время).
```json
{ "plan_item_id": 7721, "status": "placed", "tg_user_id": 123456789, "tg_callback_id": "необязательно", "note": "необязательно" }
```
Ответ `201` (создана) или `200` (такая отметка уже есть):
```json
{ "event": { "id": 5, "plan_item_id": 7721, "status": "placed", "created_at": "…" }, "duplicate": false }
```
| Код | Когда |
|---|---|
| `503` | на сервере не задан `INTERNAL_API_TOKEN` — запись через API выключена |
| `401` | нет заголовка или неверный токен |
| `400` | неверные `plan_item_id` / `status`, нет `tg_user_id`, `tg_callback_id` длиннее 128 символов |
| `404` | строка плана не найдена |
| `403` | `tg_user_id` не администратор и не подтверждённый владелец строки (`plan_items.rep_id`) |
| `409` | строка не `new` или устарела (`is_active = false`) |
| `500` | понятный текст: например, «База Supabase не обновлена: примените …» (детали — только в логе сервера) |

## 7. Переменные окружения (`backend/.env`, значения не коммитить)

| Переменная | Обязательна | Назначение |
|---|---|---|
| `SUPABASE_URL` | для Supabase | адрес проекта |
| `SUPABASE_SERVICE_ROLE_KEY` | для Supabase | серверный ключ; также принимаются `SUPABASE_SECRET_KEY` или `SUPABASE_SERVICE_KEY` |
| `TELEGRAM_BOT_TOKEN` | для бота | токен @BotFather |
| `TELEGRAM_ADMIN_IDS` | да, чтобы подтверждать заявки | администраторы через запятую; значения по умолчанию нет |
| `TELEGRAM_REP_MAP` | нет | привязка `123456789:R01,…` без подтверждения |
| `INTERNAL_API_TOKEN` | для локального режима | общий секрет бота и сервера для `POST /field-events` |
| `LOCAL_STATE_DIR` | нет | папка привязок в локальном режиме, по умолчанию `backend/.local` (в `.gitignore`) |
| `WEB_ADMINS` | для раздела «Супервайзеры» | `login:scrypt:…` через запятую (`npm run admin:hash -- <логин>`) |
| `COOKIE_SECURE` | нет | `1` — cookie администратора только по HTTPS |
| `SERVE_WEB` | нет | `0` — не раздавать `web/` этим сервером |
| `PORT` | нет | порт REST API, по умолчанию 4000 |
| `API_URL` | нет | адрес API для бота в локальном режиме |

Если задан `SUPABASE_URL`, но нет ключа, сервер и бот **не запускаются** и пишут, какой переменной не хватает.

## 8. Проверка

`npm run test:bot` — 23 сквозные проверки. Тест обнуляет переменные Supabase до загрузки модулей и прерывается, если режим не локальный; сервер API поднимается внутри теста на свободном порту; callback id уникальны в каждом запуске; привязки пишутся во временную папку, которая удаляется в конце. Рабочая база не затрагивается.

`npm run test:supervisors` — 18 проверок раздела «Супервайзеры» в том же изолированном режиме: CSV (корректный файл, пустые поля, неизвестный ТП, повторы, конфликт, неверные ID и имена, кодировки, `;` и BOM), отказ без входа и без заголовка CSRF, ограничение подбора пароля, preview без изменений базы, атомарность при сбое записи, повторяемость, журнал, сводки, ручное добавление, переназначение, архив, недоступность служебных файлов сайта.
SQL-функции проверяются на локальном PostgreSQL (см. отчёт в PR): откат при устаревшем закреплении, повтор без изменений, отказ `anon` на запись и чтение журнала.

## 9. Telegram Mini App (`/api/tma/*`, страница `/tma/`)

Подробная инструкция (Supabase, туннель, @BotFather): `TELEGRAM_MINI_APP.md`.

- **Вход:** заголовок `Authorization: tma <initData>` в каждом запросе. Сервер проверяет подпись (`telegram-auth.ts`: HMAC-SHA256, ключ `HMAC_SHA256("WebAppData", TELEGRAM_BOT_TOKEN)`), срок `auth_date` — 24 ч. Без подписи или с чужой/просроченной подписью → `401`; без `TELEGRAM_BOT_TOKEN` на сервере → `503`. Telegram ID из тела запроса или URL не используется.
- **Права:** `access.ts`. Обычный пользователь работает только со своим подтверждённым ТП (или ТП из `TELEGRAM_REP_MAP`); `?rep=` с чужим ТП → `403`. Администратор (`TELEGRAM_ADMIN_IDS`) передаёт `?rep=R05` для любого ТП.
- **Запись:** `POST /items/:id/events` → `canMark` → `recordFieldEvent` → `record_field_event`, `tg_callback_id = "tma:<key>"`. Новых таблиц и миграций нет.
- Все ответы — `Cache-Control: no-store`; служебных полей Telegram в ответах нет.

| Метод и путь | Кто | Тело / параметры | Ответ |
|---|---|---|---|
| `GET /tma/me` | все | — | `{ user, is_admin, rep_id, locked, request: {status, requested_rep_id} \| null, admins_configured, reps[], pending_count? }` |
| `POST /tma/request` | не админ | `{ rep_id }` | `201 { request, admins_notified }` · `400` · `403` (REP_MAP) · `409` уже подтверждён · `503` нет администраторов |
| `GET /tma/plan` | ТП / админ `?rep=` | — | `{ rep, done, touched, summary: {outlets, new_count, potential_kzt, current_count, current_amount_kzt, current_kg, dns_count}, items[] (новые по убыванию EV), current[], do_not_sell[] }` |
| `GET /tma/outlets` | ТП / админ | — | `{ rep_id, outlets: [{ outlet_id, type, district, total, touched, done }] }` |
| `GET /tma/outlets/:id` | ТП / админ | `O0016`, `о16`, `16` | карточка как на сайте: `outlet` (с `basket_shares`, `calibration_weight`, заказами, SKU, датой открытия), `is_new, foreign, traffic_profile, similar[] (can_open — только админ), new[], skus[]` (все SKU: категория, решение ядра, статус, прогноз, причина); чужая → `403` |
| `GET /tma/items/:id` | ТП / админ | — | `{ item, outlet, history[] }`; чужая → `403`; устарела → `404` |
| `POST /tma/items/:id/events` | ТП / админ | `{ status, key }`, key — uuid нажатия | `201` · `200 duplicate` · `400` · `403` · `409` устарела |
| `GET /tma/model` | админ или подтверждённый ТП | — | анализ модели как на сайте: `engine, fold_error, wape, baseline_fold_error, n_pairs, groups[] (с baseline), stability, categories, clean, seasonality, top_errors[]`; без подтверждения → `403` |
| `GET /tma/search` | ТП / админ | `q`, `rep` | `{ rep_id, reps[] (только админ), outlets[] (ТП — только свои), items[] (товар в плане ТП) }` |
| `GET /tma/admin/supervisors` | админ | — | `[{ supervisor_id, supervisor_name, reps_count }]` |
| `GET /tma/admin/team/:svId` | админ | — | `{ supervisor_id, supervisor_name, kpi, reps[] }`, у ТП: `outlets, new_count, new_done, new_touched, new_ev_kzt, avg_prob_pass, returns_docs, returns_flag` |
| `GET /tma/admin/events` | админ | `limit` ≤ 200, `rep`, `sv` | отметки с `rep_name`, `sku_name`, новые сверху |
| `GET /tma/admin/requests` | админ | — | заявки `pending` |
| `POST /tma/admin/requests/:tgId` | админ | `{ approve: true \| false }` | `200` · `409` уже обработана; пользователю уходит сообщение от бота |

Уведомления (новая заявка → администраторам с кнопками `apr:/rej:` бота; решение → пользователю) отправляются через Bot API. Если отправить не удалось, действие всё равно выполняется, а ошибка пишется в лог без токена.

`TMA_URL` (https, в `backend/.env`) — бот ставит кнопку меню «Приложение» и включает `/app`.
