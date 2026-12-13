// Рабочее место metrix: сводка выбранных групп (объединённые группы), сравнение команд, рекомендации,
// графики, доступ (пользователи, группы, заявки). Все данные — только через сервер /api/analytics/*:
// в браузере нет ключей Supabase, права проверяет сервер на каждом запросе.

const $ = (s) => document.querySelector(s);

// ------------------------------------------------------------------ DOM-помощник (данные — только textContent)
function h(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(n.style, v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return n;
}

// ------------------------------------------------------------------ форматирование
const nf = new Intl.NumberFormat('ru-RU');
const money = (v) => (v == null ? '—' : `${nf.format(Math.round(Number(v) || 0))} ₸`);
const num = (v, d = 0) => (v == null ? '—' : Number(v).toLocaleString('ru-RU', { maximumFractionDigits: d }));
const pct = (v) => (v == null ? '—' : `${Math.round(Number(v) * 100)}%`);
const times = (v) => (v == null ? '—' : `${Number(v).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}×`);
const signed = (v, unit) => (v == null ? '' : `${v > 0 ? '+' : ''}${Number(v).toLocaleString('ru-RU', { maximumFractionDigits: 1 })}${unit}`);
const when = (iso) => (iso ? new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
const STATUS = { placed: 'Поставил', rejected_space: 'Нет места', rejected_price: 'Цена', revisit: 'Перенос визита' };
const statusTag = (s) => h('span', { class: `tag ${s === 'placed' ? 'tag-good' : s === 'revisit' ? 'tag-warn' : s ? 'tag-bad' : ''}`, text: STATUS[s] || 'Без отметки' });
const groupLabel = (g) => (g.supervisor_name && g.supervisor_name !== g.supervisor_id ? `${g.supervisor_id} · ${g.supervisor_name}` : g.supervisor_id);
const PRIO = { high: 'Высокий', medium: 'Средний', low: 'Низкий' };
const KIND = { access: 'Доступ к группам', create: 'Новая группа', transfer: 'Перевод ТП' };
const REQ_STATUS = { pending: 'На рассмотрении', approved: 'Одобрена', rejected: 'Отклонена', review: 'Нужна ручная проверка' };

// ------------------------------------------------------------------ API
async function api(path, body) {
  const res = await fetch(`/api/analytics${path}`, {
    method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Requested-With': 'metrix-web' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error ?? `Ошибка ${res.status}`), { status: res.status });
  return data;
}

// ------------------------------------------------------------------ состояние
const S = { user: null, data: null, screen: 'overview', version: 0, busy: false, pending: 0, repQuery: '' };
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(`metrix:${S.user?.role}:${S.user?.login}:${k}`) ?? 'null'); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(`metrix:${S.user?.role}:${S.user?.login}:${k}`, JSON.stringify(v)); } catch { /* приватный режим */ } },
};
const isAdmin = () => S.user?.role === 'admin';

let toastTimer;
function toast(text, isError) {
  const t = $('#toast');
  t.textContent = text; t.classList.toggle('is-error', !!isError); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 6000 : 3000);
}
function handle(e) {
  if (e.status === 401) { reset(); $('#login-error').textContent = e.message; return; }
  toast(e.message, true);
}

// ------------------------------------------------------------------ вход и выход
function reset() {
  S.user = null; S.data = null; S.version++;
  $('#app').hidden = true; $('#login-panel').hidden = false;
  $('#identity').textContent = ''; $('#logout').hidden = true; $('#password-btn').hidden = true;
  $('#screen').replaceChildren(); fill($('#groups'), );
  if ($('#details').open) $('#details').close();
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.submitter; btn.disabled = true; $('#login-error').textContent = '';
  try { await api('/login', Object.fromEntries(new FormData(e.target))); e.target.reset(); await start(); }
  catch (err) { $('#login-error').textContent = err.message; }
  finally { btn.disabled = false; }
});
$('#logout').addEventListener('click', async () => { try { await api('/logout', {}); } catch { /* сессия уже закрыта */ } reset(); });
$('#password-btn').addEventListener('click', () => { $('#password-error').textContent = ''; $('#password-dialog').showModal(); });
$('#password-cancel').addEventListener('click', () => $('#password-dialog').close());
$('#password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/password', Object.fromEntries(new FormData(e.target)));
    e.target.reset(); $('#password-dialog').close(); reset();
    $('#login-error').textContent = 'Пароль изменён. Войдите с новым паролем.';
  } catch (err) { $('#password-error').textContent = err.message; }
});

// ------------------------------------------------------------------ запуск
const SCREENS = [
  ['overview', 'Сводка'], ['teams', 'Сравнение команд'], ['reps', 'Торговые представители'], ['priorities', 'Приоритеты'],
  ['events', 'Отметки'], ['model', 'Анализ модели'], ['access', 'Доступ'], ['ai', 'Metrix AI'],
];
function renderNav() {
  fill($('#nav'), ...SCREENS.map(([id, label]) => h('button', {
    class: `nav-btn${S.screen === id ? ' is-active' : ''}`, type: 'button', 'aria-current': S.screen === id ? 'page' : null,
    onclick: () => { S.screen = id; store.set('screen', id); renderNav(); renderScreen(); window.scrollTo({ top: 0 }); },
  }, label, id === 'access' && S.pending ? h('span', { class: 'nav-badge', text: String(S.pending) }) : null)));
}

async function start() {
  try { S.user = await api('/me'); } catch (e) { reset(); if (e.status !== 401) $('#login-error').textContent = e.message; return; }
  const u = S.user;
  $('#login-panel').hidden = true; $('#app').hidden = false; $('#logout').hidden = false;
  $('#password-btn').hidden = !u.can_change_password;
  $('#identity').textContent = `${u.display_name || u.login} · ${isAdmin() ? 'администратор' : 'супервайзер'}`;
  S.screen = store.get('screen') ?? (new URL(location.href).searchParams.get('screen') || 'overview');
  if (!SCREENS.some(([id]) => id === S.screen)) S.screen = 'overview';

  // группы: несколько выбранных = объединённые группы
  const saved = store.get('selection');
  const asked = new URL(location.href).searchParams.get('sv');
  const ids = u.groups.map((g) => g.supervisor_id);
  const initial = asked && ids.includes(asked) ? [asked] : Array.isArray(saved?.groups) && saved.groups.some((g) => ids.includes(g)) ? saved.groups.filter((g) => ids.includes(g)) : ids;
  renderGroups(initial);
  $('#sku-group').replaceChildren(new Option('Все товары', ''), ...u.sku_groups.map((g) => new Option(g, g)));
  if (u.sku_groups.includes(saved?.sku_group)) $('#sku-group').value = saved.sku_group;
  renderNav();
  await loadPending();
  await refresh();
}

