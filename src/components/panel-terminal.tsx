/**
 * panel-terminal.tsx
 * 参数：props.wsId workspace ID；props.sessionId 会话 ID
 * 核心流程：右侧面板 Terminal tab —— 连接服务端托管终端：
 *           拉取/订阅终端列表、创建用户终端、长轮询屏幕快照、发送输入与尺寸变化、
 *           通过 control 接管键盘或结束程序；输入行始终可用，运行期间可用 Stop 或 Ctrl+C 取消
 */
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { onResync, subscribeEvents, type WorkspaceEvent } from "../lib/events"
import {
  controlTerminal,
  getTerminalScreen,
  listTerminals,
  openTerminal,
  resizeTerminal,
  sendTerminalInput,
  terminalSpanStyle,
  type HostedTerminal,
  type TerminalScreen,
} from "../lib/terminals"

/** 命令历史保留上限 */
const MAX_HISTORY = 50
/** 屏幕长轮询每次等待变化的秒数（后端上限 30s，须小于前端超时） */
const SCREEN_WAIT_SEC = 25
/** 屏幕长轮询超时：略大于等待秒数，避免服务端还在等待时前端先超时 */
const SCREEN_TIMEOUT_MS = 35_000
/** 轮询失败后的退避间隔 */
const POLL_RETRY_MS = 1_000
/** 估算字符宽高（12px 等宽字体、20px 行高），用于由容器尺寸推算终端行列 */
const CHAR_WIDTH = 7.2
const LINE_HEIGHT = 20
const MIN_COLS = 20
const MAX_COLS = 500
const MIN_ROWS = 5
const MAX_ROWS = 200

/**
 * errorMessage
 * 参数：err 抛出的错误对象
 * 核心流程：从 ApiError 形状中安全取出 message，兜底 Unknown error
 */
function errorMessage(err: unknown): string {
  const e = err as { message?: string }
  return e?.message ?? "Unknown error"
}

/**
 * clamp
 * 参数：value 原始值；min 下限；max 上限
 * 核心流程：把数值限制在闭区间内并取整
 */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)))
}

/**
 * sleep
 * 参数：ms 等待毫秒；signal 取消信号
 * 核心流程：等待指定时间，收到取消信号时提前结束，返回 Promise 供轮询循环使用
 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * TerminalTab
 * 参数：props.wsId workspace ID；props.sessionId 会话 ID
 * 核心流程：终端列表/创建 + 屏幕长轮询 + 输入/尺寸/控制；
 *           epoch 序号与 AbortController 保证会话切换后丢弃在途响应与轮询
 */
