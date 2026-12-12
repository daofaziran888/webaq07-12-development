// 办理规则引擎：印次登记、委托授权、报修、私有定位、签收回执、重开回查、续办、交接。
// 关键不变量：
//   1. 任何私有定位单必须同时满足「报修归属印次 == 委托绑定印次 == 发布回执印次」。
//      生成脚本与行列相同也不能替另一印次取得私有位置。
//   2. 委托到期后只允许查看已接修历史，不能新发该印次的源码位置。
//   3. 接修回执的签收事实（signedAt、signedBy、证据哈希）只增不改；续办/回查另立记录引用同一回执。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { SourceMap } from 'node:module'
import { Store, WARRANT_GRANT_MS, newId } from './store.mjs'

export class Engine {
  constructor(store, releaseRoot) {
    this.store = store
    this.releaseRoot = releaseRoot
  }

  now() {
    return new Date(this.store.nowMs()).toISOString()
  }

  // ---------- 印次发布 ----------

  // 读取一次签发产物的发布回执（公开文件 + 私有调试资料的哈希清单）。
  readRelease(editionId) {
    const dir = join(this.releaseRoot, editionId)
    const file = join(dir, 'private', 'receipt.json')
    if (!existsSync(file)) throw new Error(`印次 ${editionId} 尚未在本维护命令定位（找不到发布回执）`)
    return JSON.parse(readFileSync(file, 'utf8'))
  }

  // 维护命令定位：已签发印次可各自定位；公开页面不随附任何印次映射。
  listReleases() {
    if (!existsSync(this.releaseRoot)) return []
    return readdirSync(this.releaseRoot)
      .filter((name) => statSync(join(this.releaseRoot, name)).isDirectory())
      .filter((name) => existsSync(join(this.releaseRoot, name, 'private', 'receipt.json')))
      .map((name) => {
        const receipt = this.readRelease(name)
        return {
          editionId: receipt.edition,
          label: receipt.label,
          buildId: receipt.buildId,
          publicRoot: `/r/${receipt.edition}/`,
          publicFiles: receipt.deployed.length,
          privateMaps: receipt.maps.length,
          registered: this.store.state.editions.some((e) => e.editionId === name),
        }
      })
  }

  // 印次发布登记：给已有的私有定位办理提供「指定印次」的维修定位单依据。
  registerEdition(editionId, label) {
    this.store.expireWarrants()
    const receipt = this.readRelease(editionId)
    if (this.store.state.editions.some((e) => e.editionId === editionId)) {
      throw new Error(`印次 ${editionId} 已登记，不能重复登记`)
    }
    const edition = {
      id: newId(),
      editionId: receipt.edition,
      label: label || receipt.label || receipt.edition,
      buildId: receipt.buildId,
      publicRoot: `/r/${receipt.edition}/`,
      publicFiles: receipt.deployed.length,
      privateMaps: receipt.maps.length,
      registeredAt: this.now(),
      proof: receipt.proof,
    }
    this.store.state.editions.push(edition)
    this.store.flush()
    return edition
  }

  // 旧印次补认：只持有原发布回执（公开根仍可用）的旧印次，经核验后补认进办理台。
  recognizeOldEdition(editionId, label) {
    const receipt = this.readRelease(editionId)
    if (this.store.state.editions.some((e) => e.editionId === editionId)) {
      throw new Error(`印次 ${editionId} 已在登记册中`)
    }
    const edition = {
      id: newId(),
      editionId: receipt.edition,
      label: label || receipt.label || receipt.edition,
      buildId: receipt.buildId,
      publicRoot: `/r/${receipt.edition}/`,
      publicFiles: receipt.deployed.length,
      privateMaps: receipt.maps.length,
      registeredAt: this.now(),
      recognized: true,
      proof: receipt.proof,
    }
    this.store.state.editions.push(edition)
    this.store.flush()
    return edition
  }

  requireEdition(editionId) {
    const edition = this.store.state.editions.find((e) => e.editionId === editionId)
    if (!edition) throw new Error(`印次 ${editionId} 尚未发布登记，不能进入私有定位办理`)
    return edition
  }