function renderGroups(selected) {
  const u = S.user;
  $('#groups-hint').textContent = u.groups.length > 1 ? '· отметьте несколько, чтобы смотреть их вместе' : '';
  if (!u.groups.length) {
    fill($('#groups'), h('span', { class: 'muted small', text: 'Вам не назначено ни одной группы. Запросите доступ в разделе «Доступ».' }));
    return;
  }
  const chips = u.groups.map((g) => {
    const input = h('input', { type: 'checkbox', value: g.supervisor_id, checked: selected.includes(g.supervisor_id) ? true : null });
    const chip = h('label', { class: `chip${selected.includes(g.supervisor_id) ? ' is-on' : ''}` }, input,
      g.supervisor_name && g.supervisor_name !== g.supervisor_id ? `${g.supervisor_id} · ${g.supervisor_name}` : g.supervisor_id);
    input.addEventListener('change', () => { chip.classList.toggle('is-on', input.checked); refresh(); });
    return chip;
  });
  const all = h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onclick: () => {
    const on = !chips.every((c) => c.querySelector('input').checked);
    chips.forEach((c) => { c.querySelector('input').checked = on; c.classList.toggle('is-on', on); });
    refresh();
  } }, 'Все / ни одной');
  fill($('#groups'), ...chips, u.groups.length > 1 ? all : null);
}
const selectedGroups = () => [...$('#groups').querySelectorAll('input:checked')].map((x) => x.value);
$('#sku-group').addEventListener('change', () => refresh());
$('#refresh').addEventListener('click', () => refresh());

async function refresh() {
  if (!S.user) return;
  const token = ++S.version;
  const groups = selectedGroups();
  const sku_group = $('#sku-group').value;
  store.set('selection', { groups, sku_group });
  const st = $('#status');
  st.classList.remove('is-error');
  if (!groups.length) {
    S.data = null; st.textContent = S.user.groups.length ? 'Выберите хотя бы одну группу.' : '';
    renderScreen(); return;
  }
  S.busy = true; st.textContent = 'Загрузка…';
  try {
    const d = await api('/summary', { supervisor_ids: groups, sku_group });
    if (token !== S.version) return;
    S.data = d;
    st.textContent = `${groups.length > 1 ? `Объединено групп: ${groups.length}` : `Группа ${groups[0]}`} · ${d.reps.length} ТП · ${sku_group || 'все товары'} · обновлено ${new Date().toLocaleTimeString('ru-RU')}`;
    renderScreen();
  } catch (e) {
    if (token !== S.version) return;
    if (e.status === 401) return handle(e);
    st.textContent = e.message; st.classList.add('is-error');
    if (e.status === 403) { await start(); }
  } finally { if (token === S.version) S.busy = false; }
}

// ------------------------------------------------------------------ графики
/** Горизонтальные полосы: [{label, value, text, tone?, onclick?}], avg — вертикальная отметка среднего. */
function bars(rows, opts = {}) {
  const max = opts.max ?? Math.max(1e-9, ...rows.map((r) => Math.abs(r.value || 0)), opts.avg ?? 0);
  return h('div', { class: 'bars' }, rows.map((r) => {
    const fill = h('span', { class: `bar-fill${r.tone ? ' tone-' + r.tone : ''}` });
    requestAnimationFrame(() => { fill.style.width = `${Math.max(0, Math.min(100, ((r.value || 0) / max) * 100))}%`; });
    const avg = opts.avg != null ? h('span', { class: 'bar-avg', title: opts.avgLabel || 'Среднее' }) : null;
    if (avg) avg.style.left = `${Math.min(100, (opts.avg / max) * 100)}%`;
    return h('div', { class: 'bar-row' },
      h('span', { class: 'bar-label', title: r.title || r.label }, r.onclick ? h('button', { class: 'link', type: 'button', onclick: r.onclick, text: r.label }) : r.label),
      h('span', { class: 'bar-track' }, fill, avg),
      h('span', { class: 'bar-value', text: r.text }));
  }));
}
function legend(items) {
  return h('div', { class: 'chart-legend' }, items.map(([cls, label]) => h('span', null, h('i', { class: cls }), label)));
}
/** Полоса из частей (статусы отметок) */
function stack(rows) {
  const keys = ['placed', 'rejected_space', 'rejected_price', 'revisit', 'unmarked'];
  return h('div', { class: 'bars' }, rows.map((r) => {
    const total = keys.reduce((a, k) => a + (r[k] || 0), 0) || 1;
    const track = h('div', { class: 'stack-track', role: 'img', 'aria-label': keys.map((k) => `${STATUS[k] || 'без отметки'}: ${r[k] || 0}`).join(', ') });
    for (const k of keys) { if (!r[k]) continue; const s = h('span', { class: `seg-${k}`, title: `${STATUS[k] || 'Без отметки'}: ${r[k]}` }); s.style.width = `${(r[k] / total) * 100}%`; track.append(s); }
    return h('div', { class: 'bar-row' }, h('span', { class: 'bar-label', text: r.label }), track,
      h('span', { class: 'bar-value', text: `${r.placed || 0} из ${total}` }));
  }));
}
const statusLegend = () => legend([['seg-placed', 'Поставил'], ['seg-rejected_space', 'Нет места'], ['seg-rejected_price', 'Цена'], ['seg-revisit', 'Перенос'], ['seg-unmarked', 'Без отметки']]);

function panel(title, sub, ...body) {
  return h('section', { class: 'card panel' }, h('div', { class: 'panel-head' }, h('div', null, h('h2', { text: title }), sub ? h('p', { class: 'muted small', text: sub }) : null)), body);
}
function table(headers, rows, cols, opts = {}) {
  const body = h('tbody');
  if (!rows.length) body.append(h('tr', null, h('td', { colspan: String(headers.length), class: 'empty', text: opts.empty || 'Нет данных' })));
  for (const r of rows) body.append(h('tr', { class: r.__total ? 'total' : null }, cols.map((c, i) => {
    const v = c(r);
    return h('td', { class: headers[i].num ? 'num' : null }, v instanceof Node ? v : (v ?? '—'));
  })));
  return h('div', { class: 'table-wrap' }, h('table', null,
    h('thead', null, h('tr', null, headers.map((x) => h('th', { class: x.num ? 'num' : null, text: x.label || x })))), body));
}
/** replaceChildren без null/false (иначе в странице появляется текст «null») */
const fill = (el, ...nodes) => el.replaceChildren(...nodes.flat(Infinity).filter((x) => x != null && x !== false));
const N = (label) => ({ label, num: true });
const repLink = (id, text) => h('button', { class: 'link', type: 'button', onclick: () => openRep(id), text: text || id });
const outletLink = (id) => h('button', { class: 'link', type: 'button', onclick: () => openOutlet(id), text: id });

// ------------------------------------------------------------------ экраны
function renderScreen() {
  const screen = $('#screen');
  if (S.screen === 'access') return renderAccess(screen);
  if (S.screen === 'ai') return renderAi(screen);
  if (!S.data) {
    fill(screen, h('div', { class: 'card empty', text: S.user?.groups.length ? 'Выберите группы, чтобы увидеть данные.' : 'Нет назначенных групп. Запросите доступ в разделе «Доступ».' }));
    return;
  }
  ({ overview: renderOverview, teams: renderTeams, reps: renderReps, priorities: renderPriorities, events: renderEvents, model: renderModel }[S.screen] || renderOverview)(screen);
}

