/**
 * 服务器概览采集：主进程在既有 SSH 会话上执行一段**固定只读脚本**，
 * 输出用 ##SECTION 分段，再由纯函数解析成结构化的概览数据。
 *
 * 安全约定：
 * - 脚本内容写死在本文件，不接受渲染层传入的命令；
 * - 只读：hostname / uname / /proc / df / who / docker ps / systemctl 查询；
 * - 输出上限见 ops.cjs，避免恶意主机用超长输出把内存打满。
 */

/** 采样间隔（秒）：CPU 与网卡速率需要两次读数求差 */
const SAMPLE_SECONDS = 1

const SCRIPT = [
  'export LC_ALL=C',
  'echo "##T1"; date +%s%N 2>/dev/null',
  'echo "##HOSTNAME"; hostname 2>/dev/null',
  'echo "##UPTIME"; cat /proc/uptime 2>/dev/null',
  'echo "##LOADAVG"; cat /proc/loadavg 2>/dev/null',
  'echo "##OS"; cat /etc/os-release 2>/dev/null | head -n 20',
  'echo "##KERNEL"; uname -srm 2>/dev/null',
  'echo "##CPU1"; cat /proc/stat 2>/dev/null | head -n 1',
  'echo "##CPUINFO"; grep -m1 -E "^(model name|Processor|Hardware)" /proc/cpuinfo 2>/dev/null | cut -d: -f2-',
  'nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null',
  'echo "##MEM"; head -n 12 /proc/meminfo 2>/dev/null',
  'echo "##DISK"; df -kP 2>/dev/null | head -n 24',
  'echo "##NET1"; cat /proc/net/dev 2>/dev/null',
  'echo "##WHO"; who 2>/dev/null | wc -l',
  `sleep ${SAMPLE_SECONDS}`,
  'echo "##T2"; date +%s%N 2>/dev/null',
  'echo "##CPU2"; cat /proc/stat 2>/dev/null | head -n 1',
  'echo "##NET2"; cat /proc/net/dev 2>/dev/null',
  'echo "##DOCKER"',
  'if command -v docker >/dev/null 2>&1; then docker ps --format "{{.Names}}|{{.Image}}|{{.Status}}" 2>/dev/null | head -n 15; else echo "__UNAVAILABLE__"; fi',
  'echo "##SYSTEMD"',
  'if command -v systemctl >/dev/null 2>&1; then systemctl is-system-running 2>/dev/null; systemctl list-units --state=failed --no-legend --no-pager 2>/dev/null | head -n 15; else echo "__UNAVAILABLE__"; fi',
  'echo "##END"',
].join('\n')

/** 把 "##NAME" 分段还原成 { NAME: [行...] } */
function splitSections(raw) {
  const sections = {}
  let current = ''
  for (const line of String(raw || '').split('\n')) {
    const matched = /^##([A-Z0-9]+)\s*$/.exec(line.trim())
    if (matched) {
      current = matched[1]
      sections[current] = []
      continue
    }
    if (current) sections[current].push(line)
  }
  return sections
}

function textOf(sections, name) {
  const lines = sections[name]
  return lines ? lines.join('\n').trim() : ''
}

/** /etc/os-release 的 KEY=value（值可能带引号） */
function parseRelease(lines) {
  const map = {}
  for (const line of lines || []) {
    const index = line.indexOf('=')
    if (index <= 0) continue
    const key = line.slice(0, index).trim()
    let value = line.slice(index + 1).trim()
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    map[key] = value
  }
  return map
}

/** /proc/stat 的 cpu 行 → { total, idle } */
function parseCpuLine(line) {
  const parts = String(line || '').trim().split(/\s+/)
  if (parts[0] !== 'cpu') return null
  // guest / guest_nice 已计入 user / nice，取前 8 项避免重复累加
  const values = parts.slice(1, 9).map(Number)
  if (values.length < 4 || values.some(value => Number.isNaN(value))) return null
  const total = values.reduce((sum, value) => sum + value, 0)
  const idle = (values[3] || 0) + (values[4] || 0)
  return { total, idle }
}

