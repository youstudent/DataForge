<script setup lang="ts">
import {
  ChevronRight, Folder, FolderOpen, FolderPlus, Layers, MoreHorizontal,
  PanelLeftClose, Play, Plus, Search, Square, SquarePen, X,
} from 'lucide-vue-next'
import { computed, nextTick, ref } from 'vue'
import PopoverMenu from '@/components/PopoverMenu.vue'
import type { MenuItem } from '@/components/menu'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import ApiBatchReportDialog from './ApiBatchReportDialog.vue'
import { useBatchRun } from './batch'
import type { SavedApiRequest } from './request'
import { activeId, closeDraft, drafts } from './requests'
import {
  createFolder, descendantFolderIds, duplicateSaved, folderById, folderPathLabel, importStoreData,
  moveSaved, openSaved, removeFolder, removeSaved, renameFolder, renameSaved,
  reorderFolders, reorderSaved, storeSnapshot, toggleFolder, useSavedRequests,
} from './saved'
import { openTextFile, saveResponseFile } from './save-file'
import ApiImportDialog from './ApiImportDialog.vue'

const emit = defineEmits<{ new: []; collapse: [] }>()
const { push } = useToast()
const { saved, folders, activeFolderId } = useSavedRequests()
const { running: batchRunning, run: batchRun, reportOpen, cancelBatch, runCollection, itemsOf } = useBatchRun()

type SideRow = FolderRow | DraftRow | SavedRow

interface FolderRow {
  kind: 'folder'
  key: string
  id: string
  name: string
  depth: number
  open: boolean
  active: boolean
  /** 目录下（含子目录）的接口数量，用来表明它是个容器 */
  count: number
}

interface DraftRow {
  kind: 'draft'
  key: string
  draftId: number
  name: string
  method: string
  url: string
  active: boolean
}

interface SavedRow {
  kind: 'saved'
  key: string
  savedId: string
  name: string
  method: string
  url: string
  depth: number
  active: boolean
}

const query = ref('')
const renamingKey = ref('')
const renameValue = ref('')
const root = ref<HTMLElement>()
const importOpen = ref(false)

/* ── 导入 / 导出 ─────────────────────────────────────────────── */

const importItems: MenuItem[] = [
  { label: '导入 cURL', action: () => { importOpen.value = true } },
  { label: '从 JSON 文件导入', action: () => void importJsonFile() },
  { label: '导出全部接口', action: () => void exportAll() },
]

async function importJsonFile() {
  const picked = await openTextFile()
  if (picked.canceled) return
  if (!picked.ok || typeof picked.content !== 'string') {
    push(picked.error ?? '读取文件失败', 'error')
    return
  }
  try {
    const data: unknown = JSON.parse(picked.content)
    const result = importStoreData(data)
    if (!result.items && !result.folders) {
      push('文件里没有可导入的接口', 'warning')
      return
    }
    push(`已导入 ${result.items} 个接口、${result.folders} 个目录`, 'success')
  } catch {
    push('文件不是有效的 JSON', 'error')
  }
}

async function exportAll() {
  if (!saved.value.length) {
    push('还没有可导出的接口', 'warning')
    return
  }
  const stamp = new Date().toISOString().slice(0, 10)
  const result = await saveResponseFile({
    content: JSON.stringify(storeSnapshot(), null, 2),
    fileName: `dataforge-api-${stamp}.json`,
  })
  if (result.canceled) return
  if (!result.ok) {
    push(result.error ?? '导出失败', 'error')
    return
  }
  push(result.path ? `已导出到 ${result.path}` : '已导出全部接口', 'success')
}

const draftRows = computed<DraftRow[]>(() =>
  drafts.value
    .filter(draft => !draft.savedId)
    .map(draft => ({
      kind: 'draft',
      key: `draft-${draft.id}`,
      draftId: draft.id,
      name: draft.name.trim() || '未命名接口',
      method: draft.method,
      url: draft.url,
      active: draft.id === activeId.value,
    })),
)

/** 当前打开接口所属目录：目录行的高亮来源（未打开已保存接口时不高亮任何目录） */
const activeSavedFolderId = computed(() => {
  const current = drafts.value.find(draft => draft.id === activeId.value)
  if (!current || !current.savedId) return ''
  return saved.value.find(entry => entry.id === current.savedId)?.folderId ?? ''
})

