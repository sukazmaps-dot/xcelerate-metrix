// Бизнес-логика, общая для REST API и Telegram-бота.
import { MODE, repo } from './supabase.js';
import { UserFacingError } from './errors.js';
import { supervisorCard } from './supervisors.js';
export { UserFacingError, humanError } from './errors.js';
import type {
  FieldEvent, FieldStatus, PlanItem, PlanItemView, RecordResult, RepSummary, Sku, SupervisorSummary,
} from './types.js';

let skuCache: Map<string, Sku> | null = null;
export async function skuMap(): Promise<Map<string, Sku>> {
  if (!skuCache) skuCache = new Map((await repo().skus()).map((s) => [s.sku_id, s]));
  return skuCache;
}

/** Последний статус по каждой строке плана из списка событий (события отсортированы по убыванию времени). */
export function latestStatus(events: FieldEvent[]): Map<number, FieldStatus> {
  const m = new Map<number, FieldStatus>();
  for (const e of events) if (e.plan_item_id != null && !m.has(e.plan_item_id)) m.set(e.plan_item_id, e.status);
  return m;
}

export async function decorate(items: PlanItem[], events: FieldEvent[]): Promise<PlanItemView[]> {
  const skus = await skuMap();
  const st = latestStatus(events);
  return items.map((p) => ({
    ...p,
    sku_name: skus.get(p.sku_id)?.name ?? p.sku_id,
    sku_group: skus.get(p.sku_id)?.sku_group ?? '',
    status: st.get(p.id) ?? null,
  }));
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + (Number(b) || 0), 0);

export async function supervisorSummary(svId: string): Promise<SupervisorSummary | null> {
  const r = repo();
  const card = await supervisorCard(svId).catch(() => null); // справочник; null — миграция не применена
  const reps = (await r.reps()).filter((x) => x.supervisor_id === svId);
  if (!reps.length && !card) return null;
  const ids = reps.map((x) => x.rep_id);
  const [plan, events, report] = await Promise.all([r.planByReps(ids), r.allEvents(ids), r.report()]);
  const st = latestStatus(events);
  const returnsByRep: Record<string, number> = report?.clean_stats?.returns_by_rep ?? {};
  const teamReturns = ids.map((i) => returnsByRep[i] ?? 0);
  const mean = sum(teamReturns) / Math.max(teamReturns.length, 1);
  const sd = Math.sqrt(sum(teamReturns.map((v) => (v - mean) ** 2)) / Math.max(teamReturns.length, 1));

  const repRows: RepSummary[] = reps.map((rep) => {
    const mine = plan.filter((p) => p.rep_id === rep.rep_id);
    const nw = mine.filter((p) => p.action === 'new');
    const cur = mine.filter((p) => p.action === 'current');
    const ret = returnsByRep[rep.rep_id] ?? 0;
    return {
      rep_id: rep.rep_id,
      rep_name: rep.rep_name,
      new_count: nw.length,
      new_done: nw.filter((p) => st.get(p.id) === 'placed').length,
      new_touched: nw.filter((p) => st.has(p.id)).length,
      new_ev_kzt: Math.round(sum(nw.map((p) => p.expected_value_kzt ?? 0))),
      new_amount_kzt: Math.round(sum(nw.map((p) => p.amount_kzt))),
      avg_prob_pass: nw.length ? sum(nw.map((p) => p.prob_pass_min_pack ?? 0)) / nw.length : 0,
      current_amount_kzt: Math.round(sum(cur.map((p) => p.amount_kzt))),
      current_units: Math.round(sum(cur.map((p) => p.units))),
      current_kg: Math.round(sum(cur.map((p) => p.kg))),
      dns_count: mine.filter((p) => p.action === 'do_not_sell').length,
      returns_docs: ret,
      returns_flag: sd > 0 && ret > mean + 1.5 * sd,
    };
  });

  return {
    supervisor_id: svId,
    // справочник: имя, статус, состав (у супервайзера без ТП — пустые списки и нулевые KPI, а не 404)
    supervisor: card,
    kpi: {
      current_amount_kzt: sum(repRows.map((x) => x.current_amount_kzt)),
      current_units: sum(repRows.map((x) => x.current_units)),
      current_kg: sum(repRows.map((x) => x.current_kg)),
      new_potential_kzt: sum(repRows.map((x) => x.new_amount_kzt)),
      new_ev_kzt: sum(repRows.map((x) => x.new_ev_kzt)),
      progress_done: sum(repRows.map((x) => x.new_done)),
      progress_total: sum(repRows.map((x) => x.new_count)),
      dns_count: sum(repRows.map((x) => x.dns_count)),
    },
    reps: repRows,
    events: events.slice(0, 50),
  };
}

