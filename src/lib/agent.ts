/**
 * agent.ts
 * 核心流程：agent 链路六个接口的对接层 ——
 *           initAgent         POST /workspaces/{id}/agent/init（body 可选，成功 200 无响应体）
 *           getAgent          GET  /workspaces/{id}/agent → proto.AgentInfo
 *           sendMessage       POST /workspaces/{id}/agent（202 受理，run 与 HTTP 连接解耦，输出走 SSE）
 *           cancel            POST /workspaces/{id}/agent/sessions/{sid}/cancel
 *           runShell          POST /workspaces/{id}/agent/sessions/{sid}/shell → proto.ShellCommandResponse
 *           setCurrentSession POST /workspaces/{id}/current-session?client_id=（空 session_id 即清除）
 */
import { httpGet, httpPost } from "./http"
import { getClientId, randomUuid } from "./clientId"

/** 对应 proto.AgentInfo（internal/proto/proto.go），UI 只读取就绪/忙碌与模型名 */
export interface AgentInfo {
  is_busy: boolean
  is_ready: boolean
  model: { id: string; name: string }
  model_cfg: { model?: string; provider?: string; reasoning_effort?: string }
}

/**
 * 附件：两种传法 —
 *   1. @ 文件引用：只传 file_path，后端按路径读取（见 backend/files.go）
 *   2. 粘贴/拖拽图片：传 mime_type + content（base64，不含 data: 前缀），无需落盘
 */
export interface AgentAttachment {
  file_path?: string
  file_name?: string
  mime_type?: string
  content?: string
}

/** POST /agent 请求体，对应 proto.AgentMessage（后端只解码需要的字段） */
export interface SendMessageInput {
  session_id: string
  prompt: string
  /** 空串表示插队：忙碌时并入当前回合的下一步（工具调用结束后立即生效） */
  run_id: string
  attachments?: AgentAttachment[]
}

/**
 * newRunId
 * 参数：无
 * 核心流程：生成本次 agent run 的关联 ID，后端原样 echo 回 RunComplete 事件
 */
export function newRunId(): string {
  return randomUuid()
}

/**
 * initAgent
 * 参数：wsId workspace ID；interactive 是否交互模式（Web 端默认 true）
 * 核心流程：POST /agent/init 触发 agent 初始化；后端不返回响应体，仅以状态码表示成败。
 *           交互模式挂 agent_dispatch（异步下发子 agent），无交互模式挂阻塞式 agent；
 *           Web 端能接收子 agent 的后续报告，因此按交互模式初始化
 */
export async function initAgent(wsId: string, interactive = true): Promise<void> {
  await httpPost(`/workspaces/${encodeURIComponent(wsId)}/agent/init`, { interactive })
}

/**
 * getAgent
 * 参数：wsId workspace ID
 * 核心流程：GET /agent，返回工作区级 AgentInfo（is_ready / is_busy / 当前模型）
 */
export async function getAgent(wsId: string): Promise<AgentInfo> {
  return httpGet<AgentInfo>(`/workspaces/${encodeURIComponent(wsId)}/agent`)
}

/**
 * sendMessage
 * 参数：wsId workspace ID；input 携带 session_id / prompt / run_id
 * 核心流程：POST /agent（handlePostWorkspaceAgent），202 表示受理；
 *           run_id 为空时后端按插队处理（忙碌会话在下一步折叠），
 *           非空时作为独立 run 的完成事件关联 ID
 */
export async function sendMessage(wsId: string, input: SendMessageInput): Promise<void> {
  await httpPost(`/workspaces/${encodeURIComponent(wsId)}/agent`, {
    session_id: input.session_id,
    run_id: input.run_id,
    prompt: input.prompt,
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
  })
}

/**
 * cancel
 * 参数：wsId workspace ID；sid 会话 ID
 * 核心流程：POST /agent/sessions/{sid}/cancel，中断该会话在跑的 run；
 *           handler 不读请求体，传空对象仅为满足 POST 形参
 */
