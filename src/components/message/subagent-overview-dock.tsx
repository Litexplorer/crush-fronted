/**
 * subagent-overview-dock.tsx
 * 参数：messages 当前会话消息访问器；store 会话页持有的子 agent 缓存
 * 核心流程：扫描父会话消息里的 agent / agent_dispatch 调用 → 汇总每个子 agent 的标题、状态、
 *           当前步骤、模型、耗时和 token → 会话内容区右上角悬浮卡片实时展示；点击某一行 → 右侧抽屉复用
 *           SubagentCard 查看完整执行过程，不离开当前会话
 */
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import type { Accessor } from "solid-js"
import type { SessionMessage } from "../../lib/sessions"
import { formatTokens } from "../../lib/usage"
import { childSessionId, parseSubagentMeta, parseSubagentPrompt, subagentRunState, subagentTitle } from "../../lib/subagents"
import { SubagentProvider, type SubagentStore } from "./subagent-context"
import SubagentCard from "./subagent-card"
import {
  MessageItem,
  isSubagentCall,
  type TimelineMessage,
  type ToolCallPartData,
  type ToolResultPartData,
} from "./parts"
import { toolIcon, toolSummary } from "./tool-visuals"

type SubagentStatus = "running" | "done" | "failed"

interface SubagentOverviewItem {
  key: string
  messageId: string
  toolCall: ToolCallPartData
  result: ToolResultPartData | undefined
  childId: string
  title: string
  status: SubagentStatus
  model: string
  durationLabel: string
  usageLabel: string
  currentStep: string
  /** 清理前端缓存后状态仍能保持结束，不会因丢失子会话消息又回到 running */
  forgetSafe: boolean
  order: number
}

const OVERVIEW_COLLAPSED_KEY = "crush.subagentOverview.collapsed"
const DISMISSED_KEY_PREFIX = "crush.subagentOverview.dismissed."
const RECENT_FINISHED_LIMIT = 5
const MAX_DISMISSED_KEYS = 200
const STATUS_ORDER: Record<SubagentStatus, number> = { running: 0, failed: 1, done: 2 }

/**
 * trimDismissed
 * 参数：keys 待裁剪的已清理 key 集合
 * 核心流程：超过上限时保留最新的后 200 条，保证内存与 localStorage 口径一致
 */
function trimDismissed(keys: Set<string>): Set<string> {
  if (keys.size <= MAX_DISMISSED_KEYS) return keys
  return new Set([...keys].slice(-MAX_DISMISSED_KEYS))
}

/**
 * readDismissed
 * 参数：sessionId 当前父会话 ID
 * 核心流程：读取该会话手动清理过的已完成子 agent key 集合；解析失败回落空集合
 */
function readDismissed(sessionId: string): Set<string> {
  try {
    const raw = localStorage.getItem(`${DISMISSED_KEY_PREFIX}${sessionId}`)
    if (!raw) return new Set()
    const data = JSON.parse(raw) as unknown
    if (!Array.isArray(data)) return new Set()
    return new Set(data.filter((item): item is string => typeof item === "string").slice(-MAX_DISMISSED_KEYS))
  } catch {
    return new Set()
  }
}

/**
 * persistDismissed
 * 参数：sessionId 当前父会话 ID；keys 已清理的子 agent key 集合
 * 核心流程：最多保留 200 条 key 写入 localStorage，避免长会话无限增长
 */
function persistDismissed(sessionId: string, keys: Set<string>) {
  try {
    const values = [...keys].slice(-MAX_DISMISSED_KEYS)
    localStorage.setItem(`${DISMISSED_KEY_PREFIX}${sessionId}`, JSON.stringify(values))
  } catch {
    // localStorage 不可用：只在当前页面生效
  }
}

/**
 * readCollapsed
 * 参数：无
 * 核心流程：从 localStorage 读取悬浮总览折叠态（"1" 为折叠）；读取失败默认展开
 */
function readCollapsed(): boolean {
  try {
    return localStorage.getItem(OVERVIEW_COLLAPSED_KEY) === "1"
  } catch {
    return false
  }
}

/**
 * persistCollapsed
 * 参数：collapsed 是否折叠
 * 核心流程：写入 localStorage；写入失败静默跳过
 */
