<script setup lang="ts">
import {
  Activity, Boxes, Cpu, HardDrive, MemoryStick, Network, RefreshCw, Server, ShieldCheck,
} from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { desktopOps, type OpsOverviewData } from './bridge'

const props = defineProps<{ connectionId: string; active: boolean; status?: string }>()
const emit = defineEmits<{ reconnect: [] }>()

const info = ref<OpsOverviewData | null>(null)
const loading = ref(false)
const error = ref('')
const updatedAt = ref('')

const connected = computed(() => props.status === 'connected')

async function load(force = false) {
  if (loading.value) return
  if (!force && info.value) return
  if (!desktopOps?.ops?.overview) {
    error.value = '当前环境不支持采集服务器信息，请在桌面客户端使用'
    return
  }
  loading.value = true
  error.value = ''
  const result = await desktopOps.ops.overview(props.connectionId)
  loading.value = false
  if (!result || !result.ok) {
    error.value = result?.error || '采集服务器信息失败'
    return
  }
  info.value = result.data ?? null
  updatedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false })
}

let wasConnected = false
watch(() => [props.active, props.status], () => {
  const nowConnected = props.status === 'connected'
  if (props.active && nowConnected) {
    // 首次进入或断线重连后重新采集，避免一直展示断开前的旧数据
    void load(!wasConnected)
  }
  wasConnected = nowConnected
}, { immediate: true })

function formatBytes(kb: number) {
  const bytes = Math.max(0, Number(kb) || 0) * 1024
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}