function savedRowOf(item: SavedApiRequest, depth: number): SavedRow {
  const opened = drafts.value.find(draft => draft.savedId === item.id)
  return {
    kind: 'saved',
    key: `saved-${item.id}`,
    savedId: item.id,
    name: item.name,
    method: item.method,
    url: item.url,
    depth,
    active: Boolean(opened && opened.id === activeId.value),
  }
}

/** 目录树按展开状态深度优先展开成扁平行，接口跟在自己的目录下面 */
const treeRows = computed<(FolderRow | SavedRow)[]>(() => {
  const byFolder = new Map<string, SavedApiRequest[]>()
  const loose: SavedApiRequest[] = []
  for (const item of saved.value) {
    const folderId = item.folderId && folderById(item.folderId) ? item.folderId : null
    if (folderId) {
      const list = byFolder.get(folderId) ?? []
      list.push(item)
      byFolder.set(folderId, list)
    } else {
      loose.push(item)
    }
  }

  const rows: (FolderRow | SavedRow)[] = []
  /** 目录下累计的接口数（含子目录），折叠时也能看出里面有多少接口 */
  const countIn = (folderId: string): number => {
    const direct = (byFolder.get(folderId) ?? []).length
    return folders.value
      .filter(entry => entry.parentId === folderId)
      .reduce((sum, entry) => sum + countIn(entry.id), direct)
  }
  const walk = (parentId: string | null, depth: number) => {
    for (const folder of folders.value.filter(entry => entry.parentId === parentId)) {
      rows.push({
        kind: 'folder',
        key: `folder-${folder.id}`,
        id: folder.id,
        name: folder.name,
        depth,
        open: folder.open,
        // 目录高亮跟随「当前打开的接口」所在目录，而不是上次点击过的目录
        active: folder.id === activeSavedFolderId.value,
        count: countIn(folder.id),
      })
      if (!folder.open) continue
      walk(folder.id, depth + 1)
      for (const item of byFolder.get(folder.id) ?? []) rows.push(savedRowOf(item, depth + 1))
    }
  }
  walk(null, 0)
  for (const item of loose) rows.push(savedRowOf(item, 0))
  return rows
})

function matchesText(row: { name: string; method?: string; url?: string }): boolean {
  const keyword = query.value.trim().toLowerCase()
  if (!keyword) return true
  return [row.name, row.method ?? '', row.url ?? '']
    .some(value => value.toLowerCase().includes(keyword))
}

const hasKeyword = computed(() => Boolean(query.value.trim()))
const visibleDrafts = computed(() => draftRows.value.filter(row => matchesText(row)))
const visibleTree = computed(() => treeRows.value.filter(row => (
  row.kind === 'saved' ? matchesText(row) : !hasKeyword.value
)))
const totalCount = computed(() => saved.value.length)
const showDivider = computed(() =>
  !hasKeyword.value && visibleDrafts.value.length > 0 && treeRows.value.length > 0,
)
const nothingAtAll = computed(() =>
  !visibleDrafts.value.length && !visibleTree.value.length,
)

function indentStyle(depth: number) {
  return { paddingLeft: `${8 + depth * 18}px` }
}

function selectRow(row: SideRow) {
  if (renamingKey.value === row.key) return
  if (row.kind === 'draft') {
    activeId.value = row.draftId
    return
  }
  if (row.kind === 'folder') {
    toggleFolder(row.id)
    activeFolderId.value = row.id
    return
  }
  const item = saved.value.find(entry => entry.id === row.savedId)
  if (item) openSaved(item)
}

async function focusRenameInput() {
  await nextTick()
  const input = root.value?.querySelector<HTMLInputElement>('.api-side-rename')
  input?.focus()
  input?.select()
}

async function startRename(row: SideRow) {
  renamingKey.value = row.key
  renameValue.value = row.name
  await focusRenameInput()
}

function commitRename(row: SideRow) {
  if (renamingKey.value !== row.key) return
  const value = renameValue.value.trim()
  renamingKey.value = ''
  if (!value) return
  if (row.kind === 'draft') {
    const draft = drafts.value.find(entry => entry.id === row.draftId)
    if (draft) draft.name = value
    return
  }
  if (row.kind === 'folder') renameFolder(row.id, value)
  else renameSaved(row.savedId, value)
}

