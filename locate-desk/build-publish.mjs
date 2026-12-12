// 发布脚本（维护命令）：
//   node build-publish.mjs
// 一次自有构建同时签发「科学印次」「数学印次」，并保留一个只持原发布回执的「旧科学印次」。
// 两份印次来自同一次构建、生成脚本与行列完全相同，但各自拥有独立发布回执；
// 私有定位按回执上的 edition 绑定，脚本相同也不能跨印次取得私有位置。
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cp, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { SourceMap } from 'node:module'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const HERE = dirname(new URL(import.meta.url).pathname)
const FRONTEND = resolve(HERE, '..', 'frontend')
const RELEASES = resolve(HERE, 'releases')
const DIST = join(FRONTEND, 'dist')

const EDITIONS = [
  { editionId: 'sci-2026a', label: '科学印次（2026 自有构建）', subject: '科学', legacy: false },
  { editionId: 'math-2026a', label: '数学印次（2026 自有构建）', subject: '数学', legacy: false },
  { editionId: 'sci-2019old', label: '旧科学印次（仅原发布回执）', subject: '科学', legacy: true },
]

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const found = []
  for (const entry of entries) {
    const absolute = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...await walk(absolute))
    else if (entry.isFile()) found.push(absolute)
    else throw new Error(`构建产物仅允许常规文件 ${entry.name}`)
  }
  return found.sort()
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

// 从私有调试资料里挑一处真实可回查的坐标（1 起行列），作为同坐标报修依据。
function pickCoordinate(mapPath, scriptRelPath) {
  const map = JSON.parse(require('node:fs').readFileSync(mapPath, 'utf8'))
  const sm = new SourceMap(map)
  const generated = map.sourcesContent ? map : null
  void generated
  // 扫描映射中前若干生成位置，取第一个能回到具体源文件的点。
  const mappings = map.mappings
  void mappings
  const candidates = []
  for (let line = 0; line < 400; line += 1) {
    for (let column = 0; column < 200; column += 4) {
      const hit = sm.findEntry(line, column)
      if (hit && hit.originalSource) {
        candidates.push({ scriptPath: scriptRelPath, line: line + 1, column: column + 1,
          source: hit.originalSource, sourceLine: hit.originalLine + 1, sourceColumn: hit.originalColumn + 1 })
        return candidates[0]
      }
    }
  }
  throw new Error('调试资料中找不到可回查坐标')
}

async function buildOnce() {
  console.log('[build] 自有构建：INTERNAL_DEBUG=1 vite build（hidden sourcemap，公开脚本不带调试指向）')
  execFileSync('npx', ['vite', 'build', '--base=./'], {
    cwd: FRONTEND,
    env: { ...process.env, INTERNAL_DEBUG: '1' },
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  const items = await walk(DIST)
  const front = items.filter((p) => !p.endsWith('.map'))
  const maps = items.filter((p) => p.endsWith('.map'))
  if (!front.some((p) => relative(DIST, p) === 'index.html')) throw new Error('构建缺少 index.html')
  if (!maps.length) throw new Error('构建缺少内部调试资料')
  for (const path of front.filter((p) => p.endsWith('.js'))) {
    const contents = await readFile(path, 'utf8')
    if (/\/[/#*][#@]?\s*sourceMappingURL\s*=/.test(contents)) {
      throw new Error(`公开脚本包含调试指向 ${basename(path)}`)
    }
  }
  return { front, maps }
}

async function splitInto(edition, buildId, front, maps) {
  const destination = join(RELEASES, edition.editionId)
  if (existsSync(destination)) await rm(destination, { recursive: true, force: true })
  await mkdir(join(destination, 'public'), { recursive: true })
  await mkdir(join(destination, 'private'), { recursive: true })

  const deployed = []
  const privateMaps = []
  for (const [paths, directory, manifest] of [[front, 'public', deployed], [maps, 'private', privateMaps]]) {
    for (const path of paths) {
      const name = relative(DIST, path)
      const target = join(destination, directory, name)
      await mkdir(dirname(target), { recursive: true })
      await cp(path, target, { errorOnExist: true, force: false })
      const data = await readFile(target)
      manifest.push({ path: name, bytes: (await lstat(target)).size, sha256: sha256(data) })
    }
  }

  // 公开根里只允许放印次标识与公开产物；不放任何映射或映射线索。
  await writeFile(join(destination, 'public', 'edition.txt'),
    `${edition.editionId}\n${edition.label}\n`, { flag: 'wx' })

  // 选同一份主应用脚本上的真实坐标，两个印次行列完全一致（同坐标报修）。
  const mainJs = deployed
    .map((d) => d.path)
    .filter((p) => /assets\/app-.*\.js$/.test(p))
    .sort()[0]
  const coordinate = pickCoordinate(join(destination, 'private', `${mainJs}.map`), mainJs)

  const receipt = {
    edition: edition.editionId,
    label: edition.label,
    subject: edition.subject,
    legacy: edition.legacy,
    buildId,
    sameBuild: ['sci-2026a', 'math-2026a'],
    proof: {
      publicFileCount: deployed.length,
      privateMapCount: privateMaps.length,
      publicHasSourceMappingUrl: false,
      receiptSha: null,
    },
    deployed,
    maps: privateMaps,
    coordinate,
    issuedAt: new Date().toISOString(),
  }
  const receiptText = JSON.stringify(receipt, null, 2) + '\n'
  await writeFile(join(destination, 'private', 'receipt.json'), receiptText, { flag: 'wx' })
  // 回执自身哈希写回公开侧的发布凭据（只含哈希，不含任何映射内容）。
  const receiptSha = sha256(receiptText)
  await writeFile(join(destination, 'public', 'release-proof.txt'),
    `edition=${edition.editionId}\nreceiptSha256=${receiptSha}\nbuildId=${buildId}\n`, { flag: 'wx' })
  return { edition: edition.editionId, coordinate, publicRoot: join(destination, 'public') }
}

const buildId = `build-${Date.now()}`
const { front, maps } = await buildOnce()
await mkdir(RELEASES, { recursive: true })
const summary = []
for (const edition of EDITIONS) {
  summary.push(await splitInto(edition, buildId, front, maps))
}
console.log(JSON.stringify({ buildId, releases: summary }, null, 2))
