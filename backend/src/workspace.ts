// Рабочее место руководителя: /api/analytics/*
//
// Роли: администратор (все группы) и супервайзер (только назначенные группы; несколько групп = объединённые группы).
// Права читаются из хранилища accounts.ts на КАЖДОМ запросе: отзыв группы или выключение логина действуют сразу.
// Все изменения — только с заголовком X-Requested-With (CSRF) и записываются в журнал доступа.
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ROOT, repo } from './supabase.js';
import { createWebAuth, hashPassword, verifyPassword, CSRF_HEADER, CSRF_VALUE, type WebAuth } from './web-auth.js';
import { createSupervisor, listSupervisors, reassignRep, teamState } from './supervisors.js';
import { outletCard, repPlan, UserFacingError } from './service.js';
import { aggregate, selectGroups } from './analytics-core.js';
import { askAnalytics } from './analytics-ai.js';
import {
  createAccounts, GROUP_RE, LOGIN_RE, type Account, type Accounts, type RequestKind, type Role, type TeamRequest,
} from './accounts.js';
import { normalizeRepId } from './access.js';

const PASSWORD_MIN = 12;
const PASSWORD_MAX = 128;

/** Модельный отчёт: из базы; если в базе нет базового решения (старый seed) — берём его из ml/export_web.json. */
export async function modelReport() {
  const report = (await repo().report()) as Record<string, any>;
  let baseline = report?.baseline ?? null;
  let baselineSource: 'db' | 'local_file' | null = baseline ? 'db' : null;
  if (!baseline) {
    try {
      const local = JSON.parse(fs.readFileSync(path.join(ROOT, 'ml', 'export_web.json'), 'utf8'));
      if (local?.model_report?.baseline) { baseline = local.model_report.baseline; baselineSource = 'local_file'; }
    } catch { /* файла нет — базового решения не будет */ }
  }
  return { report: report ?? {}, baseline, baselineSource };
}

export function publicAccount(a: Account) {
  return {
    login: a.login, role: a.role, display_name: a.display_name, telegram_id: a.telegram_id, status: a.status, groups: a.groups,
    has_password: !!a.password_hash, source: a.source, created_by: a.created_by, created_at: a.created_at || null, updated_at: a.updated_at || null,
  };
}

function checkPassword(pw: unknown): string {
  if (typeof pw !== 'string' || pw.length < PASSWORD_MIN || pw.length > PASSWORD_MAX) {
    throw new UserFacingError(`Пароль: от ${PASSWORD_MIN} до ${PASSWORD_MAX} символов.`, 400);
  }
  return pw;
}
function parseGroups(raw: unknown, active: Set<string>, allowEmpty = false): string[] {
  if (!Array.isArray(raw) || raw.length > 100 || raw.some((g) => typeof g !== 'string')) throw new UserFacingError('Группы: список кодов SV1, SV2…', 400);
  const groups = [...new Set((raw as string[]).map((g) => g.trim().toUpperCase()))];
  if (groups.some((g) => !GROUP_RE.test(g))) throw new UserFacingError('Код группы: SV1, SV2…', 400);
  const unknown = groups.filter((g) => !active.has(g));
  if (unknown.length) throw new UserFacingError(`Нет активных групп: ${unknown.join(', ')}.`, 409);
  if (!allowEmpty && !groups.length) throw new UserFacingError('Выберите хотя бы одну группу.', 400);
  return groups;
}
function parseTelegramId(raw: unknown): number | null {
  if (raw === null || raw === '' || raw === undefined) return null;
  const n = Number(String(raw).trim());
  if (!Number.isSafeInteger(n) || n <= 0) throw new UserFacingError('Telegram ID — число (узнать: @userinfobot).', 400);
  return n;
}

export interface WorkspaceDeps {
  admin: WebAuth;
  accounts?: Accounts;
  /** Уведомление в Telegram (best effort) */
  notify?: (chatId: number, text: string) => Promise<unknown>;
  adminTelegramIds?: () => Set<string>;
}

