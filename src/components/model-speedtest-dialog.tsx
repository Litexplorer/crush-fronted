/**
 * model-speedtest-dialog.tsx
 * 参数：wsId 工作区 ID；targets 选中的多个渠道+模型；onClose 关闭回调
 * 核心流程：打开后并发启动所有测速请求 → 逐个展示实时文本、字数、耗时与估算速度 →
 *           结束后汇总每个模型的首字延迟、token 速度、稳定性；不保存任何记录
 */
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import type { ApiError } from "../lib/http"
import {
  speedTestStability,
  streamModelSpeedTest,
  summarizeSpeedTest,
  type SpeedTestMetrics,
  type SpeedTestSample,
} from "../lib/speedtest"
import { approxTokens, countChars } from "../lib/usage"

export interface ModelSpeedTestTarget {
  provider: string
  providerName: string
  model: string
  modelName: string
}

type TestStatus = "idle" | "running" | "done" | "error"

interface SpeedTestRun {
  target: ModelSpeedTestTarget
  key: string
  status: () => TestStatus
  text: () => string
  error: () => string
  elapsedMs: () => number
  firstTokenMs: () => number | undefined
  liveTps: () => number | undefined
  metrics: () => SpeedTestMetrics | undefined
  start: () => Promise<void>
  cancel: () => void
  dispose: () => void
}

/**
 * errorMessage
 * 参数：err 抛出的错误对象
 * 核心流程：安全取 message，取不到时给兜底文案
 */
function errorMessage(err: unknown): string {
  const e = err as ApiError
  return e?.message ?? "Unknown error"
}

/**
 * formatDuration
 * 参数：ms 毫秒数（可缺失）
 * 核心流程：1 秒内显示毫秒，1 分钟内显示两位小数秒，更久显示分秒
 */
function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—"
  if (ms < 1000) return `${Math.round(ms)} ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(2)} s`
  return `${Math.floor(seconds / 60)}m ${(seconds % 60).toFixed(1)}s`
}

/**
 * formatTps
 * 参数：value tokens/秒（可缺失）
 * 核心流程：保留一位小数并带 tok/s 单位
 */
function formatTps(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return "—"
  return `${value.toFixed(1)} tok/s`
}

/**
 * formatPercent
 * 参数：value 0 起的比例（可缺失）
 * 核心流程：转为百分比，保留一位小数
 */
function formatPercent(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return "—"
  return `${(value * 100).toFixed(1)}%`
}

/**
 * finishLabel
 * 参数：reason 后端 finish_reason 字符串
 * 核心流程：把常见结束原因转成中文说明，未知值原样展示
 */
function finishLabel(reason?: string): string {
  switch (reason) {
    case undefined:
    case "":
      return "—"
    case "stop":
      return "正常完成"
    case "length":
      return "达到 token 上限"
    case "content-filter":
      return "内容过滤中止"
    case "tool-calls":
      return "模型返回工具调用"
    case "error":
      return "生成出错"
    case "other":
      return "其他原因结束"
    default:
      return reason
  }
}

/**
 * firstTokenDisplay
 * 参数：run 单个测速任务状态
 * 核心流程：优先取结束后的指标，运行中取首个增量时间；尚未出字时显示等待中
 */
function firstTokenDisplay(run: SpeedTestRun): string {
  const value = run.metrics()?.firstTokenMs ?? run.firstTokenMs()
  if (run.status() === "running" && value === undefined) return "等待中"
  return formatDuration(value)
}

/**
 * createSpeedTestRun
 * 参数：wsId 工作区 ID；target 单个渠道+模型
 * 核心流程：封装一轮 SSE 测速的全部信号、取消和清理逻辑；
 *           每个任务独立计时和统计，互不影响
 */
