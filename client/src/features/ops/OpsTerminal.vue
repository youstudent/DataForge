<script setup lang="ts">
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ContextMenu from '@/components/ContextMenu.vue'
import type { ContextItem } from '@/components/menu'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import { desktopOps, type OpsStreamEvent } from './bridge'
import MatrixRain from './MatrixRain.vue'

const props = defineProps<{
  connectionId: string
  connectionName?: string
  host: string
  port: number
  user: string
  authType?: 'password' | 'key'
  keyPath?: string
}>()

const emit = defineEmits<{ 'status-change': [status: Status] }>()

type Status = 'connecting' | 'connected' | 'closed' | 'error'

const container = ref<HTMLElement>()
const status = ref<Status>('connecting')
watch(status, value => emit('status-change', value), { immediate: true })
const statusLabel = computed(() => {
  switch (status.value) {
    case 'connecting': return '连接中…'
    case 'connected': return '已连接'
    case 'closed': return '会话已结束'
    default: return '连接失败'
  }
})

let term: Terminal | undefined
let fitAddon: FitAddon | undefined
let unsubscribe: (() => void) | null = null
let observer: ResizeObserver | null = null
let disposed = false
let connecting = false

/** 本地行缓冲：用于在发送回车前检测危险命令 */
let lineBuffer = ''
let confirming = false
let inputQueue: string[] = []

