import { appworldMutationOperations } from '#core/runtime-semantic-ledger'

/**
 * Production instruction-scope gate.
 * The allowed text is the user task instruction stored on the run, or the parent
 * instruction passed into a child. A model plan or delegated prompt cannot widen it.
 * Resource mutations are denied unless that instruction explicitly requests the
 * same operation family. Reads, documentation, login, and task completion stay allowed.
 */
type MutationFamily = 'terminate' | 'comment' | 'request' | 'create' | 'update' | 'delete' | 'remove' | 'cancel' | 'send' | 'write' | 'merge' | 'like' | 'add' | 'run'

const FAMILY_OF_PREFIX: Array<[string, MutationFamily]> = [
  ['terminate', 'terminate'],
  ['comment', 'comment'],
  ['request', 'request'],
  ['create', 'create'],
  ['update', 'update'],
  ['delete', 'delete'],
  ['remove', 'remove'],
  ['cancel', 'cancel'],
  ['send', 'send'],
  ['write', 'write'],
  ['merge', 'merge'],
  ['edit', 'update'],
  ['like', 'like'],
  ['add', 'add'],
  ['run', 'run'],
]

const FAMILY_VERBS: Record<MutationFamily, readonly string[]> = {
  create: ['create', 'creates', 'created', 'creating', '创建', '新建'],
  add: ['add', 'adds', 'added', 'adding', 'append', 'appends', 'appended', 'appending', 'insert', 'inserts', 'inserted', 'inserting', '添加', '新增'],
  update: ['update', 'updates', 'updated', 'updating', 'edit', 'edits', 'edited', 'editing', 'modify', 'modifies', 'modified', 'modifying', 'rename', 'renames', 'renamed', 'renaming', '更新', '修改', '编辑'],
  delete: ['delete', 'deletes', 'deleted', 'deleting', '删除'],
  remove: ['remove', 'removes', 'removed', 'removing', '移除'],
  send: ['send', 'sends', 'sent', 'sending', '发送'],
  write: ['write', 'writes', 'wrote', 'writing', '写入', '编写'],
  merge: ['merge', 'merges', 'merged', 'merging', '合并'],
  like: ['like', 'likes', 'liked', 'liking', 'favorite', 'favorites', 'favorited', 'favoriting', 'favourite', 'favourites', 'favourited', 'favouriting'],
  comment: ['comment', 'comments', 'commented', 'commenting', '评论'],
  request: ['request', 'requests', 'requested', 'requesting', '请求'],
  terminate: ['terminate', 'terminates', 'terminated', 'terminating', '终止'],
  cancel: ['cancel', 'cancels', 'canceled', 'cancelled', 'canceling', 'cancelling', '取消'],
  run: ['run', 'runs', 'ran', 'running', 'execute', 'executes', 'executed', 'executing', '运行', '执行'],
}

const TOOL_VERBS: Record<string, readonly string[]> = {
  request_skill_install: ['install', 'installs', 'installing', '安装'],
  request_skill_uninstall: ['uninstall', 'uninstalls', 'uninstalling', 'remove', 'removes', 'removed', 'removing', '删除', '移除'],
}

const ACTION_VERBS: Record<string, readonly string[]> = {
  download: ['download', 'downloads', 'downloading', '下载'],
  click: ['click', 'clicks', 'clicked', 'clicking', '点击'],
  input: ['input', 'inputs', '输入'],
  select: ['select', 'selects', 'selected', 'selecting', '选择'],
  start: ['start', 'starts', 'started', 'starting', '启动'],
  stop: ['stop', 'stops', 'stopped', 'stopping', '停止'],
  restart: ['restart', 'restarts', 'restarted', 'restarting', '重启'],
  rollback: ['rollback', 'rollbacks', '回滚'],
}

const ALWAYS_ALLOW = new Set([
  'read', 'show', 'list', 'get', 'search', 'find', 'fetch', 'describe', 'check', 'lookup', 'count',
  'login', 'authenticate', 'complete_task', 'screenshot', 'wait', 'assert', 'health_check', 'navigate',
])

const HOST_CONTROL_TOOLS = new Set([
  'execute_workflow',
  'resume_workflow',
  'resume_mcp_input',
  'resume_mcp_write_input',
  'request_planning',
  'verify_mcp_side_effect',
  'delegate_task',
])

