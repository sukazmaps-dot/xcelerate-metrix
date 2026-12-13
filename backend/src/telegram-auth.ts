// Проверка initData Telegram Mini App на сервере.
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
//
//   secret_key = HMAC_SHA256(key = "WebAppData", data = bot_token)
//   hash       = hex(HMAC_SHA256(key = secret_key, data = data_check_string))
//   data_check_string — все поля, кроме hash, в формате key=value, отсортированные по ключу, через "\n".
//
// Пользователь мини-аппа определяется ТОЛЬКО так. initDataUnsafe, тело запроса и параметры URL прав не дают.
import crypto from 'node:crypto';
import { UserFacingError } from './errors.js';

export interface TgWebAppUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface VerifiedInitData {
  user: TgWebAppUser;
  auth_date: number;
  query_id?: string;
}

/** Срок жизни initData по умолчанию — 24 часа. */
export const INIT_DATA_MAX_AGE_SEC = 24 * 60 * 60;
const MAX_INIT_DATA_LENGTH = 4096;

const secretKey = (botToken: string) => crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();

/** Подпись строки initData (используется в тестах для создания корректных данных). */
export function signInitData(fields: Record<string, string>, botToken: string): string {
  const dataCheck = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const hash = crypto.createHmac('sha256', secretKey(botToken)).update(dataCheck).digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}

/**
 * Проверяет initData и возвращает пользователя. Любая ошибка — UserFacingError с кодом 401.
 * @param nowSec текущее время в секундах (для тестов)
 */
export function verifyInitData(
  initData: string,
  botToken: string,
  opts: { maxAgeSec?: number; nowSec?: number } = {},
): VerifiedInitData {
  const fail = (msg: string) => new UserFacingError(msg, 401);
  if (!botToken) throw new UserFacingError('Мини-приложение не настроено: на сервере нет TELEGRAM_BOT_TOKEN.', 503);
  if (!initData || initData.length > MAX_INIT_DATA_LENGTH) throw fail('Откройте приложение из Telegram (нет данных входа).');

  const params = new URLSearchParams(initData);
  const hash = params.get('hash') ?? '';
  if (!/^[0-9a-f]{64}$/.test(hash)) throw fail('Данные входа Telegram повреждены. Откройте приложение заново.');
  params.delete('hash');

  const keys = [...new Set([...params.keys()])];
  if (keys.length !== [...params.keys()].length) throw fail('Данные входа Telegram повреждены. Откройте приложение заново.');
  const dataCheck = keys.sort().map((k) => `${k}=${params.get(k)}`).join('\n');
  const expected = crypto.createHmac('sha256', secretKey(botToken)).update(dataCheck).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(hash, 'hex'))) {
    throw fail('Подпись Telegram не прошла проверку. Откройте приложение заново из бота.');
  }

  const authDate = Number(params.get('auth_date'));
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAge = opts.maxAgeSec ?? INIT_DATA_MAX_AGE_SEC;
  if (!Number.isSafeInteger(authDate) || authDate <= 0) throw fail('В данных входа нет времени авторизации.');
  if (authDate > now + 300) throw fail('Время авторизации Telegram в будущем. Проверьте часы устройства.');
  if (now - authDate > maxAge) throw fail('Сессия Telegram устарела. Закройте и откройте приложение заново.');

  let user: TgWebAppUser;
  try {
    user = JSON.parse(params.get('user') ?? '');
  } catch {
    throw fail('В данных входа нет пользователя Telegram.');
  }
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw fail('В данных входа нет пользователя Telegram.');

  return { user, auth_date: authDate, query_id: params.get('query_id') ?? undefined };
}

/** Извлекает initData из заголовка «Authorization: tma <initData>». */
export function initDataFromHeader(header: string | undefined): string {
  const m = (header ?? '').match(/^tma\s+(.+)$/i);
  return m ? m[1].trim() : '';
}
