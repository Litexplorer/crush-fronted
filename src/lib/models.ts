/**
 * models.ts
 * 核心流程：模型选择链路三个接口的对接层 ——
 *           listProviders      GET  /workspaces/{id}/providers → []catwalk.Provider（全量模型目录）
 *           getWorkspaceConfig GET  /workspaces/{id}/config   → config.Config（读 models.large 当前选择）
 *           setModel           POST /workspaces/{id}/config/model（scope 固定 workspace、model_type 固定 large）
 *           另有两个展示辅助：mergeProviders 合并目录与自定义 provider、modelRevision 广播模型变更
 */
import { createSignal } from "solid-js"
import { httpGet, httpPost } from "./http"

/** 对应 catwalk.Model（下拉展示 + 用量占比所需字段） */
export interface ProviderModel {
  id: string
  name: string
  context_window?: number
  default_max_tokens?: number
  can_reason?: boolean
  reasoning_levels?: string[]
  default_reasoning_effort?: string
  /** 新版模型目录：能力按 capabilities 分组，图片能力为 capabilities.vision */
  capabilities?: {
    vision?: boolean
    audio?: boolean
  }
  /** 旧版字段：catwalk.SupportImages 的 JSON 名；仍作为回退兼容 */
  supports_attachments?: boolean
}

/** 对应 catwalk.Provider：id/name + 模型列表（下拉按 provider 分组渲染） */
export interface Provider {
  id: string
  name: string
  models?: ProviderModel[]
}

/** 对应 config.SelectedModel：后端存储的最小模型描述 */
export interface SelectedModel {
  model?: string
  provider?: string
  reasoning_effort?: string
  think?: boolean
}

/** 对应 config.Config：UI 消费 models 与自定义 providers（catwalk 目录之外的本地配置） */
export interface WorkspaceConfig {
  models?: {
    large?: SelectedModel
    small?: SelectedModel
  }
  providers?: Record<string, Provider>
  /** 最近使用模型：后端在切换模型时维护，新→旧排列，最多 10 条 */
  recent_models?: {
    large?: SelectedModel[]
    small?: SelectedModel[]
  }
}

/** setModel 入参：provider/model 必填，reasoning_effort/think 可选（undefined 序列化时省略） */
export interface SetModelInput {
  provider: string
  model: string
  reasoning_effort?: string
  think?: boolean
}

/** scope 常量：config.ScopeWorkspace = 1（int 序列化为数字），固定写 workspace 配置 */
const SCOPE_WORKSPACE = 1

/**
 * listProviders
 * 参数：wsId workspace ID
 * 核心流程：GET /providers，返回可用 provider 目录（含各 provider 的模型清单，供下拉分组渲染）
 */
export async function listProviders(wsId: string): Promise<Provider[]> {
  return httpGet<Provider[]>(`/workspaces/${encodeURIComponent(wsId)}/providers`)
}

/**
 * getWorkspaceConfig
 * 参数：wsId workspace ID
 * 核心流程：GET /config，返回工作区配置；调用方读取 models.large 作为当前模型选择
 */
export async function getWorkspaceConfig(wsId: string): Promise<WorkspaceConfig> {
  return httpGet<WorkspaceConfig>(`/workspaces/${encodeURIComponent(wsId)}/config`)
}

/**
 * setModel
 * 参数：wsId workspace ID；input 携带 provider/model/reasoning_effort/think
 * 核心流程：POST /config/model，body 为 {scope, model_type, model}；
 *           scope 固定 workspace、model_type 固定 large，成功返回 200 无响应体
 */
export async function setModel(wsId: string, input: SetModelInput): Promise<void> {
  await httpPost(`/workspaces/${encodeURIComponent(wsId)}/config/model`, {
    scope: SCOPE_WORKSPACE,
    model_type: "large",
    model: {
      model: input.model,
      provider: input.provider,
      ...(input.reasoning_effort !== undefined ? { reasoning_effort: input.reasoning_effort } : {}),
      ...(input.think !== undefined ? { think: input.think } : {}),
    },
  })
}

/**
 * setSessionModel
 * 参数：wsId workspace ID；sid 当前会话 ID；input 携带 provider/model/reasoning_effort/think
 * 核心流程：POST /agent/sessions/{sid}/model，body 为 {model}；
 *           把当前会话 pin 到该模型，下一轮生效（仅改工作区默认值不会影响已 pin 的会话）
 */
export async function setSessionModel(wsId: string, sid: string, input: SetModelInput): Promise<void> {
  await httpPost(`/workspaces/${encodeURIComponent(wsId)}/agent/sessions/${encodeURIComponent(sid)}/model`, {
    model: {
      model: input.model,
      provider: input.provider,
      ...(input.reasoning_effort !== undefined ? { reasoning_effort: input.reasoning_effort } : {}),
      ...(input.think !== undefined ? { think: input.think } : {}),
    },
  })
}

/**
 * mergeProviders
 * 参数：catalog 后端 provider 目录；configured 工作区配置里的自定义 provider（数组或按 id 索引的表）
 * 核心流程：以 id 归并 —— 目录项在前，配置里的同名 provider 覆盖它（本地接入的 provider 可能不在目录里），
 *           让 Composer 下拉与前缀 + M 浮层共用同一份目录
 */
export function mergeProviders(
  catalog: Provider[],
  configured?: Provider[] | Record<string, Provider>,
): Provider[] {
  const map = new Map<string, Provider>()
  for (const provider of catalog) map.set(provider.id, provider)
  for (const provider of Object.values(configured ?? {})) {
    map.set(provider.id, { id: provider.id, name: provider.name || provider.id, models: provider.models ?? [] })
  }
  return [...map.values()]
}

/**
 * 模型变更版本号
 * 核心流程：任何入口（Composer 下拉、前缀 + M 浮层）切换成功后自增，
 *           其他展示点订阅它重拉 config，避免两处显示的模型不一致
 */
const [modelRevision, setModelRevision] = createSignal(0)

export { modelRevision }

export function bumpModelRevision() {
  setModelRevision((prev) => prev + 1)
}
