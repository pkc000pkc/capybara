import { appworldMutationOperations } from '#core/runtime-semantic-ledger'

/**
 * Production instruction-scope gate.
 * The allowed text is the user instruction stored on the run, or the parent
 * instruction passed into a child. A model plan cannot widen it.
 *
 * The gate blocks improvisation, not an instructed change. Creating, adding,
 * appending, or merging new content is blocked unless the instruction asks for
 * that new content, including when the model is only trying to satisfy a lookup
 * or a constraint. Sending, updating, deleting, and playing an existing resource
 * are allowed when the instruction already asks to act on it, even if the API
 * verb differs. A create call that only carries out an instructed reply or
 * payment is allowed. Reads, documentation, login, and task completion stay
 * allowed. Choosing the closest existing match is left to the prompt.
 */
type InventFamily = 'create' | 'add' | 'merge'
type ChangeClass = 'send' | 'update' | 'delete' | 'like' | 'run' | 'install' | 'download'

const INVENT_PREFIXES: Array<[string, InventFamily]> = [
  ['create', 'create'],
  ['append', 'add'],
  ['insert', 'add'],
  ['add', 'add'],
  ['merge', 'merge'],
]

const CHANGE_PREFIXES: Array<[string, ChangeClass]> = [
  ['update', 'update'],
  ['edit', 'update'],
  ['write', 'update'],
  ['modify', 'update'],
  ['delete', 'delete'],
  ['remove', 'delete'],
  ['cancel', 'delete'],
  ['send', 'send'],
  ['like', 'like'],
  ['run', 'run'],
  ['download', 'download'],
]

/** Words that mean "make a new thing", not "act on one that already exists". */
const INVENT_VERBS: Record<InventFamily, readonly string[]> = {
  create: [
    'create', 'creates', 'created', 'creating', '创建', '新建',
    'export', 'exports', 'exported', 'exporting', '导出',
    'backup', 'backups', '备份',
    'save', 'saves', 'saved', 'saving', '保存',
    'store', 'stores', 'stored', 'storing', '存储',
    'archive', 'archives', 'archived', '归档',
    'generate', 'generates', 'generated', 'generating', '生成',
    'produce', 'produces', 'produced',
    'dump', 'dumps', 'dumped',
    'draft', 'drafts', 'drafted',
    'compose', 'composes', 'composed',
    'build', 'builds', 'built',
    'prepare', 'prepares', 'prepared',
    'write', 'writes', 'wrote', 'writing', '写入',
  ],
  add: [
    'add', 'adds', 'added', 'adding', 'append', 'appends', 'appended', 'appending',
    'insert', 'inserts', 'inserted', 'inserting', '添加', '新增',
    'attach', 'attaches', 'attached', '附加',
    'upload', 'uploads', 'uploaded', '上传',
    'put', 'puts', '放入',
  ],
  merge: [
    'merge', 'merges', 'merged', 'merging', '合并',
    'combine', 'combines', 'combined', '结合',
    'join', 'joins', 'joined',
    'concatenate',
  ],
}

/**
 * Instruction wording that already asks for a change, grouped by the kind of
 * existing-resource action it entails. API names do not have to use the same verb.
 */
const CHANGE_VERBS: Record<ChangeClass, readonly string[]> = {
  send: ['send', 'sends', 'sent', 'sending', 'reply', 'replies', 'replied', 'replying', 'respond', 'responds', 'responded', 'responding', 'answer', 'answers', 'answered', 'return', 'returns', 'returned', 'returning', 'pay', 'pays', 'paid', 'paying', 'repay', 'refund', 'reimburse', 'transfer', 'transfers', 'transferred', 'message', 'text', 'email', 'forward', 'forwards', 'forwarded', '转发', 'share', 'shares', 'shared', '分享', 'notify', 'remind', '发送', '回复', '退回', '还款'],
  update: ['update', 'updates', 'updated', 'updating', 'edit', 'edits', 'edited', 'editing', 'modify', 'modifies', 'modified', 'modifying', 'write', 'writes', 'wrote', 'writing', 'move', 'moves', 'moved', 'moving', 'disable', 'disables', 'disabled', 'disabling', 'enable', 'enables', 'enabled', 'enabling', 'mark', 'marks', 'marked', 'marking', 'done', 'fix', 'fixes', 'fixed', 'change', 'changes', 'changed', 'changing', 'set', 'sets', 'rename', 'renames', 'renamed', 'turn', 'turns', 'export', 'exports', 'exported', 'exporting', '导出', 'save', 'saves', 'saved', 'saving', '保存', 'backup', 'backups', '备份', 'store', 'stores', 'stored', 'storing', '存储', 'overwrite', 'overwrites', '覆盖', 'replace', 'replaces', 'replaced', '替换', 'rewrite', 'revise', 'increase', 'decrease', 'raise', 'lower', 'rate', 'rated', 'rating', 'organize', 'arrange', 'sort', 'adjust', 'assign', 'apply', 'label', 'star', 'restore', 'reset', '更新', '修改', '编辑', '写入', '移动', '禁用', '完成'],
  delete: ['delete', 'deletes', 'deleted', 'deleting', 'remove', 'removes', 'removed', 'removing', 'uninstall', 'uninstalls', 'uninstalling', 'cancel', 'cancels', 'canceled', 'cancelled', 'terminate', 'terminates', 'terminated', 'terminating', '注销', 'deactivate', 'erase', 'wipe', 'clear', 'discard', 'drop', 'trash', 'purge', 'cleanup', '删除', '移除', '取消'],
  like: ['like', 'likes', 'liked', 'liking', 'favorite', 'favourite', 'favorited', 'favourited'],
  run: ['run', 'runs', 'ran', 'running', 'execute', 'executes', 'executed', 'executing', '运行', '执行'],
  install: ['install', 'installs', 'installing', '安装'],
  download: ['download', 'downloads', 'downloading', '下载'],
}