export async function repPlan(repId: string) {
  const r = repo();
  const rep = (await r.reps()).find((x) => x.rep_id === repId);
  if (!rep) return null;
  const [plan, events] = await Promise.all([r.planByReps([repId]), r.allEvents([repId])]);
  const items = await decorate(plan, events);
  const by = (a: PlanItem['action']) => items.filter((p) => p.action === a);
  const newItems = by('new').sort((a, b) => (b.expected_value_kzt ?? 0) - (a.expected_value_kzt ?? 0));
  const current = by('current').sort((a, b) => b.amount_kzt - a.amount_kzt);
  const dns = by('do_not_sell');
  return {
    rep,
    counts: { new: newItems.length, current: current.length, do_not_sell: dns.length },
    new: newItems,
    current,
    do_not_sell: {
      stalled: dns.filter((p) => (p.reason ?? '').startsWith('Зависло')),
      broken_cadence: dns.filter((p) => !(p.reason ?? '').startsWith('Зависло')),
    },
  };
}

export async function outletCard(outletId: string) {
  const r = repo();
  const outlet = await r.outlet(outletId);
  if (!outlet) return null;
  const [cats, plan, reps, skus] = await Promise.all([
    r.categories(outletId), r.planByOutlet(outletId), r.reps(), skuMap(),
  ]);
  const events = await r.allEvents([outlet.rep_id]);
  const rep = reps.find((x) => x.rep_id === outlet.rep_id) ?? null;
  const categories = cats
    .map((c) => ({ ...c, sku_name: skus.get(c.sku_id)?.name ?? c.sku_id, sku_group: skus.get(c.sku_id)?.sku_group ?? '' }))
    .sort((a, b) => a.sku_id.localeCompare(b.sku_id));
  const opened = outlet.opened_at ? new Date(outlet.opened_at) : null;
  const isNew = outlet.calibration_weight < 0.6 || (opened !== null && Date.now() - opened.getTime() < 180 * 864e5);
  return {
    outlet,
    rep,
    is_new: isNew,
    traffic_profile: trafficProfile(outlet.basket_shares),
    categories,
    plan: await decorate(plan, events),
  };
}

/** Короткий вывод о профиле трафика по доле групп в корзине. */
export function trafficProfile(shares: Record<string, number>): string {
  const entries = Object.entries(shares).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return 'Нет истории продаж — профиль по двойникам.';
  const [topG, topV] = entries[0];
  const impulse = (shares['Импульс'] ?? 0) + (shares['Напитки и энергетики'] ?? 0) + (shares['Снеки'] ?? 0);
  if ((shares['Корма для животных'] ?? 0) >= 0.3) return `Зоо-трафик: ${pct(shares['Корма для животных'])} корзины — корма. Ставить зоо-ассортимент.`;
  if (impulse >= 0.6) return `Дорожно-импульсный трафик: ${pct(impulse)} корзины — импульс, напитки, снеки. Энергетики и батончики пойдут.`;
  if ((shares['Шоколад плиточный'] ?? 0) >= 0.35) return `Подарочно-семейный трафик: ${pct(shares['Шоколад плиточный'])} — плиточный шоколад.`;
  return `Смешанный трафик, лидирует «${topG}» (${pct(topV)}).`;
}
const pct = (v: number) => `${Math.round(v * 100)}%`;

export async function insights() {
  return repo().report();
}

export async function search(q: string) {
  const r = repo();
  const qq = q.trim().toUpperCase();
  const reps = (await r.reps()).filter((x) => x.rep_id.includes(qq) || x.rep_name.toUpperCase().includes(qq)).slice(0, 5);
  const outlets = qq.length >= 2 ? await r.searchOutlets(qq, 8) : [];
  return {
    reps: reps.map((x) => ({ rep_id: x.rep_id, rep_name: x.rep_name, supervisor_id: x.supervisor_id })),
    outlets: outlets.map((o) => ({ outlet_id: o.outlet_id, type: o.type, district: o.district, rep_id: o.rep_id })),
  };
}

/**
 * Записывает отметку из поля по строке плана. Права проверяет вызывающий (server.ts → access.canMark).
 * Идемпотентно: повтор того же нажатия (callbackId) или тот же статус, что уже стоит, новую строку не создают.
 */
export async function recordFieldEvent(
  planItemId: number,
  status: FieldStatus,
  opts: { tgUserId?: number; callbackId?: string; note?: string } = {},
): Promise<RecordResult> {
  if (!Number.isInteger(planItemId) || planItemId <= 0) throw new UserFacingError('Некорректный номер строки плана.', 400);
  return repo().recordEvent(planItemId, status, { tgUserId: opts.tgUserId, callbackId: opts.callbackId, note: opts.note });
}

/** Время последнего обновления данных — для сайта и бота. */
export async function dataStatus() {
  const f = await repo().freshness();
  return { mode: MODE, ...f, server_time: new Date().toISOString() };
}