function kpis(t) {
  const items = [
    ['Текущие отгрузки', money(t.current_kzt), `${num(t.current_units)} шт · ${num(t.current_kg)} кг в месяц`],
    ['Потенциал новых', money(t.potential_kzt), `${t.new_count} постановок · прогноз в месяц`],
    ['Выгода (с учётом риска)', money(t.expected_kzt), `не выполнено: ${money(t.remaining_kzt)}`],
    ['Выполнено через Telegram', `${t.done} / ${t.new_count}`, `${pct(t.completion)} · без отметки ${t.unmarked}`],
    ['Не предлагать', `${num(t.stop_count)} пар`, 'по актуальному плану'],
  ];
  return h('dl', { class: 'kpis' }, items.map(([a, b, c]) => h('div', { class: 'card kpi' }, h('dt', { text: a }), h('dd', { text: b }), h('p', { class: 'kpi-note', text: c }))));
}

function recCards(list) {
  if (!list.length) return h('p', { class: 'empty', text: 'Для выбранных групп особых действий не требуется.' });
  return h('div', { class: 'recs' }, list.map((r) => h('article', { class: 'rec' },
    h('span', { class: `rec-prio prio-${r.priority}`, text: PRIO[r.priority] }),
    h('div', null,
      h('h3', { text: r.title }),
      h('p', { class: 'detail', text: r.detail }),
      h('p', { class: 'action', text: `Что сделать: ${r.action}` }),
      (r.rep_id || r.outlet_id) ? h('div', { class: 'rec-links' }, r.rep_id ? repLink(r.rep_id, `План ${r.rep_id}`) : null, r.outlet_id ? h('button', { class: 'link', type: 'button', onclick: () => openOutlet(r.outlet_id), text: `Точка ${r.outlet_id}` }) : null) : null),
    h('div', { class: 'impact' }, r.impact_kzt ? money(r.impact_kzt) : '—', h('small', { text: r.impact_kzt ? 'выгода в месяц' : 'эффект не оценён' })))));
}

function renderOverview(screen) {
  const d = S.data;
  const teamBars = bars(d.teams.map((t) => ({ label: t.supervisor_id, title: t.supervisor_name, value: t.completion ?? 0, text: `${t.done}/${t.new_count} · ${pct(t.completion)}` })),
    { max: Math.max(0.05, ...d.teams.map((t) => t.completion ?? 0)), avg: d.teams.length > 1 ? d.average.completion : null, avgLabel: 'Среднее по выбранным' });
  fill(screen,
    kpis(d.totals),
    panel('Приоритетные рекомендации', 'Что сделать в первую очередь: отсортировано по важности и выгоде. Выгода — прогноз модели, не гарантированная выручка.', recCards(d.recommendations)),
    h('div', { class: 'grid-2' },
      panel('Выполнение по командам', d.teams.length > 1 ? 'Доля поставленных новинок; чёрная отметка — среднее по выбранным' : 'Доля поставленных новинок',
        d.teams.length > 1 ? legend([['', 'Поставлено'], ['avg', 'Среднее']]) : null, teamBars),
      panel('Результаты визитов', 'Последняя отметка по каждой новой постановке', statusLegend(),
        stack(d.refusals.by_team.map((t) => ({ label: t.supervisor_id, ...t }))))),
  );
}

function renderTeams(screen) {
  const d = S.data;
  const cmp = new Map(d.comparison.map((c) => [c.supervisor_id, c]));
  const delta = (v, unit, goodHigh = true) => (v == null || d.teams.length < 2 ? null
    : h('span', { class: `delta ${v === 0 ? 'muted' : (v > 0) === goodHigh ? 'pos' : 'neg'}`, text: `${signed(v, unit)} к среднему` }));
  const rows = d.teams.map((t) => ({ ...t, c: cmp.get(t.supervisor_id) }));
  if (d.teams.length > 1) rows.push({ __total: true, supervisor_id: 'Итого по выбранным', supervisor_name: '', rep_count: d.reps.length, outlet_count: d.teams.reduce((a, t) => a + t.outlet_count, 0), ...d.totals, per_rep: { expected_kzt: d.totals.expected_kzt / (d.reps.length || 1) }, stop_count: d.totals.stop_count });
  const perRep = (k) => d.teams.map((t) => ({ label: t.supervisor_id, title: t.supervisor_name, value: t.per_rep[k], text: money(t.per_rep[k]) }));
  const avgOf = (k) => (d.teams.length > 1 ? d.teams.reduce((a, t) => a + t.per_rep[k], 0) / d.teams.length : null);
  fill(screen,
    panel('Сравнение команд', d.teams.length > 1
      ? 'Показатели на одного ТП — команды разного размера сравнимы. Зелёным — лучше среднего по выбранным группам, красным — хуже.'
      : 'Выберите несколько групп вверху, чтобы сравнить их со средним.',
    table(['Группа', N('ТП'), N('Точек'), N('Текущие, ₸/мес'), N('Выгода на ТП'), N('Выполнено'), N('Отказы'), N('Стоп-лист')], rows, [
      (r) => (r.__total ? r.supervisor_id : h('span', null, h('b', { text: r.supervisor_id }), r.supervisor_name !== r.supervisor_id ? h('span', { class: 'muted small', text: ` ${r.supervisor_name}` }) : null)),
      (r) => r.rep_count, (r) => num(r.outlet_count), (r) => money(r.current_kzt),
      (r) => h('span', null, money(r.per_rep.expected_kzt), r.c ? delta(r.c.expected_per_rep_pct, '%') : null),
      (r) => h('span', null, `${r.done}/${r.new_count} · ${pct(r.completion)}`, r.c ? delta(r.c.completion_pp, ' п.п.') : null),
      (r) => h('span', null, r.refusal_rate == null ? '—' : pct(r.refusal_rate), r.c ? delta(r.c.refusal_pp, ' п.п.', false) : null),
      (r) => h('span', null, num(r.stop_count), r.c ? delta(r.c.stop_per_rep_pct, '%', false) : null),
    ])),
    h('div', { class: 'grid-2' },
      panel('Выгода новых постановок на одного ТП', 'Сколько прогнозной выгоды приходится на представителя', d.teams.length > 1 ? legend([['', 'Команда'], ['avg', 'Среднее']]) : null,
        bars(perRep('expected_kzt'), { avg: avgOf('expected_kzt') })),
      panel('Невыполненная выгода на одного ТП', 'Постановки без отметки, с переносом или отказом', bars(perRep('remaining_kzt').map((x) => ({ ...x, tone: 'muted' })), { avg: avgOf('remaining_kzt') })),
      panel('Текущие отгрузки на одного ТП', 'Прогноз ₸ в месяц по уже продаваемому ассортименту', bars(perRep('current_kzt'), { avg: avgOf('current_kzt') })),
      panel('Стоп-лист на одного ТП', 'Пары «не предлагать»: меньше — лучше', bars(d.teams.map((t) => ({ label: t.supervisor_id, value: t.per_rep.stop_count, text: num(t.per_rep.stop_count, 1), tone: 'bad' })), { avg: avgOf('stop_count') })),
    ),
  );
}

