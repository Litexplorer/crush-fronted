/**
 * overview.tsx
 * 参数：无（独立路由 /overview）
 * 核心流程：总览页 ——
 *           拉取 GET /v1/overview（汇总卡片 + workspace 列表 + 最久未活跃 session）
 *           → 点击 workspace 懒加载并缓存其 session 列表（每次刷新清缓存）
 *           → 行内二次确认删除 session，成功后刷新 overview 并重拉已展开 workspace 的 session
 *           → 最久未活跃列表支持多选/一键选最早 N 个，并批量删除所选会话
 *           → 可打开「清理早期轮次」弹窗：查看会话各轮对话并删除最早的 N 轮（保留至少一轮）
 */
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import {
  deleteOverviewSession,
  deleteOverviewTurns,
  getOverview,
  listOverviewSessions,
  listOverviewTurns,
  type Overview,
  type OverviewSession,
  type OverviewTurns,
  type OverviewWorkspace,
} from "../lib/overview"
import { formatTokens } from "../lib/usage"
import type { ApiError } from "../lib/http"

type LoadState = "loading" | "ready" | "error"

/** 最久未活跃 session 展示上限（与后端默认 oldest_limit 一致） */
const OLDEST_LIMIT = 30

/** 取路径最后一段作为展示名；空段过滤保证尾斜杠不出错 */
function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path
}

/** 从抛出的错误对象中安全取 message */
function errorMessage(err: unknown): string {
  const e = err as ApiError
  return e?.message ?? "Unknown error"
}

/**
 * formatBytes
 * 参数：bytes 字节数
 * 核心流程：1024 进制转 B/KB/MB/GB/TB，小于 100 保留一位小数
 */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  const units = ["B", "KB", "MB", "GB", "TB"]
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index++
  }
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

/**
 * formatCost
 * 参数：cost 美元金额
 * 核心流程：0 显示 $0.00；小额（< 0.01）保留四位避免显示成 0.00；其余保留两位
 */
function formatCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00"
  if (cost < 0.01) return `$${cost.toFixed(4)}`
  return `$${cost.toFixed(2)}`
}

/**
 * formatTime
 * 参数：seconds Unix 秒时间戳（可缺失）
 * 核心流程：转为本地时间 YYYY-MM-DD HH:mm；缺失或非正值显示占位符
 */
function formatTime(seconds?: number): string {
  if (!seconds || seconds <= 0) return "—"
  const date = new Date(seconds * 1000)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 取 session 短 id 用于行内展示（完整 id 放 title） */
function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id
}

/** session 唯一键：不同 workspace 下可能有相同 session id */
function sessionKey(session: OverviewSession): string {
  return `${session.path}\u0000${session.id}`
}

/** workspace 最近活跃时间：last_active 与 last_accessed 取较大值 */
function lastActiveOf(ws: OverviewWorkspace): number | undefined {
  const value = Math.max(ws.last_active ?? 0, ws.last_accessed ?? 0)
  return value > 0 ? value : undefined
}

/** 汇总卡片：小标题 + 主数值 + 可选说明 */
function SummaryCard(props: { label: string; value: string; hint?: string; title?: string }) {
  return (
    <div class="flex min-w-0 flex-col gap-1 rounded-[8px] border border-edge bg-deep px-3 py-2.5">
      <span class="text-[11px] text-faint">{props.label}</span>
      <span class="truncate text-[16px] font-semibold text-text" title={props.title ?? props.value}>
        {props.value}
      </span>
      <Show when={props.hint}>
        <span class="text-[10px] text-faint">{props.hint}</span>
      </Show>
    </div>
  )
}

/**
 * SessionRow
 * 参数：scope 确认态作用域（workspace 展开 / 最久未活跃）；session 数据；
 *       showWorkspace 是否展示所属 workspace 路径；confirmKey/deletingKey 共享状态访问器；
 *       selectable/selected/onToggleSelect 多选批量删除状态；busy 批量删除中禁用操作；
 *       onRequestDelete/onCancel/onConfirm 删除二次确认回调
 * 核心流程：展示 session 标题、短 id、消息数、tokens、费用、创建/更新时间；
 *           可选复选框用于批量选择；删除按钮点击后行内切换为「确认删除 / 取消」，pending 期间按钮禁用
 */
