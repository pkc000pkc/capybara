import { appworldMutationOperations } from '#core/runtime-semantic-ledger'

/**
 * Pre-execution scope for AppWorld writes.
 * The allowed text is the user task instruction stored on the run (`taskControl.goal`),
 * or the parent instruction passed into a child. It is never the model plan (`planGoal`)
 * or a delegated prompt. Mutation families are the operations `appworldMutationOperations`
 * already recognizes. A family is allowed only when the instruction explicitly uses that
 * verb. "Play" and "start playing" do not authorize create, add, or any other write family.
 */
const MUTATION_FAMILIES = ['terminate', 'comment', 'request', 'create', 'update', 'delete', 'remove', 'cancel', 'send', 'like', 'add'] as const

type MutationFamily = typeof MUTATION_FAMILIES[number]

const FAMILY_VERBS: Record<MutationFamily, readonly string[]> = {
  create: ['create', 'creates', 'created', 'creating'],
  add: ['add', 'adds', 'added', 'adding', 'append', 'appends', 'appended', 'appending', 'insert', 'inserts', 'inserted', 'inserting'],
  update: ['update', 'updates', 'updated', 'updating', 'edit', 'edits', 'edited', 'editing', 'modify', 'modifies', 'modified', 'modifying', 'rename', 'renames', 'renamed', 'renaming'],
  delete: ['delete', 'deletes', 'deleted', 'deleting'],
  remove: ['remove', 'removes', 'removed', 'removing'],
  send: ['send', 'sends', 'sent', 'sending'],
  like: ['like', 'likes', 'liked', 'liking', 'favorite', 'favorites', 'favorited', 'favoriting', 'favourite', 'favourites', 'favourited', 'favouriting'],
  comment: ['comment', 'comments', 'commented', 'commenting'],
  request: ['request', 'requests', 'requested', 'requesting'],
  terminate: ['terminate', 'terminates', 'terminated', 'terminating'],
  cancel: ['cancel', 'cancels', 'canceled', 'cancelled', 'canceling', 'cancelling'],
}

const NEGATED_VERB = /\b(?:do not|don't|dont|never|without|cannot|can't|cant|not)\b(?:\s+\w+){0,4}\s*$/u

export interface AppworldInstructionScopeBlock {
  blockedOperations: string[]
}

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

export function appworldInstructionScopeBlock(instruction: string, args: unknown): AppworldInstructionScopeBlock | undefined {
  const blockedOperations = appworldMutationOperations(args).filter(operation => !familyAuthorized(instruction, familyOf(operation)))
  if (blockedOperations.length === 0) return undefined
  return { blockedOperations }
}

export function appworldInstructionScopeFailure(block: AppworldInstructionScopeBlock): {
  code: 'INSTRUCTION_SCOPE_GATE'
  message: string
  details: { blockedOperations: string[] }
} {
  const names = block.blockedOperations.join(', ')
  return {
    code: 'INSTRUCTION_SCOPE_GATE',
    message: `INSTRUCTION_SCOPE_GATE: The task instruction did not authorize these AppWorld operations: ${names}. Choose an already-existing match instead of retrying this write.`,
    details: { blockedOperations: [...block.blockedOperations] },
  }
}

function familyOf(operation: string): MutationFamily | undefined {
  return MUTATION_FAMILIES.find(family => operation.startsWith(family))
}

function familyAuthorized(instruction: string, family: MutationFamily | undefined): boolean {
  if (!family) return false
  const text = instruction.normalize('NFKC').toLowerCase().replaceAll('’', "'")
  return FAMILY_VERBS[family].some(verb => {
    for (const match of text.matchAll(new RegExp(`\\b${verb}\\b`, 'gu'))) {
      const index = match.index ?? 0
      if (!NEGATED_VERB.test(text.slice(Math.max(0, index - 48), index))) return true
    }
    return false
  })
}
