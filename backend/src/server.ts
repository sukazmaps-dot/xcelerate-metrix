// REST API для веб-дашборда и бота. Запуск: npm run dev:server (PORT из .env, по умолчанию 4000).
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express, { type Request, type Response, type NextFunction } from 'express';
import { MODE, ROOT, envWarnings, repo } from './supabase.js';
import { createAccess, type Access } from './access.js';
import { createWebAuth, type WebAuth } from './web-auth.js';
import { createMiniAppRouter, telegramNotifier, type Notify } from './miniapp.js';
import {
  commitCsv, createSupervisor, freeReps, listSupervisors, previewCsv, reassignRep, setSupervisorStatus,
  supervisorChanges, supervisorHistory,
} from './supervisors.js';
import { CSV_TEMPLATE, MAX_CSV_BYTES, resultsCsv } from './supervisor-csv.js';
import {
  dataStatus, humanError, insights, outletCard, recordFieldEvent, repPlan, search, supervisorSummary, UserFacingError,
} from './service.js';
import { workspaceRouter } from './workspace.js';
import { createAccounts, type Accounts } from './accounts.js';
import type { FieldStatus } from './types.js';

const STATUSES: FieldStatus[] = ['placed', 'rejected_space', 'rejected_price', 'revisit'];

/** Сравнение токенов за постоянное время (не выдаёт длину совпавшего префикса). */
function sameSecret(given: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function createApp(opts: {
  access?: Access; internalToken?: string; webAuth?: WebAuth; serveWeb?: boolean;
  /** Токен бота для проверки initData мини-аппа (по умолчанию TELEGRAM_BOT_TOKEN). */
  botToken?: string; notify?: Notify;
  /** Пользователи и группы (по умолчанию — Supabase или backend/.local) */
  accounts?: Accounts;
} = {}) {
  const access = opts.access ?? createAccess();
  const accounts = opts.accounts ?? createAccounts();
  // Администраторы: WEB_ADMINS из .env + активные администраторы из базы (app_accounts)
  const auth = opts.webAuth ?? createWebAuth({
    lookup: async (login) => {
      const a = await accounts.get(login);
      return a && a.role === 'admin' && a.status === 'active' && a.source === 'db' && a.password_hash ? a.password_hash : undefined;
    },
  });
  const botToken = opts.botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? '';
  const notify = opts.notify ?? telegramNotifier(botToken);
  const internalToken = (opts.internalToken ?? process.env.INTERNAL_API_TOKEN ?? '').trim();

  const app = express();
  app.disable('x-powered-by');
  app.use('/api', (_req,res,next)=>{res.setHeader('Cache-Control','no-store');next();});
  // Same-origin web app; no cross-origin credentialed API.
  const smallJson = express.json({ limit: '16kb' });
  const fileJson = express.json({ limit: `${Math.ceil((MAX_CSV_BYTES * 4) / 3 / 1024) + 16}kb` }); // base64 файла CSV
  app.use((req, res, next) => (req.path.startsWith('/api/admin/supervisors/import/') ? fileJson : smallJson)(req, res, next));

  type H = (req: Request, res: Response) => Promise<unknown>;
  const route = (fn: H) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
  const notFound = (res: Response, error: string) => res.status(404).json({ error });

  app.get('/api/health', (_req, res) => res.json({ ok: true, mode: MODE }));

  app.use('/api/analytics', workspaceRouter({ admin: auth, accounts, notify: (id, text) => notify(id, text), adminTelegramIds: () => access.adminIds }));
  // Legacy data endpoints are admin-only; trusted bot may read events in local mode.
  app.use(['/api/status','/api/reps','/api/supervisors','/api/outlets','/api/insights','/api/search','/api/events'], (req,res,next)=> {
    if(['/api/events','/api/status'].includes(req.originalUrl.split('?')[0]) && internalToken && sameSecret(req.get('x-internal-token')??'',internalToken)) return next();
    return auth.require(req,res,next);
  });

  // Время последнего обновления данных модели (seed) и последней отметки из Telegram
  app.get('/api/status', route(async (_req, res) => res.json(await dataStatus())));

  app.get('/api/reps', route(async (_req, res) => res.json(await repo().reps())));

  // Список супервайзеров из справочника (ID, имя, статус, число ТП и точек) + время последнего изменения
  app.get('/api/supervisors', route(async (_req, res) => res.json(await listSupervisors())));

  // Шаблон CSV для импорта
  app.get('/api/supervisors/import-template.csv', (_req, res) => {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="supervisors-template.csv"');
    res.send('\ufeff' + CSV_TEMPLATE);
  });

  app.get('/api/supervisors/:svId', route(async (req, res) => {
    const data = await supervisorSummary(req.params.svId.toUpperCase());
    return data ? res.json(data) : notFound(res, 'Супервайзер не найден');
  }));

  app.get('/api/reps/:repId/plan', route(async (req, res) => {
    const data = await repPlan(req.params.repId.toUpperCase());
    return data ? res.json(data) : notFound(res, 'ТП не найден');
  }));

  app.get('/api/outlets/:outletId', route(async (req, res) => {
    const data = await outletCard(req.params.outletId.toUpperCase());
    return data ? res.json(data) : notFound(res, 'Точка не найдена');
  }));

  app.get('/api/insights', route(async (_req, res) => res.json(await insights())));

  app.get('/api/search', route(async (req, res) => res.json(await search(String(req.query.q ?? '')))));

  // Лента отметок: ?svId=SV1 | ?repIds=R01,R02, ?limit=50 (до 500). Новые сверху. Без служебных полей Telegram.
  app.get('/api/events', route(async (req, res) => {
    const sv = String(req.query.svId ?? '').toUpperCase();
    const only = String(req.query.repIds ?? '').toUpperCase().split(',').map((x) => x.trim()).filter(Boolean);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500);
    const reps = (await repo().reps())
      .filter((r) => (!sv || r.supervisor_id === sv) && (!only.length || only.includes(r.rep_id)))
      .map((r) => r.rep_id);
    res.json(reps.length ? await repo().events(reps, limit) : []);
  }));

  // Запись отметки — только для доверенного бота (заголовок X-Internal-Token) и только по своей строке плана.
  app.post('/api/field-events', route(async (req, res) => {
    if (!internalToken) {
      return res.status(503).json({ error: 'Запись отметок через API выключена: задайте INTERNAL_API_TOKEN в backend/.env сервера и бота.' });
    }
    const given = req.get('x-internal-token') ?? '';
    if (!given || !sameSecret(given, internalToken)) {
      return res.status(401).json({ error: 'Нет доступа: неверный или отсутствующий X-Internal-Token.' });
    }
    const { plan_item_id, status, note, tg_user_id, tg_callback_id } = req.body ?? {};
    if (!Number.isInteger(plan_item_id) || !STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Нужны plan_item_id (целое число) и status: ' + STATUSES.join(', ') });
    }
    if (!Number.isSafeInteger(tg_user_id) || tg_user_id <= 0) {
      return res.status(400).json({ error: 'Нужен tg_user_id — Telegram ID того, кто ставит отметку.' });
    }
    if (tg_callback_id !== undefined && (typeof tg_callback_id !== 'string' || tg_callback_id.length > 128)) {
      return res.status(400).json({ error: 'tg_callback_id — строка до 128 символов.' });
    }
    const item = await repo().planItem(plan_item_id);
    if (!item) return notFound(res, 'Строка плана не найдена.');
    if (!(await access.canMark(tg_user_id, item))) {
      return res.status(403).json({ error: 'Нет прав отмечать эту строку плана: она закреплена за другим ТП.' });
    }
    const result = await recordFieldEvent(plan_item_id, status, {
      note: typeof note === 'string' ? note.slice(0, 500) : undefined,
      tgUserId: tg_user_id,
      callbackId: tg_callback_id,
    });
    // 201 — создана новая отметка, 200 — такая отметка уже была (повторное нажатие)
    res.status(result.duplicate ? 200 : 201).json(result);
  }));

  // --------------------------- Telegram Mini App ---------------------------
  // Пользователь — только из initData (HMAC с токеном бота), права — access.ts, отметки — record_field_event.
  app.use('/api/tma', createMiniAppRouter({
    access, botToken, notify, accounts,
  }));

  // --------------------------- администрирование сайта ---------------------------
  app.post('/api/admin/login', route((req, res) => auth.login(req, res) as Promise<unknown>));
  app.post('/api/admin/logout', (req, res) => {if(req.get('x-requested-with')!=='metrix-web')return res.status(403).json({error:'Запрос отклонён.'});return auth.logout(req,res);});
  app.get('/api/admin/me', (req, res) => auth.me(req, res));
  app.use('/api/admin', auth.require); // всё ниже — только для вошедшего администратора

  const fileBytes = (body: any): { bytes: Buffer; name: string } => {
    const name = String(body?.file_name ?? 'import.csv').replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 120);
    if (typeof body?.content_base64 !== 'string' || !body.content_base64) throw new UserFacingError('Нет содержимого файла (content_base64).', 400);
    const bytes = Buffer.from(body.content_base64, 'base64');
    if (bytes.length > MAX_CSV_BYTES) throw new UserFacingError(`Файл больше ${MAX_CSV_BYTES / 1024} КБ.`, 413);
    return { bytes, name };
  };

  // Проверка CSV: только чтение, база не меняется
  app.post('/api/admin/supervisors/import/preview', route(async (req, res) => {
    const { bytes, name } = fileBytes(req.body);
    const preview = await previewCsv(bytes, name);
    res.json({ ...preview, results_csv: resultsCsv(preview.lines) });
  }));

  // Подтверждение импорта: сервер проверяет файл заново и применяет план одной транзакцией
  app.post('/api/admin/supervisors/import/commit', route(async (req, res) => {
    const { bytes, name } = fileBytes(req.body);
    const { result, preview } = await commitCsv(bytes, name, String(req.body?.plan_hash ?? ''), req.body?.confirm_reassign === true, auth.actor(req));
    const lines = preview.lines.map((l) => (l.result === 'reassign' ? { ...l, reason: `переназначен: ${l.reason}` } : l));
    res.status(201).json({ result, preview, results_csv: resultsCsv(lines, { reassign: 'переназначен' }) });
  }));

  app.get('/api/admin/supervisors/free-reps', route(async (_req, res) => res.json(await freeReps())));
  app.get('/api/admin/supervisors/changes', route(async (req, res) => {
    res.json(await supervisorChanges(Math.min(Math.max(Number(req.query.limit) || 20, 1), 100)));
  }));
  app.get('/api/admin/supervisors/:svId/history', route(async (req, res) => {
    res.json(await supervisorHistory(req.params.svId.toUpperCase(), 50));
  }));

  // Ручное добавление: dry_run=true — только проверка и итоговое назначение
  app.post('/api/admin/supervisors', route(async (req, res) => {
    const out = await createSupervisor(
      { supervisor_id: req.body?.supervisor_id, supervisor_name: req.body?.supervisor_name, rep_ids: req.body?.rep_ids ?? [] },
      auth.actor(req), req.body?.dry_run === true,
    );
    res.status(out.dry_run ? 200 : 201).json(out);
  }));

  // Статус супервайзера: active | archived (архивировать можно только без представителей)
  app.patch('/api/admin/supervisors/:svId', route(async (req, res) => {
    const status = req.body?.status;
    if (status !== 'active' && status !== 'archived') return res.status(400).json({ error: 'status: active или archived.' });
    res.json(await setSupervisorStatus(req.params.svId.toUpperCase(), status, auth.actor(req)));
  }));

  // Переназначение представителя (expected_supervisor_id защищает от одновременных изменений)
  app.patch('/api/admin/reps/:repId', route(async (req, res) => {
    const to = String(req.body?.supervisor_id ?? '').trim();
    const expected = String(req.body?.expected_supervisor_id ?? '').trim();
    if (!to || !expected) return res.status(400).json({ error: 'Нужны supervisor_id и expected_supervisor_id.' });
    res.json(await reassignRep(req.params.repId.toUpperCase(), to, expected, auth.actor(req)));
  }));

  // --------------------------- сайт ---------------------------
  // Тот же адрес, что у API: cookie администратора работает без передачи секретов в браузер.
  if (opts.serveWeb ?? process.env.SERVE_WEB !== '0') {
    const webDir = path.join(ROOT, 'web');
    const allowed = /^\/(?:index\.html|workspace\.html|[\w-]+\.(?:css|js)|assets\/[\w.-]+\.(?:svg|png|webp|ico)|tma\/(?:index\.html|[\w-]+\.(?:css|js)))$/;
    // Mini App: Telegram script is the only external resource; disable caching in Telegram's webview.
    const tmaHeaders = {
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self' data:; " +
        "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'",
    };
    app.get(/^\/(?!api(?:\/|$)).*/, (req, res, next) => {
      if (req.path === '/' && req.query.screen === 'supervisors') return res.redirect('/index.html?screen=supervisors');
      if (req.path === '/tma') return res.redirect(301, '/tma/');
      const p = req.path === '/' ? '/index.html' : req.path === '/tma/' ? '/tma/index.html' : req.path;
      if (!allowed.test(p) || /generate-config|supabase-config|\.example\./.test(p)) return next();
      const headers = p.startsWith('/tma/')
        ? tmaHeaders
        : {
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'X-Frame-Options': 'DENY',
            ...(p === '/workspace.html'
              ? { 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" }
              : {}),
          };
      res.sendFile(path.join(webDir, p), { dotfiles: 'deny', headers }, (e) => e && next());
    });
  }

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof UserFacingError) {
      const extra = err as any;
      return res.status(err.status).json({ error: err.message, ...(extra.errors ? { errors: extra.errors } : {}), ...(extra.preview ? { preview: extra.preview } : {}) });
    }
    if ((err as any).type === 'entity.parse.failed') return res.status(400).json({ error: 'Тело запроса — не JSON.' });
    if ((err as any).type === 'entity.too.large') return res.status(413).json({ error: 'Слишком большой запрос.' });
    console.error(err);
    res.status(500).json({ error: humanError(err) });
  });

  return app;
}

// Запуск сервера только при прямом вызове файла (тест импортирует createApp без прослушивания порта)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.INTERNAL_API_TOKEN) {
    console.warn('⚠ INTERNAL_API_TOKEN не задан — POST /api/field-events выключен (в режиме Supabase бот пишет в базу напрямую).');
  }
  const port = Number(process.env.PORT ?? 4000);
  if (!process.env.TELEGRAM_BOT_TOKEN) console.warn('⚠ TELEGRAM_BOT_TOKEN не задан — мини-приложение (/tma/) не сможет проверить вход.');
  for (const w of envWarnings()) console.warn(`⚠ ${w}`);
  if (!process.env.WEB_ADMINS) console.warn('⚠ WEB_ADMINS не задан — вход администратора сайта выключен (npm run admin:hash).');
  createApp().listen(port, () => console.log(`Сайт: http://localhost:${port}/ · Мини-апп: http://localhost:${port}/tma/ · API: http://localhost:${port}/api (режим данных: ${MODE})`));
}
