/**
 * 服务器概览解析测试。
 * 采集脚本只读、输出为固定格式，解析逻辑一旦跑偏，
 * 面板会把「磁盘满」「CPU 打满」这类关键信号显示成正常值。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const { parseOverview, formatUptime, SCRIPT } = require('../electron/overview.cjs')

const SAMPLE = [
  '##T1',
  '1700000000000000000',
  '##HOSTNAME',
  'web-01',
  '##UPTIME',
  '90210.55 700000.12',
  '##LOADAVG',
  '0.52 0.41 0.30 3/412 8899',
  '##OS',
  'NAME="Ubuntu"',
  'VERSION="24.04.1 LTS (Noble Numbat)"',
  'ID=ubuntu',
  'VERSION_ID="24.04"',
  'PRETTY_NAME="Ubuntu 24.04.1 LTS"',
  '##KERNEL',
  'Linux 6.8.0-45-generic x86_64',
  '##CPU1',
  'cpu  100 20 80 2000 40 10 5 2 0 0',
  '##CPUINFO',
  ' Intel(R) Xeon(R) CPU E5-2670 v3 @ 2.30GHz',
  '8',
  '##MEM',
  'MemTotal:       16316104 kB',
  'MemFree:         2000000 kB',
  'MemAvailable:    8000000 kB',
  'Buffers:          300000 kB',
  'Cached:          4000000 kB',
  'SwapTotal:       2097148 kB',
  'SwapFree:        2097148 kB',
  '##DISK',
  'Filesystem     1024-blocks     Used Available Capacity Mounted on',
  'udev                991292        0    991292       0% /dev',
  'tmpfs               203132     1120    202012       1% /run',
  '/dev/sda1        102400000 51200000  46000000      53% /',
  '/dev/sdb1        204800000 10240000 183000000       6% /data',
  '##NET1',
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0',
  '  eth0: 5000 50 0 0 0 0 0 0 8000 60 0 0 0 0 0 0',
  '##WHO',
  '2',
  '##T2',
  '1700000001000000000',
  '##CPU2',
  'cpu  140 25 100 2400 50 12 6 2 0 0',
  '##NET2',
  '  eth0: 7048 70 0 0 0 0 0 0 9000 65 0 0 0 0 0 0',
  '##DOCKER',
  'api|ghcr.io/acme/api:1.4.2|Up 3 days',
  'worker|ghcr.io/acme/worker:1.4.2|Up 3 days (healthy)',
  '##SYSTEMD',
  'degraded',
  '● backup.service loaded failed failed Nightly backup',
  '##END',
].join('\n')

test('采集脚本包含固定分段且不接受外部输入', () => {
  assert.ok(SCRIPT.includes('##CPU1'))
  assert.ok(SCRIPT.includes('##CPU2'))
  assert.ok(SCRIPT.includes('##END'))
  // 只读命令：不出现写文件、删除、重启之类动作
  assert.equal(/\b(rm|mkfs|shutdown|reboot|dd)\b/.test(SCRIPT), false)
})

test('概览整体解析：主机、系统、内核与在线用户', () => {
  const data = parseOverview(SAMPLE)
  assert.equal(data.hostname, 'web-01')
  assert.equal(data.os.name, 'Ubuntu 24.04.1 LTS')
  assert.equal(data.os.id, 'ubuntu')
  assert.equal(data.os.version, '24.04')
  assert.equal(data.kernel.release, '6.8.0-45-generic')
  assert.equal(data.kernel.arch, 'x86_64')
  assert.equal(data.users, 2)
})

test('概览整体解析：负载、运行时长与进程数', () => {
  const data = parseOverview(SAMPLE)
  assert.deepEqual(data.load, [0.52, 0.41, 0.3])
  assert.equal(data.processes, 412)
  assert.equal(Math.round(data.uptimeSeconds), 90211)
  assert.equal(data.uptimeLabel, '1 天 1 小时')
})

test('概览整体解析：CPU 使用率按两次采样求差', () => {
  const data = parseOverview(SAMPLE)
  // Δtotal=478，Δidle=410 → (1-410/478)≈14.2%
  assert.equal(data.cpu.usage, 14)
  assert.equal(data.cpu.cores, 8)
  assert.match(data.cpu.model, /Xeon/)
})

test('概览整体解析：内存与磁盘', () => {
  const data = parseOverview(SAMPLE)
  assert.equal(data.memory.totalKb, 16316104)
  assert.equal(data.memory.usedKb, 16316104 - 8000000)
  assert.equal(data.memory.usagePercent, 51)
  assert.equal(data.memory.swapTotalKb, 2097148)

  // udev / tmpfs 等伪文件系统必须被过滤
  assert.deepEqual(data.disks.map(disk => disk.mount), ['/', '/data'])
  assert.equal(data.disks[0].usagePercent, 53)
})

test('概览整体解析：网络速率基于两次采样', () => {
  const data = parseOverview(SAMPLE)
  assert.equal(data.network.length, 1)
  assert.equal(data.network[0].name, 'eth0')
  // 1 秒间隔：(7048-5000) 与 (9000-8000)
  assert.equal(data.network[0].rxRate, 2048)
  assert.equal(data.network[0].txRate, 1000)
})

test('概览整体解析：Docker 与 systemd', () => {
  const data = parseOverview(SAMPLE)
  assert.equal(data.docker.available, true)
  assert.deepEqual(data.docker.containers[0], {
    name: 'api',
    image: 'ghcr.io/acme/api:1.4.2',
    status: 'Up 3 days',
  })
  assert.equal(data.docker.containers.length, 2)

  assert.equal(data.systemd.available, true)
  assert.equal(data.systemd.state, 'degraded')
  assert.deepEqual(data.systemd.failed, ['backup.service'])
})

test('缺命令的环境：Docker / systemd 标记为不可用', () => {
  const raw = [
    '##HOSTNAME', 'nas',
    '##DOCKER', '__UNAVAILABLE__',
    '##SYSTEMD', '__UNAVAILABLE__',
  ].join('\n')
  const data = parseOverview(raw)
  assert.equal(data.docker.available, false)
  assert.deepEqual(data.docker.containers, [])
  assert.equal(data.systemd.available, false)
  assert.deepEqual(data.systemd.failed, [])
})

test('输出为空或缺少采样时不抛错', () => {
  const data = parseOverview('')
  assert.equal(data.hostname, '')
  assert.equal(data.cpu.usage, null)
  assert.deepEqual(data.disks, [])
  assert.deepEqual(data.network, [])
})

test('formatUptime：分 / 小时 / 天三档', () => {
  assert.equal(formatUptime(90), '1 分')
  assert.equal(formatUptime(3 * 3600 + 120), '3 小时 2 分')
  assert.equal(formatUptime(2 * 86400 + 5 * 3600), '2 天 5 小时')
  assert.equal(formatUptime('bad'), '0 分')
})