export async function cancel(wsId: string, sid: string): Promise<void> {
  await httpPost(`/workspaces/${encodeURIComponent(wsId)}/agent/sessions/${encodeURIComponent(sid)}/cancel`, {})
}

/** 对应 proto.ShellCommandResponse：stdout/stderr 合并后的输出 + 退出码（无独立 stderr 字段） */
export interface ShellCommandResponse {
  output: string
  exit_code: number
}

/**
 * runShell
 * 参数：wsId workspace ID；sid 会话 ID；command 待执行的 shell 命令
 * 核心流程：POST agent/sessions/{sid}/shell（handlePostWorkspaceAgentSessionShell），
 *           后端在工作区目录同步执行并返回合并输出与退出码
 */
export async function runShell(wsId: string, sid: string, command: string): Promise<ShellCommandResponse> {
  return httpPost<ShellCommandResponse>(
    `/workspaces/${encodeURIComponent(wsId)}/agent/sessions/${encodeURIComponent(sid)}/shell`,
    { session_id: sid, command },
  )
}

/**
 * setCurrentSession
 * 参数：wsId workspace ID；sid 当前查看的会话 ID，null 表示清除（回到落地页语义）
 * 核心流程：POST /current-session?client_id=（requireClientID 校验 UUID），
 *           permission/question 等会话作用域事件按此路由投递
 */
export async function setCurrentSession(wsId: string, sid: string | null): Promise<void> {
  const cid = encodeURIComponent(getClientId())
  await httpPost(`/workspaces/${encodeURIComponent(wsId)}/current-session?client_id=${cid}`, {
    session_id: sid ?? "",
  })
}

/** 对应 proto.AgentInfo：除就绪/忙碌/模型外还带当前活跃 agent（coder / plan） */
export interface AgentInfoFull extends AgentInfo {
  main_agent?: string
}

/**
 * getAgentFull
 * 参数：wsId workspace ID
 * 核心流程：GET /agent，连同 main_agent 字段一起返回，供模式开关判断当前是否 plan
 */
export async function getAgentFull(wsId: string): Promise<AgentInfoFull> {
  return httpGet<AgentInfoFull>(`/workspaces/${encodeURIComponent(wsId)}/agent`)
}

/** 对应 proto.AgentSession：model_cfg 为后端按会话 pin/上一条回复/默认解析出的实际模型 */
export interface AgentSession {
  id: string
  title?: string
  is_busy: boolean
  model?: { id?: string; name?: string }
  model_cfg?: { model?: string; provider?: string; reasoning_effort?: string; think?: boolean }
}

/**
 * getAgentSession
 * 参数：wsId workspace ID；sid 会话 ID
 * 核心流程：GET /agent/sessions/{sid}，读取该会话实际使用的模型（model_cfg）；
 *           后端优先会话 pin，其次上一条 assistant 回复的模型，最后才是工作区默认
 */
export async function getAgentSession(wsId: string, sid: string): Promise<AgentSession> {
  return httpGet<AgentSession>(`/workspaces/${encodeURIComponent(wsId)}/agent/sessions/${encodeURIComponent(sid)}`)
}

/**
 * setMainAgent
 * 参数：wsId workspace ID；agentId "coder" 或 "plan"
 * 核心流程：POST /agent/main 切换工作区活跃 agent；agent 运行中后端返回 409
 */
export async function setMainAgent(wsId: string, agentId: "coder" | "plan"): Promise<void> {
  await httpPost(`/workspaces/${encodeURIComponent(wsId)}/agent/main`, { agent_id: agentId })
}

/**
 * updateAgent
 * 参数：wsId workspace ID
 * 核心流程：POST /agent/update 按新活跃 agent 重新加载模型配置（切换 plan/coder 后调用）
 */
export async function updateAgent(wsId: string): Promise<void> {
  await httpPost(`/workspaces/${encodeURIComponent(wsId)}/agent/update`, {})
}