function formatRate(bytes: number) {
  const value = Math.max(0, Number(bytes) || 0)
  if (value < 1024) return `${value} B/s`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB/s`
  return `${(value / 1024 / 1024).toFixed(1)} MB/s`
}

function tone(percent: number) {
  if (percent >= 90) return 'is-danger'
  if (percent >= 70) return 'is-warn'
  return 'is-ok'
}

function loadAt(index: number) {
  return (info.value?.load[index] ?? 0).toFixed(2)
}
</script>

<template>
  <div class="ops-overview">
    <div class="ops-overview-bar">
      <span class="ops-overview-title">服务器概览</span>
      <span v-if="updatedAt" class="ops-overview-time">更新于 {{ updatedAt }}</span>
      <button
        class="icon-btn-24"
        type="button"
        title="刷新"
        aria-label="刷新服务器信息"
        :disabled="loading || !connected"
        @click="load(true)"
      >
        <RefreshCw :size="13" :stroke-width="1.7" :class="{ 'is-spinning': loading }" />
      </button>
    </div>

    <div class="ops-overview-body">
      <div v-if="!connected && !info" class="ops-overview-empty">
        <p>SSH 连接建立后自动采集服务器信息</p>
        <button
          v-if="status !== 'connecting'"
          class="ops-files-retry"
          type="button"
          @click="emit('reconnect')"
        >
          重新连接
        </button>
      </div>

      <p v-else-if="loading && !info" class="ops-overview-empty">正在采集服务器信息…</p>

      <div v-else-if="error && !info" class="ops-overview-empty is-error">
        <span>{{ error }}</span>
        <button class="ops-files-retry" type="button" @click="load(true)">重试</button>
      </div>

      <template v-else-if="info">
        <p v-if="!connected" class="ops-overview-stale">会话已断开，以下为断开前的数据</p>
        <p v-else-if="error" class="ops-overview-stale is-error">{{ error }}</p>

        <div class="ov-grid">
          <section class="ov-card">
            <header class="ov-card-head">
              <Server :size="13" :stroke-width="1.7" />
              <span>系统</span>
            </header>
            <p class="ov-host">{{ info.hostname || '未知主机' }}</p>
            <dl class="ov-list">
              <div><dt>发行版</dt><dd>{{ info.os.name || '未知' }}</dd></div>
              <div><dt>内核</dt><dd class="is-mono">{{ info.kernel.release || '—' }} {{ info.kernel.arch }}</dd></div>
              <div><dt>在线用户</dt><dd>{{ info.users }}</dd></div>
            </dl>
          </section>

          <section class="ov-card">
            <header class="ov-card-head">
              <Activity :size="13" :stroke-width="1.7" />
              <span>负载</span>
            </header>
            <div class="ov-load">
              <div class="ov-load-item">
                <span class="ov-load-value">{{ loadAt(0) }}</span>
                <span class="ov-load-label">1 分钟</span>
              </div>
              <div class="ov-load-item">
                <span class="ov-load-value">{{ loadAt(1) }}</span>
                <span class="ov-load-label">5 分钟</span>
              </div>
              <div class="ov-load-item">
                <span class="ov-load-value">{{ loadAt(2) }}</span>
                <span class="ov-load-label">15 分钟</span>
              </div>
            </div>
            <dl class="ov-list">
              <div><dt>运行时长</dt><dd>{{ info.uptimeLabel }}</dd></div>
              <div><dt>进程数</dt><dd>{{ info.processes }}</dd></div>
            </dl>
          </section>

          <section class="ov-card">
            <header class="ov-card-head">
              <Cpu :size="13" :stroke-width="1.7" />
              <span>CPU</span>
            </header>
            <p class="ov-big">{{ info.cpu.usage === null ? '—' : info.cpu.usage + '%' }}</p>
            <div class="ov-meter" :class="tone(info.cpu.usage ?? 0)">
              <span :style="{ width: Math.max(info.cpu.usage ?? 0, 2) + '%' }" />
            </div>
            <p class="ov-sub">
              {{ info.cpu.cores || '—' }} 核<template v-if="info.cpu.model"> · {{ info.cpu.model }}</template>
            </p>
          </section>

          <section class="ov-card">
            <header class="ov-card-head">
              <MemoryStick :size="13" :stroke-width="1.7" />
              <span>内存</span>
            </header>
            <p class="ov-big">{{ info.memory.usagePercent }}%</p>
            <div class="ov-meter" :class="tone(info.memory.usagePercent)">
              <span :style="{ width: Math.max(info.memory.usagePercent, 2) + '%' }" />
            </div>
            <p class="ov-sub">
              {{ formatBytes(info.memory.usedKb) }} / {{ formatBytes(info.memory.totalKb) }}
              <template v-if="info.memory.swapTotalKb > 0">
                · Swap {{ formatBytes(info.memory.swapTotalKb - info.memory.swapFreeKb) }}/{{ formatBytes(info.memory.swapTotalKb) }}
              </template>
            </p>
          </section>

          <section class="ov-card is-wide">
            <header class="ov-card-head">
              <HardDrive :size="13" :stroke-width="1.7" />
              <span>磁盘</span>
            </header>
            <p v-if="!info.disks.length" class="ov-sub">没有可展示的文件系统</p>
            <div v-else class="ov-disk-list">
              <div v-for="disk in info.disks" :key="disk.mount" class="ov-disk">
                <div class="ov-disk-head">
                  <span class="ov-disk-mount is-mono">{{ disk.mount }}</span>
                  <span class="ov-sub">{{ formatBytes(disk.usedKb) }} / {{ formatBytes(disk.sizeKb) }}</span>
                </div>
                <div class="ov-meter" :class="tone(disk.usagePercent)">
                  <span :style="{ width: Math.max(disk.usagePercent, 2) + '%' }" />
                </div>
              </div>
            </div>
          </section>

          <section class="ov-card">
            <header class="ov-card-head">
              <Network :size="13" :stroke-width="1.7" />
              <span>网络</span>
            </header>
            <p v-if="!info.network.length" class="ov-sub">没有可展示的网络接口</p>
            <ul v-else class="ov-inline-list">
              <li v-for="item in info.network" :key="item.name">
                <span class="ov-inline-name is-mono">{{ item.name }}</span>
                <span class="ov-sub">
                  ↓ {{ formatRate(item.rxRate) }} · ↑ {{ formatRate(item.txRate) }}
                </span>
              </li>
            </ul>
          </section>

          <section class="ov-card">
            <header class="ov-card-head">
              <Boxes :size="13" :stroke-width="1.7" />
              <span>容器</span>
            </header>
            <template v-if="info.docker.available">
              <p class="ov-big">{{ info.docker.containers.length }}</p>
              <ul v-if="info.docker.containers.length" class="ov-inline-list">
                <li v-for="container in info.docker.containers" :key="container.name">
                  <span class="ov-inline-name">{{ container.name }}</span>
                  <span class="ov-sub">{{ container.status }}</span>
                </li>
              </ul>
              <p v-else class="ov-sub">当前没有运行中的容器</p>
            </template>
            <p v-else class="ov-sub">未安装 Docker 或当前用户无权访问</p>
          </section>

          <section class="ov-card">
            <header class="ov-card-head">
              <ShieldCheck :size="13" :stroke-width="1.7" />
              <span>服务状态</span>
            </header>
            <template v-if="info.systemd.available">
              <p class="ov-big">{{ info.systemd.state || '未知' }}</p>
              <ul v-if="info.systemd.failed.length" class="ov-inline-list">
                <li v-for="unit in info.systemd.failed" :key="unit">
                  <span class="ov-inline-name is-danger">{{ unit }}</span>
                </li>
              </ul>
              <p v-else class="ov-sub">没有失败的 systemd 单元</p>
            </template>
            <p v-else class="ov-sub">未使用 systemd 或当前用户无权访问</p>
          </section>
        </div>
      </template>
    </div>
  </div>
</template>
