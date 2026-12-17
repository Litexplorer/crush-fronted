/**
 * overview.ts
 * 核心流程：总览统计接口的对接层 ——
 *           getOverview           GET    /overview?oldest_limit=
 *           listOverviewSessions  GET    /overview/sessions?path=
 *           deleteOverviewSession DELETE /overview/sessions/{sid}?path=
 *           listOverviewTurns     GET    /overview/sessions/{sid}/turns?path=
 *           deleteOverviewTurns   DELETE /overview/sessions/{sid}/turns?path=&count=
 *           所有时间戳为 Unix 秒，size_bytes 为字节，cost 为美元数值
 */
import { httpDelete, httpGet } from "./http"

/** 全量汇总：workspace / session / 消息 / tokens / 费用 / 磁盘占用 */
export interface OverviewTotals {
  workspaces: number
  live_workspaces: number
  sessions: number
  messages: number
  total_tokens: number
  cost: number
  size_bytes: number
}

/** 单个 workspace 的统计项；paths 为同一 workspace 的别名路径列表 */
export interface OverviewWorkspace {
  path: string
  paths?: string[]
  data_dir: string
  live: boolean
  workspace_id?: string
  session_count: number
  message_count: number
  total_tokens: number
  cost: number
  size_bytes: number
  last_active?: number
  last_accessed?: number
  oldest_session_at?: number
  error?: string
}

/** 总览里的 session 摘要项（展开列表与最久未活跃列表共用） */
export interface OverviewSession {
  id: string
  title: string
  path: string
  data_dir: string
  message_count: number
  total_tokens: number
  cost: number
  created_at: number
  updated_at: number
}

/** GET /v1/overview 响应：采样时间 + 汇总 + 各 workspace + 最旧 session 列表 */
export interface Overview {
  sampled_at: number
  totals: OverviewTotals
  workspaces: OverviewWorkspace[]
  oldest_sessions: OverviewSession[]
}

/**
 * getOverview
 * 参数：oldestLimit 最久未活跃 session 返回条数（默认 30）
 * 核心流程：GET /overview 带 oldest_limit 查询参数，返回完整总览统计
 */
export async function getOverview(oldestLimit = 30): Promise<Overview> {
  return httpGet<Overview>(`/overview?oldest_limit=${oldestLimit}`)
}

/**
 * listOverviewSessions
 * 参数：path workspace 的绝对路径
 * 核心流程：GET /overview/sessions 按 path 查询该 workspace 的 session 列表；
 *           后端可能返回 null，归一为空数组（按 updated_at 升序，最久未活跃在前）
 */
export async function listOverviewSessions(path: string): Promise<OverviewSession[]> {
  const data = await httpGet<OverviewSession[] | null>(`/overview/sessions?path=${encodeURIComponent(path)}`)
  return data ?? []
}

/**
 * deleteOverviewSession
 * 参数：path session 所属 workspace 的绝对路径；sessionId 要删除的 session ID
 * 核心流程：DELETE /overview/sessions/{sid} 并把 path 编码进查询参数；
 *           成功返回 200 无响应体，失败由 http.ts 抛出 ApiError
 */
export async function deleteOverviewSession(path: string, sessionId: string): Promise<void> {
  await httpDelete(
    `/overview/sessions/${encodeURIComponent(sessionId)}?path=${encodeURIComponent(path)}`,
  )
}

/** 会话中的一轮对话：以用户 prompt 开头，包含到下一轮 prompt 前的全部消息 */
export interface OverviewTurn {
  index: number
  anchor_id: string
  prompt: string
  message_count: number
  created_at: number
  updated_at: number
}

/** GET /v1/overview/sessions/{sid}/turns 响应 */
export interface OverviewTurns {
  session_id: string
  title: string
  turn_count: number
  turns: OverviewTurn[]
}

/** DELETE /v1/overview/sessions/{sid}/turns 响应 */
export interface OverviewDeleteTurnsResponse {
  deleted_messages: number
  remaining_turns: number
}

/**
 * listOverviewTurns
 * 参数：path workspace 或项目路径；sessionId 目标会话 ID
 * 核心流程：GET /overview/sessions/{sid}/turns?path= 读取该会话的对话轮次列表（最早在前）
 */
export async function listOverviewTurns(path: string, sessionId: string): Promise<OverviewTurns> {
  const data = await httpGet<OverviewTurns>(
    `/overview/sessions/${encodeURIComponent(sessionId)}/turns?path=${encodeURIComponent(path)}`,
  )
  return { ...data, turns: data.turns ?? [] }
}

/**
 * deleteOverviewTurns
 * 参数：path workspace 或项目路径；sessionId 目标会话 ID；count 删除最早的轮次数
 * 核心流程：DELETE /overview/sessions/{sid}/turns?path=&count= 删除最早的 count 轮对话，
 *           至少保留一轮；成功返回删除消息数与剩余轮次数
 */
export async function deleteOverviewTurns(
  path: string,
  sessionId: string,
  count: number,
): Promise<OverviewDeleteTurnsResponse> {
  return httpDelete<OverviewDeleteTurnsResponse>(
    `/overview/sessions/${encodeURIComponent(sessionId)}/turns?path=${encodeURIComponent(path)}&count=${count}`,
  )
}