function cancelRename() {
  renamingKey.value = ''
}

async function createSubFolder(row: FolderRow) {
  const folder = createFolder(row.id)
  if (!folder) {
    push('目录数量已达上限', 'warning')
    return
  }
  renamingKey.value = `folder-${folder.id}`
  renameValue.value = folder.name
  await focusRenameInput()
}

async function createRootFolder() {
  const parent = activeFolderId.value && folderById(activeFolderId.value)
    ? activeFolderId.value
    : null
  const folder = createFolder(parent)
  if (!folder) {
    push('目录数量已达上限', 'warning')
    return
  }
  renamingKey.value = `folder-${folder.id}`
  renameValue.value = folder.name
  await focusRenameInput()
}

function menuFor(row: SideRow): MenuItem[] {
  if (row.kind === 'draft') {
    return [
      { label: '重命名', action: () => void startRename(row) },
      { label: '关闭临时请求', danger: true, action: () => void closeDraftRow(row) },
    ]
  }
  if (row.kind === 'folder') {
    const count = itemsOf(row.id).length
    return [
      {
        label: batchRunning.value
          ? `批量运行中（${itemsOf(row.id).length} 个接口待跑）`
          : `运行此目录（${count} 个接口，含子目录）`,
        disabled: batchRunning.value || !count,
        action: () => void runCollection(row.id),
      },
      { label: '在此目录新建接口', action: () => newRequestIn(row.id) },
      { label: '新建子目录', action: () => void createSubFolder(row) },
      { label: '重命名', action: () => void startRename(row) },
      { label: '删除目录', danger: true, action: () => void deleteFolderRow(row) },
    ]
  }
  return [
    { label: '重命名', action: () => void startRename(row) },
    { label: '复制接口', action: () => copyRow(row) },
    ...moveItemsFor(row),
    { label: '删除接口', danger: true, action: () => void deleteRow(row) },
  ]
}

function newRequestIn(folderId: string) {
  activeFolderId.value = folderId
  emit('new')
}

/** 「移动到」菜单：根目录 + 每个目录（按完整路径展示，隐藏当前所在目录） */
function moveItemsFor(row: SavedRow): MenuItem[] {
  const item = saved.value.find(entry => entry.id === row.savedId)
  if (!item) return []
  const entries: MenuItem[] = []
  if (item.folderId) entries.push({ label: '移动到 · 根目录', action: () => doMove(row, null) })
  for (const folder of folders.value) {
    if (folder.id === item.folderId) continue
    entries.push({
      label: `移动到 · ${folderPathLabel(folder.id)}`,
      action: () => doMove(row, folder.id),
    })
  }
  return entries
}

function doMove(row: SavedRow, folderId: string | null) {
  if (!moveSaved(row.savedId, folderId)) {
    push('移动失败，目标目录不存在', 'error')
    return
  }
  const folder = folderById(folderId)
  if (folder) folder.open = true
  push(folderId ? `已移动到「${folderPathLabel(folderId)}」` : '已移动到根目录', 'success')
}

async function closeDraftRow(row: DraftRow) {
  const draft = drafts.value.find(entry => entry.id === row.draftId)
  if (!draft) return
  const hasContent = draft.url.trim() || draft.name !== '未命名' || draft.bodyText.trim()
  if (hasContent) {
    const ok = await confirmDialog({
      title: '关闭临时请求',
      description: `「${row.name}」还没有保存，关闭后内容会丢失。`,
      detail: `${draft.method} ${draft.url || '未填写地址'}`,
      confirmLabel: '关闭请求',
    })
    if (!ok) return
  }
  closeDraft(draft.id)
}

async function deleteRow(row: SavedRow) {
  if (!row.savedId) return
  const opened = drafts.value.some(draft => draft.savedId === row.savedId)
  const ok = await confirmDialog({
    title: '删除接口',
    description: opened
      ? `「${row.name}」将从列表中删除，当前打开的请求会保留为未保存草稿。`
      : `确定从「全部接口」删除「${row.name}」吗？此操作不可撤销。`,
    detail: `${row.method} ${row.url}`,
    confirmLabel: '删除接口',
  })
  if (!ok) return
  if (removeSaved(row.savedId)) push(`已删除「${row.name}」`, 'success')
}

