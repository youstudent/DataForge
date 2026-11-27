/**
 * 跨平台运行 MySQL 集成测试：自动带上 DATAFORGE_TEST_MYSQL=1。
 * 连接参数可通过环境变量覆盖（HOST / PORT / USER / PASSWORD）。
 */
import { spawn } from 'node:child_process'

const env = { ...process.env, DATAFORGE_TEST_MYSQL: '1' }
const child = spawn(process.execPath, ['--test', 'test/mysql.integration.test.cjs'], {
  stdio: 'inherit',
  env,
})
child.on('exit', code => process.exit(code ?? 1))
