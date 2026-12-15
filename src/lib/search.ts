/**
 * search.ts
 * 参数：无
 * 核心流程：跨会话消息搜索接口 —— GET /workspaces/{id}/messages/search?q=&limit=，
 *           返回命中的消息（含所属会话标题），供消息搜索浮层渲染
 */
import { httpGet } from "./http"
import type { SessionMessage } from "./sessions"

/** 对应 proto.MessageSearchResult：命中消息 + 所属会话标题 */
export interface MessageSearchResult {
  message: SessionMessage
  session_title?: string
}

/**
 * searchMessages
 * 参数：wsId workspace ID；query 搜索词；limit 最大条数
 * 核心流程：GET /messages/search，空查询直接返回空数组不发请求
 */
export async function searchMessages(wsId: string, query: string, limit = 50): Promise<MessageSearchResult[]> {
  const q = query.trim()
  if (!q) return []
  const params = new URLSearchParams({ q, limit: String(limit) })
  const data = await httpGet<MessageSearchResult[] | null>(
    `/workspaces/${encodeURIComponent(wsId)}/messages/search?${params.toString()}`,
  )
  return data ?? []
}
