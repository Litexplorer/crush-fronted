/**
 * subagent-card.tsx
 * 参数：messageId 父 assistant 消息；toolCall agent 工具调用；result 对应工具结果；
 *       result 子 agent 最终结果（tool_result）；open / onToggle 可选受控展开
 *   运行态：阻塞式 agent 看 tool_result 是否到达；后台派发的 agent_dispatch
 *   结果只是一句「已启动」，要等子会话跑完或回执（sub_agent_report）到达才算结束
 * 核心流程：子 agent 专用卡片 ——
 *           header    任务标题、运行状态、耗时与当前步骤
 *           task      原始任务 prompt（Markdown、限高）
 *           activity  子会话内的工具调用树，支持继续嵌套 agent
 *           result    子 agent 最终答复（Markdown）
 *           footer    模型与 token 用量
 *           展开后可切「摘要 / 完整对话」：完整对话逐条渲染子会话原始消息（含正文与思考），
 *           与右上角总览详情抽屉的完整对话口径一致；嵌套卡片同样可展开查看
 *           展开时按 child session id 懒加载子会话历史
 */
import { createEffect, createMemo, createSignal, For, Index, Show } from "solid-js"
import type { SessionMessage } from "../../lib/sessions"
import { formatTokens } from "../../lib/usage"
import {
  childSessionId,
  parseSubagentMeta,
  parseSubagentPrompt,
  subagentRunState,
  subagentTitle,
  type SubagentMeta,
} from "../../lib/subagents"
import { MarkdownText } from "./markdown"
import { ClampedPreview } from "./clamped-preview"
import { useSubagentStore } from "./subagent-context"
import { formatJson, toolIcon, toolSummary } from "./tool-visuals"
import { parseViewMedia, ViewMedia } from "./view-code"
import { MessageItem, partText, type ToolCallPartData, type ToolResultPartData } from "./parts"
import UsageMeter from "../usage-meter"

interface SubagentCardProps {
  messageId: string
  toolCall: ToolCallPartData
  result?: ToolResultPartData
  open?: boolean
  onToggle?: () => void
  /** 嵌在总览详情抽屉里时保持展开：头部点击不改折叠态，底部收起按钮不显示 */
  embedded?: boolean
}

interface ActivityItem {
  messageId: string
  call: ToolCallPartData
}

/**
 * formatDuration
 * 参数：ms 毫秒
 * 核心流程：小于 1 秒显示 ms，小于 60 秒显示一位小数秒，其余显示分秒
 */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.floor(seconds % 60)
  return `${minutes}m ${rest}s`
}

/**
 * formatStartedAt
 * 参数：seconds Unix 秒
 * 核心流程：子会话可能没有精确耗时，用创建到更新的秒差兜底
 */
function sessionDurationMs(messagesSession: { created_at?: number; updated_at?: number } | undefined): number | undefined {
  if (!messagesSession) return undefined
  const created = messagesSession.created_at ?? 0
  const updated = messagesSession.updated_at ?? 0
  if (created <= 0 || updated <= created) return undefined
  return (updated - created) * 1000
}

/**
 * lastAssistantModel
 * 参数：messages 子会话消息
 * 核心流程：从后往前找最后一条非摘要 assistant 的 model
 */
function lastAssistantModel(messages: SessionMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== "assistant" || message.is_summary_message) continue
    if (message.model) return message.model
  }
  return ""
}

