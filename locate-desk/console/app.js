// 办理台控制台逻辑：所有动作走 /api，状态每次动作后整体刷新。
const $ = (sel, root = document) => root.querySelector(sel)
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel))

async function api(path, body) {
  const res = await fetch(path, body ? {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  } : {})
  const payload = await res.json()
  if (!res.ok || payload.ok === false) throw new Error(payload.error || `请求失败 ${res.status}`)
  return payload.data
}

let state = null
let reportDraftCount = 0

function flash(message, ok = true) {
  const el = $('#flash')
  el.textContent = message
  el.className = ok ? 'ok' : 'err'
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function row(cells) {
  return `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`
}

async function refresh() {
  state = await api('/api/state')
  $('#clock').textContent = new Date(nowMs()).toLocaleString('zh-CN')
  renderEditions()
  renderApplications()
  renderWarrants()
  renderLocate()
  renderReviews()
  renderSummary()
}

function nowMs() {
  return state.now ?? Date.now()
}

// ---------- ① 印次 ----------
async function loadReleases() {
  return api('/api/releases')
}

async function renderEditions() {
  const releases = await loadReleases()
  const registered = new Set(state.editions.map((e) => e.editionId))
  $('#editionRows').innerHTML = releases.map((r) => row([
    esc(r.editionId),
    esc(r.label),
    esc(r.buildId),
    `<a href="${r.publicRoot}" target="_blank">${r.publicRoot}</a>`,
    `${r.publicFiles} / ${r.privateMaps}`,
    registered.has(r.editionId) ? '已登记' : (r.registered ? '已登记' : '待登记'),
    registered.has(r.editionId)
      ? '—'
      : `<button data-act="register" data-id="${esc(r.editionId)}">${r.editionId.includes('old') ? '凭原发布回执补认' : '发布登记'}</button>`,
  ])).join('') || row(['<em>维护命令暂未定位到已签发印次</em>'])
}

// ---------- ② 申请 ----------
function editionOptions() {
  return state.editions.map((e) => `<option value="${esc(e.editionId)}">${esc(e.editionId)}（${esc(e.label)}）</option>`).join('')
}

function addReportRow(prefill) {
  reportDraftCount += 1
  const div = document.createElement('div')
  div.className = 'report-draft'
  div.innerHTML = `
    <label>印次 <select name="editionId">${editionOptions() || '<option value="">请先登记印次</option>'}</select></label>
    <label>公开脚本 <input name="scriptPath" value="${esc(prefill?.scriptPath || '')}" placeholder="assets/app-xxxx.js"></label>
    <label>行 <input name="line" type="number" value="${esc(prefill?.line || '')}"></label>
    <label>列 <input name="column" type="number" value="${esc(prefill?.column || '')}"></label>
    <button type="button" data-act="remove-draft">移除</button>`
  $('#reportRows').append(div)
}

function renderApplications() {
  $('#appRows').innerHTML = state.applications.map((app) => {
    const reports = state.reports.filter((r) => r.applicationId === app.id)
    const detail = reports.map((r) => {
      const receipt = receiptOf(r.id)
      return `<div>${esc(r.editionId)} · ${esc(r.scriptPath)}@${r.line},${r.column} · ${receipt ? esc(receipt.status) : '待办理'}</div>`
    }).join('')
    return row([
      esc(app.id),
      `${esc(app.school)}<br>${esc(app.subject)}`,
      esc(app.status),
      detail,
      `<button data-act="goto-review" data-id="${esc(app.id)}">回查入口</button>`,
    ])
  }).join('')
  if (!reportDraftCount && state.editions.length) seedReportDrafts()
}

function seedReportDrafts() {
  const ids = state.editions.map((e) => e.editionId).filter((id) => !id.includes('old'))
  for (const editionId of ids.slice(0, 2)) addReportRow({ editionId })
}

function receiptOf(reportId) {
  const order = state.locateOrders.find((o) => o.reportId === reportId)
  return order ? state.receipts.find((r) => r.orderId === order.id) : null
}

// ---------- ③ 委托 ----------
function renderWarrants() {
  $('#warrantEdition').innerHTML = editionOptions()
  $('#warrantRows').innerHTML = state.warrants.map((w) => row([
    esc(w.id), esc(w.editionId), esc(w.status),
    new Date(w.grantedAt).toLocaleString('zh-CN'),
    new Date(w.expiresAt).toLocaleString('zh-CN'),
    w.status === '有效' ? `<button data-act="expire" data-id="${esc(w.id)}">宣告到期</button>` : '—',
  ])).join('')
}

// ---------- ④ 私有定位 ----------
function renderLocate() {
  const reportOptions = state.reports.map((r) => {
    const warrant = state.warrants.find((w) => w.editionId === r.editionId && w.status === '有效')
    return `<option value="${esc(r.id)}">${esc(r.applicationId)} / ${esc(r.editionId)} / ${esc(r.scriptPath)}@${r.line},${r.column}${warrant ? '' : '（该印次无有效委托）'}</option>`
  }).join('')
  $('#locateReport').innerHTML = reportOptions || '<option value="">暂无报修</option>'
  $('#locateWarrant').innerHTML = state.warrants.map((w) =>
    `<option value="${esc(w.id)}">${esc(w.id)} · ${esc(w.editionId)} · ${esc(w.status)}</option>`).join('')
    || '<option value="">暂无委托</option>'

  $('#orderRows').innerHTML = state.locateOrders.map((o) => row([
    esc(o.id), esc(o.editionId), esc(o.warrantId),
    `${esc(o.scriptPath)}@${o.line},${o.column}`,
    `<b class="private">${esc(o.source)}:${o.sourceLine},${o.sourceColumn}</b>`,
    esc(o.evidence.slice(0, 12)),
  ])).join('')

  $('#receiptRows').innerHTML = state.receipts.map((r) => row([
    esc(r.id), esc(r.editionId), esc(r.status),
    r.signedAt ? `${esc(r.signedBy)} · ${new Date(r.signedAt).toLocaleString('zh-CN')}` : '—',
    r.noticeAt ? new Date(r.noticeAt).toLocaleString('zh-CN') : '<em>提示迟到/未送达</em>',
    [
      r.status === '待签收' ? `<button data-act="sign" data-id="${esc(r.id)}">维修班签收</button>` : '',
      r.status === '已签收' && !r.noticeAt ? `<button data-act="notice" data-id="${esc(r.id)}">送达完成提示</button>` : '',
      r.status === '已签收' ? `<button data-act="review" data-id="${esc(r.id)}">回查接修回执</button>` : '',
    ].join(' '),
  ])).join('')
}

// ---------- ⑤ 回查/续办/交接 ----------
function renderReviews() {
  $('#reviewApp').innerHTML = state.applications.map((a) =>
    `<option value="${esc(a.id)}">${esc(a.id)} · ${esc(a.status)} · ${esc(a.school)}</option>`).join('')
  const appId = $('#reviewApp').value || state.applications[0]?.id
  if (appId) $('#reviewApp').value = appId
  const reports = state.reports.filter((r) => r.applicationId === appId)
  $('#reviewDetail').innerHTML = reports.map((r) => {
    const receipt = receiptOf(r.id)
    const warrant = state.warrants.find((w) => w.editionId === r.editionId && w.status === '有效')
    if (!receipt) return `<p>${esc(r.editionId)}：尚无接修回执。${warrant ? '可在④办理私有定位。' : '<b>缺少有效委托，不能接手。</b>'}</p>`
    return `<p><b>${esc(receipt.id)}</b>（${esc(receipt.editionId)}，${esc(receipt.kind)}）状态：${esc(receipt.status)}
      证据：${esc(receipt.evidence.slice(0, 16))}…
      <button data-act="renew-operator" data-id="${esc(receipt.id)}">值班员径办续办</button>
      <button data-act="renew-crew" data-id="${esc(receipt.id)}">转维修班报回续办</button></p>`
  }).join('') || '<p>暂无申请</p>'

  $('#renewRows').innerHTML = state.reviews.filter((r) => r.kind.startsWith('续办') || r.kind === '回查').map((r) => row([
    esc(r.kind), esc(r.receiptId), esc(r.status || '已留痕'),
    `${esc(r.operator || r.confirmedBy || '')} · ${new Date(r.at).toLocaleString('zh-CN')}`,
    r.kind === '续办-维修班报回' && r.status === '待确认'
      ? `<button data-act="renew-confirm" data-id="${esc(r.id)}">维修班确认</button>` : '—',
  ])).join('')

  $('#handoverRows').innerHTML = state.reviews.filter((r) => r.kind === '接班人核查').map((r) => row([
    new Date(r.at).toLocaleString('zh-CN'),
    esc(r.successor),
    r.takeOver ? '可以接手' : '<b class="err-text">不能接手（缺有效委托）</b>',
    r.perReport.map((p) => `${esc(p.editionId)}：有效委托=${p.hasActiveWarrant ? '是' : '否'}，接修记录=${p.receiptId || '无'}`).join('<br>'),
  ])).join('')
}

// ---------- ⑥ 摘要 ----------
async function renderSummary() {
  const summary = await api('/api/summary')
  $('#summaryBox').textContent = JSON.stringify(summary, null, 2)
  $('#publicLinks').innerHTML = state.editions.map((e) =>
    `<p><a href="${esc(e.publicRoot)}" target="_blank">公开根 ${esc(e.editionId)}</a></p>`).join('')
}

// ---------- 事件 ----------
$$('.tabs button').forEach((btn) => btn.addEventListener('click', () => activateTab(btn.dataset.tab)))

function activateTab(tab) {
  $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab))
  $$('section[data-pane]').forEach((s) => { s.hidden = s.dataset.pane !== tab })
  const url = new URL(location.href)
  url.searchParams.set('tab', tab)
  history.replaceState(null, '', url)
}