function cpuUsageOf(before, after) {
  if (!before || !after) return null
  const total = after.total - before.total
  const idle = after.idle - before.idle
  if (total <= 0) return null
  return Math.min(100, Math.max(0, Math.round((1 - idle / total) * 100)))
}

function parseMeminfo(lines) {
  const map = {}
  for (const line of lines || []) {
    const matched = /^(\w+):\s+(\d+)/.exec(line.trim())
    if (matched) map[matched[1]] = Number(matched[2])
  }
  return map
}

/** df -kP 输出；跳过伪文件系统与系统内部挂载点 */
function parseDf(lines) {
  const disks = []
  for (const line of lines || []) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 6) continue
    const [filesystem, sizeKb, usedKb, availableKb, usePercent] = parts
    const mount = parts.slice(5).join(' ')
    if (!/^\d+$/.test(sizeKb)) continue
    if (/^(tmpfs|devtmpfs|udev|overlay|none|shm|efivarfs|squashfs|ramfs)$/i.test(filesystem)) continue
    if (/^\/(snap|sys|proc|run|dev)(\/|$)/.test(mount)) continue
    disks.push({
      filesystem,
      mount,
      sizeKb: Number(sizeKb),
      usedKb: Number(usedKb),
      availableKb: Number(availableKb),
      usagePercent: Math.min(100, Math.max(0, Number(usePercent.replace('%', '')) || 0)),
    })
    if (disks.length >= 8) break
  }
  return disks
}

/** /proc/net/dev → 接口累计收发字节 */
function parseNetDev(lines) {
  const map = new Map()
  for (const line of lines || []) {
    const matched = /^\s*([\w.:@-]+):\s*(.+)$/.exec(line)
    if (!matched) continue
    const name = matched[1]
    if (name === 'lo') continue
    const values = matched[2].trim().split(/\s+/).map(Number)
    if (values.length < 16 || values.some(value => Number.isNaN(value))) continue
    map.set(name, { rxBytes: values[0], txBytes: values[8] })
  }
  return map
}

function parseNetwork(before, after, seconds) {
  const rows = []
  for (const [name, current] of after) {
    const previous = before.get(name) || current
    const delta = Math.max(0, Number(seconds) || SAMPLE_SECONDS)
    rows.push({
      name,
      rxBytes: current.rxBytes,
      txBytes: current.txBytes,
      rxRate: Math.max(0, Math.round((current.rxBytes - previous.rxBytes) / delta)),
      txRate: Math.max(0, Math.round((current.txBytes - previous.txBytes) / delta)),
    })
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name))
}

function parseDocker(lines) {
  const rows = (lines || []).map(line => line.trim()).filter(Boolean)
  if (!rows.length || rows[0] === '__UNAVAILABLE__') {
    return { available: false, containers: [] }
  }
  const containers = []
  for (const row of rows) {
    const [name, image, ...rest] = row.split('|')
    if (!name || !name.trim()) continue
    containers.push({
      name: name.trim(),
      image: (image || '').trim(),
      status: rest.join('|').trim(),
    })
  }
  return { available: true, containers }
}

function parseSystemd(lines) {
  const rows = (lines || []).map(line => line.trim()).filter(Boolean)
  if (!rows.length || rows[0] === '__UNAVAILABLE__') {
    return { available: false, state: '', failed: [] }
  }
  const states = ['running', 'degraded', 'starting', 'initializing', 'maintenance', 'stopping', 'offline', 'unknown']
  const state = states.includes(rows[0]) ? rows[0] : ''
  const failed = []
  for (const row of rows) {
    if (row === state) continue
    const parts = row.split(/\s+/)
    const unit = parts.find(part => /\.(service|scope|socket|mount|automount|timer|path|target|swap|device)$/.test(part))
    if (unit) failed.push(unit)
  }
  return { available: true, state, failed: [...new Set(failed)].slice(0, 10) }
}