export default function SubagentCard(props: SubagentCardProps) {
  const store = useSubagentStore()
  const [localOpen, setLocalOpen] = createSignal(false)
  // 展开区视图：摘要（任务/追问/活动/结果）或完整对话（子会话原始消息流）
  const [viewMode, setViewMode] = createSignal<"summary" | "transcript">("summary")

  const isOpen = () => props.open ?? localOpen()
  // 抽屉内嵌（embedded）时由外层抽屉提供 tab，卡片自身不再重复渲染切换条
  const showTranscript = () => !props.embedded && viewMode() === "transcript"
  const prompt = createMemo(() => parseSubagentPrompt(props.toolCall.input))
  const meta = createMemo<SubagentMeta>(() => parseSubagentMeta(props.result?.metadata))

  /**
   * id
   * 核心流程：优先使用后端 metadata 的 session_id；旧数据回退到 messageID$$toolCallID
   */
  const id = createMemo(() => {
    const fromMeta = meta().session_id
    if (fromMeta) return fromMeta
    const callId = props.toolCall.id
    return callId ? childSessionId(props.messageId, callId) : ""
  })

  const childSession = () => (id() ? store?.sessions()[id()] : undefined)
  const childMessages = () => (id() ? store?.messages()[id()] ?? [] : [])
  const loading = () => (id() ? store?.loading()[id()] === true : false)
  const loadError = () => (id() ? store?.errors()[id()] ?? "" : "")

  // 后台派发（agent_dispatch）与阻塞式 agent 的结束信号不同：前者的 tool_result
  // 只是「已启动」，要在子会话跑完（finish 分片）或父会话收到回执时才结束
  // 阻塞式 agent 超时自动转后台与 agent_dispatch 一样由回执/子会话 finish 收束
  const dispatch = () => (props.toolCall.name ?? "") === "agent_dispatch" || meta().backgrounded === true
  const report = createMemo(() => {
    const label = meta().label
    return label ? store?.reports().get(label) : undefined
  })
  // 生命周期：agent_send 重新唤醒会让旧回执留在历史里，需要以 label 的最后信号为准
  const lifecycle = () => {
    const label = meta().label
    return label ? store?.lifecycle().get(label) : undefined
  }
  const settlement = createMemo(() => subagentRunState(childMessages()))
  const childSettled = () => settlement().settled

  // 子 agent 结束的唯一信号是它自己的 tool_result：参数落地时 tool_call.finished
  // 已经是 true，但子 agent 那时才刚启动，拿它判运行态会直接显示 Done
  const running = () => {
    if (props.result?.is_error === true) return false
    if (!dispatch()) return !props.result
    if (lifecycle() === "running") return true
    if (lifecycle() === "reported") return false
    return !report() && !childSettled()
  }
  const failed = () =>
    props.result?.is_error === true ||
    (lifecycle() !== "running" && (report()?.failed === true || settlement().failed))

  const title = createMemo(() => {
    const metaTitle = meta().title
    if (metaTitle && metaTitle !== "New Agent Session") return metaTitle
    const sessionTitle = childSession()?.title
    if (sessionTitle && sessionTitle !== "New Agent Session") return sessionTitle
    return subagentTitle(prompt())
  })

  // 后台任务的句柄结果只是一句「已派发」，真正的答复在回执里，回执缺席时
  // 退回子会话最后一条 assistant 文本
  const childAnswer = () => {
    const list = childMessages()
    for (let i = list.length - 1; i >= 0; i--) {
      const message = list[i]
      if (message.role !== "assistant" || message.is_summary_message) continue
      const text = message.parts
        .filter((part) => part.type === "text")
        .map(partText)
        .join("")
        .trim()
      if (text) return text
    }
    return ""
  }

  const resultContent = () => {
    if (!dispatch()) return props.result?.content ?? ""
    return report()?.output ?? childAnswer()
  }

  const results = createMemo(() => {
    const map = new Map<string, ToolResultPartData>()
    for (const message of childMessages()) {
      for (const part of message.parts) {
        if (part.type !== "tool_result") continue
        const data = (part.data ?? {}) as ToolResultPartData
        if (data.tool_call_id) map.set(data.tool_call_id, data)
      }
    }
    return map
  })

  const activities = createMemo<ActivityItem[]>(() => {
    const items: ActivityItem[] = []
    for (const message of childMessages()) {
      if (message.is_summary_message) continue
      for (const part of message.parts) {
        if (part.type !== "tool_call") continue
        const call = (part.data ?? {}) as ToolCallPartData
        if (!call.name || call.name === "todos") continue
        items.push({ messageId: message.id, call })
      }
    }
    return items
  })

  // 子会话的 user 消息：跳过最初派发的 prompt，其余为用户通过 agent_send 追加的追问
  const followUps = createMemo(() => {
    const items: Array<{ id: string; text: string }> = []
    let skippedInitial = false
    for (const message of childMessages()) {
      if (message.role !== "user" || message.is_summary_message) continue
      const text = message.parts
        .filter((part) => part.type === "text")
        .map(partText)
        .join("")
        .trim()
      if (!text) continue
      if (!skippedInitial) {
        skippedInitial = true
        continue
      }
      items.push({ id: message.id || `follow-up-${items.length}`, text })
    }
    return items
  })

  const currentStep = createMemo(() => {
    const items = activities()
    const last = items[items.length - 1]
    if (!last) return running() ? "thinking…" : ""
    return `${last.call.name ?? "tool"} · ${toolSummary(last.call.name ?? "tool", last.call.input)}`
  })

  const duration = createMemo(() => {
    const metaDuration = meta().duration_ms
    if (metaDuration && metaDuration > 0) return metaDuration
    return sessionDurationMs(childSession())
  })

  const durationLabel = createMemo(() => {
    const value = duration()
    return value && value > 0 ? formatDuration(value) : ""
  })

  const modelLabel = createMemo(
    () => meta().run_model || meta().model || lastAssistantModel(childMessages()),
  )

  const usageLabel = createMemo(() => {
    const session = childSession()
    if (!session) return ""
    const input = session.prompt_tokens ?? 0
    const output = session.completion_tokens ?? 0
    if (input <= 0 && output <= 0) return ""
    return `${formatTokens(input)} in · ${formatTokens(output)} out`
  })

  // 首次展开：按 child session id 拉取历史；读取 childMessages 让总览清理缓存后重新挂载/展开时能重新加载
  createEffect(() => {
    if (!isOpen()) return
    void childMessages()
    const childId = id()
    if (childId) store?.ensure(childId)
  })

  // 后台派发运行中（含 agent_send 重新唤醒）：不必等用户展开，先拉取子会话并登记 id，
  // 后续子会话 SSE 才能实时刷新卡片头部的 Running 与当前步骤
  createEffect(() => {
    if (!dispatch() || !running()) return
    const childId = id()
    if (childId) store?.ensure(childId)
  })

  // 非受控卡片（嵌套子 agent）在开始运行时自动展开一次
  let autoOpened = false
  createEffect(() => {
    if (props.open !== undefined || autoOpened) return
    if (!running()) return
    autoOpened = true
    setLocalOpen(true)
  })

  /**
   * toggle
   * 核心流程：受控模式交给父级 overrides；非受控模式翻转本地状态
   */
  function toggle() {
    if (props.embedded) return
    if (props.open !== undefined) {
      props.onToggle?.()
      return
    }
    setLocalOpen((value) => !value)
  }

  return (
    <div
      class="overflow-hidden rounded-[8px] border bg-base transition-colors"
      classList={{
        "border-[#e5484d]/50": failed(),
        "border-edge hover:border-edge-strong": !failed(),
        // 运行中呼吸灯：前台阻塞与后台派发都在跑，用光晕表达「还在跑」
        "subagent-breath": running() && !failed(),
      }}
    >
      <button
        type="button"
        class="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-raised/60"
        classList={{ "text-[#e5484d]": failed(), "text-muted": !failed() }}
        aria-expanded={isOpen()}
        onClick={toggle}
      >
        <span classList={{ "text-[#e5484d]": failed(), "text-accent": !failed() }}>
          {toolIcon("agent")}
        </span>
        <span class="shrink-0 font-medium text-text">Sub-agent</span>
        <span class="min-w-0 flex-1 truncate text-text">{title()}</span>
        <Show when={!isOpen() && currentStep()}>
          <span class="hidden min-w-0 max-w-[42%] truncate font-mono text-[11px] text-faint sm:block">
            {currentStep()}
          </span>
        </Show>
        <Show when={running()}>
          <span class="flex shrink-0 items-center gap-1 text-[11px] text-muted">
            <span class="size-1.5 animate-pulse rounded-full bg-accent" />
            Running
          </span>
        </Show>
        <Show when={!running() && failed()}>
          <span class="shrink-0 text-[11px] text-[#e5484d]">Failed</span>
        </Show>
        <Show when={!running() && !failed()}>
          <span class="shrink-0 text-[11px] text-[var(--status-connected)]">Done</span>
        </Show>
        <Show when={durationLabel()}>
          <span class="shrink-0 text-[11px] text-faint">{durationLabel()}</span>
        </Show>
        <svg
          viewBox="0 0 16 16"
          class="size-3 shrink-0 text-faint transition-transform"
          classList={{ "rotate-90": isOpen() }}
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
        >
          <path d="m6 4 4 4-4 4" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>

      <Show when={isOpen()}>
        <div class="border-t border-edge px-3 py-2.5 text-[12px]">
          {/* 视图切换：摘要看任务/追问/工具活动/结果，完整对话看子会话原始消息流 */}
          <Show when={!props.embedded}>
            <div class="mb-2 flex items-center justify-between gap-2">
              <div class="flex items-center gap-1 rounded-[6px] border border-edge bg-raised/40 p-0.5 text-[11px]">
                <button
                  type="button"
                  class="rounded-[4px] px-2 py-0.5 transition-colors"
                  classList={{
                    "bg-raised text-text": viewMode() === "summary",
                    "text-faint hover:text-text": viewMode() !== "summary",
                  }}
                  onClick={() => setViewMode("summary")}
                >
                  摘要
                </button>
                <button
                  type="button"
                  class="rounded-[4px] px-2 py-0.5 transition-colors"
                  classList={{
                    "bg-raised text-text": viewMode() === "transcript",
                    "text-faint hover:text-text": viewMode() !== "transcript",
                  }}
                  onClick={() => {
                    // 切换到完整对话前确保子会话已加载，后续 SSE 会继续增量刷新
                    void childMessages()
                    const childId = id()
                    if (childId) store?.ensure(childId)
                    setViewMode("transcript")
                  }}
                >
                  完整对话
                </button>
              </div>
              <Show when={showTranscript() && childMessages().length > 0}>
                <span class="text-[10px] text-faint">{childMessages().length} 条消息</span>
              </Show>
            </div>
          </Show>

          <Show
            when={!showTranscript()}
            fallback={
              <div class="flex flex-col gap-3">
                <Show when={loadError()}>
                  <div class="text-[11px] leading-4 text-[#e5484d]">{loadError()}</div>
                </Show>
                <Show when={loading() && childMessages().length === 0}>
                  <div class="text-[11px] leading-4 text-faint">Loading sub-agent conversation…</div>
                </Show>
                <Show when={!loading() && !loadError() && childMessages().length === 0}>
                  <div class="text-[11px] leading-4 text-faint">
                    {running() ? "Waiting for sub-agent…" : "No messages"}
                  </div>
                </Show>
                <For each={childMessages()}>
                  {(message) => (
                    <div class="min-w-0">
                      <MessageItem message={message} />
                    </div>
                  )}
                </For>
              </div>
            }
          >
            <Show when={prompt()}>
              <section>
                <div class="mb-1 text-[10px] font-semibold tracking-wide text-faint uppercase">Task</div>
                <ClampedMarkdown text={prompt()} tone="muted" />
              </section>
            </Show>

            <Show when={followUps().length > 0}>
              <section class="mt-3">
                <div class="mb-1 text-[10px] font-semibold tracking-wide text-faint uppercase">Follow-up</div>
                <div class="flex flex-col gap-1.5">
                  <Index each={followUps()}>
                    {(followUp) => (
                      <div class="rounded-[6px] border-l-2 border-accent/60 bg-raised/40 px-2.5 py-2 text-[11px] leading-5 text-text">
                        <ClampedMarkdown text={followUp().text} lines={8} tone="text" />
                      </div>
                    )}
                  </Index>
                </div>
              </section>
            </Show>

            <section class="mt-3">
              <div class="mb-1 text-[10px] font-semibold tracking-wide text-faint uppercase">Activity</div>
              <Show when={loadError()}>
                <div class="text-[11px] leading-4 text-[#e5484d]">{loadError()}</div>
              </Show>
              <Show when={loading() && activities().length === 0}>
                <div class="text-[11px] leading-4 text-faint">Loading sub-agent activity…</div>
              </Show>
              <Show when={!loading() && !loadError() && activities().length === 0}>
                <div class="text-[11px] leading-4 text-faint">
                  {running() ? "Waiting for sub-agent…" : "No tool activity"}
                </div>
              </Show>
              <Show when={activities().length > 0}>
                <div class="ml-1 flex flex-col gap-1 border-l border-edge pl-2">
                  <Index each={activities()}>
                    {(activity) => {
                      const call = () => activity().call
                      return (
                        <Show
                          when={["agent", "agent_dispatch"].includes(call().name ?? "")}
                          fallback={
                            <SubagentToolRow call={call()} result={call().id ? results().get(call().id ?? "") : undefined} />
                          }
                        >
                          <SubagentCard
                            messageId={activity().messageId}
                            toolCall={call()}
                            result={call().id ? results().get(call().id ?? "") : undefined}
                          />
                        </Show>
                      )
                    }}
                  </Index>
                </div>
              </Show>
            </section>

            <Show when={!running() && resultContent()}>
              <section class="mt-3">
                <div class="mb-1 text-[10px] font-semibold tracking-wide text-faint uppercase">Result</div>
                <ClampedMarkdown text={resultContent()} tone={failed() ? "error" : "text"} />
              </section>
            </Show>
          </Show>

          <Show when={modelLabel() || usageLabel() || childSession()}>
            <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-edge pt-2 text-[10px] text-faint">
              <Show when={modelLabel()}>
                <span class="min-w-0 truncate">{modelLabel()}</span>
              </Show>
              <Show when={usageLabel()}>
                <span class="tabular-nums">{usageLabel()}</span>
              </Show>
              {/* 动作：复用主编排器同一套用量组件 → 结果：子 agent 也有 tok/s 与缓存命中率，口径与主会话一致 */}
              <UsageMeter session={childSession()} messages={childMessages()} busy={running()} />
            </div>
          </Show>

          {/* 动作：展开区底部给一个收起入口 → 结果：长卡片不用滚回顶部找三角 */}
          <Show when={!props.embedded}>
            <button
              type="button"
              class="mt-2 flex w-full items-center justify-center gap-1 rounded-[6px] border border-edge/70 py-1 text-[11px] text-faint transition-colors hover:bg-raised/60 hover:text-text"
              aria-label="Collapse sub-agent"
              onClick={toggle}
            >
              <svg viewBox="0 0 16 16" class="size-3" fill="none" stroke="currentColor" stroke-width="1.6">
                <path d="m4 10 4-4 4 4" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
              收起
            </button>
          </Show>
        </div>
      </Show>
    </div>
  )
}

