/**
 * electron-builder 的 afterPack 钩子：给打包产物关掉高风险的 Electron fuse。
 *
 * 为什么需要：Electron 默认允许用环境变量把安装包变成通用 Node 运行时
 * （ELECTRON_RUN_AS_NODE / NODE_OPTIONS / --inspect），任何能启动本程序的本地进程
 * 都能借此加载任意脚本，以应用身份读 userData 里的加密凭据。
 *
 * 顺序上必须在这里做：afterPack 之后 electron-builder 才会签名，
 * 先翻 fuse 再签名，签名才会覆盖改动后的二进制。
 *
 * 关于 EnableEmbeddedAsarIntegrityValidation：它要求打包器把 app.asar 的摘要写进二进制，
 * 否则应用启动就会拒绝加载。electron-builder 26 在 Windows 上会写
 * （打包日志里的 "updating asar integrity executable resource"），已实测可正常启动；
 * macOS / Linux 的写入路径没有在本机验证过，先不打开，避免打出自启失败的安装包。
 */
const path = require('node:path')
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses')

/** 各平台打包产物里 Electron 可执行文件的位置 */
function executablePath(context) {
  const { appOutDir, packager, electronPlatformName } = context
  const productName = packager.appInfo.productFilename
  if (electronPlatformName === 'darwin') {
    return path.join(appOutDir, `${productName}.app`, 'Contents', 'MacOS', productName)
  }
  if (electronPlatformName === 'win32') {
    return path.join(appOutDir, `${productName}.exe`)
  }
  // Linux：可执行名取 build.linux.executableName（未配置时回落到小写产品名）
  const options = packager.platformSpecificBuildOptions || {}
  const binary = options.executableName || productName.toLowerCase()
  return path.join(appOutDir, binary)
}

/** 纯函数：按平台给出要翻转的 fuse（便于单测，也方便 review 改了什么） */
function fuseOptions(electronPlatformName) {
  return {
    version: FuseVersion.V1,
    // macOS 翻转 fuse 会让 ad-hoc 签名失效，需要重新签一次
    resetAdHocDarwinSignature: electronPlatformName === 'darwin',
    // 禁止把安装包当成 Node 运行时（ELECTRON_RUN_AS_NODE / NODE_OPTIONS / --inspect）
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    // 只从 app.asar 加载应用代码，忽略可被替换的 resources/app 目录
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    // 校验 app.asar 摘要，篡改后拒绝启动（仅 Windows 已验证 electron-builder 会写摘要）
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: electronPlatformName === 'win32',
    // Chromium 的 Cookie 库用系统凭据加密
    [FuseV1Options.EnableCookieEncryption]: true,
  }
}

async function afterPack(context) {
  const target = executablePath(context)
  await flipFuses(target, fuseOptions(context.electronPlatformName))
  const integrity = context.electronPlatformName === 'win32' ? '，asar 完整性校验已开启' : ''
  console.log(`[fuses] ${path.basename(target)}: RunAsNode / NODE_OPTIONS / --inspect 已关闭，仅从 asar 加载${integrity}`)
}

module.exports = afterPack
module.exports.default = afterPack

/** 单元测试出口：各平台可执行文件路径推断与 fuse 选择 */
module.exports.__testing = { executablePath, fuseOptions }