function createSpeedTestRun(wsId: string, target: ModelSpeedTestTarget): SpeedTestRun {
  const key = `${target.provider}\u0000${target.model}`
  const [status, setStatus] = createSignal<TestStatus>("idle")
  const [text, setText] = createSignal("")
  const [error, setError] = createSignal("")
  const [elapsedMs, setElapsedMs] = createSignal(0)
  const [firstTokenMs, setFirstTokenMs] = createSignal<number>()
  const [liveTps, setLiveTps] = createSignal<number>()
  const [metrics, setMetrics] = createSignal<SpeedTestMetrics>()

  let abortController: AbortController | undefined
  let ticker: number | undefined
  let samples: SpeedTestSample[] = []
  let accumulated = ""
  let startedAt = 0
  let generation = 0
  let disposed = false

  /**
   * stopTicker
   * 参数：无
   * 核心流程：清理本任务的实时耗时定时器
   */
  function stopTicker() {
    if (ticker !== undefined) {
      clearInterval(ticker)
      ticker = undefined
    }
  }

  /**
   * resetRun
   * 参数：无
   * 核心流程：递增代数并中断旧请求，清空本轮文本、耗时、指标；旧请求回调据此忽略结果
   */
  function resetRun() {
    generation++
    abortController?.abort()
    abortController = undefined
    stopTicker()
    samples = []
    accumulated = ""
    startedAt = 0
    setText("")
    setError("")
    setElapsedMs(0)
    setFirstTokenMs(undefined)
    setLiveTps(undefined)
    setMetrics(undefined)
  }

  /**
   * start
   * 参数：无
   * 核心流程：记录起始时间 → 消费 SSE 增量并实时更新字数/首字/速度 →
   *           流结束后用 summarizeSpeedTest 生成稳定性和速度汇总
   */
  async function start() {
    if (disposed) return
    resetRun()
    const myGeneration = generation
    setStatus("running")
    startedAt = performance.now()
    const controller = new AbortController()
    abortController = controller
    let donePayload: { output_tokens?: number; finish_reason?: string } | undefined

    // 动作：每 100ms 刷新已耗时 → 结果：等待首字和生成过程中都有实时计时
    ticker = window.setInterval(() => {
      if (status() !== "running" || disposed || myGeneration !== generation) return
      setElapsedMs(performance.now() - startedAt)
    }, 100)

    try {
      await streamModelSpeedTest(
        wsId,
        target.provider,
        target.model,
        (event) => {
          if (myGeneration !== generation || disposed) return
          if (event.type === "delta" && event.text) {
            const now = performance.now()
            const isFirst = samples.length === 0
            accumulated += event.text
            const tokens = approxTokens(accumulated)
            samples.push({ at: now, tokens })
            if (isFirst) setFirstTokenMs(now - startedAt)
            setText(accumulated)
            setElapsedMs(now - startedAt)
            const generationMs = now - samples[0].at
            if (generationMs >= 100) {
              setLiveTps(tokens / (generationMs / 1000))
            }
            return
          }
          if (event.type === "done") {
            donePayload = { output_tokens: event.output_tokens, finish_reason: event.finish_reason }
          }
        },
        controller.signal,
      )
      if (disposed || myGeneration !== generation) return
      const endedAt = performance.now()
      const summary = summarizeSpeedTest({
        startedAt,
        endedAt,
        samples,
        text: accumulated,
        done: donePayload,
      })
      setMetrics(summary)
      setElapsedMs(endedAt - startedAt)
      setStatus("done")
    } catch (err) {
      if (disposed || myGeneration !== generation) return
      if (controller.signal.aborted) {
        setStatus("idle")
        setError("")
        return
      }
      setStatus("error")
      setError(errorMessage(err))
    } finally {
      if (abortController === controller) abortController = undefined
      if (myGeneration === generation) stopTicker()
    }
  }

  /**
   * cancel
   * 参数：无
   * 核心流程：中断当前测速请求，后端随请求上下文取消上游模型生成
   */
  function cancel() {
    abortController?.abort()
  }

  /**
   * dispose
   * 参数：无
   * 核心流程：弹窗卸载时标记销毁并终止请求、清理定时器
   */
  function dispose() {
    disposed = true
    generation++
    abortController?.abort()
    stopTicker()
  }

  return {
    target,
    key,
    status,
    text,
    error,
    elapsedMs,
    firstTokenMs,
    liveTps,
    metrics,
    start,
    cancel,
    dispose,
  }
}