/** create_* objects that carry out a reply or a payment, rather than a new collection. */
const ACTION_CARRIERS = /(?:^|_)(?:message|text|email|mail|transaction|payment|transfer|invoice|refund)(?:_|$)/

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

const TOOL_CLASS: Record<string, ChangeClass> = {
  request_skill_install: 'install',
  request_skill_uninstall: 'delete',
}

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
    message: `INSTRUCTION_SCOPE_GATE: The task instruction did not ask for these new-content operations: ${names}. Use an already-existing match instead of creating or adding content.`,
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
  if (TOOL_CLASS[toolName] || inventFamily(toolName) || changeClass(toolName)) operations.push(toolName)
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
  const toolClass = TOOL_CLASS[name]
  if (toolClass) return mentions(instruction, CHANGE_VERBS[toolClass])
  const invented = inventFamily(name)
  if (invented) return inventAuthorized(instruction, name, invented)
  const change = changeClass(name)
  if (change) return mentions(instruction, CHANGE_VERBS[change])
  return mentions(instruction, [name])
}

/**
 * New collections and items stay blocked. A create call that only sends or pays
 * does not. Asking for a new resource of the API's type, such as "a new playlist",
 * authorizes that create call. The bare word "new" does not.
 * An add-family verb authorizes a create call only when its direct object is the
 * content that call attaches onto an existing record. Adding into a container
 * does not authorize creating that container, and the add-family list is not
 * copied into the create-family list.
 */
function inventAuthorized(instruction: string, operation: string, family: InventFamily): boolean {
  if (mentions(instruction, INVENT_VERBS[family])) return true
  if (family === 'create' && requestsNewResource(instruction, operation)) return true
  if (family === 'create' && ACTION_CARRIERS.test(operation) && mentions(instruction, CHANGE_VERBS.send)) return true
  return family === 'create' && addAttachesCreatedContent(instruction, operation)
}

/**
 * create_transaction_comment attaches a comment onto a transaction.
 * The last name segment is the attached content; an earlier segment is the
 * existing record. A one-segment create, such as create_playlist, is the
 * container itself and is not authorized by an add verb.
 */
function addAttachesCreatedContent(instruction: string, operation: string): boolean {
  if (!operation.startsWith('create_')) return false
  const parts = operation.slice('create_'.length).split('_').filter(Boolean)
  const content = parts.length >= 2 ? parts.at(-1) : undefined
  if (!content || content.length < 3) return false
  return addDirectObjectIs(instruction, content)
}

function addDirectObjectIs(instruction: string, content: string): boolean {
  const text = instruction.normalize('NFKC').toLowerCase().replaceAll('’', "'")
  const noun = new RegExp(`\\b${content.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:s|es)?\\b`, 'iu')
  for (const verb of INVENT_VERBS.add) {
    if (!/^[\u0000-\u007f]+$/.test(verb)) continue
    const verbPattern = new RegExp(`\\b${verb}\\b`, 'gu')
    for (const match of text.matchAll(verbPattern)) {
      const index = match.index ?? 0
      const prefix = text.slice(Math.max(0, index - 16), index)
      if (NEGATED_VERB.test(prefix) || NEGATED_ZH.test(prefix)) continue
      const clause = text.slice(index + verb.length).split(/[.!?\n]/)[0] ?? ''
      const directObject = clause.split(/\b(?:to|into|onto)\b/u)[0] ?? ''
      if (noun.test(directObject)) return true
    }
  }
  return false
}

function createResourceName(operation: string): string | undefined {
  if (!operation.startsWith('create_')) return undefined
  const resource = operation.slice('create_'.length).split('_').filter(Boolean).at(-1)
  if (!resource || resource.length < 3) return undefined
  return resource
}

/** "a new playlist" or "a new \"name\" playlist" asks for that resource. "new recommendations" does not. */
function requestsNewResource(instruction: string, operation: string): boolean {
  const resource = createResourceName(operation)
  if (!resource) return false
  const text = instruction.normalize('NFKC').toLowerCase().replaceAll('’', "'")
  const noun = `${resource.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?`
  const patterns = [
    new RegExp(`\\b(?:a|an)\\s+new\\s+(?:["“”'][^\\n"“”']{0,80}["“”']\\s+)?(?:[a-z0-9]+\\s+){0,2}${noun}\\b`, 'gu'),
    new RegExp(`\\bnew\\s+${noun}\\b`, 'gu'),
  ]
  return patterns.some(pattern => {
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? 0
      const prefix = text.slice(Math.max(0, index - 16), index)
      if (!NEGATED_VERB.test(prefix) && !NEGATED_ZH.test(prefix)) return true
    }
    return false
  })
}

function inventFamily(operation: string): InventFamily | undefined {
  return INVENT_PREFIXES.find(([prefix]) => operation.startsWith(prefix))?.[1]
}

function changeClass(operation: string): ChangeClass | undefined {
  return CHANGE_PREFIXES.find(([prefix]) => operation.startsWith(prefix))?.[1]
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
