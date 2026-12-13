// Раздел «Супервайзеры»: список, карточка, ручное добавление, импорт CSV, переназначение.
// Все данные — из REST API backend; изменения — только после входа администратора (сессия в httpOnly cookie).
// Права проверяет сервер на каждом запросе; скрытие кнопок здесь — только удобство.
// В браузере нет ни ключей, ни внутренних токенов. Весь пользовательский текст выводится через textContent.

const API = (window.METRIX_API_BASE_URL ?? window.METRIX_API_URL ?? '').replace(/\/$/, '');
const CSRF = { 'x-requested-with': 'metrix-web' };
const STATUS_LABEL = { active: 'Активен', archived: 'В архиве' };
const SOURCE_LABEL = { csv: 'импорт CSV', manual: 'ручное добавление', reassign: 'переназначение', status: 'смена статуса' };

const $ = (s) => document.querySelector(s);
const rows = $('#sv-rows');
const side = $('#sv-side');
const freshness = $('#sv-freshness');
const adminState = $('#sv-admin-state');

const state = { list: [], loadedAt: null, updatedAt: null, selected: null, admin: null, mode: 'card', dataStatus: null, available: true };

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const icon = (name) => h('i', { class: `icon ph ph-${name}`, 'aria-hidden': 'true' });
const fmtTime = (v) => (v ? new Date(v).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const plural = (n, one, few, many) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many}`;

async function api(method, url, body) {
  let res;
  try {
    res = await fetch(API + url, {
      method,
      credentials: 'same-origin',
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(method === 'GET' ? {} : CSRF) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw Object.assign(new Error('Сервер API недоступен. Откройте сайт через backend (npm run dev:server) и обновите страницу.'), { status: 0 });
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok && !data && res.status === 404 && url.startsWith('/api/')) {
    // ответил не наш backend: сайт открыт с другого адреса (Live Server, хостинг, файл) или запущена старая версия сервера
    throw Object.assign(new Error(`Адрес ${location.origin} не отвечает на ${url}. Откройте сайт через backend этой ветки: запустите в папке backend «npm run dev:server» и перейдите на http://localhost:4000/index.html?screen=supervisors`), { status: 404 });
  }
  if (!res.ok) throw Object.assign(new Error(data?.error || `Ошибка сервера (${res.status}).`), { status: res.status, data });
  if (data === null && text) throw Object.assign(new Error('Ответ не похож на API. Откройте сайт через backend: http://localhost:4000'), { status: 0 });
  return data;
}

