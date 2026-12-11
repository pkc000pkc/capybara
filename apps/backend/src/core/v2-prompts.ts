import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { nativeControlEnvelopeSchema, type PlanProgressBinding } from '#core/runtime-control'
import type { RuntimeControlDecision, RuntimeRequestBinding, RuntimeTaskControl } from '#protocol/runtime-protocol'

export type V2PromptRole = 'constitution' | 'runtime' | 'context-organizer' | 'reflection' | 'dream' | 'child-agent'
const roles: V2PromptRole[] = ['constitution', 'runtime', 'context-organizer', 'reflection', 'dream', 'child-agent']
const promptAssets = Object.fromEntries(roles.map((role) => {
  const content = fs.readFileSync(new URL(`../../templates/system-prompts/v2/${role}.md`, import.meta.url), 'utf8')
  const version = content.match(/提示词版本：([^\s·]+)/)?.[1]
  if (!version) throw new Error(`V2_PROMPT_VERSION_MISSING: ${role}`)
  return [role, { content, version, hash: createHash('sha256').update(content).digest('hex') }]
})) as Record<V2PromptRole, { content: string; version: string; hash: string }>

export function v2PromptManifest(selected: readonly V2PromptRole[] = roles) {
  return selected.map((role) => ({ role, version: promptAssets[role].version, hash: promptAssets[role].hash }))
}

const referencedOrganizer = /^<!-- capybara:referenced-organization -->\r?\n([\s\S]*?)^<!-- \/capybara:referenced-organization -->\r?\n?/m
const extractiveOrganizer = /^<!-- capybara:extractive-organization -->\r?\n([\s\S]*?)^<!-- \/capybara:extractive-organization -->\r?\n?/m
const fileDispositionOrganizer = /^<!-- capybara:file-disposition -->\r?\n([\s\S]*?)^<!-- \/capybara:file-disposition -->\r?\n?/m
const archiveReviewBlock = /^<!-- capybara:archive-review -->\r?\n([\s\S]*?)^<!-- \/capybara:archive-review -->\r?\n(?:\r?\n)?/m
const organizerPrompt = promptAssets['context-organizer'].content
const standardOrganizer = organizerPrompt.replace(referencedOrganizer, '').replace(extractiveOrganizer, '').replace(fileDispositionOrganizer, '').trimEnd()

export function renderReferencedOrganizerPrompt(schema: object, version: 2 | 3 | 4 = 2, archiveReview = false): string {
  const body = organizerPrompt.match(version === 4 ? fileDispositionOrganizer : version === 3 ? extractiveOrganizer : referencedOrganizer)?.[1]
  if (!body) throw new Error('V2_REFERENCED_ORGANIZER_PROMPT_MISSING')
  return body.replace(archiveReviewBlock, (_match, instruction: string) => archiveReview ? `${instruction}\n` : '')
    .replace('{{ referenced_output_schema }}', () => JSON.stringify(schema)).trim()
}

const ownPlaylistLibraryBlock = /^<!-- capybara:own-playlist-library -->\r?\n([\s\S]*?)^<!-- \/capybara:own-playlist-library -->\r?\n(?:\r?\n)?/gm
const quantityAnswerBlock = /^<!-- capybara:quantity-answer -->\r?\n([\s\S]*?)^<!-- \/capybara:quantity-answer -->\r?\n(?:\r?\n)?/gm
const instructionComparisonBlock = /^<!-- capybara:instruction-comparison -->\r?\n([\s\S]*?)^<!-- \/capybara:instruction-comparison -->\r?\n(?:\r?\n)?/gm

/** Keep AppWorld-only playlist and answer-format hints out of a prompt unless that run asked for them. */
export function withOwnPlaylistLibrary(content: string, show: boolean): string {
  const keep = (_match: string, text: string) => show ? `${text}\n` : ''
  return content.replace(ownPlaylistLibraryBlock, keep).replace(quantityAnswerBlock, keep).replace(instructionComparisonBlock, keep)
}

