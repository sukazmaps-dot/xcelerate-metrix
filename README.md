> **Запуск и доступ:** см. [`START_V4.md`](START_V4.md) — рабочее место, роли (администратор, супервайзер, ТП), объединённые группы, мини-приложение.

> **Версия V2:** [Инструкция запуска и демонстрации](START_V2.md). Основной интерфейс теперь доступен через backend; инструкции V1 ниже сохранены для справки.

<div align="center">

# 📦 XCELERATE × metrix
### Система прогнозирования спроса и рекомендаций постановок SKU в торговые точки

![Hackathon](https://img.shields.io/badge/Hackathon-XCELERATE%202026-6366f1?style=for-the-badge)
![Python](https://img.shields.io/badge/ML-Python%203.10+-3776AB?style=for-the-badge&logo=python&logoColor=white)
![TypeScript](https://img.shields.io/badge/Backend-TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/Frontend-React%20%2B%20CSS%20Modules-61DAFB?style=for-the-badge&logo=react&logoColor=black)
![Supabase](https://img.shields.io/badge/DB%20%26%20Realtime-Supabase-3ECF8E?style=for-the-badge&logo=supabase&logoColor=white)
![Telegram](https://img.shields.io/badge/Field%20App-Telegram%20Bot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)

[Быстрый старт для жюри](#-быстрый-старт-для-жюри-и-автопроверки) • [Структура](#-структура-репозитория) • [Зоны команды](#-распределение-ролей) • [Локальный запуск](#-локальный-запуск-для-команды) • [Схема БД](#-контракт-данных-supabase) • [Git-правила](#-правила-работы-в-git)

</div>

---

## 🎯 О проекте

Решение для кейса **metrix** на хакатоне **XCELERATE (12–13 декабря 2026)**.  
Платформа помогает дистрибьютору решать три задачи: сегментировать **3 000 торговых точек** по **40 SKU**, прогнозировать продажи новых постановок на январь–февраль 2027 и формировать ежемесячный план для **30 торговых представителей (ТП)** и **5 супервайзеров**.

### Архитектура системы

```text
[ data/*.csv ] ──▶ [ ml/run.py (Python, офлайн) ]
                        │
                        ├──▶ submission/ (categories.csv, forecast.csv, plan.csv)   ← Автопроверка жюри
                        │
                        └──▶ ml/export_web.json ──▶ [ backend/src/seed.ts ]
                                                          │
                                                          ▼
                                               [ Supabase (PostgreSQL) ]
                                                  ▲               │
                             Отметки из поля      │               │ Realtime WebSocket
                           (Поставил / Отказ)     │               ▼
                       [ Telegram-бот ТП ] ◀──────┴──▶ [ React-дашборд супервайзера ]
```

> **Ключевой принцип:** ML-ядро (`ml/run.py`) полностью автономно. Для воспроизведения прогнозов и проверки метрик **S1 / S2 / S3** не требуются Node.js, Supabase или Telegram.

---

## ⚡ Быстрый старт для жюри и автопроверки

1. Поместите исходные файлы датасета в папку `data/` (путь задаётся константой `DATA` в начале `ml/run.py`).
2. Используйте Python **3.13.7** и установите зафиксированные зависимости:

```bash
pip install -r ml/requirements.txt
python ml/run.py
```

После завершения работы (фиксированный `seed`, без ручных шагов, время выполнения до 30 минут) в папке `submission/` будут сформированы:

| Файл | Колонки | Назначение |
| :--- | :--- | :--- |
| `categories.csv` | `outlet_id, sku_id, category` | Интерпретируемые категории точек по каждому SKU (3–6 + `KA`) |
| `forecast.csv` | `outlet_id, sku_id, units_per_month` | Прогноз продаж для всех `4 000` пар из `test_pairs.csv` |
| `plan.csv` | `rep_id, outlet_id, sku_id, action, units, amount_kzt, kg, reason` | План для каждого ТП: `current`, до 15 `new` и `do_not_sell` |

`forecast.csv` содержит все пары из `test_pairs.csv`; `units_per_month` — среднее за январь и февраль 2027 года с учётом нулевых месяцев и округлением к шагу 0.5. В `categories.csv` должна быть категория для каждой пары точка–товар, не более 7 разных категорий на один SKU (до 6 сегментов и отдельная категория KA). Для строк `new` не допускаются отгрузки этого товара в точку за последние 12 месяцев и пары из `val_pairs.csv`; лимит плана — 15 новых строк на ТП. Версия Python и все зависимости зафиксированы для воспроизводимого запуска.

---

## 📁 Структура репозитория

```text
xcelerate-metrix/
├── data/                                # Исходные CSV из архива кейса (в .gitignore)
├── ml/
│   ├── run.py                           # Один запуск: DATA -> submission/*.csv + export_web.json
│   └── requirements.txt                 # Зависимости Python
├── submission/                          # Финальные артефакты для сдачи
│   ├── categories.csv
│   ├── forecast.csv
│   ├── plan.csv
│   └── method.md                        # 1 страница о методе по шаблону кейса
├── backend/                             # TypeScript: API + Telegram-бот + сидер БД
│   ├── src/
│   │   ├── bot.ts                       # Telegram-бот для ТП (grammY / Telegraf)
│   │   ├── server.ts                    # REST API (или Route Handlers в Next.js)
│   │   ├── seed.ts                      # Разовая заливка CSV/JSON в Supabase
│   │   └── supabase.ts                  # Клиент Supabase
│   └── package.json
└── web/                                 # Статическое приложение HTML/CSS/JS
    ├── src/
    │   ├── pages/                       # (или app/ при использовании Next.js)
    │   │   ├── SupervisorDashboard/     # Сводка SV1–SV5 + Realtime прогресс из бота
    │   │   ├── RepPlan/                 # Топ-15 новых постановок + стоп-лист do_not_sell
    │   │   ├── OutletCard/              # ДНК корзины в %, аналоги, калибровка новых точек
    │   │   └── ModelInsights/           # Наша модель vs starter, разбор ошибок и мифов
    │   └── styles/
    │       └── tokens.module.css        # Единые CSS-переменные (цвета, отступы, сетка)
    └── package.json
```

---

## 👥 Распределение ролей

| Направление | Папки | Основные задачи |
| :--- | :--- | :--- |
| **ML & Data** | `ml/`, `submission/` | Очистка дублей, возвратов и ошибок количества в `shipments.csv`; модель прогноза (S1); интерпретируемые категории (S2); отбор топ-15 `new` с учётом риска `min_pack` (S3); написание `method.md` |
| **Backend & Bot** | `backend/`, Supabase | Создание таблиц в Supabase + включение Realtime на `field_events`; скрипт `seed.ts`; API в `server.ts`; Telegram-бот `bot.ts` (выбор ТП `R01–R30`, карточка точки, кнопки «Поставил ✅ / Отказ ❌») |
| **Frontend** | `web/` | Дизайн-система в `tokens.module.css`; 4 экрана дашборда; графики профиля корзины и метрик; живая подписка на обновления из Telegram в `SupervisorDashboard` |

---

## 🛠 Локальный запуск для команды

### 1. Требования
- **Python** `3.10+`
- **Node.js** `20+` (`npm` или `pnpm`)
- Доступ к общему проекту **Supabase** и токен тестового бота от `@BotFather`

### 2. Переменные окружения

Создайте `backend/.env` по образцу `backend/.env.example`. Вебу задайте только адрес API и, если нужны Telegram Realtime-сигналы, публичные параметры Supabase:

**`backend/.env`**
```env
# Заполните только локально по backend/.env.example
```

**`web/.env.local`**
```env
NEXT_PUBLIC_API_BASE_URL=http://localhost:4000
NEXT_PUBLIC_SUPABASE_URL=https://<project-id>.supabase.co
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<publishable-key>
```

`NEXT_PUBLIC_API_BASE_URL` можно не задавать при same-origin запуске через backend. Supabase-переменные необязательны: без них сайт продолжит читать API, но автоматические сигналы Realtime будут недоступны и останется ручное обновление. `npm run build` создаёт игнорируемый Git-файл `web/supabase-config.js`. В браузер нельзя помещать `SUPABASE_SECRET_KEY`, `service_role` или токен бота.

### 3. Пошаговый запуск

```bash
# Шаг 1. (Если обновляли модель) Сгенерировать CSV и витрину export_web.json
pip install -r ml/requirements.txt
python ml/run.py

# Шаг 2. Залить агрегаты в Supabase (повторять только после обновления модели)
cd backend
npm install
npx tsx src/seed.ts
```

Запустите API вместе со статическим веб-интерфейсом в **первом окне CMD** из корня репозитория:

```bat
cd backend
npm install
npm run dev:server
```

API и сайт доступны по `http://localhost:4000/`. Для обновления отметок Telegram запустите бота отдельно во **втором окне CMD**:

```bash
cd backend
npm run dev:bot
```

`npm run build` в `web/` только создаёт конфигурацию. `npx serve .` раздаёт только статические файлы: он не запускает API или Telegram-бота. Для отдельного статического хостинга задайте `NEXT_PUBLIC_API_BASE_URL` адресом API и настройте CORS; администраторские cookie работают только с того же origin, что и backend.

В `backend/.env` задайте необходимые серверные параметры по `backend/.env.example`; не публикуйте этот файл. В боте `/whoami` показывает Telegram ID пользователя, `/start` и `/plan` показывают новые постановки. Ответ записывается в `field_events`; при настроенном публичном Supabase-клиенте Realtime сообщает вебу об обновлении.

---

## 🖥 Интерфейс metrix Forecast

Интерфейс находится в `web/index.html`. Сводка, план ТП, карточка точки, анализ модели, поиск и отметки читают проверенные REST-маршруты, описанные в `backend/API_CONTRACT.md`. Supabase Realtime использует общий клиент `web/supabase-client.js` только как сигнал для обновления данных; без него доступна ручная кнопка обновления.

### Раздел «Супервайзеры» (администрирование)

Список супервайзеров, карточка команды, ручное добавление, импорт CSV (`supervisor_id,supervisor_name,rep_id`) с проверкой до записи и переназначение ТП. Изменения доступны только администратору сайта.

1. Примените миграции по порядку: `supabase/migrations/20261212210000_telegram_bot_reliability.sql`, затем `20261212230000_supervisors_admin.sql` (Supabase → SQL Editor).
2. Создайте учётную запись: `cd backend && npm run admin:hash -- <логин>` и добавьте строку `WEB_ADMINS=…` в `backend/.env`.
3. Запустите `npm run dev:server` и откройте сайт **через сервер**: `http://localhost:4000/?screen=supervisors` (cookie администратора работает только с того же адреса).

Подробности, формат CSV и коды ошибок — `backend/API_CONTRACT.md`, разделы 4–6.

### Telegram Mini App

Мини-приложение бота @mytmetrixbot: план ТП, карточки товаров, отметки, точки; для администратора — команда, лента отметок, заявки. Страница `web/tma/`, адрес `http://localhost:4000/tma/` (в Telegram — через HTTPS-туннель). Настройка Supabase, туннеля и @BotFather — в [`TELEGRAM_MINI_APP.md`](TELEGRAM_MINI_APP.md).

## 🗄 Контракт данных (Supabase)

> ⚠️ **Важно:** сырой `shipments.csv` (`578 тыс.` строк) в базу **не загружаем**. Сидер заливает только готовые агрегаты из `submission/` и `ml/export_web.json`.

| Таблица | Содержимое | Кто использует |
| :--- | :--- | :--- |
| `reps` | `rep_id`, `rep_name`, `supervisor_id` | Web, Bot |
| `skus` | `sku_id`, `name`, `sku_group`, `price_kzt`, `weight_kg`, `min_pack` | Web, Bot |
| `outlets` | Карточка точки + `monthly_revenue_kzt`, `basket_shares` (JSONB), `calibration_weight` (0..1 для новых точек), `similar_outlets` (JSONB) | Web (`OutletCard`), Bot |
| `plan_items` | Строки `plan.csv` + `prob_pass_min_pack`, `expected_value_kzt`, `reason` | Web (`RepPlan`), Bot |
| `outlet_sku_categories` | Строки `categories.csv` (`outlet_id`, `sku_id`, `category`) | Web (`OutletCard`) |
| `field_events` ⚡ | **Realtime ON.** События из Telegram (`placed`, `rejected_space`, `rejected_price`, `revisit`) | Bot (запись) ➔ Web (чтение) |
| `model_report` | JSON с метриками нашей модели vs `starter.ipynb` и 3 главными ошибками | Web (`ModelInsights`) |

---

## 🌿 Правила работы в Git

1. Ветка **`main`** всегда остаётся рабочей — перед пушем/мерджем проект должен запускаться без ошибок.
2. Разработка ведётся в ветках по зонам ответственности:
   - `ml/<feature>` — признаки, модели, валидация
   - `backend/<feature>` — API, сидер, Telegram-бот
   - `web/<feature>` — страницы, компоненты, стили
3. В `.gitignore` обязательно добавлены: `data/*.csv`, `.env`, `.env.local`, `node_modules/`, `__pycache__/`, `.next/`, `dist/`.
4. Перед мерджем изменений в `ml/run.py` проверяем авто-валидацию:
   - повторный запуск даёт идентичный результат (`seed` зафиксирован);
   - в `forecast.csv` ровно `4 000` строк без `NaN` и значений `< 0`;
   - в `plan.csv` не более `15` строк `action = new` на каждого ТП, без пересечений с `val_pairs.csv` и уже стоящими товарами.

---

## ✅ Чек-лист перед сдачей

- [ ] `python ml/run.py` чисто отрабатывает с нуля на исходной папке `data/` быстрее 30 минут.
- [ ] Актуальные файлы `categories.csv`, `forecast.csv`, `plan.csv` лежат в `submission/`.
- [ ] Заполнен `submission/method.md` (1 страница, все 10 пунктов шаблона кейса).
- [ ] `backend/src/seed.ts` прогнан на финальных результатах модели.
- [ ] Проверен живой цикл на демо: **клик в Telegram-боте ➔ запись в `field_events` ➔ мгновенное обновление `SupervisorDashboard`**.
- [ ] Готова 5-минутная презентация с разбором ошибок и живым демо.