function SessionRow(props: {
  scope: string
  session: OverviewSession
  showWorkspace?: boolean
  confirmKey: () => string
  deletingKey: () => string
  selectable?: boolean
  selected?: boolean
  onToggleSelect?: () => void
  busy?: boolean
  onRequestDelete: (scope: string, path: string, id: string) => void
  onCancel: () => void
  onConfirm: (scope: string, path: string, id: string) => void
  onCleanupEarly: (session: OverviewSession) => void
}) {
  const confirmId = () => `${props.scope}:${props.session.path}:${props.session.id}`
  const pendingId = () => `${props.session.path}::${props.session.id}`
  const confirming = () => props.confirmKey() === confirmId()
  const deleting = () => props.deletingKey() === pendingId()
  const busy = () => Boolean(props.busy) || deleting()

  return (
    <div class="flex flex-wrap items-start gap-x-3 gap-y-1.5 py-2 first:pt-0 last:pb-0">
      <Show when={props.selectable}>
        <input
          type="checkbox"
          class="mt-0.5 size-3.5 shrink-0 accent-[var(--accent)] disabled:opacity-40"
          checked={Boolean(props.selected)}
          disabled={props.busy}
          aria-label={`选择会话 ${props.session.title || props.session.id}`}
          onChange={() => props.onToggleSelect?.()}
        />
      </Show>
      <div class="flex min-w-0 flex-1 flex-col gap-0.5">
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">
          <span class="min-w-0 truncate text-[12px] font-medium text-text">
            {props.session.title || "Untitled"}
          </span>
          <span class="shrink-0 font-mono text-[10px] text-faint" title={props.session.id}>
            {shortId(props.session.id)}
          </span>
        </div>
        <Show when={props.showWorkspace}>
          <span class="truncate text-[11px] text-faint" title={props.session.path}>
            {props.session.path}
          </span>
        </Show>
        <div class="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-muted">
          <span>
            <span class="text-faint">消息</span> {props.session.message_count}
          </span>
          <span title={`${props.session.total_tokens} tokens`}>
            <span class="text-faint">Tokens</span> {formatTokens(props.session.total_tokens)}
          </span>
          <span>
            <span class="text-faint">费用</span> {formatCost(props.session.cost)}
          </span>
          <span>
            <span class="text-faint">创建</span> {formatTime(props.session.created_at)}
          </span>
          <span>
            <span class="text-faint">更新</span> {formatTime(props.session.updated_at)}
          </span>
        </div>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        <Show when={props.session.message_count > 0}>
          <button
            type="button"
            title="清理该会话最早的对话轮次"
            disabled={busy()}
            class="rounded-[5px] border border-edge px-2 py-0.5 text-[11px] text-muted transition-colors hover:border-edge-strong hover:bg-raised hover:text-text disabled:opacity-40"
            onClick={() => props.onCleanupEarly(props.session)}
          >
            清理早期
          </button>
        </Show>
        <Show
          when={confirming()}
          fallback={
            <button
              type="button"
              disabled={busy()}
              class="rounded-[5px] border border-edge px-2 py-0.5 text-[11px] text-muted transition-colors hover:border-[#e5484d]/60 hover:text-[#e5484d] disabled:opacity-40"
              onClick={() => props.onRequestDelete(props.scope, props.session.path, props.session.id)}
            >
              删除
            </button>
          }
        >
          <button
            type="button"
            disabled={busy()}
            class="rounded-[5px] border border-[#e5484d]/60 bg-[#e5484d]/10 px-2 py-0.5 text-[11px] text-[#e5484d] transition-colors hover:bg-[#e5484d]/20 disabled:opacity-40"
            onClick={() => props.onConfirm(props.scope, props.session.path, props.session.id)}
          >
            {deleting() ? "删除中…" : "确认删除"}
          </button>
          <button
            type="button"
            disabled={busy()}
            class="rounded-[5px] border border-edge px-2 py-0.5 text-[11px] text-muted transition-colors hover:bg-raised disabled:opacity-40"
            onClick={() => props.onCancel()}
          >
            取消
          </button>
        </Show>
      </div>
    </div>
  )
}

