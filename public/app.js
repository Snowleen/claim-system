/* Claim system front end: plain JS, hash routing, no build step. */
(() => {
  'use strict';

  // ---------------------------------------------------------------- helpers
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const ym = (d = new Date()) => ymd(d).slice(0, 7);
  const rm = (n) => (n == null ? '–' : 'RM ' + Number(n).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const monthLabel = (m) => { const [y, mo] = m.split('-').map(Number); return new Date(y, mo - 1, 1).toLocaleString('en-MY', { month: 'short', year: 'numeric' }); };
  const monthLong = (m) => { const [y, mo] = m.split('-').map(Number); return new Date(y, mo - 1, 1).toLocaleString('en-MY', { month: 'long', year: 'numeric' }); };
  const dateLabel = (s) => { if (!s) return '–'; const d = new Date(s.slice(0, 10) + 'T00:00:00'); return d.toLocaleDateString('en-MY', { day: 'numeric', month: 'short', year: 'numeric' }); };
  const sum = (rows) => rows.reduce((s, r) => s + (r.amount || 0), 0);
  const CATEGORIES = ['Phone', 'Internet', 'Mileage', 'Toll', 'Parking', 'Travel', 'Meals', 'Medical', 'Training', 'Office supplies', 'Others'];
  const STATUS_TEXT = { pending: 'Not submitted', submitted: 'Awaiting approval', approved: 'Approved', rejected: 'Rejected' };

  const state = { me: null, mailEnabled: false, rows: new Map(), companies: [] };
  const isReviewer = () => state.me && (state.me.role === 'admin' || state.me.role === 'superadmin');
  const isSuper = () => state.me && state.me.role === 'superadmin';

  async function api(method, url, body) {
    const opts = { method, headers: {} };
    if (body instanceof FormData) opts.body = body;
    else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
    const res = await fetch(url, opts);
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    if (res.status === 401 && url !== '/api/auth/login') { showLogin(); throw new Error('Please log in again.'); }
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
  }
  const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null)).toString();

  let toastTimer;
  function toast(msg, bad = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast' + (bad ? ' bad' : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), bad ? 5000 : 2800);
  }
  const fail = (e) => toast(e.message || String(e), true);

  // ---------------------------------------------------------------- modal
  const modal = $('#modal');
  function openModal(html, onSubmit) {
    $('#modal-body').innerHTML = html;
    const form = $('#modal-body form');
    if (form && onSubmit) {
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const btn = form.querySelector('[type=submit]');
        if (btn) btn.disabled = true;
        try { await onSubmit(form); } catch (e) { fail(e); } finally { if (btn) btn.disabled = false; }
      });
    }
    $('#modal-body').querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => modal.close()));
    modal.showModal();
  }
  const modalFrame = (title, body, foot) =>
    `<form><div class="modal-head"><h2>${esc(title)}</h2><button type="button" class="x" data-close>&times;</button></div>
     <div class="modal-body">${body}</div><div class="modal-foot">${foot}</div></form>`;

  function confirmBox(title, message, okText = 'Confirm', danger = false) {
    return new Promise((resolve) => {
      openModal(modalFrame(title, `<p>${esc(message)}</p>`,
        `<button type="button" class="btn" data-close>Cancel</button>
         <button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${esc(okText)}</button>`),
      async () => { modal.close(); resolve(true); });
      modal.addEventListener('close', () => resolve(false), { once: true });
    });
  }

  // ---------------------------------------------------------------- auth
  function showLogin() {
    state.me = null;
    $('#app-view').hidden = true;
    $('#login-view').hidden = false;
    $('#login-form [name=username]').focus();
  }

  $('#login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    $('#login-error').hidden = true;
    try {
      await api('POST', '/api/auth/login', { username: f.username.value.trim(), password: f.password.value });
      f.password.value = '';
      await boot();
    } catch (e) {
      $('#login-error').textContent = e.message;
      $('#login-error').hidden = false;
    }
  });

  $('#logout').addEventListener('click', async () => {
    await api('POST', '/api/auth/logout').catch(() => {});
    location.hash = '';
    showLogin();
  });

  async function boot() {
    try {
      const r = await api('GET', '/api/auth/me');
      state.me = r.user;
      state.mailEnabled = r.mailEnabled;
    } catch { showLogin(); return; }
    if (isSuper()) state.companies = await api('GET', '/api/admin/companies').catch(() => []);
    $('#login-view').hidden = true;
    $('#app-view').hidden = false;
    const roleText = { superadmin: 'Super admin', admin: 'Admin', user: 'User' }[state.me.role];
    const display = state.me.name || state.me.username;
    const initials = display.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
    $('#who').innerHTML = `<span class="avatar">${esc(initials)}</span><span class="who-text"><b>${esc(display)}</b><span>${esc(roleText)}${state.me.company_name ? ' · ' + esc(state.me.company_name) : ''}</span></span>`;
    renderNav();
    route();
  }

  // ---------------------------------------------------------------- nav + routing
  const ROUTES = {
    dashboard: { title: 'Dashboard', render: pageDashboard },
    claims: { title: 'My claims', render: pageClaims },
    monthly: { title: 'Monthly items', render: pageMonthly },
    calendar: { title: 'Calendar', render: pageCalendar },
    email: { title: 'Email capture', render: pageEmail },
    approvals: { title: 'Approvals', render: pageApprovals, reviewer: true },
    team: { title: 'Team', render: pageTeam, admin: true },
    admin: { title: 'Companies & users', render: pageAdmin, super: true },
    settings: { title: 'Settings', render: pageSettings },
  };

  function renderNav() {
    const link = (k, label) => `<a href="#/${k}" data-route="${k}">${label}</a>`;
    let html = link('dashboard', 'Dashboard') + link('claims', 'My claims') + link('monthly', 'Monthly items') + link('calendar', 'Calendar') + link('email', 'Email capture');
    if (isReviewer()) html += `<div class="sep">Admin</div>` + link('approvals', 'Approvals');
    if (state.me.role === 'admin') html += link('team', 'Team');
    if (isSuper()) html += link('admin', 'Companies & users');
    html += `<div class="sep">Account</div>` + link('settings', 'Settings');
    $('#nav').innerHTML = html;
  }

  function route() {
    if (!state.me) return;
    const key = (location.hash.replace(/^#\/?/, '').split('?')[0]) || 'dashboard';
    let r = ROUTES[key];
    if (!r || (r.reviewer && !isReviewer()) || (r.super && !isSuper()) || (r.admin && state.me.role !== 'admin')) { location.hash = '#/dashboard'; return; }
    document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === key));
    document.title = `${r.title} · Claims`;
    $('#main').innerHTML = '<p class="muted">Loading…</p>';
    Promise.resolve(r.render($('#main'))).catch(fail);
  }
  window.addEventListener('hashchange', route);

  // ---------------------------------------------------------------- shared bits
  function statusBadge(c, refMonth) {
    let html = `<span class="badge ${c.status}">${STATUS_TEXT[c.status]}</span>`;
    const overdue = c.overdue !== undefined ? c.overdue : refMonth && ['pending', 'rejected'].includes(c.status) && c.claim_month < refMonth;
    if (overdue) html += ' <span class="badge overdue">Overdue</span>';
    return html;
  }
  function attachments(c) {
    const a = [];
    const isEmailText = (n) => /\.txt$/i.test(n || '');
    if (c.has_invoice) a.push(`<a href="/api/claims/${c.id}/file/invoice" target="_blank" rel="noopener" title="${esc(c.invoice_name)}">${isEmailText(c.invoice_name) ? 'Email' : 'Invoice'}</a>`);
    if (c.has_receipt) a.push(`<a href="/api/claims/${c.id}/file/receipt" target="_blank" rel="noopener" title="${esc(c.receipt_name)}">${isEmailText(c.receipt_name) ? 'Email' : 'Receipt'}</a>`);
    return a.length ? `<span class="att">${a.join('')}</span>` : '<span class="muted">–</span>';
  }

  /** A claims table. opts: { person, actions: 'mine'|'review'|'none', refMonth, submittedCol, emptyText } */
  function claimsTable(rows, opts = {}) {
    rows.forEach((r) => state.rows.set(r.id, r));
    if (!rows.length) return `<div class="empty">${esc(opts.emptyText || 'Nothing here.')}</div>`;
    const head = `<tr>${opts.person ? '<th>Employee</th>' : ''}<th>Item</th><th>Claim month</th><th class="right">Amount</th>
      <th>Attachments</th><th>Status</th>${opts.submittedCol !== false ? '<th>Submitted</th>' : ''}${opts.actions !== 'none' ? '<th></th>' : ''}</tr>`;
    const body = rows.map((c) => {
      const person = opts.person ? `<td>${esc(c.user_name || c.user_username)}<div class="sub">${esc(c.company_name && isSuper() ? c.company_name : c.user_username)}</div></td>` : '';
      const title = `<td><b>${esc(c.title)}</b>${c.recurring_id ? ' <span class="badge grey" title="Monthly item">Monthly</span>' : ''}${c.source === 'email' ? ' <span class="badge submitted" title="Filled from a forwarded email">Email</span>' : ''}
        <div class="sub">${esc([c.category, c.expense_date && 'Spent ' + dateLabel(c.expense_date)].filter(Boolean).join(' · '))}</div>
        ${c.due_date && ['pending', 'rejected'].includes(c.status) ? `<div class="sub"${c.overdue ? ' style="color:var(--red)"' : ''}>Submit by ${dateLabel(c.due_date)}</div>` : ''}
        ${c.status === 'rejected' && c.review_note ? `<div class="sub" style="color:var(--red)">Rejected: ${esc(c.review_note)}</div>` : ''}
        ${c.status === 'approved' && c.reviewer_name ? `<div class="sub">Approved by ${esc(c.reviewer_name || c.reviewer_username)}</div>` : ''}</td>`;
      return `<tr>${person}${title}<td class="nowrap">${esc(monthLabel(c.claim_month))}</td><td class="right nowrap">${rm(c.amount)}</td>
        <td>${attachments(c)}</td><td>${statusBadge(c, opts.refMonth)}</td>
        ${opts.submittedCol !== false ? `<td class="nowrap">${c.submitted_at ? dateLabel(c.submitted_at) : '<span class="muted">–</span>'}</td>` : ''}
        ${opts.actions !== 'none' ? `<td><div class="actions">${rowActions(c, opts.actions)}</div></td>` : ''}</tr>`;
    }).join('');
    const foot = `<tr>${opts.person ? '<td></td>' : ''}<td>${rows.length} claim(s)</td><td></td><td class="right nowrap">${rm(sum(rows))}</td><td colspan="5"></td></tr>`;
    return `<div class="table-wrap"><table><thead>${head}</thead><tbody>${body}</tbody><tfoot>${foot}</tfoot></table></div>`;
  }

  function rowActions(c, mode) {
    const b = (act, label, cls = '') => `<button class="btn small ${cls}" data-act="${act}" data-id="${c.id}">${label}</button>`;
    const out = [];
    if (mode === 'review' && c.can_review) {
      if (c.status === 'submitted') out.push(b('approve', 'Approve', 'success'), b('reject', 'Reject', 'danger'));
      else if (c.status === 'approved') out.push(b('reject', 'Reverse', 'danger'));
    }
    if (c.mine && mode !== 'review') {
      if (['pending', 'rejected'].includes(c.status)) out.push(b('submit', c.status === 'rejected' ? 'Resubmit' : 'Mark submitted', 'primary'));
      if (c.status === 'submitted') out.push(b('unsubmit', 'Unsubmit'));
      if (c.status !== 'approved') out.push(b('edit', 'Edit'));
      if (['pending', 'rejected'].includes(c.status)) out.push(b('delete', 'Delete', 'danger'));
    }
    return out.join('');
  }

  // One delegated click handler for every row action on every page.
  let refresh = () => route();
  $('#main').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-act]');
    if (!btn || !btn.dataset.id) return;
    const c = state.rows.get(Number(btn.dataset.id));
    if (!c) return;
    try {
      switch (btn.dataset.act) {
        case 'edit': return claimDialog(c);
        case 'submit': return submitDialog(c);
        case 'unsubmit':
          await api('POST', `/api/claims/${c.id}/unsubmit`); toast('Moved back to not submitted'); return refresh();
        case 'delete':
          if (!(await confirmBox('Delete claim', `Delete "${c.title}" (${monthLabel(c.claim_month)})?${c.recurring_id ? ' It will not be created again for this month.' : ''}`, 'Delete', true))) return;
          await api('DELETE', `/api/claims/${c.id}`); toast('Claim deleted'); return refresh();
        case 'approve': return reviewDialog(c, 'approve');
        case 'reject': return reviewDialog(c, 'reject');
      }
    } catch (e) { fail(e); }
  });

  // ---------------------------------------------------------------- claim dialogs
  // The server accepts at most 4 MB per request (Vercel limit), so photos are resized in the browser first.
  const MAX_UPLOAD = 4 * 1024 * 1024;
  async function shrinkImage(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 900 * 1024) return file;
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bmp.width * scale);
      canvas.height = Math.round(bmp.height * scale);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.82));
      if (!blob || blob.size >= file.size) return file;
      return new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
    } catch {
      return file;
    }
  }

  function fileField(kind, c) {
    const has = c && c[`has_${kind}`];
    const label = kind === 'invoice' ? 'Invoice' : 'Receipt';
    return `<label>${label} <span class="hint">(optional, photo or PDF; photos are shrunk automatically)</span>
      <div class="file-box">
        ${has ? `<div class="cur">Current: <a href="/api/claims/${c.id}/file/${kind}" target="_blank" rel="noopener">${esc(c[`${kind}_name`] || label)}</a>
          <label class="inline"><input type="checkbox" name="remove_${kind}" value="true"> remove</label></div>` : ''}
        <input type="file" name="${kind}" accept="image/*,application/pdf">
      </div></label>`;
  }

  function claimDialog(c = null, defaults = {}) {
    const v = c || { claim_month: defaults.month || ym(), ...defaults };
    const body = `
      ${c && c.status === 'rejected' && c.review_note ? `<div class="note bad"><b>Rejected:</b> ${esc(c.review_note)}</div>` : ''}
      ${c && c.recurring_id ? `<div class="note">This claim came from a monthly item. Changing it here only changes this month.</div>` : ''}
      <label>What are you claiming?<input name="title" required maxlength="150" value="${esc(v.title)}" placeholder="e.g. Phone bill, Grab to client"></label>
      <div class="row">
        <label>Category<input name="category" list="cat-list" maxlength="60" value="${esc(v.category)}"></label>
        <label>Amount (RM)<input name="amount" type="number" step="0.01" min="0" value="${v.amount ?? ''}"></label>
      </div>
      <div class="row">
        <label>Claim month<input name="claim_month" type="month" required value="${esc(v.claim_month)}"></label>
        <label>Expense date <span class="hint">(optional)</span><input name="expense_date" type="date" value="${esc(v.expense_date || '')}"></label>
      </div>
      <label>Notes<textarea name="notes" maxlength="2000">${esc(v.notes)}</textarea></label>
      <div class="row">${fileField('invoice', c)}${fileField('receipt', c)}</div>
      ${!c ? `<label class="inline" style="margin-bottom:8px"><input type="checkbox" name="submit" value="true"> I have already submitted this claim</label>
        <label id="sub-date" hidden>Submitted on<input name="submitted_date" type="date" max="${ymd()}" value="${ymd()}"></label>` : ''}
      <datalist id="cat-list">${CATEGORIES.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>`;
    openModal(modalFrame(c ? 'Edit claim' : 'New one-time claim', body,
      `<button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn primary">${c ? 'Save' : 'Add claim'}</button>`),
    async (form) => {
      const fd = new FormData(form);
      let total = 0;
      for (const k of ['invoice', 'receipt']) {
        const f = fd.get(k);
        if (!f || !f.size) { fd.delete(k); continue; }
        const small = await shrinkImage(f);
        if (small !== f) fd.set(k, small, small.name);
        total += small.size;
      }
      if (total > MAX_UPLOAD) throw new Error(`Attachments are ${(total / 1048576).toFixed(1)} MB together; the limit is 4 MB. Use a smaller PDF or attach one file at a time.`);
      if (c) await api('PUT', `/api/claims/${c.id}`, fd);
      else await api('POST', '/api/claims', fd);
      modal.close();
      toast(c ? 'Claim saved' : 'Claim added');
      refresh();
    });
    const chk = $('#modal-body [name=submit]');
    if (chk) chk.addEventListener('change', () => ($('#sub-date').hidden = !chk.checked));
  }

  function submitDialog(c) {
    const needs = !c.has_invoice && !c.has_receipt;
    const body = `
      <p><b>${esc(c.title)}</b> · ${esc(monthLong(c.claim_month))} · ${rm(c.amount)}</p>
      <label>Submitted on<input name="submitted_date" type="date" max="${ymd()}" value="${ymd()}" required></label>
      ${needs ? `<div class="note warn">No invoice or receipt attached yet. You can still submit, or <a href="#" data-attach>attach them first</a>.</div>` : ''}`;
    openModal(modalFrame(c.status === 'rejected' ? 'Resubmit claim' : 'Mark as submitted', body,
      `<button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn primary">Mark submitted</button>`),
    async (form) => {
      await api('POST', `/api/claims/${c.id}/submit`, { submitted_date: form.submitted_date.value });
      modal.close();
      toast('Marked as submitted');
      refresh();
    });
    const a = $('#modal-body [data-attach]');
    if (a) a.addEventListener('click', (e) => { e.preventDefault(); modal.close(); claimDialog(c); });
  }

  function reviewDialog(c, action) {
    const approve = action === 'approve';
    const body = `
      <p><b>${esc(c.user_name || c.user_username)}</b> · ${esc(c.title)} · ${esc(monthLong(c.claim_month))} · <b>${rm(c.amount)}</b></p>
      <p>${attachments(c)}</p>
      ${c.notes ? `<div class="note">${esc(c.notes)}</div>` : ''}
      <label>${approve ? 'Note (optional)' : 'Reason for rejecting'}<textarea name="note" ${approve ? '' : 'required'} maxlength="1000"></textarea></label>`;
    openModal(modalFrame(approve ? 'Approve claim' : c.status === 'approved' ? 'Reverse approval' : 'Reject claim', body,
      `<button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn ${approve ? 'success' : 'danger'}">${approve ? 'Approve' : 'Reject'}</button>`),
    async (form) => {
      await api('POST', `/api/claims/${c.id}/${action}`, { note: form.note.value });
      modal.close();
      toast(approve ? 'Claim approved' : 'Claim rejected');
      refresh();
    });
  }

  // Scope switcher used by dashboard + calendar for reviewers.
  function scopeControls(st) {
    if (!isReviewer()) return '';
    let html = `<div class="seg" data-scope>
      <button type="button" data-v="mine" class="${st.scope === 'mine' ? 'on' : ''}">My claims</button>
      <button type="button" data-v="company" class="${st.scope === 'company' ? 'on' : ''}">${isSuper() ? 'All companies' : 'Whole company'}</button></div>`;
    if (isSuper() && st.scope === 'company') {
      html += `<select data-company style="width:auto;margin:0"><option value="">All companies</option>
        ${state.companies.map((co) => `<option value="${co.id}" ${String(st.company_id) === String(co.id) ? 'selected' : ''}>${esc(co.name)}</option>`).join('')}</select>`;
    }
    return html;
  }
  function bindScope(root, st, rerender) {
    root.querySelectorAll('[data-scope] button').forEach((b) => b.addEventListener('click', () => { st.scope = b.dataset.v; rerender(); }));
    const sel = root.querySelector('[data-company]');
    if (sel) sel.addEventListener('change', () => { st.company_id = sel.value; rerender(); });
  }

  // ---------------------------------------------------------------- Dashboard
  const dash = { month: ym(), scope: 'mine', company_id: '' };
  async function pageDashboard(main) {
    const render = async () => {
      refresh = render;
      const d = await api('GET', '/api/dashboard?' + qs({ month: dash.month, scope: dash.scope, company_id: dash.company_id }));
      const s = d.summary;
      const company = d.scope === 'company';
      const pct = s.monthly.count ? Math.round((s.monthly.done / s.monthly.count) * 100) : 0;
      const reminderNote = !company && dash.month === ym() ? reminderBanner() : '';
      main.innerHTML = `
        <div class="page-head"><h1>Dashboard</h1><span class="grow"></span>
          ${scopeControls(dash)}
          <input type="month" data-month value="${dash.month}" style="width:auto;margin:0">
          ${!company ? '<button class="btn primary" data-new>+ One-time claim</button>' : ''}</div>
        ${reminderNote}
        <div class="cards">
          <div class="card accent"><div class="label">Due for ${esc(monthLabel(dash.month))}</div><div class="value">${s.due.count}</div><div class="sub">${rm(s.due.amount)}</div></div>
          <div class="card good"><div class="label">Submitted this month</div><div class="value">${s.submitted.count}</div><div class="sub">${rm(s.submitted.amount)}</div></div>
          <div class="card warn"><div class="label">Yet to submit</div><div class="value">${s.outstanding.count}</div><div class="sub">${rm(s.outstanding.amount)}${s.overdue.count ? ` · <span style="color:var(--red)">${s.overdue.count} overdue</span>` : ''}</div></div>
          <div class="card"><div class="label">Awaiting approval</div><div class="value">${s.awaiting.count}</div><div class="sub">${rm(s.awaiting.amount)}</div></div>
          <div class="card good"><div class="label">Approved</div><div class="value">${s.approved.count}</div><div class="sub">${rm(s.approved.amount)}</div></div>
          ${!company ? `<div class="card"><div class="label">Monthly items done</div><div class="value">${s.monthly.done}/${s.monthly.count}</div><div class="progress"><span style="width:${pct}%"></span></div></div>`
            : `<div class="card bad"><div class="label">Rejected, to resubmit</div><div class="value">${s.rejected.count}</div></div>`}
        </div>
        <div>
          <div class="panel"><div class="panel-head"><h2>Yet to submit</h2><span class="badge pending">${d.outstanding.length}</span></div>
            ${claimsTable(d.outstanding, { person: company, actions: company ? 'review' : 'mine', refMonth: dash.month, submittedCol: false,
              emptyText: company ? 'Everyone is up to date.' : 'All caught up. Nothing left to submit.' })}</div>
          <div class="panel"><div class="panel-head"><h2>Submitted in ${esc(monthLabel(dash.month))}</h2><span class="badge submitted">${d.submitted.length}</span></div>
            ${claimsTable(d.submitted, { person: company, actions: company ? 'review' : 'mine', emptyText: 'Nothing submitted this month yet.' })}</div>
        </div>`;
      $('[data-month]', main).addEventListener('change', (e) => { dash.month = e.target.value || ym(); render(); });
      const n = $('[data-new]', main);
      if (n) n.addEventListener('click', () => claimDialog(null, { month: dash.month }));
      bindScope(main, dash, render);
    };
    await render();
  }

  function reminderBanner() {
    const me = state.me;
    if (!me.reminders_enabled) return `<div class="note">Email reminders are off. <a href="#/settings">Turn them on</a>.</div>`;
    if (!me.email) return `<div class="note warn">Add an email address in <a href="#/settings">Settings</a> to get monthly reminders.</div>`;
    if (!state.mailEnabled) return `<div class="note warn">Reminders are set for the ${ordinal(me.reminder_day)} of each month, but email sending is not set up on the server yet (SMTP settings).</div>`;
    return `<div class="note">A reminder of anything still unsubmitted goes to <b>${esc(me.email)}</b> on the ${ordinal(me.reminder_day)} of each month.</div>`;
  }
  const ordinal = (n) => n + (['th', 'st', 'nd', 'rd'][(n % 100 - 20) % 10] || ['th', 'st', 'nd', 'rd'][n % 100] || 'th');

  // ---------------------------------------------------------------- My claims
  const mine = { month: '', status: '', q: '' };
  async function pageClaims(main) {
    main.innerHTML = `
      <div class="page-head"><h1>My claims</h1><span class="grow"></span><button class="btn primary" data-new>+ One-time claim</button></div>
      <div class="panel">
        <form class="filters" data-filters>
          <label>Claim month<input type="month" name="month" value="${esc(mine.month)}"></label>
          <label>Status<select name="status">
            <option value="">All</option>
            ${Object.entries(STATUS_TEXT).map(([k, v]) => `<option value="${k}" ${mine.status === k ? 'selected' : ''}>${v}</option>`).join('')}
          </select></label>
          <label style="flex:1">Search<input name="q" value="${esc(mine.q)}" placeholder="Title, category, notes"></label>
          <button type="button" class="btn" data-clear>Clear</button>
        </form>
      </div>
      <div class="panel" data-list></div>`;
    const list = $('[data-list]', main);
    const load = async () => {
      refresh = load;
      const rows = await api('GET', '/api/claims?' + qs({ scope: 'mine', ...mine }));
      list.innerHTML = claimsTable(rows, { actions: 'mine', refMonth: ym(), emptyText: 'No claims match. Add a one-time claim or set up monthly items.' });
    };
    const f = $('[data-filters]', main);
    let t;
    f.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { mine.month = f.month.value; mine.status = f.status.value; mine.q = f.q.value.trim(); load(); }, 250); });
    f.addEventListener('submit', (e) => e.preventDefault());
    $('[data-clear]', main).addEventListener('click', () => { Object.assign(mine, { month: '', status: '', q: '' }); pageClaims(main); });
    $('[data-new]', main).addEventListener('click', () => claimDialog());
    await load();
  }

  // ---------------------------------------------------------------- Monthly items
  async function pageMonthly(main) {
    const load = async () => {
      refresh = load;
      const items = await api('GET', '/api/recurring');
      const thisMonth = monthLabel(ym());
      main.innerHTML = `
        <div class="page-head"><h1>Monthly items</h1><span class="grow"></span><button class="btn primary" data-new>+ Monthly item</button></div>
        <div class="note">Things you claim every month (phone bill, internet, parking…). Each one becomes a claim at the start of every month,
          and anything still unsubmitted is emailed to you on the ${ordinal(state.me.reminder_day)}.</div>
        <div class="panel">${items.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Item</th><th>Category</th><th class="right">Usual amount</th><th>Since</th><th>${esc(thisMonth)}</th><th>Active</th><th></th></tr></thead>
          <tbody>${items.map((it) => `<tr>
            <td><b>${esc(it.title)}</b>${it.notes ? `<div class="sub">${esc(it.notes)}</div>` : ''}</td>
            <td>${esc(it.category) || '<span class="muted">–</span>'}</td>
            <td class="right">${rm(it.amount)}</td>
            <td>${esc(monthLabel(it.start_month))}</td>
            <td>${it.this_month_status ? `<span class="badge ${it.this_month_status}">${STATUS_TEXT[it.this_month_status]}</span>` : '<span class="muted">–</span>'}</td>
            <td>${it.active ? '<span class="badge approved">Active</span>' : '<span class="badge grey">Paused</span>'}</td>
            <td><div class="actions">
              <button class="btn small" data-ract="edit" data-rid="${it.id}">Edit</button>
              <button class="btn small" data-ract="toggle" data-rid="${it.id}">${it.active ? 'Pause' : 'Resume'}</button>
              <button class="btn small danger" data-ract="delete" data-rid="${it.id}">Delete</button></div></td></tr>`).join('')}
          </tbody></table></div>` : '<div class="empty">No monthly items yet. Add the things you claim every month.</div>'}</div>`;
      $('[data-new]', main).addEventListener('click', () => recurringDialog());
      main.querySelectorAll('[data-ract]').forEach((b) => b.addEventListener('click', async () => {
        const it = items.find((x) => x.id === Number(b.dataset.rid));
        try {
          if (b.dataset.ract === 'edit') return recurringDialog(it);
          if (b.dataset.ract === 'toggle') {
            await api('PUT', `/api/recurring/${it.id}`, { ...it, active: !it.active });
            toast(it.active ? 'Paused: no new claims will be created' : 'Resumed');
            return load();
          }
          if (await confirmBox('Delete monthly item', `Delete "${it.title}"? Its claims that are not submitted yet are removed too. Submitted and approved ones are kept.`, 'Delete', true)) {
            await api('DELETE', `/api/recurring/${it.id}`);
            toast('Monthly item deleted');
            load();
          }
        } catch (e) { fail(e); }
      }));
    };
    await load();
  }

  function recurringDialog(it = null) {
    const v = it || { start_month: ym() };
    const body = `
      <label>Item<input name="title" required maxlength="150" value="${esc(v.title)}" placeholder="e.g. Mobile phone bill"></label>
      <div class="row">
        <label>Category<input name="category" list="cat-list2" maxlength="60" value="${esc(v.category)}"></label>
        <label>Usual amount (RM) <span class="hint">(optional)</span><input name="amount" type="number" step="0.01" min="0" value="${v.amount ?? ''}"></label>
      </div>
      <label>Start from month<input name="start_month" type="month" required value="${esc(v.start_month)}"></label>
      <label>Notes<textarea name="notes" maxlength="1000">${esc(v.notes)}</textarea></label>
      <datalist id="cat-list2">${CATEGORIES.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>`;
    openModal(modalFrame(it ? 'Edit monthly item' : 'New monthly item', body,
      `<button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn primary">${it ? 'Save' : 'Add'}</button>`),
    async (form) => {
      const data = Object.fromEntries(new FormData(form));
      if (it) await api('PUT', `/api/recurring/${it.id}`, data);
      else await api('POST', '/api/recurring', data);
      modal.close();
      toast(it ? 'Saved' : 'Monthly item added');
      refresh();
    });
  }

  // ---------------------------------------------------------------- Calendar
  const cal = { mode: 'month', anchor: ymd(), from: '', to: '', scope: 'mine', company_id: '' };
  function calRange() {
    const a = cal.anchor;
    if (cal.mode === 'day') return [a, a];
    if (cal.mode === 'year') return [`${a.slice(0, 4)}-01-01`, `${a.slice(0, 4)}-12-31`];
    if (cal.mode === 'range') return [cal.from, cal.to];
    const [y, m] = a.split('-').map(Number);
    return [`${a.slice(0, 7)}-01`, ymd(new Date(y, m, 0))];
  }
  function calTitle() {
    const [f, t] = calRange();
    if (cal.mode === 'day') return dateLabel(f) + (f === ymd() ? ' (today)' : '');
    if (cal.mode === 'year') return f.slice(0, 4);
    if (cal.mode === 'range') return `${dateLabel(f)} – ${dateLabel(t)}`;
    return monthLong(f.slice(0, 7));
  }

  async function pageCalendar(main) {
    const render = async () => {
      refresh = render;
      const year = cal.anchor.slice(0, 4);
      const [from, to] = calRange();
      const scopeQ = { scope: cal.scope, company_id: cal.company_id };
      const [calData, rows] = await Promise.all([
        api('GET', '/api/calendar?' + qs({ year, ...scopeQ })),
        api('GET', '/api/claims?' + qs({ from, to, ...scopeQ })),
      ]);
      const days = new Map(calData.days.map((d) => [d.day, d]));
      const company = cal.scope === 'company';

      // Year strip
      const months = Array.from({ length: 12 }, (_, i) => {
        const key = `${year}-${pad(i + 1)}`;
        let count = 0, amount = 0;
        for (const [d, v] of days) if (d.startsWith(key)) { count += v.count; amount += v.amount; }
        const on = (cal.mode === 'month' || cal.mode === 'day') && cal.anchor.startsWith(key);
        return `<button type="button" data-m="${key}" class="${on ? 'on' : ''} ${count ? 'has' : ''}"><b>${new Date(+year, i, 1).toLocaleString('en-MY', { month: 'short' })}</b><span>${count} · ${amount ? 'RM' + Math.round(amount).toLocaleString() : '–'}</span></button>`;
      }).join('');

      // Month grid for the anchor month
      const [ay, am] = cal.anchor.split('-').map(Number);
      const first = new Date(ay, am - 1, 1);
      const lead = (first.getDay() + 6) % 7; // Monday first
      const nDays = new Date(ay, am, 0).getDate();
      let grid = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => `<div class="dow">${d}</div>`).join('');
      grid += '<div class="blank"></div>'.repeat(lead);
      for (let d = 1; d <= nDays; d++) {
        const key = `${cal.anchor.slice(0, 7)}-${pad(d)}`;
        const v = days.get(key);
        const cls = [key === ymd() && 'today', cal.mode === 'day' && key === cal.anchor && 'sel', cal.mode !== 'day' && key >= from && key <= to && 'inrange'].filter(Boolean).join(' ');
        grid += `<button type="button" data-d="${key}" class="${cls}"><span class="d">${d}</span>${v ? `<span class="c">${v.count} claim${v.count > 1 ? 's' : ''}</span><span class="a">${rm(v.amount)}</span>` : ''}</button>`;
      }

      const total = sum(rows);
      main.innerHTML = `
        <div class="page-head"><h1>Calendar</h1><span class="grow"></span>${scopeControls(cal)}</div>
        <div class="panel">
          <div class="filters" style="margin-bottom:14px">
            <div class="seg">
              <button type="button" data-q="today" class="${cal.mode === 'day' && cal.anchor === ymd() ? 'on' : ''}">Today</button>
              <button type="button" data-q="month" class="${cal.mode === 'month' && cal.anchor.slice(0, 7) === ym() ? 'on' : ''}">This month</button>
              <button type="button" data-q="year" class="${cal.mode === 'year' && year === String(new Date().getFullYear()) ? 'on' : ''}">This year</button>
            </div>
            <label>Specific date<input type="date" data-day value="${cal.mode === 'day' ? cal.anchor : ''}"></label>
            <label>From<input type="date" data-from value="${cal.mode === 'range' ? cal.from : ''}"></label>
            <label>To<input type="date" data-to value="${cal.mode === 'range' ? cal.to : ''}"></label>
            <span class="grow" style="flex:1"></span>
            <div class="seg"><button type="button" data-y="-1">‹ ${+year - 1}</button><button type="button" data-q="yearsel" class="${cal.mode === 'year' ? 'on' : ''}">${year}</button><button type="button" data-y="1">${+year + 1} ›</button></div>
          </div>
          <div class="year-strip">${months}</div>
          <div class="panel-head"><h2>${esc(monthLong(cal.anchor.slice(0, 7)))}</h2>
            <button type="button" class="btn small" data-nav="-1">‹ Prev</button><button type="button" class="btn small" data-nav="1">Next ›</button></div>
          <div class="cal">${grid}</div>
        </div>
        <div class="panel">
          <div class="panel-head"><h2>Submitted: ${esc(calTitle())}</h2><span class="badge submitted">${rows.length} claim(s)</span><b>${rm(total)}</b></div>
          ${claimsTable(rows, { person: company, actions: company ? 'review' : 'mine', emptyText: 'No claims submitted in this period.' })}
        </div>`;

      main.querySelectorAll('[data-q]').forEach((b) => b.addEventListener('click', () => {
        const q = b.dataset.q;
        if (q === 'today') Object.assign(cal, { mode: 'day', anchor: ymd() });
        if (q === 'month') Object.assign(cal, { mode: 'month', anchor: ymd() });
        if (q === 'year') Object.assign(cal, { mode: 'year', anchor: ymd() });
        if (q === 'yearsel') cal.mode = 'year';
        render();
      }));
      main.querySelectorAll('[data-m]').forEach((b) => b.addEventListener('click', () => { Object.assign(cal, { mode: 'month', anchor: b.dataset.m + '-01' }); render(); }));
      main.querySelectorAll('[data-d]').forEach((b) => b.addEventListener('click', () => { Object.assign(cal, { mode: 'day', anchor: b.dataset.d }); render(); }));
      main.querySelectorAll('[data-nav]').forEach((b) => b.addEventListener('click', () => {
        const d = new Date(ay, am - 1 + Number(b.dataset.nav), 1);
        Object.assign(cal, { mode: 'month', anchor: ymd(d) });
        render();
      }));
      main.querySelectorAll('[data-y]').forEach((b) => b.addEventListener('click', () => {
        const d = new Date(ay + Number(b.dataset.y), am - 1, 1);
        cal.anchor = ymd(d);
        if (cal.mode === 'day' || cal.mode === 'range') cal.mode = 'month';
        render();
      }));
      $('[data-day]', main).addEventListener('change', (e) => { if (e.target.value) { Object.assign(cal, { mode: 'day', anchor: e.target.value }); render(); } });
      const fromI = $('[data-from]', main), toI = $('[data-to]', main);
      const rangeChange = () => {
        if (!fromI.value || !toI.value) return;
        let [f, t] = [fromI.value, toI.value];
        if (f > t) [f, t] = [t, f];
        Object.assign(cal, { mode: 'range', from: f, to: t, anchor: f });
        render();
      };
      fromI.addEventListener('change', rangeChange);
      toI.addEventListener('change', rangeChange);
      bindScope(main, cal, render);
    };
    await render();
  }

  // ---------------------------------------------------------------- Approvals
  const appr = { status: 'submitted', company_id: '', user_id: '', month: '', q: '' };
  async function pageApprovals(main) {
    const people = await api('GET', '/api/people?' + qs({ company_id: appr.company_id }));
    main.innerHTML = `
      <div class="page-head"><h1>Approvals</h1><span class="grow"></span>
        <span class="muted">${isSuper() ? 'Claims from every company' : `Claims from everyone in ${esc(state.me.company_name)}`}</span></div>
      <div class="panel">
        <form class="filters" data-filters>
          <label>Status<select name="status">
            <option value="">All</option>
            ${Object.entries(STATUS_TEXT).map(([k, v]) => `<option value="${k}" ${appr.status === k ? 'selected' : ''}>${v}</option>`).join('')}
          </select></label>
          ${isSuper() ? `<label>Company<select name="company_id"><option value="">All companies</option>
            ${state.companies.map((c) => `<option value="${c.id}" ${String(appr.company_id) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>` : ''}
          <label>Employee<select name="user_id"><option value="">Everyone</option>
            ${people.map((p) => `<option value="${p.id}" ${String(appr.user_id) === String(p.id) ? 'selected' : ''}>${esc(p.name || p.username)}</option>`).join('')}</select></label>
          <label>Claim month<input type="month" name="month" value="${esc(appr.month)}"></label>
          <label style="flex:1">Search<input name="q" value="${esc(appr.q)}" placeholder="Title, employee, notes"></label>
        </form>
      </div>
      <div class="panel" data-list></div>`;
    const list = $('[data-list]', main);
    const load = async () => {
      refresh = load;
      const rows = await api('GET', '/api/claims?' + qs({ scope: 'company', ...appr }));
      list.innerHTML = claimsTable(rows, { person: true, actions: 'review', refMonth: ym(), emptyText: 'No claims match these filters.' });
    };
    const f = $('[data-filters]', main);
    let t;
    f.addEventListener('submit', (e) => e.preventDefault());
    f.addEventListener('input', (e) => {
      clearTimeout(t);
      t = setTimeout(() => {
        const companyChanged = f.company_id && f.company_id.value !== String(appr.company_id);
        Object.assign(appr, { status: f.status.value, user_id: companyChanged ? '' : f.user_id.value, month: f.month.value, q: f.q.value.trim(), company_id: f.company_id ? f.company_id.value : '' });
        if (companyChanged) pageApprovals(main); else load();
      }, e.target.name === 'q' ? 300 : 0);
    });
    await load();
  }

  // ---------------------------------------------------------------- Email capture
  const OUTCOME = {
    attached: ['approved', 'Attached'], created: ['approved', 'New claim'], duplicate: ['grey', 'Duplicate'],
    skipped: ['pending', 'Skipped'], ignored: ['grey', 'Ignored'], verification: ['submitted', 'Gmail code'],
    processing: ['grey', 'Processing'], error: ['rejected', 'Error'],
  };
  async function pageEmail(main) {
    const load = async () => {
      refresh = load;
      const d = await api('GET', '/api/email/settings');
      const v = d.verification;
      const recent = v && Date.now() - new Date(v.received_at.replace(' ', 'T')).getTime() < 7 * 864e5;
      main.innerHTML = `
        <div class="page-head"><h1>Email capture</h1></div>
        <div class="note">Forward bills and receipts to your personal claim address and they are attached to your claims automatically.
          Your bills keep arriving in your normal inbox: you only add a forwarding rule in Gmail or Outlook.</div>
        ${!d.configured ? `<div class="note warn">Email capture is not switched on yet. ${isSuper() ? 'Set it up under <a href="#/admin">Companies &amp; users → System settings</a>.' : 'Ask your administrator to set it up.'}</div>` : ''}
        ${recent ? `<div class="note warn"><b>Gmail confirmation:</b> ${v.verification_code ? `code <b style="font-size:16px">${esc(v.verification_code)}</b>` : ''}
          ${v.verification_link ? ` · <a href="${esc(v.verification_link)}" target="_blank" rel="noopener noreferrer">open the confirmation link</a>` : ''}
          <div class="hint">Paste the code in Gmail → Settings → Forwarding, or open the link, to allow auto-forwarding.</div></div>` : ''}
        <div class="grid-2">
          <div class="panel">
            <h2>1. Your claim address</h2>
            ${d.address ? `<div style="display:flex;gap:8px;align-items:center;margin-bottom:10px">
                <input readonly value="${esc(d.address)}" data-addr class="mono" style="margin:0">
                <button class="btn" data-copy>Copy</button></div>
              <div class="actions" style="justify-content:flex-start"><button class="btn small" data-regen>Get a new address</button>
              <span class="hint">Use this if the address leaks; the old one stops working.</span></div>`
              : '<p class="muted">Not available until email capture is set up.</p>'}
            <h2 style="margin-top:20px">Addresses you forward from by hand</h2>
            <p class="hint">When you press Forward yourself, the email comes from your own mailbox. List those mailboxes here so the system looks inside for the original sender.
              ${d.login_email ? `Your login email <b>${esc(d.login_email)}</b> is already included.` : ''}</p>
            <form data-own style="display:flex;gap:8px"><input name="own_addresses" value="${esc(d.own_addresses)}" placeholder="me@gmail.com, me@company.com" style="margin:0">
              <button class="btn" type="submit">Save</button></form>
          </div>
          <div class="panel">
            <h2>2. Set up forwarding</h2>
            <p><b>Gmail</b></p>
            <ol style="margin-top:0;padding-left:18px;line-height:1.6">
              <li>Settings (gear icon) → See all settings → <b>Forwarding and POP/IMAP</b> → Add a forwarding address → paste your claim address.</li>
              <li>Gmail sends a confirmation code. It appears at the top of this page; paste it back in Gmail. You don't need to turn on "Forward a copy of incoming mail".</li>
              <li>Search for the sender (e.g. <code>from:ebill@unifi.com.my</code>) → Show search options → <b>Create filter</b> → tick <b>Forward it to</b> your claim address.</li>
            </ol>
            <p><b>Outlook</b></p>
            <ol style="margin-top:0;padding-left:18px;line-height:1.6">
              <li>Settings → Mail → <b>Rules</b> → Add new rule.</li>
              <li>Condition: <b>From</b> the sender. Action: <b>Redirect to</b> your claim address (keeps the original sender).</li>
            </ol>
            <p class="hint">Company mailboxes sometimes block forwarding to outside addresses. If nothing arrives, forward the email by hand instead.</p>
          </div>
        </div>
        <div class="panel">
          <div class="panel-head"><h2>3. Senders to watch</h2><button class="btn primary" data-add>+ Sender</button></div>
          ${d.senders.length ? `<div class="table-wrap"><table><thead><tr><th>Sender</th><th>Name</th><th>What happens</th><th>Status</th><th></th></tr></thead><tbody>
            ${d.senders.map((s) => `<tr><td><code>${esc(s.pattern)}</code></td><td>${esc(s.label) || '<span class="muted">–</span>'}</td>
              <td>${s.recurring_id ? `Attach to monthly item <b>${esc(s.recurring_title || '')}</b>` : 'Create a new one-time claim'}</td>
              <td>${s.active ? '<span class="badge approved">On</span>' : '<span class="badge grey">Off</span>'}</td>
              <td><div class="actions"><button class="btn small" data-sact="edit" data-sid="${s.id}">Edit</button>
                <button class="btn small" data-sact="toggle" data-sid="${s.id}">${s.active ? 'Turn off' : 'Turn on'}</button>
                <button class="btn small danger" data-sact="delete" data-sid="${s.id}">Delete</button></div></td></tr>`).join('')}
            </tbody></table></div>` : '<div class="empty">No senders yet. Add the addresses your bills and receipts come from, e.g. ebill@unifi.com.my or grab.com.</div>'}
        </div>
        <div class="panel">
          <div class="panel-head"><h2>Recent emails received</h2><button class="btn small" data-reload>Refresh</button></div>
          ${d.log.length ? `<div class="table-wrap"><table><thead><tr><th>Received</th><th>From</th><th>Subject</th><th>Result</th></tr></thead><tbody>
            ${d.log.map((e) => { const [cls, label] = OUTCOME[e.outcome] || ['grey', e.outcome]; return `<tr>
              <td class="nowrap">${esc(e.received_at.slice(0, 16))}</td>
              <td>${esc(e.sender_email || e.from_email)}${e.sender_email && e.sender_email !== e.from_email ? `<div class="sub">via ${esc(e.from_email)}</div>` : ''}</td>
              <td>${esc(e.subject)}</td>
              <td><span class="badge ${cls}">${esc(label)}</span><div class="sub">${esc(e.detail)}</div></td></tr>`; }).join('')}
            </tbody></table></div>` : '<div class="empty">Nothing received yet.</div>'}
        </div>`;

      const copy = $('[data-copy]', main);
      if (copy) copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(d.address); } catch { $('[data-addr]', main).select(); document.execCommand('copy'); }
        toast('Address copied');
      });
      const regen = $('[data-regen]', main);
      if (regen) regen.addEventListener('click', async () => {
        if (!(await confirmBox('New claim address', 'Your current claim address will stop working. You will need to update your Gmail/Outlook forwarding to the new one.', 'Get new address', true))) return;
        try { await api('POST', '/api/email/regenerate'); toast('New address created'); load(); } catch (e) { fail(e); }
      });
      $('[data-own]', main).addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('PUT', '/api/email/own-addresses', { own_addresses: e.target.own_addresses.value }); toast('Saved'); } catch (err) { fail(err); }
      });
      $('[data-add]', main).addEventListener('click', () => senderDialog(null, d.recurring));
      $('[data-reload]', main).addEventListener('click', load);
      main.querySelectorAll('[data-sact]').forEach((b) => b.addEventListener('click', async () => {
        const s = d.senders.find((x) => x.id === Number(b.dataset.sid));
        try {
          if (b.dataset.sact === 'edit') return senderDialog(s, d.recurring);
          if (b.dataset.sact === 'toggle') { await api('PUT', `/api/email/senders/${s.id}`, { ...s, active: !s.active }); return load(); }
          if (await confirmBox('Remove sender', `Stop watching ${s.pattern}?`, 'Remove', true)) { await api('DELETE', `/api/email/senders/${s.id}`); load(); }
        } catch (e) { fail(e); }
      }));
    };
    await load();
  }

  function senderDialog(s, recurring) {
    const body = `
      <label>Sender email or domain<input name="pattern" required value="${esc(s ? s.pattern : '')}" placeholder="ebill@unifi.com.my  or  grab.com">
        <span class="hint">A domain (grab.com) matches every address at that company.</span></label>
      <label>Name <span class="hint">(used as the claim title for new claims)</span><input name="label" maxlength="150" value="${esc(s ? s.label : '')}" placeholder="e.g. Grab ride"></label>
      <label>When an email arrives<select name="recurring_id">
        <option value="">Create a new one-time claim</option>
        ${recurring.filter((r) => r.active || (s && s.recurring_id === r.id)).map((r) => `<option value="${r.id}" ${s && s.recurring_id === r.id ? 'selected' : ''}>Attach to monthly item: ${esc(r.title)}</option>`).join('')}
      </select>${recurring.length ? '' : '<span class="hint">Add monthly items first to link bills to them.</span>'}</label>`;
    openModal(modalFrame(s ? 'Edit sender' : 'Watch a sender', body,
      `<button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn primary">${s ? 'Save' : 'Add'}</button>`),
    async (form) => {
      const data = { pattern: form.pattern.value, label: form.label.value, recurring_id: form.recurring_id.value || null, active: s ? s.active : true };
      if (s) await api('PUT', `/api/email/senders/${s.id}`, data);
      else await api('POST', '/api/email/senders', data);
      modal.close(); toast(s ? 'Saved' : 'Sender added'); refresh();
    });
  }

  // ---------------------------------------------------------------- Superadmin
  const adm = { company_id: '' };
  async function pageAdmin(main) {
    const load = async () => {
      refresh = load;
      const [companies, users, sys] = await Promise.all([api('GET', '/api/admin/companies'), api('GET', '/api/admin/users?' + qs({ company_id: adm.company_id })), api('GET', '/api/admin/system')]);
      state.companies = companies;
      main.innerHTML = `
        <div class="page-head"><h1>Companies & users</h1></div>
        <div class="panel">
          <div class="panel-head"><h2>Companies</h2><button class="btn primary" data-act-new-company>+ Company</button></div>
          ${companies.length ? `<div class="table-wrap"><table><thead><tr><th>Company</th><th>Active users</th><th>Admins</th><th>Cut-off</th><th>Status</th><th>Created</th><th></th></tr></thead><tbody>
            ${companies.map((c) => `<tr>
              <td><a href="#" data-pick="${c.id}"><b>${esc(c.name)}</b></a></td>
              <td class="nowrap">${c.active_count} / ${c.max_users == null ? '<span class="muted">no limit</span>' : c.max_users}
                ${c.max_users != null && c.active_count >= c.max_users ? ' <span class="badge pending">Full</span>' : ''}</td><td>${c.admin_count}</td>
              <td class="nowrap">${c.cutoff_day ? `Day ${c.cutoff_day}` : '<span class="muted">None</span>'}</td>
              <td>${c.active ? '<span class="badge approved">Active</span>' : '<span class="badge grey">Disabled</span>'}</td>
              <td>${dateLabel(c.created_at)}</td>
              <td><div class="actions">
                <button class="btn small" data-cact="adduser" data-cid="${c.id}">+ User</button>
                <button class="btn small" data-cact="rename" data-cid="${c.id}">Edit</button>
                <button class="btn small" data-cact="toggle" data-cid="${c.id}">${c.active ? 'Disable' : 'Enable'}</button>
                <button class="btn small danger" data-cact="delete" data-cid="${c.id}">Delete</button></div></td></tr>`).join('')}
          </tbody></table></div>` : '<div class="empty">No companies yet. Create one, then add its admins and users.</div>'}
        </div>
        <div class="panel">
          <div class="panel-head"><h2>Users</h2>
            <select data-filter-company style="width:auto;margin:0"><option value="">All companies</option>
              ${companies.map((c) => `<option value="${c.id}" ${String(adm.company_id) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
            <button class="btn primary" data-act-new-user ${companies.length ? '' : 'disabled'}>+ User</button></div>
          ${users.length ? `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Email (username)</th><th>Company</th><th>Role</th><th>Claims</th><th>Status</th><th></th></tr></thead><tbody>
            ${users.map((u) => `<tr>
              <td><b>${esc(u.name) || '<span class="muted">–</span>'}</b></td><td>${esc(u.username)}</td><td>${esc(u.company_name)}</td>
              <td>${u.role === 'admin' ? '<span class="badge submitted">Admin</span>' : '<span class="badge grey">User</span>'}</td>
              <td>${u.claim_count}</td>
              <td>${u.active ? '<span class="badge approved">Active</span>' : '<span class="badge grey">Disabled</span>'}</td>
              <td><div class="actions">
                <button class="btn small" data-uact="edit" data-uid="${u.id}">Edit</button>
                <button class="btn small" data-uact="toggle" data-uid="${u.id}">${u.active ? 'Disable' : 'Enable'}</button>
                <button class="btn small danger" data-uact="delete" data-uid="${u.id}">Delete</button></div></td></tr>`).join('')}
          </tbody></table></div>` : '<div class="empty">No users here yet.</div>'}
        </div>
        <form class="panel" data-system>
          <div class="panel-head"><h2>System settings: email capture</h2>
            ${sys.configured ? '<span class="badge approved">On</span>' : '<span class="badge grey">Off</span>'}</div>
          <p class="hint">Where users forward their bills. Fill in <b>one</b> of these. Each user then gets a personal address such as
            <code>${esc(sys.example_address || 'c0123456789ab@claims.yourcompany.com')}</code>.</p>
          <div class="row">
            <label>Your own domain <span class="hint">(recommended)</span><input name="inbound_domain" value="${esc(sys.inbound_domain)}" placeholder="claims.yourcompany.com">
              <span class="hint">Add this domain in Postmark as the inbound domain and point its MX record to <code>inbound.postmarkapp.com</code>.</span></label>
            <label>Or a mailbox address <span class="hint">(free Gmail, or Postmark)</span><input name="inbound_address" value="${esc(sys.inbound_address)}" placeholder="yourclaims@gmail.com">
              <span class="hint">A Gmail account set up with the Gmail relay script (tools/gmail-relay.gs), or a Postmark inbound address. Works without a domain.</span></label>
          </div>
          <label>Webhook URL <span class="hint">(paste into the Gmail relay script, or Postmark → Inbound stream → Settings → Webhook. Keep it secret.)</span>
            <div style="display:flex;gap:8px"><input readonly value="${esc(sys.webhook_url)}" data-hook class="mono" style="margin:0">
              <button type="button" class="btn" data-copyhook>Copy</button><button type="button" class="btn danger" data-newsecret>New secret</button></div></label>
          <button class="btn primary" type="submit">Save</button>
        </form>`;

      $('[data-act-new-company]', main).addEventListener('click', () => companyDialog());
      $('[data-system]', main).addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('PUT', '/api/admin/system', { inbound_domain: e.target.inbound_domain.value, inbound_address: e.target.inbound_address.value }); toast('System settings saved'); load(); }
        catch (err) { fail(err); }
      });
      $('[data-copyhook]', main).addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(sys.webhook_url); } catch { $('[data-hook]', main).select(); document.execCommand('copy'); }
        toast('Webhook URL copied');
      });
      $('[data-newsecret]', main).addEventListener('click', async () => {
        if (!(await confirmBox('New webhook secret', 'The current webhook URL stops working. Paste the new one into the Gmail relay script (or Postmark) straight after.', 'Create new secret', true))) return;
        try { await api('POST', '/api/admin/system/new-secret'); toast('New secret created: update the relay script or Postmark'); load(); } catch (err) { fail(err); }
      });
      const nu = $('[data-act-new-user]', main);
      if (nu) nu.addEventListener('click', () => userDialog(null, adm.company_id));
      $('[data-filter-company]', main).addEventListener('change', (e) => { adm.company_id = e.target.value; load(); });
      main.querySelectorAll('[data-pick]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); adm.company_id = a.dataset.pick; load(); }));
      main.querySelectorAll('[data-cact]').forEach((b) => b.addEventListener('click', async () => {
        const c = companies.find((x) => x.id === Number(b.dataset.cid));
        try {
          if (b.dataset.cact === 'adduser') return userDialog(null, c.id);
          if (b.dataset.cact === 'rename') return companyDialog(c);
          if (b.dataset.cact === 'toggle') {
            if (c.active && !(await confirmBox('Disable company', `Disable ${c.name}? Its users will not be able to log in.`, 'Disable', true))) return;
            await api('PUT', `/api/admin/companies/${c.id}`, { active: !c.active }); return load();
          }
          if (await confirmBox('Delete company', `Delete ${c.name}? Only possible when it has no users.`, 'Delete', true)) {
            await api('DELETE', `/api/admin/companies/${c.id}`); toast('Company deleted'); load();
          }
        } catch (e) { fail(e); }
      }));
      main.querySelectorAll('[data-uact]').forEach((b) => b.addEventListener('click', async () => {
        const u = users.find((x) => x.id === Number(b.dataset.uid));
        try {
          if (b.dataset.uact === 'edit') return userDialog(u);
          if (b.dataset.uact === 'toggle') { await api('PUT', `/api/admin/users/${u.id}`, { ...u, active: !u.active }); toast(u.active ? 'User disabled' : 'User enabled'); return load(); }
          if (await confirmBox('Delete user', `Delete ${u.username}? Users with claims can only be disabled.`, 'Delete', true)) {
            await api('DELETE', `/api/admin/users/${u.id}`); toast('User deleted'); load();
          }
        } catch (e) { fail(e); }
      }));
    };
    await load();
  }

  /** Shared form field: the claim cut-off day, with a live example of what it means. */
  function cutoffField(value) {
    return `<label>Claim cut-off day <span class="hint">(1–28; leave empty for none)</span>
        <input name="cutoff_day" type="number" min="1" max="28" step="1" value="${value ?? ''}" placeholder="None" data-cutoff></label>
      <p class="hint" style="margin-top:-6px" data-cutoff-hint>${cutoffHint(value)}</p>`;
  }
  function cutoffHint(v) {
    const d = Number(v);
    if (!Number.isInteger(d) || d < 1 || d > 28) return 'No cut-off: a claim becomes overdue after its claim month ends.';
    return `Claims are due on day ${d} of the month before the claim month. Example: February claims are due ${d} January. Reminders go out by 3 days before.`;
  }
  function bindCutoffHint(root) {
    const i = root.querySelector('[data-cutoff]');
    if (i) i.addEventListener('input', () => { root.querySelector('[data-cutoff-hint]').textContent = cutoffHint(i.value); });
  }

  function companyDialog(c = null) {
    openModal(modalFrame(c ? 'Edit company' : 'New company', `<label>Company name<input name="name" required maxlength="120" value="${esc(c ? c.name : '')}"></label>
      <label>User limit <span class="hint">(most active accounts, admins included; leave empty for no limit)</span>
        <input name="max_users" type="number" min="1" step="1" value="${c && c.max_users != null ? c.max_users : ''}" placeholder="No limit"></label>
      <p class="hint" style="margin-top:-6px">The company's admins cannot add or re-enable users once the limit is reached. You can always add users here.</p>
      ${cutoffField(c ? c.cutoff_day : null)}`,
      `<button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn primary">${c ? 'Save' : 'Create'}</button>`),
    async (form) => {
      const data = { name: form.name.value, max_users: form.max_users.value, cutoff_day: form.cutoff_day.value };
      if (c) await api('PUT', `/api/admin/companies/${c.id}`, data);
      else await api('POST', '/api/admin/companies', data);
      modal.close(); toast(c ? 'Saved' : 'Company created'); refresh();
    });
    bindCutoffHint($('#modal-body'));
  }

  function userDialog(u = null, companyId = '') {
    const cid = u ? u.company_id : companyId;
    const body = `
      <label>Email <span class="hint">(this is their username)</span><input name="username" type="email" required ${u ? 'disabled' : ''} value="${esc(u ? u.username : '')}"></label>
      <label>Full name<input name="name" maxlength="100" value="${esc(u ? u.name : '')}"></label>
      <div class="row">
        <label>Company<select name="company_id" required>${state.companies.map((c) => `<option value="${c.id}" ${String(cid) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
        <label>Role<select name="role">
          <option value="user" ${!u || u.role === 'user' ? 'selected' : ''}>User: submits own claims</option>
          <option value="admin" ${u && u.role === 'admin' ? 'selected' : ''}>Admin: sees & approves company claims</option></select></label>
      </div>
      <label>${u ? 'New password <span class="hint">(leave empty to keep the current one)</span>' : 'Password'}
        <input name="password" type="text" minlength="8" ${u ? '' : 'required'} autocomplete="new-password"></label>`;
    openModal(modalFrame(u ? 'Edit user' : 'New user', body,
      `<button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn primary">${u ? 'Save' : 'Create user'}</button>`),
    async (form) => {
      const data = Object.fromEntries(new FormData(form));
      if (u) await api('PUT', `/api/admin/users/${u.id}`, { ...data, active: u.active });
      else await api('POST', '/api/admin/users', data);
      modal.close(); toast(u ? 'User saved' : 'User created. Share the email and password with them.'); refresh();
    });
  }

  // ---------------------------------------------------------------- Company admin: team
  async function pageTeam(main) {
    const load = async () => {
      refresh = load;
      const { company, users } = await api('GET', '/api/team');
      const limit = company.max_users;
      const full = limit != null && company.active_count >= limit;
      const pct = limit ? Math.min(100, Math.round((company.active_count / limit) * 100)) : 0;
      main.innerHTML = `
        <div class="page-head"><h1>Team</h1><span class="grow"></span>
          <button class="btn primary" data-new ${full ? 'disabled title="User limit reached"' : ''}>+ User</button></div>
        <div class="cards">
          <div class="card accent"><div class="label">Active users</div>
            <div class="value">${company.active_count}${limit != null ? ` <span class="muted" style="font-size:18px;font-weight:500">/ ${limit}</span>` : ''}</div>
            ${limit != null ? `<div class="progress"><span style="width:${pct}%"></span></div>` : '<div class="sub">No user limit</div>'}</div>
          <div class="card"><div class="label">Seats left</div><div class="value">${limit == null ? '–' : Math.max(0, limit - company.active_count)}</div>
            <div class="sub">${esc(company.name)}</div></div>
        </div>
        <form class="panel" data-cutoff-form>
          <div class="panel-head"><h2>Claim cut-off</h2></div>
          <div style="max-width:520px">${cutoffField(company.cutoff_day)}</div>
          <button class="btn primary" type="submit">Save cut-off</button>
        </form>
        ${full ? '<div class="note warn">Your company has reached its user limit. Disable an account to free a seat, or ask the system administrator to raise the limit.</div>' : ''}
        <div class="panel">
          ${users.length ? `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Claims</th><th>Status</th><th></th></tr></thead><tbody>
            ${users.map((u) => `<tr>
              <td><b>${esc(u.name) || '<span class="muted">–</span>'}</b>${u.id === state.me.id ? ' <span class="badge grey">You</span>' : ''}</td><td>${esc(u.username)}</td>
              <td>${u.role === 'admin' ? '<span class="badge submitted">Admin</span>' : '<span class="badge grey">User</span>'}</td>
              <td>${u.claim_count}</td>
              <td>${u.active ? '<span class="badge approved">Active</span>' : '<span class="badge grey">Disabled</span>'}</td>
              <td><div class="actions">${u.role === 'user' ? `
                <button class="btn small" data-tact="edit" data-uid="${u.id}">Edit</button>
                <button class="btn small" data-tact="toggle" data-uid="${u.id}" ${!u.active && full ? 'disabled title="User limit reached"' : ''}>${u.active ? 'Disable' : 'Enable'}</button>
                <button class="btn small danger" data-tact="delete" data-uid="${u.id}">Delete</button>` : '<span class="hint">Managed by system administrator</span>'}</div></td></tr>`).join('')}
          </tbody></table></div>` : '<div class="empty">No users yet.</div>'}
        </div>`;
      const n = $('[data-new]', main);
      if (n && !full) n.addEventListener('click', () => teamUserDialog());
      const cf = $('[data-cutoff-form]', main);
      bindCutoffHint(cf);
      cf.addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('PUT', '/api/team/company', { cutoff_day: cf.cutoff_day.value }); toast('Cut-off saved'); load(); } catch (err) { fail(err); }
      });
      main.querySelectorAll('[data-tact]').forEach((b) => b.addEventListener('click', async () => {
        const u = users.find((x) => x.id === Number(b.dataset.uid));
        try {
          if (b.dataset.tact === 'edit') return teamUserDialog(u);
          if (b.dataset.tact === 'toggle') {
            if (u.active && !(await confirmBox('Disable user', `Disable ${u.username}? They will be signed out and cannot log in.`, 'Disable', true))) return;
            await api('PUT', `/api/team/${u.id}`, { active: !u.active }); toast(u.active ? 'User disabled' : 'User enabled'); return load();
          }
          if (await confirmBox('Delete user', `Delete ${u.username}? Users with claims can only be disabled.`, 'Delete', true)) {
            await api('DELETE', `/api/team/${u.id}`); toast('User deleted'); load();
          }
        } catch (e) { fail(e); }
      }));
    };
    await load();
  }

  function teamUserDialog(u = null) {
    const body = `
      <label>Email <span class="hint">(they sign in with this)</span><input name="username" type="email" required ${u ? 'disabled' : ''} value="${esc(u ? u.username : '')}"></label>
      <label>Full name<input name="name" maxlength="100" value="${esc(u ? u.name : '')}"></label>
      <label>${u ? 'New password <span class="hint">(leave empty to keep the current one)</span>' : 'Password <span class="hint">(at least 8 characters)</span>'}
        <input name="password" type="text" minlength="8" ${u ? '' : 'required'} autocomplete="new-password"></label>`;
    openModal(modalFrame(u ? 'Edit user' : 'New user', body,
      `<button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn primary">${u ? 'Save' : 'Create user'}</button>`),
    async (form) => {
      const data = Object.fromEntries(new FormData(form));
      if (u) await api('PUT', `/api/team/${u.id}`, { name: data.name, password: data.password });
      else await api('POST', '/api/team', data);
      modal.close(); toast(u ? 'User saved' : 'User created. Share the email and password with them.'); refresh();
    });
  }

  // ---------------------------------------------------------------- Settings
  async function pageSettings(main) {
    refresh = () => pageSettings(main);
    const me = state.me;
    main.innerHTML = `
      <div class="page-head"><h1>Settings</h1></div>
      <div class="grid-2">
        <form class="panel" data-profile>
          <h2>Profile & reminders</h2>
          <label>Name<input name="name" maxlength="100" value="${esc(me.name)}"></label>
          <label>Reminder email ${me.role === 'superadmin' ? '' : '<span class="hint">(your login email)</span>'}
            <input name="email" type="email" ${me.role === 'superadmin' ? '' : 'disabled'} value="${esc(me.email || '')}" placeholder="you@example.com"></label>
          <label class="inline" style="margin-bottom:12px"><input type="checkbox" name="reminders_enabled" ${me.reminders_enabled ? 'checked' : ''}> Email me what I still need to claim each month</label>
          <label>Send the reminder on day<select name="reminder_day">
            ${Array.from({ length: 28 }, (_, i) => i + 1).map((d) => `<option value="${d}" ${me.reminder_day === d ? 'selected' : ''}>${ordinal(d)} of the month</option>`).join('')}</select></label>
          ${!state.mailEnabled ? '<div class="note warn">Email sending is not set up on the server yet, so reminders will not go out until SMTP is configured in the server settings.</div>' : ''}
          <div class="actions" style="justify-content:flex-start">
            <button class="btn primary" type="submit">Save</button>
            <button class="btn" type="button" data-test>Send me a reminder now</button></div>
        </form>
        <form class="panel" data-password>
          <h2>Change password</h2>
          <label>Current password<input name="current" type="password" required autocomplete="current-password"></label>
          <label>New password<input name="next" type="password" minlength="8" required autocomplete="new-password"></label>
          <label>Repeat new password<input name="again" type="password" minlength="8" required autocomplete="new-password"></label>
          <button class="btn primary" type="submit">Change password</button>
        </form>
      </div>`;
    $('[data-profile]', main).addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        const r = await api('PUT', '/api/me/settings', { name: f.name.value, email: f.email.value, reminder_day: Number(f.reminder_day.value), reminders_enabled: f.reminders_enabled.checked });
        state.me = r.user; toast('Settings saved');
      } catch (err) { fail(err); }
    });
    $('[data-test]', main).addEventListener('click', async () => {
      try {
        const r = await api('POST', '/api/me/test-reminder');
        r.sent ? toast(`Reminder with ${r.count} item(s) sent to ${r.to}`) : toast(r.reason, !r.empty);
      } catch (err) { fail(err); }
    });
    $('[data-password]', main).addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      if (f.next.value !== f.again.value) return toast('The new passwords do not match.', true);
      try { await api('POST', '/api/auth/change-password', { current: f.current.value, next: f.next.value }); f.reset(); toast('Password changed'); }
      catch (err) { fail(err); }
    });
  }

  boot();
})();
