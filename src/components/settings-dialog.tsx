/**
 * settings-dialog.tsx
 * 参数：ws 当前工作区；onClose 关闭；onToast 轻提示
 * 核心流程：设置弹窗（对齐 opencode 设置面板结构）：
 *           Appearance 主题切换 / Workspace 信息 / Notifications 通知档位 /
 *           Permissions YOLO 开关 / Model 选择 / Skills 开关 / MCP 开关
 */
import { createEffect, createSignal, For, Show } from "solid-js"
import type { Workspace } from "../lib/workspaces"
import { getSkip, setSkip } from "../lib/permissions"
import {
  listMcp,
  listMcpDisabled,
  listSkills,
  listSkillsDisabled,
  setMcpDisabled,
  setSkillDisabled,
  type McpState,
  type SkillInfo,
} from "../lib/diagnostics"
import ThemeSelect from "./theme-select"
import { rememberYolo } from "../lib/workspace-store"
import ModelSelect from "./model-select"
import { notifyLevel, setNotifyLevel, type NotifyLevel } from "../lib/notifications"

/** 通知档位：全部 / 仅报错 / 关闭，与 lib/notifications 的 NotifyLevel 一一对应 */
const LEVELS: { value: NotifyLevel; label: string }[] = [
  { value: "full", label: "All" },
  { value: "important", label: "Errors" },
  { value: "off", label: "Off" },
]

/**
 * withMember
 * 参数：prev 原集合；name 目标名称；member 是否加入
 * 核心流程：返回新 Set 以触发 Solid 响应式更新，不改动原集合
 */
function withMember(prev: Set<string>, name: string, member: boolean): Set<string> {
  const next = new Set(prev)
  if (member) next.add(name)
  else next.delete(name)
  return next
}

