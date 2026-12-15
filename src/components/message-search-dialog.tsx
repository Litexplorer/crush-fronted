/**
 * message-search-dialog.tsx
 * 参数：见 MessageSearchDialogProps（open / onClose / onOpenResult）
 * 核心流程：跨会话消息搜索浮层 ——
 *           输入框防抖 300ms 调用 searchMessages(wsId, query, 50)，
 *           结果展示会话标题、角色、命中位置附近的文本片段与本地时间，
 *           ↑↓ 选择、Enter 或点击触发 onOpenResult，Esc 或点击遮罩关闭
 */
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js"
import { searchMessages, type MessageSearchResult } from "../lib/search"
import { selectedWorkspace } from "../lib/workspace-store"
import type { SessionMessage } from "../lib/sessions"

export interface MessageSearchDialogProps {
  open: boolean
  onClose: () => void
  /** 选中某条结果：由调用方负责打开/跳转会话 */
  onOpenResult: (sessionId: string, messageId: string, title: string) => void
}

/** 命中片段：hit 为 true 的段需要高亮 */
interface SnippetSegment {
  text: string
  hit: boolean
}

/**
 * messageText
 * 参数：message 单条消息
 * 核心流程：遍历 parts 拼接全部可见 text 分片文本，hidden 分片（上下文注入）跳过
 */
function messageText(message: SessionMessage): string {
  return (message.parts ?? [])
    .filter((part) => part.type === "text")
    .map((part) => {
      const data = (part.data ?? {}) as { text?: unknown; hidden?: unknown }
      if (data.hidden === true || typeof data.text !== "string") return ""
      return data.text
    })
    .join("")
}

/**
 * snippetOf
 * 参数：message 消息；query 当前搜索词
 * 核心流程：压缩空白后截取命中位置附近约 120 字符，首尾被截断时补省略号
 */
