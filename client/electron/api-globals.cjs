/**
 * 接口测试公共配置：主进程 userData 目录下的 api-globals.json。
 * 保存全局请求头、默认变量与多套环境（{ version: 2, headers, variables, environments }），
 * 先写临时文件再原子替换，避免异常退出把数据写坏。
 *
 * 变量解析顺序：环境里的同名变量覆盖默认变量（dev / test / prod 各一套 token 时最常用）。
 * 旧版文件（version: 1，没有 environments）读进来时按「无环境」处理，不需要迁移脚本。
 */
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const secretBox = require('./secret-box.cjs')

const MAX_BYTES = 1024 * 1024
const MAX_ROWS = 200
const DEFAULT_TIMEOUT_SECONDS = 30
const MIN_TIMEOUT_SECONDS = 1
const MAX_TIMEOUT_SECONDS = 120

function filePath() {
  return path.join(app.getPath('userData'), 'api-globals.json')
}

function cleanText(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}

/** 单行：{ enabled, key, value, desc }，丢弃全空行 */
function normalizeRow(row, keyLimit, valueLimit, descLimit) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null
  const entry = {
    enabled: row.enabled !== false,
    key: cleanText(row.key, keyLimit).trim(),
    value: cleanText(row.value, valueLimit),
    desc: cleanText(row.desc, descLimit).trim(),
  }
  if (!entry.key && !entry.value) return null
  return entry
}

function normalizeRows(raw, keyLimit, valueLimit, descLimit) {
  if (!Array.isArray(raw)) return null
  const rows = []
  for (const item of raw) {
    const row = normalizeRow(item, keyLimit, valueLimit, descLimit)
    if (!row) continue
    rows.push(row)
    if (rows.length >= MAX_ROWS) break
  }
  return rows
}

/** 请求设置：目前只有超时（秒），超出范围回落默认值 */
function normalizeSettings(raw) {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const value = Number(data.timeoutSeconds)
  const timeoutSeconds = Number.isFinite(value)
    ? Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.round(value)))
    : DEFAULT_TIMEOUT_SECONDS
  // 默认自动携带 Cookie 罐里的内容
  return { timeoutSeconds, cookieEnabled: data.cookieEnabled !== false }
}

/** 环境 ID 由渲染层生成，只接受安全字符，避免变成任意键名 */
const ENV_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const MAX_ENVIRONMENTS = 20
const MAX_ENV_NAME = 60

function normalizeEnvironment(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  // id 先整体校验再使用：超长的 id 说明数据有问题，不能裁一刀就当合法
  const id = String(raw.id || '').trim()
  if (!ENV_ID_PATTERN.test(id)) return null
  // 缺 variables 的环境按空处理，不整体丢弃（保住用户的名字与 id）
  const variables = normalizeRows(raw.variables, 200, 4000, 200) || []
  return {
    id,
    name: cleanText(raw.name, MAX_ENV_NAME).trim() || '未命名环境',
    variables,
  }
}

/** 环境按 id 去重、丢弃非法项，最多 20 套 */
function normalizeEnvironments(raw) {
  if (!Array.isArray(raw)) return []
  const list = []
  const seen = new Set()
  for (const item of raw) {
    const env = normalizeEnvironment(item)
    if (!env || seen.has(env.id)) continue
    seen.add(env.id)
    list.push(env)
    if (list.length >= MAX_ENVIRONMENTS) break
  }
  return list
}

/** 只接受带 headers/variables 两个数组的对象，其余一律拒绝 */
function normalizeStore(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const headers = normalizeRows(data.headers, 200, 4000, 200)
  const variables = normalizeRows(data.variables, 200, 4000, 200)
  if (!headers || !variables) return null
  const environments = normalizeEnvironments(data.environments)
  const wanted = cleanText(data.activeEnvironmentId, 64).trim()
  return {
    version: 2,
    settings: normalizeSettings(data.settings),
    headers,
    variables,
    environments,
    // 指向不存在的环境时视为「不使用环境」，避免界面上显示了一个空环境
    activeEnvironmentId: environments.some(env => env.id === wanted) ? wanted : '',
  }
}

/** 对每个环境里的变量做加解密（与默认变量同一套规则） */
async function mapEnvironments(list, mapper) {
  return Promise.all(list.map(async env => ({ ...env, variables: await mapper(env.variables) })))
}

/** 升级前存下的明文凭据：读取时顺手改写成密文 */
async function migrateSealed(store) {
  try {
    const sealed = {
      ...store,
      headers: await secretBox.sealRows(store.headers),
      variables: await secretBox.sealRows(store.variables),
      environments: await mapEnvironments(store.environments, secretBox.sealRows),
    }
    const next = JSON.stringify(sealed, null, 2)
    if (next === JSON.stringify(store, null, 2)) return
    const file = filePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temp = file + '.tmp'
    fs.writeFileSync(temp, next, 'utf8')
    fs.renameSync(temp, file)
  } catch {
    /* 迁移失败不影响读取 */
  }
}

/** 全局请求头与变量里的凭据同样加密落盘（如 Authorization、access_token） */
async function loadStore() {
  try {
    const raw = fs.readFileSync(filePath(), 'utf8')
    const store = normalizeStore(JSON.parse(raw))
    if (!store) return null
    await migrateSealed(store)
    const ctx = { reseal: false }
    const loaded = {
      ...store,
      headers: await secretBox.openRows(store.headers, ctx),
      variables: await secretBox.openRows(store.variables, ctx),
      environments: await mapEnvironments(store.environments, rows => secretBox.openRows(rows, ctx)),
    }
    // 系统密钥轮换后按新密钥重写一遍，避免旧密文以后解不开
    if (ctx.reseal) await saveStore(loaded)
    return loaded
  } catch {
    return null
  }
}

async function saveStore(data) {
  const normalized = normalizeStore(data)
  if (!normalized) return { ok: false, error: '公共配置格式不正确' }
  const store = {
    ...normalized,
    headers: await secretBox.sealRows(normalized.headers),
    variables: await secretBox.sealRows(normalized.variables),
    environments: await mapEnvironments(normalized.environments, secretBox.sealRows),
  }
  let temp = ''
  try {
    const file = filePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const payload = JSON.stringify(store, null, 2)
    if (Buffer.byteLength(payload) > MAX_BYTES) {
      return { ok: false, error: '公共配置超过 1MB 上限' }
    }
    temp = file + '.tmp'
    fs.writeFileSync(temp, payload, 'utf8')
    fs.renameSync(temp, file)
    return { ok: true, path: file }
  } catch (error) {
    if (temp) {
      try {
        fs.unlinkSync(temp)
      } catch {
        /* 清理临时文件失败可忽略 */
      }
    }
    return { ok: false, error: error.message }
  }
}

module.exports = { loadStore, saveStore, filePath, MAX_ENVIRONMENTS }

/** 单元测试专用出口：环境归一化是纯函数，不依赖 electron */
module.exports.__testing = { normalizeStore, normalizeEnvironments, normalizeEnvironment }