function persistCollapsed(collapsed: boolean) {
  try {
    localStorage.setItem(OVERVIEW_COLLAPSED_KEY, collapsed ? "1" : "0")
  } catch {
    // localStorage 不可用：只在当前页面生效
  }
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
 * sessionDurationMs
 * 参数：session 子会话元数据
 * 核心流程：优先使用 created_at 与 updated_at 秒差，缺失或不合法返回 undefined
 */
function sessionDurationMs(session: { created_at?: number; updated_at?: number } | undefined): number | undefined {
  if (!session) return undefined
  const created = session.created_at ?? 0
  const updated = session.updated_at ?? 0
  if (created <= 0 || updated <= created) return undefined
  return (updated - created) * 1000
}

/**
 * lastAssistantModel
 * 参数：messages 子会话消息列表
 * 核心流程：从后往前找最后一条非摘要 assistant 消息的模型
 */
function lastAssistantModel(messages: SessionMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== "assistant" || message.is_summary_message) continue
    if (message.model) return message.model
  }
  return ""
}

/**
 * lastActivity
 * 参数：messages 子会话消息列表
 * 核心流程：从最新的 message 与 part 倒序查找最后一条非 todos 工具调用，拼成简短步骤文案
 */
function lastActivity(messages: SessionMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.is_summary_message) continue
    for (let j = message.parts.length - 1; j >= 0; j--) {
      const part = message.parts[j]
      if (part.type !== "tool_call") continue
      const call = (part.data ?? {}) as ToolCallPartData
      if (!call.name || call.name === "todos") continue
      return `${call.name} · ${toolSummary(call.name, call.input)}`
    }
  }
  return ""
}

/**
 * collectSubagentOverviewItems
 * 参数：messages 当前会话消息列表；store 会话页子 agent 缓存
 * 核心流程：按父消息里的 agent / agent_dispatch 调用生成总览条目 → 结合 tool_result、后台回执、
 *           lifecycle 与子会话 finish 判断运行状态 → 汇总标题、模型、耗时、用量与当前步骤
 */
function collectSubagentOverviewItems(
  messages: TimelineMessage[],
  store: SubagentStore,
): SubagentOverviewItem[] {
  const toolResults = store.toolResults()
  const reports = store.reports()
  const lifecycle = store.lifecycle()
  const childSessions = store.sessions()
  const childMessages = store.messages()
  const items: SubagentOverviewItem[] = []
  let order = 0

  for (const message of messages) {
    if (message.is_summary_message) continue
    for (const part of message.parts) {
      if (part.type !== "tool_call") continue
      const call = (part.data ?? {}) as ToolCallPartData
      if (!call.id || !isSubagentCall(call.name)) continue

      const result = toolResults.get(call.id)
      const meta = parseSubagentMeta(result?.metadata)
      const childId = meta.session_id || childSessionId(message.id, call.id)
      const label = meta.label
      const report = label ? reports.get(label) : undefined
      const lifecycleValue = label ? lifecycle.get(label) : undefined
      const isDispatch = (call.name ?? "") === "agent_dispatch" || meta.backgrounded === true
      const childMsgs = childMessages[childId] ?? []
      const settlement = subagentRunState(childMsgs)

      let running: boolean
      if (result?.is_error === true) {
        running = false
      } else if (!isDispatch) {
        running = !result
      } else if (lifecycleValue === "running") {
        running = true
      } else if (lifecycleValue === "reported") {
        running = false
      } else {
        running = !report && !settlement.settled
      }

      const failed =
        result?.is_error === true ||
        (lifecycleValue !== "running" && (report?.failed === true || settlement.failed))
      const status: SubagentStatus = running ? "running" : failed ? "failed" : "done"
      const prompt = parseSubagentPrompt(call.input)
      const childSession = childSessions[childId]
      const metaTitle = meta.title
      const sessionTitle = childSession?.title
      const title =
        (metaTitle && metaTitle !== "New Agent Session" ? metaTitle : "") ||
        (sessionTitle && sessionTitle !== "New Agent Session" ? sessionTitle : "") ||
        subagentTitle(prompt) ||
        "Sub-agent"
      const durationMs =
        meta.duration_ms && meta.duration_ms > 0 ? meta.duration_ms : sessionDurationMs(childSession)
      const inputTokens = childSession?.prompt_tokens ?? 0
      const outputTokens = childSession?.completion_tokens ?? 0
      const usageLabel =
        inputTokens > 0 || outputTokens > 0
          ? `${formatTokens(inputTokens)} in · ${formatTokens(outputTokens)} out`
          : ""
      const currentStep = running ? lastActivity(childMsgs) || "thinking…" : ""
      // 后台派发只有在父会话已有终态依据（失败结果、回执或 lifecycle reported）时才可安全释放子会话缓存；
      // 仅靠子会话 finish 判完成的条目清缓存后会回落为 running
      const forgetSafe = isDispatch
        ? result?.is_error === true || !!report || lifecycleValue === "reported"
        : result !== undefined

      items.push({
        key: `${message.id}:${call.id}`,
        messageId: message.id,
        toolCall: call,
        result,
        childId,
        title,
        status,
        model: meta.run_model || meta.model || lastAssistantModel(childMsgs),
        durationLabel: durationMs && durationMs > 0 ? formatDuration(durationMs) : "",
        usageLabel,
        currentStep,
        forgetSafe,
        order: order++,
      })
    }
  }

  items.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.order - a.order)
  return items
}