function download(name, content) {
  const link = h('a', { href: URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' })), download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/** replaceChildren без «null» в тексте: пропускает пустые узлы. */
function fill(el, ...nodes) {
  el.replaceChildren(...nodes.flat().filter((n) => n !== null && n !== undefined && n !== false));
}

function notice(kind, text) {
  return h('p', { class: `sv-notice sv-notice-${kind}`, role: kind === 'error' ? 'alert' : 'status' }, icon(kind === 'error' ? 'warning-circle' : kind === 'ok' ? 'check-circle' : 'info'), h('span', { text }));
}

function setSide(...nodes) {
  fill(side, ...nodes);
}

function focusFirst() {
  requestAnimationFrame(() => side.querySelector('h2, input, button')?.focus?.({ preventScroll: false }));
}

// ---------------------------------------------------------------------------
// загрузка данных
// ---------------------------------------------------------------------------
async function loadList() {
  try {
    const [list, status] = await Promise.all([api('GET', '/api/supervisors'), api('GET', '/api/status').catch(() => null)]);
    state.list = list.supervisors;
    state.updatedAt = list.updated_at;
    state.loadedAt = list.loaded_at;
    state.dataStatus = status;
    state.available = true;
    renderFreshness();
    renderList();
  } catch (e) {
    state.available = false;
    freshness.textContent = '';
    fill(rows, h('tr', {}, h('td', { colspan: 5 }, notice('error', e.message))));
    $('#sv-count').textContent = '';
  }
}

async function loadAdmin() {
  try { state.admin = await api('GET', '/api/admin/me'); } catch { state.admin = null; }
  renderAdmin();
}

function renderFreshness() {
  const parts = [state.updatedAt ? `Состав команд изменён: ${fmtTime(state.updatedAt)}` : 'Состав команд через сайт ещё не менялся', `загружено: ${fmtTime(state.loadedAt)}`];
  if (state.dataStatus?.data_updated_at) parts.push(`расчёт ядра: ${fmtTime(state.dataStatus.data_updated_at)}`);
  fill(freshness, ...parts.flatMap((p, i) => (i ? [h('span', { class: 'context-divider', 'aria-hidden': 'true' }), p] : [p])),
    h('button', { class: 'text-button sv-refresh', type: 'button', onclick: refresh }, icon('arrow-clockwise'), 'Обновить'));
}

function renderAdmin() {
  const a = state.admin;
  if (a?.authenticated) {
    fill(adminState, icon('shield-check'), h('span', { text: a.login }),
      h('button', { class: 'text-button', type: 'button', onclick: logout }, 'Выйти'));
  } else fill(adminState, );
}

async function refresh() {
  await loadList();
  if (state.mode === 'card' && state.selected) openCard(state.selected, { keepFocus: true });
}

// ---------------------------------------------------------------------------
// список
// ---------------------------------------------------------------------------
function filtered() {
  const q = $('#sv-search').value.trim().toLowerCase();
  const st = $('#sv-status-filter').value;
  return state.list.filter((s) => (st === 'all' || s.status === st)
    && (!q || s.supervisor_id.toLowerCase().includes(q) || s.supervisor_name.toLowerCase().includes(q) || (s.reps ?? []).some((r) => r.toLowerCase().includes(q))));
}

function renderList() {
  const list = filtered();
  $('#sv-count').textContent = state.list.length ? `Показано ${list.length} из ${state.list.length}` : '';
  if (!state.list.length) {
    fill(rows, h('tr', {}, h('td', { colspan: 5 }, 'Супервайзеров пока нет. Добавьте первого вручную или загрузите CSV.')));
    return;
  }
  if (!list.length) {
    fill(rows, h('tr', {}, h('td', { colspan: 5 }, 'Ничего не найдено. Измените запрос или фильтр статуса.')));
    return;
  }
  fill(rows, list.map((s) => h('tr', { class: s.supervisor_id === state.selected ? 'is-selected' : '', 'data-sv': s.supervisor_id },
    h('th', { scope: 'row' }, h('button', {
      class: 'table-link sv-open', type: 'button', 'aria-label': `Открыть ${s.supervisor_id} ${s.supervisor_name}`,
      'aria-current': s.supervisor_id === state.selected ? 'true' : null, onclick: () => openCard(s.supervisor_id),
    }, s.supervisor_id)),
    h('td', {}, s.supervisor_name === s.supervisor_id ? h('span', { class: 'data-pending', text: 'имя не задано' }) : s.supervisor_name),
    h('td', { class: 'num', text: String(s.reps_count) }),
    h('td', { class: 'num', text: s.outlets_count.toLocaleString('ru-RU') }),
    h('td', {}, h('span', { class: `event-status ${s.status === 'active' ? 'status-placed' : 'status-pending'}`, text: STATUS_LABEL[s.status] })),
  )));
}

// ---------------------------------------------------------------------------
// карточка
// ---------------------------------------------------------------------------
async function openCard(id, opts = {}) {
  state.selected = id;
  state.mode = 'card';
  renderList();
  setSide(h('p', { class: 'table-footnote', text: `Загружаем ${id}…` }));
  try {
    const summary = await api('GET', `/api/supervisors/${encodeURIComponent(id)}`);
    const sv = summary.supervisor;
    if (!sv) throw new Error('Справочник супервайзеров не найден: примените миграцию 20261212230000_supervisors_admin.sql.');
    const isAdmin = state.admin?.authenticated;
    const active = state.list.filter((s) => s.status === 'active');
    const repTable = sv.reps.length
      ? h('div', { class: 'table-scroll' }, h('table', { class: 'data-table sv-rep-table' },
        h('thead', {}, h('tr', {}, h('th', { scope: 'col', text: 'Представитель' }), h('th', { scope: 'col', class: 'num', text: 'Точек' }),
          isAdmin ? h('th', { scope: 'col', text: 'Переназначить' }) : null)),
        h('tbody', {}, sv.reps.map((r) => h('tr', {},
          h('th', { scope: 'row' }, h('span', { class: 'rep-code', text: r.rep_id }), ' ', r.rep_name),
          h('td', { class: 'num', text: String(r.outlets_count) }),
          isAdmin ? h('td', {}, reassignControl(r, sv, active)) : null)))))
      : h('div', { class: 'empty-state sv-empty' }, h('p', { text: 'Представители не закреплены.' }),
        h('p', { class: 'table-footnote', text: 'Сводка и план для этого супервайзера будут пустыми, пока не назначен хотя бы один ТП.' }));
    const k = summary.kpi;
    const card = h('article', { class: 'sv-card', 'aria-labelledby': 'sv-card-title' },
      h('div', { class: 'sv-card-head' },
        h('div', {}, h('h2', { id: 'sv-card-title', tabindex: '-1' }, h('span', { class: 'rep-code', text: sv.supervisor_id }), ' ', sv.supervisor_name),
          h('p', { class: 'region-subtitle' }, `${STATUS_LABEL[sv.status]} · ${plural(sv.reps.length, 'представитель', 'представителя', 'представителей')} · изменён ${fmtTime(sv.updated_at)}`)),
        h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Закрыть карточку', onclick: closeSide }, icon('x'))),
      sv.reps.length ? h('p', { class: 'sv-kpi' },
        h('span', {}, 'Выполнено ', h('b', { class: 'num', text: `${k.progress_done}/${k.progress_total}` })),
        h('span', {}, 'Потенциал ', h('b', { class: 'num', text: `${Math.round(k.new_potential_kzt).toLocaleString('ru-RU')} ₸` })),
        h('button', { class: 'text-button', type: 'button', onclick: () => openDashboard(sv.supervisor_id) }, 'Открыть сводку', icon('arrow-up-right'))) : null,
      repTable,
      isAdmin ? statusControl(sv) : h('p', { class: 'table-footnote' }, 'Чтобы переназначить представителей или изменить статус, ',
        h('button', { class: 'text-button', type: 'button', onclick: () => requireAdmin(() => openCard(id)) }, 'войдите как администратор'), '.'),
      isAdmin ? h('div', { class: 'sv-history', id: 'sv-history' }) : null);
    setSide(card);
    if (isAdmin) loadHistory(sv.supervisor_id);
    if (!opts.keepFocus) focusFirst();
  } catch (e) {
    setSide(notice('error', e.message));
  }
}

function openDashboard(id) { location.href = '/?sv=' + encodeURIComponent(id); }

function reassignControl(rep, sv, active) {
  const targets = active.filter((s) => s.supervisor_id !== sv.supervisor_id);
  if (!targets.length) return h('span', { class: 'data-pending', text: 'нет других активных' });
  const select = h('select', { 'aria-label': `Новый супервайзер для ${rep.rep_id}` },
    h('option', { value: '', text: 'Выбрать…' }), targets.map((s) => h('option', { value: s.supervisor_id, text: `${s.supervisor_id} · ${s.supervisor_name}` })));
  const msg = h('span', { class: 'sv-inline-msg', role: 'status' });
  const btn = h('button', { class: 'button button-secondary sv-small', type: 'button', disabled: true }, 'Переназначить');
  let armed = false;
  select.addEventListener('change', () => { btn.disabled = !select.value; armed = false; btn.textContent = 'Переназначить'; msg.textContent = ''; });
  btn.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      btn.textContent = 'Подтвердить';
      msg.textContent = `${rep.rep_id}: ${sv.supervisor_id} → ${select.value}. Нажмите «Подтвердить».`;
      return;
    }
    btn.disabled = true;
    try {
      await api('PATCH', `/api/admin/reps/${encodeURIComponent(rep.rep_id)}`, { supervisor_id: select.value, expected_supervisor_id: sv.supervisor_id });
      toast(`${rep.rep_id} переназначен: ${sv.supervisor_id} → ${select.value}`);
      await refresh();
    } catch (e) {
      armed = false;
      btn.textContent = 'Переназначить';
      btn.disabled = false;
      msg.textContent = e.message;
      if (e.status === 401) loadAdmin();
    }
  });
  return h('div', { class: 'sv-reassign' }, h('div', { class: 'select-wrap' }, select, icon('caret-down')), btn, msg);
}

function statusControl(sv) {
  const archive = sv.status === 'active';
  const msg = h('span', { class: 'sv-inline-msg', role: 'status' });
  const btn = h('button', { class: 'button button-secondary sv-small', type: 'button', disabled: archive && sv.reps.length > 0 },
    icon(archive ? 'archive' : 'arrow-counter-clockwise'), archive ? 'В архив' : 'Восстановить');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      await api('PATCH', `/api/admin/supervisors/${encodeURIComponent(sv.supervisor_id)}`, { status: archive ? 'archived' : 'active' });
      toast(`${sv.supervisor_id}: ${archive ? 'перенесён в архив' : 'восстановлен'}`);
      await refresh();
    } catch (e) { msg.textContent = e.message; btn.disabled = false; }
  });
  return h('div', { class: 'sv-status-row' }, btn,
    archive && sv.reps.length ? h('span', { class: 'table-footnote', text: 'В архив можно перенести только супервайзера без представителей.' }) : null, msg);
}