/** seconds → 人类可读（渲染层也可自己格式化，这里给一个稳定实现） */
function formatUptime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days > 0) return `${days} 天 ${hours} 小时`
  if (hours > 0) return `${hours} 小时 ${minutes} 分`
  return `${minutes} 分`
}

/** 把采集脚本的原始输出解析成概览数据（纯函数，便于单测） */
function parseOverview(raw) {
  const sections = splitSections(raw)

  const uptimeSeconds = Number.parseFloat((sections.UPTIME || ['0'])[0]) || 0
  const loadParts = (sections.LOADAVG || [''])[0].trim().split(/\s+/)
  const load = loadParts.slice(0, 3).map(value => Number.parseFloat(value)).map(value => (Number.isFinite(value) ? value : 0))

  const release = parseRelease(sections.OS)
  const kernel = (sections.KERNEL || [''])[0].trim().split(/\s+/)
  const cpuInfo = (sections.CPUINFO || []).map(line => line.trim()).filter(Boolean)
  const coresLine = [...cpuInfo].reverse().find(line => /^\d+$/.test(line))
  const modelLine = cpuInfo.find(line => !/^\d+$/.test(line))

  const before = parseCpuLine((sections.CPU1 || [''])[0])
  const after = parseCpuLine((sections.CPU2 || [''])[0])
  const usage = cpuUsageOf(before, after)

  const meminfo = parseMeminfo(sections.MEM)
  const totalKb = meminfo.MemTotal || 0
  const availableKb = meminfo.MemAvailable
    ?? ((meminfo.MemFree || 0) + (meminfo.Buffers || 0) + (meminfo.Cached || 0))
  const usedKb = Math.max(0, totalKb - availableKb)

  const t1 = Number.parseFloat((sections.T1 || [''])[0]) / 1e9
  const t2 = Number.parseFloat((sections.T2 || [''])[0]) / 1e9
  const seconds = Number.isFinite(t1) && Number.isFinite(t2) && t2 > t1 ? t2 - t1 : SAMPLE_SECONDS

  const netBefore = parseNetDev(sections.NET1)
  const netAfter = parseNetDev(sections.NET2)

  return {
    hostname: (sections.HOSTNAME || [''])[0].trim(),
    os: {
      name: release.PRETTY_NAME || release.NAME || '',
      id: release.ID || '',
      version: release.VERSION_ID || '',
    },
    kernel: {
      name: kernel[0] || '',
      release: kernel[1] || '',
      arch: kernel[2] || '',
    },
    uptimeSeconds,
    uptimeLabel: formatUptime(uptimeSeconds),
    load,
    processes: Number.parseInt((loadParts[3] || '').split('/')[1], 10) || 0,
    cpu: {
      usage,
      cores: coresLine ? Number(coresLine) : 0,
      model: modelLine || '',
    },
    memory: {
      totalKb,
      usedKb,
      availableKb,
      usagePercent: totalKb > 0 ? Math.min(100, Math.max(0, Math.round(usedKb / totalKb * 100))) : 0,
      swapTotalKb: meminfo.SwapTotal || 0,
      swapFreeKb: meminfo.SwapFree || 0,
    },
    disks: parseDf(sections.DISK),
    network: parseNetwork(netBefore, netAfter, seconds),
    users: Number.parseInt((sections.WHO || ['0'])[0].trim(), 10) || 0,
    docker: parseDocker(sections.DOCKER),
    systemd: parseSystemd(sections.SYSTEMD),
  }
}

module.exports = {
  SCRIPT,
  SAMPLE_SECONDS,
  parseOverview,
  formatUptime,
}

module.exports.__testing = {
  splitSections,
  parseRelease,
  parseCpuLine,
  cpuUsageOf,
  parseMeminfo,
  parseDf,
  parseNetDev,
  parseNetwork,
  parseDocker,
  parseSystemd,
  formatUptime,
}