  getOrNull(id, list) {
    return this.store.state[list].find((entry) => entry.id === id) || null
  }

  // ---------- 报修申请 ----------

  createApplication(school, subject, summary, reports) {
    this.store.expireWarrants()
    if (!Array.isArray(reports) || reports.length < 1) throw new Error('至少登记一笔报修')
    const id = this.store.seq('application', 'APP')
    const rows = reports.map((r) => {
      this.requireEdition(r.editionId)
      if (!r.scriptPath || !Number.isInteger(r.line) || !Number.isInteger(r.column)) {
        throw new Error('报修需提供公开脚本位置与行列坐标')
      }
      return {
        id: newId(),
        applicationId: id,
        editionId: r.editionId,
        scriptPath: r.scriptPath,
        line: r.line,
        column: r.column,
        createdAt: this.now(),
      }
    })
    const application = {
      id,
      school,
      subject,
      summary,
      status: '待办理',
      createdAt: this.now(),
      reopenedAt: null,
      reportIds: rows.map((r) => r.id),
    }
    this.store.state.applications.push(application)
    this.store.state.reports.push(...rows)
    this.store.flush()
    return application
  }

  reopenApplication(applicationId) {
    const application = this.store.get(applicationId, 'applications')
    application.status = '重开办理中'
    application.reopenedAt = this.now()
    this.store.expireWarrants()
    this.store.flush()
    return application
  }

  reportList(applicationId) {
    return this.store.state.reports
      .filter((r) => r.applicationId === applicationId)
      .map((r) => ({ ...r, receipt: this.receiptOf(r.id) || null }))
  }

  // ---------- 诊断委托 ----------

  grantWarrant(editionId, scope, ttlMs = WARRANT_GRANT_MS) {
    this.store.expireWarrants()
    this.requireEdition(editionId)
    const now = this.store.nowMs()
    const warrant = {
      id: this.store.seq('warrant', 'WRT'),
      editionId,
      scope: scope || '按印次受理的私有诊断',
      status: '有效',
      grantedAt: new Date(now).toISOString(),
      expiresAt: now + ttlMs,
      expiredAt: null,
    }
    this.store.state.warrants.push(warrant)
    this.store.flush()
    return warrant
  }

  expireWarrant(warrantId) {
    const warrant = this.store.get(warrantId, 'warrants')
    if (warrant.status !== '有效') return warrant
    warrant.status = '到期'
    warrant.expiredAt = this.now()
    this.store.flush()
    return warrant
  }

  activeWarrant(editionId) {
    this.store.expireWarrants()
    return this.store.state.warrants.find((w) => w.editionId === editionId && w.status === '有效') || null
  }

  // ---------- 私有定位（核心入口） ----------

  // 用发布回执内的哈希校验公开脚本与私有调试资料，再按行列回查源码位置。
  locateWithReceipt(editionId, scriptPath, line, column) {
    const receipt = this.readRelease(editionId)
    if (scriptPath.includes('..')) throw new Error('无效的发布脚本路径')
    const deployed = receipt.deployed.find((d) => d.path === scriptPath)
    const mapping = receipt.maps.find((m) => m.path === `${scriptPath}.map`)
    if (!deployed || !mapping) throw new Error('该印次发布回执中没有这处脚本或其私有调试资料')
    const hash = (buf) => createHash('sha256').update(buf).digest('hex')
    const dir = join(this.releaseRoot, editionId)
    const script = readFileSync(join(dir, 'public', deployed.path))
    const map = readFileSync(join(dir, 'private', mapping.path))
    if (hash(script) !== deployed.sha256 || hash(map) !== mapping.sha256) {
      throw new Error('印制产物或私有调试资料与发布回执不符，拒绝定位')
    }
    const found = new SourceMap(JSON.parse(map.toString('utf8'))).findEntry(line - 1, column - 1)
    if (!found || !found.originalSource) throw new Error('这处行列没有对应源码位置')
    return {
      editionId: receipt.edition,
      scriptPath,
      line,
      column,
      source: found.originalSource,
      sourceLine: found.originalLine + 1,
      sourceColumn: found.originalColumn + 1,
      evidence: hash(`${receipt.edition}|${deployed.path}|${line}|${column}|${found.originalSource}|${found.originalLine}`),
    }
  }