/** 单行测速任务摘要，点击切换下方详情与文本预览 */
function RunRow(props: { run: SpeedTestRun; active: boolean; onSelect: () => void }) {
  const speed = () => props.run.metrics()?.decodeTps ?? props.run.metrics()?.totalTps ?? props.run.liveTps()
  const stability = () => {
    const m = props.run.metrics()
    if (m) return speedTestStability(m)
    return props.run.status() === "running" ? "生成中" : "—"
  }
  return (
    <button
      type="button"
      class="flex w-full flex-col gap-1 rounded-[8px] border px-3 py-2 text-left transition-colors"
      classList={{
        "border-accent/60 bg-accent/5": props.active,
        "border-edge bg-deep hover:bg-raised/50": !props.active,
      }}
      onClick={props.onSelect}
    >
      <div class="flex min-w-0 items-center gap-2">
        <span class="min-w-0 flex-1 truncate text-[12px] font-medium text-text" title={`${props.run.target.provider} / ${props.run.target.model}`}>
          {props.run.target.providerName} · {props.run.target.modelName}
        </span>
        <Show when={props.run.status() === "running"}>
          <span class="flex shrink-0 items-center gap-1 text-[10px] text-accent">
            <span class="size-1.5 animate-pulse rounded-full bg-accent" />
            生成中
          </span>
        </Show>
        <Show when={props.run.status() === "done"}>
          <span class="shrink-0 text-[10px] text-[var(--status-connected)]">完成</span>
        </Show>
        <Show when={props.run.status() === "error"}>
          <span class="shrink-0 text-[10px] text-[#e5484d]">失败</span>
        </Show>
      </div>
      <div class="grid grid-cols-2 gap-x-3 gap-y-0.5 text-[11px] text-muted sm:grid-cols-4">
        <span class="truncate">
          <span class="text-faint">首字</span> {firstTokenDisplay(props.run)}
        </span>
        <span class="truncate">
          <span class="text-faint">速度</span> {formatTps(speed())}
        </span>
        <span class="truncate">
          <span class="text-faint">稳定性</span> {stability()}
        </span>
        <span class="truncate">
          <span class="text-faint">耗时</span>{" "}
          {formatDuration(props.run.metrics()?.totalMs ?? props.run.elapsedMs())}
        </span>
      </div>
      <Show when={props.run.error()}>
        <span class="break-words text-[11px] text-[#e5484d]">{props.run.error()}</span>
      </Show>
      <Show when={props.run.status() === "running" && props.run.text()}>
        <span class="truncate text-[10px] text-faint">已输出 {countChars(props.run.text().trim())} 字</span>
      </Show>
    </button>
  )
}