// 支持深链进入指定办理入口（如接班人从另一入口直接进入回查/交接页）。
const initialTab = new URLSearchParams(location.search).get('tab')
if (initialTab && $$('.tabs button').some((b) => b.dataset.tab === initialTab)) {
  activateTab(initialTab)
}

document.addEventListener('click', async (event) => {
  const btn = event.target.closest('button[data-act]')
  if (!btn) return
  try {
    const act = btn.dataset.act
    if (act === 'clock-set') await api('/api/clock', { iso: $('#clockIso').value })
    else if (act === 'clock-reset') await api('/api/clock/reset')
    else if (act === 'register') await api('/api/editions/register', { editionId: btn.dataset.id })
    else if (act === 'add-report' || btn.id === 'addReport') addReportRow()
    else if (act === 'remove-draft') btn.closest('.report-draft').remove()
    else if (act === 'expire') await api('/api/warrants/expire', { warrantId: btn.dataset.id })
    else if (act === 'sign') await api('/api/receipts/sign', { receiptId: btn.dataset.id })
    else if (act === 'notice') await api('/api/receipts/notice', { receiptId: btn.dataset.id })
    else if (act === 'review') { await api('/api/receipts/review', { receiptId: btn.dataset.id }); flash('已回查同一张接修回执（同一签收证据）') }
    else if (act === 'renew-operator') await api('/api/renew/operator', { receiptId: btn.dataset.id })
    else if (act === 'renew-crew') await api('/api/renew/crew', { receiptId: btn.dataset.id })
    else if (act === 'renew-confirm') await api('/api/renew/confirm', { renewalId: btn.dataset.id })
    else if (act === 'reopen') await api('/api/applications/reopen', { applicationId: $('#reviewApp').value })
    else if (act === 'handover') await api('/api/handover', { applicationId: $('#reviewApp').value, successor: '接班维修员' })
    else if (act === 'goto-review') {
      $$('.tabs button').find((b) => b.dataset.tab === 'reviews').click()
      $('#reviewApp').value = btn.dataset.id
      renderReviews()
      return
    }
    flash('操作完成')
    await refresh()
  } catch (error) {
    flash(error.message, false)
  }
})