const NEGATED_VERB = /\b(?:do not|don't|dont|never|without|cannot|can't|cant|not)\b(?:\s+\w+){0,4}\s*$/u
const NEGATED_ZH = /(?:不要|不能|不可|禁止|勿|别)\s*$/u

export interface InstructionScopeBlock {
  blockedOperations: string[]
}

export type InstructionSideEffects = 'none' | 'workspace-write' | 'external'

export function selectAppworldTaskInstruction(input: {
  goal: string
  planGoal?: string
  /** Present for a child run, including when it is empty. The child goal is the model prompt. */
  childUserInstruction?: string
}): string {
  void input.planGoal
  if (input.childUserInstruction !== undefined) return input.childUserInstruction
  return input.goal
}

export function instructionScopeBlock(input: {
  instruction: string
  toolName: string
  args: unknown
  sideEffects?: InstructionSideEffects
}): InstructionScopeBlock | undefined {
  if ((input.sideEffects ?? 'none') === 'none') return undefined
  if (HOST_CONTROL_TOOLS.has(input.toolName)) return undefined
  const blockedOperations = resourceOperations(input.toolName, input.args)
    .filter(operation => !operationAuthorized(input.instruction, operation))
  if (blockedOperations.length === 0) return undefined
  return { blockedOperations }
}

export function instructionScopeFailure(block: InstructionScopeBlock): {
  code: 'INSTRUCTION_SCOPE_GATE'
  message: string
  details: { blockedOperations: string[] }
} {
  const names = block.blockedOperations.join(', ')
  return {
    code: 'INSTRUCTION_SCOPE_GATE',
    message: `INSTRUCTION_SCOPE_GATE: The task instruction did not authorize these operations: ${names}. Choose an already-existing match instead of retrying this write.`,
    details: { blockedOperations: [...block.blockedOperations] },
  }
}

export function appworldInstructionScopeBlock(instruction: string, args: unknown): InstructionScopeBlock | undefined {
  return instructionScopeBlock({ instruction, toolName: 'appworld_execute', args, sideEffects: 'external' })
}

export function appworldInstructionScopeFailure(block: InstructionScopeBlock): ReturnType<typeof instructionScopeFailure> {
  return instructionScopeFailure(block)
}

function resourceOperations(toolName: string, args: unknown): string[] {
  if (toolName === 'appworld_execute') return appworldMutationOperations(args)
  const operations: string[] = []
  if (TOOL_VERBS[toolName] || familyOf(toolName)) operations.push(toolName)
  const action = topLevelAction(args)
  if (action && !ALWAYS_ALLOW.has(action)) operations.push(action)
  return [...new Set(operations)]
}

function topLevelAction(args: unknown): string | undefined {
  if (!isObject(args)) return undefined
  for (const key of ['action', 'op', 'operation', 'method']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value.trim().toLowerCase()
  }
  return undefined
}

function operationAuthorized(instruction: string, operation: string): boolean {
  const name = operation.toLowerCase()
  if (ALWAYS_ALLOW.has(name) || /^(?:show|list|get|search|find|fetch|describe|check|lookup|count|read)_/.test(name)) return true
  const toolVerbs = TOOL_VERBS[name]
  if (toolVerbs) return mentions(instruction, toolVerbs)
  const family = familyOf(name)
  if (family) return mentions(instruction, FAMILY_VERBS[family])
  const actionVerbs = ACTION_VERBS[name]
  if (actionVerbs) return mentions(instruction, actionVerbs)
  return mentions(instruction, [name])
}

function familyOf(operation: string): MutationFamily | undefined {
  const name = operation.toLowerCase()
  return FAMILY_OF_PREFIX.find(([prefix]) => name.startsWith(prefix))?.[1]
}

function mentions(instruction: string, verbs: readonly string[]): boolean {
  const text = instruction.normalize('NFKC').toLowerCase().replaceAll('’', "'")
  return verbs.some(verb => {
    const pattern = /^[\u0000-\u007f]+$/.test(verb)
      ? new RegExp(`\\b${verb}\\b`, 'gu')
      : new RegExp(verb.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gu')
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? 0
      const prefix = text.slice(Math.max(0, index - 16), index)
      if (!NEGATED_VERB.test(prefix) && !NEGATED_ZH.test(prefix)) return true
    }
    return false
  })
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
