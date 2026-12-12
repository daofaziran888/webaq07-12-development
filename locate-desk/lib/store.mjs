// 受控数据层：所有登记、委托、报修、接修回执、续办与交接均在此流转并落盘。
// 业务术语对照：
//   印次 edition   —— 一次自有构建签发的发布版本（公开根 + 私有调试资料 + 发布回执）
//   委托 warrant   —— 诊断委托，绑定一个印次，含有效期；到期即不可新发私有位置
//   报修 report    —— 同坐标的源码定位申请，归属按各自印次核对
//   接修回执 receipt —— 维修班在获准印次下签收的接修凭据，签收事实只增不改
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'

export const WARRANT_GRANT_MS = 30 * 24 * 3600 * 1000 // 委托有效期 30 天

function freshState() {
  return {
    now: null, // 模拟时钟；null 表示使用系统时间
    editions: [],        // 印次发布登记
    applications: [],    // 报修申请（可重开）
    reports: [],         // 同坐标报修，各自绑定印次
    warrants: [],        // 诊断委托
    locateOrders: [],    // 私有定位维修定位单
    receipts: [],        // 按印次受理的私有诊断回执（接修凭据）
    reviews: [],         // 回查/续办/交接记录
    counters: { application: 0, warrant: 0, order: 0, receipt: 0 },
  }
}

export class Store {
  constructor(file) {
    this.file = file
    this.state = freshState()
    if (file && existsSync(file)) {
      this.state = JSON.parse(readFileSync(file, 'utf8'))
    }
    this.flush()
  }

  flush() {
    if (!this.file) return
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file, JSON.stringify(this.state, null, 2) + '\n')
  }

  nowMs() {
    return this.state.now ?? Date.now()
  }

  // 验收用模拟时钟，仅推进（完成提示迟到、委托到期等剧情靠它驱动）。
  setClock(iso) {
    const ms = iso ? Date.parse(iso) : null
    if (Number.isNaN(ms)) throw new Error('时钟格式应为 ISO 时间')
    this.state.now = ms
    this.expireWarrants()
    this.flush()
    return this.nowMs()
  }

  resetClock() {
    this.state.now = null
    this.flush()
  }

  seq(key, prefix) {
    const n = (this.state.counters[key] += 1)
    return `${prefix}-${String(n).padStart(3, '0')}`
  }

  get(id, list) {
    const item = this.state[list].find((entry) => entry.id === id)
    if (!item) throw new Error(`记录不存在：${id}`)
    return item
  }

  // 委托到期检查：到期委托不再具备任何新发定位权限，历史记录保留。
  expireWarrants() {
    const now = this.nowMs()
    for (const warrant of this.state.warrants) {
      if (warrant.status === '有效' && warrant.expiresAt <= now) {
        warrant.status = '到期'
        warrant.expiredAt = now
      }
    }
  }

  snapshot() {
    this.expireWarrants()
    this.flush()
    return JSON.parse(JSON.stringify(this.state))
  }
}

export function newId() {
  return randomUUID()
}