function renderReps(screen) {
  const d = S.data;
  const input = h('input', { class: 'input search', type: 'search', placeholder: 'Код, имя или группа', value: S.repQuery || null, 'aria-label': 'Поиск ТП' });
  const box = h('div');
  const draw = () => {
    const q = (S.repQuery = input.value.trim().toLowerCase());
    const list = d.reps.filter((r) => `${r.rep_id} ${r.rep_name} ${r.supervisor_id}`.toLowerCase().includes(q));
    box.replaceChildren(table(['ТП', 'Группа', N('Точек'), N('Выгода'), N('Не выполнено'), N('Выполнено'), N('Без отметки'), N('Переносы'), N('Отказы')], list, [
      (r) => repLink(r.rep_id, `${r.rep_id} · ${r.rep_name}`), (r) => r.supervisor_id, (r) => num(r.outlet_count), (r) => money(r.expected_kzt),
      (r) => money(r.remaining_kzt), (r) => `${r.done}/${r.new_count} · ${pct(r.completion)}`, (r) => r.unmarked, (r) => r.revisit, (r) => r.rejected,
    ], { empty: 'Никого не найдено' }));
  };
  input.addEventListener('input', draw);
  const top = [...d.reps].sort((a, b) => b.remaining_kzt - a.remaining_kzt).slice(0, 12);
  const avgRemaining = d.reps.length ? d.reps.reduce((a, r) => a + r.remaining_kzt, 0) / d.reps.length : null;
  fill(screen,
    panel('Где больше всего невыполненной выгоды', 'Топ-12 ТП: с кем разобрать маршрут в первую очередь. Чёрная отметка — среднее по выбранным ТП.',
      bars(top.map((r) => ({ label: `${r.rep_id} · ${r.rep_name}`, value: r.remaining_kzt, text: money(r.remaining_kzt), onclick: () => openRep(r.rep_id) })), { avg: avgRemaining })),
    panel('Торговые представители', 'Рейтинг — по доле выполненных постановок, при равенстве по выгоде. Нажмите на ТП, чтобы открыть план.', h('div', { class: 'panel-head' }, input), box),
  );
  draw();
}

function renderPriorities(screen) {
  const d = S.data;
  fill(screen,
    panel('Визиты с наибольшей отдачей', 'Точки, где один визит закрывает несколько постановок', table(['Точка', 'ТП', 'Группа', N('Постановок'), N('Выгода'), 'Товары'], d.bundles, [
      (b) => outletLink(b.outlet_id), (b) => repLink(b.rep_id), (b) => b.supervisor_id, (b) => b.items, (b) => money(b.expected_kzt), (b) => b.skus.join(', '),
    ], { empty: 'Нет точек с несколькими невыполненными постановками' })),
    panel('Приоритетные постановки', 'До 30 рекомендаций без отметки или с переносом визита, по выгоде. Отказы повторно не предлагаются.', table(['ТП', 'Точка', 'Товар', N('Шт/мес'), N('Выгода'), N('Продаст min_pack'), 'Статус'], d.priorities, [
      (x) => repLink(x.rep_id), (x) => outletLink(x.outlet_id), (x) => x.sku_name, (x) => num(x.units, 1), (x) => money(x.expected_value_kzt), (x) => pct(x.prob_pass_min_pack), (x) => statusTag(x.status),
    ])),
    panel('Постановки с повышенным риском', 'Наименьшая вероятность продать минимальную партию. Это относительный риск, а не гарантированный отказ.', table(['ТП', 'Точка', 'Товар', N('Продаст min_pack'), N('Выгода'), 'Статус'], d.risk_items, [
      (x) => repLink(x.rep_id), (x) => outletLink(x.outlet_id), (x) => x.sku_name, (x) => pct(x.prob_pass_min_pack), (x) => money(x.expected_value_kzt), (x) => statusTag(x.status),
    ])),
  );
}

function renderEvents(screen) {
  const d = S.data;
  const r = d.refusals;
  const refused = r.rejected_space + r.rejected_price + r.revisit;
  fill(screen,
    h('div', { class: 'grid-2' },
      panel('Результаты визитов', 'По всем выбранным группам', statusLegend(), stack([{ label: 'Все группы', ...r }, ...r.by_team.map((t) => ({ label: t.supervisor_id, ...t }))])),
      panel('Причины отказов и переносов', refused ? `Всего ${refused}` : 'Отказов пока нет', bars([
        { label: 'Нет места', value: r.rejected_space, text: String(r.rejected_space), tone: 'bad' },
        { label: 'Цена', value: r.rejected_price, text: String(r.rejected_price), tone: 'bad' },
        { label: 'Перенос визита', value: r.revisit, text: String(r.revisit), tone: 'muted' },
      ], { max: Math.max(1, refused) }))),
    panel('Последние отметки', 'Последний статус каждой пары; список обновляется раз в минуту', table(['Время', 'ТП', 'Точка', 'Товар', 'Статус'], d.events, [
      (e) => when(e.created_at), (e) => repLink(e.rep_id, `${e.rep_id} · ${e.rep_name}`), (e) => outletLink(e.outlet_id), (e) => e.sku_name, (e) => statusTag(e.status),
    ], { empty: 'Отметок пока нет: они появятся, когда ТП отметят результат в Telegram.' })),
  );
}

