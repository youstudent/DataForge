/**
 * 启动真实 Electron 应用跑一轮 E2E 冒烟：
 *   npm run build && npm run smoke
 * 使用独立的临时 userData 目录，不读写用户的连接与设置。
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

if (!existsSync(path.join(root, 'dist', 'index.html'))) {
  console.error('未找到 dist/index.html，请先执行 npm run build')
  process.exit(1)
}

const electronPath = require('electron')
const child = spawn(electronPath, ['.'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, DATAFORGE_SMOKE: '1' },
})

child.on('exit', code => {
  process.exit(code === 0 ? 0 : 1)
})
child.on('error', error => {
  console.error('启动 Electron 失败：', error.message)
  process.exit(1)
})