export default function TerminalTab(props: { wsId: string; sessionId: string }) {
  const [terminals, setTerminals] = createSignal<HostedTerminal[]>([])
  const [activeId, setActiveId] = createSignal<string | null>(null)
  const [screen, setScreen] = createSignal<TerminalScreen | null>(null)
  const [cmdHistory, setCmdHistory] = createSignal<string[]>([])
  const [input, setInput] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const active = createMemo(() => terminals().find((t) => t.id === activeId()) ?? null)
  // 可调出的历史命令栈；histIndex == 长度表示当前在草稿态
  let histIndex = 0
  // 上箭头进入历史前暂存未提交草稿，回退到末尾时还原
  let draftBackup = ""
  // 会话纪元序号：切换后丢弃在途响应
  let epoch = 0
  let screenRef: HTMLDivElement | undefined
  let pollController: AbortController | null = null
  let resizeController: AbortController | null = null
  let actionController: AbortController | null = null
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  let lastCols = 0
  let lastRows = 0

  /** 停止屏幕轮询与挂起的尺寸同步，不打断创建/控制请求 */
  function stopPoll(): void {
    pollController?.abort()
    pollController = null
    resizeController?.abort()
    resizeController = null
    clearTimeout(resizeTimer)
  }

  /** 取消所有在途请求与轮询 */
  function abortAll(): void {
    stopPoll()
    actionController?.abort()
    actionController = null
  }

  /**
   * screenSize
   * 参数：无（读取 screenRef 容器尺寸）
   * 核心流程：按字符宽高推算终端行列并夹到服务端允许范围内
   */
  function screenSize(): { cols: number; rows: number } {
    const el = screenRef
    if (!el) return { cols: 80, rows: 24 }
    return {
      cols: clamp(el.clientWidth / CHAR_WIDTH, MIN_COLS, MAX_COLS),
      rows: clamp(el.clientHeight / LINE_HEIGHT, MIN_ROWS, MAX_ROWS),
    }
  }

  /**
   * refreshList
   * 参数：wsId workspace ID；my 会话纪元；signal 取消信号
   * 核心流程：GET /terminals 拉取当前会话终端，保留有效选中或自动选中首个未退出终端
   */
  async function refreshList(wsId: string, my: number, signal?: AbortSignal): Promise<void> {
    const list = await listTerminals(wsId, { signal })
    if (my !== epoch || signal?.aborted) return
    const mine = list.filter((t) => t.session_id === props.sessionId)
    setTerminals(mine)
    const current = activeId()
    if (!current || !mine.some((t) => t.id === current)) {
      const pick =
        mine.find((t) => !t.exited && t.user_controlled && t.user_opened) ??
        mine.find((t) => !t.exited) ??
        mine[0]
      setActiveId(pick?.id ?? null)
    }
  }

  /**
   * pollScreen
   * 参数：wsId workspace ID；tid 终端 ID；my 会话纪元
   * 核心流程：以 after/version 长轮询 GET /terminals/{tid}/screen，
   *           逐版更新屏幕快照与终端状态；程序退出或终端被遗忘时结束轮询并刷新列表
   */
  async function pollScreen(wsId: string, tid: string, my: number): Promise<void> {
    const controller = new AbortController()
    pollController = controller
    let after = 0
    while (my === epoch && !controller.signal.aborted) {
      try {
        const snap = await getTerminalScreen(wsId, tid, after, SCREEN_WAIT_SEC, {
          timeoutMs: SCREEN_TIMEOUT_MS,
          signal: controller.signal,
        })
        if (my !== epoch || controller.signal.aborted) return
        const prev = after
        after = snap.version
        setScreen(snap)
        setTerminals((list) => list.map((t) => (t.id === tid ? snap.terminal : t)))
        if (snap.terminal.exited) {
          void refreshList(wsId, my, controller.signal).catch(() => {})
          return
        }
        if (snap.version <= prev) await sleep(POLL_RETRY_MS, controller.signal)
      } catch (err) {
        if (my !== epoch || controller.signal.aborted) return
        if ((err as { status?: number })?.status === 404) {
          setScreen(null)
          setActiveId(null)
          void refreshList(wsId, my).catch(() => {})
          return
        }
        setError(errorMessage(err))
        await sleep(POLL_RETRY_MS, controller.signal)
      }
    }
  }

  /**
   * scheduleResize
   * 参数：无（读取 activeId 与容器尺寸）
   * 核心流程：防抖 200ms 后 POST /terminals/{tid}/resize，把容器尺寸同步给服务端终端
   */
  function scheduleResize(): void {
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      const tid = activeId()
      const wsId = props.wsId
      const my = epoch
      if (!tid || !wsId || my !== epoch) return
      const { cols, rows } = screenSize()
      if (cols === lastCols && rows === lastRows) return
      lastCols = cols
      lastRows = rows
      resizeController?.abort()
      const controller = new AbortController()
      resizeController = controller
      void resizeTerminal(wsId, tid, cols, rows, { signal: controller.signal }).catch((err) => {
        if (my === epoch && !controller.signal.aborted) setError(errorMessage(err))
      })
    }, 200)
  }

  /**
   * openNew
   * 参数：command 可选命令（空串则打开用户默认 shell）
   * 核心流程：POST /terminals 创建托管终端 → 选中并刷新列表；失败仅展示错误文本
   */
  async function openNew(command = ""): Promise<void> {
    const wsId = props.wsId
    const sid = props.sessionId
    if (!wsId || !sid || busy()) return
    const my = epoch
    setBusy(true)
    setError("")
    const controller = new AbortController()
    actionController = controller
    try {
      const { cols, rows } = screenSize()
      const opened = await openTerminal(
        wsId,
        { session_id: sid, command: command || undefined, cols, rows },
        { signal: controller.signal },
      )
      if (my !== epoch || controller.signal.aborted) return
      setTerminals((list) => [...list.filter((t) => t.id !== opened.id), opened])
      setActiveId(opened.id)
      await refreshList(wsId, my, controller.signal)
    } catch (err) {
      if (my === epoch && !controller.signal.aborted) setError(errorMessage(err))
    } finally {
      if (my === epoch) setBusy(false)
    }
  }

  /**
   * ensureUserKeyboard
   * 参数：t 当前终端；wsId workspace ID
   * 核心流程：键盘在 agent 手里时 POST /control user 取回，保证后续输入不被 409 拒绝
   */
  async function ensureUserKeyboard(t: HostedTerminal, wsId: string): Promise<void> {
    if (t.user_controlled || t.exited) return
    await controlTerminal(wsId, t.id, "user")
  }

  /**
   * takeKeyboard
   * 参数：无（操作当前选中终端）
   * 核心流程：POST /terminals/{tid}/control user 从 agent 手里取回键盘
   */
  async function takeKeyboard(): Promise<void> {
    const t = active()
    const wsId = props.wsId
    if (!t || !wsId || t.exited || t.user_controlled) return
    const my = epoch
    try {
      await controlTerminal(wsId, t.id, "user")
      if (my !== epoch) return
      await refreshList(wsId, my)
    } catch (err) {
      if (my === epoch) setError(errorMessage(err))
    }
  }

  /**
   * sendKeys
   * 参数：keys 命名键列表（如 ctrl+c）
   * 核心流程：取回键盘后 POST /terminals/{tid}/input 发送命名键；失败展示错误文本
   */
  async function sendKeys(keys: string[]): Promise<void> {
    const t = active()
    const wsId = props.wsId
    if (!t || !wsId || t.exited) return
    const my = epoch
    try {
      await ensureUserKeyboard(t, wsId)
      await sendTerminalInput(wsId, t.id, { keys })
    } catch (err) {
      if (my === epoch) setError(errorMessage(err))
    }
  }

  /**
   * stop
   * 参数：无（操作当前选中终端）
   * 核心流程：POST /terminals/{tid}/control kill 结束运行中的程序并刷新列表
   */
  async function stop(): Promise<void> {
    const t = active()
    const wsId = props.wsId
    if (!t || !wsId || t.exited) return
    const my = epoch
    const controller = new AbortController()
    actionController = controller
    try {
      await controlTerminal(wsId, t.id, "kill", { signal: controller.signal })
      if (my !== epoch) return
      await refreshList(wsId, my, controller.signal)
    } catch (err) {
      if (my === epoch && !controller.signal.aborted) setError(errorMessage(err))
    }
  }

  /**
   * submit
   * 参数：无（读取 input()）
   * 核心流程：无未退出终端时把输入作为命令 POST /terminals 创建终端；
   *           否则取回键盘后 POST /terminals/{tid}/input 发送文本与 enter，并记入命令历史
   */
  async function submit(): Promise<void> {
    const text = input()
    if (!text.trim()) return
    const t = active()
    const wsId = props.wsId
    if (!t || t.exited || !wsId) {
      setInput("")
      setCmdHistory((prev) => [...prev, text.trim()].slice(-MAX_HISTORY))
      histIndex = cmdHistory().length
      draftBackup = ""
      await openNew(text.trim())
      return
    }
    const my = epoch
    setError("")
    try {
      await ensureUserKeyboard(t, wsId)
      await sendTerminalInput(wsId, t.id, { text, keys: ["enter"] })
      if (my !== epoch) return
      setInput("")
      setCmdHistory((prev) => [...prev, text.trim()].slice(-MAX_HISTORY))
      histIndex = cmdHistory().length
      draftBackup = ""
    } catch (err) {
      if (my === epoch) setError(errorMessage(err))
    }
  }

  /**
   * handleKeyDown
   * 参数：e 输入框键盘事件
   * 核心流程：Enter 提交；Ctrl+C 发送中断键；
   *           上箭头沿历史栈回溯（首次进入前暂存草稿）、下箭头前进，回到栈顶时还原草稿
   */
  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault()
      void submit()
      return
    }
    if (e.key === "c" && e.ctrlKey) {
      e.preventDefault()
      void sendKeys(["ctrl+c"])
      return
    }
    const hist = cmdHistory()
    if (e.key === "ArrowUp" && hist.length > 0) {
      e.preventDefault()
      if (histIndex === hist.length) draftBackup = input()
      histIndex = Math.max(0, histIndex - 1)
      setInput(hist[histIndex])
    } else if (e.key === "ArrowDown" && histIndex < hist.length) {
      e.preventDefault()
      histIndex = Math.min(hist.length, histIndex + 1)
      // 回到末尾：还原进入历史前的草稿
      setInput(histIndex === hist.length ? draftBackup : hist[histIndex])
    }
  }

  /**
   * handleTerminalEvent
   * 参数：ev 解包后的 workspace 事件
   * 核心流程：terminal created/updated/deleted 同步到列表，自动选中首个新终端
   */
  function handleTerminalEvent(ev: WorkspaceEvent) {
    if (ev.type !== "terminal") return
    const t = ev.payload as HostedTerminal | null
    if (!t || typeof t.id !== "string") return
    if (ev.eventType === "deleted") {
      setTerminals((list) => list.filter((item) => item.id !== t.id))
      if (activeId() === t.id) {
        setActiveId(null)
        setScreen(null)
      }
      return
    }
    if (t.session_id !== props.sessionId) return
    setTerminals((list) =>
      list.some((item) => item.id === t.id)
        ? list.map((item) => (item.id === t.id ? t : item))
        : [...list, t],
    )
    if (!activeId()) setActiveId(t.id)
  }

  // 会话/工作区切换：清空列表与输入、取消在途请求，重载终端列表并订阅终端/resync 事件
  createEffect(
    on(
      () => [props.wsId, props.sessionId] as const,
      ([wsId, sid]) => {
        epoch++
        const my = epoch
        abortAll()
        setTerminals([])
        setActiveId(null)
        setScreen(null)
        setInput("")
        setError("")
        setBusy(false)
        histIndex = 0
        draftBackup = ""
        lastCols = 0
        lastRows = 0
        if (!wsId || !sid) return
        const unsubEvents = subscribeEvents(handleTerminalEvent)
        const unsubResync = onResync(() => {
          void refreshList(wsId, my).catch((err) => {
            if (my === epoch) setError(errorMessage(err))
          })
        })
        void refreshList(wsId, my).catch((err) => {
          if (my === epoch) setError(errorMessage(err))
        })
        onCleanup(() => {
          unsubEvents()
          unsubResync()
          abortAll()
        })
      },
    ),
  )

  // 选中终端变化：停止旧轮询，启动新终端的屏幕长轮询与尺寸同步
  createEffect(
    on(activeId, (tid) => {
      stopPoll()
      setScreen(null)
      setError("")
      lastCols = 0
      lastRows = 0
      if (!tid || !props.wsId) return
      void pollScreen(props.wsId, tid, epoch)
      scheduleResize()
    }),
  )

  // 容器尺寸变化：防抖同步终端行列
  onMount(() => {
    const el = screenRef
    if (!el || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => scheduleResize())
    observer.observe(el)
    onCleanup(() => observer.disconnect())
  })

  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* 终端标签栏：切换终端、打开新终端、接管键盘或停止程序 */}
      <div class="flex shrink-0 items-center gap-1 border-b border-edge px-2 py-1.5">
        <div class="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          <For each={terminals()}>
            {(t) => (
              <button
                type="button"
                class="shrink-0 rounded-[6px] px-2 py-0.5 font-mono text-[11px] transition-colors"
                classList={{
                  "bg-raised text-text": t.id === activeId(),
                  "text-muted hover:text-text": t.id !== activeId(),
                }}
                title={t.command || t.title || t.id}
                onClick={() => setActiveId(t.id)}
              >
                {t.command ? t.command.split(" ")[0] : "shell"}
                <Show when={t.exited}> ✓</Show>
              </button>
            )}
          </For>
        </div>
        <button
          type="button"
          class="shrink-0 rounded-[6px] px-1.5 py-0.5 text-[13px] text-muted transition-colors hover:bg-raised hover:text-text disabled:opacity-40"
          title="New terminal"
          disabled={busy()}
          onClick={() => void openNew()}
        >
          +
        </button>
        <Show when={active()}>
          {(t) => (
            <>
              <Show when={!t().exited && !t().user_controlled}>
                <button
                  type="button"
                  class="shrink-0 rounded-[6px] px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:bg-raised hover:text-text"
                  title="Take keyboard"
                  onClick={() => void takeKeyboard()}
                >
                  Take
                </button>
              </Show>
              <Show when={!t().exited}>
                <button
                  type="button"
                  class="shrink-0 rounded-[6px] px-1.5 py-0.5 text-[11px] text-[#e5484d] transition-colors hover:bg-[#e5484d]/10"
                  title="Stop terminal"
                  onClick={() => void stop()}
                >
                  Stop
                </button>
              </Show>
            </>
          )}
        </Show>
      </div>

      {/* 屏幕区：按服务端行片段与样式规则渲染，自动跟随滚动 */}
      <div
        ref={screenRef}
        class="min-h-0 flex-1 overflow-auto bg-deep px-2 py-1.5 font-mono text-[12px] leading-5 text-text"
      >
        <Show
          when={screen()}
          fallback={<div class="text-[13px] text-faint">Run a command to open a terminal</div>}
        >
          {(snap) => (
            <div class="w-max">
              <For each={snap().lines}>
                {(line) => (
                  <div class="whitespace-pre">
                    <For each={line}>
                      {(span) => <span style={terminalSpanStyle(span)}>{span.text}</span>}
                    </For>
                  </div>
                )}
              </For>
            </div>
          )}
        </Show>
      </div>

      {/* 状态行：工作目录 / 键盘归属 / 退出码 */}
      <Show when={active()}>
        {(t) => (
          <div class="flex shrink-0 items-center gap-2 border-t border-edge px-2.5 py-1 text-[10px] text-faint">
            <span class="truncate">{t().working_dir || t().command || t().id}</span>
            <span class="ml-auto shrink-0">
              {t().exited
                ? `exit ${t().exit_code}`
                : t().user_controlled
                  ? "keyboard: you"
                  : "keyboard: agent"}
            </span>
          </div>
        )}
      </Show>

      {/* 错误条：接口失败展示，终端列表与屏幕保留 */}
      <Show when={error()}>
        <div class="mx-2.5 mb-1.5 rounded-[8px] border border-[#e5484d]/40 bg-[#e5484d]/10 px-2 py-1 text-[11px] leading-4 text-[#e5484d]">
          {error()}
        </div>
      </Show>

      {/* 输入行：始终可用（运行期间不禁用），Enter 提交、Ctrl+C 中断 */}
      <div class="flex shrink-0 items-center gap-1.5 border-t border-edge px-2.5 py-2">
        <span class="shrink-0 select-none font-mono text-[12px] text-accent">$</span>
        <input
          type="text"
          value={input()}
          spellcheck={false}
          autocomplete="off"
          placeholder={
            active() && !active()!.exited ? "Type into terminal…" : "Run a command…"
          }
          class="min-w-0 flex-1 bg-transparent font-mono text-[12px] text-text outline-none placeholder:text-faint"
          onInput={(e) => setInput(e.currentTarget.value)}
          onKeyDown={handleKeyDown}
        />
        <button
          type="button"
          class="flex shrink-0 items-center gap-1.5 rounded-[8px] bg-accent px-2.5 py-1 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          disabled={!input().trim()}
          onClick={() => void submit()}
        >
          Send
        </button>
      </div>
    </div>
  )
}