function renderModel(screen) {
  const m = S.data.model;
  const base = new Map((m.baseline?.by_group ?? []).map((b) => [b.sku_group, b]));
  const max = Math.max(1, ...m.by_group.flatMap((g) => [g.fold_error || 0, base.get(g.sku_group)?.fold_error || 0]));
  const groupsChart = h('div', { class: 'bars' }, m.by_group.map((g) => {
    const b = base.get(g.sku_group);
    const mk = (v, tone) => { const f = h('span', { class: `bar-fill${tone ? ' tone-' + tone : ''}` }); requestAnimationFrame(() => { f.style.width = `${((v || 0) / max) * 100}%`; }); return h('span', { class: 'bar-track' }, f); };
    return h('div', { class: 'bar-row' }, h('span', { class: 'bar-label', text: g.sku_group }),
      h('div', { class: 'pair' }, b ? mk(b.fold_error, 'muted') : null, mk(g.fold_error)),
      h('span', { class: 'bar-value' }, b ? h('span', { class: 'muted', text: `${times(b.fold_error)} → ` }) : null, times(g.fold_error)));
  }));
  const season = Object.entries(m.seasonality || {}).sort((a, b) => a[1] - b[1]);
  fill(screen,
    h('dl', { class: 'kpis' },
      h('div', { class: 'card kpi' }, h('dt', { text: 'Ошибка модели' }), h('dd', { text: times(m.fold_error) }), h('p', { class: 'kpi-note', text: m.baseline ? `базовое решение ${times(m.baseline.overall?.fold_error)}` : 'базового решения нет в отчёте' })),
      h('div', { class: 'card kpi' }, h('dt', { text: 'WAPE модели' }), h('dd', { text: pct(m.wape) }), h('p', { class: 'kpi-note', text: m.baseline ? `базовое ${pct(m.baseline.overall?.wape)}` : 'чем меньше, тем лучше' })),
      h('div', { class: 'card kpi' }, h('dt', { text: 'Улучшение к базе' }), h('dd', { text: m.baseline?.overall?.fold_error ? `−${Math.round((1 - m.fold_error / m.baseline.overall.fold_error) * 100)}%` : '—' }), h('p', { class: 'kpi-note', text: 'по ошибке в разах' })),
      h('div', { class: 'card kpi' }, h('dt', { text: 'Устойчивость категорий' }), h('dd', { text: pct(m.category_stability?.same_category_share) }), h('p', { class: 'kpi-note', text: 'не изменились за 30 дней' })),
      h('div', { class: 'card kpi' }, h('dt', { text: 'Отчёт' }), h('dd', { class: 'small', text: m.engine || '—' }), h('p', { class: 'kpi-note', text: m.generated_at ? new Date(m.generated_at).toLocaleString('ru-RU') : '' }))),
    m.baseline_source === 'local_file' ? h('p', { class: 'note', text: 'В базе устаревший отчёт модели: базовое решение взято из ml/export_web.json. Выполните в backend: npm run seed:report — обновится только отчёт.' }) : null,
    h('div', { class: 'grid-2' },
      panel('Ошибка по товарным группам', 'Ошибка в разах (fold error): серая полоса — базовое решение, синяя — наша модель. Чем короче, тем лучше.',
        legend([['tone-muted', 'Базовое решение'], ['', 'Модель']]), groupsChart),
      panel('Зимняя сезонность', 'Коэффициент к обычному месяцу, январь–февраль', bars(season.map(([g, v]) => ({ label: g, value: v, text: num(v, 3) })), { max: 1 }))),
    panel('Самые большие промахи', 'Пары точка × товар с наибольшей ошибкой на проверке', table(['Точка', 'Товар', 'Тип точки', N('Прогноз, шт'), N('Факт, шт'), N('Ошибка'), 'Направление'], m.top_errors, [
      (e) => e.outlet_id, (e) => e.sku_name, (e) => e.outlet_type, (e) => num(e.predicted_units, 1), (e) => num(e.actual_units, 1), (e) => times(e.fold_error), (e) => (e.direction === 'over' ? 'Перепрогноз' : 'Недопрогноз'),
    ])),
    h('p', { class: 'muted small', text: 'Метрики — из сохранённого отчёта ML и не зависят от выбранных групп. Прогноз не гарантирует продажи с полки.' }),
  );
}

// ------------------------------------------------------------------ AI
function renderAi(screen) {
  const ready = S.user.ai_configured;
  const q = h('textarea', { class: 'input', rows: '3', maxlength: '1000', placeholder: 'Например: сравни выбранные группы и предложи три действия', 'aria-label': 'Вопрос' });
  const out = h('pre', { class: 'ai-answer', 'aria-live': 'polite' });
  const btn = h('button', { class: 'btn btn-primary', type: 'submit', disabled: ready ? null : true }, 'Спросить');
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    if (!S.data) return toast('Сначала выберите группы.', true);
    btn.disabled = true; out.textContent = 'Анализирую выбранные группы…';
    try { const r = await api('/ask', { supervisor_ids: S.data.groups, sku_group: S.data.sku_group, question: q.value }); out.textContent = `${r.answer}\n\nМодель: ${r.model}`; }
    catch (err) { out.textContent = ''; handle(err); }
    finally { btn.disabled = !ready; }
  } }, q, h('div', { class: 'row-actions' }, btn));
  fill(screen, panel('Metrix AI', 'AI получает только агрегаты выбранных групп и коды — без имён и заметок. Ответ рекомендательный: числа сверяйте со сводкой.',
    ready ? null : h('p', { class: 'note', text: 'AI не настроен: добавьте AI_API_KEY и AI_MODEL в backend/.env и перезапустите сервер.' }),
    h('div', { class: 'chips' }, ['Какая команда требует внимания?', 'Какие визиты дадут больше всего выгоды?', 'Где модель ошибается сильнее?'].map((t) =>
      h('button', { class: 'chip', type: 'button', onclick: () => { q.value = t; q.focus(); } }, t))),
    h('div', { style: { marginTop: '12px' } }, form), out));
}

// ------------------------------------------------------------------ доступ: заявки, пользователи, журнал
async function loadPending() {
  try {
    const list = await api('/requests');
    S.pending = isAdmin() ? list.filter((r) => r.status === 'pending').length : 0;
    renderNav();
    return list;
  } catch (e) { if (e.status === 401) handle(e); return []; }
}

function groupChecks(all, selected) {
  const box = h('div', { class: 'check-grid' }, all.map((g) => {
    const input = h('input', { type: 'checkbox', value: g.supervisor_id, checked: selected.includes(g.supervisor_id) ? true : null });
    const chip = h('label', { class: `chip${selected.includes(g.supervisor_id) ? ' is-on' : ''}` }, input,
      g.supervisor_name && g.supervisor_name !== g.supervisor_id ? `${g.supervisor_id} · ${g.supervisor_name}` : g.supervisor_id);
    input.addEventListener('change', () => chip.classList.toggle('is-on', input.checked));
    return chip;
  }));
  box.value = () => [...box.querySelectorAll('input:checked')].map((x) => x.value);
  return box;
}

function describe(r) {
  const p = r.payload || {};
  if (r.kind === 'access') return `${p.login}: ${(p.groups || []).join(' + ')}`;
  if (r.kind === 'create') return `${p.group_id} «${p.name}»${p.login ? ` → доступ для ${p.login}` : ''}`;
  return `${p.rep_id}: ${p.from} → ${p.to}`;
}

async function renderAccess(screen) {
  fill(screen, h('div', { class: 'card empty', text: 'Загрузка…' }));
  const [requests, users] = await Promise.all([loadPending(), isAdmin() ? api('/users').catch((e) => { handle(e); return null; }) : null]);
  if (S.screen !== 'access') return;
  const parts = [];
  if (isAdmin() && users?.storage?.warning) parts.push(h('p', { class: 'note', text: users.storage.warning }));
  if (isAdmin() && users) {
    parts.push(usersPanel(users));
    parts.push(requestList(requests));
    parts.push(requestForm());
    parts.push(await auditPanel());
  } else {
    parts.push(requestForm());
    parts.push(requestList(requests));
    parts.push(panel('Мои группы', 'Группы, данные которых вы видите. Несколько групп показываются вместе (объединённые группы).',
      h('div', { class: 'chips' }, S.user.groups.length ? S.user.groups.map((g) => h('span', { class: 'chip chip-static', text: groupLabel(g) })) : h('span', { class: 'muted', text: 'Пока нет — запросите доступ выше.' })),
      h('p', { class: 'muted small', style: { marginTop: '10px' }, text: S.user.telegram_linked ? 'Telegram привязан: в мини-приложении вам доступны эти же группы.' : 'Чтобы работать в мини-приложении Telegram, попросите администратора привязать ваш Telegram ID.' })));
  }
  fill(screen, ...parts);
}

