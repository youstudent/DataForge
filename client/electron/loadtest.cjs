/** 压测引擎：按并发与爬坡向目标接口发请求，并周期性推送统计快照 */
const { net } = require('electron')
const { checkTarget } = require('./net-policy.cjs')

const PUSH_INTERVAL = 500
const MAX_CONCURRENCY = 200
const MAX_TOTAL = 100000
const MAX_DURATION = 3600
const MAX_SERIES = 200
/** 与接口调试保持一致：自己跟随跳转，逐跳校验目标 */
const MAX_REDIRECTS = 5

let active = null
let last = null
let sender = null

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function clamp(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function normalize(payload) {
  const data = payload && typeof payload === 'object' ? payload : {}
  return {
    url: String(data.url || '').trim(),
    method: String(data.method || 'GET').toUpperCase(),
    headers: data.headers && typeof data.headers === 'object' ? data.headers : {},
    body: typeof data.body === 'string' ? data.body : '',
    mode: data.mode === 'duration' ? 'duration' : 'count',
    total: clamp(data.total, 1, MAX_TOTAL, 100),
    duration: clamp(data.duration, 1, MAX_DURATION, 30),
    concurrency: clamp(data.concurrency, 1, MAX_CONCURRENCY, 10),
    rampSeconds: clamp(data.rampSeconds, 0, 600, 0),
    interval: clamp(data.interval, 0, 60000, 0),
    timeout: clamp(data.timeout, 100, 120000, 15000),
    successRule: data.successRule === '2xx-3xx' || data.successRule === 'all' ? data.successRule : '2xx',
  }
}

function successOf(status, rule) {
  if (rule === 'all') return status > 0
  if (rule === '2xx-3xx') return status >= 200 && status < 400
  return status >= 200 && status < 300
}

function createState(options) {
  return {
    options,
    startedAt: Date.now(),
    deadline: options.mode === 'duration' ? Date.now() + options.duration * 1000 : Infinity,
    started: 0,
    finished: 0,
    success: 0,
    failure: 0,
    totalDuration: 0,
    durations: [],
    recent: [],
    statuses: new Map(),
    errors: [],
    series: [],
    controllers: new Set(),
    running: true,
    stopped: false,
    finishedAt: 0,
    timer: null,
  }
}

/**
 * 单跳请求：manual 模式下由我们自己决定是否跟随跳转，
 * 否则一个 302 就能把压测流量带到元数据/内网地址上（URL 白名单形同虚设）。
 * 报文一律丢弃，压测只关心状态码与时延。
 */
function sendOnce(target, options, signal) {
  const { method, headers, body } = options
  return new Promise((resolve, reject) => {
    let client
    try {
      client = net.request({ method, url: target.toString(), redirect: 'manual' })
    } catch (error) {
      reject(error)
      return
    }

    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      fn(value)
    }
    const canceledError = () => {
      const error = new Error('请求已取消')
      error.cancelled = true
      return error
    }
    const onAbort = () => {
      try {
        client.abort()
      } catch {
        /* 已结束 */
      }
      finish(reject, canceledError())
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    for (const [name, value] of Object.entries(headers || {})) {
      try {
        client.setHeader(name, value)
      } catch {
        /* 非法头跳过，避免整条请求失败 */
      }
    }

    client.on('redirect', (statusCode, _method, redirectUrl) => {
      finish(resolve, { statusCode, redirectUrl })
      try {
        client.abort()
      } catch {
        /* 已结束 */
      }
    })
    client.on('response', response => {
      response.on('data', () => {})
      response.on('end', () => finish(resolve, { status: response.statusCode || 0 }))
      response.on('error', error => finish(reject, error))
    })
    client.on('error', error => finish(reject, error))
    client.on('abort', () => finish(reject, canceledError()))

    if (body && method !== 'GET' && method !== 'HEAD') client.write(body)
    client.end()
  })
}

/** 纯函数：计算下一跳地址并做白名单校验，避免跳转到元数据/内网地址 */
function nextHop(current, location) {
  let next
  try {
    next = new URL(location, current)
  } catch {
    return { ok: false, error: '重定向地址无效' }
  }
  const allowed = checkTarget(next.toString())
  if (!allowed.ok) return { ok: false, error: `重定向目标被拒绝：${allowed.error}` }
  return { ok: true, url: next }
}

/** 按跳转链取最终状态码：每一跳都过 checkTarget，跳转次数有上限 */
async function requestWithRedirects(url, options, signal) {
  let current = new URL(url)
  let method = options.method
  let body = options.body
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const result = await sendOnce(current, { method, headers: options.headers, body }, signal)
    if (!result.redirectUrl) return result.status || 0
    if (hop === MAX_REDIRECTS) throw new Error(`重定向超过 ${MAX_REDIRECTS} 次，已停止`)

    const hopResult = nextHop(current, result.redirectUrl)
    if (!hopResult.ok) throw new Error(hopResult.error)
    // 与浏览器一致：303（以及 301/302 的非 GET）之后降级为 GET 且不带报文
    if (result.statusCode === 303
      || ((result.statusCode === 301 || result.statusCode === 302) && method !== 'GET' && method !== 'HEAD')) {
      method = 'GET'
      body = ''
    }
    current = hopResult.url
  }
  throw new Error('重定向处理失败')
}

