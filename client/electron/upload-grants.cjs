/**
 * 上传文件的路径授权：渲染层只能拿到令牌，真实路径留在主进程。
 * 令牌 30 分钟过期，最多保留 20 个，避免权限无限累积。
 */
const fs = require('node:fs')
const path = require('node:path')

const TTL = 30 * 60 * 1000
const MAX_GRANTS = 20
const MAX_FILE_BYTES = 32 * 1024 * 1024

const grants = new Map()
let seq = 0

function grant(filePath) {
  const resolved = path.resolve(filePath)
  const stat = fs.statSync(resolved)
  if (!stat.isFile()) throw new Error('请选择文件')
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(`文件超过 ${MAX_FILE_BYTES / 1024 / 1024} MB，无法上传`)
  }
  const token = `up-${++seq}-${Math.random().toString(36).slice(2, 10)}`
  grants.set(token, { path: resolved, createdAt: Date.now() })
  if (grants.size > MAX_GRANTS) {
    const oldest = [...grants.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]
    if (oldest) grants.delete(oldest[0])
  }
  return { token, name: path.basename(resolved), size: stat.size }
}

function resolveToken(token) {
  const key = String(token || '')
  const entry = grants.get(key)
  if (!entry) throw new Error('文件授权已失效，请重新选择文件')
  if (Date.now() - entry.createdAt > TTL) {
    grants.delete(key)
    throw new Error('文件授权已过期，请重新选择文件')
  }
  if (!fs.existsSync(entry.path)) throw new Error('文件已被移动或删除，请重新选择')
  return entry.path
}

function release(token) {
  grants.delete(String(token || ''))
  return { ok: true }
}

module.exports = { grant, resolveToken, release, MAX_FILE_BYTES }
