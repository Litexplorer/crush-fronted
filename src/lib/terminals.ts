/**
 * terminals.ts
 * 核心流程：服务端托管终端 HTTP 封装 —— 对应 GET/POST /terminals、
 *           GET /terminals/{tid}/screen、POST /terminals/{tid}/input|resize|control；
 *           屏幕按行返回带样式片段，前端按 ANSI 调色板把颜色映射为 CSS 样式
 */
import type { JSX } from "solid-js"
import { httpGet, httpPost, type RequestOptions } from "./http"

/** 服务端托管终端元数据，对应 proto.Terminal */
export interface HostedTerminal {
  id: string
  session_id: string
  tool_call_id: string
  command: string
  working_dir: string
  description?: string
  title?: string
  user_opened: boolean
  private: boolean
  user_controlled: boolean
  exited: boolean
  exit_code: number
}

/** 屏幕中一段同风格文本，对应 proto.TerminalSpan */
export interface TerminalSpan {
  text: string
  fg?: string
  bg?: string
  bold?: boolean
  faint?: boolean
  italic?: boolean
  underline?: boolean
  reverse?: boolean
  strikethrough?: boolean
}

/** 托管终端屏幕快照，对应 proto.TerminalScreen */
export interface TerminalScreen {
  terminal: HostedTerminal
  version: number
  cols: number
  rows: number
  cursor: { x: number; y: number; hidden?: boolean }
  lines: TerminalSpan[][]
}

/** 输入载荷，对应 proto.TerminalInput */
export interface TerminalInput {
  text?: string
  keys?: string[]
  paste?: boolean
}

/** 开终端载荷，对应 proto.TerminalOpen */
export interface TerminalOpen {
  session_id: string
  command?: string
  private?: boolean
  cols?: number
  rows?: number
}

/** 控制动作，对应 proto.TerminalControl */
export type TerminalControlAction = "agent" | "user" | "kill"

/** ANSI 0-15 标准色，与常见终端主题一致 */
const ANSI_COLORS = [
  "#000000", "#cd3131", "#0dbc79", "#e5e510",
  "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
  "#666666", "#f14c4c", "#23d18b", "#f5f543",
  "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
]

/** 256 色立方体的色阶 */
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255]

/**
 * ansiColor
 * 参数：color 服务端片段颜色（#rrggbb 或 ANSI 调色板索引）
 * 核心流程：#rrggbb 直接返回；0-15 取标准色、16-231 解 6x6x6 立方体、232-255 取灰阶；非法值返回空串
 */
function ansiColor(color: string | undefined): string {
  if (!color) return ""
  if (color.startsWith("#")) return color
  const index = Number(color)
  if (!Number.isInteger(index) || index < 0 || index > 255) return ""
  if (index < 16) return ANSI_COLORS[index]
  if (index < 232) {
    const cube = index - 16
    const r = CUBE_LEVELS[Math.floor(cube / 36)]
    const g = CUBE_LEVELS[Math.floor(cube / 6) % 6]
    const b = CUBE_LEVELS[cube % 6]
    return `rgb(${r}, ${g}, ${b})`
  }
  const gray = 8 + (index - 232) * 10
  return `rgb(${gray}, ${gray}, ${gray})`
}

/**
 * terminalSpanStyle
 * 参数：span 屏幕片段
 * 核心流程：把前景/背景色与粗体、斜体等样式标志映射为 CSS 样式对象
 */
export function terminalSpanStyle(span: TerminalSpan): JSX.CSSProperties {
  const style: JSX.CSSProperties = {}
  const fg = ansiColor(span.fg)
  const bg = ansiColor(span.bg)
  if (fg) style.color = fg
  if (bg) style["background-color"] = bg
  if (span.bold) style["font-weight"] = "bold"
  if (span.faint) style.opacity = "0.6"
  if (span.italic) style["font-style"] = "italic"
  if (span.underline) style["text-decoration"] = "underline"
  if (span.strikethrough) style["text-decoration"] = "line-through"
  return style
}

/**
 * terminalPath
 * 参数：wsId workspace ID；tid 终端 ID（可选）
 * 核心流程：拼出 /workspaces/{wsId}/terminals[/tid] 路径
 */
function terminalPath(wsId: string, tid?: string): string {
  const base = `/workspaces/${encodeURIComponent(wsId)}/terminals`
  return tid ? `${base}/${encodeURIComponent(tid)}` : base
}

/**
 * listTerminals
 * 参数：wsId workspace ID；opts 请求选项
 * 核心流程：GET /terminals 拉取服务端托管的终端列表
 */
export function listTerminals(wsId: string, opts?: RequestOptions): Promise<HostedTerminal[]> {
  return httpGet<HostedTerminal[]>(terminalPath(wsId), opts)
}

/**
 * openTerminal
 * 参数：wsId workspace ID；req 开终端请求（会话、命令、尺寸）；opts 请求选项
 * 核心流程：POST /terminals 创建用户终端并返回其元数据
 */
export function openTerminal(
  wsId: string,
  req: TerminalOpen,
  opts?: RequestOptions,
): Promise<HostedTerminal> {
  return httpPost<HostedTerminal>(terminalPath(wsId), req, opts)
}

/**
 * getTerminalScreen
 * 参数：wsId workspace ID；tid 终端 ID；after 已知版本号；wait 最长等待秒数；opts 请求选项
 * 核心流程：GET /terminals/{tid}/screen?after=&wait= 长轮询获取下一版屏幕快照
 */
export function getTerminalScreen(
  wsId: string,
  tid: string,
  after: number,
  wait: number,
  opts?: RequestOptions,
): Promise<TerminalScreen> {
  return httpGet<TerminalScreen>(
    `${terminalPath(wsId, tid)}/screen?after=${after}&wait=${wait}`,
    opts,
  )
}

/**
 * sendTerminalInput
 * 参数：wsId workspace ID；tid 终端 ID；input 文本/命名键；opts 请求选项
 * 核心流程：POST /terminals/{tid}/input 把用户输入送给服务端终端
 */
export function sendTerminalInput(
  wsId: string,
  tid: string,
  input: TerminalInput,
  opts?: RequestOptions,
): Promise<void> {
  return httpPost<void>(`${terminalPath(wsId, tid)}/input`, input, opts)
}

/**
 * resizeTerminal
 * 参数：wsId workspace ID；tid 终端 ID；cols 列数；rows 行数；opts 请求选项
 * 核心流程：POST /terminals/{tid}/resize 同步服务端终端尺寸
 */
export function resizeTerminal(
  wsId: string,
  tid: string,
  cols: number,
  rows: number,
  opts?: RequestOptions,
): Promise<void> {
  return httpPost<void>(`${terminalPath(wsId, tid)}/resize`, { cols, rows }, opts)
}

/**
 * controlTerminal
 * 参数：wsId workspace ID；tid 终端 ID；action agent/user/kill；opts 请求选项
 * 核心流程：POST /terminals/{tid}/control 切换键盘归属或结束终端程序
 */
export function controlTerminal(
  wsId: string,
  tid: string,
  action: TerminalControlAction,
  opts?: RequestOptions,
): Promise<void> {
  return httpPost<void>(`${terminalPath(wsId, tid)}/control`, { action }, opts)
}