async function loadHistory(id) {
  const box = document.getElementById('sv-history');
  if (!box) return;
  try {
    const items = await api('GET', `/api/admin/supervisors/${encodeURIComponent(id)}/history`);
    fill(box, h('h3', { text: 'История закреплений' }),
      items.length ? h('ul', { class: 'sv-history-list' }, items.slice(0, 10).map((x) => h('li', {},
        h('span', { class: 'rep-code', text: x.rep_id }), ` ${x.from_supervisor_id ?? '—'} → ${x.to_supervisor_id}`,
        h('span', { class: 'table-footnote', text: ` · ${x.changed_by}, ${fmtTime(x.changed_at)}` }))))
        : h('p', { class: 'table-footnote', text: 'Изменений пока не было.' }));
  } catch { fill(box, ); }
}

function closeSide() {
  state.selected = null;
  state.mode = 'card';
  renderList();
  renderIntro();
  $('#sv-rows button')?.focus();
}

async function renderIntro() {
  const isAdmin = state.admin?.authenticated;
  const nodes = [h('div', { class: 'sv-intro' },
    h('h2', { text: 'Выберите супервайзера' }),
    h('p', { class: 'region-subtitle', text: 'Откроется состав команды и, для администратора, переназначение представителей и история изменений.' }))];
  if (isAdmin) {
    try {
      const log = await api('GET', '/api/admin/supervisors/changes?limit=5');
      nodes.push(h('div', { class: 'sv-history' }, h('h3', { text: 'Последние изменения' }),
        log.length ? h('ul', { class: 'sv-history-list' }, log.map((c) => h('li', {},
          `${fmtTime(c.created_at)} · ${SOURCE_LABEL[c.source] ?? c.source}${c.file_name ? ` «${c.file_name}»` : ''} · ${c.changed_by}`,
          h('span', { class: 'table-footnote', text: ` · создано ${c.supervisors_created}, обновлено ${c.supervisors_updated}, переназначено ${c.reps_reassigned}` }))))
          : h('p', { class: 'table-footnote', text: 'Журнал пуст.' })));
    } catch { /* журнал не обязателен для экрана */ }
  }
  if (state.mode === 'card' && !state.selected) setSide(...nodes);
}