async function deleteFolderRow(row: FolderRow) {
  const ids = [row.id, ...descendantFolderIds(row.id)]
  const idSet = new Set(ids)
  const movedCount = saved.value.filter(item => item.folderId && idSet.has(item.folderId)).length
  const ok = await confirmDialog({
    title: '删除目录',
    description: ids.length > 1
      ? `「${row.name}」包含 ${ids.length - 1} 个子目录，会一并删除。`
      : `确定删除目录「${row.name}」吗？`,
    detail: movedCount
      ? `目录内的 ${movedCount} 个接口会移回根目录，不会丢失。`
      : '目录内没有接口。',
    confirmLabel: '删除目录',
  })
  if (!ok) return
  const result = removeFolder(row.id)
  push(`已删除目录，${result.items} 个接口移回根目录`, 'success')
}

function copyRow(row: SavedRow) {
  if (!row.savedId) return
  const copy = duplicateSaved(row.savedId)
  if (!copy) return
  push(`已复制为「${copy.name}」`, 'success')
  openSaved(copy)
}

function clearQuery() {
  query.value = ''
}

/* ── 拖拽排序 / 拖入目录 ─────────────────────────────────────────── */

interface DragInfo {
  key: string
  kind: 'saved' | 'folder'
  id: string
}

const dragRow = ref<DragInfo | null>(null)
const dropHint = ref<{ key: string; mode: 'before' | 'after' | 'into' } | null>(null)

function rowClass(row: SideRow) {
  return {
    'is-active': row.active,
    'is-folder': row.kind === 'folder',
    // 子级（目录里的接口 / 子目录）缩进并画引导线
    'is-child': row.kind !== 'draft' && row.depth > 0,
    'is-dragging': dragRow.value?.key === row.key,
    'is-drop-before': dropHint.value?.key === row.key && dropHint.value?.mode === 'before',
    'is-drop-after': dropHint.value?.key === row.key && dropHint.value?.mode === 'after',
    'is-drop-into': dropHint.value?.key === row.key && dropHint.value?.mode === 'into',
  }
}

function savedFolderIdOf(savedId: string): string | null {
  return saved.value.find(entry => entry.id === savedId)?.folderId ?? null
}

/** 目标接口在自己所属目录内的序号 */
function indexWithinGroup(savedId: string): number {
  const item = saved.value.find(entry => entry.id === savedId)
  if (!item) return 0
  const members = saved.value.filter(entry => (entry.folderId ?? null) === (item.folderId ?? null))
  return members.findIndex(entry => entry.id === savedId)
}

function onDragStart(event: DragEvent, row: SideRow) {
  if (row.kind === 'draft' || renamingKey.value === row.key) {
    event.preventDefault()
    return
  }
  dragRow.value = {
    key: row.key,
    kind: row.kind,
    id: row.kind === 'folder' ? row.id : row.savedId,
  }
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', 'dataforge-api-row')
  }
}

/** 目录行：接口拖上来是「移入」，目录拖上来按上下沿插入排序 */
function dropModeFor(event: DragEvent, row: FolderRow | SavedRow): 'before' | 'after' | 'into' | null {
  const drag = dragRow.value
  if (!drag || drag.key === row.key) return null
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  if (!rect.height) return null
  const ratio = (event.clientY - rect.top) / rect.height
  if (row.kind === 'folder') {
    if (drag.kind === 'saved') return 'into'
    return ratio < 0.5 ? 'before' : 'after'
  }
  if (drag.kind === 'folder') return null
  return ratio < 0.5 ? 'before' : 'after'
}

function onDragOver(event: DragEvent, row: FolderRow | SavedRow) {
  if (!dragRow.value) return
  const mode = dropModeFor(event, row)
  if (!mode) {
    if (dropHint.value?.key === row.key) dropHint.value = null
    return
  }
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  dropHint.value = { key: row.key, mode }
}

function onDragLeave(row: FolderRow | SavedRow) {
  if (dropHint.value?.key === row.key) dropHint.value = null
}

