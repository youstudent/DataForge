const { app } = require('electron')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const secretBox = require('./secret-box.cjs')

/**
 * AI 会话存储：用户数据目录下的 SQLite 数据库。
 * 会话里会带 SQL 与查询结果片段，属于隐私数据：payload / title 落库前用系统凭据加密，
 * 读取时还原；升级前的明文行在打开时自动就地加密一次。
 */
const MAX_SESSIONS = 20
const MAX_PAYLOAD = 2 * 1024 * 1024
const DB_FILE = 'ai-sessions.db'

let db = null

function dbPath() {
  return path.join(app.getPath('userData'), DB_FILE)
}

/** 把历史明文行就地加密；系统加密不可用时跳过，保持可用 */
async function migratePlaintext(database) {
  if (!(await secretBox.available())) return
  try {
    const rows = database.prepare('SELECT id, title, payload FROM sessions').all()
    const update = database.prepare('UPDATE sessions SET title = ?, payload = ? WHERE id = ?')
    for (const row of rows) {
      const title = await secretBox.seal(row.title)
      const payload = await secretBox.seal(row.payload)
      if (title !== row.title || payload !== row.payload) update.run(title, payload, row.id)
    }
  } catch {
    /* 迁移失败不影响读取（open 会把明文原样返回） */
  }
}

async function open() {
  if (db) return db
  db = new DatabaseSync(dbPath())
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions (updated_at DESC);
  `)
  await migratePlaintext(db)
  return db
}

/** 只接受结构化会话数据，限制单条大小，避免异常写入 */
function validate(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || '').trim()
  if (!id || id.length > 80) return null
  if (!Array.isArray(raw.turns) || !raw.turns.length) return null
  let payload = ''
  try {
    payload = JSON.stringify(raw)
  } catch {
    return null
  }
  if (payload.length > MAX_PAYLOAD) return null
  return {
    id,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 100) : '',
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    payload,
  }
}

async function list() {
  try {
    const database = await open()
    const rows = database.prepare(
      'SELECT id, payload FROM sessions ORDER BY updated_at DESC LIMIT ?',
    ).all(MAX_SESSIONS)
    const update = database.prepare('UPDATE sessions SET payload = ? WHERE id = ?')
    const result = []
    for (const row of rows) {
      const { text, resealed } = await secretBox.openValue(row.payload)
      // 系统密钥轮换时按新密钥重写这一行
      if (resealed) {
        try {
          update.run(resealed, row.id)
        } catch {
          /* 重写失败不影响本次读取 */
        }
      }
      try {
        result.push(JSON.parse(text))
      } catch {
        /* 忽略损坏或解不开的记录 */
      }
    }
    return { ok: true, sessions: result }
  } catch (error) {
    return { ok: false, error: error.message, sessions: [] }
  }
}

async function save(raw) {
  const entry = validate(raw)
  if (!entry) return { ok: false, error: '会话数据无效或超过大小限制' }
  try {
    const database = await open()
    database.prepare(`
      INSERT INTO sessions (id, title, created_at, updated_at, payload)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        payload = excluded.payload
    `).run(
      entry.id,
      await secretBox.seal(entry.title),
      entry.createdAt,
      entry.updatedAt,
      await secretBox.seal(entry.payload),
    )
    database.prepare(`
      DELETE FROM sessions WHERE id NOT IN (
        SELECT id FROM sessions ORDER BY updated_at DESC LIMIT ?
      )
    `).run(MAX_SESSIONS)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

async function remove(id) {
  const value = String(id || '').trim()
  if (!value) return { ok: false, error: '缺少会话标识' }
  try {
    const database = await open()
    database.prepare('DELETE FROM sessions WHERE id = ?').run(value)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

function close() {
  if (!db) return
  try {
    db.close()
  } catch {
    /* ignore */
  }
  db = null
}

module.exports = { list, save, remove, close, dbPath }