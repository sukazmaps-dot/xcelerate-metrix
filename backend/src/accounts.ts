// Пользователи рабочего места и мини-аппа: роли, группы (объединение групп), заявки, журнал.
//
// Хранилище:
//   • Supabase — таблицы app_accounts, account_groups, team_requests, access_audit
//     (миграция 20261213020000_accounts_access.sql);
//   • локально — backend/.local/team-requests.json (тот же файл, что в V3; старый формат переносится автоматически).
// Если в Supabase-режиме миграция ещё не применена, используется локальный файл и выводится предупреждение.
//
// Учётные записи из .env (WEB_ADMINS, WEB_SUPERVISORS + WEB_SUPERVISOR_GROUPS) работают как «аварийный вход»:
// их нельзя изменить из интерфейса. Учётная запись из базы с тем же логином важнее записи WEB_SUPERVISORS.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ROOT, supabase } from './supabase.js';
import { UserFacingError } from './errors.js';
import { parseWebAdmins } from './web-auth.js';

export type Role = 'admin' | 'supervisor';
export type AccountStatus = 'active' | 'disabled';

export interface Account {
  login: string;
  role: Role;
  display_name: string | null;
  password_hash: string | null;
  telegram_id: number | null;
  status: AccountStatus;
  groups: string[];
  created_by: string | null;
  created_at: string;
  updated_at: string;
  /** env — из backend/.env, менять можно только там */
  source: 'db' | 'env';
}

export type RequestKind = 'access' | 'create' | 'transfer';
export type RequestStatus = 'pending' | 'approved' | 'rejected' | 'review';
export interface RequestPayload {
  login?: string;
  groups?: string[];
  group_id?: string;
  name?: string;
  rep_id?: string;
  from?: string;
  to?: string;
}
export interface TeamRequest {
  id: string;
  kind: RequestKind;
  status: RequestStatus;
  requested_by: string;
  requested_role: Role;
  payload: RequestPayload;
  reason: string;
  decision_by: string | null;
  decision_at: string | null;
  decision_comment: string | null;
  created_at: string;
}
export interface AuditEntry {
  at: string;
  actor: string;
  action: string;
  target: string | null;
  details: Record<string, unknown>;
}

export const LOGIN_RE = /^[a-z0-9._-]{2,40}$/;
export const GROUP_RE = /^SV[1-9]\d{0,2}$/;

type DbAccount = Omit<Account, 'groups' | 'source'>;

interface Backend {
  kind: 'supabase' | 'local';
  accounts(): Promise<Account[]>;
  saveAccount(a: DbAccount): Promise<void>;
  setGroups(login: string, groups: string[], actor: string): Promise<void>;
  requests(): Promise<TeamRequest[]>;
  saveRequest(r: TeamRequest): Promise<void>;
  audit(e: AuditEntry): Promise<void>;
  auditLog(limit: number): Promise<AuditEntry[]>;
}

// ---------------------------------------------------------------------------------------------
// Локальный файл
// ---------------------------------------------------------------------------------------------
interface LocalFile {
  version: 2;
  accounts: Record<string, Omit<Account, 'source'>>;
  requests: TeamRequest[];
  audit: AuditEntry[];
}

/** Перенос формата V3 ({requests, accounts: login→hash, grants: login→groups}). */
function migrateLegacy(raw: any): LocalFile {
  if (raw?.version === 2) return raw as LocalFile;
  const now = new Date().toISOString();
  const out: LocalFile = { version: 2, accounts: {}, requests: [], audit: [] };
  const logins = new Set<string>([...Object.keys(raw?.accounts ?? {}), ...Object.keys(raw?.grants ?? {})]);
  for (const login of logins) {
    if (!LOGIN_RE.test(login)) continue;
    const hash = raw.accounts?.[login];
    out.accounts[login] = {
      login, role: 'supervisor', display_name: null,
      password_hash: typeof hash === 'string' && hash.startsWith('scrypt:') ? hash : null,
      telegram_id: null, status: 'active',
      groups: (Array.isArray(raw.grants?.[login]) ? raw.grants[login] : []).filter((g: unknown) => typeof g === 'string' && GROUP_RE.test(g)),
      created_by: 'migration-v3', created_at: now, updated_at: now,
    };
  }
  for (const r of raw?.requests ?? []) {
    const kind: RequestKind = r.kind === 'create' ? 'create' : r.kind === 'transfer' ? 'transfer' : 'access';
    out.requests.push({
      id: r.id ?? randomUUID(), kind,
      status: (['pending', 'approved', 'rejected'].includes(r.status) ? r.status : 'review') as RequestStatus,
      requested_by: r.by ?? 'unknown', requested_role: r.role === 'admin' ? 'admin' : 'supervisor',
      payload: kind === 'create' ? { login: r.login, group_id: r.group_id, name: r.name }
        : kind === 'transfer' ? { rep_id: r.rep_id, from: r.from, to: r.group_id }
        : { login: r.login, groups: r.groups ?? [] },
      reason: r.reason ?? '', decision_by: r.decision_by ?? null, decision_at: r.decision_at ?? null,
      decision_comment: r.comment ?? null, created_at: r.created_at ?? now,
    });
  }
  return out;
}

