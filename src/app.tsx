/**
 * app.tsx
 * 参数：无（接收路由 children）
 * 核心流程：App 骨架 ——
 *           横向标签栏：Titlebar（36px）+ 主内容区上下排列；
 *           纵向标签栏：改为「左侧标签栏 + 右侧（顶栏 + 内容）」的网格布局，
 *                       收起时首列补间到 28px，只留竖轨；
 *           两种布局共用同一个 Titlebar 实例，避免标签状态分裂；
 *           额外挂几个全局浮层：右下角完成通知、Ctrl+K 命令面板、标签列表、历史会话、本会话提问、模型列表、快捷键说明
 */
import { onCleanup, onMount, type ParentProps } from "solid-js"
import { useNavigate } from "@solidjs/router"
import Titlebar from "./components/titlebar"
import ServerBanner from "./components/server-banner"
import MascotDock from "./components/mascot-dock"
import CommandPalette from "./components/command-palette"
import TabSwitcher from "./components/tab-switcher"
import HistoryDialog from "./components/history-dialog"
import QuestionDialog from "./components/question-dialog"
import ModelDialog from "./components/model-dialog"
import ShortcutHelp from "./components/shortcut-help"
import MessageSearchDialog from "./components/message-search-dialog"
import {
  closeCommandPalette,
  closeMessageSearchDialog,
  commandPaletteOpen,
  ensureSessionTab,
  messageSearchDialogOpen,
  openSessions,
  requestMessageJump,
  tabsCollapsed,
  tabsOrientation,
  toggleCommandPalette,
} from "./lib/ui-store"
import { ensureLiveWorkspace, sessionUrl } from "./lib/session-actions"
import { selectedWorkspace } from "./lib/workspace-store"
import { isMobile } from "./lib/viewport"
import { startServerStatusPolling } from "./lib/server-status"
import { startMascotReports, stopMascotReports } from "./lib/mascot-report"

export default function App(props: ParentProps) {
  // 纵向标签栏固定占 196px 宽，窄屏会把内容区压没，移动端一律按横向排布
  const vertical = () => tabsOrientation() === "vertical" && !isMobile()
  const navigate = useNavigate()

  /**
   * openSearchResult
   * 参数：sessionId 命中消息所属会话；messageId 命中消息 ID；title 会话标题
   * 核心流程：关闭搜索浮层 → 按当前工作区登记并激活会话标签 → 写入跳转请求（会话页据此滚动定位）
   *           → 跳转会话页；跳转请求先于导航写入，会话页挂载时即可消费
   */
  async function openSearchResult(sessionId: string, messageId: string, title: string) {
    closeMessageSearchDialog()
    const ws = selectedWorkspace()
    // 直连会话链接时选中工作区可能为空：退回路由里的 workspace id 与标签记录的项目路径
    const route = /^\/w\/([^/?#]+)/.exec(window.location.pathname)
    const routeWsId = route ? decodeURIComponent(route[1]) : ""
    const fallbackId = ws?.id ?? routeWsId
    if (!fallbackId) return
    const existingPath =
      ws?.id === fallbackId ? ws.path : openSessions().find((item) => item.workspaceId === fallbackId)?.projectPath
    const path = ws?.id === fallbackId ? ws.path : existingPath
    const wsId = await ensureLiveWorkspace(path, fallbackId)
    if (!wsId) return
    const tab = { id: sessionId, title, workspaceId: wsId, projectPath: path }
    ensureSessionTab(tab)
    requestMessageJump(sessionId, messageId)
    navigate(sessionUrl(tab))
  }

  onMount(() => {
    // 启动全局服务端状态轮询：顶栏圆点与顶部提示条共用同一份状态
    startServerStatusPolling()
    // 鲸鱼娘每 10 分钟巡检一次系统与上下文，用气泡播报
    startMascotReports()
    onCleanup(() => stopMascotReports())

    /**
     * handlePaletteShortcut
     * 参数：event 键盘事件
     * 核心流程：Ctrl/Cmd+K 开关命令面板；输入法组词、带 Shift/Alt 的组合键不接管
     */
    const handlePaletteShortcut = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return
      if (event.key.toLowerCase() !== "k") return
      event.preventDefault()
      toggleCommandPalette()
    }
    document.addEventListener("keydown", handlePaletteShortcut)
    onCleanup(() => document.removeEventListener("keydown", handlePaletteShortcut))
  })

  return (
    <div
      class="select-none bg-deep text-text"
      classList={{
        "flex min-h-0 min-w-0 flex-1 flex-col": !vertical(),
        "grid min-h-0 min-w-0 flex-1 grid-rows-[36px_minmax(0,1fr)] transition-[grid-template-columns] duration-200 ease-out": vertical(),
      }}
      style={
        vertical()
          ? { "grid-template-columns": tabsCollapsed() ? "28px minmax(0, 1fr)" : "196px minmax(0, 1fr)" }
          : undefined
      }
    >
      <Titlebar />
      <main
        class="flex min-h-0 min-w-0 flex-1 select-text flex-col overflow-hidden [&_input]:select-text [&_textarea]:select-text"
        classList={{ "col-start-2 row-start-2": vertical() }}
      >
        {/* 服务端不可用 / 换过二进制时的顶部提示条 */}
        <ServerBanner />
        {props.children}
      </main>
      {/* 会话完成通知：右下角气泡，独立于页面内容，避免切页丢失 */}
      <MascotDock />
      {/* 命令面板：跨页面可用，按 Ctrl+K 唤起 */}
      <CommandPalette open={commandPaletteOpen()} onClose={closeCommandPalette} />
      {/* 标签列表（前缀 + G）、历史会话、本会话提问（前缀 + Q）、快捷键说明（前缀 + ?） */}
      <TabSwitcher />
      <HistoryDialog />
      <QuestionDialog />
      {/* 模型列表：前缀 + M，可搜索切换当前工作区模型 */}
      <ModelDialog />
      {/* 跨会话消息搜索：命令面板入口 */}
      <MessageSearchDialog
        open={messageSearchDialogOpen()}
        onClose={closeMessageSearchDialog}
        onOpenResult={(sessionId, messageId, title) => void openSearchResult(sessionId, messageId, title)}
      />
      <ShortcutHelp />
    </div>
  )
}
