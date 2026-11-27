/**
 * 本地文件路径授权：只有经主进程原生对话框选中的文件，渲染层后续才能按路径引用。
 *
 * 为什么不用 csv 那样的一次性令牌：私钥与 SQLite 库需要在重启后继续按路径复用
 * （连接配置里存的是路径），所以这里按类别持久化一份白名单。
 * 白名单只由对话框写入，渲染层无法添加 —— 被注入的页面拿不到「任意读文件」的能力。
 */
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const FILE_NAME = 'path-grants.json'
/** 每类最多保留多少条，避免白名单无限增长 */
const KINDS = { sqlite: 50, sshKey: 50 }

let cache = null
let overrideFile = ''

function storePath() {
  return overrideFile || path.join(app.getPath('userData'), FILE_NAME)
}

function normalize(filePath) {
  const resolved = path.resolve(String(filePath || '').trim())
  // Windows 路径大小写不敏感，统一小写，避免同一文件被登记成两条
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function emptyStore() {
  const store = {}
  for (const kind of Object.keys(KINDS)) store[kind] = []
  return store
}

function loadStore() {
  if (cache) return cache
  const store = emptyStore()
  try {
    const data = JSON.parse(fs.readFileSync(storePath(), 'utf8'))
    for (const kind of Object.keys(KINDS)) {
      const list = data && Array.isArray(data[kind]) ? data[kind] : []
      store[kind] = list
        .filter(item => typeof item === 'string' && item)
        .slice(0, KINDS[kind])
    }
  } catch {
    /* 文件缺失或损坏时按空白名单处理 */
  }
  cache = store
  return store
}

function persist() {
  try {
    const file = storePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temp = file + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(loadStore(), null, 2), 'utf8')
    fs.renameSync(temp, file)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** 登记一个刚由原生对话框选中的路径 */
function grant(filePath, kind) {
  if (!KINDS[kind]) throw new Error('不支持的文件类别')
  const key = normalize(filePath)
  const list = loadStore()[kind]
  if (!list.includes(key)) {
    list.unshift(key)
    if (list.length > KINDS[kind]) list.length = KINDS[kind]
    persist()
  }
  return key
}

/** 该路径是否由对话框授权过 */
function allowed(filePath, kind) {
  if (!KINDS[kind]) return false
  const key = normalize(filePath)
  return loadStore()[kind].includes(key)
}

module.exports = { grant, allowed, storePath, KINDS }

/** 单元测试出口：把白名单指向临时文件，避免触碰真实 userData */
module.exports.__testing = {
  useFile(file) {
    overrideFile = String(file || '')
    cache = null
  },
  reset() {
    cache = null
  },
}
