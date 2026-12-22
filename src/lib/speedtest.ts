/**
 * speedtest.ts
 * 核心流程：调用 POST /workspaces/{id}/model-speedtest 的 SSE 流式测速接口 →
 *           把 delta 文本增量交给调用方实时展示 → 用本地时间戳计算首字延迟、token 速度和稳定性
 *           不保存结果，关闭页面即丢弃
 */
import type { ApiError } from "./http"
import { approxTokens, countChars } from "./usage"

/** 服务端下发的测速事件：正文增量、结束信息或错误 */
export interface SpeedTestStreamEvent {
  type: "delta" | "done" | "error"
  text?: string
  output_tokens?: number
  finish_reason?: string
  message?: string
}

/** 单个输出增量的采样点：at 为 performance.now() 时间，tokens 为累计估算 token */
export interface SpeedTestSample {
  at: number
  tokens: number
}

/** 一次测速结束后的前端汇总指标 */
export interface SpeedTestMetrics {
  firstTokenMs?: number
  totalMs: number
  generationMs?: number
  outputChars: number
  outputTokens: number
  tokensEstimated: boolean
  decodeTps?: number
  totalTps?: number
  maxGapMs?: number
  p95GapMs?: number
  stallCount: number
  speedCv?: number
  deltaCount: number
  finishReason?: string
}

export interface SpeedTestSummaryInput {
  startedAt: number
  endedAt: number
  samples: SpeedTestSample[]
  text: string
  done?: {
    output_tokens?: number
    finish_reason?: string
  }
}

/**
 * parseErrorBody
 * 参数：res 非 2xx 的 fetch 响应
 * 核心流程：尝试读取后端 {message}，失败时退回状态码文案
 */
async function parseErrorBody(res: Response): Promise<ApiError> {
  const data: unknown = await res.json().catch(() => undefined)
  const message =
    typeof data === "object" && data !== null && "message" in data && typeof data.message === "string"
      ? data.message
      : `Request failed with status ${res.status}`
  return { message, status: res.status }
}

/**
 * parseSSEBlock
 * 参数：block 一个 SSE 事件块（不含结尾空行）
 * 核心流程：提取 data: 行并拼成 JSON，解析成 SpeedTestStreamEvent；没有 data 时返回 undefined
 */
function parseSSEBlock(block: string): SpeedTestStreamEvent | undefined {
  const data = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n")
  if (!data) return undefined
  try {
    return JSON.parse(data) as SpeedTestStreamEvent
  } catch {
    return undefined
  }
}

/**
 * streamModelSpeedTest
 * 参数：wsId 工作区 ID；provider/model 要测速的渠道和模型；onEvent 单个事件回调；signal 取消信号
 * 核心流程：POST 流式测速接口 → 逐块解码 SSE → 校验 HTTP 错误与 error 事件 → 必须收到 done 才算成功
 */