function requestForm() {
  const kind = h('select', { class: 'input', 'aria-label': 'Тип заявки' },
    h('option', { value: 'access', text: isAdmin() ? 'Доступ к группам для логина' : 'Доступ к группам (объединить с моими)' }),
    h('option', { value: 'create', text: 'Создать новую группу' }),
    h('option', { value: 'transfer', text: 'Перевести ТП в другую группу' }));
  const fields = h('div', { class: 'form-grid' });
  const reason = h('textarea', { class: 'input', maxlength: '1000', required: true, placeholder: 'Зачем это нужно' });
  let checks;
  const draw = () => {
    const k = kind.value;
    fields.replaceChildren();
    if (k === 'access') {
      if (isAdmin()) fields.append(h('label', { class: 'field' }, 'Логин', h('input', { name: 'login', required: true, maxlength: '40', placeholder: 'lead' })));
      // супервайзеру — только группы, которых у него ещё нет
      const mine = new Set(S.user.groups.map((g) => g.supervisor_id));
      const avail = isAdmin() ? S.user.all_groups : S.user.all_groups.filter((g) => !mine.has(g.supervisor_id));
      checks = groupChecks(avail, []);
      if (!avail.length) checks = Object.assign(h('p', { class: 'muted small', text: 'Вам уже доступны все группы.' }), { value: () => [] });
      fields.append(h('div', { class: 'field', style: { gridColumn: '1 / -1' } }, 'Группы', checks));
    } else if (k === 'create') {
      fields.append(h('label', { class: 'field' }, 'Код группы', h('input', { name: 'group_id', required: true, placeholder: 'SV6', maxlength: '5' })),
        h('label', { class: 'field' }, 'Название', h('input', { name: 'name', required: true, placeholder: 'Алматы — Центр', maxlength: '60' })));
    } else {
      fields.append(h('label', { class: 'field' }, 'Код ТП', h('input', { name: 'rep_id', required: true, placeholder: 'R05', maxlength: '3' })),
        h('label', { class: 'field' }, 'В группу', h('select', { name: 'to' }, S.user.all_groups.map((g) => h('option', { value: g.supervisor_id, text: groupLabel(g) })))));
    }
  };
  kind.addEventListener('change', draw); draw();
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    const btn = e.submitter; btn.disabled = true;
    const body = { kind: kind.value, reason: reason.value, ...Object.fromEntries(new FormData(form)) };
    if (kind.value === 'access') body.groups = checks.value();
    try { await api('/requests', body); toast('Заявка отправлена администратору.'); renderScreen(); }
    catch (err) { handle(err); }
    finally { btn.disabled = false; }
  } }, h('label', { class: 'field' }, 'Тип заявки', kind), fields, h('label', { class: 'field' }, 'Причина', reason),
  h('div', { class: 'row-actions' }, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Подать заявку')));
  form.style.display = 'grid'; form.style.gap = '12px';
  return panel('Новая заявка', isAdmin() ? 'Администратор может также менять доступ напрямую — в списке пользователей ниже.' : 'Заявку рассмотрит администратор. Доступ появится сразу после одобрения, без перезагрузки страницы.', form);
}

function requestList(list) {
  const items = list.map((r) => {
    const card = h('article', { class: 'request' },
      h('div', { class: 'request-head' }, h('b', { text: `${KIND[r.kind]} · ${describe(r)}` }),
        h('span', { class: `tag ${r.status === 'approved' ? 'tag-good' : r.status === 'rejected' ? 'tag-bad' : r.status === 'review' ? 'tag-warn' : 'tag-accent'}`, text: REQ_STATUS[r.status] })),
      h('p', { class: 'small muted', text: `${r.requested_by} · ${when(r.created_at)} · причина: ${r.reason}` }),
      r.decision_by ? h('p', { class: 'small', text: `Решение: ${r.decision_by} · ${when(r.decision_at)}${r.decision_comment ? ` · ${r.decision_comment}` : ''}` }) : null);
    if (isAdmin() && r.status === 'pending') {
      const comment = h('input', { class: 'input', maxlength: '1000', placeholder: 'Комментарий (необязательно)' });
      const needsPw = r.kind === 'access';
      const pw = needsPw ? h('input', { class: 'input', type: 'password', autocomplete: 'new-password', maxlength: '128', placeholder: 'Пароль, если логин новый (12+ символов)' }) : null;
      const go = async (decision, btn) => {
        btn.disabled = true;
        try {
          await api(`/requests/${r.id}/decision`, { decision, comment: comment.value, password: decision === 'approve' && pw?.value ? pw.value : undefined });
          toast(decision === 'approve' ? 'Заявка одобрена — доступ уже действует.' : 'Заявка отклонена.');
          if (pw) pw.value = '';
          await refreshUser(); renderScreen();
        } catch (err) { handle(err); btn.disabled = false; }
      };
      card.append(h('div', { class: 'form-grid' }, comment, pw,
        h('div', { class: 'row-actions' },
          h('button', { class: 'btn', type: 'button', onclick: (e) => go('reject', e.currentTarget) }, 'Отклонить'),
          h('button', { class: 'btn btn-primary', type: 'button', onclick: (e) => go('approve', e.currentTarget) }, 'Одобрить'))));
    }
    return card;
  });
  return panel('Заявки', isAdmin() ? 'Все заявки; новые — сверху' : 'Ваши заявки', items.length ? h('div', { class: 'recs' }, items) : h('p', { class: 'empty', text: 'Заявок пока нет.' }));
}