const DANGER_PATTERNS: { test: RegExp; label: string }[] = [
  { test: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:/, label: 'Fork 炸弹' },
  { test: /\bmkfs(\.[a-z0-9]+)?\b/, label: '格式化文件系统' },
  { test: /\bdd\b[^|;&]*\bof=\/dev\//, label: '直接写入块设备' },
  { test: />\s*\/dev\/(sd|hd|nvme|vd|xvd)/, label: '覆盖写块设备' },
  { test: /(^|[;&|]\s*|\bsudo\s+)(shutdown|reboot|halt|poweroff)\b/, label: '关机或重启系统' },
  { test: /\binit\s+[06]\b/, label: '切换系统运行级别' },
  { test: /\bchmod\s+(-[a-zA-Z]+\s+)*[0-7]?777\s+\/(\s|$)/, label: '开放根目录全部权限' },
  { test: /\bchown\s+-[a-zA-Z]*R[a-zA-Z]*\s+[^|;&]+\s+\/(\s|$)/, label: '递归更改根目录属主' },
  { test: /\bkill\s+-9\s+1(\s|$)/, label: '杀死 init 进程' },
  { test: /\biptables\s+-F\b/, label: '清空防火墙规则' },
]

const SYSTEM_DIRS = /^\/(etc|boot|usr|var|bin|sbin|lib|lib64)(\/\*)?$/

function detectDanger(command: string): string {
  const text = command.trim()
  if (!text) return ''

  const rm = /\brm\s+(.+)/.exec(text)
  if (rm) {
    const args = rm[1]
    const recursive = /(^|\s)(-[a-zA-Z]*r[a-zA-Z]*|--recursive)(\s|$)/.test(args)
    const targets = args.split(/\s+/).filter(arg => arg && !arg.startsWith('-'))
    const fatal = targets.some(target =>
      ['/', '/*', '~', '~/*', '*', './*'].includes(target) || SYSTEM_DIRS.test(target),
    )
    if (recursive && fatal) return '递归删除根目录/家目录/关键系统目录'
  }

  for (const rule of DANGER_PATTERNS) {
    if (rule.test.test(text)) return rule.label
  }
  return ''
}

/** 把输入应用到行缓冲，返回所有回车提交的行与新的缓冲状态 */
function applyToBuffer(buffer: string, data: string) {
  let current = buffer
  const lines: string[] = []
  let index = 0
  while (index < data.length) {
    const ch = data[index]
    if (ch === '\x1b') {
      const csi = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(data.slice(index))
      const ss3 = /^\x1bO[A-Za-z]/.exec(data.slice(index))
      index += csi?.[0].length ?? ss3?.[0].length ?? 2
      continue
    }
    if (ch === '\r' || ch === '\n') {
      // \r\n 是同一个回车：\r 记录行，\n 只在行非空时补记（兼容其他换行风格）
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
    if (ch >= ' ') current += ch
    index += 1
  }
  return { lines, nextBuffer: current }
}

async function handleInput(data: string) {
  if (!data) return
  if (confirming) {
    inputQueue.push(data)
    return
  }
  const applied = applyToBuffer(lineBuffer, data)

  // 逐行校验：一次粘贴多行时必须把每条危险命令都列出来，
  // 否则只要第一条被确认，后面的危险命令会跟着一起发送。
  const dangers = applied.lines
    .map(line => ({ label: detectDanger(line), line: line.trim() }))
    .filter(item => item.label && item.line)

  if (!dangers.length) {
    lineBuffer = applied.nextBuffer
    void desktopOps?.ops?.write?.(props.connectionId, data)
    return
  }

  const labels = [...new Set(dangers.map(item => item.label))]
  confirming = true
  const ok = await confirmDialog({
    title: dangers.length > 1 ? '批量粘贴包含高风险命令' : '危险命令确认',
    description: dangers.length > 1
      ? `检测到 ${dangers.length} 条高风险命令（${labels.join('、')}），确认要全部发送到服务器执行吗？`
      : `检测到高风险命令（${labels[0]}），确认要发送到服务器执行吗？`,
    detail: dangers.map(item => item.line).join('\n'),
    confirmLabel: dangers.length > 1 ? '全部执行' : '仍然执行',
    tone: 'danger',
  })
  confirming = false

  // 确认/取消都留痕：取消时命令不会发往远端，只有这里能记录这次拦截
  void desktopOps?.ops?.auditRecord?.({
    connectionId: props.connectionId,
    action: ok ? 'danger-confirm' : 'danger-cancel',
    detail: dangers.map(item => item.line).join('\n'),
  })

  if (ok) {
    lineBuffer = applied.nextBuffer
    void desktopOps?.ops?.write?.(props.connectionId, data)
  } else {
    // 命令未发送到远端：清空本地缓冲，并发送 Ctrl+U 清理远端已回显的输入行
    lineBuffer = ''
    void desktopOps?.ops?.write?.(props.connectionId, '\x15')
  }

  const queued = inputQueue
  inputQueue = []
  for (const item of queued) void handleInput(item)
}

const terminalTheme = {
  background: 'rgba(0, 0, 0, 0)',
  foreground: '#d9ffe7',
  cursor: '#33ff66',
  cursorAccent: '#0a0f0a',
  selectionBackground: 'rgba(51, 255, 102, 0.28)',
  black: '#0a0f0a',
  red: '#ff6b62',
  green: '#4dff8b',
  yellow: '#ffe07a',
  blue: '#7ab6ff',
  magenta: '#e0a3f5',
  cyan: '#7de8ef',
  white: '#e8fff0',
  brightBlack: '#5d7a63',
  brightRed: '#ff8f87',
  brightGreen: '#9dffc0',
  brightYellow: '#ffeaa3',
  brightBlue: '#a5ccff',
  brightMagenta: '#edc2fc',
  brightCyan: '#a5f2f7',
  brightWhite: '#ffffff',
}

async function openSession() {
  if (!term || connecting) return
  connecting = true
  status.value = 'connecting'
  const result = await desktopOps?.ops?.connect?.({
    id: props.connectionId,
    name: props.connectionName,
    host: props.host,
    port: props.port,
    user: props.user,
    authType: props.authType || 'password',
    keyPath: props.keyPath || undefined,
    cols: term.cols,
    rows: term.rows,
  })
  connecting = false
  if (disposed || !term) return
  if (result?.ok) {
    status.value = 'connected'
    term.focus()
    return
  }
  status.value = 'error'
  term.write(`\x1b[31m连接失败：${result?.error || '未知错误'}\x1b[0m\r\n`)
}

async function reconnect() {
  if (!term) return
  term.write('\r\n\x1b[2m重新连接中…\x1b[0m\r\n')
  void desktopOps?.ops?.disconnect?.(props.connectionId)
  await openSession()
}

/** 主动关闭当前 SSH 会话（终端与文件通道一并释放） */
function close() {
  if (!term) return
  void desktopOps?.ops?.disconnect?.(props.connectionId)
  if (status.value !== 'closed' && status.value !== 'error') {
    term.write('\r\n\x1b[33m会话已关闭\x1b[0m\r\n')
  }
  status.value = 'closed'
}

function focus() {
  term?.focus()
}

const { push } = useToast()

const ctxOpen = ref(false)
const ctxX = ref(0)
const ctxY = ref(0)

const ctxItems = computed<ContextItem[]>(() => [
  {
    key: 'copy',
    label: '复制',
    disabled: !term?.hasSelection(),
    action: () => void copySelection(true),
  },
  {
    key: 'paste',
    label: '粘贴',
    action: () => void pasteClipboard(),
  },
  { key: 'divider-select', label: '', divider: true },
  {
    key: 'select-all',
    label: '全选',
    action: () => {
      term?.selectAll()
      term?.focus()
    },
  },
])

function openTerminalContext(event: MouseEvent) {
  event.preventDefault()
  event.stopPropagation()
  ctxOpen.value = false
  ctxX.value = event.clientX
  ctxY.value = event.clientY
  ctxOpen.value = true
}

async function copySelection(notify = false) {
  const text = term?.getSelection()
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    if (notify) push('已复制选中文本', 'success')
  } catch {
    push('复制失败，浏览器剪贴板不可用', 'error')
  }
}

async function pasteClipboard() {
  let text = ''
  try {
    text = await navigator.clipboard.readText()
  } catch {
    push('粘贴失败，浏览器剪贴板不可用', 'error')
    return
  }
  if (!text) return
  await handleInput(text)
  term?.focus()
}

/**
 * 复制/粘贴快捷键拦截；返回 true 表示交给终端正常处理按键。
 * 注意：返回 false 只会阻止 xterm 自身处理，必须显式 preventDefault，
 * 否则浏览器默认的 paste/copy 仍会在隐藏 textarea 上触发，导致内容重复写入。
 */
function customKeyHandler(event: KeyboardEvent): boolean {
  if (event.type !== 'keydown') return true
  if (!event.ctrlKey && !event.metaKey) {
    if (event.key === 'Insert' && event.shiftKey) {
      event.preventDefault()
      void pasteClipboard()
      return false
    }
    return true
  }
  const key = event.key.toLowerCase()
  if (key === 'c' && event.shiftKey) {
    event.preventDefault()
    void copySelection(true)
    return false
  }
  if (key === 'c' && term?.hasSelection()) {
    event.preventDefault()
    void copySelection(true)
    return false
  }
  if (key === 'v') {
    event.preventDefault()
    void pasteClipboard()
    return false
  }
  if (key === 'insert' && event.ctrlKey) {
    event.preventDefault()
    void copySelection(true)
    return false
  }
  return true
}

onMounted(async () => {
  if (!container.value) return
  const mono = getComputedStyle(document.documentElement).getPropertyValue('--mono').trim()
  term = new Terminal({
    cursorBlink: true,
    allowTransparency: true,
    fontFamily: mono || 'Consolas, "Courier New", monospace',
    fontSize: 12.5,
    lineHeight: 1.35,
    scrollback: 8000,
    allowProposedApi: true,
    theme: terminalTheme,
  })
  fitAddon = new FitAddon()
  term.loadAddon(fitAddon)
  term.open(container.value)
  await nextTick()
  fitAddon.fit()

  unsubscribe = desktopOps?.ops?.onStream?.((event: OpsStreamEvent) => {
    if (!term || event.id !== props.connectionId) return
    if (event.type === 'data' && event.data) {
      term.write(event.data)
      return
    }
    if (event.type === 'exit') {
      if (status.value === 'error' || status.value === 'closed') return
      status.value = 'closed'
      const message = event.error ? `连接已断开：${event.error}` : 'SSH 会话已结束'
      term.write(`\r\n\x1b[33m${message}\x1b[0m\r\n`)
    }
  }) ?? null

  term.onData(data => {
    void handleInput(data)
  })
  term.attachCustomKeyEventHandler(customKeyHandler)
  term.onResize(({ cols, rows }) => {
    void desktopOps?.ops?.resize?.(props.connectionId, cols, rows)
  })

  observer = new ResizeObserver(() => fitAddon?.fit())
  observer.observe(container.value)

  void openSession()
})

onBeforeUnmount(() => {
  disposed = true
  observer?.disconnect()
  observer = null
  unsubscribe?.()
  unsubscribe = null
  void desktopOps?.ops?.disconnect?.(props.connectionId)
  term?.dispose()
  term = undefined
})

defineExpose({ focus, reconnect, close })
</script>

<template>
  <div class="ops-terminal-pane">
    <MatrixRain />
    <div class="ops-terminal-status" :class="'is-' + status">
      <span class="ops-terminal-dot" />
      <span>{{ statusLabel }}</span>
      <button
        v-if="status === 'closed' || status === 'error'"
        class="ops-terminal-retry"
        type="button"
        title="重新连接"
        @click="reconnect"
      >
        重连
      </button>
    </div>
    <div ref="container" class="ops-terminal" @mousedown="focus" @contextmenu="openTerminalContext" />
    <ContextMenu :open="ctxOpen" :x="ctxX" :y="ctxY" :items="ctxItems" @close="ctxOpen = false" />
  </div>
</template>