function onDrop(event: DragEvent, row: FolderRow | SavedRow) {
  event.preventDefault()
  const drag = dragRow.value
  const mode = dropHint.value?.mode
  dragRow.value = null
  dropHint.value = null
  if (!drag || !mode || drag.key === row.key) return

  // 目录 → 目录：同层级排序
  if (drag.kind === 'folder' && row.kind === 'folder') {
    if (mode !== 'into') reorderFolders(drag.id, row.id, mode)
    return
  }

  // 接口 → 接口：同目录内排序；跨目录则移动 + 插入
  if (drag.kind === 'saved' && row.kind === 'saved') {
    const targetFolder = savedFolderIdOf(row.savedId)
    const before = savedFolderIdOf(drag.id)
    const index = indexWithinGroup(row.savedId)
    reorderSaved(drag.id, targetFolder, mode === 'after' ? index + 1 : index)
    const after = savedFolderIdOf(drag.id)
    if (before !== after) {
      push(`已移动到「${after ? folderPathLabel(after) : '根目录'}」`, 'success')
    }
    return
  }

  // 接口 → 目录行：移入该目录末尾
  if (drag.kind === 'saved' && row.kind === 'folder') {
    if (moveSaved(drag.id, row.id)) {
      const folder = folderById(row.id)
      if (folder) folder.open = true
      push(`已移动到「${folderPathLabel(row.id)}」`, 'success')
    }
  }
}

function onDragEnd() {
  dragRow.value = null
  dropHint.value = null
}
</script>

