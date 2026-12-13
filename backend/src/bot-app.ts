// Логика Telegram-бота (grammY). Запуск — backend/src/bot.ts.
// Навигация в одном сообщении: план → карточка товара → кнопки статуса; точка → карточка товара.
// Отметка: record_field_event (Supabase) без дублей; ошибки — понятным текстом.
// Доступ: ТП работает только со своим планом — после подтверждения администратором или по TELEGRAM_REP_MAP.
import { Bot, InlineKeyboard, Keyboard, session, type Context, type SessionFlavor } from 'grammy';
import { MODE, repo, useRemoteEvents } from './supabase.js';
import { createAccess, normalizeRepId, parseRepMap, type Access } from './access.js';
import {
  humanError, outletCard, recordFieldEvent, repPlan, skuMap, supervisorSummary, UserFacingError,
} from './service.js';
import { STATUS_LABEL, type FieldStatus, type PlanItemView, type RecordResult } from './types.js';

/** repId в сессии — только для администратора («работать как ТП»). Обычный пользователь — всегда через access. */
interface SessionData { repId?: string }
export type Ctx = Context & SessionFlavor<SessionData>;
export { normalizeRepId, parseRepMap };

// ---------------------------------------------------------------------------
// Настройки доступа (только backend/.env, в коде нет ни одного ID):
// TELEGRAM_ADMIN_IDS=111,222        — администраторы: подтверждают заявки, видят любого ТП
// TELEGRAM_REP_MAP=555:R07,777:R12  — привязка без подтверждения
// Остальные выбирают ТП кнопкой → заявка → администратор подтверждает или отклоняет.
// ---------------------------------------------------------------------------

export function parseOutletCode(text: string): string | null {
  const m = text.trim().match(/^[OoОо]\s*-?\s*(\d{1,4})$/);
  return m ? `O${m[1].padStart(4, '0')}` : null;
}

const STATUSES: FieldStatus[] = ['placed', 'rejected_space', 'rejected_price', 'revisit'];
const STATUS_BTN: Record<FieldStatus, string> = {
  placed: '✅ Поставил', rejected_space: '📦 Нет места', rejected_price: '💰 Цена', revisit: '🔁 Перенести визит',
};
const STATUS_ICON: Record<FieldStatus, string> = { placed: '✅', rejected_space: '📦', rejected_price: '💰', revisit: '🔁' };

const BTN_PLAN = '📋 Мой план';
const BTN_OUTLETS = '📍 Мои точки';
const BTN_SWITCH = '🔁 Сменить ТП';
const BTN_ADMIN = '🛠 Админ';

const money = (v: number) => `${Math.round(v).toLocaleString('ru-RU')} ₸`;
const pct = (v: number | null) => `${Math.round((v ?? 0) * 100)}%`;
const esc = (s: string) => s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!);
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface BotOptions {
  adminIds?: string;
  repMap?: string;
  apiUrl?: string;
  /** Общий секрет с сервером API (локальный режим): заголовок X-Internal-Token. */
  internalToken?: string;
  /** Готовая политика доступа (тесты). Иначе создаётся из adminIds/repMap. */
  access?: Access;
  /** Локальный режим: читать отметки с сервера API (бот — отдельный процесс). false — сервер в том же процессе (тест). */
  remoteEvents?: boolean;
  /** HTTPS-адрес мини-приложения (TMA_URL): команда /app. */
  webAppUrl?: string;
}