export default function OverviewPage() {
  const [overview, setOverview] = createSignal<Overview | null>(null)
  const [state, setState] = createSignal<LoadState>("loading")
  const [error, setError] = createSignal("")
  const [refreshing, setRefreshing] = createSignal(false)
  const [toast, setToast] = createSignal("")

  // workspace 展开状态与按 path 缓存的 session 列表
  const [expandedPaths, setExpandedPaths] = createSignal<Record<string, boolean>>({})
  const [sessionsByPath, setSessionsByPath] = createSignal<Record<string, OverviewSession[]>>({})
  const [sessionLoading, setSessionLoading] = createSignal<Record<string, boolean>>({})
  const [sessionErrors, setSessionErrors] = createSignal<Record<string, string>>({})

  // 行内二次确认与删除 pending：confirmKey 带作用域，deletingKey 按 path+id 共享
  const [confirmKey, setConfirmKey] = createSignal("")
  const [deletingKey, setDeletingKey] = createSignal("")

  // 最久未活跃列表多选与批量删除：selectedKeys 存 path+id 唯一键
  const [selectedKeys, setSelectedKeys] = createSignal<string[]>([])
  const [bulkConfirming, setBulkConfirming] = createSignal(false)
  const [bulkDeleting, setBulkDeleting] = createSignal(false)

  // 清理早期轮次弹窗：目标 session、其轮次列表、待删除轮次数与提交态
  const [cleanupTarget, setCleanupTarget] = createSignal<OverviewSession>()
  const [cleanupTurns, setCleanupTurns] = createSignal<OverviewTurns>()
  const [cleanupLoading, setCleanupLoading] = createSignal(false)
  const [cleanupError, setCleanupError] = createSignal("")
  const [cleanupCount, setCleanupCount] = createSignal(1)
  const [cleanupPending, setCleanupPending] = createSignal(false)
  let cleanupReqSeq = 0

  let toastTimer: ReturnType<typeof setTimeout> | undefined
  let overviewSeq = 0
  // 每次刷新自增：丢弃刷新前发出的旧 session 请求结果
  let sessionEpoch = 0
  const sessionReqSeq: Record<string, number> = {}

  /**
   * showToast
   * 参数：msg 提示文案
   * 核心流程：写入顶部提示条并在 4s 后自动清除（重置计时器避免叠写）
   */
  function showToast(msg: string) {
    setToast(msg)
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => setToast(""), 4000)
  }

  onCleanup(() => clearTimeout(toastTimer))

  /**
   * openCleanup
   * 参数：session 要清理早期轮次的会话
   * 核心流程：打开弹窗并拉取该会话轮次列表；失败在弹窗内提示可重试
   */
  async function openCleanup(session: OverviewSession) {
    const seq = ++cleanupReqSeq
    setCleanupTarget(session)
    setCleanupTurns(undefined)
    setCleanupError("")
    setCleanupCount(1)
    setCleanupPending(false)
    setCleanupLoading(true)
    try {
      const data = await listOverviewTurns(session.path, session.id)
      if (seq !== cleanupReqSeq) return
      setCleanupTurns(data)
    } catch (err) {
      if (seq !== cleanupReqSeq) return
      setCleanupError(errorMessage(err))
    } finally {
      if (seq === cleanupReqSeq) setCleanupLoading(false)
    }
  }

  /**
   * closeCleanup
   * 参数：无
   * 核心流程：提交中不关闭；否则关闭弹窗并作废在途轮次请求
   */
  function closeCleanup() {
    if (cleanupPending()) return
    cleanupReqSeq++
    setCleanupTarget(undefined)
    setCleanupTurns(undefined)
    setCleanupError("")
    setCleanupLoading(false)
  }

  /** 最多可删除的轮次数：至少保留最后一轮 */
  const maxCleanupCount = () => Math.max(1, (cleanupTurns()?.turn_count ?? 1) - 1)

  /**
   * updateCleanupCount
   * 参数：raw 输入框原始值
   * 核心流程：解析整数并钳制在 1..maxCleanupCount，避免越界提交
   */
  function updateCleanupCount(raw: string) {
    const value = Number(raw)
    if (!Number.isFinite(value)) return
    setCleanupCount(Math.max(1, Math.min(maxCleanupCount(), Math.floor(value))))
  }

  /**
   * confirmCleanup
   * 参数：无
   * 核心流程：DELETE 最早 N 轮 → 成功后关闭弹窗并刷新 overview；失败保留弹窗并在内部提示
   */
  async function confirmCleanup() {
    const target = cleanupTarget()
    const turns = cleanupTurns()
    if (!target || !turns || cleanupPending()) return
    const count = Math.max(1, Math.min(maxCleanupCount(), cleanupCount()))
    if (turns.turn_count < 2) return
    setCleanupPending(true)
    setCleanupError("")
    try {
      await deleteOverviewTurns(target.path, target.id, count)
      setCleanupPending(false)
      cleanupReqSeq++
      setCleanupTarget(undefined)
      setCleanupTurns(undefined)
      await loadOverview()
    } catch (err) {
      setCleanupError(errorMessage(err))
      setCleanupPending(false)
    }
  }

  /**
   * loadSessions
   * 参数：path 要加载 session 列表的 workspace 路径
   * 核心流程：按 updated_at 升序拉取并写入缓存；期间标记 loading / error；
   *           刷新或重复请求时丢弃过期响应
   */
  async function loadSessions(path: string) {
    const epoch = sessionEpoch
    const seq = (sessionReqSeq[path] ?? 0) + 1
    sessionReqSeq[path] = seq
    setSessionLoading((prev) => ({ ...prev, [path]: true }))
    setSessionErrors((prev) => {
      const next = { ...prev }
      delete next[path]
      return next
    })
    try {
      const list = await listOverviewSessions(path)
      if (epoch !== sessionEpoch || sessionReqSeq[path] !== seq) return
      const sorted = [...list].sort((a, b) => a.updated_at - b.updated_at)
      setSessionsByPath((prev) => ({ ...prev, [path]: sorted }))
    } catch (err) {
      if (epoch !== sessionEpoch || sessionReqSeq[path] !== seq) return
      setSessionErrors((prev) => ({ ...prev, [path]: errorMessage(err) }))
    } finally {
      if (epoch === sessionEpoch && sessionReqSeq[path] === seq) {
        setSessionLoading((prev) => ({ ...prev, [path]: false }))
      }
    }
  }

  /**
   * loadOverview
   * 参数：无
   * 核心流程：拉取 overview → 成功清空 session 缓存并重拉所有已展开 workspace 的 sessions；
   *           首次失败进入错误态（顶部错误条 + Retry），已有数据时刷新失败只弹 toast
   */
  async function loadOverview() {
    const seq = ++overviewSeq
    setRefreshing(true)
    if (!overview()) setState("loading")
    try {
      const data = await getOverview(OLDEST_LIMIT)
      if (seq !== overviewSeq) return
      setOverview(data)
      setError("")
      setState("ready")
      // 刷新成功：让旧 session 请求失效并清空缓存，再重拉已展开 workspace
      sessionEpoch++
      setSessionsByPath({})
      setSessionErrors({})
      setSessionLoading({})
      setConfirmKey("")
      setSelectedKeys([])
      setBulkConfirming(false)
      const openPaths = Object.keys(expandedPaths()).filter((path) => expandedPaths()[path])
      for (const path of openPaths) void loadSessions(path)
    } catch (err) {
      if (seq !== overviewSeq) return
      const msg = errorMessage(err)
      if (overview()) {
        showToast(`刷新总览失败：${msg}`)
      } else {
        setError(msg)
        setState("error")
      }
    } finally {
      if (seq === overviewSeq) setRefreshing(false)
    }
  }

  onMount(() => {
    // 首次进入：加载总览统计
    void loadOverview()
    // 清理早期轮次弹窗打开时支持 Esc 关闭（提交中不响应）
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && cleanupTarget()) closeCleanup()
    }
    document.addEventListener("keydown", onKey)
    onCleanup(() => document.removeEventListener("keydown", onKey))
  })

  /**
   * toggleExpand
   * 参数：path workspace 路径
   * 核心流程：收起已展开项；展开时若缓存未命中则懒加载该 workspace 的 session 列表
   */
  function toggleExpand(path: string) {
    if (expandedPaths()[path]) {
      setExpandedPaths((prev) => {
        const next = { ...prev }
        delete next[path]
        return next
      })
      return
    }
    setExpandedPaths((prev) => ({ ...prev, [path]: true }))
    if (sessionsByPath()[path] === undefined && !sessionLoading()[path]) {
      void loadSessions(path)
    }
  }

  /**
   * confirmDelete
   * 参数：path session 所属 workspace；sessionId 要删除的 session ID
   * 核心流程：DELETE 该 session → 成功后清确认态并刷新 overview（附带重拉已展开 workspace）；
   *           失败清确认态并用顶部 toast 提示，pending 期间禁用重复操作
   */
  async function confirmDelete(path: string, sessionId: string) {
    if (deletingKey()) return
    setDeletingKey(`${path}::${sessionId}`)
    try {
      await deleteOverviewSession(path, sessionId)
      setConfirmKey("")
      // 刷新 overview 时会同时清缓存并重拉所有已展开 workspace 的 sessions
      await loadOverview()
    } catch (err) {
      setConfirmKey("")
      showToast(`删除失败：${errorMessage(err)}`)
    } finally {
      setDeletingKey("")
    }
  }

  /** 最久未活跃 session：按 updated_at 升序取前 30 条 */
  const oldestSessions = createMemo(() => {
    const data = overview()
    if (!data) return []
    return [...data.oldest_sessions].sort((a, b) => a.updated_at - b.updated_at).slice(0, OLDEST_LIMIT)
  })

  /** selectedOldestSessions：当前仍存在于最旧列表中的已选会话，按从旧到新顺序 */
  const selectedOldestSessions = createMemo(() => {
    const keys = new Set(selectedKeys())
    return oldestSessions().filter((session) => keys.has(sessionKey(session)))
  })

  const selectedCount = () => selectedOldestSessions().length

  /**
   * toggleSelect
   * 参数：session 被点击的行会话
   * 核心流程：已选则移除、未选则追加；选择变化后退出批量删除确认态
   */
  function toggleSelect(session: OverviewSession) {
    const key = sessionKey(session)
    setSelectedKeys((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]))
    setBulkConfirming(false)
  }

  /**
   * selectOldest
   * 参数：count 要选择的最早会话数量
   * 核心流程：按 updated_at 升序截取前 count 个并替换当前选择
   */
  function selectOldest(count: number) {
    setSelectedKeys(oldestSessions().slice(0, Math.max(0, count)).map(sessionKey))
    setBulkConfirming(false)
  }

  /** selectAllOldest：选择当前最旧列表全部会话 */
  function selectAllOldest() {
    setSelectedKeys(oldestSessions().map(sessionKey))
    setBulkConfirming(false)
  }

  /** clearSelection：清空已选会话并退出批量删除确认态 */
  function clearSelection() {
    setSelectedKeys([])
    setBulkConfirming(false)
  }

  /**
   * confirmBulkDelete
   * 参数：无
   * 核心流程：按从旧到新顺序逐个 DELETE 已选会话 → 统计成功/失败数量 → 刷新 overview 并提示结果
   */
  async function confirmBulkDelete() {
    if (bulkDeleting()) return
    const targets = selectedOldestSessions()
    if (targets.length === 0) {
      setBulkConfirming(false)
      return
    }
    setBulkDeleting(true)
    setConfirmKey("")
    let deleted = 0
    const failures: string[] = []
    for (const session of targets) {
      try {
        await deleteOverviewSession(session.path, session.id)
        deleted++
      } catch (err) {
        failures.push(`${session.title || shortId(session.id)}：${errorMessage(err)}`)
      }
    }
    setBulkDeleting(false)
    setBulkConfirming(false)
    setSelectedKeys([])
    if (failures.length > 0) {
      showToast(
        `已删除 ${deleted} 个会话，${failures.length} 个失败：${failures.slice(0, 3).join("；")}${failures.length > 3 ? "…" : ""}`,
      )
    } else {
      showToast(`已删除 ${deleted} 个会话`)
    }
    await loadOverview()
  }

  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* 滚动放在内层卡片上：外层撑满视口高度，内层 overflow-y-auto 承接超长内容 */}
      <div class="m-2 flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto rounded-[10px] bg-base">
        <div class="mx-auto flex w-full max-w-[1080px] flex-1 flex-col gap-5 px-4 py-5 lg:px-6 lg:py-7">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex min-w-0 flex-col gap-0.5">
              <h1 class="text-[16px] font-semibold text-text">总览</h1>
              <Show when={overview()}>
                {(data) => (
                  <span class="text-[11px] text-faint">采样时间 {formatTime(data().sampled_at)}</span>
                )}
              </Show>
            </div>
            <button
              type="button"
              aria-label="刷新总览"
              title="刷新"
              disabled={refreshing() || state() === "loading"}
              class="flex h-8 shrink-0 items-center gap-1.5 rounded-[6px] border border-edge px-2.5 text-[12px] text-muted transition-colors hover:bg-raised hover:text-text disabled:opacity-50"
              onClick={() => void loadOverview()}
            >
              <svg
                viewBox="0 0 16 16"
                class="size-3.5"
                classList={{ "animate-spin": refreshing() }}
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
              >
                <path d="M12.5 6.5A5 5 0 1 0 13 9" stroke-linecap="round" />
                <path d="M12.5 3v3.5H9" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
              <span>{refreshing() ? "刷新中…" : "刷新"}</span>
            </button>
          </div>

          <Show when={toast()}>
            <div
              role="alert"
              class="break-words rounded-[8px] border border-[#e5484d]/40 bg-[#e5484d]/10 px-3 py-2 text-[12px] text-[#e5484d]"
            >
              {toast()}
            </div>
          </Show>

          <Show when={state() === "error" && error()}>
            <div class="flex flex-wrap items-center gap-2 rounded-[8px] border border-[#e5484d]/40 bg-[#e5484d]/10 px-3 py-2 text-[12px] text-[#e5484d]">
              <span class="min-w-0 flex-1 break-words">加载总览失败：{error()}</span>
              <button
                type="button"
                class="shrink-0 rounded-[5px] border border-[#e5484d]/60 px-2 py-0.5 text-[11px] transition-colors hover:bg-[#e5484d]/20"
                onClick={() => void loadOverview()}
              >
                Retry
              </button>
            </div>
          </Show>

          <Show when={state() === "loading" && !overview()}>
            <div class="py-10 text-center text-[12px] text-faint">加载中…</div>
          </Show>

          <Show when={overview()}>
            {(data) => (
              <>
                {/* 汇总卡片区：移动端两列，宽屏一行六列 */}
                <section class="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
                  <SummaryCard
                    label="Workspace"
                    value={`${data().totals.live_workspaces} / ${data().totals.workspaces}`}
                    hint="存活 / 总数"
                  />
                  <SummaryCard label="Session" value={data().totals.sessions.toLocaleString()} />
                  <SummaryCard label="消息" value={data().totals.messages.toLocaleString()} />
                  <SummaryCard
                    label="总 Tokens"
                    value={formatTokens(data().totals.total_tokens)}
                    title={`${data().totals.total_tokens} tokens`}
                  />
                  <SummaryCard label="总费用" value={formatCost(data().totals.cost)} />
                  <SummaryCard
                    label="占用空间"
                    value={formatBytes(data().totals.size_bytes)}
                    title={`${data().totals.size_bytes} bytes`}
                  />
                </section>

                {/* Workspace 列表：点击行展开该 workspace 的 session 列表 */}
                <section class="flex flex-col gap-2">
                  <div class="flex flex-wrap items-baseline justify-between gap-2">
                    <span class="text-[13px] font-medium text-text">Workspace</span>
                    <span class="text-[11px] text-faint">{data().workspaces.length} 个</span>
                  </div>
                  <Show
                    when={data().workspaces.length > 0}
                    fallback={
                      <div class="rounded-[8px] border border-edge bg-deep px-3 py-4 text-[12px] text-faint">
                        尚无 workspace
                      </div>
                    }
                  >
                    <div class="flex flex-col gap-2">
                      <For each={data().workspaces}>
                        {(ws) => (
                          <div class="rounded-[8px] border border-edge bg-deep">
                            <button
                              type="button"
                              aria-expanded={Boolean(expandedPaths()[ws.path])}
                              class="flex w-full items-start gap-2 px-3 py-2.5 text-left transition-colors hover:bg-raised/50"
                              onClick={() => toggleExpand(ws.path)}
                            >
                              <div class="flex min-w-0 flex-1 flex-col gap-1.5">
                                <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                                  <span class="min-w-0 truncate text-[13px] font-semibold text-text">
                                    {basename(ws.path)}
                                  </span>
                                  <span
                                    class="shrink-0 rounded-[4px] px-1.5 py-0.5 text-[10px]"
                                    classList={{
                                      "bg-[var(--status-connected)]/15 text-[var(--status-connected)]":
                                        ws.live,
                                      "bg-raised text-faint": !ws.live,
                                    }}
                                  >
                                    {ws.live ? "存活" : "离线"}
                                  </span>
                                  <Show when={(ws.paths?.length ?? 0) > 1}>
                                    <span
                                      class="shrink-0 rounded-[4px] border border-edge px-1.5 py-0.5 text-[10px] text-muted"
                                      title={(ws.paths ?? []).join("\n")}
                                    >
                                      别名 {(ws.paths ?? []).length}
                                    </span>
                                  </Show>
                                </div>
                                <span class="truncate text-[11px] text-faint" title={ws.path}>
                                  {ws.path}
                                </span>
                                <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted">
                                  <span>
                                    <span class="text-faint">Sessions</span> {ws.session_count}
                                  </span>
                                  <span>
                                    <span class="text-faint">Messages</span> {ws.message_count}
                                  </span>
                                  <span title={`${ws.total_tokens} tokens`}>
                                    <span class="text-faint">Tokens</span> {formatTokens(ws.total_tokens)}
                                  </span>
                                  <span>
                                    <span class="text-faint">费用</span> {formatCost(ws.cost)}
                                  </span>
                                  <span>
                                    <span class="text-faint">空间</span> {formatBytes(ws.size_bytes)}
                                  </span>
                                  <span>
                                    <span class="text-faint">最近活跃</span>{" "}
                                    {formatTime(lastActiveOf(ws))}
                                  </span>
                                  <Show when={ws.oldest_session_at}>
                                    <span>
                                      <span class="text-faint">最旧 Session</span>{" "}
                                      {formatTime(ws.oldest_session_at)}
                                    </span>
                                  </Show>
                                </div>
                                <Show when={ws.error}>
                                  <span class="break-words text-[11px] text-[#e5484d]">{ws.error}</span>
                                </Show>
                              </div>
                              <svg
                                viewBox="0 0 16 16"
                                class="mt-0.5 size-4 shrink-0 text-faint transition-transform"
                                classList={{ "rotate-90": Boolean(expandedPaths()[ws.path]) }}
                                fill="none"
                                stroke="currentColor"
                                stroke-width="1.5"
                              >
                                <path d="m6 4 4 4-4 4" stroke-linecap="round" stroke-linejoin="round" />
                              </svg>
                            </button>

                            <Show when={expandedPaths()[ws.path]}>
                              <div class="border-t border-edge px-3 py-2.5">
                                <Show when={sessionLoading()[ws.path]}>
                                  <div class="py-1 text-[11px] text-faint">加载 session 中…</div>
                                </Show>
                                <Show
                                  when={
                                    !sessionLoading()[ws.path] && (sessionErrors()[ws.path] ?? "") !== ""
                                  }
                                >
                                  <div class="flex flex-wrap items-center gap-2 rounded-[6px] border border-[#e5484d]/40 bg-[#e5484d]/10 px-2 py-1.5 text-[11px] text-[#e5484d]">
                                    <span class="min-w-0 flex-1 break-words">
                                      加载 session 失败：{sessionErrors()[ws.path]}
                                    </span>
                                    <button
                                      type="button"
                                      class="shrink-0 rounded-[4px] border border-[#e5484d]/60 px-1.5 py-0.5 text-[10px] transition-colors hover:bg-[#e5484d]/20"
                                      onClick={() => void loadSessions(ws.path)}
                                    >
                                      Retry
                                    </button>
                                  </div>
                                </Show>
                                <Show
                                  when={
                                    !sessionLoading()[ws.path] &&
                                    (sessionErrors()[ws.path] ?? "") === "" &&
                                    (sessionsByPath()[ws.path]?.length ?? 0) === 0
                                  }
                                >
                                  <div class="py-1 text-[11px] text-faint">该 workspace 暂无 session</div>
                                </Show>
                                <Show
                                  when={
                                    !sessionLoading()[ws.path] &&
                                    (sessionErrors()[ws.path] ?? "") === "" &&
                                    (sessionsByPath()[ws.path]?.length ?? 0) > 0
                                  }
                                >
                                  <div class="flex flex-col divide-y divide-edge">
                                    <For each={sessionsByPath()[ws.path] ?? []}>
                                      {(session) => (
                                        <SessionRow
                                          scope="workspace"
                                          session={session}
                                          busy={bulkDeleting()}
                                          confirmKey={confirmKey}
                                          deletingKey={deletingKey}
                                          onRequestDelete={(scope, path, id) => {
                                            setConfirmKey(`${scope}:${path}:${id}`)
                                          }}
                                          onCancel={() => setConfirmKey("")}
                                          onConfirm={(_scope, path, id) => void confirmDelete(path, id)}
                                          onCleanupEarly={(session) => void openCleanup(session)}
                                        />
                                      )}
                                    </For>
                                  </div>
                                </Show>
                              </div>
                            </Show>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </section>

                {/* 最久未活跃 Session：后端按 updated_at 升序返回，最多展示 30 条 */}
                <section class="flex flex-col gap-2">
                  <div class="flex flex-wrap items-baseline justify-between gap-2">
                    <span class="text-[13px] font-medium text-text">最久未活跃 Session</span>
                    <span class="text-[11px] text-faint">按最近活跃时间从旧到新排序 · 可多选批量删除</span>
                  </div>
                  <Show
                    when={oldestSessions().length > 0}
                    fallback={
                      <div class="rounded-[8px] border border-edge bg-deep px-3 py-4 text-[12px] text-faint">
                        暂无 session
                      </div>
                    }
                  >
                    <div class="flex flex-wrap items-center gap-2 rounded-[8px] border border-edge bg-deep px-3 py-2 text-[11px]">
                      <span class="text-muted">
                        已选 <span class="font-medium text-text">{selectedCount()}</span> / {oldestSessions().length}
                      </span>
                      <button
                        type="button"
                        disabled={bulkDeleting()}
                        class="rounded-[5px] border border-edge px-2 py-0.5 text-[11px] text-muted transition-colors hover:bg-raised hover:text-text disabled:opacity-40"
                        onClick={() => selectOldest(5)}
                      >
                        选最早 5 个
                      </button>
                      <button
                        type="button"
                        disabled={bulkDeleting()}
                        class="rounded-[5px] border border-edge px-2 py-0.5 text-[11px] text-muted transition-colors hover:bg-raised hover:text-text disabled:opacity-40"
                        onClick={() => selectOldest(10)}
                      >
                        选最早 10 个
                      </button>
                      <button
                        type="button"
                        disabled={bulkDeleting()}
                        class="rounded-[5px] border border-edge px-2 py-0.5 text-[11px] text-muted transition-colors hover:bg-raised hover:text-text disabled:opacity-40"
                        onClick={selectAllOldest}
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        disabled={bulkDeleting() || selectedCount() === 0}
                        class="rounded-[5px] border border-edge px-2 py-0.5 text-[11px] text-muted transition-colors hover:bg-raised hover:text-text disabled:opacity-40"
                        onClick={clearSelection}
                      >
                        清空
                      </button>
                      <Show
                        when={bulkConfirming()}
                        fallback={
                          <button
                            type="button"
                            disabled={bulkDeleting() || selectedCount() === 0}
                            class="ml-auto rounded-[5px] border border-[#e5484d]/60 bg-[#e5484d]/10 px-2 py-0.5 text-[11px] text-[#e5484d] transition-colors hover:bg-[#e5484d]/20 disabled:cursor-not-allowed disabled:opacity-40"
                            onClick={() => setBulkConfirming(true)}
                          >
                            删除所选 ({selectedCount()})
                          </button>
                        }
                      >
                        <span class="ml-auto text-[#e5484d]">确认删除选中的 {selectedCount()} 个会话？</span>
                        <button
                          type="button"
                          disabled={bulkDeleting()}
                          class="rounded-[5px] border border-[#e5484d]/60 bg-[#e5484d]/15 px-2 py-0.5 text-[11px] text-[#e5484d] transition-colors hover:bg-[#e5484d]/25 disabled:opacity-40"
                          onClick={() => void confirmBulkDelete()}
                        >
                          {bulkDeleting() ? "删除中…" : "确认删除"}
                        </button>
                        <button
                          type="button"
                          disabled={bulkDeleting()}
                          class="rounded-[5px] border border-edge px-2 py-0.5 text-[11px] text-muted transition-colors hover:bg-raised disabled:opacity-40"
                          onClick={() => setBulkConfirming(false)}
                        >
                          取消
                        </button>
                      </Show>
                    </div>
                    <div class="flex flex-col divide-y divide-edge rounded-[8px] border border-edge bg-deep px-3 py-1">
                      <For each={oldestSessions()}>
                        {(session) => (
                          <SessionRow
                            scope="oldest"
                            session={session}
                            showWorkspace
                            selectable
                            selected={selectedKeys().includes(sessionKey(session))}
                            onToggleSelect={() => toggleSelect(session)}
                            busy={bulkDeleting()}
                            confirmKey={confirmKey}
                            deletingKey={deletingKey}
                            onRequestDelete={(scope, path, id) => {
                              setConfirmKey(`${scope}:${path}:${id}`)
                            }}
                            onCancel={() => setConfirmKey("")}
                            onConfirm={(_scope, path, id) => void confirmDelete(path, id)}
                            onCleanupEarly={(session) => void openCleanup(session)}
                          />
                        )}
                      </For>
                    </div>
                  </Show>
                </section>
              </>
            )}
          </Show>
        </div>
      </div>

      {/* 清理早期轮次弹窗：展示各轮 prompt 预览，删除最早的 N 轮并至少保留最后一轮 */}
      <Show when={cleanupTarget()}>
        {(target) => (
          <div
            class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
            onClick={(event) => {
              if (event.currentTarget === event.target) closeCleanup()
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="清理早期对话轮次"
              class="flex max-h-[82vh] w-full max-w-[720px] flex-col overflow-hidden rounded-[12px] border border-edge bg-base shadow-xl"
            >
              <div class="flex shrink-0 items-center justify-between gap-2 border-b border-edge px-4 py-3">
                <div class="min-w-0 flex-1">
                  <div class="text-[13px] font-medium text-text">清理早期对话轮次</div>
                  <div class="truncate text-[11px] text-faint" title={target().path}>
                    {target().title || "Untitled"} · {target().path}
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="关闭清理弹窗"
                  disabled={cleanupPending()}
                  class="flex size-7 shrink-0 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-raised hover:text-text disabled:opacity-40"
                  onClick={closeCleanup}
                >
                  <svg viewBox="0 0 16 16" class="size-4" fill="none" stroke="currentColor" stroke-width="1.5">
                    <path d="m4 4 8 8M12 4l-8 8" stroke-linecap="round" />
                  </svg>
                </button>
              </div>

              <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3">
                <Show when={cleanupLoading()}>
                  <div class="py-6 text-center text-[12px] text-faint">加载会话轮次中…</div>
                </Show>
                <Show when={!cleanupLoading() && cleanupError() && !cleanupTurns()}>
                  <div class="flex flex-wrap items-center gap-2 rounded-[8px] border border-[#e5484d]/40 bg-[#e5484d]/10 px-3 py-2 text-[12px] text-[#e5484d]">
                    <span class="min-w-0 flex-1 break-words">加载轮次失败：{cleanupError()}</span>
                    <button
                      type="button"
                      class="shrink-0 rounded-[5px] border border-[#e5484d]/60 px-2 py-0.5 text-[11px] transition-colors hover:bg-[#e5484d]/20"
                      onClick={() => void openCleanup(target())}
                    >
                      Retry
                    </button>
                  </div>
                </Show>
                <Show when={cleanupTurns()}>
                  {(turns) => (
                    <div class="flex flex-col gap-3">
                      <Show
                        when={turns().turn_count >= 2}
                        fallback={
                          <div class="rounded-[8px] border border-edge bg-deep px-3 py-3 text-[12px] text-faint">
                            该会话共 {turns().turn_count} 轮对话，不足 2 轮，无法清理早期轮次。
                          </div>
                        }
                      >
                        <div class="flex flex-wrap items-center gap-2 rounded-[8px] border border-edge bg-deep px-3 py-2 text-[12px] text-muted">
                          <span>共 {turns().turn_count} 轮对话，删除最早</span>
                          <input
                            type="number"
                            min={1}
                            max={maxCleanupCount()}
                            value={cleanupCount()}
                            aria-label="删除最早轮次数"
                            class="h-7 w-16 rounded-[5px] border border-edge bg-base px-2 text-center text-[12px] text-text outline-none focus:border-edge-strong"
                            onInput={(event) => updateCleanupCount(event.currentTarget.value)}
                          />
                          <span>轮，保留最近 {Math.max(0, turns().turn_count - cleanupCount())} 轮</span>
                          <span class="ml-auto text-faint">
                            将删除 {turns().turns.slice(0, cleanupCount()).reduce((sum, turn) => sum + turn.message_count, 0)} 条消息
                          </span>
                        </div>
                        <div class="flex flex-col divide-y divide-edge rounded-[8px] border border-edge bg-deep">
                          <For each={turns().turns}>
                            {(turn) => {
                              const removed = () => turn.index <= cleanupCount()
                              return (
                                <div
                                  class="flex items-start gap-2 px-3 py-2 text-[12px]"
                                  classList={{ "bg-[#e5484d]/5": removed() }}
                                >
                                  <span class="mt-0.5 w-8 shrink-0 font-mono text-[10px] text-faint">
                                    #{turn.index}
                                  </span>
                                  <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <span class="break-words text-text">{turn.prompt || "(无文本)"}</span>
                                    <span class="text-[10px] text-faint">
                                      {turn.message_count} 条消息 · 创建 {formatTime(turn.created_at)} · 最后更新 {formatTime(turn.updated_at)}
                                    </span>
                                  </div>
                                  <span
                                    class="shrink-0 rounded-[4px] px-1.5 py-0.5 text-[10px]"
                                    classList={{
                                      "bg-[#e5484d]/15 text-[#e5484d]": removed(),
                                      "bg-raised text-faint": !removed(),
                                    }}
                                  >
                                    {removed() ? "将删除" : "保留"}
                                  </span>
                                </div>
                              )
                            }}
                          </For>
                        </div>
                      </Show>
                      <Show when={cleanupError()}>
                        <div class="break-words rounded-[8px] border border-[#e5484d]/40 bg-[#e5484d]/10 px-3 py-2 text-[12px] text-[#e5484d]">
                          {cleanupError()}
                        </div>
                      </Show>
                    </div>
                  )}
                </Show>
              </div>

              <div class="flex shrink-0 items-center justify-end gap-2 border-t border-edge px-4 py-3">
                <button
                  type="button"
                  disabled={cleanupPending()}
                  class="rounded-[8px] border border-edge px-3 py-1 text-[12px] text-muted transition-colors hover:bg-raised disabled:opacity-40"
                  onClick={closeCleanup}
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={
                    cleanupPending() ||
                    cleanupLoading() ||
                    !cleanupTurns() ||
                    (cleanupTurns()?.turn_count ?? 0) < 2
                  }
                  class="rounded-[8px] border border-[#e5484d]/60 bg-[#e5484d]/10 px-3 py-1 text-[12px] font-medium text-[#e5484d] transition-colors hover:bg-[#e5484d]/20 disabled:cursor-not-allowed disabled:opacity-40"
                  onClick={() => void confirmCleanup()}
                >
                  {cleanupPending() ? "清理中…" : `删除最早 ${cleanupCount()} 轮`}
                </button>
              </div>
            </div>
          </div>
        )}
      </Show>
    </div>
  )
}
