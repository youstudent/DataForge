<script setup lang="ts">
import { X } from 'lucide-vue-next'
import { computed } from 'vue'
import { sourceMeta } from './sources'
import type { ConnectionProfile } from './workspace'

const props = defineProps<{ open: boolean; connection: ConnectionProfile | null }>()
const emit = defineEmits<{ close: [] }>()

const rows = computed(() => {
  const connection = props.connection
  if (!connection) return []
  const isRedis = connection.source === 'redis'
  const isSqlite = connection.source === 'sqlite'
  const address = connection.host ? `${connection.host}${connection.port ? ':' + connection.port : ''}` : '本地文件'
  const common = [
    { label: '连接名称', value: connection.name },
    { label: '数据源', value: sourceMeta[connection.source].label },
  ]

  // 文件型数据源展示库文件路径，不展示无意义的主机 / 账号 / SSL
  if (isSqlite) {
    return [
      ...common,
      { label: '数据库文件', value: connection.file || '未选择' },
      { label: '状态', value: connection.status === 'connected' ? '已连接' : '未连接' },
      { label: '版本', value: connection.version ?? '—' },
      { label: '延迟', value: connection.latency ?? '—' },
      { label: '表数量', value: String(connection.tables?.length ?? 0) },
    ]
  }

  return [
    ...common,
    { label: '地址', value: address },
    { label: isRedis ? 'DB 索引' : '数据库', value: connection.database || '未指定' },
    { label: '用户名', value: connection.username || '—' },
    { label: 'SSL', value: connection.ssl ? '已启用' : '未启用' },
    { label: '状态', value: connection.status === 'connected' ? '已连接' : '未连接' },
    { label: '版本', value: connection.version ?? '—' },
    { label: '延迟', value: connection.latency ?? '—' },
    isRedis
      ? { label: '已加载键', value: String(connection.objects?.keys?.length ?? 0) }
      : { label: '表数量', value: String(connection.tables?.length ?? 0) },
  ]
})
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="dlg-scrim" @mousedown.self="emit('close')">
        <div class="info-dlg" role="dialog" aria-modal="true" aria-label="连接详情">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">连接详情</span>
              <span class="dlg-subtitle">{{ connection?.name ?? '' }}</span>
            </div>
            <button class="dlg-close" type="button" title="关闭" aria-label="关闭" @click="emit('close')">
              <X :size="11" :stroke-width="1.9" />
            </button>
          </header>

          <div class="dlg-divider" />

          <div class="info-body">
            <div v-for="row in rows" :key="row.label" class="info-row">
              <span class="info-label">{{ row.label }}</span>
              <span class="info-value">{{ row.value }}</span>
            </div>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">凭据保存在本机，不随配置同步</span>
            <button class="dlg-btn" type="button" @click="emit('close')">关闭</button>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
