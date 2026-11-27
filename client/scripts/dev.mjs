import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const viteBin = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url))
const devUrl = 'http://127.0.0.1:5173'

let electron = null
let shuttingDown = false

function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  if (vite && !vite.killed) vite.kill()
  if (electron && !electron.killed) electron.kill()
  process.exit(code)
}

async function waitForServer(timeout = 60_000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    try {
      const response = await fetch(devUrl)
      if (response.ok) return
    } catch {
      // 开发服务器尚未就绪
    }
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  throw new Error('等待 Vite 开发服务器超时')
}

const vite = spawn(process.execPath, [viteBin, '--host', '127.0.0.1'], { stdio: 'inherit' })

vite.on('exit', code => {
  if (shuttingDown) return
  console.error(`Vite 已退出，退出码 ${code}`)
  shutdown(code ?? 1)
})

try {
  await waitForServer()
  electron = spawn(electronPath, ['.'], {
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'development' },
  })
  electron.on('exit', code => shutdown(code ?? 0))
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  shutdown(1)
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => shutdown(0))
}