$('#addReport').addEventListener('click', () => addReportRow())

$('#appForm').addEventListener('submit', async (event) => {
  event.preventDefault()
  try {
    const fd = new FormData(event.target)
    const drafts = $$('.report-draft').map((d) => ({
      editionId: d.querySelector('[name=editionId]').value,
      scriptPath: d.querySelector('[name=scriptPath]').value.trim(),
      line: Number(d.querySelector('[name=line]').value),
      column: Number(d.querySelector('[name=column]').value),
    }))
    await api('/api/applications', {
      school: fd.get('school'), subject: fd.get('subject'), summary: fd.get('summary'), reports: drafts,
    })
    flash('申请已提交')
    await refresh()
  } catch (error) {
    flash(error.message, false)
  }
})

$('#warrantForm').addEventListener('submit', async (event) => {
  event.preventDefault()
  try {
    const fd = new FormData(event.target)
    await api('/api/warrants/grant', { editionId: fd.get('editionId'), scope: fd.get('scope') })
    flash('诊断委托已获批')
    await refresh()
  } catch (error) {
    flash(error.message, false)
  }
})

$('#locateForm').addEventListener('submit', async (event) => {
  event.preventDefault()
  try {
    const fd = new FormData(event.target)
    await api('/api/locate', { reportId: fd.get('reportId'), warrantId: fd.get('warrantId') })
    flash('维修定位单已开具（印次/委托/回执三方一致）')
    await refresh()
  } catch (error) {
    flash(error.message, false)
  }
})

refresh().catch((error) => flash(error.message, false))
