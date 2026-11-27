/**
 * 校验打包产物上的 Electron fuse 是否按预期关闭/开启。
 *
 *   node scripts/check-packaged-fuses.cjs                # 自动在 release/ 下找产物
 *   node scripts/check-packaged-fuses.cjs path/to/App.exe
 *
 * 只读，不修改产物。放在打包之后跑，用来防「hook 没被调用 / 配置被改回去」
 * 这类静默退化——fuse 没关不会报错，只会悄悄留下 ELECTRON_RUN_AS_NODE 这类后门。
 */
const fs = require('node:fs')
const path = require('node:path')
const { FuseState, FuseV1Options, getCurrentFuseWire } = require('@electron/fuses')

const ROOT = path.join(__dirname, '..')
const RELEASE_DIR = path.join(ROOT, 'release')
const PRODUCT_NAME = 'DataForge'

/** 期望值：Windows 额外要求 asar 完整性校验（electron-builder 会写入摘要） */
function expectations(platform) {
  return [
    ['RunAsNode 必须关闭', FuseV1Options.RunAsNode, false],
    ['NODE_OPTIONS 必须关闭', FuseV1Options.EnableNodeOptionsEnvironmentVariable, false],
    ['--inspect 必须关闭', FuseV1Options.EnableNodeCliInspectArguments, false],
    ['OnlyLoadAppFromAsar 必须开启', FuseV1Options.OnlyLoadAppFromAsar, true],
    ['Cookie 加密必须开启', FuseV1Options.EnableCookieEncryption, true],
    ['asar 完整性校验', FuseV1Options.EnableEmbeddedAsarIntegrityValidation, platform === 'win32'],
  ]
}

/** 在 release 目录下找出可能的可执行文件（跳过安装包与解包出的框架目录） */
function findBinaries(dir, platform, depth = 0) {
  if (depth > 5 || !fs.existsSync(dir)) return []
  const found = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'Frameworks' || entry.name === 'node_modules') continue
      found.push(...findBinaries(full, platform, depth + 1))
      continue
    }
    if (platform === 'win32' && entry.name === `${PRODUCT_NAME}.exe`) found.push(full)
    else if (platform === 'linux' && entry.name === 'dataforge' && !entry.name.includes('.')) found.push(full)
    else if (platform === 'darwin' && entry.name === PRODUCT_NAME && full.includes('.app')) found.push(full)
  }
  return found
}

async function main() {
  const platform = process.platform
  const explicit = process.argv[2]
  const binaries = explicit ? [path.resolve(explicit)] : findBinaries(RELEASE_DIR, platform)
  if (!binaries.length) {
    console.warn(`[fuses] 没有找到可校验的打包产物（${RELEASE_DIR}）。`)
    console.warn('[fuses] 打包流程若改用 --dir 或保留 *-unpacked 目录，这里会自动校验。')
    return
  }

  let failed = 0
  for (const binary of binaries) {
    const wire = await getCurrentFuseWire(binary)
    const problems = []
    for (const [label, option, expected] of expectations(platform)) {
      const actual = wire[option] === FuseState.ENABLE
      if (actual !== expected) problems.push(`${label}（实际 ${actual ? '开启' : '关闭'}）`)
    }
    if (problems.length) {
      failed += 1
      console.error(`[fuses] ${binary} 未通过：`)
      for (const item of problems) console.error(`  - ${item}`)
    } else {
      console.log(`[fuses] ${path.basename(binary)} 校验通过（${binaries.length} 个产物）`)
    }
  }

  if (failed) {
    console.error('[fuses] 产物加固不完整，请检查 scripts/after-pack.cjs 与 build.afterPack 配置')
    process.exitCode = 1
  }
}

main().catch(error => {
  console.error('[fuses] 校验失败：', error && error.message)
  process.exitCode = 1
})
