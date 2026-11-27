/**
 * afterPack 钩子的可执行文件路径推断：各平台产物结构不同，写错会导致打包直接失败
 * 或者（更糟）静默跳过硬加固。真正的 fuse 翻转验证在 npm run verify:electron 里。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const { FuseV1Options } = require('@electron/fuses')
const { executablePath, fuseOptions } = require('../scripts/after-pack.cjs').__testing

function context(electronPlatformName, options = {}) {
  return {
    appOutDir: path.join('/out', 'dir'),
    electronPlatformName,
    packager: {
      appInfo: { productFilename: 'DataForge' },
      platformSpecificBuildOptions: options,
    },
  }
}

test('Windows：取 appOutDir 下的 <productName>.exe', () => {
  assert.equal(
    executablePath(context('win32')),
    path.join('/out', 'dir', 'DataForge.exe'),
  )
})

test('macOS：取 .app/Contents/MacOS/<productName>', () => {
  assert.equal(
    executablePath(context('darwin')),
    path.join('/out', 'dir', 'DataForge.app', 'Contents', 'MacOS', 'DataForge'),
  )
})

test('Linux：优先用 build.linux.executableName', () => {
  assert.equal(
    executablePath(context('linux', { executableName: 'dataforge' })),
    path.join('/out', 'dir', 'dataforge'),
  )
})

test('Linux：未配置可执行名时回落小写产品名', () => {
  assert.equal(
    executablePath(context('linux')),
    path.join('/out', 'dir', 'dataforge'),
  )
})

test('所有平台都关掉把安装包当 Node 运行时的能力', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const options = fuseOptions(platform)
    assert.equal(options[FuseV1Options.RunAsNode], false, platform)
    assert.equal(options[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false, platform)
    assert.equal(options[FuseV1Options.EnableNodeCliInspectArguments], false, platform)
    assert.equal(options[FuseV1Options.OnlyLoadAppFromAsar], true, platform)
    assert.equal(options[FuseV1Options.EnableCookieEncryption], true, platform)
  }
})

test('asar 完整性校验只在已确认打包器会写摘要的 Windows 上开启', () => {
  assert.equal(fuseOptions('win32')[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true)
  assert.equal(fuseOptions('darwin')[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], false)
  assert.equal(fuseOptions('linux')[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], false)
})

test('翻转后会失效的 macOS ad-hoc 签名需要重置', () => {
  assert.equal(fuseOptions('darwin').resetAdHocDarwinSignature, true)
  assert.equal(fuseOptions('win32').resetAdHocDarwinSignature, false)
})