/**
 * statusLabel
 * 参数：status 子 agent 状态
 * 核心流程：映射成总览卡片使用的短文案
 */
function statusLabel(status: SubagentStatus): string {
  if (status === "running") return "Running"
  if (status === "failed") return "Failed"
  return "Done"
}

/**
 * statusColorClass
 * 参数：status 子 agent 状态
 * 核心流程：返回状态文字颜色类，和主时间线子 agent 卡片配色保持一致
 */
function statusColorClass(status: SubagentStatus): string {
  if (status === "failed") return "text-[#e5484d]"
  if (status === "done") return "text-[var(--status-connected)]"
  return "text-muted"
}

/**
 * itemMeta
 * 参数：item 总览条目
 * 核心流程：拼接模型、耗时与用量，作为次要信息与 hover 提示
 */
function itemMeta(item: SubagentOverviewItem): string {
  return [item.model, item.durationLabel, item.usageLabel].filter(Boolean).join(" · ")
}

/**
 * SubagentOverviewRow
 * 参数：item 当前条目访问器；onOpen 点击打开详情
 * 核心流程：以稳定 key 挂载单行，条目数据变化时原地更新内容；避免 SSE 刷新时整行 DOM 重建，
 *           保证展开详情的点击事件不会被刷新打断
 */
function SubagentOverviewRow(props: {
  item: Accessor<SubagentOverviewItem | undefined>
  onOpen: () => void
}) {
  const item = () => props.item()
  return (
    <Show when={item()}>
      {(current) => (
        <button
          type="button"
          class="flex w-full items-start gap-2 rounded-[7px] px-2 py-1.5 text-left transition-colors hover:bg-raised/70"
          title={itemMeta(current())}
          aria-label={`Open sub-agent ${current().title}`}
          onClick={props.onOpen}
        >
          <span
            class="mt-0.5 flex size-3.5 shrink-0 items-center justify-center"
            classList={{
              "text-[#e5484d]": current().status === "failed",
              "text-accent": current().status === "running",
              "text-[var(--status-connected)]": current().status === "done",
            }}
          >
            <Show
              when={current().status === "running"}
              fallback={toolIcon(current().toolCall.name ?? "agent")}
            >
              <span class="size-1.5 animate-pulse rounded-full bg-accent" />
            </Show>
          </span>
          <span class="min-w-0 flex-1">
            <span class="flex min-w-0 items-center gap-1.5">
              <span class="min-w-0 flex-1 truncate text-[12px] text-text">{current().title}</span>
              <span class={`shrink-0 text-[10px] ${statusColorClass(current().status)}`}>
                {statusLabel(current().status)}
              </span>
            </span>
            <span class="mt-0.5 flex min-w-0 items-center gap-1.5 text-[10px] text-faint">
              <Show
                when={current().currentStep}
                fallback={<span class="min-w-0 flex-1 truncate">{itemMeta(current())}</span>}
              >
                <span class="min-w-0 flex-1 truncate font-mono">{current().currentStep}</span>
              </Show>
              <Show when={current().currentStep && current().durationLabel}>
                <span class="shrink-0 tabular-nums">{current().durationLabel}</span>
              </Show>
            </span>
          </span>
        </button>
      )}
    </Show>
  )
}

