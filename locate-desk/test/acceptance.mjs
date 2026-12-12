// 端到端验收（虚构学校：格物中学 · 科学/数学印次与报修）
// 用法：node test/acceptance.mjs
// 脚本会：1) 重新发布三印次 2) 起测试服务 3) 走完全部业务剧情 4) 无头浏览器打开两个公开根
//        5) 核验调试映射/调试指向/摘要私有位置全部不可见
import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { rm, readFile } from 'node:fs/promises'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const PORT = 8123
const BASE = `http://127.0.0.1:${PORT}`
const STATE = join(ROOT, 'state', 'acceptance.json')

let pass = 0
const failures = []
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`) }
  else { failures.push(`${name} ${detail}`); console.log(`  ✗ ${name} ${detail}`) }
}
async function api(path, body) {
  const res = await fetch(BASE + path, body ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  } : {})
  const payload = await res.json()
  if (!res.ok || payload.ok === false) throw new Error(`${path} → ${payload.error || res.status}`)
  return payload.data
}
async function httpGet(path) {
  const res = await fetch(BASE + path)
  return { status: res.status, text: await res.text() }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- 0. 重新发布 ----------
console.log('\n[0] 维护命令发布三印次（科学/数学同一次自有构建 + 旧科学印次）')
execFileSync('node', ['build-publish.mjs'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] })
await rm(STATE, { force: true })

const server = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), STATE_FILE: 'state/acceptance.json', RELEASE_DIR: 'releases' },
  stdio: ['ignore', 'pipe', 'inherit'],
})
for (let i = 0; i < 50; i += 1) {
  try { await fetch(BASE + '/api/state'); break } catch { await sleep(150) }
}

try {
  // ---------- 1. 维护命令各自定位，公开页面无映射 ----------
  console.log('\n[1] 已签发印次由维护命令各自定位')
  const releases = await api('/api/releases')
  check('定位到三个已签发印次', releases.length === 3, releases.map((r) => r.editionId).join(','))
  const sci = releases.find((r) => r.editionId === 'sci-2026a')
  const math = releases.find((r) => r.editionId === 'math-2026a')
  const old = releases.find((r) => r.editionId === 'sci-2019old')
  check('科学数学同一次构建', sci.buildId === math.buildId)
  check('两份发布回执各自独立（公开根不同）', sci.publicRoot !== math.publicRoot)

  // ---------- 2. 发布登记 ----------
  console.log('\n[2] 印次发布登记，为私有定位提供指定印次维修定位单依据')
  await api('/api/editions/register', { editionId: 'sci-2026a' })
  await api('/api/editions/register', { editionId: 'math-2026a' })
  let dupRejected = false
  try { await api('/api/editions/register', { editionId: 'sci-2026a' }) } catch { dupRejected = true }
  check('印次不可重复登记', dupRejected)

  // ---------- 3. 同一申请：科学、数学同坐标报修 ----------
  console.log('\n[3] 同一申请挂科学/数学两笔同坐标报修')
  // 坐标取自发布回执（两印次行列相同）
  const receiptOnDisk = JSON.parse(await readFile(join(ROOT, 'releases/sci-2026a/private/receipt.json'), 'utf8'))
  const c = receiptOnDisk.coordinate
  const app = await api('/api/applications', {
    school: '虚构·格物中学', subject: '科学/数学',
    summary: '同坐标报修，按各自印次核对归属',
    reports: [
      { editionId: 'sci-2026a', scriptPath: c.scriptPath, line: c.line, column: c.column },
      { editionId: 'math-2026a', scriptPath: c.scriptPath, line: c.line, column: c.column },
    ],
  })
  const state1 = await api('/api/state')
  const reports = state1.reports.filter((r) => r.applicationId === app.id)
  check('两笔报修归属各自印次', reports[0].editionId === 'sci-2026a' && reports[1].editionId === 'math-2026a')
  const sciReport = reports.find((r) => r.editionId === 'sci-2026a')
  const mathReport = reports.find((r) => r.editionId === 'math-2026a')

  // ---------- 4. 首次办理：只有科学委托有效 ----------
  console.log('\n[4] 首次办理：仅科学委托有效')
  const sciWarrant = await api('/api/warrants/grant', {
    editionId: 'sci-2026a', scope: '按印次受理的私有诊断', ttlMs: 120_000,
  })
  let mathBlocked = false
  try {
    await api('/api/locate', { reportId: mathReport.id, warrantId: sciWarrant.id })
  } catch (error) { mathBlocked = error.message.includes('不符') }
  check('数学报修不能借科学委托定位（印次不符）', mathBlocked)
  const sciOrder = await api('/api/locate', { reportId: sciReport.id, warrantId: sciWarrant.id })
  check('科学委托下开具科学维修定位单（含私有源码位置）',
    Boolean(sciOrder.source && sciOrder.sourceLine && sciOrder.evidence))
  const state2 = await api('/api/state')
  check('被拒的数学报修没有产生任何定位单',
    !state2.locateOrders.some((o) => o.reportId === mathReport.id))

  // ---------- 5. 维修班签收，完成提示迟到 ----------
  console.log('\n[5] 科学接修回执签收，完成提示尚未送达')
  const sciReceipt = await api('/api/receipts', { orderId: sciOrder.id })
  const signed = await api('/api/receipts/sign', { receiptId: sciReceipt.id, by: '维修班·周师傅' })
  check('回执已签收且完成提示缺失（提示迟到）', signed.status === '已签收' && signed.noticeAt === null)
  let doubleSignBlocked = false
  try { await api('/api/receipts/sign', { receiptId: sciReceipt.id }) } catch { doubleSignBlocked = true }
  check('签收事实不可重复/改写', doubleSignBlocked)

  // ---------- 6. 时钟推进：科学委托到期、数学委托获批 ----------
  console.log('\n[6] 推进时钟：科学委托到期，数学委托获批，维修班重开原申请')
  await api('/api/clock', { iso: new Date(Date.now() + 300_000).toISOString() })
  const state3 = await api('/api/state')
  check('科学委托已自动到期', state3.warrants.find((w) => w.id === sciWarrant.id).status === '到期')
  const mathWarrant = await api('/api/warrants/grant', { editionId: 'math-2026a' })
  const reopened = await api('/api/applications/reopen', { applicationId: app.id })
  check('原申请已重开', reopened.status === '重开办理中')

  // ---------- 7. 重开后各归其印次 ----------
  console.log('\n[7] 重开后：科学只能看历史，数学按新委托进入受控私有定位')
  let expiredBlocked = false
  try { await api('/api/locate', { reportId: sciReport.id, warrantId: sciWarrant.id }) }
  catch (error) { expiredBlocked = /到期|有效期/.test(error.message) }
  check('科学委托到期后不能新发科学源码位置', expiredBlocked)
  let crossBlocked = false
  try { await api('/api/locate', { reportId: sciReport.id, warrantId: mathWarrant.id }) }
  catch (error) { crossBlocked = error.message.includes('不符') }
  check('数学委托同样不能替科学印次取得私有位置（同脚本同行列也不行）', crossBlocked)
  const mathOrder = await api('/api/locate', { reportId: mathReport.id, warrantId: mathWarrant.id })
  check('数学按新委托开具数学印次维修定位单', mathOrder.editionId === 'math-2026a' && Boolean(mathOrder.source))
  const mathReceipt = await api('/api/receipts', { orderId: mathOrder.id })
  await api('/api/receipts/sign', { receiptId: mathReceipt.id, by: '维修班·周师傅' })

  // ---------- 8. 同一签收事实保全：回查/续办两路径 ----------
  console.log('\n[8] 科学签收事实保全：回查与两种续办凭同一签收证据')
  const review = await api('/api/receipts/review', { receiptId: sciReceipt.id })
  check('回查拿到的是同一张科学接修回执', review.receipt.id === sciReceipt.id)
  check('回查证据与原签收证据一致', review.review.evidence === sciOrder.evidence)
  // 路径 A：值班员径办
  const renewalA = await api('/api/renew/operator', { receiptId: sciReceipt.id, operator: '值班员·吴老师' })
  check('值班员径办续办立即可回查原回执', renewalA.status === '可回查原回执' && renewalA.evidence === sciOrder.evidence)
  // 路径 B：维修班报回——首次重开待确认
  const renewalB = await api('/api/renew/crew', { receiptId: sciReceipt.id })
  check('维修班报回续办首次显示待确认', renewalB.status === '待确认')
  const confirmed = await api('/api/renew/confirm', { renewalId: renewalB.id, by: '维修班·周师傅' })
  check('维修班确认后续办成立，仍引用同一证据', confirmed.status === '已确认' && confirmed.evidence === sciOrder.evidence)
  const state4 = await api('/api/state')
  const storedSciReceipt = state4.receipts.find((r) => r.id === sciReceipt.id)
  check('原科学签收人/时间原样保全', storedSciReceipt.signedBy === '维修班·周师傅' && storedSciReceipt.signedAt === signed.signedAt)
  // 迟到的完成提示此时才送达
  const noticed = await api('/api/receipts/notice', { receiptId: sciReceipt.id })
  check('完成提示迟到但可补送达，签收时间不变', noticed.noticeAt !== null && noticed.signedAt === signed.signedAt)

  // ---------- 9. 接班人从另一入口重进：核查本次委托权限 ----------
  console.log('\n[9] 接班人核查：已记录接修可回查，缺有效委托不能接手')
  const handover1 = await api('/api/handover', { applicationId: app.id, successor: '接班维修员·郑师傅' })
  const sciCheck = handover1.perReport.find((p) => p.editionId === 'sci-2026a')
  const mathCheck = handover1.perReport.find((p) => p.editionId === 'math-2026a')
  check('科学印次无有效委托→不能接手但接修记录可回查', sciCheck.canTakeOver === false && sciCheck.receiptId === sciReceipt.id)
  check('数学印次委托有效→可接手', mathCheck.canTakeOver === true)
  check('整单接手要求全部印次具备有效委托', handover1.takeOver === false)

  // ---------- 10. 旧科学印次凭原发布回执补认，再按当次有效委托定位 ----------
  console.log('\n[10] 旧科学印次补认与公开根验证')
  const recognized = await api('/api/editions/recognize', { editionId: 'sci-2019old' })
  check('旧科学印次已补认', recognized.recognized === true && recognized.editionId === 'sci-2019old')
  const oldApp = await api('/api/applications', {
    school: '虚构·格物中学', subject: '科学（旧印次）', summary: '旧印次补认后按当次委托定位',
    reports: [{ editionId: 'sci-2019old', scriptPath: c.scriptPath, line: c.line, column: c.column }],
  })
  const stBefore = await api('/api/state')
  const oldReport = stBefore.reports.find((r) => r.applicationId === oldApp.id)
  let oldBlocked = false
  try { await api('/api/locate', { reportId: oldReport.id, warrantId: mathWarrant.id }) }
  catch (error) { oldBlocked = /不符|到期|有效/.test(error.message) }
  check('补认后未持本印次有效委托仍不能定位（数学委托不能跨印次）', oldBlocked)
  const oldWarrant = await api('/api/warrants/grant', { editionId: 'sci-2019old' })
  const oldOrder = await api('/api/locate', { reportId: oldReport.id, warrantId: oldWarrant.id })
  check('旧印次在当次有效委托下可定位，且回执印次为旧印次',
    oldOrder.editionId === 'sci-2019old' && oldOrder.evidence !== sciOrder.evidence)

  // ---------- 11. HTTP 公开面：两个公开根、脚本、映射、摘要 ----------
  console.log('\n[11] 公开面核验（HTTP）')
  for (const editionId of ['sci-2026a', 'math-2026a']) {
    const index = await httpGet(`/r/${editionId}/`)
    check(`${editionId} 公开根可访问`, index.status === 200 && index.text.includes('id="app"'))
    const assetMatch = index.text.match(/assets\/[A-Za-z0-9_.-]+\.js/g) || []
    const mainAsset = assetMain(assetMatch)
    const js = await httpGet(`/r/${editionId}/${mainAsset}`)
    check(`${editionId} 公开脚本正常返回`, js.status === 200 && js.text.length > 1000)
    check(`${editionId} 公开脚本不带调试指向 sourceMappingURL`, !/sourceMappingURL/.test(js.text))
    const mapProbe = await httpGet(`/r/${editionId}/${mainAsset}.map`)
    check(`${editionId} 公开地址取不到调试映射（404）`, mapProbe.status === 404)
    const privateProbe = await httpGet(`/r/${editionId}/private/receipt.json`)
    check(`${editionId} 私有发布回执不经公开根暴露`, privateProbe.status === 404)
    const proof = await httpGet(`/r/${editionId}/release-proof.txt`)
    check(`${editionId} 仅公开发布凭据（回执哈希，无映射内容）`,
      proof.status === 200 && /receiptSha256=/.test(proof.text) && !proof.text.includes('sourcesContent'))
  }
  const summary = await httpGet('/summary')
  check('学校摘要可公开访问', summary.status === 200)
  const leaked = /sourcesContent|sourceMappingURL|node_modules|\.vue|sourceLine|originalSource/.test(summary.text)
  check('学校摘要不含任何私有源码位置/调试线索', !leaked)
  const summaryJson = JSON.parse(summary.text)
  const allowedKeys = new Set(['edition', 'publicScript', 'line', 'column', 'publicRoot', 'handling'])
  check('摘要只含印次、公开脚本位置和办理状态',
    summaryJson.every((a) => a.reports.every((r) =>
      Object.keys(r).every((k) => allowedKeys.has(k)) && r.edition && r.publicScript && r.handling)))

  // ---------- 12. 无头浏览器实际打开两个公开根 ----------
  console.log('\n[12] 无头 Chromium 打开两个公开根，应用真实加载')
  for (const editionId of ['sci-2026a', 'math-2026a']) {
    const dom = chromiumDump(`${BASE}/r/${editionId}/`)
    check(`${editionId} 浏览器中 Vue 应用已挂载渲染`, /<div id="app"[^>]*>\s*<(nav|div|section|header)/.test(dom) && dom.includes('试卷'))
    check(`${editionId} 浏览器 DOM 中无映射线索`, !dom.includes('sourceMappingURL'))
  }
  const consoleDom = chromiumDump(`${BASE}/console/`)
  check('办理台控制台页面可打开', consoleDom.includes('私有定位办理台'))
} catch (error) {
  failures.push(`验收异常: ${error.stack || error.message}`)
  console.error(error)
} finally {
  server.kill()
}

function assetMain(assets) {
  return assets.find((a) => /app-.*\.js$/.test(a)) || assets[0]
}
function chromiumDump(url) {
  const out = execFileSync('chromium', [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--virtual-time-budget=8000', '--dump-dom', url,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return out
}

console.log(`\n结果：${pass} 项通过，${failures.length} 项失败`)
if (failures.length) {
  console.log('失败项：\n - ' + failures.join('\n - '))
  process.exit(1)
}
console.log('全部验收通过。')
