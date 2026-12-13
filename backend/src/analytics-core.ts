// Аналитика выбранных групп (объединённые группы): сводка, сравнение команд со средним,
// приоритетные рекомендации с оценкой эффекта в ₸, данные для графиков.
//
// Чистые функции без доступа к базе: всё, что нужно, передаётся аргументами (тестируется без сервера).
import type { FieldEvent, FieldStatus, PlanItem, Rep, Sku } from './types.js';

export function selectGroups(allowed: string[], requested: unknown): string[] {
  if (!Array.isArray(requested) || !requested.length || requested.length > 100 || requested.some((x) => typeof x !== 'string')) {
    throw new Error('Выберите хотя бы одну группу.');
  }
  const ids = [...new Set(requested as string[])];
  if (ids.some((id) => !allowed.includes(id))) throw new Error('Нет доступа к одной из групп.');
  return ids;
}

export interface Stats {
  current_kzt: number; current_units: number; current_kg: number;
  potential_kzt: number; expected_kzt: number;
  new_count: number; done: number; touched: number; unmarked: number;
  completion: number | null; touched_share: number | null;
  rejected_space: number; rejected_price: number; revisit: number; rejected: number;
  /** доля отказов (цена + место) среди отмеченных */
  refusal_rate: number | null;
  /** выгода постановок, ещё не поставленных (нет отметки, перенос или отказ) */
  remaining_kzt: number;
  stop_count: number;
  avg_prob: number | null;
}