// ---------------------------------------------------------------------------
// вход администратора
// ---------------------------------------------------------------------------
function requireAdmin(next) {
  if (!state.available) return;
  if (state.admin?.authenticated) return next();
  state.mode = 'login';
  if (state.admin && !state.admin.configured) {
    setSide(h('div', { class: 'sv-panel' }, h('h2', { text: 'Вход администратора не настроен', tabindex: '-1' }),
      h('p', { class: 'region-subtitle', text: 'На сервере нет учётных записей. Создайте строку командой npm run admin:hash -- <логин> и добавьте её в backend/.env как WEB_ADMINS, затем перезапустите сервер.' }),
      h('button', { class: 'button button-secondary', type: 'button', onclick: closeSide }, 'Закрыть')));
    focusFirst();
    return;
  }
  const err = h('div', { 'aria-live': 'assertive' });
  const login = h('input', { id: 'sv-login', name: 'username', autocomplete: 'username', required: true, maxlength: '40' });
  const password = h('input', { id: 'sv-password', name: 'password', type: 'password', autocomplete: 'current-password', required: true });
  const submit = h('button', { class: 'button sv-primary', type: 'submit' }, 'Войти');
  const form = h('form', { class: 'sv-panel sv-form', novalidate: true },
    h('h2', { text: 'Вход администратора', tabindex: '-1' }),
    h('p', { class: 'region-subtitle', text: 'Изменять состав команд может только администратор. Права проверяет сервер.' }),
    h('label', { class: 'field-label', for: 'sv-login', text: 'Логин' }), login,
    h('label', { class: 'field-label', for: 'sv-password', text: 'Пароль' }), password,
    err,
    h('div', { class: 'sv-form-actions' }, submit, h('button', { class: 'button button-secondary', type: 'button', onclick: closeSide }, 'Отмена')));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    submit.disabled = true;
    fill(err, );
    try {
      await api('POST', '/api/admin/login', { login: login.value, password: password.value });
      password.value = '';
      await loadAdmin();
      next();
    } catch (e) {
      fill(err, notice('error', e.message));
      submit.disabled = false;
      password.focus();
    }
  });
  setSide(form);
  requestAnimationFrame(() => login.focus());
}

