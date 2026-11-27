/**
 * 终端输入的行缓冲：把原始按键流还原成「按回车提交的命令行」。
 *
 * 主进程用它给操作审计记录命令。注意它不是 shell 解析器：
 * - 方向键、功能键等 ANSI 序列会被跳过，不会写进缓冲；
 * - 全屏程序（vim / top）里的按键也会被缓冲，回车时会多记一条无意义文本。
 *   这是行缓冲方案的固有限制，审计只承诺「回放人工输入」，不等价于 shell 语义。
 */

/** 单行上限，防止粘贴超大文本把内存吃满 */
const MAX_LINE = 4096

function feed(buffer, data) {
  let current = String(buffer || '').slice(-MAX_LINE)
  const input = String(data || '')
  const lines = []
  let index = 0

  while (index < input.length) {
    const ch = input[index]

    if (ch === '\x1b') {
      const csi = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(input.slice(index))
      const ss3 = /^\x1bO[A-Za-z]/.exec(input.slice(index))
      index += csi ? csi[0].length : ss3 ? ss3[0].length : 2
      continue
    }

    if (ch === '\r' || ch === '\n') {
      // \r\n 是一次回车：\r 记录整行，\n 只在行非空时补记
      if (ch === '\r' || current) lines.push(current)
      current = ''
      index += 1
      continue
    }

    if (ch === '\x7f' || ch === '\b') {
      current = current.slice(0, -1)
      index += 1
      continue
    }

    if (ch === '\x15' || ch === '\x03') {
      current = ''
      index += 1
      continue
    }

    if (ch === '\t') {
      current += ' '
      index += 1
      continue
    }

    if (ch >= ' ') current += ch
    index += 1
  }

  return { lines, buffer: current.slice(-MAX_LINE) }
}

module.exports = { feed, MAX_LINE }