export interface Recommendation {
  id: string;
  kind: 'bundle' | 'backlog' | 'start' | 'lagging' | 'price' | 'space' | 'revisit' | 'risk' | 'stoplist';
  priority: 'high' | 'medium' | 'low';
  title: string;
  detail: string;
  action: string;
  impact_kzt: number;
  supervisor_id?: string;
  rep_id?: string;
  outlet_id?: string;
}

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const fmt = (v: number) => `${Math.round(v).toLocaleString('ru-RU')} ₸`;
const pctTxt = (v: number) => `${Math.round(v * 100)}%`;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function aggregate(
  reps: Rep[], plans: PlanItem[], events: FieldEvent[], skus: Sku[], groups: string[], skuGroup = '',
  opts: { outletCounts?: Map<string, number>; supervisorNames?: Map<string, string> } = {},
) {
  const groupSet = new Set(groups);
  const team = [...new Map(reps.filter((r) => groupSet.has(r.supervisor_id)).map((r) => [r.rep_id, r])).values()];
  const repById = new Map(team.map((r) => [r.rep_id, r]));
  const skuById = new Map(skus.map((s) => [s.sku_id, s]));
  const rows = [...new Map(plans
    .filter((p) => repById.has(p.rep_id) && p.is_active !== false && (!skuGroup || skuById.get(p.sku_id)?.sku_group === skuGroup))
    .map((p) => [p.id, p])).values()];
  const byId = new Map(rows.map((p) => [p.id, p]));

  // последняя отметка по каждой строке плана (только своей строке и своему ТП)
  const latest = new Map<number, FieldEvent>();
  for (const e of [...events].sort((a, b) => b.created_at.localeCompare(a.created_at) || Number(b.id ?? 0) - Number(a.id ?? 0))) {
    if (e.plan_item_id != null && byId.get(e.plan_item_id)?.rep_id === e.rep_id && !latest.has(e.plan_item_id)) latest.set(e.plan_item_id, e);
  }
  const status = (p: PlanItem): FieldStatus | null => latest.get(p.id)?.status ?? null;
  const ev = (p: PlanItem) => Number(p.expected_value_kzt ?? p.amount_kzt) || 0;

  const stats = (items: PlanItem[]): Stats => {
    const cur = items.filter((p) => p.action === 'current');
    const news = items.filter((p) => p.action === 'new');
    const sum = (a: PlanItem[], f: (p: PlanItem) => number) => a.reduce((s, p) => s + (Number(f(p)) || 0), 0);
    const count = (st: FieldStatus) => news.filter((p) => status(p) === st).length;
    const done = count('placed');
    const touched = news.filter((p) => latest.has(p.id)).length;
    const rs = count('rejected_space'), rp = count('rejected_price');
    const probs = news.map((p) => Number(p.prob_pass_min_pack)).filter((x) => Number.isFinite(x));
    return {
      current_kzt: round(sum(cur, (p) => p.amount_kzt)), current_units: round(sum(cur, (p) => p.units)), current_kg: round(sum(cur, (p) => p.kg)),
      potential_kzt: round(sum(news, (p) => p.amount_kzt)), expected_kzt: round(sum(news, ev)),
      new_count: news.length, done, touched, unmarked: news.length - touched,
      completion: news.length ? done / news.length : null,
      touched_share: news.length ? touched / news.length : null,
      rejected_space: rs, rejected_price: rp, revisit: count('revisit'), rejected: rs + rp,
      refusal_rate: touched ? (rs + rp) / touched : null,
      remaining_kzt: round(sum(news.filter((p) => status(p) !== 'placed'), ev)),
      stop_count: items.filter((p) => p.action === 'do_not_sell').length,
      avg_prob: probs.length ? round(mean(probs), 4) : null,
    };
  };

  const rowsOfRep = new Map<string, PlanItem[]>();
  for (const p of rows) rowsOfRep.set(p.rep_id, [...(rowsOfRep.get(p.rep_id) ?? []), p]);

  const repStats = team.map((r) => ({
    rep_id: r.rep_id, rep_name: r.rep_name, supervisor_id: r.supervisor_id,
    outlet_count: opts.outletCounts?.get(r.rep_id) ?? 0,
    ...stats(rowsOfRep.get(r.rep_id) ?? []),
  })).sort((a, b) => (b.completion ?? -1) - (a.completion ?? -1) || b.expected_kzt - a.expected_kzt);

  const teams = groups.map((id) => {
    const members = team.filter((r) => r.supervisor_id === id);
    const s = stats(members.flatMap((r) => rowsOfRep.get(r.rep_id) ?? []));
    const n = members.length || 1;
    return {
      supervisor_id: id, supervisor_name: opts.supervisorNames?.get(id) ?? id, rep_count: members.length,
      outlet_count: members.reduce((a, r) => a + (opts.outletCounts?.get(r.rep_id) ?? 0), 0),
      ...s,
      per_rep: { expected_kzt: round(s.expected_kzt / n), remaining_kzt: round(s.remaining_kzt / n), current_kzt: round(s.current_kzt / n), stop_count: round(s.stop_count / n, 1) },
    };
  });

  // Сравнение со средним по выбранным командам (на одного ТП — команды разного размера сравнимы)
  const withReps = teams.filter((t) => t.rep_count > 0);
  const avg = {
    completion: mean(withReps.map((t) => t.completion ?? 0)),
    touched_share: mean(withReps.map((t) => t.touched_share ?? 0)),
    refusal_rate: mean(withReps.filter((t) => t.refusal_rate != null).map((t) => t.refusal_rate!)),
    expected_per_rep: mean(withReps.map((t) => t.per_rep.expected_kzt)),
    remaining_per_rep: mean(withReps.map((t) => t.per_rep.remaining_kzt)),
    current_per_rep: mean(withReps.map((t) => t.per_rep.current_kzt)),
    stop_per_rep: mean(withReps.map((t) => t.per_rep.stop_count)),
  };
  const comparison = withReps.map((t) => ({
    supervisor_id: t.supervisor_id,
    completion_pp: round(((t.completion ?? 0) - avg.completion) * 100, 1),
    touched_pp: round(((t.touched_share ?? 0) - avg.touched_share) * 100, 1),
    refusal_pp: t.refusal_rate == null ? null : round((t.refusal_rate - avg.refusal_rate) * 100, 1),
    expected_per_rep_pct: avg.expected_per_rep ? round((t.per_rep.expected_kzt / avg.expected_per_rep - 1) * 100, 1) : 0,
    current_per_rep_pct: avg.current_per_rep ? round((t.per_rep.current_kzt / avg.current_per_rep - 1) * 100, 1) : 0,
    stop_per_rep_pct: avg.stop_per_rep ? round((t.per_rep.stop_count / avg.stop_per_rep - 1) * 100, 1) : 0,
  }));

  const decorate = (p: PlanItem) => {
    const r = repById.get(p.rep_id);
    return {
      id: p.id, rep_id: p.rep_id, rep_name: r?.rep_name ?? p.rep_id, supervisor_id: r?.supervisor_id ?? '', outlet_id: p.outlet_id,
      sku_id: p.sku_id, sku_name: skuById.get(p.sku_id)?.name ?? p.sku_id, sku_group: skuById.get(p.sku_id)?.sku_group ?? '',
      units: p.units, amount_kzt: p.amount_kzt, expected_value_kzt: p.expected_value_kzt, prob_pass_min_pack: p.prob_pass_min_pack,
      status: status(p),
    };
  };
  const pendingNew = rows.filter((p) => p.action === 'new' && (!latest.has(p.id) || status(p) === 'revisit'));
  const priorities = [...pendingNew].sort((a, b) => ev(b) - ev(a)).slice(0, 30).map(decorate);
  const riskItems = rows.filter((p) => p.action === 'new' && status(p) !== 'placed' && p.prob_pass_min_pack != null)
    .sort((a, b) => Number(a.prob_pass_min_pack) - Number(b.prob_pass_min_pack) || ev(b) - ev(a)).slice(0, 15).map(decorate);

  // Точки, где один визит закрывает несколько постановок
  const byOutlet = new Map<string, PlanItem[]>();
  for (const p of pendingNew) byOutlet.set(p.outlet_id, [...(byOutlet.get(p.outlet_id) ?? []), p]);
  const bundles = [...byOutlet.entries()].filter(([, xs]) => xs.length >= 2)
    .map(([outlet_id, xs]) => ({
      outlet_id, rep_id: xs[0].rep_id, supervisor_id: repById.get(xs[0].rep_id)?.supervisor_id ?? '',
      items: xs.length, expected_kzt: round(xs.reduce((a, p) => a + ev(p), 0)),
      skus: xs.sort((a, b) => ev(b) - ev(a)).map((p) => skuById.get(p.sku_id)?.name ?? p.sku_id),
    }))
    .sort((a, b) => b.expected_kzt - a.expected_kzt).slice(0, 10);

  // Причины отказов по SKU (для рекомендаций по цене и месту)
  const refusedSku = (st: FieldStatus, filter: (p: PlanItem) => boolean) => {
    const m = new Map<string, number>();
    for (const p of rows) if (p.action === 'new' && filter(p) && status(p) === st) m.set(p.sku_id, (m.get(p.sku_id) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id, n]) => `${skuById.get(id)?.name ?? id} (${n})`);
  };

  const totals = stats(rows);
  const recommendations = buildRecommendations({ totals, teams, reps: repStats, bundles, riskItems: riskItems, avg, refusedSku, rowsOfRep });

  const refusals = {
    placed: totals.done, rejected_space: totals.rejected_space, rejected_price: totals.rejected_price, revisit: totals.revisit,
    unmarked: totals.unmarked,
    by_team: teams.map((t) => ({ supervisor_id: t.supervisor_id, placed: t.done, rejected_space: t.rejected_space, rejected_price: t.rejected_price, revisit: t.revisit, unmarked: t.unmarked })),
  };

  return {
    groups, sku_group: skuGroup, totals, teams, average: avg, comparison, reps: repStats,
    priorities, risk_items: riskItems, bundles, recommendations, refusals,
    events: [...latest.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 30)
      .map(({ note: _note, ...e }) => ({ ...e, sku_name: skuById.get(e.sku_id)?.name ?? e.sku_id, rep_name: repById.get(e.rep_id)?.rep_name ?? e.rep_id })),
  };
}