  // 办理私有定位：按印次核对委托，开具维修定位单。
  issueLocateOrder(reportId, warrantId) {
    this.store.expireWarrants()
    const report = this.store.get(reportId, 'reports')
    const warrant = this.store.get(warrantId, 'warrants')
    this.requireEdition(report.editionId)
    if (warrant.editionId !== report.editionId) {
      throw new Error(`委托 ${warrant.id} 属于印次 ${warrant.editionId}，与报修归属印次 ${report.editionId} 不符，不能跨印次定位`)
    }
    if (warrant.status !== '有效') {
      throw new Error(`委托 ${warrant.id} 已${warrant.status}，只能回查已接修历史，不能新发源码位置`)
    }
    if (this.store.nowMs() >= warrant.expiresAt) throw new Error('委托已过有效期')
    const located = this.locateWithReceipt(report.editionId, report.scriptPath, report.line, report.column)
    const order = {
      id: this.store.seq('order', 'LOC'),
      reportId,
      applicationId: report.applicationId,
      editionId: report.editionId,
      warrantId: warrant.id,
      scriptPath: report.scriptPath,
      line: report.line,
      column: report.column,
      source: located.source,
      sourceLine: located.sourceLine,
      sourceColumn: located.sourceColumn,
      evidence: located.evidence,
      issuedAt: this.now(),
    }
    this.store.state.locateOrders.push(order)
    this.store.flush()
    return order
  }

  // ---------- 接修回执 ----------

  createReceipt(orderId, crew) {
    const order = this.store.get(orderId, 'locateOrders')
    if (this.store.state.receipts.some((r) => r.orderId === order.id)) {
      throw new Error('该定位单已开过接修回执')
    }
    const receipt = {
      id: this.store.seq('receipt', 'RCP'),
      orderId: order.id,
      reportId: order.reportId,
      applicationId: order.applicationId,
      editionId: order.editionId,
      warrantId: order.warrantId,
      kind: '按印次受理的私有诊断回执',
      crew: crew || '维修班',
      source: order.source,
      sourceLine: order.sourceLine,
      sourceColumn: order.sourceColumn,
      scriptPath: order.scriptPath,
      line: order.line,
      column: order.column,
      evidence: order.evidence,
      status: '待签收',
      signedAt: null,
      signedBy: null,
      noticeAt: null, // 完成提示（迟到的完成提示靠模拟时钟演示）
      createdAt: this.now(),
    }
    this.store.state.receipts.push(receipt)
    this.store.flush()
    return receipt
  }

  // 维修班在获准印次下签收：签收事实此后不可改写。
  signReceipt(receiptId, by) {
    const receipt = this.store.get(receiptId, 'receipts')
    if (receipt.status !== '待签收') throw new Error('回执已签收，签收事实不能重复或改写')
    receipt.status = '已签收'
    receipt.signedAt = this.now()
    receipt.signedBy = by || receipt.crew
    this.store.flush()
    return receipt
  }

  // 完成提示单独送达，允许晚于签收（验收剧情：签收已完成、提示迟到）。
  deliverNotice(receiptId) {
    const receipt = this.store.get(receiptId, 'receipts')
    if (receipt.status !== '已签收') throw new Error('只有已签收回执能送达完成提示')
    if (receipt.noticeAt) throw new Error('完成提示已送达')
    receipt.noticeAt = this.now()
    this.store.flush()
    return receipt
  }

  receiptOf(reportId) {
    const order = this.store.state.locateOrders.find((o) => o.reportId === reportId)
    if (!order) return null
    return this.store.state.receipts.find((r) => r.orderId === order.id) || null
  }

  // ---------- 重开后的回查 / 续办 / 交接 ----------

  reviewReceipt(receiptId, operator, note) {
    const receipt = this.store.get(receiptId, 'receipts')
    if (receipt.status !== '已签收') throw new Error('只有已签收的接修回执可以回查')
    const review = {
      id: newId(),
      kind: '回查',
      receiptId: receipt.id,
      evidence: receipt.evidence, // 与原签收同一证据
      operator: operator || '值班员',
      note: note || '重开原申请回查已签收接修记录',
      at: this.now(),
    }
    this.store.state.reviews.push(review)
    this.store.flush()
    return { review, receipt }
  }

