// Минимальная авторизация администраторов сайта.
//
// WEB_ADMINS=login:scrypt:<salt>:<hash>[,login2:...] в backend/.env — только хэши (npm run admin:hash).
// Вход: POST /api/admin/login → httpOnly cookie (SameSite=Strict) с случайным токеном сессии.
// В браузер не попадают ни пароли, ни ключи Supabase, ни INTERNAL_API_TOKEN.
// Каждый изменяющий запрос проверяется сервером: сессия + заголовок X-Requested-With (защита от CSRF).
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 } as const;
const COOKIE = 'metrix_admin';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
export const CSRF_HEADER = 'x-requested-with';
export const CSRF_VALUE = 'metrix-web';

export function hashPassword(password: string, salt = crypto.randomBytes(16)): string {
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt:${salt.toString('base64url')}:${hash.toString('base64url')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  return verify(password, stored);
}

function verify(password: string, stored: string): boolean {
  const [kind, saltB64, hashB64] = stored.split(':');
  if (kind !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64url');
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64url'), expected.length || SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function parseWebAdmins(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of (raw ?? '').split(/[,\n]+/).map((e) => e.trim()).filter(Boolean)) {
    const i = entry.indexOf(':');
    const login = entry.slice(0, i).trim().toLowerCase();
    const hash = entry.slice(i + 1).trim();
    if (i > 0 && /^[a-z0-9._-]{2,40}$/.test(login) && hash.startsWith('scrypt:')) map.set(login, hash);
    else console.warn(`⚠ WEB_ADMINS: запись «${entry.slice(0, 20)}…» пропущена — нужен формат login:scrypt:… (npm run admin:hash)`);
  }
  return map;
}

export interface WebAuth {
  configured: boolean;
  sessionLogin?(req: Request): string | null;
  login(req: Request, res: Response): Promise<unknown>;
  logout(req: Request, res: Response): unknown;
  me(req: Request, res: Response): unknown;
  /** Middleware: только вошедший администратор; для изменений — ещё и заголовок X-Requested-With. */
  require: (req: Request, res: Response, next: NextFunction) => unknown;
  actor(req: Request): string;
  /** Завершить все сессии логина (смена пароля, выключение, отзыв групп). */
  revoke(login: string): number;
  /** Завершить сессию текущего запроса (без ответа) и вернуть строку Set-Cookie для очистки. */
  drop(req: Request): string;
  /** Логин задан в самой конфигурации (WEB_ADMINS / admins), а не в базе. */
  isStatic(login: string): boolean;
}

export function createWebAuth(opts: {
  admins?: string; secureCookie?: boolean; cookieName?: string; configName?: string;
  /** Дополнительные учётные записи (из базы): хэш пароля активного пользователя этой роли или undefined. */
  lookup?: (login: string) => Promise<string | undefined>;
} = {}): WebAuth {
  const cookieName = opts.cookieName ?? COOKIE;
  const configName = opts.configName ?? 'WEB_ADMINS';
  const admins = parseWebAdmins(opts.admins ?? process.env.WEB_ADMINS);
  const storedHash = async (login: string) => admins.get(login) ?? (opts.lookup ? await opts.lookup(login) : undefined);
  const dummy = hashPassword('not-a-real-password');
  const sessions = new Map<string, { login: string; expires: number }>();
  const fails = new Map<string, { count: number; until: number }>();
  const secure = opts.secureCookie ?? process.env.COOKIE_SECURE === '1';

  const tokenKey = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
  const readCookie = (req: Request) => {
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === cookieName) { try { return decodeURIComponent(v.join('=')); } catch { return null; } }
    }
    return null;
  };
  const session = (req: Request) => {
    const t = readCookie(req);
    if (!t) return null;
    const s = sessions.get(tokenKey(t));
    if (!s) return null;
    if (s.expires < Date.now()) { sessions.delete(tokenKey(t)); return null; }
    return s;
  };
  const cookie = (value: string, maxAgeSec: number) =>
    `${cookieName}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;

  return {
    // The login form is available when credentials come from either env or the account lookup.
    configured: admins.size > 0 || !!opts.lookup,
    sessionLogin: (req) => session(req)?.login ?? null,
    async login(req, res) {
      if (!admins.size && !opts.lookup) return res.status(503).json({ error: `Вход не настроен: добавьте ${configName} в backend/.env (npm run admin:hash).` });
      if (req.get(CSRF_HEADER) !== CSRF_VALUE) return res.status(403).json({ error: 'Запрос отклонён: нет заголовка X-Requested-With.' });
      const login = String(req.body?.login ?? '').trim().toLowerCase();
      const password = String(req.body?.password ?? '');
      if(password.length>256) return res.status(400).json({error:"Слишком длинный пароль."});
      const key = `${req.ip}|${login}`;
      const f = fails.get(key);
      if (f && f.until > Date.now()) {
        return res.status(429).json({ error: `Слишком много неудачных попыток. Попробуйте через ${Math.ceil((f.until - Date.now()) / 60000)} мин.` });
      }
      const stored = await storedHash(login);
      const ok = verify(password, stored ?? dummy) && !!stored && password.length > 0; // одинаковое время для неизвестного логина
      if (!ok) {
        const lockExpired = !!f && f.until > 0 && f.until <= Date.now();
        const count = (lockExpired ? 0 : f?.count ?? 0) + 1;
        fails.set(key, { count, until: count >= MAX_FAILS ? Date.now() + LOCK_MS : 0 });
        return res.status(401).json({ error: 'Неверный логин или пароль.' });
      }
      fails.delete(key);
      const token = crypto.randomBytes(32).toString('base64url');
      sessions.set(tokenKey(token), { login, expires: Date.now() + SESSION_TTL_MS });
      res.setHeader('Set-Cookie', cookie(token, SESSION_TTL_MS / 1000));
      return res.json({ login, expires_at: new Date(Date.now() + SESSION_TTL_MS).toISOString() });
    },
    logout(req, res) {
      const t = readCookie(req);
      if (t) sessions.delete(tokenKey(t));
      res.setHeader('Set-Cookie', cookie('', 0));
      return res.json({ ok: true });
    },
    me(req, res) {
      const s = session(req);
      return res.json({ configured: admins.size > 0 || !!opts.lookup, authenticated: !!s, login: s?.login ?? null });
    },
    require(req, res, next) {
      const s = session(req);
      if (!s) return res.status(401).json({ error: 'Требуется вход администратора.' });
      if (req.method !== 'GET' && req.get(CSRF_HEADER) !== CSRF_VALUE) {
        return res.status(403).json({ error: 'Запрос отклонён: нет заголовка X-Requested-With.' });
      }
      (req as any).adminLogin = s.login;
      return next();
    },
    actor: (req) => String((req as any).adminLogin ?? ''),
    isStatic: (login) => admins.has(login),
    drop(req) {
      const t = readCookie(req);
      if (t) sessions.delete(tokenKey(t));
      return cookie('', 0);
    },
    revoke(login) {
      let n = 0;
      for (const [k, s] of sessions) if (s.login === login) { sessions.delete(k); n++; }
      return n;
    },
  };
}
