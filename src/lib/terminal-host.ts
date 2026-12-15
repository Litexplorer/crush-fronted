/**
 * terminal-host.ts
 * 核心流程：浏览器端终端宿主 —— 接住服务端通过 SSE 转发的 terminal_call，
 *           POST /workspaces/{wsId}/terminal/exec 在本地执行终端操作，
 *           再把结果 POST /workspaces/{wsId}/terminal/result 回传给服务端；
 *           每个 call 独立异步执行，任何失败都回错误结果，避免服务端悬挂
 */
import { getClientId } from "./clientId"
import { httpPost } from "./http"

/** 终端调用专用超时：start/handover/read 可能阻塞数分钟，不能用默认 20s */
const TERMINAL_EXEC_TIMEOUT_MS = 10 * 60 * 1000

/** 服务端转发的终端调用，对应 proto.TerminalCall；params 为透传的 JSON 原始值 */
export interface TerminalCall {
  id: string
  client_id?: string
  session_id: string
  tool_call_id: string
  op: string
  params?: unknown
}

/** 终端执行响应：对应服务端 /terminal/exec 的返回体 */
interface TerminalExecResponse {
  content: string
  metadata?: string
  is_error?: boolean
}

/**
 * errorMessage
 * 参数：err 捕获到的任意异常（本项目 http 层抛 ApiError，形态为 {message}）
 * 核心流程：优先取 message 字符串，否则退化为 String(err)，保证结果里有可读错误文本
 */
function errorMessage(err: unknown): string {
  if (typeof err === "object" && err !== null && "message" in err && typeof err.message === "string") {
    return err.message
  }
  return String(err)
}

/**
 * postResult
 * 参数：wsId workspace ID；callId 对应调用 ID；content 结果文本；metadata 可选元数据；
 *       isError 是否错误结果
 * 核心流程：POST /terminal/result 回传结果；失败仅 warning 不抛出，防止异常逃逸到 SSE 回调外
 */
async function postResult(
  wsId: string,
  callId: string,
  content: string,
  metadata: string | undefined,
  isError: boolean,
): Promise<void> {
  try {
    await httpPost(
      `/workspaces/${encodeURIComponent(wsId)}/terminal/result?client_id=${encodeURIComponent(getClientId())}`,
      { call_id: callId, content, metadata, is_error: isError },
    )
  } catch (err) {
    // 结果回传也失败：服务端会自行超时/清理，这里静默吞掉避免打断 SSE 消费
    console.warn(`[terminal-host] post result failed for call ${callId}:`, errorMessage(err))
  }
}

/**
 * handleTerminalCall
 * 参数：wsId workspace ID；call 服务端转发的 TerminalCall（op 为终端操作类型）
 * 核心流程：cancel 直接忽略 → 其余 op 调用 /terminal/exec（长超时）→
 *           成功把响应作为结果回传 /terminal/result；任一步失败则回传 is_error:true 的错误文本
 */
export async function handleTerminalCall(wsId: string, call: TerminalCall): Promise<void> {
  // 服务端已取消该调用，无需执行也无需回结果
  if (call.op === "cancel") return

  let result: TerminalExecResponse
  try {
    // 在浏览器本地执行终端操作，start/handover/read 最长可能阻塞几分钟
    result = await httpPost<TerminalExecResponse>(
      `/workspaces/${encodeURIComponent(wsId)}/terminal/exec`,
      {
        session_id: call.session_id,
        tool_call_id: call.tool_call_id,
        op: call.op,
        params: call.params,
      },
      { timeoutMs: TERMINAL_EXEC_TIMEOUT_MS },
    )
  } catch (err) {
    // 执行失败：把错误文本作为 is_error 结果回传，保证服务端请求不会悬挂
    await postResult(wsId, call.id, errorMessage(err), undefined, true)
    return
  }

  // 执行成功：原样回传 content/metadata/is_error（缺省视为非错误）
  await postResult(wsId, call.id, result.content ?? "", result.metadata, Boolean(result.is_error))
}
