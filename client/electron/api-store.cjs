/**
 * 接口测试数据存储：主进程 userData 目录下的 api-store.json。
 * 保存接口目录与已保存接口（{ version: 2, folders, items }），
 * 先写临时文件再原子替换，避免异常退出把数据写坏。
 */
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const secretBox = require('./secret-box.cjs')

const MAX_BYTES = 5 * 1024 * 1024

function filePath() {
  return path.join(app.getPath('userData'), 'api-store.json')
}

/** 只接受带 folders/items 两个数组的对象，其余一律拒绝 */
function normalizeStore(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if (!Array.isArray(data.folders) || !Array.isArray(data.items)) return null
  if (data.folders.length > 500 || data.items.length > 3000) return null
  return { version: 2, folders: data.folders, items: data.items }
}

/**
 * 认证信息（Bearer / Basic / 认证类请求头）落盘前用系统凭据加密，
 * 读取时还原，渲染层拿到的仍是明文，行为不变。
 * 注意：保存的接口是扁平结构（SavedApiRequest extends RequestConfig），
 * 认证字段直接挂在 item 上，没有嵌套的 config。
 */
async function sealItem(item) {
  if (!item || typeof item !== 'object') return item
  return {
    ...item,
    authToken: await secretBox.seal(item.authToken),
    authPassword: await secretBox.seal(item.authPassword),
    headers: await secretBox.sealRows(item.headers),
  }
}

async function openItem(item, ctx) {
  if (!item || typeof item !== 'object') return item
  const token = await secretBox.openValue(item.authToken)
  const password = await secretBox.openValue(item.authPassword)
  if ((token.resealed || password.resealed) && ctx) ctx.reseal = true
  return {
    ...item,
    authToken: token.text,
    authPassword: password.text,
    headers: await secretBox.openRows(item.headers, ctx),
  }
}

/** 升级前存下的明文凭据：读取时顺手改写成密文，避免明文长期留在磁盘上 */
async function migrateSealed(store) {
  try {
    const sealed = { ...store, items: await Promise.all(store.items.map(sealItem)) }
    const next = JSON.stringify(sealed, null, 2)
    if (next === JSON.stringify(store, null, 2)) return
    const file = filePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temp = file + '.tmp'
    fs.writeFileSync(temp, next, 'utf8')
    fs.renameSync(temp, file)
  } catch {
    /* 迁移失败不影响读取（返回值仍是明文，功能不受影响） */
  }
}

async function loadStore() {
  try {
    const raw = fs.readFileSync(filePath(), 'utf8')
    const parsed = JSON.parse(raw)
    const store = normalizeStore(parsed)
    if (!store) return null
    await migrateSealed(store)
    const ctx = { reseal: false }
    const loaded = { ...store, items: await Promise.all(store.items.map(item => openItem(item, ctx))) }
    // 系统密钥轮换后按新密钥重写一遍，避免旧密文以后解不开
    if (ctx.reseal) await saveStore(loaded)
    return loaded
  } catch {
    return null
  }
}

async function saveStore(data) {
  const normalized = normalizeStore(data)
  if (!normalized) return { ok: false, error: '接口数据格式不正确' }
  const store = { ...normalized, items: await Promise.all(normalized.items.map(sealItem)) }
  let temp = ''
  try {
    const file = filePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const payload = JSON.stringify(store, null, 2)
    if (Buffer.byteLength(payload) > MAX_BYTES) {
      return { ok: false, error: '接口数据超过 5MB 上限' }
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

module.exports = { loadStore, saveStore, filePath }