<template>
  <aside ref="root" class="api-sidebar" aria-label="全部接口">
    <header class="api-side-head">
      <span class="api-side-title">
        <Layers :size="13" :stroke-width="1.8" />
        <span>全部接口</span>
        <span class="count-chip">{{ totalCount }}</span>
      </span>
      <span class="api-side-actions">
        <button class="mini-btn" type="button" title="新建接口" aria-label="新建接口" @click="emit('new')">
          <SquarePen :size="13" :stroke-width="1.8" />
        </button>
        <button class="mini-btn" type="button" title="新建目录" aria-label="新建目录" @click="createRootFolder">
          <FolderPlus :size="13" :stroke-width="1.8" />
        </button>
        <button
          v-if="batchRunning"
          class="mini-btn is-warning"
          type="button"
          :title="`批量运行中（${batchRun?.items.length ?? 0} 条已完成），点击取消剩余请求`"
          aria-label="取消批量运行"
          @click="cancelBatch"
        >
          <Square :size="13" :stroke-width="1.8" />
        </button>
        <button
          v-else
          class="mini-btn"
          type="button"
          title="批量运行全部接口（含子目录，按当前环境与公共请求头发送）"
          aria-label="批量运行全部接口"
          :disabled="!saved.length"
          @click="() => runCollection(null)"
        >
          <Play :size="13" :stroke-width="1.8" />
        </button>
        <PopoverMenu :items="importItems" trigger-class="mini-btn" title="导入 / 导出接口">
          <MoreHorizontal :size="13" :stroke-width="1.8" />
        </PopoverMenu>
        <button class="mini-btn" type="button" title="收起接口列表" aria-label="收起接口列表" @click="emit('collapse')">
          <PanelLeftClose :size="13" :stroke-width="1.8" />
        </button>
      </span>
    </header>

    <ApiImportDialog v-model:open="importOpen" :folder-id="activeFolderId" />
    <ApiBatchReportDialog v-model:open="reportOpen" :run="batchRun" />

    <div class="api-side-search">
      <div class="object-search">
        <Search :size="12" :stroke-width="1.8" />
        <input v-model="query" type="text" spellcheck="false" placeholder="搜索名称、URL 或方法" aria-label="搜索接口" />
        <button v-if="hasKeyword" class="search-clear" type="button" title="清空搜索" @click="clearQuery">
          <X :size="11" :stroke-width="1.8" />
        </button>
      </div>
    </div>

    <div class="api-side-list" role="list">
      <div
        v-for="row in visibleDrafts"
        :key="row.key"
        class="api-side-item"
        :class="{ 'is-active': row.active }"
        role="listitem"
      >
        <div
          class="api-side-hit"
          role="button"
          tabindex="0"
          @click="selectRow(row)"
          @keydown.enter.prevent="selectRow(row)"
        >
          <span class="api-request-method" :class="'is-' + row.method.toLowerCase()">{{ row.method }}</span>
          <input
            v-if="renamingKey === row.key"
            v-model="renameValue"
            class="api-side-rename"
            spellcheck="false"
            aria-label="接口名称"
            @click.stop
            @keydown.enter.prevent.stop="commitRename(row)"
            @keydown.esc.prevent.stop="cancelRename"
            @blur="commitRename(row)"
          />
          <span v-else class="api-side-name" :title="`${row.name}（双击重命名）`" @dblclick="startRename(row)">{{ row.name }}</span>
          <span class="api-side-dot" title="未保存的临时请求" aria-label="未保存"></span>
        </div>
        <PopoverMenu :items="menuFor(row)" trigger-class="api-side-more" title="更多操作">
          <MoreHorizontal :size="13" :stroke-width="1.8" />
        </PopoverMenu>
      </div>

      <div v-if="showDivider" class="api-side-divider" role="separator"></div>

      <div
        v-for="row in visibleTree"
        :key="row.key"
        class="api-side-item"
        :class="rowClass(row)"
        :style="{ '--depth': String(row.depth) }"
        role="listitem"
        :draggable="renamingKey !== row.key"
        @dragstart="onDragStart($event, row)"
        @dragover="onDragOver($event, row)"
        @dragleave="onDragLeave(row)"
        @drop="onDrop($event, row)"
        @dragend="onDragEnd"
      >
        <div
          class="api-side-hit"
          role="button"
          tabindex="0"
          :style="indentStyle(row.depth)"
          @click="selectRow(row)"
          @keydown.enter.prevent="selectRow(row)"
        >
          <template v-if="row.kind === 'folder'">
            <span class="api-side-chevron" :class="{ 'is-open': row.open }">
              <ChevronRight :size="11" :stroke-width="2" />
            </span>
            <span class="api-side-folder-icon">
              <FolderOpen v-if="row.open" :size="13" :stroke-width="1.8" />
              <Folder v-else :size="13" :stroke-width="1.8" />
            </span>
            <input
              v-if="renamingKey === row.key"
              v-model="renameValue"
              class="api-side-rename"
              spellcheck="false"
              aria-label="目录名称"
              @click.stop
              @keydown.enter.prevent.stop="commitRename(row)"
              @keydown.esc.prevent.stop="cancelRename"
              @blur="commitRename(row)"
            />
            <span
              v-else
              class="api-side-name"
              :title="`${row.name}（双击重命名）`"
              @dblclick="startRename(row)"
            >{{ row.name }}</span>
            <span
              v-if="row.count"
              class="api-side-folder-count"
              :title="`目录内有 ${row.count} 个接口`"
            >{{ row.count }}</span>
          </template>
          <template v-else>
            <span class="api-request-method" :class="'is-' + row.method.toLowerCase()">{{ row.method }}</span>
            <input
              v-if="renamingKey === row.key"
              v-model="renameValue"
              class="api-side-rename"
              spellcheck="false"
              aria-label="接口名称"
              @click.stop
              @keydown.enter.prevent.stop="commitRename(row)"
              @keydown.esc.prevent.stop="cancelRename"
              @blur="commitRename(row)"
            />
            <span
              v-else
              class="api-side-name"
              :title="`${row.name}\n${row.url}（双击重命名）`"
              @dblclick="startRename(row)"
            >{{ row.name }}</span>
          </template>
        </div>
        <PopoverMenu :items="menuFor(row)" trigger-class="api-side-more" title="更多操作">
          <MoreHorizontal :size="13" :stroke-width="1.8" />
        </PopoverMenu>
      </div>

      <div v-if="nothingAtAll" class="api-side-empty">
        <template v-if="hasKeyword">
          <p>没有匹配的接口</p>
          <span>换个名称、URL 或方法试试</span>
        </template>
        <template v-else>
          <p>还没有保存的接口</p>
          <span>填写地址后点击「保存」，接口会收进这里；可先「新建目录」分类存放</span>
        </template>
      </div>
    </div>

    <footer class="api-side-foot">
      <button class="api-side-new" type="button" @click="emit('new')">
        <Plus :size="13" :stroke-width="2" />
        <span>新建</span>
      </button>
    </footer>
  </aside>
</template>
