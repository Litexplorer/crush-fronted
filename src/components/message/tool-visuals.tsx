/**
 * tool-visuals.tsx
 * 核心流程：工具卡片的公共展示逻辑 ——
 *           toolIcon      按工具名选择图标
 *           toolSummary   按工具类型提取一行摘要（agent 取任务首行，不再回退原始 JSON）
 *           formatJson    展开态的 input JSON 格式化
 */

import type { JSX } from "solid-js"

/**
 * parseToolInput
 * 参数：inputRaw tool_call.input（JSON 字符串）
 * 核心流程：尝试 JSON.parse 为对象；失败或空则返回空对象（摘要走原始字符串兜底）
 */
export function parseToolInput(inputRaw: string | undefined): Record<string, unknown> {
  if (!inputRaw) return {}
  try {
    const parsed = JSON.parse(inputRaw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // 非 JSON：由摘要逻辑按原始字符串处理
  }
  return {}
}

/**
 * toolIcon
 * 参数：name 工具名
 * 核心流程：按工具名选图标（bash→终端、edit/write→文件、其余→扳手）
 */
export function toolIcon(name: string): JSX.Element {
  const lower = name.toLowerCase()
  if (lower.includes("bash") || lower.includes("shell")) {
    return (
      <svg viewBox="0 0 16 16" class="size-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M2.5 4h11v8h-11z" stroke-linejoin="round" />
        <path d="m4.5 6.5 2 1.75-2 1.75M8 10.25h3.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    )
  }
  if (/^(view)$/.test(lower)) {
    return (
      <svg viewBox="0 0 16 16" class="size-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4S1.5 8 1.5 8Z" stroke-linejoin="round" />
        <circle cx="8" cy="8" r="2" />
      </svg>
    )
  }
  if (/edit|write|multiedit|patch/.test(lower)) {
    return (
      <svg viewBox="0 0 16 16" class="size-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M9.5 2.5H4A1.5 1.5 0 0 0 2.5 4v8A1.5 1.5 0 0 0 4 13.5h8A1.5 1.5 0 0 0 13.5 12V6.5" stroke-linecap="round" />
        <path d="m6.5 9.5 6-6 1.5 1.5-6 6H6.5z" stroke-linejoin="round" />
      </svg>
    )
  }
  if (/^agent(_|$)/.test(lower)) {
    return (
      <svg viewBox="0 0 16 16" class="size-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.5">
        <circle cx="8" cy="4.5" r="2" />
        <circle cx="4" cy="11.5" r="1.5" />
        <circle cx="12" cy="11.5" r="1.5" />
        <path d="M8 6.5v3M5.2 10.3 7 8.5M10.8 10.3 9 8.5" stroke-linecap="round" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 16 16" class="size-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.5">
      <path
        d="M9.7 4.3a2.8 2.8 0 0 0-3.7 3.4L2.6 11a1.5 1.5 0 1 0 2.1 2.1l3.3-3.4a2.8 2.8 0 0 0 3.4-3.7L9.9 7.5 8.2 5.8z"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  )
}

/**
 * isMcpTool
 * 参数：name 工具名
 * 核心流程：MCP 工具由服务端命名为 mcp_<server>_<tool>（部分实现用双下划线），
 *           另有读取 MCP 资源的内建工具 list_mcp_resources / read_mcp_resource
 */
export function isMcpTool(name: string): boolean {
  return /^mcp[_-]/i.test(name) || /^(list|read)_mcp_/i.test(name)
}

/**
 * mcpToolName
 * 参数：name 工具名
 * 核心流程：去掉 mcp_ 前缀与双下划线分隔，得到可读的服务名·工具名
 */
export function mcpToolName(name: string): string {
  return name.replace(/^mcp[_-]+/i, "").replace(/__/g, " · ")
}

/**
 * toolSummary
 * 参数：name 工具名；inputRaw 原始 input 字符串
 * 核心流程：bash 取 command 首行；edit/write 取文件名；
 *           agent 取 prompt 首个非空行；其余取原始字符串前 80 字符
 */
export function toolSummary(name: string, inputRaw: string | undefined): string {
  const lower = name.toLowerCase()
  const input = parseToolInput(inputRaw)
  if (lower.includes("bash") || lower.includes("shell")) {
    const command = input.command
    if (typeof command === "string" && command) {
      // 命令已在卡片内常显：头部优先展示 description 作为扼要，缺失时回退首行
      const description = input.description
      if (typeof description === "string" && description.trim()) return truncate(description.trim(), 80)
      const firstLine = command.split("\n")[0] ?? command
      return truncate(firstLine, 80)
    }
  }
  if (/(edit|write|multiedit|patch)/.test(lower)) {
    const filePath = input.file_path ?? input.path
    if (typeof filePath === "string" && filePath) {
      const fileName = filePath.split("/").pop() ?? filePath
      return fileName + (filePath.includes("/") ? `  ·  ${filePath}` : "")
    }
  }
  // view：文件名/路径 + 读取位置，与 TUI 卡片标题一致
  if (lower === "view") {
    const filePath = input.file_path ?? input.path
    if (typeof filePath === "string" && filePath) {
      const fileName = filePath.split("/").pop() ?? filePath
      const offset = typeof input.offset === "number" ? input.offset : 0
      const limit = typeof input.limit === "number" ? input.limit : 0
      const position = offset || limit ? `  (${[offset ? `offset=${offset}` : "", limit ? `limit=${limit}` : ""].filter(Boolean).join(", ")})` : ""
      return fileName + (filePath.includes("/") ? `  ·  ${filePath}` : "") + position
    }
  }
  if (lower === "agent" || lower === "agent_dispatch") {
    const label = input.label
    const prompt = input.prompt
    const access = typeof input.access === "string" ? input.access : ""
    const suffix = access ? ` · ${access}` : ""
    if (typeof label === "string" && label.trim()) return truncate(label.trim(), 60) + suffix
    if (typeof prompt === "string" && prompt) {
      const firstLine = prompt.split("\n").map((line) => line.trim()).find((line) => line.length > 0)
      if (firstLine) return truncate(firstLine, 80) + suffix
    }
    return access || "…"
  }
  // agent_send / agent_status / agent_stop：头部标出寻址用的子 agent 名字
  if (lower === "agent_send" || lower === "agent_status" || lower === "agent_stop") {
    const target = input.label ?? input.name ?? input.task_id
    if (typeof target === "string" && target.trim()) {
      const targetLabel = truncate(target.trim(), lower === "agent_send" ? 42 : 80)
      if (lower === "agent_send" && typeof input.message === "string") {
        const message = input.message.replace(/\s+/g, " ").trim()
        if (message) return `${targetLabel} · ${truncate(message, 64)}`
      }
      return targetLabel
    }
  }
  // MCP：参数已在卡片内常显，头部只标出服务名与工具名，不再回退原始 JSON
  if (isMcpTool(name)) return truncate(mcpToolName(name), 80)
  const raw = (inputRaw ?? "").trim()
  if (!raw) return "…"
  return truncate(raw, 80)
}

/** 工具类型展示名：已知工具用固定写法，其它（MCP 等）首字母大写 */
const TOOL_LABELS: Record<string, string> = {
  bash: "Bash",
  shell: "Shell",
  view: "View",
  ls: "LS",
  glob: "Glob",
  grep: "Grep",
  file_finder: "Files",
  write: "Write",
  edit: "Edit",
  multiedit: "Multi-Edit",
  apply_patch: "Patch",
  fetch: "Fetch",
  web_fetch: "WebFetch",
  web_search: "WebSearch",
  download: "Download",
  sourcegraph: "Sourcegraph",
  todos: "Todos",
  question: "Question",
  agent: "Agent",
  agent_dispatch: "Agent Dispatch",
  agent_send: "Agent Send",
  agent_status: "Agent Status",
  agent_stop: "Agent Stop",
  agentic_fetch: "AgentFetch",
  job_output: "Job Output",
  job_kill: "Job Kill",
  lsp_symbols: "Symbols",
  lsp_definition: "Definition",
  lsp_references: "References",
  lsp_rename: "Rename",
  lsp_call_hierarchy: "Call Hierarchy",
  lsp_diagnostics: "Diagnostics",
  lsp_restart: "LSP Restart",
}

/**
 * toolLabel
 * 参数：name 工具名
 * 核心流程：查表得到可读类型名（Bash/Write/View…），未收录的工具只把首字母大写
 */
export function toolLabel(name: string): string {
  const key = name.toLowerCase()
  const label = TOOL_LABELS[key]
  if (label) return label
  // MCP 工具名很长（mcp_server_tool），统一压缩成 MCP，避免挤掉右侧摘要
  if (key.startsWith("mcp_") || key.startsWith("mcp-")) return "MCP"
  const words = key.split(/[_-]+/).filter(Boolean)
  const titled = words.map((word) => word[0].toUpperCase() + word.slice(1)).join(" ")
  return titled || name
}

/**
 * toolTone
 * 参数：name 工具名
 * 核心流程：按工具类别给类型名上色 —— 终端绿、编辑橙、读取蓝（accent）、
 *           代理紫、网络青；未知工具用常规灰
 */
export function toolTone(name: string): string {
  const key = name.toLowerCase()
  if (key === "bash" || key.includes("shell")) return "text-[#3fb950]"
  if (/(edit|write|multiedit|patch)/.test(key)) return "text-[#f5a623]"
  if (/(view|glob|grep|find)/.test(key) || key === "ls") return "text-accent"
  if (/(agent|task|question|todos)/.test(key)) return "text-[#b48ead]"
  if (/(fetch|web|download|sourcegraph)/.test(key)) return "text-[#5bc0de]"
  return "text-muted"
}

/**
 * formatJson
 * 参数：inputRaw 原始字符串
 * 核心流程：可解析则两空格缩进格式化，否则原样返回
 */
export function formatJson(inputRaw: string | undefined): string {
  if (!inputRaw) return "{}"
  try {
    return JSON.stringify(JSON.parse(inputRaw), null, 2)
  } catch {
    return inputRaw
  }
}

/**
 * truncate
 * 参数：text 原文；limit 字符上限
 * 核心流程：超长截断并补省略号
 */
function truncate(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) + "…" : text
}