export function workspaceRouter(deps: WorkspaceDeps) {
  const { admin } = deps;
  const accounts = deps.accounts ?? createAccounts();
  const supervisor = createWebAuth({
    admins: '', cookieName: 'metrix_supervisor', configName: 'WEB_SUPERVISORS',
    lookup: async (login) => {
      const a = await accounts.get(login);
      return a && a.role === 'supervisor' && a.status === 'active' && a.password_hash ? a.password_hash : undefined;
    },
  });
  const router = express.Router();
  // Заявки решаются по одной (отдельная очередь: внутри решения меняются учётные записи со своей очередью)
  let requestQueue: Promise<unknown> = Promise.resolve();
  const requestSerial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = requestQueue.catch(() => undefined).then(fn);
    requestQueue = p;
    return p;
  };
  const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
  const csrf = (req: Request) => {
    if (req.get(CSRF_HEADER) !== CSRF_VALUE) throw new UserFacingError('Запрос отклонён.', 403);
  };

  async function activeGroups() {
    const { supervisors } = await listSupervisors();
    return supervisors.filter((s) => s.status === 'active');
  }

  /** Кто вошёл и какие группы ему доступны. Права перечитываются каждый раз. */
  async function scope(req: Request) {
    const adminLogin = admin.sessionLogin?.(req) ?? null;
    const supLogin = adminLogin ? null : supervisor.sessionLogin?.(req) ?? null;
    const login = adminLogin ?? supLogin;
    if (!login) throw new UserFacingError('Войдите в систему.', 401);
    const role: Role = adminLogin ? 'admin' : 'supervisor';
    // администратор из конфигурации (WEB_ADMINS) всегда действителен, пока он там есть
    const account = (await accounts.get(login)) ?? (adminLogin && admin.isStatic(login) ? {
      login, role: 'admin' as const, display_name: null, password_hash: null, telegram_id: null, status: 'active' as const,
      groups: [], created_by: '.env', created_at: '', updated_at: '', source: 'env' as const,
    } : null);
    // учётная запись удалена/выключена/сменила роль после входа → сессия недействительна
    if (!account || account.status !== 'active' || account.role !== role) {
      (adminLogin ? admin : supervisor).revoke(login);
      throw new UserFacingError('Доступ отозван. Войдите заново.', 401);
    }
    const directory = await activeGroups();
    const allowed = role === 'admin' ? directory : directory.filter((s) => account.groups.includes(s.supervisor_id));
    return { login, role, account, allowed, ids: allowed.map((s) => s.supervisor_id) };
  }
  const adminOnly = (s: { role: Role }) => {
    if (s.role !== 'admin') throw new UserFacingError('Только для администратора.', 403);
  };

  const notifyAdmins = async (text: string) => {
    if (!deps.notify || process.env.TEAM_REQUEST_NOTIFY === '0') return;
    const ids = new Set<string>([...(deps.adminTelegramIds?.() ?? [])]);
    for (const a of await accounts.list()) if (a.role === 'admin' && a.status === 'active' && a.telegram_id) ids.add(String(a.telegram_id));
    await Promise.allSettled([...ids].map((id) => deps.notify!(Number(id), text)));
  };

  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

  // ------------------------------------------------------------------ вход
  router.post('/login', wrap(async (req, res) => {
    if (admin.sessionLogin?.(req) || supervisor.sessionLogin?.(req)) throw new UserFacingError('Сначала выйдите из текущей учётной записи.', 409);
    return req.body?.role === 'admin' ? admin.login(req, res) : supervisor.login(req, res);
  }));
  router.post('/logout', (req, res) => {
    if (req.get(CSRF_HEADER) !== CSRF_VALUE) return res.status(403).json({ error: 'Запрос отклонён.' });
    res.setHeader('Set-Cookie', [admin.drop(req), supervisor.drop(req)]);
    return res.json({ ok: true });
  });

  router.get('/me', wrap(async (req, res) => {
    const s = await scope(req);
    const [skus, directory] = await Promise.all([repo().skus(), activeGroups()]);
    res.json({
      login: s.login, role: s.role, display_name: s.account.display_name, source: s.account.source,
      telegram_linked: !!s.account.telegram_id, can_change_password: s.account.source === 'db' && !!s.account.password_hash,
      groups: s.allowed.map((g) => ({ supervisor_id: g.supervisor_id, supervisor_name: g.supervisor_name, reps_count: g.reps_count })),
      // все активные группы (код и название) — чтобы супервайзер мог запросить доступ к другой
      all_groups: directory.map((g) => ({ supervisor_id: g.supervisor_id, supervisor_name: g.supervisor_name })),
      ai_configured: !!(process.env.AI_API_KEY && process.env.AI_MODEL),
      sku_groups: [...new Set(skus.map((x) => x.sku_group))].sort(),
      storage: s.role === 'admin' ? { kind: await accounts.storageKind(), warning: accounts.warning() } : undefined,
    });
  }));

  router.post('/password', wrap(async (req, res) => {
    csrf(req);
    const s = await scope(req);
    if (s.account.source !== 'db' || !s.account.password_hash) throw new UserFacingError('Пароль этой учётной записи задан в backend/.env.', 409);
    if (!verifyPassword(String(req.body?.current ?? ''), s.account.password_hash)) throw new UserFacingError('Текущий пароль неверен.', 400);
    const next = checkPassword(req.body?.next);
    await accounts.update(s.login, { password_hash: hashPassword(next) }, s.login, 'account.password.self');
    (s.role === 'admin' ? admin : supervisor).revoke(s.login);
    res.json({ ok: true, relogin: true });
  }));

  // ------------------------------------------------------------------ пользователи (администратор)
  router.get('/users', wrap(async (req, res) => {
    const s = await scope(req); adminOnly(s);
    const [list, groups] = await Promise.all([accounts.list(), activeGroups()]);
    res.json({
      storage: { kind: await accounts.storageKind(), warning: accounts.warning() },
      users: list.map(publicAccount),
      groups: groups.map((g) => ({ supervisor_id: g.supervisor_id, supervisor_name: g.supervisor_name, reps_count: g.reps_count })),
    });
  }));

  router.post('/users', wrap(async (req, res) => {
    csrf(req);
    const s = await scope(req); adminOnly(s);
    const role: Role = req.body?.role === 'admin' ? 'admin' : 'supervisor';
    const login = String(req.body?.login ?? '').trim().toLowerCase();
    if (!LOGIN_RE.test(login)) throw new UserFacingError('Логин: 2–40 символов a–z, 0–9, точка, дефис, подчёркивание.', 400);
    const active = new Set(s.ids);
    const groups = role === 'supervisor' ? parseGroups(req.body?.groups ?? [], active, true) : [];
    const telegramId = parseTelegramId(req.body?.telegram_id);
    const password = req.body?.password ? checkPassword(req.body.password) : null;
    if (!password && !telegramId) throw new UserFacingError('Задайте пароль для входа на сайт или Telegram ID для мини-приложения.', 400);
    const displayName = String(req.body?.display_name ?? '').trim().slice(0, 80) || null;
    const a = await accounts.create({ login, role, display_name: displayName, password_hash: password ? hashPassword(password) : null, telegram_id: telegramId, groups }, s.login);
    res.status(201).json(publicAccount(a));
  }));

  router.post('/users/:login/groups', wrap(async (req, res) => {
    csrf(req);
    const s = await scope(req); adminOnly(s);
    const groups = parseGroups(req.body?.groups ?? [], new Set(s.ids), true);
    res.json(publicAccount(await accounts.setGroups(req.params.login, groups, s.login)));
  }));

  router.post('/users/:login/status', wrap(async (req, res) => {
    csrf(req);
    const s = await scope(req); adminOnly(s);
    const status = req.body?.status === 'disabled' ? 'disabled' : req.body?.status === 'active' ? 'active' : null;
    if (!status) throw new UserFacingError('status: active или disabled.', 400);
    if (req.params.login === s.login && status === 'disabled') throw new UserFacingError('Нельзя выключить собственную учётную запись.', 400);
    const a = await accounts.update(req.params.login, { status }, s.login, `account.${status === 'disabled' ? 'disable' : 'enable'}`);
    if (status === 'disabled') { admin.revoke(a.login); supervisor.revoke(a.login); }
    res.json(publicAccount(a));
  }));

  router.post('/users/:login/password', wrap(async (req, res) => {
    csrf(req);
    const s = await scope(req); adminOnly(s);
    const pw = req.body?.password === null ? null : checkPassword(req.body?.password);
    const a = await accounts.update(req.params.login, { password_hash: pw ? hashPassword(pw) : null }, s.login, pw ? 'account.password.reset' : 'account.password.remove');
    admin.revoke(a.login); supervisor.revoke(a.login);
    res.json(publicAccount(a));
  }));

  router.post('/users/:login/telegram', wrap(async (req, res) => {
    csrf(req);
    const s = await scope(req); adminOnly(s);
    res.json(publicAccount(await accounts.update(req.params.login, { telegram_id: parseTelegramId(req.body?.telegram_id) }, s.login, 'account.telegram')));
  }));

  router.post('/users/:login/name', wrap(async (req, res) => {
    csrf(req);
    const s = await scope(req); adminOnly(s);
    const name = String(req.body?.display_name ?? '').trim().slice(0, 80) || null;
    res.json(publicAccount(await accounts.update(req.params.login, { display_name: name }, s.login, 'account.name')));
  }));

  router.get('/audit', wrap(async (req, res) => {
    const s = await scope(req); adminOnly(s);
    res.json(await accounts.auditLog(Math.min(Math.max(Number(req.query.limit) || 100, 1), 500)));
  }));

  // ------------------------------------------------------------------ заявки
  const visible = (list: TeamRequest[], s: { login: string; role: Role }) =>
    list.filter((r) => s.role === 'admin' || r.requested_by === s.login).reverse();

  router.get('/requests', wrap(async (req, res) => {
    const s = await scope(req);
    res.json(visible(await accounts.requests(), s));
  }));

  router.post('/requests', wrap(async (req, res) => {
    csrf(req);
    const s = await scope(req);
    const kind = String(req.body?.kind ?? '') as RequestKind;
    if (!['access', 'create', 'transfer'].includes(kind)) throw new UserFacingError('Тип заявки: access, create или transfer.', 400);
    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length < 3 || reason.length > 1000) throw new UserFacingError('Укажите причину (3–1000 символов).', 400);
    const all = new Set((await activeGroups()).map((g) => g.supervisor_id));
    let payload: TeamRequest['payload'];
    if (kind === 'access') {
      // супервайзер запрашивает доступ только для себя; администратор — для любого логина
      const login = s.role === 'admin' ? String(req.body?.login ?? '').trim().toLowerCase() : s.login;
      if (!LOGIN_RE.test(login)) throw new UserFacingError('Укажите логин (2–40 символов a–z, 0–9, . _ -).', 400);
      const groups = parseGroups(req.body?.groups, all);
      const mine = (await accounts.get(login))?.groups ?? [];
      if (groups.every((g) => mine.includes(g))) throw new UserFacingError('Эти группы уже доступны.', 409);
      payload = { login, groups };
    } else if (kind === 'create') {
      const groupId = String(req.body?.group_id ?? '').trim().toUpperCase();
      const name = String(req.body?.name ?? '').trim().replace(/\s+/g, ' ');
      if (!GROUP_RE.test(groupId)) throw new UserFacingError('Код новой группы: SV6, SV7…', 400);
      if (name.length < 2 || name.length > 60) throw new UserFacingError('Название группы: 2–60 символов.', 400);
      const directory = (await teamState()).supervisors;
      if (directory.some((g) => g.supervisor_id === groupId)) throw new UserFacingError(`Группа ${groupId} уже существует.`, 409);
      payload = { group_id: groupId, name, login: s.role === 'supervisor' ? s.login : undefined };
    } else {
      const repId = normalizeRepId(String(req.body?.rep_id ?? ''));
      const to = String(req.body?.to ?? '').trim().toUpperCase();
      if (!repId) throw new UserFacingError('Код ТП: R01–R30.', 400);
      if (!all.has(to)) throw new UserFacingError(`Целевая группа ${to || '—'} не активна.`, 409);
      const rep = (await teamState()).reps.find((r) => r.rep_id === repId);
      if (!rep) throw new UserFacingError(`ТП ${repId} не найден.`, 404);
      if (s.role === 'supervisor' && !s.ids.includes(rep.supervisor_id)) throw new UserFacingError(`${repId} не в ваших группах.`, 403);
      if (rep.supervisor_id === to) throw new UserFacingError(`${repId} уже в ${to}.`, 409);
      payload = { rep_id: repId, from: rep.supervisor_id, to };
    }
    const r: TeamRequest = {
      id: randomUUID(), kind, status: 'pending', requested_by: s.login, requested_role: s.role, payload, reason,
      decision_by: null, decision_at: null, decision_comment: null, created_at: new Date().toISOString(),
    };
    await requestSerial(async () => {
      const open = (await accounts.requests()).filter((x) => x.requested_by === s.login && x.status === 'pending');
      if (open.length >= 20) throw new UserFacingError('Не более 20 открытых заявок.', 429);
      await accounts.saveRequest(r);
    });
    await accounts.audit(s.login, 'request.create', r.id, { kind, payload });
    void notifyAdmins(`Metrix: новая заявка от ${s.login} — ${{ access: 'доступ к группам', create: 'новая группа', transfer: 'перевод ТП' }[kind]}. Откройте рабочее место → «Доступ».`);
    res.status(201).json(r);
  }));

  router.post('/requests/:id/decision', wrap(async (req, res) => {
    csrf(req);
    const s = await scope(req); adminOnly(s);
    const decision = req.body?.decision;
    const comment = String(req.body?.comment ?? '').trim();
    if (!['approve', 'reject'].includes(decision)) throw new UserFacingError('Решение: approve или reject.', 400);
    if (comment.length > 1000) throw new UserFacingError('Комментарий до 1000 символов.', 400);
    const result = await requestSerial(async () => {
      const r = (await accounts.requests()).find((x) => x.id === req.params.id);
      if (!r) throw new UserFacingError('Заявка не найдена.', 404);
      if (r.status !== 'pending') throw new UserFacingError('Заявка уже обработана или требует проверки.', 409);
      const done = (status: TeamRequest['status']) => Object.assign(r, { status, decision_by: s.login, decision_at: new Date().toISOString(), decision_comment: comment || null });
      if (decision === 'reject') { await accounts.saveRequest(done('rejected')); return r; }

      const p = r.payload;
      const active = new Set((await activeGroups()).map((g) => g.supervisor_id));
      if (r.kind === 'access') {
        const groups = (p.groups ?? []).filter((g) => active.has(g));
        if (!groups.length) throw new UserFacingError('Запрошенные группы больше не активны.', 409);
        const existing = await accounts.get(p.login!);
        if (existing && existing.role === 'admin') throw new UserFacingError('Администратор и так видит все группы.', 409);
        if (existing) await accounts.addGroups(existing.login, groups, s.login);
        else {
          const pw = checkPassword(req.body?.password);
          await accounts.create({ login: p.login!, role: 'supervisor', password_hash: hashPassword(pw), groups }, s.login);
        }
      } else if (r.kind === 'create') {
        // сначала проверка без записи, затем запись; при сбое — «review», без автоповтора
        await createSupervisor({ supervisor_id: p.group_id!, supervisor_name: p.name!, rep_ids: [] }, s.login, true);
        try {
          await createSupervisor({ supervisor_id: p.group_id!, supervisor_name: p.name!, rep_ids: [] }, s.login, false);
        } catch (e) {
          await accounts.saveRequest(done('review'));
          throw new UserFacingError(`Не удалось создать группу: ${(e as Error).message}. Заявка отмечена для ручной проверки.`, 409);
        }
        if (p.login && (await accounts.get(p.login))?.role === 'supervisor') await accounts.addGroups(p.login, [p.group_id!], s.login);
      } else {
        try {
          await reassignRep(p.rep_id!, p.to!, p.from!, s.login);
        } catch (e) {
          if (e instanceof UserFacingError && e.status === 409) throw new UserFacingError(`${(e as Error).message} Создайте новую заявку.`, 409);
          await accounts.saveRequest(done('review'));
          throw new UserFacingError(`Перевод не выполнен: ${(e as Error).message}. Заявка отмечена для ручной проверки.`, 409);
        }
      }
      await accounts.saveRequest(done('approved'));
      return r;
    });
    await accounts.audit(s.login, `request.${result.status}`, result.id, { kind: result.kind, payload: result.payload });
    res.json(result);
  }));

  // ------------------------------------------------------------------ аналитика
  async function summary(req: Request) {
    const s = await scope(req);
    csrf(req);
    let groups: string[];
    try { groups = selectGroups(s.ids, req.body?.supervisor_ids); } catch (e) { throw new UserFacingError((e as Error).message, 403); }
    const r = repo();
    const reps = (await r.reps()).filter((x) => groups.includes(x.supervisor_id));
    const ids = reps.map((x) => x.rep_id);
    const [plans, events, skus, counts, model] = await Promise.all([
      ids.length ? r.planByReps(ids) : [], ids.length ? r.allEvents(ids) : [], r.skus(), r.outletCountsByRep(), modelReport(),
    ]);
    const skuGroup = String(req.body?.sku_group ?? '');
    if (skuGroup && !skus.some((x) => x.sku_group === skuGroup)) throw new UserFacingError('Неизвестная товарная группа.', 400);
    const names = new Map(s.allowed.map((g) => [g.supervisor_id, g.supervisor_name]));
    const data = aggregate(reps, plans, events, skus, groups, skuGroup, { outletCounts: counts, supervisorNames: names });
    const rep = model.report;
    return {
      ...data,
      model: {
        generated_at: rep.generated_at_utc ?? null, engine: rep.engine ?? null,
        fold_error: rep.val_overall_fold_error ?? null, wape: rep.val_overall_wape ?? null,
        by_group: rep.val_by_group ?? [], category_stability: rep.category_stability_minus_30d ?? null,
        baseline: model.baseline ? { overall: model.baseline.overall, by_group: model.baseline.by_group } : null,
        baseline_source: model.baselineSource,
        seasonality: rep.winter_seasonality ?? {},
        top_errors: rep.top3_errors ?? [],
      },
    };
  }
  router.post('/summary', wrap(async (req, res) => res.json(await summary(req))));

  const lastAsk = new Map<string, number>();
  const inFlight = new Set<string>();
  router.post('/ask', wrap(async (req, res) => {
    const s = await scope(req);
    const question = String(req.body?.question ?? '').trim();
    if (!question || question.length > 1000) throw new UserFacingError('Введите вопрос до 1000 символов.', 400);
    if (inFlight.has(s.login) || Date.now() - (lastAsk.get(s.login) ?? 0) < 10000) throw new UserFacingError('Дождитесь ответа или повторите через 10 секунд.', 429);
    if (inFlight.size >= 3) throw new UserFacingError('AI занят. Повторите позже.', 429);
    inFlight.add(s.login); lastAsk.set(s.login, Date.now());
    try {
      const d = await summary(req);
      // только агрегаты и коды: без ФИО, заметок и причин из плана
      const safe = {
        groups: d.groups, sku_group: d.sku_group, totals: d.totals, teams: d.teams.map(({ supervisor_name: _n, ...t }) => t),
        comparison: d.comparison, recommendations: d.recommendations.map(({ detail: _d, ...r }) => r),
        model: { fold_error: d.model.fold_error, wape: d.model.wape, by_group: d.model.by_group, baseline: d.model.baseline },
        reps: d.reps.map(({ rep_name: _n, ...x }) => x), priorities: d.priorities.slice(0, 10).map(({ rep_name: _n, ...x }) => x),
      };
      res.json(await askAnalytics(question, safe));
    } finally { inFlight.delete(s.login); }
  }));

  router.get('/reps/:id', wrap(async (req, res) => {
    const s = await scope(req);
    const rep = (await repo().reps()).find((r) => r.rep_id === req.params.id);
    if (!rep || !s.ids.includes(rep.supervisor_id)) throw new UserFacingError('ТП не найден или нет доступа.', 404);
    res.json(await repPlan(rep.rep_id));
  }));

  router.get('/outlets/:id', wrap(async (req, res) => {
    const s = await scope(req);
    const m = String(req.params.id).trim().toUpperCase().replace(/^О/, 'O').match(/^O?(\d{1,4})$/);
    if (!m) throw new UserFacingError('Код точки: O0001–O9999.', 400);
    const id = `O${m[1].padStart(4, '0')}`;
    const o = await repo().outlet(id);
    const reps = await repo().reps();
    const rep = o && reps.find((r) => r.rep_id === o.rep_id);
    if (!rep || !s.ids.includes(rep.supervisor_id)) throw new UserFacingError('Точка не найдена или нет доступа.', 404);
    const data = await outletCard(id);
    if (data) {
      // двойники — только из доступных групп
      const allowedReps = new Set(reps.filter((r) => s.ids.includes(r.supervisor_id)).map((r) => r.rep_id));
      const related = await repo().outletsByIds((data.outlet.similar_outlets ?? []).map((x) => x.outlet_id));
      const ok = new Set(related.filter((x) => allowedReps.has(x.rep_id)).map((x) => x.outlet_id));
      data.outlet = { ...data.outlet, similar_outlets: (data.outlet.similar_outlets ?? []).filter((x) => ok.has(x.outlet_id)) };
    }
    res.json(data);
  }));

  return router;
}