/**
 * SubagentOverviewDock
 * 参数：messages 当前会话消息访问器；store 子 agent 缓存
 * 核心流程：有子 agent 时渲染会话内容区右上角悬浮总览；仅对运行中的子 agent 自动确保子会话已加载 →
 *           列表实时显示状态 → 点击条目打开右侧详情抽屉并复用 SubagentCard 展示执行过程
 */
export default function SubagentOverviewDock(props: {
  sessionId: string
  messages: Accessor<TimelineMessage[]>
  store: SubagentStore
}) {
  const [collapsed, setCollapsed] = createSignal(readCollapsed())
  const [selectedKey, setSelectedKey] = createSignal<string>()
  const [detailView, setDetailView] = createSignal<"summary" | "transcript">("summary")
  const [dismissed, setDismissed] = createSignal<Set<string>>(readDismissed(props.sessionId))

  const items = createMemo(() => collectSubagentOverviewItems(props.messages(), props.store))
  // 行节点按稳定 key 复用：仅更新变化的条目，避免子会话流式事件导致整张卡片重建
  const itemsByKey = createMemo(() => new Map(items().map((item) => [item.key, item])))
  const visibleItems = createMemo(() => {
    const dismissedKeys = dismissed()
    const running = items().filter((item) => item.status === "running")
    const finished = items()
      .filter((item) => item.status !== "running" && !dismissedKeys.has(item.key))
      .sort((a, b) => b.order - a.order)
    return [...running, ...finished.slice(0, RECENT_FINISHED_LIMIT)]
  })
  const visibleKeys = createMemo(() => visibleItems().map((item) => item.key))
  const clearableFinished = createMemo(() => {
    const dismissedKeys = dismissed()
    return items().filter((item) => item.status !== "running" && !dismissedKeys.has(item.key))
  })
  const selected = createMemo(() => {
    const key = selectedKey()
    if (!key) return undefined
    return itemsByKey().get(key)
  })
  const selectedChildMessages = createMemo(() => {
    const childId = selected()?.childId
    if (!childId) return []
    return props.store.messages()[childId] ?? []
  })
  const selectedChildLoading = createMemo(() => {
    const childId = selected()?.childId
    return childId ? props.store.loading()[childId] === true : false
  })
  const selectedChildError = createMemo(() => {
    const childId = selected()?.childId
    return childId ? props.store.errors()[childId] : undefined
  })

  const runningCount = createMemo(() => visibleItems().filter((item) => item.status === "running").length)
  const failedCount = createMemo(() => visibleItems().filter((item) => item.status === "failed").length)
  const doneCount = createMemo(() => visibleItems().filter((item) => item.status === "done").length)

  // 切换父会话时重新读取该会话的清理记录，并关闭旧的详情抽屉
  createEffect(
    on(
      () => props.sessionId,
      (sessionId) => {
        setDismissed(readDismissed(sessionId))
        setSelectedKey(undefined)
        setDetailView("summary")
      },
      { defer: true },
    ),
  )

  /**
   * toggleCollapsed
   * 参数：无
   * 核心流程：翻转折叠态并持久化到 localStorage
   */
  function toggleCollapsed() {
    const next = !collapsed()
    setCollapsed(next)
    persistCollapsed(next)
  }

  /**
   * closeDetail
   * 参数：无
   * 核心流程：清空当前选中的子 agent key，关闭详情抽屉
   */
  function closeDetail() {
    setSelectedKey(undefined)
  }

  /**
   * openDetail
   * 参数：key 子 agent 总览条目 key
   * 核心流程：拉起详情抽屉、默认回到摘要视图并确保子会话已开始加载
   */
  function openDetail(key: string) {
    const item = itemsByKey().get(key)
    if (item?.childId) props.store.ensure(item.childId)
    setDetailView("summary")
    setSelectedKey(key)
  }

  /**
   * clearFinished
   * 参数：无
   * 核心流程：把所有已完成/失败子 agent 记为已清理并持久化 → 释放其前端子会话缓存；
   *           仅影响总览展示与页面内存，不删除服务端历史
   */
  function clearFinished() {
    const finished = clearableFinished()
    if (finished.length === 0) return
    const next = trimDismissed(new Set([...dismissed(), ...finished.map((item) => item.key)]))
    setDismissed(next)
    persistDismissed(props.sessionId, next)
    for (const item of finished) {
      if (item.forgetSafe && item.childId) props.store.forget(item.childId)
    }
    if (selectedKey() && finished.some((item) => item.key === selectedKey())) closeDetail()
  }

  // 运行中的子 agent 需要懒加载子会话，实时刷新当前步骤与耗时；历史已完成条目由详情抽屉按需加载
  createEffect(() => {
    for (const item of items()) {
      if (item.status === "running" && item.childId) props.store.ensure(item.childId)
    }
  })

  // 已清理的子 agent 若因 agent_send 重新唤醒，自动从清理集合移除并重新展示
  createEffect(() => {
    const dismissedKeys = dismissed()
    const resumed = items().filter((item) => item.status === "running" && dismissedKeys.has(item.key))
    if (resumed.length === 0) return
    const next = trimDismissed(new Set(dismissedKeys))
    for (const item of resumed) next.delete(item.key)
    setDismissed(next)
    persistDismissed(props.sessionId, next)
  })

  // 详情抽屉打开时支持 Esc 关闭
  onMount(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !selectedKey() || !selected()) return
      event.preventDefault()
      closeDetail()
    }
    document.addEventListener("keydown", onKey)
    onCleanup(() => document.removeEventListener("keydown", onKey))
  })

  return (
    <SubagentProvider store={props.store}>
      <>
        <Show when={visibleItems().length > 0}>
          <div
            class="absolute top-14 right-3 z-20 w-[300px] max-w-[calc(100%-1.5rem)] overflow-hidden rounded-[10px] border border-edge bg-base/95 shadow-xl backdrop-blur"
            role="region"
            aria-label="Sub-agent overview"
          >
            <button
              type="button"
              class="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-raised/60"
              aria-expanded={!collapsed()}
              onClick={toggleCollapsed}
            >
              <span class="shrink-0 text-accent">{toolIcon("agent")}</span>
              <span class="shrink-0 text-[12px] font-medium text-text">Sub-agents</span>
              <span class="ml-auto flex min-w-0 items-center gap-1.5 text-[10px]">
                <Show when={runningCount() > 0}>
                  <span class="flex items-center gap-1 text-muted">
                    <span class="size-1.5 animate-pulse rounded-full bg-accent" />
                    {runningCount()} running
                  </span>
                </Show>
                <Show when={failedCount() > 0}>
                  <span class="text-[#e5484d]">{failedCount()} failed</span>
                </Show>
                <Show when={doneCount() > 0}>
                  <span class="text-[var(--status-connected)]">{doneCount()} done</span>
                </Show>
                <svg
                  viewBox="0 0 16 16"
                  class="size-3 shrink-0 text-faint transition-transform"
                  classList={{ "rotate-180": !collapsed() }}
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.6"
                >
                  <path d="m4 6 4 4 4-4" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </span>
            </button>

            <Show when={!collapsed()}>
              <div class="border-t border-edge">
                <div class="max-h-[min(42vh,300px)] overflow-y-auto p-1.5">
                  <For each={visibleKeys()}>
                    {(key) => (
                      <SubagentOverviewRow
                        item={() => itemsByKey().get(key)}
                        onOpen={() => openDetail(key)}
                      />
                    )}
                  </For>
                </div>
                <Show when={clearableFinished().length > 0}>
                  <div class="flex items-center justify-between gap-2 border-t border-edge/70 px-3 py-1.5 text-[10px] text-faint">
                    <span>已结束 {clearableFinished().length} 个</span>
                    <button
                      type="button"
                      title="仅从总览隐藏并释放前端缓存，不删除服务端记录"
                      class="rounded-[5px] border border-edge px-1.5 py-0.5 text-[10px] text-muted transition-colors hover:bg-raised hover:text-text"
                      onClick={clearFinished}
                    >
                      清理已结束
                    </button>
                  </div>
                </Show>
              </div>
            </Show>
          </div>
        </Show>

        <Show when={selected()}>
          {(item) => (
            <div
              class="fixed inset-0 z-50 flex justify-end bg-black/40"
              onClick={(event) => {
                if (event.currentTarget === event.target) closeDetail()
              }}
            >
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Sub-agent details"
                class="flex h-full w-full max-w-[560px] flex-col overflow-hidden border-l border-edge bg-base shadow-2xl"
              >
                <div class="flex shrink-0 items-center gap-2 border-b border-edge px-4 py-3">
                  <span class="shrink-0 text-accent">{toolIcon("agent")}</span>
                  <div class="min-w-0 flex-1">
                    <div class="truncate text-[13px] font-medium text-text">{item().title}</div>
                    <div class="truncate text-[11px] text-faint">
                      Sub-agent · {statusLabel(item().status)}
                      <Show when={itemMeta(item())}> · {itemMeta(item())}</Show>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label="Close sub-agent details"
                    class="flex size-7 shrink-0 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-raised hover:text-text"
                    onClick={closeDetail}
                  >
                    <svg viewBox="0 0 16 16" class="size-4" fill="none" stroke="currentColor" stroke-width="1.6">
                      <path d="m4 4 8 8M12 4l-8 8" stroke-linecap="round" />
                    </svg>
                  </button>
                </div>
                <div class="flex shrink-0 items-center justify-between gap-2 border-b border-edge px-4 py-2">
                  <div class="flex items-center gap-1 rounded-[6px] border border-edge bg-raised/40 p-0.5 text-[11px]">
                    <button
                      type="button"
                      class="rounded-[4px] px-2 py-0.5 transition-colors"
                      classList={{
                        "bg-raised text-text": detailView() === "summary",
                        "text-faint hover:text-text": detailView() !== "summary",
                      }}
                      onClick={() => setDetailView("summary")}
                    >
                      摘要
                    </button>
                    <button
                      type="button"
                      class="rounded-[4px] px-2 py-0.5 transition-colors"
                      classList={{
                        "bg-raised text-text": detailView() === "transcript",
                        "text-faint hover:text-text": detailView() !== "transcript",
                      }}
                      onClick={() => {
                        if (item().childId) props.store.ensure(item().childId)
                        setDetailView("transcript")
                      }}
                    >
                      完整对话
                    </button>
                  </div>
                  <Show when={detailView() === "transcript" && selectedChildMessages().length > 0}>
                    <span class="text-[10px] text-faint">{selectedChildMessages().length} 条消息</span>
                  </Show>
                </div>
                <div class="min-h-0 flex-1 overflow-y-auto p-3">
                  <Show
                    when={detailView() === "summary"}
                    fallback={
                      <div class="flex flex-col gap-3">
                        <Show when={selectedChildError()}>
                          <div class="text-[11px] leading-4 text-[#e5484d]">{selectedChildError()}</div>
                        </Show>
                        <Show when={selectedChildLoading() && selectedChildMessages().length === 0}>
                          <div class="text-[11px] leading-4 text-faint">Loading sub-agent conversation…</div>
                        </Show>
                        <Show
                          when={
                            !selectedChildLoading() &&
                            !selectedChildError() &&
                            selectedChildMessages().length === 0
                          }
                        >
                          <div class="text-[11px] leading-4 text-faint">
                            {item().status === "running" ? "Waiting for sub-agent…" : "No messages"}
                          </div>
                        </Show>
                        <For each={selectedChildMessages()}>
                          {(message) => (
                            <div class="min-w-0">
                              <MessageItem message={message} />
                            </div>
                          )}
                        </For>
                      </div>
                    }
                  >
                    <SubagentCard
                      messageId={item().messageId}
                      toolCall={item().toolCall}
                      result={item().result}
                      open={true}
                      embedded={true}
                    />
                  </Show>
                </div>
              </div>
            </div>
          )}
        </Show>
      </>
    </SubagentProvider>
  )
}