function localBackend(file: string): Backend {
  const read = (): LocalFile => {
    try {
      return migrateLegacy(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (e: any) {
      if (e.code === 'ENOENT') return { version: 2, accounts: {}, requests: [], audit: [] };
      throw new Error(`Не удалось прочитать ${path.basename(file)}: ${e.message}`);
    }
  };
  const write = (s: LocalFile) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const update = async (fn: (s: LocalFile) => void) => { const s = read(); fn(s); write(s); };
  return {
    kind: 'local',
    accounts: async () => Object.values(read().accounts).map((a) => ({ ...a, source: 'db' as const })),
    saveAccount: (a) => update((s) => { s.accounts[a.login] = { ...a, groups: s.accounts[a.login]?.groups ?? [] }; }),
    setGroups: (login, groups) => update((s) => {
      if (!s.accounts[login]) throw new UserFacingError(`Пользователь ${login} не найден.`, 404);
      s.accounts[login].groups = [...groups];
    }),
    requests: async () => read().requests,
    saveRequest: (r) => update((s) => {
      const i = s.requests.findIndex((x) => x.id === r.id);
      if (i >= 0) s.requests[i] = r; else s.requests.push(r);
    }),
    audit: (e) => update((s) => { s.audit.push(e); if (s.audit.length > 2000) s.audit.splice(0, s.audit.length - 2000); }),
    auditLog: async (limit) => read().audit.slice(-limit).reverse(),
  };
}

// ---------------------------------------------------------------------------------------------
// Supabase
// ---------------------------------------------------------------------------------------------
function supabaseBackend(): Backend {
  const db = supabase!;
  const must = <T>(r: { data: T; error: { message: string } | null }, what: string): T => {
    if (r.error) throw new Error(`${what}: ${r.error.message}`);
    return r.data;
  };
  return {
    kind: 'supabase',
    async accounts() {
      const [acc, grp] = await Promise.all([
        db.from('app_accounts').select('*').order('login'),
        db.from('account_groups').select('login, supervisor_id').order('supervisor_id'),
      ]);
      const groups = new Map<string, string[]>();
      for (const g of must(grp, 'account_groups') as { login: string; supervisor_id: string }[]) {
        groups.set(g.login, [...(groups.get(g.login) ?? []), g.supervisor_id]);
      }
      return (must(acc, 'app_accounts') as DbAccount[]).map((a) => ({
        ...a, telegram_id: a.telegram_id == null ? null : Number(a.telegram_id), groups: groups.get(a.login) ?? [], source: 'db' as const,
      }));
    },
    async saveAccount(a) {
      must(await db.from('app_accounts').upsert({ ...a, updated_at: new Date().toISOString() }), 'app_accounts');
    },
    async setGroups(login, groups, actor) {
      const current = (must(await db.from('account_groups').select('supervisor_id').eq('login', login), 'account_groups') as { supervisor_id: string }[])
        .map((g) => g.supervisor_id);
      const remove = current.filter((g) => !groups.includes(g));
      const add = groups.filter((g) => !current.includes(g));
      if (remove.length) must(await db.from('account_groups').delete().eq('login', login).in('supervisor_id', remove), 'account_groups');
      if (add.length) must(await db.from('account_groups').insert(add.map((supervisor_id) => ({ login, supervisor_id, granted_by: actor }))), 'account_groups');
    },
    async requests() {
      return must(await db.from('team_requests').select('*').order('created_at', { ascending: true }).limit(1000), 'team_requests') as TeamRequest[];
    },
    async saveRequest(r) {
      must(await db.from('team_requests').upsert(r), 'team_requests');
    },
    async audit(e) {
      must(await db.from('access_audit').insert(e), 'access_audit');
    },
    async auditLog(limit) {
      return must(await db.from('access_audit').select('at, actor, action, target, details').order('at', { ascending: false }).limit(limit), 'access_audit') as AuditEntry[];
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Сервис доступа
// ---------------------------------------------------------------------------------------------
export interface AccountsOptions {
  stateFile?: string;
  envAdmins?: string;
  envSupervisors?: string;
  envSupervisorGroups?: string;
  /** Принудительно локальное хранилище (тесты) */
  forceLocal?: boolean;
}

export function parseSupervisorGroups(raw: string | undefined): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const entry of (raw ?? '').split(';')) {
    const [login, groups] = entry.split('=');
    if (!login?.trim() || !groups) continue;
    map.set(login.trim().toLowerCase(), groups.split(',').map((s) => s.trim().toUpperCase()).filter((g) => GROUP_RE.test(g)));
  }
  return map;
}

export type Accounts = ReturnType<typeof createAccounts>;

export function createAccounts(opts: AccountsOptions = {}) {
  const stateFile = opts.stateFile
    ?? path.join(process.env.LOCAL_STATE_DIR || path.join(ROOT, 'backend', '.local'), 'team-requests.json');
  const envAdmins = parseWebAdmins(opts.envAdmins ?? process.env.WEB_ADMINS);
  const envSupervisors = parseWebAdmins(opts.envSupervisors ?? process.env.WEB_SUPERVISORS);
  const envGroups = parseSupervisorGroups(opts.envSupervisorGroups ?? process.env.WEB_SUPERVISOR_GROUPS);
  const local = localBackend(stateFile);

  // Supabase, если миграция применена; иначе — локальный файл (с предупреждением один раз)
  let backendPromise: Promise<Backend> | null = null;
  let warning: string | null = null;
  function backend(): Promise<Backend> {
    if (opts.forceLocal || !supabase) return Promise.resolve(local);
    backendPromise ??= (async () => {
      const r = await supabase!.from('app_accounts').select('login').limit(1);
      if (!r.error) return supabaseBackend();
      // только «таблицы нет» → локальный файл; ошибка ключа или сети — настоящая ошибка, без тихой подмены
      if (!/PGRST205|42P01|Could not find the table|does not exist/i.test(`${r.error.code ?? ''} ${r.error.message}`)) {
        throw new Error(`Supabase (app_accounts): ${r.error.message}`);
      }
      warning = 'Таблицы пользователей в Supabase не найдены — примените миграцию 20261213020000_accounts_access.sql. '
        + 'Пока пользователи и заявки хранятся в backend/.local/team-requests.json.';
      console.warn(`⚠ ${warning}`);
      return local;
    })().catch((e) => { backendPromise = null; throw e; });
    return backendPromise;
  }

  // Последовательная запись (один процесс сервера): без гонок при одновременных решениях
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = queue.catch(() => undefined).then(fn);
    queue = p;
    return p;
  }

  const envAccount = (login: string, role: Role, hash: string): Account => ({
    login, role, display_name: null, password_hash: hash, telegram_id: null, status: 'active',
    groups: role === 'supervisor' ? envGroups.get(login) ?? [] : [], created_by: '.env',
    created_at: '', updated_at: '', source: 'env',
  });

  async function list(): Promise<Account[]> {
    const db = await (await backend()).accounts();
    const byLogin = new Map(db.map((a) => [a.login, a]));
    for (const [login, hash] of envSupervisors) if (!byLogin.has(login)) byLogin.set(login, envAccount(login, 'supervisor', hash));
    for (const [login, hash] of envAdmins) byLogin.set(login, envAccount(login, 'admin', hash)); // WEB_ADMINS всегда администратор
    return [...byLogin.values()].sort((a, b) => a.role.localeCompare(b.role) || a.login.localeCompare(b.login));
  }

  async function get(login: string): Promise<Account | null> {
    return (await list()).find((a) => a.login === login.toLowerCase()) ?? null;
  }

  async function byTelegram(id: number): Promise<Account | null> {
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return (await list()).find((a) => a.telegram_id === id && a.status === 'active') ?? null;
  }

  async function audit(actor: string, action: string, target: string | null, details: Record<string, unknown> = {}) {
    try {
      await (await backend()).audit({ at: new Date().toISOString(), actor, action, target, details });
    } catch (e) {
      console.error('Журнал доступа: не удалось записать событие:', (e as Error).message);
    }
  }

  function editable(a: Account | null, login: string): Account {
    if (!a) throw new UserFacingError(`Пользователь ${login} не найден.`, 404);
    if (a.source === 'env') throw new UserFacingError(`Учётная запись ${login} задана в backend/.env — изменить её можно только там.`, 409);
    return a;
  }
  const toDb = (a: Account): DbAccount => ({
    login: a.login, role: a.role, display_name: a.display_name, password_hash: a.password_hash, telegram_id: a.telegram_id,
    status: a.status, created_by: a.created_by, created_at: a.created_at, updated_at: new Date().toISOString(),
  });

  async function assertTelegramFree(telegramId: number | null, login: string) {
    if (telegramId == null) return;
    const other = (await list()).find((a) => a.telegram_id === telegramId && a.login !== login);
    if (other) throw new UserFacingError(`Telegram ID ${telegramId} уже привязан к ${other.login}.`, 409);
  }

  return {
    stateFile,
    storageKind: async () => (await backend()).kind,
    warning: () => warning,
    list, get, byTelegram, serial, audit,
    isEnvAdmin: (login: string) => envAdmins.has(login),

    async create(input: { login: string; role: Role; display_name?: string | null; password_hash: string | null; telegram_id?: number | null; groups: string[] }, actor: string) {
      return serial(async () => {
        const login = input.login.toLowerCase();
        if (!LOGIN_RE.test(login)) throw new UserFacingError('Логин: 2–40 символов a–z, 0–9, точка, дефис, подчёркивание.', 400);
        if (await get(login)) throw new UserFacingError(`Логин ${login} уже существует.`, 409);
        await assertTelegramFree(input.telegram_id ?? null, login);
        const now = new Date().toISOString();
        const b = await backend();
        await b.saveAccount({
          login, role: input.role, display_name: input.display_name ?? null, password_hash: input.password_hash,
          telegram_id: input.telegram_id ?? null, status: 'active', created_by: actor, created_at: now, updated_at: now,
        });
        if (input.role === 'supervisor' && input.groups.length) await b.setGroups(login, input.groups, actor);
        await audit(actor, 'account.create', login, { role: input.role, groups: input.groups, telegram_id: input.telegram_id ?? null });
        return (await get(login))!;
      });
    },

    async update(login: string, patch: Partial<Pick<Account, 'display_name' | 'password_hash' | 'telegram_id' | 'status'>>, actor: string, action: string) {
      return serial(async () => {
        const a = editable(await get(login), login);
        if (patch.telegram_id !== undefined) await assertTelegramFree(patch.telegram_id, a.login);
        await (await backend()).saveAccount(toDb({ ...a, ...patch }));
        const details: Record<string, unknown> = { ...patch };
        if ('password_hash' in details) details.password_hash = patch.password_hash ? 'изменён' : 'удалён';
        await audit(actor, action, a.login, details);
        return (await get(a.login))!;
      });
    },

    /** Полная замена групп супервайзера (объединение = несколько групп). */
    async setGroups(login: string, groups: string[], actor: string) {
      return serial(async () => {
        const a = editable(await get(login), login);
        if (a.role !== 'supervisor') throw new UserFacingError('Группы назначаются только супервайзеру: администратор видит все.', 400);
        const clean = [...new Set(groups.map((g) => g.toUpperCase()))];
        if (clean.some((g) => !GROUP_RE.test(g))) throw new UserFacingError('Код группы: SV1, SV2…', 400);
        await (await backend()).setGroups(a.login, clean, actor);
        await audit(actor, 'account.groups', a.login, { before: a.groups, after: clean });
        return (await get(a.login))!;
      });
    },

    async addGroups(login: string, groups: string[], actor: string) {
      const a = editable(await get(login), login);
      return this.setGroups(a.login, [...new Set([...a.groups, ...groups])], actor);
    },

    requests: async () => (await backend()).requests(),
    saveRequest: async (r: TeamRequest) => (await backend()).saveRequest(r),
    auditLog: async (limit = 100) => (await backend()).auditLog(limit),
  };
}