/**
 * ClampedMarkdown
 * 参数：text Markdown 文本；lines 默认预览行数；tone 文本色调
 * 核心流程：预览态按行高限高并叠加渐隐遮罩，展开态可滚动查看全文；
 *          用 scrollHeight 实测溢出量，只有确实被裁掉时才给出展开按钮
 */
function ClampedMarkdown(props: { text: string; lines?: number; tone?: "muted" | "text" | "error" }) {
  return (
    <ClampedPreview lines={props.lines} lineHeight={20} tone={props.tone} class="text-[12px] leading-5">
      <MarkdownText text={props.text} />
    </ClampedPreview>
  )
}

/**
 * SubagentToolRow
 * 参数：call 子会话工具调用；result 对应结果
 * 核心流程：紧凑工具行，运行中脉冲、失败标红；展开显示格式化 input 与原始输出；
 *           结果带 image/video base64 时改上媒体卡（子 agent 的 view 图片才看得到），
 *           否则 base64 只能以文本形式存在，用户看不到图
 */
function SubagentToolRow(props: { call: ToolCallPartData; result?: ToolResultPartData }) {
  const [open, setOpen] = createSignal(false)
  const name = () => props.call.name || "tool"
  const failed = () => props.result?.is_error === true
  // 同主卡片：活动行是否运行中只看工具结果有没有回来
  const running = () => !props.result
  // 媒体结果（view 图片/视频）：与主时间线共用同一套解析，展开即可看到缩略图
  const media = createMemo(() =>
    parseViewMedia(props.call.input, props.result?.mime_type, props.result?.data, props.result?.metadata),
  )
  return (
    <div class="overflow-hidden rounded-[6px] border border-edge/70">
      <button
        type="button"
        class="flex w-full items-center gap-1.5 px-2 py-1 text-left text-[11px] transition-colors hover:bg-raised/60"
        classList={{ "text-[#e5484d]": failed(), "text-muted": !failed() }}
        aria-expanded={open()}
        onClick={() => setOpen((value) => !value)}
      >
        <span classList={{ "text-[#e5484d]": failed(), "text-faint": !failed() }}>{toolIcon(name())}</span>
        <span class="shrink-0 font-medium">{name()}</span>
        <span class="min-w-0 flex-1 truncate font-mono text-[10px] text-faint">
          {toolSummary(name(), props.call.input)}
        </span>
        <Show when={running()}>
          <span class="size-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
        </Show>
        <Show when={!running() && failed()}>
          <span class="shrink-0 text-[10px] text-[#e5484d]">error</span>
        </Show>
        <Show when={!running() && !failed() && props.result}>
          <svg
            viewBox="0 0 16 16"
            class="size-3 shrink-0 text-[var(--status-connected)]"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
          >
            <path d="m3.5 8.5 3 3 6-7" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </Show>
        <svg
          viewBox="0 0 16 16"
          class="size-3 shrink-0 text-faint transition-transform"
          classList={{ "rotate-90": open() }}
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
        >
          <path d="m6 4 4 4-4 4" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <Show when={open()}>
        <div class="flex flex-col gap-1.5 border-t border-edge px-2 py-1.5">
          {/* 媒体结果优先：图片直接出缩略图，点击可放大 */}
          <Show when={media()}>{(data) => <ViewMedia data={data()} />}</Show>
          <ClampedPreview lineHeight={18} offset={16}>
            <pre class="md-pre">{formatJson(props.call.input)}</pre>
          </ClampedPreview>
          <Show when={props.result?.content}>
            <ClampedPreview lineHeight={18} offset={16}>
              <pre class="md-pre" classList={{ "text-[#e5484d]": failed() }}>{props.result?.content}</pre>
            </ClampedPreview>
          </Show>
        </div>
      </Show>
    </div>
  )
}