/** One pass substitution: inserted data is never parsed as a template. */
export function renderV2Prompt(role: V2PromptRole, data: Record<string, unknown>,
  options: { showMcpForm?: boolean; showMcpRecovery?: boolean; showWorkflowRecovery?: boolean; showDelegation?: boolean; showChildReview?: boolean;
    showFileReferences?: boolean; showUnresolvedFileLines?: boolean; showContextReferences?: boolean; showFileQuotes?: boolean;
    showContextEditReceipts?: boolean; showPlannedDiffs?: boolean;   showPlanExecution?: boolean; showPlanAmendment?: boolean; showSettledPlan?: boolean; showHumanInput?: boolean; showOwnPlaylistLibrary?: boolean } = {}): string {
  const showHumanInput = options.showHumanInput !== false
  const content = withOwnPlaylistLibrary(role === 'runtime' ? promptAssets[role].content.replace(
    /^<!-- capybara:human-input -->\r?\n([\s\S]*?)^<!-- \/capybara:human-input -->\r?\n(?:\r?\n)?/gm,
    (_match, text: string) => showHumanInput ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:autonomous -->\r?\n([\s\S]*?)^<!-- \/capybara:autonomous -->\r?\n(?:\r?\n)?/gm,
    (_match, text: string) => showHumanInput ? '' : `${text}\n`,
  ).replace(
    /^<!-- capybara:mcp-form -->\r?\n([\s\S]*?)^<!-- \/capybara:mcp-form -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showMcpForm ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:mcp-recovery -->\r?\n([\s\S]*?)^<!-- \/capybara:mcp-recovery -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showMcpRecovery ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:workflow-recovery -->\r?\n([\s\S]*?)^<!-- \/capybara:workflow-recovery -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showWorkflowRecovery ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:delegation -->\r?\n([\s\S]*?)^<!-- \/capybara:delegation -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showDelegation ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:child-review -->\r?\n([\s\S]*?)^<!-- \/capybara:child-review -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showChildReview ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:file-reference -->\r?\n([\s\S]*?)^<!-- \/capybara:file-reference -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showFileReferences ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:unresolved-file-lines -->\r?\n([\s\S]*?)^<!-- \/capybara:unresolved-file-lines -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showUnresolvedFileLines ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:context-references -->\r?\n([\s\S]*?)^<!-- \/capybara:context-references -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showContextReferences ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:file-quotes -->\r?\n([\s\S]*?)^<!-- \/capybara:file-quotes -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showFileQuotes ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:context-edit-receipts -->\r?\n([\s\S]*?)^<!-- \/capybara:context-edit-receipts -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showContextEditReceipts ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:planned-diff -->\r?\n([\s\S]*?)^<!-- \/capybara:planned-diff -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showPlannedDiffs ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:plan-execution -->\r?\n([\s\S]*?)^<!-- \/capybara:plan-execution -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showPlanExecution ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:plan-amendment -->\r?\n([\s\S]*?)^<!-- \/capybara:plan-amendment -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showPlanAmendment ? `${text}\n` : '',
  ).replace(
    /^<!-- capybara:plan-settled -->\r?\n([\s\S]*?)^<!-- \/capybara:plan-settled -->\r?\n(?:\r?\n)?/m,
    (_match, text: string) => options.showSettledPlan ? `${text}\n` : '',
  ) : role === 'context-organizer' ? standardOrganizer : promptAssets[role].content, options.showOwnPlaylistLibrary === true)
  // Do not spend context-window budget on a disabled optional projection. The
  // placeholder is kept in the reviewed template for the enabled root view,
  // but child and direct views without delegation should omit its line.
  .replace(/\r?\n\{\{\s*delegation_guidance\s*\}\}\r?\n/g, options.showDelegation ? '\n{{ delegation_guidance }}\n' : '\n')
  return content.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, key: string) => {
    if (!Object.hasOwn(data, key)) throw new Error(`V2_PROMPT_INPUT_MISSING: ${role}.${key}`)
    return JSON.stringify(data[key])
  })
}