async function execute(state) {
  const { url, method, headers, body, timeout, successRule } = state.options
  const controller = new AbortController()
  state.controllers.add(controller)
  const timer = setTimeout(() => controller.abort(), timeout)
  const started = Date.now()
  let status = 0
  let ok = false
  let error = ''

  try {
    status = await requestWithRedirects(url, { method, headers, body }, controller.signal)
    ok = successOf(status, successRule)
  } catch (err) {
    if (state.stopped) return
    error = controller.signal.aborted
      ? `请求超时（${timeout} ms）`
      : (err && err.message) || '请求失败'
  } finally {
    clearTimeout(timer)
    state.controllers.delete(controller)
  }

  if (state.stopped && !status) return

  const duration = Date.now() - started
  state.finished += 1
  state.totalDuration += duration
  state.durations.push(duration)
  state.recent.push({ at: Date.now(), duration, received: status > 0, success: ok })
  state.statuses.set(status, (state.statuses.get(status) || 0) + 1)
  if (ok) state.success += 1
  else state.failure += 1
  if (!ok && state.errors.length < 10) {
    state.errors.push({ at: Date.now(), status, error: error || `HTTP ${status}`, url })
  }
}

async function workerLoop(state) {
  const { mode, total, interval } = state.options
  while (!state.stopped) {
    if (mode === 'count') {
      if (state.started >= total) break
      state.started += 1
    } else if (Date.now() >= state.deadline) {
      break
    }
    await execute(state)
    if (interval > 0) await sleep(interval)
  }
}

function percentile(samples, ratio) {
  if (!samples.length) return 0
  const index = Math.min(samples.length - 1, Math.max(0, Math.ceil(samples.length * ratio) - 1))
  return samples[index]
}

function snapshot(state) {
  const now = Date.now()
  state.recent = state.recent.filter(item => now - item.at <= 1000)

  const samples = state.durations.slice().sort((a, b) => a - b)
  const avg = state.finished ? Math.round(state.totalDuration / state.finished) : 0
  const windowAvg = state.recent.length
    ? Math.round(state.recent.reduce((sum, item) => sum + item.duration, 0) / state.recent.length)
    : 0
  const successRate = state.finished ? (state.success / state.finished) * 100 : 0

  return {
    running: state.running,
    mode: state.options.mode,
    planned: state.options.mode === 'count' ? state.options.total : state.options.duration,
    concurrency: state.options.concurrency,
    elapsed: (state.finishedAt || now) - state.startedAt,
    total: state.finished,
    success: state.success,
    failure: state.failure,
    rps: state.recent.length,
    qps: state.recent.filter(item => item.received).length,
    tps: state.recent.filter(item => item.success).length,
    min: samples.length ? samples[0] : 0,
    avg,
    p99: percentile(samples, 0.99),
    max: samples.length ? samples[samples.length - 1] : 0,
    windowAvg,
    successRate: Math.round(successRate * 10) / 10,
    statuses: [...state.statuses.entries()]
      .map(([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count),
    errors: state.errors.slice(-6),
    series: state.series.slice(-80),
  }
}

function emit(state) {
  const payload = snapshot(state)
  state.series.push({ t: payload.elapsed, rps: payload.rps, avg: payload.windowAvg })
  if (state.series.length > MAX_SERIES) state.series.shift()
  payload.series = state.series.slice(-80)
  if (sender && !sender.isDestroyed()) {
    try {
      sender.send('loadtest:event', payload)
    } catch {
      /* 窗口销毁后忽略推送 */
    }
  }
  return payload
}

async function run(state) {
  const { concurrency, rampSeconds } = state.options
  const workers = []
  for (let index = 0; index < concurrency; index += 1) {
    const delay = rampSeconds > 0 ? Math.round((index / concurrency) * rampSeconds * 1000) : 0
    workers.push(
      (async () => {
        if (delay > 0) await sleep(delay)
        await workerLoop(state)
      })(),
    )
  }
  await Promise.all(workers)
  finish(state)
}

function finish(state) {
  if (!state.running) return
  state.running = false
  state.finishedAt = Date.now()
  if (state.timer) {
    clearInterval(state.timer)
    state.timer = null
  }
  state.controllers.clear()
  last = emit(state)
  if (active === state) active = null
}

/** 校验并给出压测计划摘要：主进程用它显示确认框，避免渲染层伪造目标 */
function preview(payload) {
  const options = normalize(payload)
  if (!options.url) return { ok: false, error: '请先填写压测目标 URL' }
  const checked = checkTarget(options.url)
  if (!checked.ok) return { ok: false, error: checked.error }
  const summary = options.mode === 'duration'
    ? `${options.concurrency} 并发 · 持续 ${options.duration} 秒`
    : `${options.concurrency} 并发 · 共 ${options.total} 次请求`
  return {
    ok: true,
    url: checked.url.toString(),
    method: options.method,
    mode: options.mode,
    total: options.total,
    duration: options.duration,
    concurrency: options.concurrency,
    summary,
  }
}

function start(senderWebContents, payload) {
  if (active) return { ok: false, error: '已有压测任务在运行，请先停止' }
  const plan = preview(payload)
  if (!plan.ok) return plan
  const options = normalize(payload)

  sender = senderWebContents
  const state = createState(options)
  active = state
  last = null
  state.timer = setInterval(() => emit(state), PUSH_INTERVAL)
  emit(state)
  void run(state)
  return { ok: true }
}

function stop() {
  if (!active) return { ok: true, running: false }
  const state = active
  state.stopped = true
  for (const controller of state.controllers) {
    try {
      controller.abort()
    } catch {
      /* 已结束的请求忽略 */
    }
  }
  finish(state)
  return { ok: true, running: false }
}

function state() {
  if (active) return snapshot(active)
  return last
}

module.exports = { start, stop, state, preview }

/** 单元测试专用出口：跳转目标的准入判断是纯函数 */
module.exports.__testing = { nextHop }
