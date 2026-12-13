// Доступ к боту и к записи отметок: администраторы, привязка Telegram → ТП, заявки на подтверждение.
//
// Источники прав (только из backend/.env и базы, ничего не зашито в код):
//   TELEGRAM_ADMIN_IDS=111,222        — администраторы: подтверждают заявки, видят любого ТП
//   TELEGRAM_REP_MAP=333:R01,444:R07  — жёсткая привязка, действует без подтверждения
//   tg_users (Supabase) / backend/.local/tg_users.json (локально) — заявки и подтверждённые привязки
//
// Правило: обычный пользователь работает только с ТП, который подтверждён (rep_id) или задан в REP_MAP.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, supabase } from './supabase.js';
import { UserFacingError } from './errors.js';
import type { PlanItem } from './types.js';

export type RequestStatus = 'pending' | 'approved' | 'rejected';
export interface TgLink {
  telegram_id: number;
  rep_id: string | null;            // подтверждённый ТП
  requested_rep_id: string | null;  // заявка, ждущая решения
  status: RequestStatus;
  username?: string | null;
  full_name?: string | null;
  decided_by?: number | null;
  decided_at?: string | null;
}

export function normalizeRepId(raw: string): string | null {
  const v = raw.trim().toUpperCase().replace(/^Р/, 'R'); // кириллическая Р → латинская R
  const m = v.match(/^R\s*0*(\d{1,2})$/);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= 30 ? `R${String(n).padStart(2, '0')}` : null;
}

export function parseRepMap(raw: string): { map: Map<string, string>; skipped: string[] } {
  const map = new Map<string, string>();
  const skipped: string[] = [];
  const text = raw.trim().replace(/^'(.*)'$/s, '$1');
  // JSON-объект тоже понимаем: {"123456789": "R05"} или {"123456789": 5}
  if (text.startsWith('{')) {
    try {
      for (const [tg, rep] of Object.entries(JSON.parse(text) as Record<string, unknown>)) {
        const repId = normalizeRepId(/^\d+$/.test(String(rep)) ? `R${rep}` : String(rep));
        if (!/^\d+$/.test(tg) || !repId) skipped.push(`${tg}:${rep}`);
        else map.set(tg, repId);
      }
      return { map, skipped };
    } catch {
      return { map, skipped: [text] };
    }
  }
  for (const entry of text.split(/[,;\n]+/).map((e) => e.trim()).filter(Boolean)) {
    const [tg, rep] = entry.split(/\s*[:=\-\s]\s*/);
    const repId = rep ? normalizeRepId(rep) : null;
    if (!/^\d+$/.test(tg ?? '') || !repId) skipped.push(entry);
    else map.set(tg, repId);
  }
  return { map, skipped };
}