/** Сохранение отметки: в Supabase напрямую или (локальный режим) через REST API сервера. */
async function saveEvent(
  apiUrl: string, internalToken: string, planItemId: number, status: FieldStatus, tgUserId: number, callbackId: string,
): Promise<RecordResult> {
  if (MODE === 'supabase') return recordFieldEvent(planItemId, status, { tgUserId, callbackId });
  if (!internalToken) throw new UserFacingError('Бот не настроен: задайте одинаковый INTERNAL_API_TOKEN в backend/.env для бота и сервера.');
  let res: Response;
  try {
    res = await fetch(`${apiUrl}/api/field-events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': internalToken },
      body: JSON.stringify({ plan_item_id: planItemId, status, tg_user_id: tgUserId, tg_callback_id: callbackId }),
    });
  } catch {
    throw new UserFacingError(`Сервер API не отвечает (${apiUrl}). Запустите его: npm run dev:server — или настройте Supabase в backend/.env.`);
  }
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new UserFacingError(body.error ?? `Сервер вернул ошибку ${res.status}.`);
  return body as RecordResult;
}

export function createBot(token: string, opts: BotOptions = {}) {
  const access = opts.access ?? createAccess({ adminIds: opts.adminIds ?? '', repMap: opts.repMap ?? '' });
  const { adminIds, repMap } = access;
  const apiUrl = (opts.apiUrl ?? 'http://localhost:4000').replace(/\/$/, '');
  const internalToken = (opts.internalToken ?? '').trim();
  if (opts.remoteEvents !== false) useRemoteEvents(apiUrl, internalToken); // локальный режим: отметки читаем с сервера API

  const isAdmin = (ctx: Ctx) => access.isAdmin(ctx.from?.id);
  const lockedRep = (ctx: Ctx) => (ctx.from && !isAdmin(ctx) ? repMap.get(String(ctx.from.id)) : undefined);
  const menu = (ctx: Ctx) => {
    const kb = new Keyboard().text(BTN_PLAN).text(BTN_OUTLETS).row();
    if (!lockedRep(ctx)) kb.text(BTN_SWITCH);
    if (isAdmin(ctx)) kb.text(BTN_ADMIN);
    return kb.resized().persistent();
  };
  const fullName = (ctx: Ctx) => [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ') || null;

  /** ТП, от имени которого пользователь сейчас работает. Права — из .env и tg_users, не из сессии. */
  async function currentRep(ctx: Ctx): Promise<string | null> {
    if (!ctx.from) return null;
    if (isAdmin(ctx)) return ctx.session.repId ?? (await access.repFor(ctx.from.id));
    return access.repFor(ctx.from.id);
  }

  const bot = new Bot<Ctx>(token);
  bot.use(session({ initial: (): SessionData => ({}) }));

  // --------------------------- представления ---------------------------
  async function repKeyboard() {
    const kb = new InlineKeyboard();
    (await repo().reps()).forEach((r, i) => {
      kb.text(r.rep_id, `rep:${r.rep_id}`);
      if ((i + 1) % 5 === 0) kb.row();
    });
    return kb;
  }

  function itemLine(p: PlanItemView, i?: number) {
    const mark = p.status ? STATUS_ICON[p.status] : '▫️';
    const n = i !== undefined ? `${i + 1}. ` : '';
    return `${n}${mark} <b>${p.outlet_id}</b> · ${esc(cut(p.sku_name, 32))} — ${p.units.toFixed(0)} шт/мес, шанс ${pct(p.prob_pass_min_pack)}`;
  }

  async function planView(repId: string) {
    const plan = await repPlan(repId);
    if (!plan) throw new UserFacingError(`ТП ${repId} не найден.`);
    if (!plan.new.length) {
      return { text: `<b>${repId}</b>: новых постановок в плане нет.`, kb: new InlineKeyboard().text(BTN_OUTLETS, 'outs') };
    }
    const done = plan.new.filter((p) => p.status === 'placed').length;
    const kb = new InlineKeyboard();
    plan.new.forEach((p, i) => {
      kb.text(`${i + 1}${p.status ? ' ' + STATUS_ICON[p.status] : ''} · ${p.outlet_id}`, `it:${p.id}:p`);
      if ((i + 1) % 3 === 0) kb.row();
    });
    kb.row().text(BTN_OUTLETS, 'outs');
    const text =
      `<b>Топ-${plan.new.length} новых постановок · ${repId} · ${esc(plan.rep.rep_name)}</b>\n` +
      `Выполнено: <b>${done}/${plan.new.length}</b>. Нажмите номер, чтобы открыть товар и отметить результат.\n\n` +
      plan.new.map((p, i) => itemLine(p, i)).join('\n');
    return { text, kb };
  }

  async function outletsView(repId: string) {
    const plan = await repPlan(repId);
    if (!plan) throw new UserFacingError(`ТП ${repId} не найден.`);
    const byOutlet = new Map<string, PlanItemView[]>();
    for (const p of plan.new) byOutlet.set(p.outlet_id, [...(byOutlet.get(p.outlet_id) ?? []), p]);
    const kb = new InlineKeyboard();
    [...byOutlet.entries()].forEach(([o, items], i) => {
      const done = items.filter((p) => p.status).length;
      kb.text(`${o} · ${done}/${items.length}`, `out:${o}`);
      if ((i + 1) % 2 === 0) kb.row();
    });
    kb.row().text(BTN_PLAN, 'plan');
    const text =
      `<b>Точки с новыми постановками · ${repId}</b>\n` +
      (byOutlet.size ? 'Выберите точку или пришлите код любой точки, например <code>O0016</code>.' : 'Новых постановок нет. Пришлите код точки, например <code>O0016</code>.');
    return { text, kb };
  }

  async function outletView(ctx: Ctx, outletId: string, repId: string) {
    const card = await outletCard(outletId);
    if (!card) throw new UserFacingError(`Точка ${outletId} не найдена. Проверьте код: O и 4 цифры, например O0016.`);
    assertOwn(ctx, repId, card.outlet.rep_id, `Точка ${outletId}`);
    const o = card.outlet;
    const nw = card.plan.filter((p) => p.action === 'new');
    const cur = card.plan.filter((p) => p.action === 'current').sort((a, b) => b.amount_kzt - a.amount_kzt);
    const dns = card.plan.filter((p) => p.action === 'do_not_sell');
    const foreign = o.rep_id !== repId ? `\n⚠ Точка закреплена за ${o.rep_id}.` : '';
    const curText = cur.length
      ? cur.slice(0, 8).map((p) => `• ${esc(cut(p.sku_name, 34))} — ${p.units.toFixed(0)} шт (${money(p.amount_kzt)})`).join('\n') +
        (cur.length > 8 ? `\n… ещё ${cur.length - 8}` : '')
      : 'нет активного ассортимента';
    const dnsText = dns.length ? dns.map((p) => `• ${esc(cut(p.sku_name, 34))} — ${esc(p.reason ?? '')}`).join('\n') : 'стоп-лист пуст';
    const text =
      `<b>${o.outlet_id}</b> · ${esc(o.type ?? '')}${o.is_key_account ? ' · сеть KA' : ''} · ${esc(o.district ?? '')}${foreign}\n` +
      `${esc(card.traffic_profile)}\n\n` +
      `<b>1. Предложить новое</b>\n${nw.length ? nw.map((p) => itemLine(p)).join('\n') : 'в плане нет'}\n\n` +
      `<b>2. Дозаказать текущее</b> (с учётом зимы)\n${curText}\n\n` +
      `<b>3. Не продавать</b>\n${dnsText}`;
    const kb = new InlineKeyboard();
    nw.forEach((p) => kb.text(`${p.status ? STATUS_ICON[p.status] : '🆕'} ${cut(p.sku_name, 28)}`, `it:${p.id}:o`).row());
    kb.text('⬅ Мои точки', 'outs');
    return { text: text.slice(0, 4000), kb };
  }

  async function itemView(ctx: Ctx, repId: string, planItemId: number, back: 'p' | 'o') {
    const item = await repo().planItem(planItemId);
    if (!item || item.is_active === false) throw new UserFacingError('Эта рекомендация устарела (план обновили). Откройте план заново.');
    assertOwn(ctx, repId, item.rep_id, 'Эта постановка');
    const plan = await repPlan(item.rep_id);
    const p = plan?.new.find((x) => x.id === planItemId);
    if (!p) throw new UserFacingError('Этой постановки больше нет в плане. Откройте план заново.');
    const status = p.status ? `\n\nСтатус: <b>${STATUS_ICON[p.status]} ${STATUS_LABEL[p.status]}</b>` : '\n\nСтатус: не отмечено';
    const text =
      `🆕 <b>${p.outlet_id}</b> · ${esc(p.sku_name)} (${p.sku_id})\n` +
      `${p.units.toFixed(0)} шт/мес · ${money(p.amount_kzt)} · окупит min_pack: <b>${pct(p.prob_pass_min_pack)}</b>\n` +
      `💡 ${esc(p.reason ?? '')}${status}`;
    const kb = new InlineKeyboard();
    STATUSES.forEach((s, i) => {
      kb.text(`${p.status === s ? '✔ ' : ''}${STATUS_BTN[s]}`, `ev:${p.id}:${s}:${back}`);
      if (i % 2 === 1) kb.row();
    });
    kb.text(back === 'o' ? `⬅ Точка ${p.outlet_id}` : '⬅ К плану', back === 'o' ? `out:${p.outlet_id}` : 'plan');
    return { text, kb };
  }

  /** Правка того же сообщения; «message is not modified» — не ошибка. */
  async function show(ctx: Ctx, view: { text: string; kb: InlineKeyboard }, edit: boolean) {
    if (edit && ctx.callbackQuery?.message) {
      try {
        await ctx.editMessageText(view.text, { parse_mode: 'HTML', reply_markup: view.kb });
        return;
      } catch (e) {
        if (/message is not modified/i.test((e as Error).message)) return;
        // старое сообщение нельзя изменить — пришлём новое
      }
    }
    await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.kb });
  }

  async function requireRep(ctx: Ctx): Promise<string | null> {
    const rep = await currentRep(ctx);
    if (rep) return rep;
    const link = ctx.from ? await access.link(ctx.from.id) : null;
    if (!isAdmin(ctx) && link?.status === 'pending' && link.requested_rep_id) {
      const text = `Заявка на ${link.requested_rep_id} ждёт подтверждения администратора.`;
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text, show_alert: true });
      else await ctx.reply(`⏳ ${text} Я напишу, когда её рассмотрят.`);
      return null;
    }
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Сначала выберите ТП', show_alert: true });
    await ctx.reply(
      isAdmin(ctx)
        ? 'Вы администратор: выберите ТП, с которым работать, — подтверждение не нужно (или команда /rep R05).'
        : 'Сначала выберите свой код ТП — администратор подтвердит выбор:',
      { reply_markup: await repKeyboard() },
    );
    return null;
  }

  /** Обычный пользователь видит только свои точки и строки плана. */
  function assertOwn(ctx: Ctx, repId: string, ownerRep: string, what: string) {
    if (!isAdmin(ctx) && ownerRep !== repId) throw new UserFacingError(`${what} закреплена за ${ownerRep}, а вы — ${repId}.`);
  }

  /** Обёртка: любая ошибка — понятный ответ пользователю, а не молчание. */
  const safe =
    <C extends Ctx>(fn: (ctx: C) => Promise<unknown>) =>
    async (ctx: C) => {
      try {
        await fn(ctx);
      } catch (e) {
        if (!(e instanceof UserFacingError)) console.error('Ошибка бота:', e);
        const msg = humanError(e);
        if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: cut(msg, 190), show_alert: true }).catch(() => undefined);
        else await ctx.reply(`⚠ ${msg}`).catch(() => undefined);
      }
    };

  // --------------------------- мини-приложение ---------------------------
  const webAppUrl = /^https:\/\//.test(opts.webAppUrl ?? '') ? opts.webAppUrl! : '';
  bot.command('app', safe(async (ctx) => {
    if (!webAppUrl) return ctx.reply('Мини-приложение пока не подключено: администратору нужно задать TMA_URL (https) в backend/.env.');
    await ctx.reply('Откройте приложение: план, карточки товаров и отметки в одном окне.', {
      reply_markup: new InlineKeyboard().webApp('📱 Открыть приложение', webAppUrl),
    });
  }));

  // --------------------------- сценарии ---------------------------
  bot.command('start', safe(async (ctx) => {
    const rep = await currentRep(ctx);
    const who = isAdmin(ctx) ? '\nУ вас права администратора: /admin.' : '';
    if (rep) {
      return ctx.reply(
        `Привет! Вы — <b>${rep}</b>.${who}\n\nЧто дальше:\n• «${BTN_PLAN}» — новые постановки с кнопками отметок;\n` +
          `• «${BTN_OUTLETS}» или код точки (<code>O0016</code>) — что предложить, дозаказать и не продавать.`,
        { parse_mode: 'HTML', reply_markup: menu(ctx) },
      );
    }
    await ctx.reply(`Привет! Я подскажу, что предлагать в точках, и передам ваши отметки супервайзеру.${who}`, {
      reply_markup: menu(ctx),
    });
    const link = ctx.from ? await access.link(ctx.from.id) : null;
    if (!isAdmin(ctx) && link?.status === 'pending' && link.requested_rep_id) {
      return ctx.reply(`⏳ Заявка на ${link.requested_rep_id} ждёт подтверждения администратора.`);
    }
    await ctx.reply('Для начала выберите свой код торгового представителя — администратор подтвердит выбор:', {
      reply_markup: await repKeyboard(),
    });
  }));

  async function notifyAdmins(text: string, kb?: InlineKeyboard): Promise<number> {
    let sent = 0;
    for (const id of adminIds) {
      try {
        await bot.api.sendMessage(Number(id), text, { parse_mode: 'HTML', reply_markup: kb });
        sent++;
      } catch (e) {
        console.error(`Не удалось уведомить администратора ${id}:`, (e as Error).message); // админ ещё не открыл чат с ботом
      }
    }
    return sent;
  }

  const requestKb = (tgId: number) => new InlineKeyboard().text('✅ Подтвердить', `apr:${tgId}`).text('❌ Отклонить', `rej:${tgId}`);

  bot.callbackQuery(/^rep:(R\d{2})$/, safe(async (ctx) => {
    const repId = ctx.match[1];
    const rep = (await repo().reps()).find((r) => r.rep_id === repId);
    if (!rep) return ctx.answerCallbackQuery({ text: `ТП ${repId} нет в базе`, show_alert: true });

    if (isAdmin(ctx)) {
      ctx.session.repId = repId; // администратор просматривает любого ТП без заявки
      await ctx.answerCallbackQuery({ text: `Вы работаете как ${repId}` });
      return show(ctx, {
        text: `Админ: работаете как <b>${repId} · ${esc(rep.rep_name)}</b>.`,
        kb: new InlineKeyboard().text(BTN_PLAN, 'plan').text(BTN_OUTLETS, 'outs'),
      }, true);
    }
    const locked = lockedRep(ctx);
    if (locked) {
      return ctx.answerCallbackQuery({ text: `Вы закреплены за ${locked}. Сменить может администратор.`, show_alert: true });
    }
    if ((await access.repFor(ctx.from.id)) === repId) {
      return ctx.answerCallbackQuery({ text: `Вы уже подтверждены как ${repId}.`, show_alert: true });
    }
    if (!adminIds.size) {
      throw new UserFacingError('Администраторы бота не настроены (TELEGRAM_ADMIN_IDS). Обратитесь к ответственному за бота.');
    }
    try {
      await access.request(ctx.from.id, repId, { username: ctx.from.username ?? null, full_name: fullName(ctx) });
    } catch (e) {
      if (e instanceof UserFacingError) throw e;
      console.error('Не удалось сохранить заявку в tg_users:', (e as Error).message);
      throw new UserFacingError('Не удалось сохранить выбор ТП. Попробуйте ещё раз через минуту; если повторится — сообщите администратору.');
    }
    const who = `${esc(fullName(ctx) ?? 'без имени')}${ctx.from.username ? ' @' + esc(ctx.from.username) : ''} (ID <code>${ctx.from.id}</code>)`;
    const sent = await notifyAdmins(`🆕 Заявка: ${who} хочет работать как <b>${repId} · ${esc(rep.rep_name)}</b>.`, requestKb(ctx.from.id));
    await ctx.answerCallbackQuery({ text: 'Заявка отправлена администратору' });
    await show(ctx, {
      text: `⏳ Заявка на <b>${repId} · ${esc(rep.rep_name)}</b> сохранена.
` +
        (sent
          ? 'План откроется после подтверждения администратором — я пришлю сообщение.'
          : 'Уведомить администратора не удалось: попросите его открыть чат с ботом и выполнить /requests.'),
      kb: new InlineKeyboard(),
    }, true);
  }));

  bot.hears(BTN_SWITCH, safe(async (ctx) => {
    const locked = lockedRep(ctx);
    if (locked) return ctx.reply(`Вы закреплены за ${locked}. Сменить ТП может администратор.`);
    await ctx.reply(isAdmin(ctx) ? 'Выберите ТП:' : 'Выберите ТП — смена вступит в силу после подтверждения администратором:', {
      reply_markup: await repKeyboard(),
    });
  }));

  bot.hears(BTN_PLAN, safe(async (ctx) => {
    const repId = await requireRep(ctx);
    if (repId) await show(ctx, await planView(repId), false);
  }));
  bot.callbackQuery('plan', safe(async (ctx) => {
    const repId = await requireRep(ctx);
    if (!repId) return;
    await ctx.answerCallbackQuery();
    await show(ctx, await planView(repId), true);
  }));

  bot.hears(BTN_OUTLETS, safe(async (ctx) => {
    const repId = await requireRep(ctx);
    if (repId) await show(ctx, await outletsView(repId), false);
  }));
  bot.callbackQuery('outs', safe(async (ctx) => {
    const repId = await requireRep(ctx);
    if (!repId) return;
    await ctx.answerCallbackQuery();
    await show(ctx, await outletsView(repId), true);
  }));

  bot.callbackQuery(/^out:(O\d{4})$/, safe(async (ctx) => {
    const repId = await requireRep(ctx);
    if (!repId) return;
    await ctx.answerCallbackQuery();
    await show(ctx, await outletView(ctx, ctx.match[1], repId), true);
  }));

  bot.callbackQuery(/^it:(\d+):([po])$/, safe(async (ctx) => {
    const repId = await requireRep(ctx);
    if (!repId) return;
    const view = await itemView(ctx, repId, Number(ctx.match[1]), ctx.match[2] as 'p' | 'o');
    await ctx.answerCallbackQuery();
    await show(ctx, view, true);
  }));

  // Отметка статуса → field_events
  bot.callbackQuery(/^ev:(\d+):(placed|rejected_space|rejected_price|revisit):([po])$/, safe(async (ctx) => {
    const planItemId = Number(ctx.match[1]);
    const status = ctx.match[2] as FieldStatus;
    const back = ctx.match[3] as 'p' | 'o';
    const repId = await requireRep(ctx);
    if (!repId) return;
    const item = await repo().planItem(planItemId);
    if (!item || item.is_active === false) throw new UserFacingError('Эта рекомендация устарела (план обновили). Откройте план заново.');
    if (!isAdmin(ctx) && item.rep_id !== repId) {
      return ctx.answerCallbackQuery({ text: `Это постановка ТП ${item.rep_id}, а вы — ${repId}.`, show_alert: true });
    }
    if (!(await access.canMark(ctx.from.id, item))) throw new UserFacingError('Нет прав отмечать эту постановку.');
    const res = await saveEvent(apiUrl, internalToken, planItemId, status, ctx.from.id, ctx.callbackQuery.id);
    await ctx.answerCallbackQuery({
      text: res.duplicate ? `Уже отмечено: ${STATUS_LABEL[status]}` : `Сохранено: ${STATUS_LABEL[status]}. Супервайзер видит отметку.`,
    });
    await show(ctx, await itemView(ctx, repId, planItemId, back), true);
  }));

  // Код точки: O16, О0016, o-16
  bot.on('message:text', async (ctx, next) => {
    const outletId = parseOutletCode(ctx.message.text);
    if (!outletId) return next();
    return safe(async (c: Ctx) => {
      const repId = await requireRep(c);
      if (repId) await show(c, await outletView(c, outletId, repId), false);
    })(ctx);
  });

  // --------------------------- администратор ---------------------------
  const ADMIN_HELP =
    '<b>Админ-режим</b>\n' +
    '/team SV1 — сводка команды супервайзера\n' +
    '/events — последние 15 отметок по всем ТП\n' +
    '/requests — заявки ТП на подтверждение\n' +
    '/rep R05 — работать от имени ТП\n' +
    `Кнопка «${BTN_SWITCH}» — выбрать любого ТП.`;

  bot.use(async (ctx, next) => {
    const text = ctx.message?.text ?? '';
    if ((/^\/(admin|team|events|rep|requests)\b/.test(text) || text === BTN_ADMIN) && !isAdmin(ctx)) {
      return ctx.reply('Команда доступна только администратору.');
    }
    return next();
  });

  bot.command('admin', (ctx) => ctx.reply(ADMIN_HELP, { parse_mode: 'HTML', reply_markup: menu(ctx) }));
  bot.hears(BTN_ADMIN, (ctx) => ctx.reply(ADMIN_HELP, { parse_mode: 'HTML', reply_markup: menu(ctx) }));

  bot.command('rep', safe(async (ctx) => {
    const repId = normalizeRepId(ctx.match ?? '');
    if (!repId) return ctx.reply('Формат: /rep R05 (R01–R30)');
    ctx.session.repId = repId;
    await ctx.reply(`Теперь вы работаете как <b>${repId}</b>.`, { parse_mode: 'HTML', reply_markup: menu(ctx) });
  }));

  bot.command('requests', safe(async (ctx) => {
    const list = await access.pending();
    if (!list.length) return ctx.reply('Заявок на подтверждение нет.');
    for (const l of list.slice(0, 20)) {
      const who = `${esc(l.full_name ?? 'без имени')}${l.username ? ' @' + esc(l.username) : ''} (ID <code>${l.telegram_id}</code>)`;
      await ctx.reply(`Заявка: ${who} → <b>${l.requested_rep_id}</b>`, { parse_mode: 'HTML', reply_markup: requestKb(l.telegram_id) });
    }
  }));

  bot.callbackQuery(/^(apr|rej):(\d+)$/, safe(async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCallbackQuery({ text: 'Только для администратора.', show_alert: true });
    const approve = ctx.match[1] === 'apr';
    const tgId = Number(ctx.match[2]);
    const link = await access.decide(tgId, approve, ctx.from.id);
    const rep = link.requested_rep_id;
    await ctx.answerCallbackQuery({ text: approve ? `Подтверждено: ${rep}` : 'Отклонено' });
    await show(ctx, {
      text: `${approve ? '✅ Подтверждено' : '❌ Отклонено'}: ID <code>${tgId}</code> → <b>${rep}</b>.`,
      kb: new InlineKeyboard(),
    }, true);
    await bot.api
      .sendMessage(tgId, approve
        ? `✅ Администратор подтвердил: вы — ${rep}. Нажмите «${BTN_PLAN}».`
        : `❌ Заявка на ${rep} отклонена. Выберите свой код ТП ещё раз или свяжитесь с администратором.`)
      .catch((e) => console.error('Не удалось уведомить пользователя:', e.message));
  }));

  bot.command('team', safe(async (ctx) => {
    const sv = (ctx.match || 'SV1').trim().toUpperCase();
    const d = await supervisorSummary(sv);
    if (!d) return ctx.reply('Формат: /team SV1 (SV1–SV5)');
    const rows = d.reps
      .map((r) => `${r.rep_id} ${esc(r.rep_name)}: ${r.new_done}/${r.new_count} · EV ${money(r.new_ev_kzt)}${r.returns_flag ? ' · ⚠ возвраты' : ''}`)
      .join('\n');
    await ctx.reply(
      `<b>Команда ${sv}</b>\nВыполнено: <b>${d.kpi.progress_done}/${d.kpi.progress_total}</b> · ` +
        `потенциал ${money(d.kpi.new_potential_kzt)} · стоп-лист ${d.kpi.dns_count}\n\n${rows}`,
      { parse_mode: 'HTML' },
    );
  }));

  bot.command('events', safe(async (ctx) => {
    const reps = (await repo().reps()).map((r) => r.rep_id);
    const evs = await repo().events(reps, 15);
    if (!evs.length) return ctx.reply('Отметок пока нет.');
    const skus = await skuMap();
    const lines = evs.map((e) => {
      const t = new Date(e.created_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      return `${t} ${e.rep_id} · ${e.outlet_id} · ${esc(cut(skus.get(e.sku_id)?.name ?? e.sku_id, 28))} — ${STATUS_LABEL[e.status]}`;
    });
    await ctx.reply(`<b>Последние отметки</b>\n${lines.join('\n')}`, { parse_mode: 'HTML' });
  }));

  // Устаревшие кнопки и непонятный ввод — подсказка, а не тишина
  bot.on('callback_query:data', (ctx) =>
    ctx.answerCallbackQuery({ text: 'Кнопка устарела. Откройте «Мой план» заново.', show_alert: true }),
  );
  bot.on('message:text', (ctx) =>
    ctx.reply(`Не понял. Пришлите код точки (например O0016) или нажмите «${BTN_PLAN}».`, { reply_markup: menu(ctx) }),
  );
  bot.on('message', (ctx) => ctx.reply('Я понимаю только текст: код точки или кнопки меню.'));

  bot.catch((err) => console.error('Необработанная ошибка бота:', err.error));

  return { bot, adminIds, repMap, access };
}

/** Команды в меню Telegram: общие и расширенные для администраторов. */
export async function registerCommands(bot: Bot<Ctx>, adminIds: Set<string>) {
  await bot.api.setMyCommands([
    { command: 'start', description: 'Начать и выбрать ТП' },
    { command: 'app', description: 'Открыть мини-приложение' },
  ]);
  for (const id of adminIds) {
    await bot.api
      .setMyCommands(
        [
          { command: 'start', description: 'Начать' },
          { command: 'app', description: 'Открыть мини-приложение' },
          { command: 'admin', description: 'Админ-режим' },
          { command: 'team', description: 'Сводка команды: /team SV1' },
          { command: 'events', description: 'Последние отметки' },
          { command: 'rep', description: 'Работать как ТП: /rep R05' },
          { command: 'requests', description: 'Заявки ТП на подтверждение' },
        ],
        { scope: { type: 'chat', chat_id: Number(id) } },
      )
      .catch(() => undefined); // чат с ботом ещё не открыт — команды появятся после /start
  }
}
