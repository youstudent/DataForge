/**
 * 集合批量运行：把一个目录（含子目录）里的接口按顺序真实发一遍，
 * 逐条收集状态 / 耗时 / 断言结果，最后汇总成报告。
 *
 * 发送链路与单次发送完全一致：withVariables（含当前环境覆盖）→ payloadOf
 * → mergeGlobalHeaders，所以当前环境、公共请求头在批量运行里同样生效。
 * 断言复用 evaluateAssertions；没有断言的接口以「收到响应且状态码 < 400」记为通过。
 */
import { computed, ref } from 'vue'
import { evaluateAssertions, type AssertionOutcome } from './assertions'
import { cookieEnabled, mergeGlobalHeaders, timeoutSeconds, withVariables } from './globals'
import type { ApiResponse, AssertionData, SavedApiRequest } from './request'
import { sendApiRequest } from './request'
import { applyConfig, createDraft, payloadOf } from './requests'
import { descendantFolderIds, useSavedRequests } from './saved'

export interface BatchAssertionResult {
  /** 断言的可读描述：来源 + 期望 */
  label: string
  pass: boolean
  actual: string
}

export interface BatchItemResult {
  savedId: string
  name: string
  method: string
  /** 变量替换后的真实地址 */
  url: string
  status: number | null
  elapsed: number
  error: string
  assertions: BatchAssertionResult[]
  pass: boolean
}

export interface BatchRun {
  folderId: string | null
  folderName: string
  startedAt: number
  finishedAt: number
  /** 中途取消时为 true */
  canceled: boolean
  items: BatchItemResult[]
}

const running = ref(false)
const run = ref<BatchRun | null>(null)
const reportOpen = ref(false)
const cancelRequested = ref(false)
const progress = computed(() => ({
  done: run.value?.items.length ?? 0,
  total: run.value?.items.length ?? 0,
}))

let runSeq = 0

function assertionLabel(row: AssertionData): string {
  const target = row.source === 'status'
    ? '状态码'
    : row.source === 'elapsed'
      ? '耗时'
      : row.source === 'body'
        ? '响应体'
        : row.path || '响应字段'
  return `${target} ${row.operator} ${row.expected}`
}

function assertRowsOf(config: SavedApiRequest): (AssertionData & { id: number })[] {
  return (config.assertions ?? []).map((row, index) => ({ ...row, id: index + 1 }))
}

/** 无断言时的通过口径：拿到响应且状态码 < 400 */
function responseToJson(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

function outcomeToResult(outcomes: AssertionOutcome[]): BatchAssertionResult[] {
  return outcomes.map(item => ({
    label: assertionLabel(item.row),
    pass: item.pass,
    actual: item.actual,
  }))
}

export function useBatchRun() {
  const { saved } = useSavedRequests()

  /** 目录下（含子目录）的全部已保存接口，保持用户排好的顺序 */
  function itemsOf(folderId: string | null): SavedApiRequest[] {
    if (folderId === null) return saved.value
    const ids = new Set([folderId, ...descendantFolderIds(folderId)])
    return saved.value.filter(item => item.folderId && ids.has(item.folderId))
  }

  async function runCollection(folderId: string | null) {
    if (running.value) return
    const items = itemsOf(folderId)
    if (!items.length) return

    runSeq += 1
    const folderName = folderId === null ? '全部接口' : '当前目录'
    cancelRequested.value = false
    running.value = true
    const current: BatchRun = {
      folderId,
      folderName,
      startedAt: Date.now(),
      finishedAt: 0,
      canceled: false,
      items: [],
    }
    run.value = current

    for (const item of items) {
      if (cancelRequested.value) {
        current.canceled = true
        break
      }
      const result: BatchItemResult = {
        savedId: item.id,
        name: item.name || '未命名',
        method: item.method,
        url: '',
        status: null,
        elapsed: 0,
        error: '',
        assertions: [],
        pass: false,
      }
      try {
        // 与单次发送同一套链路：环境覆盖 → 参数拼 URL → 公共请求头
        const draft = createDraft(item.method)
        applyConfig(draft, item, item.id)
        const payload = payloadOf(withVariables(draft))
        payload.headers = mergeGlobalHeaders(payload.headers)
        result.url = payload.url

        const response = await sendApiRequest({
          ...payload,
          id: `batch-${runSeq}-${item.id}`,
          timeout: timeoutSeconds.value * 1000,
          useCookies: cookieEnabled.value,
        })

        if (response.error === '请求已取消') {
          current.canceled = true
          result.error = '已取消'
          current.items.push(result)
          break
        }

        result.elapsed = response.elapsed ?? 0
        const row = assertRowsOf(item)
        if (!response.ok || typeof response.status !== 'number') {
          // 请求都没发成功：断言直接按失败记录，实际值写明原因，比「尚未发送」清楚
          result.error = response.error || '请求失败'
          result.assertions = row.map(a => ({ label: assertionLabel(a), pass: false, actual: '请求失败' }))
          result.pass = false
          current.items.push(result)
          continue
        }

        const apiResponse: ApiResponse = {
          status: response.status,
          statusText: response.statusText ?? '',
          headers: response.headers ?? [],
          requestHeaders: [],
          body: response.body ?? '',
          contentType: response.contentType ?? '',
          size: response.size ?? 0,
          truncated: Boolean(response.truncated),
          elapsed: response.elapsed ?? 0,
        }
        result.status = response.status
        const outcomes = evaluateAssertions(row, apiResponse, responseToJson(apiResponse.body))
        result.assertions = outcomeToResult(outcomes)
        result.pass = row.length
          ? outcomes.every(item => item.pass)
          : response.status < 400
      } catch (error) {
        result.error = error instanceof Error ? error.message : '请求失败'
        result.pass = false
      }
      current.items.push(result)
    }

    current.finishedAt = Date.now()
    running.value = false
    run.value = current
    reportOpen.value = true
  }

  function cancelBatch() {
    if (running.value) cancelRequested.value = true
  }

  return { running, run, reportOpen, cancelBatch, runCollection, itemsOf }
}

/** 汇总：通过 / 失败 / 出错的数量与总耗时 */
export function summarizeRun(run: BatchRun | null) {
  const items = run?.items ?? []
  const passed = items.filter(item => item.pass).length
  const failed = items.filter(item => !item.pass).length
  return {
    total: items.length,
    passed,
    failed,
    duration: run ? Math.max(0, run.finishedAt - run.startedAt) : 0,
    canceled: Boolean(run?.canceled),
  }
}

/** 报告的 Markdown 文本，便于贴到工单 / 群里 */
export function reportMarkdown(run: BatchRun | null): string {
  if (!run) return ''
  const summary = summarizeRun(run)
  const lines: string[] = [
    `# 接口批量运行报告（${run.folderName}）`,
    '',
    `- 时间：${new Date(run.startedAt).toLocaleString()}`,
    `- 结果：${summary.passed}/${summary.total} 通过，${summary.failed} 失败，耗时 ${(summary.duration / 1000).toFixed(1)}s${summary.canceled ? '（已取消）' : ''}`,
    '',
    '| # | 接口 | 方法 | 状态 | 耗时 | 断言 | 结果 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ]
  run.items.forEach((item, index) => {
    const asserts = item.assertions.length
      ? `${item.assertions.filter(entry => entry.pass).length}/${item.assertions.length}`
      : '—'
    const status = item.error ? item.error : item.status ?? '—'
    lines.push(
      `| ${index + 1} | ${item.name} | ${item.method} | ${status} | ${item.elapsed} ms | ${asserts} | ${item.pass ? '✅' : '❌'} |`,
    )
  })
  return lines.join('\n')
}
