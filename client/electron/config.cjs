const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

function filePath() {
  return path.join(app.getPath('userData'), 'connections.json')
}

function loadConnections() {
  try {
    const raw = fs.readFileSync(filePath(), 'utf8')
    const data = JSON.parse(raw)
    return Array.isArray(data) ? data : []
  } catch {
    return []
  }
}

function saveConnections(list) {
  let temp = ''
  try {
    const file = filePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // 先写临时文件再原子替换，避免异常退出把配置写坏
    temp = file + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(Array.isArray(list) ? list : [], null, 2), 'utf8')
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

module.exports = { loadConnections, saveConnections, filePath }
