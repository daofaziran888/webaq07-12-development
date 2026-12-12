// 零依赖 HTTP 服务：
//   /console/                 办理台控制台（私有定位办理入口 + 回查/续办/交接入口）
//   /r/<editionId>/...        自有公开发布根（仅 public/，调试资料目录永不对外）
//   /summary                  学校报修摘要（公开口径：印次、公开脚本位置、办理状态）
//   /api/...                  受控办理 API（按印次核对委托权限）
import { createServer } from 'node:http'
import { dirname, join, normalize, resolve, extname } from 'node:path'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Store } from './lib/store.mjs'
import { Engine } from './lib/engine.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT || 8090)
const RELEASE_ROOT = resolve(HERE, process.env.RELEASE_DIR || 'releases')
const STATE_FILE = resolve(HERE, process.env.STATE_FILE || 'state/desk.json')

const store = new Store(STATE_FILE)
const engine = new Engine(store, RELEASE_ROOT)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function serveFile(res, file, fallback) {
  if (!existsSync(file) || !statSync(file).isFile()) {
    if (fallback && existsSync(fallback)) return serveFile(res, fallback)
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('未找到资源')
    return
  }
  res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' })
  res.end(readFileSync(file))
}

// 公开根静态服务：硬限定在 releases/<edition>/public 之内，private 目录任何路径都不可达。
function servePublic(res, editionId, urlPath) {
  const editionDir = resolve(RELEASE_ROOT, editionId)
  const publicDir = resolve(editionDir, 'public')
  const privateDir = resolve(editionDir, 'private')
  const wanted = normalize(decodeURIComponent(urlPath)).replace(/^([./\\])+/, '')
  const target = resolve(publicDir, wanted)
  if (!target.startsWith(publicDir + '/') && target !== publicDir) {
    res.writeHead(403); res.end('越界访问被拒绝'); return
  }
  if (!existsSync(join(editionDir, 'private', 'receipt.json'))) {
    res.writeHead(404); res.end('该印次未由维护命令定位'); return
  }
  // 双保险：任何指向 private 目录或 .map 的请求一律拒绝。
  if (target === privateDir || target.startsWith(privateDir + '/') || target.endsWith('.map')) {
    res.writeHead(404); res.end('公开地址取不到调试映射'); return
  }
  // 仅对无扩展名的前端路由做 SPA 回退；带扩展名的具体文件缺失一律 404，
  // 避免 private/receipt.json 之类路径被回退成 index.html 而返回 200。
  const fallback = extname(wanted) ? null : join(publicDir, 'index.html')
  serveFile(res, target, fallback)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('请求体必须是 JSON')
  }
}

const routes = {
  'GET /api/state': () => engine.store.snapshot(),
  'GET /api/releases': () => engine.listReleases(),
  'GET /api/summary': () => engine.publicSummary(),
  'POST /api/clock': (body) => ({ now: new Date(engine.store.setClock(body.iso)).toISOString() }),
  'POST /api/clock/reset': () => { engine.store.resetClock(); return { now: new Date(engine.store.nowMs()).toISOString() } },
  'POST /api/editions/register': (body) => engine.registerEdition(body.editionId, body.label),
  'POST /api/editions/recognize': (body) => engine.recognizeOldEdition(body.editionId, body.label),
  'POST /api/applications': (body) => engine.createApplication(body.school, body.subject, body.summary, body.reports),
  'POST /api/applications/reopen': (body) => engine.reopenApplication(body.applicationId),
  'GET /api/applications': (body, query) => {
    const app = engine.getOrNull(query.get('id'), 'applications')
    if (!app) return engine.store.snapshot().applications
    return { application: app, reports: engine.reportList(app.id) }
  },
  'POST /api/warrants/grant': (body) => engine.grantWarrant(body.editionId, body.scope, body.ttlMs),
  'POST /api/warrants/expire': (body) => engine.expireWarrant(body.warrantId),
  'POST /api/locate': (body) => engine.issueLocateOrder(body.reportId, body.warrantId),
  'POST /api/receipts': (body) => engine.createReceipt(body.orderId, body.crew),
  'POST /api/receipts/sign': (body) => engine.signReceipt(body.receiptId, body.by),
  'POST /api/receipts/notice': (body) => engine.deliverNotice(body.receiptId),
  'POST /api/receipts/review': (body) => engine.reviewReceipt(body.receiptId, body.operator, body.note),
  'POST /api/renew/operator': (body) => engine.renewByOperator(body.receiptId, body.operator),
  'POST /api/renew/crew': (body) => engine.renewForCrew(body.receiptId, body.operator),
  'POST /api/renew/confirm': (body) => engine.confirmRenewal(body.renewalId, body.by),
  'POST /api/handover': (body) => engine.handover(body.applicationId, body.successor),
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  const path = url.pathname
  try {
    if (path === '/') {
      res.writeHead(302, { location: '/console/' })
      return res.end()
    }
    if (path.startsWith('/console')) {
      const rel = path.replace(/^\/console\/?/, '') || 'index.html'
      return serveFile(res, resolve(HERE, 'console', normalize(rel).replace(/^(\.\.[/\\])+/, '')))
    }
    const publicMatch = path.match(/^\/r\/([A-Za-z0-9_-]+)(\/.*)?$/)
    if (publicMatch) {
      const [, editionId, rest] = publicMatch
      return servePublic(res, editionId, rest || '/')
    }
    if (path === '/summary') return sendJson(res, 200, engine.publicSummary())
    if (path.startsWith('/api/')) {
      const key = `${req.method} ${path}`
      const handler = routes[key]
      if (!handler) return sendJson(res, 404, { error: '未知接口' })
      const body = req.method === 'POST' ? await readBody(req) : {}
      return sendJson(res, 200, { ok: true, data: handler(body, url.searchParams) })
    }
    sendJson(res, 404, { error: '未找到' })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`办理台：http://127.0.0.1:${PORT}/console/`)
  console.log(`发布根：http://127.0.0.1:${PORT}/r/<印次编号>/`)
})