export const V2_CONSTITUTION_REVISION = promptAssets.constitution.version
export function constitutionPrompt(showOwnPlaylistLibrary = false): string {
  return withOwnPlaylistLibrary(promptAssets.constitution.content, showOwnPlaylistLibrary)
}
export const V2_CONSTITUTION_PROMPT = constitutionPrompt(false)
export const V2_CANDIDATE_NORMALIZE_PROMPT = standardOrganizer
export const V2_EVIDENCE_REVIEW_PROMPT = '候选与证据经运行时门禁审核；整理器保留各来源主张，不替主任务模型裁决。'
export const V2_REFLECTION_PROMPT = promptAssets.reflection.content
export const V2_DREAM_PROMPT = promptAssets.dream.content
export const V2_MEMORY_RECALL_PROMPT = standardOrganizer
export const V2_A2A_CHILD_PROMPT = promptAssets['child-agent'].content
export const V2_PARENT_MERGE_PROMPT = standardOrganizer
export const V2_FINAL_RESPONSE_PROMPT = '用户回复依据真实观察、执行收据和已确认信息；分别说明失败、未知、推断与未完成事项。'

export interface RuntimePromptState {
  task?: string
  documentRevision: number
  projectionProfile: string
  pendingCandidateCount: number
  uncertaintyCount?: number
  sessionId?: string
  runId?: string
  requestId?: string
  binding?: RuntimeRequestBinding
  taskControl?: RuntimeTaskControl
  runtimeState?: unknown
  capabilityCatalog?: unknown
  workflowGuidance?: unknown
  delegationGuidance?: unknown
  child?: boolean
  showMcpForm?: boolean
  showMcpRecovery?: boolean
  showWorkflowRecovery?: boolean
  showDelegation?: boolean
  showChildReview?: boolean
  showFileReferences?: boolean
  showUnresolvedFileLines?: boolean
  showContextReferences?: boolean
  showNativeFileQuotes?: boolean
  showContextEditReceipts?: boolean
  showPlannedDiffs?: boolean
  humanInTheLoop?: boolean
  /** AppWorld-only hints. Omitted or false leaves the playlist sentence and the quantity-answer sentence out of the prompt. */
  ownPlaylistLibrary?: boolean
  allowedDecisions?: readonly RuntimeControlDecision[]
  hasCompletedActions?: boolean
  askUserTaskIds?: readonly string[]
  planProgressBinding?: PlanProgressBinding
}

/**
 * Prompt-only stand-in for the host control schema. Validation still uses the full
 * envelope schema. The short form keeps native tool calls and both accepted submission
 * shapes: the status object, and ControlEnvelopeV2 for continue / finish / plan decisions.
 */
export function compactAppWorldOutputSchema(allowedDecisions?: readonly string[]): Record<string, unknown> {
  const decisions = (allowedDecisions ?? ['continue', 'finish']).filter(decision => decision !== 'tool_call')
  return {
    note: 'Call tools on the native tool channel. This object is only for a turn with no tool call. Return one JSON object and no other text, with no Markdown fence.',
    statusForm: {
      status: 'running or completed',
      content: 'Non-empty string. Use completed only after the requested work is verified. For AppWorld, appworld_execute must report completed true first.',
    },
    controlEnvelope: {
      envelopeVersion: 2,
      binding: 'Copy request_binding exactly.',
      decision: decisions,
      userMessage: 'String. continue uses an empty string. finish puts the user-facing result here.',
      actions: [],
      planProposal: decisions.includes('propose_plan')
        ? 'Object {basePlanRevision, goal, tasks} for a new plan, otherwise null. Each task needs id, title, dependsOn, completionConditions, owner, capabilityIds, requiredActions, evidenceRefs, and status pending or completed.'
        : null,
      planAmendment: decisions.includes('propose_plan')
        ? 'Object {basePlanRevision, addTasks or updateTasks} when amending an accepted plan, with planProposal null. Otherwise null.'
        : null,
      planProgress: decisions.includes('complete_plan_nodes')
        ? 'Object {basePlanRevision, nodes:[{id, actionRefs, evidenceRefs}]} naming only active nodes. Otherwise null.'
        : null,
      candidateDiffs: [],
      evidenceRequests: [],
      uncertainties: [],
      waitSpec: decisions.includes('wait')
        ? 'Object {reason, signalType, correlationIds, condition:{eventType}, deadlineRef} or null.'
        : null,
      completionCheck: 'null, except finish: {taskId, requiredEvidenceRefs, requiredActions, unresolvedUncertaintyIds, summary}. Copy taskId from the binding. Use [] when there are none.',
      reasoningNextStep: 'A short string when decision is continue, otherwise null.',
      rules: 'No extra top-level fields. Do not concatenate a second object.',
    },
  }
}