async function logout() {
  try { await api('POST', '/api/admin/logout', {}); location.href='/'; } catch(e) { toast(e.message); }
}

// ---------------------------------------------------------------------------
// ручное добавление
// ---------------------------------------------------------------------------
async function openAdd() {
  state.mode = 'add';
  state.selected = null;
  renderList();
  let free = [];
  try { free = await api('GET', '/api/admin/supervisors/free-reps'); } catch (e) { if (e.status === 401) return requireAdmin(openAdd); }
  const err = h('div', { 'aria-live': 'assertive' });
  const summary = h('div', { 'aria-live': 'polite' });
  const id = h('input', { id: 'sv-new-id', required: true, maxlength: '5', placeholder: 'SV6', autocomplete: 'off', 'aria-describedby': 'sv-new-id-hint', spellcheck: 'false' });
  const name = h('input', { id: 'sv-new-name', required: true, maxlength: '60', placeholder: 'Имя', autocomplete: 'off' });
  const repBoxes = free.map((r) => h('label', { class: 'sv-check' }, h('input', { type: 'checkbox', value: r.rep_id }), h('span', { class: 'rep-code', text: r.rep_id }), ` ${r.rep_name}`,
    h('span', { class: 'table-footnote', text: ` · сейчас ${r.supervisor_id} (в архиве)` })));
  const check = h('button', { class: 'button button-secondary', type: 'submit' }, 'Проверить');
  const save = h('button', { class: 'button sv-primary', type: 'button', disabled: true }, 'Сохранить');
  let checked = null;
  const input = () => ({ supervisor_id: id.value.trim(), supervisor_name: name.value.trim(), rep_ids: repBoxes.map((l) => l.querySelector('input')).filter((c) => c.checked).map((c) => c.value) });
  const invalidate = () => { checked = null; save.disabled = true; fill(summary, ); };
  const form = h('form', { class: 'sv-panel sv-form', novalidate: true },
    h('div', { class: 'sv-card-head' }, h('h2', { text: 'Новый супервайзер', tabindex: '-1' }),
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Закрыть', onclick: closeSide }, icon('x'))),
    h('label', { class: 'field-label', for: 'sv-new-id', text: 'ID супервайзера' }), id,
    h('p', { class: 'table-footnote', id: 'sv-new-id-hint', text: 'Формат: SV и номер без ведущих нулей, например SV6.' }),
    h('label', { class: 'field-label', for: 'sv-new-name', text: 'Имя' }), name,
    h('fieldset', { class: 'sv-fieldset' }, h('legend', { class: 'field-label', text: 'Свободные представители' }),
      repBoxes.length ? repBoxes : h('p', { class: 'table-footnote', text: 'Свободных нет: все представители закреплены за активными супервайзерами. Создайте супервайзера без ТП, а затем переназначьте их в карточках или через CSV.' })),
    err, summary,
    h('div', { class: 'sv-form-actions' }, check, save));
  form.addEventListener('input', invalidate);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    fill(err, );
    check.disabled = true;
    try {
      const data = input();
      await api('POST', '/api/admin/supervisors', { ...data, dry_run: true });
      checked = data;
      fill(summary, h('div', { class: 'sv-summary' }, h('h3', { text: 'Будет сохранено' }),
        h('p', {}, `Супервайзер ${data.supervisor_id} «${data.supervisor_name}»`),
        h('p', {}, data.rep_ids.length ? `Назначаются: ${data.rep_ids.join(', ')}` : 'Представители не назначаются.')));
      save.disabled = false;
      save.focus();
    } catch (e) {
      const list = e.data?.errors;
      fill(err, notice('error', list?.length ? 'Ничего не сохранено. Исправьте:' : e.message),
        list?.length ? h('ul', { class: 'sv-error-list' }, list.map((x) => h('li', { text: x.reason }))) : null);
      if (e.status === 401) loadAdmin();
    } finally { check.disabled = false; }
  });
  save.addEventListener('click', async () => {
    if (!checked) return;
    save.disabled = true;
    try {
      const out = await api('POST', '/api/admin/supervisors', checked);
      toast(`Создан ${checked.supervisor_id}, назначено ТП: ${out.result.reps_reassigned}`);
      const newId = checked.supervisor_id;
      await loadList();
      openCard(newId);
    } catch (e) {
      fill(err, notice('error', e.message));
      save.disabled = false;
    }
  });
  setSide(form);
  requestAnimationFrame(() => id.focus());
}