function usersPanel({ users, groups }) {
  const rows = users.map((u) => {
    const env = u.source === 'env';
    const actions = env ? h('span', { class: 'muted small', text: 'задан в .env' }) : h('div', { class: 'row-actions' },
      u.role === 'supervisor' ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => editGroups(u, groups) }, 'Группы') : null,
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => editUser(u) }, 'Изменить'),
      h('button', { class: `btn btn-sm ${u.status === 'active' ? 'btn-danger' : ''}`, type: 'button', disabled: u.login === S.user.login ? true : null, onclick: async () => {
        const next = u.status === 'active' ? 'disabled' : 'active';
        if (next === 'disabled' && !confirm(`Выключить ${u.login}? Все его сессии завершатся.`)) return;
        try { await api(`/users/${encodeURIComponent(u.login)}/status`, { status: next }); toast(next === 'disabled' ? `${u.login} выключен.` : `${u.login} включён.`); renderScreen(); } catch (e) { handle(e); }
      } }, u.status === 'active' ? 'Выключить' : 'Включить'));
    return { ...u, actions };
  });
  return panel('Пользователи и группы', 'Супервайзер видит только отмеченные группы; несколько групп = объединённые группы. Изменения действуют сразу — и на сайте, и в мини-приложении.',
    h('div', { class: 'row-actions', style: { justifyContent: 'flex-start', marginBottom: '12px' } },
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => createUser(groups) }, 'Добавить пользователя'),
      h('a', { class: 'btn', href: '/index.html?screen=supervisors' }, 'Состав групп, импорт CSV ↗')),
    table(['Логин', 'Роль', 'Группы', 'Telegram', 'Вход на сайт', 'Статус', ''], rows, [
      (u) => h('span', null, h('b', { text: u.login }), u.display_name ? h('span', { class: 'muted small', text: ` ${u.display_name}` }) : null),
      (u) => (u.role === 'admin' ? 'Администратор' : 'Супервайзер'),
      (u) => (u.role === 'admin' ? h('span', { class: 'muted', text: 'все' }) : u.groups.length ? h('div', { class: 'user-groups' }, u.groups.map((g) => h('span', { class: 'tag tag-accent', text: g }))) : h('span', { class: 'tag tag-warn', text: 'нет групп' })),
      (u) => (u.telegram_id ? String(u.telegram_id) : '—'),
      (u) => (u.has_password ? 'есть' : 'нет'),
      (u) => h('span', { class: `tag ${u.status === 'active' ? 'tag-good' : 'tag-bad'}`, text: u.status === 'active' ? 'активен' : 'выключен' }),
      (u) => u.actions,
    ]));
}