function snippetOf(message: SessionMessage, query: string): string {
  const flat = messageText(message).replace(/\s+/g, " ").trim()
  if (!flat) return ""
  const maxLen = 120
  if (flat.length <= maxLen) return flat
  const needle = query.trim().toLowerCase()
  const hitIndex = needle ? flat.toLowerCase().indexOf(needle) : -1
  // 命中位置前留约 30 字符上下文，再按总长度回退到不超界
  let start = hitIndex < 0 ? 0 : Math.max(0, hitIndex - 30)
  if (start + maxLen > flat.length) start = Math.max(0, flat.length - maxLen)
  const end = Math.min(flat.length, start + maxLen)
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`
}

/**
 * segmentsOf
 * 参数：text 片段文本；query 当前搜索词
 * 核心流程：按不区分大小写的匹配把文本拆成普通段与命中段，供 For 分段渲染高亮
 */
function segmentsOf(text: string, query: string): SnippetSegment[] {
  const needle = query.trim().toLowerCase()
  const segments: SnippetSegment[] = []
  if (!needle) {
    if (text) segments.push({ text, hit: false })
    return segments
  }
  const lower = text.toLowerCase()
  let pos = 0
  while (pos < text.length) {
    const index = lower.indexOf(needle, pos)
    if (index < 0) {
      segments.push({ text: text.slice(pos), hit: false })
      break
    }
    if (index > pos) segments.push({ text: text.slice(pos, index), hit: false })
    segments.push({ text: text.slice(index, index + needle.length), hit: true })
    pos = index + needle.length
  }
  return segments
}

/**
 * formatShortTime
 * 参数：seconds Unix 秒
 * 核心流程：转为本地时区 MM-DD HH:mm；非正数或缺失时返回空串
 */
function formatShortTime(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return ""
  const date = new Date(seconds * 1000)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export default function MessageSearchDialog(props: MessageSearchDialogProps) {
  const [query, setQuery] = createSignal("")
  const [results, setResults] = createSignal<MessageSearchResult[]>([])
  const [activeIndex, setActiveIndex] = createSignal(0)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal("")
  let inputRef: HTMLInputElement | undefined
  let listRef: HTMLDivElement | undefined
  /** 防止旧请求覆盖新结果：每次发起/取消搜索自增 */
  let searchToken = 0
  let debounceTimer: number | undefined

  /** 是否有有效搜索词：用于区分初始提示与无结果提示 */
  const hasQuery = createMemo(() => query().trim().length > 0)

  /**
   * runSearch
   * 参数：wsId 工作区 ID；trimmed 搜索词；token 本次请求序号
   * 核心流程：调用搜索接口，丢弃过期响应；失败展示原因而不是空白列表
   */
  async function runSearch(wsId: string, trimmed: string, token: number) {
    try {
      const list = await searchMessages(wsId, trimmed, 50)
      if (token !== searchToken) return
      setResults(list)
      setActiveIndex(0)
    } catch (err) {
      if (token !== searchToken) return
      setResults([])
      setError(err instanceof Error ? err.message : "消息搜索失败")
    } finally {
      if (token === searchToken) setLoading(false)
    }
  }

  // 打开时重置查询/结果/高亮/错误，作废在途请求，并把焦点交给搜索框
  createEffect(
    on(
      () => props.open,
      (open) => {
        if (debounceTimer !== undefined) {
          window.clearTimeout(debounceTimer)
          debounceTimer = undefined
        }
        searchToken++
        setLoading(false)
        if (!open) return
        setQuery("")
        setResults([])
        setActiveIndex(0)
        setError("")
        queueMicrotask(() => inputRef?.focus())
      },
    ),
  )

  // 输入防抖 300ms 后搜索；空查询或缺少工作区直接清空结果
  createEffect(
    on([() => props.open, query], ([open, q]) => {
      if (!open) return
      if (debounceTimer !== undefined) {
        window.clearTimeout(debounceTimer)
        debounceTimer = undefined
      }
      const trimmed = q.trim()
      // 工作区优先取当前选中项，直连会话链接时退回地址栏里的 workspace id
      const route = /^\/w\/([^/?#]+)/.exec(window.location.pathname)
      const wsId = selectedWorkspace()?.id || (route ? decodeURIComponent(route[1]) : "")
      if (!trimmed || !wsId) {
        searchToken++
        setLoading(false)
        setResults([])
        setError("")
        setActiveIndex(0)
        return
      }
      const token = ++searchToken
      setLoading(true)
      setError("")
      debounceTimer = window.setTimeout(() => {
        debounceTimer = undefined
        void runSearch(wsId, trimmed, token)
      }, 300)
    }),
  )

  // 卸载时取消待发请求并作废在途响应
  onCleanup(() => {
    if (debounceTimer !== undefined) window.clearTimeout(debounceTimer)
    searchToken++
  })

  /**
   * moveActive
   * 参数：delta 相对位移
   * 核心流程：在结果列表里上下移动高亮并首尾循环
   */
  function moveActive(delta: number) {
    const total = results().length
    if (total === 0) return
    setActiveIndex((prev) => (prev + delta + total) % total)
  }

  /**
   * chooseResult
   * 参数：result 选中的搜索结果
   * 核心流程：先关闭浮层再通知调用方打开/跳转对应会话消息
   */
  function chooseResult(result: MessageSearchResult) {
    props.onClose()
    props.onOpenResult(
      result.message.session_id,
      result.message.id,
      result.session_title || "Untitled",
    )
  }

  // 高亮项滚动进视野：结果可能超过一屏
  createEffect(
    on([activeIndex, () => props.open], ([index, open]) => {
      if (!open) return
      queueMicrotask(() => {
        listRef?.querySelector<HTMLElement>(`[data-message-search-index="${index}"]`)?.scrollIntoView({ block: "nearest" })
      })
    }),
  )

  onMount(() => {
    /**
     * handleKeydown
     * 参数：event 全局键盘事件
     * 核心流程：打开时 Esc 关闭；方向键与 Enter 在搜索框的 onKeyDown 里处理
     */
    const handleKeydown = (event: KeyboardEvent) => {
      if (!props.open || event.key !== "Escape") return
      event.preventDefault()
      props.onClose()
    }
    document.addEventListener("keydown", handleKeydown)
    onCleanup(() => document.removeEventListener("keydown", handleKeydown))
  })

  /**
   * handleInputKeyDown
   * 参数：event 搜索框键盘事件
   * 核心流程：↑↓ 移动高亮、Enter 打开当前项；输入法组词时不拦截
   */
  function handleInputKeyDown(event: KeyboardEvent) {
    if (event.isComposing) return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      moveActive(event.key === "ArrowDown" ? 1 : -1)
      return
    }
    if (event.key !== "Enter") return
    event.preventDefault()
    const target = results()[activeIndex()]
    if (target) chooseResult(target)
  }

  return (
    <Show when={props.open}>
      <div class="fixed inset-0 z-50 flex items-start justify-center bg-black/40 px-4 pt-[14vh]" onClick={props.onClose}>
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Message search"
          class="flex max-h-[64vh] w-[520px] max-w-full flex-col overflow-hidden rounded-xl border border-edge bg-base shadow-2xl"
          onClick={(event) => event.stopPropagation()}
        >
          <input
            ref={inputRef}
            value={query()}
            onInput={(event) => {
              setQuery(event.currentTarget.value)
              setActiveIndex(0)
            }}
            onKeyDown={handleInputKeyDown}
            placeholder="搜索全部会话的消息…"
            aria-label="Search messages across sessions"
            class="h-10 w-full shrink-0 border-b border-edge bg-transparent px-3 text-[13px] text-text outline-none placeholder:text-faint"
          />
          <div ref={listRef} role="listbox" aria-label="Message search results" class="min-h-0 flex-1 overflow-y-auto py-1">
            <For each={results()}>
              {(result, index) => {
                const active = () => index() === activeIndex()
                const title = () => result.session_title || "Untitled"
                const snippet = createMemo(() => snippetOf(result.message, query()))
                const segments = createMemo(() => segmentsOf(snippet(), query()))
                const time = () => formatShortTime(result.message.created_at)
                return (
                  <button
                    type="button"
                    role="option"
                    aria-selected={active()}
                    data-message-search-index={index()}
                    data-message-search-id={result.message.id}
                    class="flex w-full flex-col gap-1 px-3 py-2 text-left transition-colors"
                    classList={{
                      "bg-raised text-text": active(),
                      "text-muted hover:bg-raised/60": !active(),
                    }}
                    onMouseEnter={() => setActiveIndex(index())}
                    onClick={() => chooseResult(result)}
                  >
                    <span class="flex w-full items-center gap-2">
                      {/* 会话标题与时间：定位结果所属会话与先后 */}
                      <span class="min-w-0 flex-1 truncate text-[12px] text-text">{title()}</span>
                      <span class="shrink-0 rounded bg-deep px-1 text-[10px] text-muted">{result.message.role}</span>
                      <span class="shrink-0 text-[10px] text-faint">{time()}</span>
                    </span>
                    {/* 命中片段：按查询词分段渲染高亮，避免拼接 HTML */}
                    <span class="block break-words text-[11px] leading-4 text-muted">
                      <For each={segments()}>
                        {(segment) => (
                          <Show when={segment.hit} fallback={segment.text}>
                            <mark class="rounded-sm bg-accent/20 px-0.5 text-text">{segment.text}</mark>
                          </Show>
                        )}
                      </For>
                    </span>
                  </button>
                )
              }}
            </For>
            <Show when={!hasQuery()}>
              <p class="px-3 py-6 text-center text-[12px] text-faint">搜索本工作区全部会话的消息</p>
            </Show>
            <Show when={hasQuery() && loading() && results().length === 0}>
              <p class="px-3 py-6 text-center text-[12px] text-faint">搜索中…</p>
            </Show>
            <Show when={hasQuery() && !loading() && results().length === 0}>
              <p class="px-3 py-6 text-center text-[12px] text-faint">{error() || "No matching messages"}</p>
            </Show>
          </div>
          <div class="flex shrink-0 items-center justify-between border-t border-edge px-3 py-1.5 text-[10px] text-faint">
            <span>↑↓ 选择 · Enter 打开 · Esc 关闭</span>
            <Show when={loading()} fallback={<span>{results().length} 条结果</span>}>
              <span class="flex items-center gap-1" role="status" aria-label="Searching">
                <svg viewBox="0 0 16 16" class="size-3 animate-spin text-accent" fill="none" stroke="currentColor" stroke-width="1.6">
                  <path d="M8 2.5a5.5 5.5 0 1 0 5.5 5.5" stroke-linecap="round" />
                </svg>
                搜索中
              </span>
            </Show>
          </div>
        </div>
      </div>
    </Show>
  )
}
