// Telegram Mini App metrix: план ТП, карточки, отметки; для администратора — команда, лента, заявки.
// Безопасность: в браузере нет ключей и токенов. Каждый запрос несёт initData Telegram в заголовке
// «Authorization: tma …», сервер проверяет подпись и сам определяет пользователя и права.
(() => {
  'use strict';

  const tg = window.Telegram && window.Telegram.WebApp;
  const initData = (tg && tg.initData) || '';
  const $ = (id) => document.getElementById(id);
  const el = { app: $('app'), title: $('title'), sub: $('subtitle'), view: $('view'), tabs: $('tabs'), repChip: $('repChip'),
    refresh: $('refresh'), sheet: $('sheet'), sheetTitle: $('sheetTitle'), sheetBody: $('sheetBody'), backdrop: $('sheetBackdrop'), toast: $('toast') };

  // ---------------------------------------------------------------- иконки (статичные SVG, без логотипов)
  const P = {
    plan: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="m3.5 6 1 1 2-2M3.5 12l1 1 2-2M3.5 18l1 1 2-2"/>',
    pin: '<path d="M12 21s-7-6.1-7-11.5a7 7 0 0 1 14 0C19 14.9 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
    team: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5"/><path d="M16 4.8a3.2 3.2 0 0 1 0 6.4M18 14.7c1.8.7 3 2.6 3 5.3"/>',
    feed: '<path d="M4 6h16M4 12h10M4 18h7"/><circle cx="18.5" cy="16.5" r="3"/><path d="M18.5 15v1.6l1 .8"/>',
    inbox: '<path d="M4 13.5 6.2 5h11.6l2.2 8.5V19H4z"/><path d="M4 13.5h4.5l1.2 2h4.6l1.2-2H20"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
    chev: '<path d="m9 6 6 6-6 6"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    box: '<path d="M3.5 7.5 12 3l8.5 4.5v9L12 21l-8.5-4.5z"/><path d="M3.5 7.5 12 12l8.5-4.5M12 12v9"/>',
    tag: '<path d="M3 12V4h8l9 9-8 8z"/><circle cx="7.5" cy="8" r="1.4"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    dash: '<circle cx="12" cy="12" r="8.5"/>',
    user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6"/>',
    alert: '<path d="M12 8v5M12 16.5v.5"/><path d="M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
    hourglass: '<path d="M7 3h10M7 21h10M8 3c0 4 8 5 8 9s-8 5-8 9M16 3c0 4-8 5-8 9s8 5 8 9"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
    chart: '<path d="M4 20h16"/><path d="M7 16V9M12 16V5M17 16v-4"/>',
    ban: '<circle cx="12" cy="12" r="8.5"/><path d="m6 6 12 12"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    link: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
  };
  const icon = (name, cls = '') => {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '1.8'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true'); if (cls) s.setAttribute('class', cls);
    s.innerHTML = P[name] || ''; // только константы из P
    return s;
  };

  // ---------------------------------------------------------------- DOM-помощник (данные — только textContent)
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

  // ---------------------------------------------------------------- форматирование
  const nf = new Intl.NumberFormat('ru-RU');
  const money = (v) => `${nf.format(Math.round(Number(v) || 0))} ₸`;
  const pct = (v) => `${Math.round((Number(v) || 0) * 100)}%`;
  const units = (v) => `${nf.format(Math.round(Number(v) || 0))} шт/мес`;
  function when(iso) {
    const d = new Date(iso);
    const t = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })} ${t}`;
  }
  const STATUS = {
    placed: { label: 'Поставил', icon: 'check' },
    rejected_space: { label: 'Нет места', icon: 'box' },
    rejected_price: { label: 'Цена', icon: 'tag' },
    revisit: { label: 'Перенести визит', icon: 'clock' },
  };
  const STATUS_LONG = { placed: 'Поставил', rejected_space: 'Нет места', rejected_price: 'Цена', revisit: 'Перенос визита' }; // как на сайте
  const ACTION = { new: 'Новая постановка', current: 'Текущая', do_not_sell: 'Не продавать' };

  // ---------------------------------------------------------------- Telegram: тема, кнопка «Назад», отклик
  function applyTheme() {
    const dark = tg && tg.colorScheme === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    if (tg && /^#[0-9a-f]{6}$/i.test(bg)) {
      try { tg.setHeaderColor(bg); tg.setBackgroundColor(bg); } catch { /* старый клиент */ }
      try { if (tg.isVersionAtLeast && tg.isVersionAtLeast('7.10')) tg.setBottomBarColor(bg); } catch { /* нет нижней панели */ }
    }
  }
  const haptic = (type) => { try { tg && tg.HapticFeedback.notificationOccurred(type); } catch { /* нет поддержки */ } };
  const tapHaptic = () => { try { tg && tg.HapticFeedback.selectionChanged(); } catch { /* нет поддержки */ } };

  // ---------------------------------------------------------------- API
  class ApiError extends Error { constructor(msg, status) { super(msg); this.status = status; } }
  async function api(path, opts = {}) {
    let res;
    try {
      res = await fetch(`/api/tma${path}`, {
        method: opts.method || 'GET',
        headers: { Authorization: `tma ${initData}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        cache: 'no-store',
      });
    } catch {
      throw new ApiError('Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.', 0);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(data.error || `Ошибка сервера (${res.status}).`, res.status);
    return data;
  }

  // ---------------------------------------------------------------- состояние
  const store = {
    get(k) { try { return sessionStorage.getItem(`xm:${k}`); } catch { return null; } },
    set(k, v) { try { v == null ? sessionStorage.removeItem(`xm:${k}`) : sessionStorage.setItem(`xm:${k}`, v); } catch { /* приватный режим */ } },
  };
  const S = {
    me: null,
    tab: null,
    stack: [],               // экраны поверх вкладки: { type: 'item'|'outlet', id }
    rep: store.get('rep'),   // выбранный ТП администратора
    sv: store.get('sv'),
    planTab: 'new',
    todoOnly: false,
    page: 1,
    evFilter: 'all',
    q: '',
    seq: 0,
  };
  const isAdmin = () => !!(S.me && S.me.is_admin);
  /** Администратор или супервайзер (сотрудник): выбор ТП, сводка, заявки */
  const isStaff = () => !!(S.me && (S.me.is_staff || S.me.is_admin));
  const activeRep = () => (isStaff() ? S.rep || S.me.rep_id : S.me && S.me.rep_id);
  const repQ = () => (isStaff() && activeRep() ? `?rep=${encodeURIComponent(activeRep())}` : '');
  const repName = (id) => (S.me && S.me.reps.find((r) => r.rep_id === id) || {}).rep_name || '';

  // ---------------------------------------------------------------- общие элементы
  function header(title, sub) { el.title.textContent = title; el.sub.textContent = sub || ''; document.title = `${title} · metrix`; }
  function state(iconName, title, text, action, tone) {
    return h('div', { class: 'state' },
      h('div', { class: `state-icon${tone ? ' is-' + tone : ''}` }, icon(iconName)),
      h('h2', { text: title }), text ? h('p', { text }) : null, action || null);
  }
  const skeleton = (n = 4) => h('div', { class: 'stack' }, Array.from({ length: n }, () => h('div', { class: 'skeleton' })));
  function mount(...nodes) { el.view.replaceChildren(...nodes.flat(Infinity).filter((n) => n != null && n !== false)); }
  function errorView(e, retry) {
    return state(e.status === 403 ? 'alert' : 'alert', e.status === 403 ? 'Нет доступа' : 'Не удалось загрузить', e.message,
      retry ? h('button', { class: 'btn', type: 'button', onclick: retry }, 'Повторить') : null, 'error');
  }
  let toastTimer;
  function toast(text, isError) {
    el.toast.textContent = text;
    el.toast.classList.toggle('is-error', !!isError);
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, isError ? 4500 : 2400);
  }
  function statusDot(status) {
    const s = STATUS[status];
    return h('span', { class: `status-dot${status ? ' st-' + status : ''}`, title: s ? STATUS_LONG[status] : 'Не отмечено' }, icon(s ? s.icon : 'dash'));
  }
  function setBar(span, value) { requestAnimationFrame(() => { span.style.width = `${Math.max(0, Math.min(100, value * 100))}%`; }); }

  // ---------------------------------------------------------------- нижний лист
  function openSheet(title, body) {
    el.sheetTitle.textContent = title;
    el.sheetBody.replaceChildren(body);
    el.sheet.hidden = false; el.backdrop.hidden = false;
    syncBack();
  }
  function closeSheet() { el.sheet.hidden = true; el.backdrop.hidden = true; syncBack(); }
  el.backdrop.addEventListener('click', closeSheet);

  function repPicker(onPick, current) {
    const groups = new Map();
    for (const r of S.me.reps) groups.set(r.supervisor_id, [...(groups.get(r.supervisor_id) || []), r]);
    return h('div', null, [...groups.entries()].sort().map(([sv, reps]) => [
      h('div', { class: 'section-title', text: `Команда ${sv}` }),
      h('div', { class: 'rep-grid' }, reps.map((r) =>
        h('button', { class: `rep-btn${r.rep_id === current ? ' is-active' : ''}`, type: 'button', onclick: () => onPick(r.rep_id) },
          h('b', { text: r.rep_id }), h('span', { text: r.rep_name })))),
    ]));
  }

  function pickRepForAdmin() {
    openSheet('Работать как ТП', repPicker((rep) => {
      S.rep = rep; store.set('rep', rep); closeSheet(); tapHaptic();
      S.stack = [];
      if (S.tab === 'team' || S.tab === 'events' || S.tab === 'requests') S.tab = 'plan';
      render();
    }, activeRep()));
  }

  function requestRep(repId) {
    const body = h('div', { class: 'stack' },
      h('p', { class: 'muted', text: `Вы выбираете ${repId} · ${repName(repId)}. Администратор подтвердит выбор — после этого откроется план.` }),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn', type: 'button', onclick: closeSheet }, 'Отмена'),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async (ev) => {
          ev.currentTarget.disabled = true;
          try {
            const r = await api('/request', { method: 'POST', body: { rep_id: repId } });
            haptic('success');
            closeSheet();
            toast(r.admins_notified ? 'Заявка отправлена администратору' : 'Заявка сохранена. Попросите администратора открыть раздел «Заявки».');
            await loadMe();
            render();
          } catch (e) {
            haptic('error'); toast(e.message, true); ev.currentTarget.disabled = false;
          }
        } }, 'Отправить заявку')));
    openSheet('Подтвердите выбор', body);
  }

  // ---------------------------------------------------------------- навигация
  function syncBack() {
    if (!tg || !tg.BackButton) return;
    if (S.stack.length || !el.sheet.hidden) tg.BackButton.show(); else tg.BackButton.hide();
  }
  function back() {
    if (!el.sheet.hidden) return closeSheet();
    if (S.stack.length) { S.stack.pop(); render(); }
  }
  function push(screen) { S.stack.push(screen); tapHaptic(); render(); window.scrollTo(0, 0); }
  function goTab(tab) {
    if (S.tab === tab && !S.stack.length) return;
    S.tab = tab; S.stack = []; S.page = 1; store.set('tab', tab); tapHaptic(); render(); window.scrollTo(0, 0);
  }

  function tabsFor() {
    const tp = [['plan', 'План', 'plan'], ['outlets', 'Точки', 'pin']];
    if (!isStaff()) return [...tp, ['model', 'Модель', 'chart']];
    return [['team', 'Сводка', 'team'], ...tp, ['events', 'Отметки', 'feed'], ['requests', 'Заявки', 'inbox'], ['model', 'Модель', 'chart']];
  }
  function renderTabs() {
    const onboarding = !isStaff() && !S.me.rep_id;
    el.tabs.hidden = onboarding;
    el.app.classList.toggle('no-tabs', onboarding);
    if (onboarding) return;
    el.tabs.replaceChildren(...tabsFor().map(([id, label, ic]) =>
      h('button', { class: `tab${S.tab === id ? ' is-active' : ''}`, type: 'button', 'aria-current': S.tab === id ? 'page' : null, onclick: () => goTab(id) },
        icon(ic), label,
        id === 'requests' && S.me.pending_count ? h('span', { class: 'dot', text: String(S.me.pending_count) }) : null)));
  }
  function renderChip() {
    const rep = activeRep();
    const chip = el.repChip;
    chip.hidden = !(isStaff() || rep);
    chip.replaceChildren();
    chip.onclick = null;
    if (isStaff()) {
      chip.append(rep ? rep : 'Выбрать ТП', icon('down'));
      chip.onclick = pickRepForAdmin;
      chip.setAttribute('aria-label', rep ? `Работаю как ${rep}. Сменить ТП` : 'Выбрать ТП');
    } else if (rep) {
      chip.append(rep);
      if (!S.me.locked) { chip.append(icon('down')); chip.onclick = () => openSheet('Сменить ТП', repPicker(requestRep, rep)); }
      chip.setAttribute('aria-label', `Вы — ${rep}`);
    }
  }

  // ---------------------------------------------------------------- экраны
  async function render() {
    const seq = ++S.seq;
    const fresh = () => seq === S.seq; // устаревший ответ не перерисовывает новый экран
    renderTabs(); renderChip(); syncBack();
    el.refresh.hidden = false;

    if (!isStaff() && !S.me.rep_id) return onboarding(fresh);
    const top = S.stack[S.stack.length - 1];
    if (top && top.type === 'item') return itemScreen(top.id, fresh);
    if (top && top.type === 'outlet') return outletScreen(top.id, fresh);
    if (!activeRep() && (S.tab === 'plan' || S.tab === 'outlets')) return chooseRepAdmin();
    return ({ plan: planScreen, outlets: outletsScreen, team: teamScreen, events: eventsScreen, requests: requestsScreen, model: modelScreen }[S.tab] || planScreen)(fresh);
  }

  function chooseRepAdmin() {
    header(S.tab === 'plan' ? 'План ТП' : 'Точки', 'Администратор');
    mount(state('user', 'Выберите ТП', 'Администратор может открыть план любого торгового представителя и отмечать за него.',
      h('button', { class: 'btn btn-primary', type: 'button', onclick: pickRepForAdmin }, 'Выбрать ТП')));
  }

  // --- вход для нового пользователя
  function onboarding() {
    const req = S.me.request;
    if (req && req.status === 'pending') {
      header('Заявка отправлена', S.me.user.name || '');
      return mount(state('hourglass', `Ждём подтверждения: ${req.requested_rep_id}`,
        `${repName(req.requested_rep_id)}. Администратор проверит заявку, бот пришлёт сообщение, а план откроется здесь.`,
        h('div', { class: 'stack', style: { width: '100%', maxWidth: '320px' } },
          h('button', { class: 'btn btn-primary btn-block', type: 'button', onclick: async () => { await loadMe(); render(); } }, 'Проверить статус'),
          h('button', { class: 'btn btn-ghost btn-block', type: 'button', onclick: () => openSheet('Выбрать другой ТП', repPicker(requestRep, req.requested_rep_id)) }, 'Выбрать другой ТП')),
        'warn'));
    }
    header('Добро пожаловать', 'Выберите свой код ТП');
    mount(
      req && req.status === 'rejected' ? h('p', { class: 'note', text: 'Прошлая заявка отклонена. Выберите свой код ещё раз или свяжитесь с администратором.' }) : null,
      !S.me.admins_configured ? h('p', { class: 'note', text: 'Администраторы бота ещё не настроены — заявку некому подтвердить.' }) : null,
      h('p', { class: 'muted small', style: { margin: '8px 2px 0' }, text: 'Выберите себя в списке. Администратор подтвердит выбор, после этого откроются план и точки.' }),
      repPicker(requestRep, null));
  }

  // --- план ТП: как на сайте — «Рекомендовать», «Уже продаются», «Не предлагать»
  async function planScreen(fresh) {
    const rep = activeRep();
    header('Мой план', `${rep} · ${repName(rep)}`);
    mount(skeleton());
    let d;
    try { d = await api(`/plan${repQ()}`); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    if (isStaff()) header('План ТП', `${d.rep.rep_id} · ${d.rep.rep_name}`);
    const sm = d.summary;
    const total = d.items.length;

    const done = h('span'), touched = h('span', { class: 'touched' });
    setBar(done, total ? d.done / total : 0); setBar(touched, total ? d.touched / total : 0);
    const summary = h('section', { class: 'card' },
      h('dl', { class: 'facts' },
        fact('Точек', nf.format(sm.outlets)),
        fact('Новых постановок', nf.format(sm.new_count)),
        fact('Выгода новых', money(sm.potential_kzt)),
        fact('Текущие, кг', `${nf.format(sm.current_kg)} кг`)),
      total ? h('div', { class: 'progress-line' },
        h('span', { class: 'small' }, 'Поставлено ', h('b', { class: 'num', text: `${d.done} из ${total}` }), h('span', { class: 'muted', text: ` · отмечено ${d.touched}` })),
        h('div', { class: 'bar' }, touched, done)) : null);

    const tabs = [['new', 'Рекомендовать', sm.new_count], ['current', 'Уже продаются', sm.current_count], ['stop', 'Не предлагать', sm.dns_count]];
    const body = h('div');
    const segs = h('div', { class: 'segments', role: 'tablist' }, tabs.map(([id, label, n]) =>
      h('button', { class: 'seg', type: 'button', role: 'tab', 'data-f': id, onclick: () => { S.planTab = id; S.page = 1; tapHaptic(); draw(); } },
        label, h('span', { class: 'count', text: nf.format(n) }))));
    const draw = () => {
      segs.querySelectorAll('.seg').forEach((b) => { const on = b.dataset.f === S.planTab; b.classList.toggle('is-active', on); b.setAttribute('aria-selected', String(on)); });
      if (S.planTab === 'current') return body.replaceChildren(currentList(d.current));
      if (S.planTab === 'stop') return body.replaceChildren(stopList(d.do_not_sell));
      const items = d.items.filter((p) => !S.todoOnly || !p.status);
      const toggle = h('label', { class: 'switch-row' },
        h('input', { type: 'checkbox', checked: S.todoOnly ? true : null, onchange: (ev) => { S.todoOnly = ev.target.checked; tapHaptic(); draw(); } }),
        h('span', { text: 'Только без отметки' }));
      body.replaceChildren(h('div', { class: 'stack' },
        h('p', { class: 'muted small', text: 'До 15 на представителя · по ожидаемой выгоде. Нажмите строку, чтобы отметить результат.' }),
        total ? toggle : null,
        items.length ? h('div', { class: 'list' }, items.map(itemRow))
          : state(total ? 'check' : 'plan', total ? 'Всё отмечено' : 'Новых постановок нет', total ? null : 'Посмотрите «Уже продаются» и «Точки».')));
    };
    mount(h('div', { class: 'stack' }, summary, segs, body));
    draw();
  }

  function fact(label, value) { return h('div', { class: 'fact' }, h('dt', { text: label }), h('dd', { text: value })); }

  /** Длинный список частями по 50 — как постраничный вывод на сайте. */
  function paged(rows, renderRow, empty) {
    if (!rows.length) return state('plan', empty, null);
    const box = h('div', { class: 'stack' });
    const drawPage = () => {
      const shown = rows.slice(0, S.page * 50);
      box.replaceChildren(h('div', { class: 'list' }, shown.map(renderRow)),
        shown.length < rows.length
          ? h('button', { class: 'btn btn-block', type: 'button', onclick: () => { S.page++; drawPage(); } }, `Показать ещё · ${nf.format(rows.length - shown.length)}`)
          : h('p', { class: 'muted small center', text: `Всего ${nf.format(rows.length)}` }));
    };
    drawPage();
    return box;
  }
  function currentList(rows) {
    return paged(rows, (p) => h('button', { class: 'row', type: 'button', onclick: () => push({ type: 'outlet', id: p.outlet_id }) },
      h('span', { class: 'row-main' },
        h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: p.outlet_id }), p.sku_name),
        h('span', { class: 'row-meta', text: `${nf.format(Math.round(p.units))} шт · ${money(p.amount_kzt)} · ${nf.format(Math.round(p.kg * 10) / 10)} кг` })),
      icon('chev', 'chev')), 'Текущих отгрузок нет');
  }
  function stopList(rows) {
    return paged(rows, (p) => h('button', { class: 'row', type: 'button', onclick: () => push({ type: 'outlet', id: p.outlet_id }) },
      h('span', { class: 'status-dot st-stop' }, icon('ban')),
      h('span', { class: 'row-main' },
        h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: p.outlet_id }), p.sku_name),
        h('span', { class: 'row-meta wrap', text: p.reason || 'Причина не указана' })),
      icon('chev', 'chev')), 'Стоп-лист пуст');
  }

  function itemRow(p) {
    return h('button', { class: 'row', type: 'button', onclick: () => push({ type: 'item', id: p.id }) },
      statusDot(p.status),
      h('span', { class: 'row-main' },
        h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: p.outlet_id }), p.sku_name),
        h('span', { class: 'row-meta', text: `${units(p.units)} · выгода ${money(p.expected_value_kzt ?? p.amount_kzt)} · min_pack ${pct(p.prob_pass_min_pack)}` })),
      icon('chev', 'chev'));
  }

  // --- карточка товара и отметка
  async function itemScreen(id, fresh) {
    header('Товар', '');
    mount(skeleton(3));
    let d;
    try { d = await api(`/items/${id}${repQ()}`); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    const p = d.item;
    header(p.outlet_id, d.outlet ? [d.outlet.type, d.outlet.district].filter(Boolean).join(' · ') : '');

    const card = h('section', { class: 'card item-head' },
      h('span', { class: 'code-tag', text: p.sku_id }),
      h('h2', { class: 'item-name', text: p.sku_name }),
      h('div', { class: 'item-sub', text: p.sku_group || '' }),
      h('dl', { class: 'metrics' },
        h('div', { class: 'metric' }, h('dt', { text: 'Объём' }), h('dd', { text: units(p.units) })),
        h('div', { class: 'metric' }, h('dt', { text: 'Сумма в месяц' }), h('dd', { text: money(p.amount_kzt) })),
        h('div', { class: 'metric' }, h('dt', { text: 'Продаст min_pack' }), h('dd', { text: pct(p.prob_pass_min_pack) })),
        h('div', { class: 'metric' }, h('dt', { text: 'Выгода' }), h('dd', { text: money(p.expected_value_kzt) }))),
      p.reason ? h('div', { class: 'reason' }, h('b', { text: 'Почему рекомендуем' }), p.reason) : null);

    const buttons = Object.entries(STATUS).map(([st, s]) =>
      h('button', { class: `act${p.status === st ? ' is-current' : ''}`, type: 'button', 'data-status': st, 'aria-pressed': p.status === st ? 'true' : 'false',
        onclick: () => mark(p.id, st, buttons) },
        icon(s.icon), s.label, p.status === st && st !== 'placed' ? icon('check', 'tick') : null));

    const hist = d.history.length
      ? h('ul', { class: 'list bullets' }, d.history.map((e) => h('li', null, h('span', { text: STATUS_LONG[e.status] }), h('span', { text: when(e.created_at) }))))
      : null;

    mount(h('div', { class: 'stack' },
      card,
      h('div', { class: 'section-title', text: p.status ? `Результат: ${STATUS_LONG[p.status]}` : 'Отметьте результат визита' }),
      h('div', { class: 'actions' }, buttons),
      hist ? h('div', { class: 'section-title', text: 'История отметок' }) : null, hist,
      h('button', { class: 'btn btn-ghost btn-block', type: 'button', onclick: () => push({ type: 'outlet', id: p.outlet_id }) },
        icon('pin'), `Открыть точку ${p.outlet_id}`)));
  }

  async function mark(itemId, status, buttons) {
    const key = (crypto.randomUUID && crypto.randomUUID()) || `${Date.now()}-${Math.random().toString(16).slice(2)}`; // ключ повтора нажатия
    buttons.forEach((b) => { b.disabled = true; });
    const send = () => api(`/items/${itemId}/events${repQ()}`, { method: 'POST', body: { status, key } });
    try {
      let r;
      try { r = await send(); } catch (e) { if (e.status === 0) r = await send(); else throw e; } // повтор с тем же ключом не создаёт дубль
      haptic('success');
      toast(r.duplicate ? `Уже отмечено: ${r.label}` : `Сохранено: ${r.label}. Супервайзер видит отметку.`);
      render();
    } catch (e) {
      haptic('error');
      toast(e.message, true);
      buttons.forEach((b) => { b.disabled = false; });
    }
  }

  // --- точки и поиск: ТП (для администратора), точка по коду, товар в плане — как поиск на сайте
  async function outletsScreen(fresh) {
    const rep = activeRep();
    header('Точки и поиск', `${rep} · ${repName(rep)}`);
    const input = h('input', { class: 'input', type: 'search', inputmode: 'search', autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'search',
      placeholder: isStaff() ? 'Точка 0047, товар S19, ТП R01' : 'Точка 0047 или товар', 'aria-label': 'Поиск по точке или товару', value: S.q || null });
    const results = h('div');
    const listBox = h('div', null, skeleton(4));
    const listWrap = h('div', null, h('div', { class: 'section-title', text: 'Точки с новыми постановками' }), listBox);
    let timer, qseq = 0;
    const runSearch = async () => {
      const q = input.value.trim();
      S.q = q;
      listWrap.hidden = !!q;
      if (!q) return results.replaceChildren();
      const my = ++qseq;
      let r;
      try { r = await api(`/search?q=${encodeURIComponent(q)}${isStaff() ? `&rep=${encodeURIComponent(activeRep())}` : ''}`); }
      catch (e) { if (my === qseq) results.replaceChildren(errorView(e)); return; }
      if (my !== qseq || !fresh()) return;
      const blocks = [];
      if (r.reps.length) blocks.push(h('div', { class: 'section-title', text: 'Торговые представители' }), h('div', { class: 'list' }, r.reps.map((x) =>
        h('button', { class: 'row', type: 'button', onclick: () => { S.rep = x.rep_id; store.set('rep', x.rep_id); S.q = ''; S.tab = 'plan'; S.stack = []; tapHaptic(); render(); } },
          h('span', { class: 'status-dot' }, icon('user')),
          h('span', { class: 'row-main' }, h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: x.rep_id }), x.rep_name),
            h('span', { class: 'row-meta', text: `Команда ${x.supervisor_id} · открыть план` })),
          icon('chev', 'chev')))));
      if (r.outlets.length) blocks.push(h('div', { class: 'section-title', text: 'Точки' }), h('div', { class: 'list' }, r.outlets.map((o) =>
        h('button', { class: 'row', type: 'button', onclick: () => push({ type: 'outlet', id: o.outlet_id }) },
          h('span', { class: 'status-dot' }, icon('pin')),
          h('span', { class: 'row-main' }, h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: o.outlet_id }), o.type || 'Точка'),
            h('span', { class: 'row-meta', text: [o.district, o.rep_id !== r.rep_id ? `ТП ${o.rep_id}` : null].filter(Boolean).join(' · ') })),
          icon('chev', 'chev')))));
      if (r.items.length) blocks.push(h('div', { class: 'section-title', text: `Товар в плане ${r.rep_id}` }), h('div', { class: 'list' }, r.items.map((p) =>
        h('button', { class: 'row', type: 'button', onclick: () => push(p.action === 'new' ? { type: 'item', id: p.id } : { type: 'outlet', id: p.outlet_id }) },
          h('span', { class: `status-dot ${p.action === 'do_not_sell' ? 'st-stop' : ''}` }, icon(p.action === 'new' ? 'plus' : p.action === 'do_not_sell' ? 'ban' : 'box')),
          h('span', { class: 'row-main' }, h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: p.outlet_id }), p.sku_name),
            h('span', { class: 'row-meta', text: `${ACTION[p.action]} · ${nf.format(Math.round(p.units))} шт · ${money(p.amount_kzt)}` })),
          icon('chev', 'chev')))));
      results.replaceChildren(...(blocks.length ? blocks : [state('search', `По запросу «${q}» ничего нет`, isStaff() ? 'Код точки (0047), код или название товара, код ТП (R05).' : 'Код своей точки (0047), код или название товара.')]));
    };
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(runSearch, 300); });
    const form = h('form', { class: 'search-form', role: 'search', onsubmit: (ev) => { ev.preventDefault(); clearTimeout(timer); input.blur(); runSearch(); } },
      icon('search', 'search-icon'), input);
    mount(h('div', { class: 'stack' }, form, results, listWrap));
    if (S.q) runSearch();
    let d;
    try { d = await api(`/outlets${repQ()}`); } catch (e) { return fresh() && listBox.replaceChildren(errorView(e, render)); }
    if (!fresh()) return;
    if (!d.outlets.length) return listBox.replaceChildren(state('pin', 'Нет точек с новыми постановками', 'Найдите любую свою точку по коду в поиске.'));
    listBox.replaceChildren(h('div', { class: 'list' }, d.outlets.map((o) =>
      h('button', { class: 'row', type: 'button', onclick: () => push({ type: 'outlet', id: o.outlet_id }) },
        h('span', { class: 'row-main' },
          h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: o.outlet_id }), o.type || 'Точка'),
          h('span', { class: 'row-meta', text: o.district || '' })),
        h('span', { class: 'row-side' }, h('span', { class: `badge${o.touched === o.total ? ' st-placed' : ''}`, text: `${o.touched}/${o.total}` })),
        icon('chev', 'chev')))));
  }

  // --- карточка точки: как на сайте — профиль покупок, история и двойники, план по товарам
  async function outletScreen(id, fresh) {
    header(id, '');
    mount(skeleton(3));
    let d;
    try { d = await api(`/outlets/${encodeURIComponent(id)}${repQ()}`); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    const o = d.outlet;
    header(`${o.outlet_id} · ${o.type || 'Точка'}`, [o.district && `Район ${o.district}`, o.locality].filter(Boolean).join(' · '));

    const head = h('section', { class: 'card' },
      h('div', { class: 'tags' },
        h('span', { class: `badge ${o.is_key_account ? 'badge-accent' : ''}`, text: o.is_key_account ? 'Ключевой клиент' : 'Торговая точка' }),
        d.is_new ? h('span', { class: 'badge badge-warn', text: 'Новая точка' }) : null,
        h('span', { class: 'badge', text: `ТП ${o.rep_id}${o.rep_name ? ' ' + o.rep_name : ''}` })),
      h('dl', { class: 'facts' },
        fact('Оборот в месяц', money(o.monthly_revenue_kzt)),
        fact('Площадь · кассы', `${o.area_m2 != null ? nf.format(o.area_m2) : '—'} м² · ${o.checkouts ?? '—'}`),
        fact('Заказов · активных SKU', `${nf.format(o.n_orders_total || 0)} · ${nf.format(o.n_active_skus || 0)}`),
        fact('Открыта', o.opened_at ? new Date(o.opened_at).toLocaleDateString('ru-RU') : '—')),
      h('p', { class: 'profile-text', text: d.traffic_profile }));

    const shares = Object.entries(o.basket_shares || {}).sort((a, b) => b[1] - a[1]);
    const basket = h('section', { class: 'card' },
      h('h3', { class: 'card-title', text: 'Профиль покупок' }),
      h('p', { class: 'muted small', text: 'Доли продаж по товарным группам' }),
      shares.length ? h('div', { class: 'hbars' }, shares.map(([g, v]) => {
        const fill = h('i'); setBar(fill, v);
        return h('div', { class: 'hbar' }, h('span', { text: g }), h('div', { class: 'hbar-track' }, fill), h('b', { class: 'num', text: pct(v) }));
      })) : h('p', { class: 'muted small', text: 'Нет истории продаж — профиль по похожим точкам.' }));

    const own = Math.max(0, Math.min(1, Number(o.calibration_weight) || 0));
    const ownBar = h('i'); setBar(ownBar, own);
    const calib = h('section', { class: 'card' },
      h('h3', { class: 'card-title', text: 'История и похожие точки' }),
      h('p', { class: 'muted small', text: 'Из чего складывается прогноз по этой точке' }),
      h('div', { class: 'split' }, h('span', null, 'Собственные продажи ', h('b', { class: 'num', text: pct(own) })), h('span', null, 'Двойники ', h('b', { class: 'num', text: pct(1 - own) }))),
      h('div', { class: 'split-track' }, ownBar),
      d.similar.length ? h('ul', { class: 'twins' }, d.similar.map((t) => {
        const inner = [h('span', { class: 'code-tag', text: t.outlet_id }), h('span', { class: 'twin-type', text: t.type || '—' }),
          h('span', { class: 'num muted', text: `сходство ${pct(t.similarity)}` })];
        return h('li', null, t.can_open
          ? h('button', { class: 'twin', type: 'button', onclick: () => push({ type: 'outlet', id: t.outlet_id }) }, inner, icon('chev', 'chev'))
          : h('div', { class: 'twin' }, inner));
      })) : h('p', { class: 'muted small', text: 'Похожих точек нет.' }));

    // План по товарам: фильтры по решению ядра и группе, поиск
    const groups = [...new Set(d.skus.map((s) => s.sku_group).filter(Boolean))].sort();
    const counts = { all: d.skus.length, new: 0, current: 0, do_not_sell: 0 };
    d.skus.forEach((s) => { if (s.action) counts[s.action]++; });
    const f = { action: 'all', group: 'all', q: '' };
    const skuBox = h('div');
    const actSegs = h('div', { class: 'segments' }, [['all', 'Все'], ['new', 'Новые'], ['current', 'Текущие'], ['do_not_sell', 'Не продавать']].map(([k, label]) =>
      h('button', { class: `seg${k === 'all' ? ' is-active' : ''}`, type: 'button', 'data-f': k, onclick: (ev) => {
        f.action = k; tapHaptic(); actSegs.querySelectorAll('.seg').forEach((b) => b.classList.toggle('is-active', b === ev.currentTarget)); drawSkus();
      } }, label, h('span', { class: 'count', text: String(counts[k]) }))));
    const groupSel = h('select', { class: 'select', 'aria-label': 'Группа товара', onchange: (ev) => { f.group = ev.target.value; drawSkus(); } },
      h('option', { value: 'all', text: 'Все группы' }), groups.map((g) => h('option', { value: g, text: g })));
    const skuSearch = h('input', { class: 'input input-sm', type: 'search', placeholder: 'Найти товар', 'aria-label': 'Найти товар', oninput: (ev) => { f.q = ev.target.value.trim().toLowerCase(); drawSkus(); } });
    function drawSkus() {
      const rows = d.skus.filter((s) => (f.action === 'all' || s.action === f.action) && (f.group === 'all' || s.sku_group === f.group)
        && (!f.q || s.sku_name.toLowerCase().includes(f.q) || s.sku_id.toLowerCase().includes(f.q)));
      skuBox.replaceChildren(rows.length ? h('div', { class: 'list' }, rows.map((s) => {
        const meta = [s.category, s.units != null ? `${nf.format(Math.round(s.units))} шт/мес` : null, s.amount_kzt ? money(s.amount_kzt) : null].filter(Boolean).join(' · ');
        const inner = [
          h('span', { class: 'row-main' },
            h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: s.sku_id }), s.sku_name),
            h('span', { class: 'row-meta', text: meta || s.sku_group }),
            s.action === 'do_not_sell' && s.reason ? h('span', { class: 'row-meta wrap', text: s.reason }) : null,
            h('span', { class: 'row-badges' },
              h('span', { class: `badge act-${s.action || 'none'}`, text: s.action ? ACTION[s.action] : 'Нет в плане' }),
              s.status ? h('span', { class: `badge st-${s.status}`, text: STATUS_LONG[s.status] }) : null))];
        return s.plan_item_id
          ? h('button', { class: 'row', type: 'button', onclick: () => push({ type: 'item', id: s.plan_item_id }) }, inner, icon('chev', 'chev'))
          : h('div', { class: 'row' }, inner);
      })) : state('search', 'Товаров не найдено', null));
    }
    drawSkus();

    mount(h('div', { class: 'stack' },
      d.foreign ? h('p', { class: 'note', text: `Точка закреплена за ${o.rep_id}.` }) : null,
      head,
      h('div', { class: 'section-title', text: `Предложить новое · ${d.new.length}` }),
      d.new.length ? h('div', { class: 'list' }, d.new.map(itemRow)) : h('p', { class: 'muted small', text: 'В плане нет новых товаров для этой точки.' }),
      h('div', { class: 'section-title', text: 'Аналитика точки' }),
      basket, calib,
      h('div', { class: 'section-title', text: `План по товарам · ${d.skus.length} SKU` }),
      h('div', { class: 'sku-tools' }, skuSearch, groupSel),
      actSegs, skuBox));
  }

  // --- сотрудник: сводка выбранных групп — объединённые группы, сравнение со средним, рекомендации (как на сайте)
  const PRIO = { high: 'Высокий', medium: 'Средний', low: 'Низкий' };
  async function teamScreen(fresh) {
    header('Сводка', isAdmin() ? 'Администратор · все группы' : 'Супервайзер · ваши группы');
    mount(skeleton());
    const saved = (() => { try { return JSON.parse(store.get('groups') || 'null'); } catch { return null; } })();
    const q = Array.isArray(saved) && saved.length ? `?groups=${encodeURIComponent(saved.join(','))}` : '';
    let d;
    try { d = await api(`/admin/overview${q}`); }
    catch (e) {
      if (q && (e.status === 403 || e.status === 409)) { store.set('groups', null); return render(); } // группы изменились
      return fresh() && mount(errorView(e, render));
    }
    if (!fresh()) return;
    if (!d.available.length) return mount(state('team', 'Нет назначенных групп', 'Попросите администратора назначить вам группы в рабочем месте → «Доступ».'));
    const sel = new Set(d.groups);
    const segs = h('div', { class: 'segments' }, d.available.map((g) =>
      h('button', { class: `seg${sel.has(g.supervisor_id) ? ' is-active' : ''}`, type: 'button', 'aria-pressed': sel.has(g.supervisor_id) ? 'true' : 'false',
        onclick: () => {
          if (sel.has(g.supervisor_id) && sel.size === 1) return toast('Нужна хотя бы одна группа');
          sel.has(g.supervisor_id) ? sel.delete(g.supervisor_id) : sel.add(g.supervisor_id);
          store.set('groups', JSON.stringify([...sel])); tapHaptic(); render();
        } },
        g.supervisor_name && g.supervisor_name !== g.supervisor_id ? `${g.supervisor_id} · ${g.supervisor_name}` : g.supervisor_id)));
    const t = d.totals;
    header('Сводка', `${d.groups.length > 1 ? `Вместе: ${d.groups.join(' + ')}` : d.groups[0]} · январь–февраль 2027`);
    const progress = h('span'); setBar(progress, t.completion || 0);

    const recs = d.recommendations.slice(0, 5).map((r) => h('article', { class: 'rec' },
      h('div', { class: 'rec-top' }, h('span', { class: `badge prio-${r.priority}`, text: PRIO[r.priority] }),
        r.impact_kzt ? h('b', { class: 'num', text: money(r.impact_kzt) }) : null),
      h('h3', { class: 'rec-title', text: r.title }),
      h('p', { class: 'muted small', text: r.detail }),
      h('p', { class: 'small', text: r.action }),
      (r.rep_id || r.outlet_id) ? h('div', { class: 'rec-links' },
        r.outlet_id ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => push({ type: 'outlet', id: r.outlet_id }) }, icon('pin'), r.outlet_id) : null,
        r.rep_id ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => openRepPlan(r.rep_id) }, icon('plan'), `План ${r.rep_id}`) : null) : null));

    const cmp = new Map(d.comparison.map((c) => [c.supervisor_id, c]));
    const maxC = Math.max(0.05, ...d.teams.map((x) => x.completion || 0));
    const teams = d.teams.map((x) => {
      const c = cmp.get(x.supervisor_id);
      const fill = h('i'); setBar(fill, (x.completion || 0) / maxC);
      const avg = d.teams.length > 1 ? h('em', { class: 'avg-mark' }) : null;
      if (avg) avg.style.left = `${Math.min(100, (d.average.completion / maxC) * 100)}%`;
      const dpp = c && d.teams.length > 1 ? c.completion_pp : null;
      return h('div', { class: 'team-row' },
        h('div', { class: 'team-head' }, h('b', { text: x.supervisor_id }), h('span', { class: 'muted small', text: `${x.rep_count} ТП · выгода на ТП ${money(x.per_rep.expected_kzt)}` })),
        h('div', { class: 'hbar' }, h('span', { text: `${x.done}/${x.new_count}` }), h('div', { class: 'hbar-track' }, fill, avg), h('b', { class: 'num', text: pct(x.completion) })),
        dpp != null ? h('p', { class: `small ${dpp > 0 ? 'positive' : dpp < 0 ? 'negative' : 'muted'}`, text: `${dpp > 0 ? '+' : ''}${dpp} п.п. к среднему · отказы ${x.refusal_rate == null ? '—' : pct(x.refusal_rate)}` }) : null);
    });

    mount(h('div', { class: 'stack' },
      d.available.length > 1 ? h('p', { class: 'muted small', text: 'Отметьте несколько групп — они считаются вместе.' }) : null,
      d.available.length > 1 ? segs : null,
      h('dl', { class: 'kpis' },
        h('div', { class: 'kpi' }, h('dt', { text: 'Текущие отгрузки' }), h('dd', { text: money(t.current_kzt) }), h('p', { class: 'kpi-note', text: `${nf.format(Math.round(t.current_kg))} кг в месяц` })),
        h('div', { class: 'kpi' }, h('dt', { text: 'Потенциал новых' }), h('dd', { class: 'positive', text: `+${money(t.potential_kzt)}` }), h('p', { class: 'kpi-note', text: `${t.new_count} постановок` })),
        h('div', { class: 'kpi' }, h('dt', { text: 'Выполнено через Telegram' }), h('dd', { text: `${t.done} / ${t.new_count} · ${pct(t.completion)}` }), h('div', { class: 'mini-bar' }, progress)),
        h('div', { class: 'kpi' }, h('dt', { text: 'Не выполнено' }), h('dd', { text: money(t.remaining_kzt) }), h('p', { class: 'kpi-note', text: `стоп-лист ${nf.format(t.stop_count)} пар` }))),
      h('div', { class: 'section-title', text: 'Что сделать в первую очередь' }),
      recs.length ? h('div', { class: 'stack' }, recs) : h('p', { class: 'muted small', text: 'Особых действий не требуется.' }),
      h('div', { class: 'section-title', text: d.teams.length > 1 ? 'Команды: выполнение и среднее' : 'Выполнение команды' }),
      h('section', { class: 'card' }, teams, d.teams.length > 1 ? h('p', { class: 'muted small', text: 'Чёрная отметка — среднее по выбранным группам.' }) : null),
      h('div', { class: 'section-title', text: `Торговые представители · ${d.reps.length}` }),
      h('div', { class: 'list' }, [...d.reps].sort((a, b) => b.remaining_kzt - a.remaining_kzt).map((r) => {
        const bar = h('span'); setBar(bar, r.new_count ? r.done / r.new_count : 0);
        return h('button', { class: 'row', type: 'button', onclick: () => openRepPlan(r.rep_id) },
          h('span', { class: 'row-main' },
            h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: r.rep_id }), r.rep_name),
            h('span', { class: 'row-meta', text: `${r.supervisor_id} · поставлено ${r.done}/${r.new_count} · не выполнено ${money(r.remaining_kzt)}` }),
            h('span', { class: 'mini-bar' }, bar)),
          icon('chev', 'chev'));
      })),
      siteLink()));
  }
  function openRepPlan(repId) { S.rep = repId; store.set('rep', repId); S.tab = 'plan'; S.stack = []; tapHaptic(); render(); }

  // --- администратор: отметки из поля — фильтр и причины отказов, как на сайте
  async function eventsScreen(fresh) {
    header('Отметки из поля', 'Последние 100 по всем ТП');
    mount(skeleton(5));
    let list;
    try { list = await api('/admin/events?limit=100'); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    if (!list.length) return mount(state('feed', 'Отметок пока нет', 'Как только ТП отметит результат визита, он появится здесь.'));
    const refused = list.filter((e) => e.status !== 'placed');
    const reasons = h('section', { class: 'card' }, h('h3', { class: 'card-title', text: 'Причины отказов' }),
      h('div', { class: 'hbars' }, [['rejected_space', 'Нет места'], ['rejected_price', 'Цена'], ['revisit', 'Перенос визита']].map(([st, label]) => {
        const v = refused.length ? list.filter((e) => e.status === st).length / refused.length : 0;
        const fill = h('i', { class: `fill-${st}` }); setBar(fill, v);
        return h('div', { class: 'hbar' }, h('span', { text: label }), h('div', { class: 'hbar-track' }, fill), h('b', { class: 'num', text: pct(v) }));
      })),
      h('p', { class: 'muted small', text: `Поставил ${list.length - refused.length} · отказов и переносов ${refused.length}` }));
    const box = h('div');
    const draw = () => {
      const rows = list.filter((e) => S.evFilter === 'all' || (S.evFilter === 'placed' ? e.status === 'placed' : e.status !== 'placed'));
      segs.querySelectorAll('.seg').forEach((b) => b.classList.toggle('is-active', b.dataset.f === S.evFilter));
      box.replaceChildren(rows.length ? h('div', { class: 'list' }, rows.map((e) =>
        h('div', { class: 'row' },
          statusDot(e.status),
          h('span', { class: 'row-main' },
            h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: e.outlet_id }), e.sku_name),
            h('span', { class: 'row-meta', text: `${e.rep_id} · ${e.rep_name} · ${STATUS_LONG[e.status]}` })),
          h('span', { class: 'row-side num', text: when(e.created_at) })))) : state('feed', 'Нет отметок с этим статусом', null));
    };
    const segs = h('div', { class: 'segments' }, [['all', 'Все'], ['placed', 'Поставил'], ['refused', 'Отказы']].map(([k, label]) =>
      h('button', { class: 'seg', type: 'button', 'data-f': k, onclick: () => { S.evFilter = k; tapHaptic(); draw(); } }, label)));
    mount(h('div', { class: 'stack' }, reasons, segs, box));
    draw();
  }

  // --- анализ модели: как на сайте — ошибка по группам против базового решения, факты, промахи
  async function modelScreen(fresh) {
    header('Анализ модели', 'Проверка на val_pairs');
    mount(skeleton(4));
    let m;
    try { m = await api('/model'); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    header('Анализ модели', `${m.engine || 'Модель'} · ${nf.format(m.n_pairs)} пар`);
    const x = (v, dgt = 2) => (v == null ? '—' : `${Number(v).toLocaleString('ru-RU', { minimumFractionDigits: dgt, maximumFractionDigits: dgt })}×`);
    const scale = Math.max(4, ...m.groups.map((g) => Math.max(g.fold_error || 0, g.baseline || 0)));
    const summary = h('dl', { class: 'kpis' },
      h('div', { class: 'kpi' }, h('dt', { text: 'Ошибка модели' }), h('dd', { text: x(m.fold_error) }),
        h('p', { class: 'kpi-note', text: `базовое решение ${x(m.baseline_fold_error)}` })),
      h('div', { class: 'kpi' }, h('dt', { text: 'WAPE' }), h('dd', { text: pct(m.wape) }),
        h('p', { class: 'kpi-note', text: 'чем меньше, тем лучше' })));
    const chart = h('section', { class: 'card' },
      h('h3', { class: 'card-title', text: 'Ошибка по товарным группам' }),
      h('p', { class: 'muted small', text: 'Ошибка в разах. Чем меньше, тем лучше.' }),
      h('div', { class: 'legend' }, h('span', null, h('i', { class: 'lg-base' }), 'Базовое решение'), h('span', null, h('i'), 'Наша модель')),
      h('div', { class: 'gbars' }, m.groups.map((g) => {
        const base = h('i', { class: 'gb-base' }), mod = h('i', { class: 'gb-model' });
        setBar(base, (g.baseline || 0) / scale); setBar(mod, (g.fold_error || 0) / scale);
        return h('div', { class: 'gbar' },
          h('div', { class: 'gbar-head' }, h('span', { text: g.sku_group }), h('span', { class: 'muted small num', text: `${nf.format(g.n_pairs)} пар · WAPE ${pct(g.wape)}` })),
          h('div', { class: 'gbar-row' }, h('div', { class: 'gbar-track' }, base), h('b', { class: 'num muted', text: x(g.baseline) })),
          h('div', { class: 'gbar-row' }, h('div', { class: 'gbar-track' }, mod), h('b', { class: 'num', text: x(g.fold_error) })));
      })));
    const season = Object.entries(m.seasonality || {}).sort((a, b) => a[1] - b[1]);
    const facts = h('div', { class: 'stack' },
      m.stability ? h('section', { class: 'card' }, h('h3', { class: 'card-title', text: 'Устойчивость категорий' }),
        h('p', { class: 'big-num num', text: pct(m.stability.same_category_share) }),
        h('p', { class: 'muted small', text: `категория не изменилась за 30 дней · ARI ${Number(m.stability.mean_ari).toLocaleString('ru-RU', { maximumFractionDigits: 4 })}${m.categories ? ` · ${nf.format(m.categories.total_rows)} строк` : ''}` })) : null,
      m.clean ? h('section', { class: 'card' }, h('h3', { class: 'card-title', text: 'Очистка данных' }),
        h('p', { class: 'big-num num', text: nf.format(m.clean.raw_rows) }),
        h('p', { class: 'muted small', text: `строк отгрузок · ${nf.format(m.clean.duplicates_removed)} дублей удалено · ${nf.format(m.clean.corrupted_units_repaired)} строк восстановлено` })) : null,
      season.length ? h('section', { class: 'card' }, h('h3', { class: 'card-title', text: 'Зимняя сезонность' }),
        h('p', { class: 'muted small', text: 'Коэффициент к обычному месяцу, январь–февраль 2027' }),
        h('div', { class: 'hbars' }, season.map(([g, v]) => {
          const fill = h('i'); setBar(fill, v);
          return h('div', { class: 'hbar' }, h('span', { text: g }), h('div', { class: 'hbar-track' }, fill),
            h('b', { class: 'num', text: `${Number(v).toLocaleString('ru-RU', { maximumFractionDigits: 3 })}` }));
        }))) : null);
    const misses = m.top_errors.length ? h('div', { class: 'list' }, m.top_errors.map((e) =>
      h(isAdmin() ? 'button' : 'div', { class: 'row', type: isAdmin() ? 'button' : null, onclick: isAdmin() ? () => push({ type: 'outlet', id: e.outlet_id }) : null },
        h('span', { class: 'row-main' },
          h('span', { class: 'row-title' }, h('span', { class: 'code-tag', text: e.outlet_id }), e.sku_name),
          h('span', { class: 'row-meta', text: `${e.outlet_type || ''} · прогноз ${nf.format(e.predicted_units)} шт · факт ${nf.format(e.actual_units)} шт` }),
          h('span', { class: 'row-meta', text: `${e.direction === 'over' ? 'Перепрогноз' : 'Недопрогноз'} · ошибка ${x(e.fold_error)}` })),
        isAdmin() ? icon('chev', 'chev') : null))) : h('p', { class: 'muted small', text: 'В отчёте нет списка промахов.' });
    mount(h('div', { class: 'stack' }, summary, chart,
      h('div', { class: 'section-title', text: 'Проверенные гипотезы' }), facts,
      h('div', { class: 'section-title', text: 'Самые большие промахи' }), misses,
      m.updated_at ? h('p', { class: 'muted small center', text: `Отчёт обновлён ${new Date(m.updated_at).toLocaleString('ru-RU')}` }) : null,
      siteLink()));
  }

  /** Ссылка на сайт (тот же сервер): открывается во внешнем браузере. */
  function siteLink() {
    return h('button', { class: 'btn btn-ghost btn-block', type: 'button', onclick: () => {
      const url = `${location.origin}/`;
      try { tg ? tg.openLink(url) : window.open(url, '_blank', 'noopener'); } catch { window.open(url, '_blank', 'noopener'); }
    } }, icon('link'), 'Открыть сайт metrix');
  }

  // --- администратор: заявки
  async function requestsScreen(fresh) {
    header('Заявки', 'Привязка Telegram → ТП');
    mount(skeleton(3));
    let list;
    try { list = await api('/admin/requests'); } catch (e) { return fresh() && mount(errorView(e, render)); }
    if (!fresh()) return;
    if (S.me.pending_count !== list.length) { S.me.pending_count = list.length; renderTabs(); }
    if (!list.length) return mount(state('inbox', 'Заявок нет', 'Новые заявки появятся здесь и придут сообщением от бота.'));
    mount(h('div', { class: 'stack' }, list.map((r) => {
      const decide = async (approve, ev) => {
        const btns = ev.currentTarget.parentElement.querySelectorAll('button');
        btns.forEach((b) => { b.disabled = true; });
        try {
          await api(`/admin/requests/${r.telegram_id}`, { method: 'POST', body: { approve } });
          haptic('success');
          toast(approve ? `Подтверждено: ${r.requested_rep_id}` : 'Заявка отклонена');
          render();
        } catch (e) {
          haptic('error'); toast(e.message, true); btns.forEach((b) => { b.disabled = false; });
        }
      };
      return h('section', { class: 'card' },
        h('div', { style: { display: 'flex', gap: '12px', alignItems: 'center' } },
          h('span', { class: 'status-dot' }, icon('user')),
          h('div', { class: 'row-main' },
            h('div', { style: { fontWeight: '600' }, text: `${r.full_name || 'Без имени'}${r.username ? ' · @' + r.username : ''}` }),
            h('div', { class: 'muted small' }, 'ID ', h('span', { class: 'mono', text: String(r.telegram_id) })))),
        h('p', { style: { margin: '12px 0 0' } }, 'Хочет работать как ', h('b', { text: `${r.requested_rep_id} · ${r.requested_rep_name || ''}` }),
          r.current_rep_id ? ` (сейчас ${r.current_rep_id})` : ''),
        h('div', { class: 'btn-row' },
          h('button', { class: 'btn', type: 'button', onclick: (ev) => decide(false, ev) }, 'Отклонить'),
          h('button', { class: 'btn btn-success', type: 'button', onclick: (ev) => decide(true, ev) }, 'Подтвердить')));
    })));
  }

  // ---------------------------------------------------------------- запуск
  async function loadMe() { S.me = await api('/me'); }

  async function start() {
    el.refresh.append(icon('refresh'));
    el.refresh.addEventListener('click', async () => {
      el.refresh.classList.add('is-spinning');
      try { await loadMe(); await render(); } catch (e) { toast(e.message, true); } finally { setTimeout(() => el.refresh.classList.remove('is-spinning'), 300); }
    });

    if (tg) {
      tg.ready();
      try { tg.expand(); } catch { /* старый клиент */ }
      try { if (tg.isVersionAtLeast && tg.isVersionAtLeast('7.7')) tg.disableVerticalSwipes(); } catch { /* нет поддержки */ }
      applyTheme();
      tg.onEvent('themeChanged', applyTheme);
      if (tg.BackButton) tg.BackButton.onClick(back);
    }

    if (!initData) {
      header('metrix', '');
      el.app.classList.add('no-tabs');
      return mount(state('phone', 'Откройте через Telegram', 'Приложение работает внутри бота @mytmetrixbot: нажмите кнопку «Приложение» в чате или команду /app.'));
    }

    header('Загрузка…', '');
    mount(skeleton());
    try {
      await loadMe();
    } catch (e) {
      el.app.classList.add('no-tabs');
      header('metrix', '');
      return mount(errorView(e, () => location.reload()));
    }
    const saved = store.get('tab');
    S.tab = tabsFor().some(([id]) => id === saved) ? saved : isStaff() ? 'team' : 'plan';
    if (isStaff() && S.rep && !S.me.reps.some((r) => r.rep_id === S.rep)) { S.rep = null; store.set('rep', null); }
    render();

    // Лента и заявки администратора обновляются сами раз в 30 секунд
    setInterval(() => {
      if (document.visibilityState === 'visible' && !S.stack.length && el.sheet.hidden && (S.tab === 'events' || S.tab === 'requests')) render();
    }, 30000);
  }

  start();
})();