/** Telegram ID администраторов: «1,2», «1 2», а также JSON-массив '["1","2"]' или [1, 2]. */
export function parseAdminIds(raw: string | undefined): Set<string> {
  return new Set((raw ?? '').split(/[\s,;\[\]"']+/).map((x) => x.trim()).filter((x) => /^\d{3,}$/.test(x)));
}

// ---------------------------------------------------------------------------
// Хранилище привязок: Supabase tg_users или локальный JSON (общий для бота и сервера)
// ---------------------------------------------------------------------------
interface LinkStore {
  get(id: number): Promise<TgLink | null>;
  put(link: TgLink): Promise<void>;
  pending(): Promise<TgLink[]>;
}

function supabaseStore(): LinkStore {
  const db = supabase!;
  const cols = 'telegram_id, rep_id, requested_rep_id, status, username, full_name, decided_by, decided_at';
  return {
    async get(id) {
      const { data, error } = await db.from('tg_users').select(cols).eq('telegram_id', id).maybeSingle();
      if (error) throw new Error(error.message);
      return data as TgLink | null;
    },
    async put(link) {
      const { error } = await db.from('tg_users').upsert({ ...link, updated_at: new Date().toISOString() }, { onConflict: 'telegram_id' });
      if (error) throw new Error(error.message);
    },
    async pending() {
      const { data, error } = await db.from('tg_users').select(cols).eq('status', 'pending').order('updated_at');
      if (error) throw new Error(error.message);
      return (data ?? []) as TgLink[];
    },
  };
}

function fileStore(dir: string): LinkStore {
  const file = path.join(dir, 'tg_users.json');
  const read = (): Record<string, TgLink> => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (e: any) {
      if (e.code === 'ENOENT') return {};
      throw e;
    }
  };
  return {
    async get(id) { return read()[String(id)] ?? null; },
    async put(link) {
      const all = read();
      all[String(link.telegram_id)] = link;
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
      fs.renameSync(tmp, file); // атомарная замена: бот и сервер читают один файл
    },
    async pending() { return Object.values(read()).filter((l) => l.status === 'pending'); },
  };
}

// ---------------------------------------------------------------------------
// Политика доступа
// ---------------------------------------------------------------------------
export interface Access {
  adminIds: Set<string>;
  repMap: Map<string, string>;
  isAdmin(tgId: number | undefined): boolean;
  /** ТП, с которым пользователь может работать (REP_MAP или подтверждённая привязка); админ — null. */
  repFor(tgId: number): Promise<string | null>;
  link(tgId: number): Promise<TgLink | null>;
  /** Заявка на ТП. Бросает ошибку, если сохранить не удалось. */
  request(tgId: number, repId: string, info: { username?: string | null; full_name?: string | null }): Promise<TgLink>;
  /** authorized — права уже проверены вызывающим кодом (супервайзер своей группы в мини-аппе). */
  decide(tgId: number, approve: boolean, adminId: number, authorized?: boolean): Promise<TgLink>;
  pending(): Promise<TgLink[]>;
  /** Может ли пользователь отметить строку плана. */
  canMark(tgId: number, item: Pick<PlanItem, 'rep_id'>): Promise<boolean>;
}

export function createAccess(env: { adminIds?: string; repMap?: string; stateDir?: string } = process.env as any): Access {
  const adminIds = parseAdminIds(env.adminIds ?? process.env.TELEGRAM_ADMIN_IDS);
  const { map: repMap, skipped } = parseRepMap(env.repMap ?? process.env.TELEGRAM_REP_MAP ?? '');
  for (const e of skipped) console.warn(`⚠ TELEGRAM_REP_MAP: пропущена запись «${e}» (нужно 1234567:R05)`);
  const store = supabase
    ? supabaseStore()
    : fileStore(env.stateDir ?? process.env.LOCAL_STATE_DIR ?? path.join(ROOT, 'backend', '.local'));

  const isAdmin = (id: number | undefined) => id !== undefined && adminIds.has(String(id));

  return {
    adminIds,
    repMap,
    isAdmin,
    async repFor(tgId) {
      const mapped = repMap.get(String(tgId));
      if (mapped) return mapped;
      return (await store.get(tgId))?.rep_id ?? null;
    },
    link: (tgId) => store.get(tgId),
    async request(tgId, repId, info) {
      if (repMap.has(String(tgId))) throw new UserFacingError(`Вы закреплены за ${repMap.get(String(tgId))}. Сменить ТП может администратор.`, 403);
      const prev = await store.get(tgId);
      const link: TgLink = {
        telegram_id: tgId,
        rep_id: prev?.rep_id ?? null,          // текущая подтверждённая привязка сохраняется до решения
        requested_rep_id: repId,
        status: 'pending',
        username: info.username ?? null,
        full_name: info.full_name ?? null,
        decided_by: null,
        decided_at: null,
      };
      await store.put(link);
      return link;
    },
    async decide(tgId, approve, adminId, authorized = false) {
      if (!authorized && !isAdmin(adminId)) throw new UserFacingError('Подтверждать заявки может только администратор.', 403);
      const prev = await store.get(tgId);
      if (!prev || prev.status !== 'pending' || !prev.requested_rep_id) throw new UserFacingError('Заявка уже обработана или не найдена.');
      const link: TgLink = {
        ...prev,
        rep_id: approve ? prev.requested_rep_id : prev.rep_id,
        requested_rep_id: null,
        status: approve ? 'approved' : 'rejected',
        decided_by: adminId,
        decided_at: new Date().toISOString(),
      };
      await store.put(link);
      return { ...link, requested_rep_id: prev.requested_rep_id };
    },
    pending: () => store.pending(),
    async canMark(tgId, item) {
      if (isAdmin(tgId)) return true;
      return (await this.repFor(tgId)) === item.rep_id;
    },
  };
}