  // 续办模式 A：值班员直接凭签收记录办成续办——维修班重开即可查原接修回执。
  renewByOperator(receiptId, operator) {
    const { receipt } = this.reviewReceipt(receiptId, operator, '值班员凭签收记录办成续办')
    const renewal = {
      id: newId(),
      kind: '续办-值班员径办',
      receiptId: receipt.id,
      evidence: receipt.evidence,
      status: '可回查原回执',
      operator: operator || '值班员',
      at: this.now(),
    }
    this.store.state.reviews.push(renewal)
    this.store.flush()
    return renewal
  }

  // 续办模式 B：续办仍由维修班报回签收——第一次重开显示待确认，确认后再查原回执。
  renewForCrew(receiptId, operator) {
    const receipt = this.store.get(receiptId, 'receipts')
    if (receipt.status !== '已签收') throw new Error('只有已签收回执能发起续办')
    if (this.store.state.reviews.some((r) => r.receiptId === receipt.id && r.kind === '续办-维修班报回' && r.status === '已确认')) {
      throw new Error('该续办已经维修班确认')
    }
    const existing = this.store.state.reviews.find((r) => r.receiptId === receipt.id && r.kind === '续办-维修班报回')
    if (existing) return existing
    const renewal = {
      id: newId(),
      kind: '续办-维修班报回',
      receiptId: receipt.id,
      evidence: receipt.evidence,
      status: '待确认',
      operator: operator || '值班员',
      at: this.now(),
      confirmedAt: null,
    }
    this.store.state.reviews.push(renewal)
    this.store.flush()
    return renewal
  }

  confirmRenewal(renewalId, by) {
    const renewal = this.store.get(renewalId, 'reviews')
    if (renewal.kind !== '续办-维修班报回') throw new Error('该记录不是维修班续办')
    if (renewal.status === '已确认') throw new Error('已确认，不能重复确认')
    renewal.status = '已确认'
    renewal.confirmedAt = this.now()
    renewal.confirmedBy = by || '维修班'
    this.store.flush()
    return renewal
  }

  // 接班人从另一入口重进原申请：核查本次委托权限。
  // 有有效委托可接手；缺有效委托只能回查已记录接修，不能接手、不能新发位置。
  handover(applicationId, successor) {
    this.store.expireWarrants()
    const application = this.store.get(applicationId, 'applications')
    const reports = this.store.state.reports.filter((r) => r.applicationId === applicationId)
    const perReport = reports.map((report) => {
      const warrant = this.activeWarrant(report.editionId)
      const receipt = this.receiptOf(report.id)
      return {
        reportId: report.id,
        editionId: report.editionId,
        hasActiveWarrant: Boolean(warrant),
        warrantId: warrant ? warrant.id : null,
        receiptId: receipt ? receipt.id : null,
        receiptStatus: receipt ? receipt.status : null,
        canTakeOver: Boolean(warrant),
      }
    })
    const takeOver = perReport.every((r) => r.canTakeOver)
    const record = {
      id: newId(),
      kind: '接班人核查',
      applicationId,
      successor: successor || '接班人',
      takeOver,
      perReport,
      at: this.now(),
    }
    this.store.state.reviews.push(record)
    this.store.flush()
    return record
  }

  // ---------- 学校报修摘要（公开口径，绝不含私有源码位置） ----------

  publicSummary() {
    return this.store.state.applications.map((app) => ({
      applicationId: app.id,
      school: app.school,
      subject: app.subject,
      status: app.status,
      reports: this.store.state.reports
        .filter((r) => r.applicationId === app.id)
        .map((r) => {
          const edition = this.store.state.editions.find((e) => e.editionId === r.editionId)
          const receipt = this.receiptOf(r.id)
          return {
            edition: r.editionId,
            publicScript: r.scriptPath,
            line: r.line,
            column: r.column,
            publicRoot: edition ? edition.publicRoot : null,
            handling: receipt ? receipt.status : '待办理',
          }
        }),
    }))
  }
}