export default function SettingsDialog(props: {
  ws: Workspace | undefined
  onClose: () => void
  onToast: (msg: string) => void
}) {
  const [yolo, setYolo] = createSignal<boolean | undefined>(undefined)
  const [yoloPending, setYoloPending] = createSignal(false)
  const [skills, setSkills] = createSignal<SkillInfo[]>([])
  const [mcp, setMcp] = createSignal<McpState[]>([])
  const [skillsDisabled, setSkillsDisabledState] = createSignal<Set<string>>(new Set<string>())
  const [mcpDisabled, setMcpDisabledState] = createSignal<Set<string>>(new Set<string>())
  const [skillPending, setSkillPending] = createSignal<Set<string>>(new Set<string>())
  const [mcpPending, setMcpPending] = createSignal<Set<string>>(new Set<string>())
  // 工作区切换序号：异步响应回来时序号不一致则丢弃，避免旧工作区覆盖新状态
  let loadSeq = 0

  createEffect(() => {
    // 选中工作区时加载 YOLO 状态、Skills 与 MCP 列表及禁用集合
    const wsId = props.ws?.id
    const wsPath = props.ws?.path
    const seq = ++loadSeq
    setSkills([])
    setMcp([])
    setSkillsDisabledState(new Set<string>())
    setMcpDisabledState(new Set<string>())
    setSkillPending(new Set<string>())
    setMcpPending(new Set<string>())
    if (!wsId) {
      setYolo(undefined)
      return
    }
    void getSkip(wsId)
      .then((skip) => {
        if (seq !== loadSeq) return
        setYolo(skip)
        if (wsPath) rememberYolo(wsPath, skip)
      })
      .catch(() => {
        if (seq === loadSeq) setYolo(false)
      })
    void listSkills(wsId)
      .then((items) => {
        if (seq === loadSeq) setSkills(items)
      })
      .catch(() => {
        if (seq === loadSeq) setSkills([])
      })
    void listSkillsDisabled(wsId)
      .then((names) => {
        if (seq === loadSeq) setSkillsDisabledState(new Set(names))
      })
      .catch(() => {
        if (seq === loadSeq) setSkillsDisabledState(new Set<string>())
      })
    void listMcp(wsId)
      .then((items) => {
        if (seq === loadSeq) setMcp(items)
      })
      .catch(() => {
        if (seq === loadSeq) setMcp([])
      })
    void listMcpDisabled(wsId)
      .then((names) => {
        if (seq === loadSeq) setMcpDisabledState(new Set(names))
      })
      .catch(() => {
        if (seq === loadSeq) setMcpDisabledState(new Set<string>())
      })
  })

  /**
   * toggleYolo
   * 核心流程：乐观切换 YOLO → POST skip；失败回滚并 toast
   */
  async function toggleYolo() {
    const wsId = props.ws?.id
    if (!wsId || yoloPending() || yolo() === undefined) return
    const prev = yolo() === true
    setYolo(!prev)
    setYoloPending(true)
    try {
      await setSkip(wsId, !prev)
      // 同步写入按项目路径的缓存：workspace 被回收重建后可回填
      if (props.ws?.path) rememberYolo(props.ws.path, !prev)
    } catch {
      setYolo(prev)
      props.onToast("Failed to update permissions")
    }
    setYoloPending(false)
  }

  /**
   * toggleSkill
   * 参数：name 技能名（与后端的 name 字段对应，不是 id）
   * 核心流程：乐观切换禁用状态 → POST /skills/disabled；失败回滚并 toast
   */
  async function toggleSkill(name: string) {
    const wsId = props.ws?.id
    if (!wsId || skillPending().has(name)) return
    const seq = loadSeq
    const disabled = skillsDisabled().has(name)
    const nextDisabled = !disabled
    setSkillsDisabledState((cur) => withMember(cur, name, nextDisabled))
    setSkillPending((cur) => withMember(cur, name, true))
    try {
      await setSkillDisabled(wsId, name, nextDisabled)
    } catch {
      if (seq === loadSeq) {
        setSkillsDisabledState((cur) => withMember(cur, name, disabled))
        props.onToast?.("Failed to update skill")
      }
    }
    if (seq === loadSeq) setSkillPending((cur) => withMember(cur, name, false))
  }

  /**
   * toggleMcp
   * 参数：name MCP server 名
   * 核心流程：乐观切换仓库级禁用覆盖 → POST /mcp/disabled；失败回滚并 toast
   */
  async function toggleMcp(name: string) {
    const wsId = props.ws?.id
    if (!wsId || mcpPending().has(name)) return
    const seq = loadSeq
    const disabled = mcpDisabled().has(name)
    const nextDisabled = !disabled
    setMcpDisabledState((cur) => withMember(cur, name, nextDisabled))
    setMcpPending((cur) => withMember(cur, name, true))
    try {
      await setMcpDisabled(wsId, name, nextDisabled)
    } catch {
      if (seq === loadSeq) {
        setMcpDisabledState((cur) => withMember(cur, name, disabled))
        props.onToast?.("Failed to update MCP server")
      }
    }
    if (seq === loadSeq) setMcpPending((cur) => withMember(cur, name, false))
  }

  return (
    <div class="fixed inset-0 z-40 flex items-center justify-center bg-black/50 px-4" onClick={props.onClose}>
      <div
        class="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-[10px] border border-edge bg-base shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="flex shrink-0 items-center justify-between border-b border-edge px-4 py-3">
          <h2 class="text-[15px] font-semibold text-text">Settings</h2>
          <button
            type="button"
            aria-label="Close settings"
            class="flex size-7 items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-raised hover:text-text"
            onClick={props.onClose}
          >
            <svg viewBox="0 0 16 16" class="size-4" fill="none" stroke="currentColor" stroke-width="1.5">
              <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round" />
            </svg>
          </button>
        </div>

        <div class="flex flex-col gap-4 overflow-y-auto p-4">
          <section class="flex flex-col gap-2">
            <span class="text-[11px] font-medium uppercase tracking-wide text-faint">Appearance</span>
            <div class="flex items-center justify-between rounded-lg border border-edge px-3 py-2">
              <span class="text-[13px] text-text">Theme</span>
              <div class="w-[240px] max-w-[60%]">
                <ThemeSelect trigger="field" />
              </div>
            </div>
          </section>

          <section class="flex flex-col gap-2">
            <span class="text-[11px] font-medium uppercase tracking-wide text-faint">Workspace</span>
            <div class="rounded-lg border border-edge px-3 py-2">
              <Show when={props.ws} fallback={<span class="text-[12px] text-faint">No project selected</span>}>
                {(ws) => (
                  <div class="flex flex-col gap-0.5">
                    <span class="truncate text-[13px] text-text" title={ws().path}>
                      {ws().path}
                    </span>
                    <span class="truncate text-[11px] text-faint">{ws().id}</span>
                  </div>
                )}
              </Show>
            </div>
          </section>

          <section class="flex flex-col gap-2">
            <span class="text-[11px] font-medium uppercase tracking-wide text-faint">Notifications</span>
            <div class="flex items-center justify-between gap-2 rounded-lg border border-edge px-3 py-2">
              <div class="flex min-w-0 flex-col">
                <span class="text-[13px] text-text">Mascot bubbles</span>
                <span class="text-[11px] text-faint">Finished-run alerts from the mascot</span>
              </div>
              <div class="flex shrink-0 rounded-[7px] border border-edge p-0.5">
                <For each={LEVELS}>
                  {(level) => (
                    <button
                      type="button"
                      class="rounded-[5px] px-2 py-0.5 text-[11px] font-medium transition-colors"
                      classList={{
                        "bg-raised text-text": notifyLevel() === level.value,
                        "text-muted hover:text-text": notifyLevel() !== level.value,
                      }}
                      aria-pressed={notifyLevel() === level.value}
                      onClick={() => setNotifyLevel(level.value)}
                    >
                      {level.label}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </section>

          <Show when={props.ws}>
            <section class="flex flex-col gap-2">
              <span class="text-[11px] font-medium uppercase tracking-wide text-faint">Permissions</span>
              <div class="flex items-center justify-between rounded-lg border border-edge px-3 py-2">
                <div class="flex min-w-0 flex-col">
                  <span class="text-[13px] text-text">YOLO mode</span>
                  <span class="text-[11px] text-faint">Skip permission prompts</span>
                </div>
                <button
                  type="button"
                  disabled={yoloPending() || yolo() === undefined}
                  class="flex rounded-[7px] border px-2.5 py-1 text-[12px] font-medium transition-colors disabled:opacity-40"
                  classList={{
                    "border-[#f5a623]/60 bg-[#f5a623]/10 text-[#f5a623]": yolo() === true,
                    "border-edge text-muted hover:bg-raised": yolo() !== true,
                  }}
                  aria-pressed={yolo() === true}
                  onClick={() => void toggleYolo()}
                >
                  {yolo() === true ? "On" : "Off"}
                </button>
              </div>
            </section>

            <section class="flex flex-col gap-2">
              <span class="text-[11px] font-medium uppercase tracking-wide text-faint">Model</span>
              <div class="flex items-center justify-between rounded-lg border border-edge px-2 py-1.5">
                <ModelSelect wsId={props.ws!.id} onToast={props.onToast} />
                <span class="pr-1 text-[11px] text-faint">large</span>
              </div>
            </section>

            <section class="flex flex-col gap-2">
              <span class="text-[11px] font-medium uppercase tracking-wide text-faint">Skills</span>
              <div class="flex flex-col gap-1 rounded-lg border border-edge px-3 py-2">
                <span class="text-[12px] text-muted">{skills().length} available</span>
                <Show
                  when={skills().length > 0}
                  fallback={<span class="text-[12px] text-faint">No skills</span>}
                >
                  <For each={skills()}>
                    {(s) => (
                      <div class="flex items-center justify-between gap-2 py-0.5">
                        <span class="truncate text-[12px] text-text" title={s.name}>
                          {s.name}
                        </span>
                        <button
                          type="button"
                          disabled={skillPending().has(s.name)}
                          aria-pressed={!skillsDisabled().has(s.name)}
                          class="flex shrink-0 rounded-[7px] border px-2.5 py-1 text-[12px] font-medium transition-colors disabled:opacity-40"
                          classList={{
                            "border-[#f5a623]/60 bg-[#f5a623]/10 text-[#f5a623]": !skillsDisabled().has(s.name),
                            "border-edge text-muted hover:bg-raised": skillsDisabled().has(s.name),
                          }}
                          onClick={() => void toggleSkill(s.name)}
                        >
                          {skillsDisabled().has(s.name) ? "Off" : "On"}
                        </button>
                      </div>
                    )}
                  </For>
                </Show>
              </div>
            </section>

            <section class="flex flex-col gap-2">
              <span class="text-[11px] font-medium uppercase tracking-wide text-faint">MCP</span>
              <div class="flex flex-col gap-1 rounded-lg border border-edge px-3 py-2">
                <Show
                  when={mcp().length > 0}
                  fallback={<span class="text-[12px] text-faint">No MCP servers</span>}
                >
                  <For each={mcp()}>
                    {(s) => (
                      <div class="flex items-center justify-between gap-2 py-0.5">
                        <div class="flex min-w-0 flex-col">
                          <span class="truncate text-[12px] text-text" title={s.name}>
                            {s.name}
                          </span>
                          <span class="truncate text-[11px] text-faint">{s.state}</span>
                        </div>
                        <button
                          type="button"
                          disabled={mcpPending().has(s.name)}
                          aria-pressed={!mcpDisabled().has(s.name)}
                          class="flex shrink-0 rounded-[7px] border px-2.5 py-1 text-[12px] font-medium transition-colors disabled:opacity-40"
                          classList={{
                            "border-[#f5a623]/60 bg-[#f5a623]/10 text-[#f5a623]": !mcpDisabled().has(s.name),
                            "border-edge text-muted hover:bg-raised": mcpDisabled().has(s.name),
                          }}
                          onClick={() => void toggleMcp(s.name)}
                        >
                          {mcpDisabled().has(s.name) ? "Off" : "On"}
                        </button>
                      </div>
                    )}
                  </For>
                </Show>
              </div>
            </section>
          </Show>
        </div>
      </div>
    </div>
  )
}
