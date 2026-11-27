<script setup lang="ts">
/**
 * 导出格式下拉：CSV / JSON / Excel(xlsx)。
 * 浏览器预览没有主进程导出能力，此时只提供 CSV / JSON（走 Blob 下载）。
 *
 * 面板 Teleport 到 body 并按按钮位置 fixed 定位：
 * 表工具栏是 overflow-x: auto 的滚动容器，面板留在内部会被裁剪，
 * 看起来就是「点了导出没反应」。
 */
import { Download } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { ExportFormat } from './db'

const props = defineProps<{
  /** 是否具备桌面端流式导出能力（决定能否导出 xlsx） */
  hasDesktop: boolean
  disabled?: boolean
  /** 传了就在按钮上显示文字，否则只显示图标 */
  label?: string
  title?: string
  /** 图标按钮样式（结果面板）还是工具条样式（表工具栏） */
  iconOnly?: boolean
}>()

const emit = defineEmits<{ select: [format: ExportFormat] }>()

const open = ref(false)
const trigger = ref<HTMLButtonElement>()
/** fixed 定位坐标：打开时按按钮的实时位置计算 */
const panelStyle = ref<Record<string, string>>({})

const options = computed(() => {
  const list: { format: ExportFormat; label: string; hint: string }[] = [
    { format: 'csv', label: 'CSV', hint: '逗号分隔，Excel 可直接打开' },
    { format: 'json', label: 'JSON', hint: '对象数组，便于脚本处理' },
  ]
  if (props.hasDesktop) {
    list.push({ format: 'xlsx', label: 'Excel (xlsx)', hint: '工作簿，单表上限约 104 万行' })
  }
  return list
})

/** 面板宽约 208px：优先与按钮左缘对齐，贴边时收进窗口 */
function place() {
  const rect = trigger.value?.getBoundingClientRect()
  if (!rect) return
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - 220))
  panelStyle.value = {
    position: 'fixed',
    top: `${rect.bottom + 6}px`,
    left: `${left}px`,
  }
}

function close() {
  open.value = false
}

function toggle() {
  if (props.disabled) return
  if (!open.value) place()
  open.value = !open.value
}

function choose(format: ExportFormat) {
  open.value = false
  emit('select', format)
}

function onKeydown(event: KeyboardEvent) {
  if (!open.value || event.key !== 'Escape') return
  event.preventDefault()
  close()
}

onMounted(() => {
  window.addEventListener('click', close)
  window.addEventListener('resize', close)
  // 工具栏横向滚动 / 表格滚动时位置会失效，直接收起
  window.addEventListener('scroll', close, { capture: true, passive: true })
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('click', close)
  window.removeEventListener('resize', close)
  window.removeEventListener('scroll', close, { capture: true })
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div class="export-menu">
    <button
      ref="trigger"
      :class="iconOnly ? 'icon-btn-24' : 'tool-btn'"
      type="button"
      :disabled="disabled"
      :title="title || '导出结果'"
      :aria-label="title || '导出结果'"
      aria-haspopup="menu"
      :aria-expanded="open"
      @click.stop="toggle"
    >
      <Download :size="iconOnly ? 13 : 12" :stroke-width="iconOnly ? 1.6 : 1.8" />
      <span v-if="label">{{ label }}</span>
    </button>

    <Teleport to="body">
      <div v-if="open" class="export-menu-pop" :style="panelStyle" role="menu">
        <button
          v-for="item in options"
          :key="item.format"
          class="export-menu-item"
          type="button"
          role="menuitem"
          @click.stop="choose(item.format)"
        >
          <span class="export-menu-label">{{ item.label }}</span>
          <span class="export-menu-hint">{{ item.hint }}</span>
        </button>
      </div>
    </Teleport>
  </div>
</template>