function openForm(title, body, onSubmit) {
  const d = $('#details');
  $('#detail-title').textContent = title;
  const err = h('p', { class: 'error', role: 'alert' });
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    const btn = e.submitter; btn.disabled = true; err.textContent = '';
    try { await onSubmit(new FormData(form)); d.close(); renderScreen(); } catch (x) { if (x.status === 401) { d.close(); handle(x); } else err.textContent = x.message; } finally { btn.disabled = false; }
  } }, body, err, h('div', { class: 'row-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => d.close() }, 'Отмена'), h('button', { class: 'btn btn-primary', type: 'submit' }, 'Сохранить')));
  fill($('#detail-body'), form);
  if (!d.open) d.showModal();
}

function createUser(groups) {
  const role = h('select', { name: 'role', class: 'input' }, h('option', { value: 'supervisor', text: 'Супервайзер' }), h('option', { value: 'admin', text: 'Администратор' }));
  const checks = groupChecks(groups, []);
  const gField = h('div', { class: 'field' }, 'Группы (можно несколько)', checks);
  role.addEventListener('change', () => { gField.hidden = role.value === 'admin'; });
  openForm('Новый пользователь', h('div', { class: 'form-grid' },
    h('label', { class: 'field' }, 'Логин', h('input', { name: 'login', required: true, maxlength: '40', placeholder: 'lead', autocomplete: 'off' })),
    h('label', { class: 'field' }, 'Имя (необязательно)', h('input', { name: 'display_name', maxlength: '80' })),
    h('label', { class: 'field' }, 'Роль', role),
    h('label', { class: 'field' }, 'Пароль для сайта (12+)', h('input', { name: 'password', type: 'password', minlength: '12', maxlength: '128', autocomplete: 'new-password' })),
    h('label', { class: 'field' }, 'Telegram ID (для мини-приложения)', h('input', { name: 'telegram_id', inputmode: 'numeric', placeholder: '123456789' })),
    h('div', { style: { gridColumn: '1 / -1' } }, gField),
    h('p', { class: 'muted small', style: { gridColumn: '1 / -1' }, text: 'Нужен пароль, Telegram ID или оба. Пароль передайте человеку лично; после входа он сможет сменить его сам.' })),
  async (f) => {
    await api('/users', { login: f.get('login'), display_name: f.get('display_name'), role: f.get('role'), password: f.get('password') || undefined, telegram_id: f.get('telegram_id') || null, groups: f.get('role') === 'admin' ? [] : checks.value() });
    toast('Пользователь добавлен.');
  });
}

function editGroups(u, groups) {
  const checks = groupChecks(groups, u.groups);
  openForm(`Группы: ${u.login}`, h('div', null, h('p', { class: 'muted small', style: { marginBottom: '10px' }, text: 'Отметьте группы, которые видит супервайзер. Несколько групп — объединённые группы. Снятая группа пропадёт у него сразу.' }), checks),
    async () => { await api(`/users/${encodeURIComponent(u.login)}/groups`, { groups: checks.value() }); toast('Группы сохранены.'); await refreshUser(); });
}

function editUser(u) {
  openForm(`Пользователь ${u.login}`, h('div', { class: 'form-grid' },
    h('label', { class: 'field' }, 'Имя', h('input', { name: 'display_name', maxlength: '80', value: u.display_name || null })),
    h('label', { class: 'field' }, 'Telegram ID', h('input', { name: 'telegram_id', inputmode: 'numeric', value: u.telegram_id ? String(u.telegram_id) : null, placeholder: 'пусто — отвязать' })),
    h('label', { class: 'field' }, 'Новый пароль (пусто — не менять)', h('input', { name: 'password', type: 'password', minlength: '12', maxlength: '128', autocomplete: 'new-password' })),
    h('p', { class: 'muted small', style: { gridColumn: '1 / -1' }, text: 'Смена пароля завершает все сессии пользователя.' })),
  async (f) => {
    const enc = encodeURIComponent(u.login);
    if ((f.get('display_name') || '') !== (u.display_name || '')) await api(`/users/${enc}/name`, { display_name: f.get('display_name') });
    if ((f.get('telegram_id') || '') !== (u.telegram_id ? String(u.telegram_id) : '')) await api(`/users/${enc}/telegram`, { telegram_id: f.get('telegram_id') || null });
    if (f.get('password')) await api(`/users/${enc}/password`, { password: f.get('password') });
    toast('Сохранено.');
  });
}

async function auditPanel() {
  let log = [];
  try { log = await api('/audit?limit=50'); } catch { /* журнал недоступен — не мешает работе */ }
  const ACTIONS = { 'account.create': 'создан пользователь', 'account.groups': 'изменены группы', 'account.disable': 'выключен', 'account.enable': 'включён', 'account.password.reset': 'сброшен пароль', 'account.password.self': 'сменил пароль', 'account.password.remove': 'вход на сайт выключен', 'account.telegram': 'изменён Telegram ID', 'account.name': 'изменено имя', 'request.create': 'подана заявка', 'request.approved': 'заявка одобрена', 'request.rejected': 'заявка отклонена' };
  return panel('Журнал доступа', 'Последние 50 изменений прав', table(['Когда', 'Кто', 'Действие', 'Кого', 'Детали'], log, [
    (e) => when(e.at), (e) => e.actor, (e) => ACTIONS[e.action] || e.action, (e) => e.target || '—',
    (e) => (e.details?.after ? `${(e.details.before || []).join(', ') || '—'} → ${e.details.after.join(', ') || '—'}` : e.details?.groups ? e.details.groups.join(', ') : ''),
  ], { empty: 'Изменений пока нет' }));
}

/** После изменения прав — перечитать свои группы без перезагрузки страницы. */
async function refreshUser() {
  try {
    const u = await api('/me');
    const before = selectedGroups();
    S.user = u;
    const ids = u.groups.map((g) => g.supervisor_id);
    renderGroups(before.filter((g) => ids.includes(g)).length ? before.filter((g) => ids.includes(g)) : ids);
    await refresh();
  } catch (e) { handle(e); }
}

// ------------------------------------------------------------------ карточки ТП и точки
let detailVersion = 0;
function detail(title) {
  const d = $('#details');
  $('#detail-title').textContent = title;
  fill($('#detail-body'), h('p', { class: 'muted', text: 'Загрузка…' }));
  if (!d.open) d.showModal();
  return ++detailVersion;
}
async function openRep(id) {
  const token = detail(`План ТП ${id}`);
  try {
    const p = await api(`/reps/${encodeURIComponent(id)}`);
    if (token !== detailVersion) return;
    const g = S.data?.sku_group;
    const f = (a) => (g ? a.filter((x) => x.sku_group === g) : a);
    const sections = [['Новые постановки', f(p.new), true], ['Уже продаются', f(p.current), false], ['Не продавать — зависло', f(p.do_not_sell.stalled), false], ['Не продавать — нарушен ритм', f(p.do_not_sell.broken_cadence), false]];
    fill($('#detail-body'),
      h('p', { class: 'muted', text: `${p.rep.rep_name} · группа ${p.rep.supervisor_id}${g ? ` · ${g}` : ''}` }),
      sections.map(([title, items, open]) => h('details', { open: open ? true : null }, h('summary', { text: `${title} (${items.length})` }),
        table(['Точка', 'Товар', N('Шт'), N('₸'), N('кг'), 'Статус', 'Причина'], items.slice(0, 300), [
          (x) => outletLink(x.outlet_id), (x) => x.sku_name, (x) => num(x.units, 1), (x) => money(x.amount_kzt), (x) => num(x.kg, 1),
          (x) => (x.action === 'new' ? statusTag(x.status) : '—'), (x) => x.reason || '',
        ], { empty: 'Нет строк' }))));
  } catch (e) { if (token === detailVersion) fill($('#detail-body'), h('p', { class: 'error', text: e.message })); }
}
async function openOutlet(id) {
  const token = detail(`Точка ${id}`);
  try {
    const p = await api(`/outlets/${encodeURIComponent(id)}`);
    if (token !== detailVersion) return;
    const o = p.outlet;
    const shares = Object.entries(o.basket_shares || {}).sort((a, b) => b[1] - a[1]);
    const own = Math.max(0, Math.min(1, Number(o.calibration_weight) || 0));
    fill($('#detail-body'),
      h('p', null, h('b', { text: `${o.type || 'Точка'} · ${o.district || ''}` }), h('span', { class: 'muted', text: ` · ТП ${o.rep_id} · оборот ${money(o.monthly_revenue_kzt)} в месяц${p.is_new ? ' · короткая история' : ''}` })),
      h('p', { class: 'muted', style: { margin: '6px 0 14px' }, text: p.traffic_profile }),
      h('div', { class: 'grid-2' },
        panel('Профиль покупок', 'Доли продаж по товарным группам', shares.length ? bars(shares.map(([k, v]) => ({ label: k, value: v, text: pct(v) })), { max: 1 }) : h('p', { class: 'muted', text: 'Нет истории продаж.' })),
        panel('Из чего прогноз', `Собственные продажи ${pct(own)} · похожие точки ${pct(1 - own)}`, bars([
          { label: 'Своя история', value: own, text: pct(own) }, { label: 'Двойники', value: 1 - own, text: pct(1 - own), tone: 'muted' }], { max: 1 }),
        (o.similar_outlets || []).length ? h('p', { class: 'small', style: { marginTop: '10px' } }, 'Двойники: ', (o.similar_outlets || []).map((t, i) => [i ? ', ' : '', outletLink(t.outlet_id), ` (${pct(t.similarity)})`])) : null)),
      h('h3', { style: { margin: '16px 0 6px' }, text: 'План по точке' }),
      table(['Товар', 'Решение', N('Шт'), N('₸'), 'Статус', 'Причина'], p.plan, [
        (x) => x.sku_name, (x) => ({ new: 'Новая постановка', current: 'Текущая', do_not_sell: 'Не продавать' })[x.action], (x) => num(x.units, 1), (x) => money(x.amount_kzt),
        (x) => (x.action === 'new' ? statusTag(x.status) : '—'), (x) => x.reason || '',
      ]));
  } catch (e) { if (token === detailVersion) fill($('#detail-body'), h('p', { class: 'error', text: e.message })); }
}
$('#close-detail').addEventListener('click', () => $('#details').close());
$('#details').addEventListener('close', () => { detailVersion++; fill($('#detail-body'), ); });

// ------------------------------------------------------------------ экспорт CSV (данные выбранных групп)
function csvCell(v) {
  let s = String(v ?? '');
  if (typeof v !== 'number' && /^\s*[=+\-@\t\r]/.test(s)) s = `'${s}`; // защита от формул в Excel
  return `"${s.replaceAll('"', '""')}"`;
}
$('#export').addEventListener('click', () => {
  if (!S.data) return toast('Сначала выберите группы.', true);
  const d = S.data;
  const head = ['Группа', 'ТП', 'Имя', 'Товарная группа', 'Точек', 'Текущие ₸', 'Шт', 'Кг', 'Потенциал ₸', 'Выгода ₸', 'Не выполнено ₸', 'Поставлено', 'Всего новых', 'Отказы', 'Переносы', 'Не предлагать'];
  const rows = d.reps.map((x) => [x.supervisor_id, x.rep_id, x.rep_name, d.sku_group || 'Все', x.outlet_count, x.current_kzt, x.current_units, x.current_kg, x.potential_kzt, x.expected_kzt, x.remaining_kzt, x.done, x.new_count, x.rejected, x.revisit, x.stop_count]);
  const text = [head, ...rows].map((r) => r.map(csvCell).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['﻿', text], { type: 'text/csv;charset=utf-8' }));
  const a = h('a', { href: url, download: `metrix-${d.groups.join('-')}.csv` });
  a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
});

// обновление раз в минуту (отметки из Telegram), если окно открыто и ничего не редактируется
setInterval(() => {
  if (S.user && !S.busy && !document.hidden && !$('#details').open && S.screen !== 'access' && S.screen !== 'ai') refresh();
}, 60000);

start();