export async function streamModelSpeedTest(
  wsId: string,
  provider: string,
  model: string,
  onEvent: (event: SpeedTestStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response
  try {
    // 动作：向后端发起真实模型的流式测速请求 → 结果：拿到 SSE 响应体
    res = await fetch(`/v1/workspaces/${encodeURIComponent(wsId)}/model-speedtest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, model }),
      signal,
    })
  } catch {
    throw {
      message: signal?.aborted ? "测速已取消" : "Network request failed",
    } satisfies ApiError
  }

  if (!res.ok) {
    throw await parseErrorBody(res)
  }
  if (!res.body) {
    throw { message: "测速响应没有可读流" } satisfies ApiError
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let finished = false

  const dispatch = (block: string) => {
    const event = parseSSEBlock(block)
    if (!event) return
    if (event.type === "error") {
      throw { message: event.message || "测速失败" } satisfies ApiError
    }
    if (event.type === "done") finished = true
    onEvent(event)
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (value) {
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n")
      }
      let index = buffer.indexOf("\n\n")
      while (index >= 0) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        dispatch(block)
        index = buffer.indexOf("\n\n")
      }
      if (done) break
    }
    buffer += decoder.decode()
    if (buffer.trim()) dispatch(buffer)
  } catch (err) {
    if (signal?.aborted) {
      throw { message: "测速已取消" } satisfies ApiError
    }
    if (typeof err === "object" && err !== null && "message" in err) {
      throw err
    }
    throw { message: "测速连接中断" } satisfies ApiError
  }

  if (!finished) {
    throw { message: signal?.aborted ? "测速已取消" : "测速连接中断" } satisfies ApiError
  }
}

/**
 * percentile
 * 参数：sorted 已升序排序的数值数组；p 0-1 分位
 * 核心流程：线性插值取分位数，空数组返回 undefined
 */
function percentile(sorted: number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined
  const index = Math.min(sorted.length - 1, Math.max(0, (sorted.length - 1) * p))
  const low = Math.floor(index)
  const high = Math.ceil(index)
  if (low === high) return sorted[low]
  const ratio = index - low
  return sorted[low] + (sorted[high] - sorted[low]) * ratio
}

/**
 * computeSpeedCv
 * 参数：samples 增量采样点；start/end 本轮流式输出的首尾时间戳
 * 核心流程：把生成阶段按时间切成 4 段，按累计估算 token 差值计算各段速度，
 *           返回标准差 / 平均值；样本不足返回 undefined
 */
function computeSpeedCv(samples: SpeedTestSample[], start: number, end: number): number | undefined {
  if (samples.length < 2 || end - start < 100) return undefined
  const span = end - start
  const bucketMs = span / 4
  const buckets = [0, 0, 0, 0]
  for (let i = 0; i < samples.length; i++) {
    const previous = i === 0 ? 0 : samples[i - 1].tokens
    const deltaTokens = Math.max(0, samples[i].tokens - previous)
    const offset = Math.min(span - 0.001, Math.max(0, samples[i].at - start))
    const bucket = Math.min(3, Math.max(0, Math.floor(offset / bucketMs)))
    buckets[bucket] += deltaTokens
  }
  const rates = buckets.map((tokens) => tokens / (bucketMs / 1000))
  const mean = rates.reduce((sum, rate) => sum + rate, 0) / rates.length
  if (mean <= 0) return undefined
  const variance = rates.reduce((sum, rate) => sum + (rate - mean) ** 2, 0) / rates.length
  return Math.sqrt(variance) / mean
}

/**
 * summarizeSpeedTest
 * 参数：startedAt 起始时间；endedAt 结束时间；samples 增量采样；text 完整输出文本；
 *       done 后端 done 事件里的 usage 与 finish_reason
 * 核心流程：计算首字延迟、生成阶段速度、总耗时速度、chunk 间隔与 4 段速度波动；
 *           优先用 provider 上报的 output_tokens，缺失时按文本估算并标记 tokensEstimated
 */
export function summarizeSpeedTest(input: SpeedTestSummaryInput): SpeedTestMetrics {
  const { startedAt, endedAt, samples, text, done } = input
  const first = samples[0]
  const last = samples[samples.length - 1]
  const firstTokenMs = first ? first.at - startedAt : undefined
  const totalMs = Math.max(0, endedAt - startedAt)
  const generationMs = first && last && samples.length >= 2 ? Math.max(0, last.at - first.at) : undefined
  const estimatedTokens = approxTokens(text)
  const providerTokens = done?.output_tokens && done.output_tokens > 0 ? done.output_tokens : undefined
  const outputTokens = providerTokens ?? estimatedTokens
  const tokensEstimated = providerTokens === undefined

  const gaps: number[] = []
  for (let i = 1; i < samples.length; i++) {
    gaps.push(Math.max(0, samples[i].at - samples[i - 1].at))
  }
  const sortedGaps = [...gaps].sort((a, b) => a - b)
  const maxGapMs = gaps.length > 0 ? Math.max(...gaps) : undefined
  const p95GapMs = percentile(sortedGaps, 0.95)
  const stallCount = gaps.filter((gap) => gap > 1500).length
  const speedCv = first && last ? computeSpeedCv(samples, first.at, last.at) : undefined

  const decodeTps =
    outputTokens > 0 && generationMs !== undefined && generationMs > 0
      ? outputTokens / (generationMs / 1000)
      : undefined
  const totalTps = outputTokens > 0 && totalMs > 0 ? outputTokens / (totalMs / 1000) : undefined

  return {
    firstTokenMs,
    totalMs,
    generationMs,
    outputChars: countChars(text.trim()),
    outputTokens,
    tokensEstimated,
    decodeTps,
    totalTps,
    maxGapMs,
    p95GapMs,
    stallCount,
    speedCv,
    deltaCount: samples.length,
    finishReason: done?.finish_reason,
  }
}

/**
 * speedTestStability
 * 参数：metrics summarizeSpeedTest 的结果
 * 核心流程：按卡顿次数和速度波动取较差档位；增量不足两块时返回「无法评估」
 */
export function speedTestStability(metrics: SpeedTestMetrics): "稳定" | "一般" | "波动大" | "无法评估" {
  if (metrics.deltaCount < 2) return "无法评估"
  const stallLevel = metrics.stallCount === 0 ? 0 : metrics.stallCount <= 1 ? 1 : 2
  const cvLevel =
    metrics.speedCv === undefined ? 0 : metrics.speedCv < 0.15 ? 0 : metrics.speedCv < 0.4 ? 1 : 2
  const level = Math.max(stallLevel, cvLevel)
  return level === 0 ? "稳定" : level === 1 ? "一般" : "波动大"
}