function buildRecommendations(x: {
  totals: Stats;
  teams: (Stats & { supervisor_id: string; supervisor_name: string; rep_count: number; per_rep: { remaining_kzt: number; stop_count: number } })[];
  reps: (Stats & { rep_id: string; rep_name: string; supervisor_id: string })[];
  bundles: { outlet_id: string; rep_id: string; supervisor_id: string; items: number; expected_kzt: number; skus: string[] }[];
  riskItems: { rep_id: string; outlet_id: string; sku_name: string; prob_pass_min_pack: number | null; expected_value_kzt: number | null; supervisor_id: string }[];
  avg: { completion: number; refusal_rate: number; stop_per_rep: number };
  refusedSku: (st: FieldStatus, f: (p: PlanItem) => boolean) => string[];
  rowsOfRep: Map<string, PlanItem[]>;
}): Recommendation[] {
  const out: Recommendation[] = [];
  const { totals } = x;
  const inTeam = (sv: string) => (p: PlanItem) => x.reps.some((r) => r.rep_id === p.rep_id && r.supervisor_id === sv);

  // 1. Визиты, закрывающие несколько постановок
  for (const b of x.bundles.slice(0, 3)) {
    out.push({
      id: `bundle:${b.outlet_id}`, kind: 'bundle', priority: b.items >= 3 ? 'high' : 'medium',
      title: `Один визит в ${b.outlet_id} — ${b.items} постановки`,
      detail: `${b.rep_id} · ${b.skus.slice(0, 3).join(', ')}${b.skus.length > 3 ? '…' : ''}`,
      action: 'Поставить точку первой в маршрут ТП: одна поездка закрывает несколько рекомендаций.',
      impact_kzt: b.expected_kzt, rep_id: b.rep_id, outlet_id: b.outlet_id, supervisor_id: b.supervisor_id,
    });
  }

  // 2. Старт или отставание по отметкам
  if (totals.new_count && totals.touched === 0) {
    const top = [...x.reps].sort((a, b) => b.remaining_kzt - a.remaining_kzt).slice(0, 3);
    if (top.length) out.push({
      id: 'start', kind: 'start', priority: 'high',
      title: 'Отметок ещё нет — начните с ТП с наибольшей выгодой',
      detail: top.map((r) => `${r.rep_id} ${r.rep_name}: ${fmt(r.remaining_kzt)}`).join(' · '),
      action: 'Проверить, что ТП открыли план в Telegram, и согласовать первые визиты.',
      impact_kzt: top.reduce((a, r) => a + r.remaining_kzt, 0), rep_id: top[0].rep_id, supervisor_id: top[0].supervisor_id,
    });
  } else if (totals.touched > 0) {
    const meanRemaining = mean(x.reps.map((r) => r.remaining_kzt));
    for (const r of x.reps.filter((r) => r.unmarked >= 5 && r.remaining_kzt >= meanRemaining * 1.2)
      .sort((a, b) => b.remaining_kzt - a.remaining_kzt).slice(0, 2)) {
      out.push({
        id: `backlog:${r.rep_id}`, kind: 'backlog', priority: 'high',
        title: `${r.rep_id} ${r.rep_name}: ${r.unmarked} постановок без отметки`,
        detail: `Невыполненная выгода ${fmt(r.remaining_kzt)} — выше среднего по выбранным ТП на ${pctTxt(r.remaining_kzt / (meanRemaining || 1) - 1)}.`,
        action: 'Разобрать маршрут с ТП: какие точки посетить на этой неделе.',
        impact_kzt: r.remaining_kzt, rep_id: r.rep_id, supervisor_id: r.supervisor_id,
      });
    }
  }

  // 3. Команды, отстающие от среднего (если есть что сравнивать)
  if (x.teams.length > 1 && totals.touched >= 5) {
    for (const t of x.teams.filter((t) => t.rep_count && (t.completion ?? 0) < x.avg.completion - 0.15)) {
      out.push({
        id: `lagging:${t.supervisor_id}`, kind: 'lagging', priority: 'medium',
        title: `${t.supervisor_id} отстаёт от среднего на ${Math.round((x.avg.completion - (t.completion ?? 0)) * 100)} п.п.`,
        detail: `Поставлено ${t.done} из ${t.new_count}; среднее по выбранным командам ${pctTxt(x.avg.completion)}.`,
        action: 'Обсудить с супервайзером команды причины и план на неделю.',
        impact_kzt: t.remaining_kzt, supervisor_id: t.supervisor_id,
      });
    }
  }

  // 4–5. Отказы по цене и месту
  for (const t of x.teams) {
    if (t.touched < 3) continue;
    if (t.rejected_price / t.touched >= 0.3) {
      out.push({
        id: `price:${t.supervisor_id}`, kind: 'price', priority: 'medium',
        title: `${t.supervisor_id}: ${pctTxt(t.rejected_price / t.touched)} отказов из-за цены`,
        detail: `Чаще всего: ${x.refusedSku('rejected_price', inTeam(t.supervisor_id)).join(', ') || '—'}.`,
        action: 'Проверить цены и промо-условия по этим SKU; предложить меньшую фасовку.',
        impact_kzt: 0, supervisor_id: t.supervisor_id,
      });
    }
    if (t.rejected_space / t.touched >= 0.3) {
      out.push({
        id: `space:${t.supervisor_id}`, kind: 'space', priority: 'medium',
        title: `${t.supervisor_id}: ${pctTxt(t.rejected_space / t.touched)} отказов — нет места`,
        detail: `Чаще всего: ${x.refusedSku('rejected_space', inTeam(t.supervisor_id)).join(', ') || '—'}.`,
        action: 'Предложить замену слабого SKU на полке или дополнительное оборудование.',
        impact_kzt: 0, supervisor_id: t.supervisor_id,
      });
    }
  }

  // 6. Переносы визитов
  for (const r of x.reps.filter((r) => r.revisit >= 3).sort((a, b) => b.revisit - a.revisit).slice(0, 2)) {
    const revisitKzt = (x.rowsOfRep.get(r.rep_id) ?? []).length ? r.remaining_kzt : 0;
    out.push({
      id: `revisit:${r.rep_id}`, kind: 'revisit', priority: 'medium',
      title: `${r.rep_id} ${r.rep_name}: ${r.revisit} переносов визита`,
      detail: 'Перенесённые постановки остаются в приоритетах, пока не будет новой отметки.',
      action: 'Назначить даты повторных визитов.',
      impact_kzt: revisitKzt, rep_id: r.rep_id, supervisor_id: r.supervisor_id,
    });
  }

  // 7. Рискованные постановки с большой выгодой
  const risky = x.riskItems.filter((r) => r.prob_pass_min_pack != null).slice(0, 3);
  if (risky.length) {
    out.push({
      id: 'risk', kind: 'risk', priority: 'low',
      title: 'Проверить min_pack перед постановкой',
      detail: risky.map((r) => `${r.outlet_id} · ${r.sku_name} (${pctTxt(Number(r.prob_pass_min_pack))})`).join('; '),
      action: 'У этих постановок самая низкая вероятность продать минимальную партию — уточнить объём заказа.',
      impact_kzt: 0, rep_id: risky[0].rep_id, outlet_id: risky[0].outlet_id, supervisor_id: risky[0].supervisor_id,
    });
  }

  // 8. Стоп-лист выше среднего
  for (const t of x.teams.filter((t) => x.teams.length > 1 && t.rep_count && t.per_rep.stop_count > x.avg.stop_per_rep * 1.25)) {
    out.push({
      id: `stoplist:${t.supervisor_id}`, kind: 'stoplist', priority: 'low',
      title: `${t.supervisor_id}: стоп-лист больше среднего на ${pctTxt(t.per_rep.stop_count / (x.avg.stop_per_rep || 1) - 1)}`,
      detail: `${t.stop_count} пар «не предлагать» — ${t.per_rep.stop_count} на ТП против ${round(x.avg.stop_per_rep, 1)} в среднем.`,
      action: 'Не возить эти товары в точки; проверить остатки и возвраты.',
      impact_kzt: 0, supervisor_id: t.supervisor_id,
    });
  }

  const rank = { high: 0, medium: 1, low: 2 } as const;
  return out.sort((a, b) => rank[a.priority] - rank[b.priority] || b.impact_kzt - a.impact_kzt).slice(0, 8)
    .map((r) => ({ ...r, impact_kzt: round(r.impact_kzt) }));
}