export default function ModelSpeedTestDialog(props: {
  wsId: string
  targets: ModelSpeedTestTarget[]
  onClose: () => void
}) {
  const runs = props.targets.map((target) => createSpeedTestRun(props.wsId, target))
  const [activeKey, setActiveKey] = createSignal(runs[0]?.key ?? "")

  let panelRef: HTMLDivElement | undefined
  let previousFocus: Element | null = null

  const activeRun = createMemo(() => runs.find((run) => run.key === activeKey()) ?? runs[0])
  const hasRunning = createMemo(() => runs.some((run) => run.status() === "running"))

  /** outputChars：当前选中模型的实时字数 */
  const activeChars = createMemo(() => countChars((activeRun()?.text() ?? "").trim()))

  /** stabilityHint：当前选中模型的稳定性说明 */
  const stabilityHint = createMemo(() => {
    const m = activeRun()?.metrics()
    if (!m) return "chunk 间隔与速度波动"
    if (m.deltaCount < 2) return "单块输出，无法评估"
    return `${m.stallCount} 次卡顿 · 波动 ${formatPercent(m.speedCv)}`
  })

  /** finishSummary：当前选中模型的完成状态说明 */
  const finishSummary = createMemo(() => {
    const m = activeRun()?.metrics()
    if (!m) return "—"
    const base = finishLabel(m.finishReason)
    if (m.outputChars > 0 && m.outputChars < 2500) return `${base} · 未写满 3000 字`
    return base
  })

  /**
   * startAll
   * 参数：无
   * 核心流程：重置并并发启动所有选中模型的测速请求
   */
  function startAll() {
    for (const run of runs) void run.start()
  }

  /**
   * cancelAll
   * 参数：无
   * 核心流程：取消全部仍在运行的测速请求
   */
  function cancelAll() {
    for (const run of runs) run.cancel()
  }

  onMount(() => {
    previousFocus = document.activeElement
    panelRef?.focus()
    startAll()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      props.onClose()
    }
    // 捕获阶段处理 Esc，避免底层模型列表同时响应并一起关闭
    document.addEventListener("keydown", onKey, true)
    onCleanup(() => {
      document.removeEventListener("keydown", onKey, true)
      for (const run of runs) run.dispose()
      if (previousFocus instanceof HTMLElement) previousFocus.focus()
    })
  })

  return (
    <div
      class="fixed inset-0 z-[60] flex items-start justify-center bg-black/50 px-4 pt-[8vh]"
      onClick={props.onClose}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Model speed test"
        class="flex max-h-[84vh] w-[760px] max-w-full flex-col overflow-hidden rounded-xl border border-edge bg-base shadow-2xl outline-none"
        onClick={(event) => event.stopPropagation()}
      >
        <div class="flex shrink-0 items-start gap-3 border-b border-edge px-3 py-2.5">
          <div class="flex min-w-0 flex-1 flex-col gap-0.5">
            <span class="text-[13px] font-semibold text-text">模型测速（{runs.length} 个）</span>
            <span class="truncate text-[11px] text-faint">
              并发生成约 3000 字/模型，会真实消耗 token 额度，不保存记录；并发结果可能受带宽和限流影响
            </span>
          </div>
          <button
            type="button"
            aria-label="Close"
            class="shrink-0 rounded-[4px] px-1.5 text-[16px] leading-none text-faint transition-colors hover:bg-raised hover:text-text"
            onClick={props.onClose}
          >
            ×
          </button>
        </div>

        <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
          <div class="flex max-h-[34vh] shrink-0 flex-col gap-2 overflow-y-auto pr-1">
            <For each={runs}>
              {(run) => (
                <RunRow
                  run={run}
                  active={activeKey() === run.key}
                  onSelect={() => setActiveKey(run.key)}
                />
              )}
            </For>
          </div>

          <Show when={activeRun()} keyed>
            {(run) => (
              <div class="flex min-h-0 flex-col gap-2 rounded-[8px] border border-edge bg-deep p-3">
                <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted">
                  <span class="text-[12px] font-medium text-text">
                    {run.target.providerName} · {run.target.modelName}
                  </span>
                  <span>
                    <span class="text-faint">已输出</span> {activeChars()} 字
                  </span>
                  <Show when={run.status() === "running"}>
                    <span class="flex items-center gap-1 text-accent">
                      <span class="size-2 animate-pulse rounded-full bg-accent" />
                      生成中
                    </span>
                  </Show>
                  <Show when={run.metrics()}>
                    {(m) => (
                      <>
                        <span>
                          <span class="text-faint">Token 速度</span>{" "}
                          {formatTps(m().decodeTps ?? m().totalTps)}
                        </span>
                        <span>
                          <span class="text-faint">输出 Token</span> {m().outputTokens.toLocaleString()}
                          {m().tokensEstimated ? "（估算）" : ""}
                        </span>
                        <span>
                          <span class="text-faint">完成状态</span> {finishSummary()}
                        </span>
                        <span>
                          <span class="text-faint">最大间隔</span> {formatDuration(m().maxGapMs)}
                        </span>
                        <span>
                          <span class="text-faint">p95 间隔</span> {formatDuration(m().p95GapMs)}
                        </span>
                        <span>
                          <span class="text-faint">卡顿</span> {m().stallCount} 次
                        </span>
                        <span>
                          <span class="text-faint">速度波动</span> {formatPercent(m().speedCv)}
                        </span>
                      </>
                    )}
                  </Show>
                  <Show when={run.metrics()}>
                    <span>
                      <span class="text-faint">稳定性说明</span> {stabilityHint()}
                    </span>
                  </Show>
                </div>

                <Show when={run.error()}>
                  <div class="rounded-[6px] border border-[#e5484d]/40 bg-[#e5484d]/10 px-3 py-2 text-[12px] text-[#e5484d]">
                    {run.error()}
                  </div>
                </Show>

                <div class="flex min-h-0 flex-col overflow-hidden rounded-[6px] border border-edge bg-base">
                  <div class="flex shrink-0 items-center justify-between border-b border-edge px-3 py-1.5 text-[11px] text-faint">
                    <span>输出文本</span>
                    <span>
                      {activeChars()} 字 · {formatDuration(run.metrics()?.totalMs ?? run.elapsedMs())}
                    </span>
                  </div>
                  <pre class="max-h-[28vh] overflow-y-auto whitespace-pre-wrap break-words p-3 font-sans text-[12px] leading-relaxed text-text">
                    {run.text() || (run.status() === "running" ? "等待模型输出…" : "暂无输出")}
                  </pre>
                </div>
              </div>
            )}
          </Show>
        </div>

        <div class="flex shrink-0 items-center justify-end gap-2 border-t border-edge px-3 py-2">
          <Show when={hasRunning()}>
            <button
              type="button"
              class="rounded-[6px] border border-edge px-2.5 py-1 text-[12px] text-muted transition-colors hover:bg-raised hover:text-text"
              onClick={cancelAll}
            >
              取消全部
            </button>
          </Show>
          <Show when={!hasRunning()}>
            <button
              type="button"
              class="rounded-[6px] border border-edge px-2.5 py-1 text-[12px] text-muted transition-colors hover:bg-raised hover:text-text"
              onClick={() => startAll()}
            >
              全部重测
            </button>
          </Show>
          <button
            type="button"
            class="rounded-[6px] bg-accent px-3 py-1 text-[12px] font-medium text-white transition-opacity hover:opacity-90"
            onClick={props.onClose}
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