export function buildV2RuntimePrompt(state: RuntimePromptState): string {
  if (!state.binding) return '当前尚无模型请求绑定；此处为只读上下文预览。'
  const showFileQuotes = (state.showContextReferences === true || state.showNativeFileQuotes === true)
    && (state.allowedDecisions?.includes('finish') ?? true)
  const tasks = state.taskControl?.tasks ?? []
  const delegationGuidance = state.delegationGuidance as { available?: boolean; candidateTaskIds?: unknown[]; independentReadyTaskIds?: unknown[] } | undefined
  const renderedDelegationGuidance = state.showDelegation && Boolean(delegationGuidance?.available || delegationGuidance?.candidateTaskIds?.length || delegationGuidance?.independentReadyTaskIds?.length)
    ? state.delegationGuidance
    : { available: false }
  const runtime = renderV2Prompt('runtime', {
    request_binding: state.binding,
    output_schema: state.ownPlaylistLibrary
      ? compactAppWorldOutputSchema(state.allowedDecisions)
      : nativeControlEnvelopeSchema(state.allowedDecisions, state.hasCompletedActions, showFileQuotes, state.showPlannedDiffs,
        state.askUserTaskIds, state.planProgressBinding, tasks.length ? state.binding.taskId : undefined, state.binding),
    action_transport: 'provider-native',
    runtime_state: state.runtimeState ?? state.taskControl,
    capability_catalog: state.capabilityCatalog ?? [],
    workflow_guidance: state.workflowGuidance ?? { available: false },
    delegation_guidance: state.showDelegation ? renderedDelegationGuidance : '',
    project_context_projection: '本请求的 project_context 数据区，包含投影绑定。',
    session_context_projection: '本请求的 session_context 数据区，包含投影绑定。',
    recent_messages_and_observations: '本请求独立消息通道中的近期消息与真实工具结果。',
  }, {
    showMcpForm: state.showMcpForm, showFileReferences: state.showFileReferences,
    showMcpRecovery: state.showMcpRecovery, showWorkflowRecovery: state.showWorkflowRecovery,
    showDelegation: state.showDelegation, showChildReview: state.showChildReview,
    showUnresolvedFileLines: state.showUnresolvedFileLines, showContextReferences: state.showContextReferences,
    showFileQuotes, showContextEditReceipts: state.showContextEditReceipts, showPlannedDiffs: state.showPlannedDiffs,
    showHumanInput: state.humanInTheLoop !== false,
    showOwnPlaylistLibrary: state.ownPlaylistLibrary === true,
    showPlanExecution: Boolean(state.taskControl?.planning?.required || tasks.length),
    showPlanAmendment: tasks.length > 0 && (state.allowedDecisions?.includes('propose_plan') ?? true),
    showSettledPlan: state.allowedDecisions?.includes('finish') === true && tasks.length > 0
      && tasks.every(task => task.status === 'completed'),
  })
  return runtime
}
