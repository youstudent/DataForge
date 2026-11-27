/** Windows 系统代理开关：抓包时自动把 WinINET 代理指向本地抓包端口，停止时恢复原配置 */
const { app } = require('electron')
const { execFile } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
/** 通知系统代理设置变更，避免需要重启浏览器才能生效 */
const REFRESH_SCRIPT = "Add-Type -Namespace WinInet -Name Native -MemberDefinition '[DllImport(\"wininet.dll\", SetLastError = true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);'; [WinInet.Native]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null; [WinInet.Native]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null"

let applied = false
/** 修改前的原始代理配置：{ proxyEnable: '0x0'|'0x1', proxyServer: string } */
let backup = null

function backupFile() {
  return path.join(app.getPath('userData'), 'capture-proxy-backup.json')
}

function run(command, args) {
  return new Promise(resolve => {
    execFile(command, args, { windowsHide: true }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: String(stdout || ''), stderr: String(stderr || ''), error })
    })
  })
}

async function query(name) {
  const result = await run('reg', ['query', REG_KEY, '/v', name])
  if (!result.ok) return ''
  const match = /REG_\w+\s+(.*)/.exec(result.stdout)
  return match ? match[1].trim() : ''
}

function refresh() {
  if (process.platform !== 'win32') return Promise.resolve()
  return run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    REFRESH_SCRIPT,
  ])
}

function persistBackup(saved) {
  try {
    const file = backupFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(saved), 'utf8')
  } catch {
    /* 备份文件写入失败不影响代理开关 */
  }
}

function clearBackup() {
  try {
    fs.unlinkSync(backupFile())
  } catch {
    /* 文件不存在时忽略 */
  }
}

async function applyRestore(saved) {
  if (saved && String(saved.proxyEnable).toLowerCase() === '0x1' && saved.proxyServer) {
    await run('reg', ['add', REG_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '1', '/f'])
    await run('reg', ['add', REG_KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', String(saved.proxyServer), '/f'])
  } else {
    await run('reg', ['add', REG_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '0', '/f'])
  }
  await refresh()
}

/** 开启系统代理并指向本地抓包端口；首次修改前备份原始配置 */
async function enable(host, port) {
  if (process.platform !== 'win32') {
    return { ok: false, error: '当前系统暂不支持自动设置系统代理' }
  }
  if (!applied) {
    backup = {
      proxyEnable: await query('ProxyEnable'),
      proxyServer: await query('ProxyServer'),
    }
    persistBackup(backup)
  }
  const address = `${host}:${port}`
  const enableSet = await run('reg', ['add', REG_KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '1', '/f'])
  if (!enableSet.ok) return { ok: false, error: '写入系统代理开关失败' }
  const serverSet = await run('reg', ['add', REG_KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', address, '/f'])
  if (!serverSet.ok) return { ok: false, error: '写入系统代理地址失败' }
  await refresh()
  applied = true
  return { ok: true, address }
}

/** 关闭系统代理并恢复修改前的配置 */
async function disable() {
  if (process.platform !== 'win32') return { ok: true }
  applied = false
  const saved = backup
  backup = null
  if (!saved) {
    clearBackup()
    return { ok: true }
  }
  await applyRestore(saved)
  clearBackup()
  return { ok: true }
}

/** 应用异常退出时下次启动恢复：若备份文件存在说明上次未正常恢复系统代理 */
async function restoreFromCrash() {
  if (process.platform !== 'win32') return
  try {
    const file = backupFile()
    if (!fs.existsSync(file)) return
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    await applyRestore(saved)
    clearBackup()
  } catch {
    /* 恢复失败时保留备份文件，下次再试 */
  }
}

function isApplied() {
  return applied
}

module.exports = { enable, disable, restoreFromCrash, isApplied }