// ---------------------------------------------------------------------------
// импорт CSV
// ---------------------------------------------------------------------------
function openImport() {
  state.mode = 'import';
  state.selected = null;
  renderList();
  const fileInput = h('input', { type: 'file', id: 'sv-file', accept: '.csv,text/csv', class: 'visually-hidden' });
  const body = h('div', { class: 'sv-import-body', 'aria-live': 'polite' });
  const drop = h('label', { class: 'sv-drop', for: 'sv-file' }, icon('file-csv'),
    h('span', {}, h('b', { text: 'Выберите CSV-файл' }), ' или перетащите его сюда'),
    h('span', { class: 'table-footnote', text: 'Столбцы: supervisor_id, supervisor_name, rep_id · UTF-8 · разделитель «,» или «;» · до 512 КБ' }));
  const panel = h('section', { class: 'sv-panel', 'aria-labelledby': 'sv-import-title' },
    h('div', { class: 'sv-card-head' }, h('h2', { id: 'sv-import-title', text: 'Импорт CSV', tabindex: '-1' }),
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Закрыть импорт', onclick: closeSide }, icon('x'))),
    h('ol', { class: 'sv-steps', 'aria-label': 'Шаги импорта' },
      h('li', { 'data-step': '1', class: 'is-current' }, 'Файл'), h('li', { 'data-step': '2' }, 'Проверка'), h('li', { 'data-step': '3' }, 'Результат')),
    h('p', { class: 'region-subtitle' }, 'Одна строка — один представитель у одного супервайзера. До подтверждения база не меняется. ',
      h('a', { href: `${API}/api/supervisors/import-template.csv`, download: 'supervisors-template.csv', class: 'text-button' }, icon('download-simple'), 'Скачать шаблон')),
    drop, fileInput, body);
  const pick = (file) => file && previewFile(file, body, panel);
  fileInput.addEventListener('change', () => pick(fileInput.files[0]));
  drop.addEventListener('dragover', (ev) => { ev.preventDefault(); drop.classList.add('is-over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
  drop.addEventListener('drop', (ev) => { ev.preventDefault(); drop.classList.remove('is-over'); pick(ev.dataTransfer.files[0]); });
  setSide(panel);
  focusFirst();
}

function setStep(panel, n) {
  panel.querySelectorAll('.sv-steps li').forEach((li) => {
    const step = Number(li.dataset.step);
    li.classList.toggle('is-current', step === n);
    li.classList.toggle('is-done', step < n);
    if (step === n) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
  });
}

async function fileBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function previewFile(file, body, panel) {
  if (file.size > 512 * 1024) { fill(body, notice('error', 'Файл больше 512 КБ — разделите его на части.')); return; }
  fill(body, h('p', { class: 'table-footnote', text: `Проверяем «${file.name}»…` }));
  let content;
  try { content = await fileBase64(file); } catch { fill(body, notice('error', 'Не удалось прочитать файл.')); return; }
  let p;
  try {
    p = await api('POST', '/api/admin/supervisors/import/preview', { file_name: file.name, content_base64: content });
  } catch (e) {
    if (e.status === 401) { await loadAdmin(); return requireAdmin(openImport); }
    fill(body, notice('error', e.message));
    return;
  }
  setStep(panel, 2);
  const f = p.file;
  const facts = h('dl', { class: 'sv-facts' },
    h('dt', { text: 'Файл' }), h('dd', { text: f.name }),
    h('dt', { text: 'Строк с данными' }), h('dd', { class: 'num', text: String(f.rows) }),
    h('dt', { text: 'Столбцы' }), h('dd', { text: f.columns.join(', ') || '—' }),
    h('dt', { text: 'Формат' }), h('dd', { text: `${f.delimiter ? `разделитель «${f.delimiter}»` : 'разделитель не распознан'}${f.bom ? ', UTF-8 с BOM' : ''}` }));

  const errorsBlock = p.errors.length ? h('section', { class: 'sv-group sv-group-error', 'aria-labelledby': 'sv-err-title' },
    h('h3', { id: 'sv-err-title' }, icon('warning-circle'), `Ошибки: ${p.errors.length}. Импорт невозможен, пока они есть.`),
    h('div', { class: 'table-scroll' }, h('table', { class: 'data-table sv-issue-table' },
      h('thead', {}, h('tr', {}, h('th', { class: 'num', scope: 'col', text: 'Строка' }), h('th', { scope: 'col', text: 'Значение' }), h('th', { scope: 'col', text: 'Причина' }))),
      h('tbody', {}, p.errors.slice(0, 200).map((e) => h('tr', {},
        h('td', { class: 'num', text: e.line ?? '—' }), h('td', {}, e.value ? h('code', { text: e.value }) : '—'), h('td', { text: e.reason })))))),
    p.errors.length > 200 ? h('p', { class: 'table-footnote', text: `Показаны первые 200. Полный список — в отчёте CSV.` }) : null) : null;

  const warningsBlock = p.warnings.length ? h('section', { class: 'sv-group sv-group-warn' },
    h('h3', {}, icon('info'), `Предупреждения: ${p.warnings.length}`),
    h('ul', {}, p.warnings.map((w) => h('li', { text: `${w.line ? `Строка ${w.line}: ` : ''}${w.reason}` })))) : null;

  const changes = [];
  if (p.supervisors.create.length) changes.push(h('li', {}, h('b', { text: 'Будут добавлены: ' }), p.supervisors.create.map((s) => `${s.supervisor_id} «${s.supervisor_name}» (${s.reps.join(', ')})`).join('; ')));
  if (p.supervisors.rename.length) changes.push(h('li', {}, h('b', { text: 'Будут переименованы: ' }), p.supervisors.rename.map((s) => `${s.supervisor_id}: «${s.from_name}» → «${s.to_name}»`).join('; ')));
  if (p.unchanged_rows) changes.push(h('li', {}, h('b', { text: 'Без изменений: ' }), plural(p.unchanged_rows, 'строка', 'строки', 'строк')));
  const reassignTable = p.reassign.length ? h('div', { class: 'table-scroll' }, h('table', { class: 'data-table sv-issue-table' },
    h('caption', { class: 'sv-caption', text: `Будут переназначены: ${plural(p.reassign.length, 'представитель', 'представителя', 'представителей')}` }),
    h('thead', {}, h('tr', {}, h('th', { class: 'num', scope: 'col', text: 'Строка' }), h('th', { scope: 'col', text: 'Представитель' }), h('th', { scope: 'col', text: 'Было → станет' }))),
    h('tbody', {}, p.reassign.map((r) => h('tr', {}, h('td', { class: 'num', text: String(r.line) }),
      h('td', {}, h('span', { class: 'rep-code', text: r.rep_id }), ` ${r.rep_name}`), h('td', { text: `${r.from_supervisor_id} → ${r.to_supervisor_id}` })))))) : null;
  const changesBlock = (changes.length || reassignTable) ? h('section', { class: 'sv-group' }, h('h3', {}, icon('list-checks'), p.errors.length ? 'Допустимые строки' : 'Что изменится'),
    changes.length ? h('ul', {}, changes) : null, reassignTable) : null;

  const confirmBox = h('input', { type: 'checkbox', id: 'sv-confirm-reassign' });
  const commit = h('button', { class: 'button sv-primary', type: 'button' }, icon('check'), 'Импортировать');
  const reportBtn = h('button', { class: 'button button-secondary', type: 'button', onclick: () => download(`proverka-${f.name.replace(/\.csv$/i, '')}.csv`, p.results_csv) }, icon('download-simple'), 'Отчёт проверки CSV');
  const again = h('button', { class: 'button button-secondary', type: 'button', onclick: openImport }, 'Выбрать другой файл');
  const commitErr = h('div', { 'aria-live': 'assertive' });
  const syncCommit = () => { commit.disabled = !p.can_commit || (p.requires_reassign_confirmation && !confirmBox.checked); };
  confirmBox.addEventListener('change', syncCommit);
  syncCommit();
  commit.addEventListener('click', async () => {
    commit.disabled = true;
    fill(commitErr, h('p', { class: 'table-footnote', text: 'Сохраняем…' }));
    try {
      const out = await api('POST', '/api/admin/supervisors/import/commit', {
        file_name: f.name, content_base64: content, plan_hash: p.plan_hash, confirm_reassign: confirmBox.checked,
      });
      showResult(out, f.name, body, panel);
      await loadList();
    } catch (e) {
      fill(commitErr, notice('error', `${e.message} Ничего не сохранено.`));
      if (e.status === 401) loadAdmin();
      syncCommit();
    }
  });

  fill(body, facts, errorsBlock, warningsBlock, changesBlock,
    !p.errors.length && !p.has_changes ? notice('info', 'Данные в файле совпадают с текущими — изменений не будет. Импорт можно подтвердить для записи в журнал.') : null,
    p.requires_reassign_confirmation && p.can_commit ? h('label', { class: 'sv-check sv-confirm', for: 'sv-confirm-reassign' }, confirmBox,
      h('span', { text: `Подтверждаю переназначение ${plural(p.reassign.length, 'представителя', 'представителей', 'представителей')} — существующие закрепления изменятся.` })) : null,
    commitErr,
    h('div', { class: 'sv-form-actions' }, p.can_commit ? commit : null, reportBtn, again));
  body.querySelector('h3')?.setAttribute('tabindex', '-1');
  body.querySelector('h3')?.focus();
}

function showResult(out, fileName, body, panel) {
  setStep(panel, 3);
  const r = out.result;
  const errors = out.preview.errors.length;
  fill(body,
    notice('ok', 'Импорт выполнен. Изменения сохранены одной операцией.'),
    h('dl', { class: 'sv-facts sv-result' },
      h('dt', { text: 'Добавлено супервайзеров' }), h('dd', { class: 'num', text: String(r.supervisors_created) }),
      h('dt', { text: 'Обновлено супервайзеров' }), h('dd', { class: 'num', text: String(r.supervisors_updated) }),
      h('dt', { text: 'Переназначено ТП' }), h('dd', { class: 'num', text: String(r.reps_reassigned) }),
      h('dt', { text: 'Пропущено (без изменений)' }), h('dd', { class: 'num', text: String(r.rows_unchanged) }),
      h('dt', { text: 'Ошибки' }), h('dd', { class: 'num', text: String(errors) })),
    h('div', { class: 'sv-form-actions' },
      h('button', { class: 'button button-secondary', type: 'button', onclick: () => download(`rezultat-${fileName.replace(/\.csv$/i, '')}.csv`, out.results_csv) }, icon('download-simple'), 'Скачать результат CSV'),
      h('button', { class: 'button sv-primary', type: 'button', onclick: closeSide }, 'Готово')));
  body.querySelector('.sv-notice')?.setAttribute('tabindex', '-1');
  body.querySelector('.sv-notice')?.focus();
}

// ---------------------------------------------------------------------------
function toast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 3200);
}

$('#sv-search').addEventListener('input', renderList);
$('#sv-status-filter').addEventListener('change', renderList);
$('#sv-add-open').addEventListener('click', () => requireAdmin(openAdd));
$('#sv-import-open').addEventListener('click', () => requireAdmin(openImport));
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !$('#screen-supervisors').hidden && side.contains(document.activeElement) && state.mode !== 'card') closeSide();
});

let started = false;
async function start() {
  if (started) return;
  started = true;
  await Promise.all([loadList(), loadAdmin()]);
  renderIntro();
}
// загружаем при первом открытии раздела (или сразу, если открыт по ссылке ?screen=supervisors)
const screen = $('#screen-supervisors');
new MutationObserver(() => { if (!screen.hidden) start(); }).observe(screen, { attributes: true, attributeFilter: ['hidden'] });
if (!screen.hidden) start();
