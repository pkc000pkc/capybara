import { createHash } from 'node:crypto'
import type {
  JsonObject,
  JsonValue,
  RuntimeAppWorldActionLedger,
  RuntimeDelegationRecommendation,
  RuntimeDerivedSet,
  RuntimeEntitySnapshot,
  RuntimeObservation,
  RuntimeOperationBundle,
  RuntimeSemanticObservation,
  RuntimeSemanticState,
  RuntimeSideEffectIntent,
  RuntimeVerificationPlan,
} from '#protocol/runtime-protocol'
import { extractRuntimeEntitySnapshots } from '#core/runtime-entity-snapshot'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stableHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function valueKind(value: unknown): RuntimeSemanticObservation['valueKind'] {
  if (typeof value === 'string') return value.includes('\n') ? 'text' : 'command'
  if (Array.isArray(value)) return 'table'
  return 'json'
}

function collectionCount(value: unknown): number {
  if (Array.isArray(value)) return 1 + value.reduce<number>((sum, item) => sum + collectionCount(item), 0)
  if (!isObject(value)) return 0
  return Object.values(value).reduce<number>((sum, item) => sum + collectionCount(item), 0)
}

export function createRuntimeSemanticState(): RuntimeSemanticState {
  return {
    revision: 0,
    observations: [],
    derivedSets: [],
    sideEffectIntents: [],
    verificationPlans: [],
    transactionPhase: 'observed',
  }
}

export function semanticObservationFromRuntimeObservation(
  observation: RuntimeObservation,
  artifactValue: unknown,
): RuntimeSemanticObservation {
  const snapshots = observation.entitySnapshots ?? []
  const sourceHash = stableHash(artifactValue)
  return {
    id: `semantic-observation:${observation.id}`,
    observationId: observation.id,
    toolName: observation.toolName,
    artifactId: observation.resultArtifactId ?? `observation:${observation.id}`,
    capturedAt: observation.completedAt ?? observation.startedAt,
    valueKind: valueKind(isObject(artifactValue) && 'result' in artifactValue ? artifactValue.result : artifactValue),
    status: observation.status === 'completed' ? 'normalized' : 'invalid',
    sourceHash,
    entitySnapshots: snapshots,
    collectionCount: collectionCount(artifactValue),
  }
}

export function semanticObservationWithSnapshots(
  observation: RuntimeObservation,
  artifactValue: unknown,
): RuntimeSemanticObservation {
  const entitySnapshots = observation.entitySnapshots ?? extractRuntimeEntitySnapshots(
    artifactValue,
    observation.resultArtifactId ?? `observation:${observation.id}`,
    observation.completedAt ?? observation.startedAt,
    observation.toolName,
  )
  return semanticObservationFromRuntimeObservation({ ...observation, entitySnapshots }, artifactValue)
}

export function replaceSemanticObservation(
  state: RuntimeSemanticState,
  observation: RuntimeSemanticObservation,
  runId?: string,
): RuntimeSemanticState {
  const observations = [...state.observations.filter(item => item.observationId !== observation.observationId), observation]
  const derivedSets = state.derivedSets.filter(item => item.id !== `derived:${observation.observationId}`)
  if (observation.entitySnapshots.length > 0) {
    derivedSets.push(createDerivedSet({
      id: `derived:${observation.observationId}`,
      name: `${observation.toolName} entities`,
      predicate: 'stable entity IDs extracted from one retained observation',
      sourceRefs: [observation.artifactId],
      members: observation.entitySnapshots.map(snapshot => ({
        entityId: snapshot.entityId,
        fields: snapshot.fields,
        sourceRefs: [snapshot.sourceArtifactId],
      })),
    }))
  }
  const next = {
    ...state,
    revision: state.revision + 1,
    observations,
    derivedSets,
    transactionPhase: state.transactionPhase === 'observed' && derivedSets.length > 0 ? 'derived' : state.transactionPhase,
  }
  const bundleRunId = runId ?? state.operationBundle?.runId
  if (!bundleRunId) return next
  const current = state.operationBundle ?? operationBundle(bundleRunId)
  return {
    ...next,
    operationBundle: {
      ...current,
      phase: next.transactionPhase === 'observed' ? 'observed' : 'derived',
      inputSnapshotRefs: unique([...current.inputSnapshotRefs, observation.artifactId]),
      derivedSetRefs: unique([...current.derivedSetRefs, ...derivedSets.filter(item => item.sourceRefs.includes(observation.artifactId)).map(item => item.id)]),
      artifactRefs: unique([...current.artifactRefs, observation.artifactId]),
    },
  }
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function operationBundle(runId: string): RuntimeOperationBundle {
  return {
    id: `operation-bundle:${runId}`,
    taskId: runId,
    runId,
    phase: 'observed',
    inputSnapshotRefs: [],
    derivedSetRefs: [],
    sideEffectIntentRefs: [],
    verificationPlanRefs: [],
    artifactRefs: [],
    receiptRefs: [],
  }
}

export function createDerivedSet(input: {
  id: string
  name: string
  predicate: string
  sourceRefs: string[]
  members: Array<{ entityId: string; fields: JsonObject; sourceRefs: string[] }>
  excludedMembers?: Array<{ entityId: string; reason: string; sourceRefs: string[] }>
  status?: RuntimeDerivedSet['status']
}): RuntimeDerivedSet {
  const base = {
    id: input.id,
    name: input.name,
    predicate: input.predicate,
    sourceRefs: [...new Set(input.sourceRefs)],
    members: input.members.map(member => ({ ...member, sourceRefs: [...new Set(member.sourceRefs)] })),
    ...(input.excludedMembers ? { excludedMembers: input.excludedMembers } : {}),
    status: input.status ?? 'complete' as const,
  }
  return { ...base, hash: stableHash(base) }
}

function collectTargetRefs(value: unknown, refs: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach(item => collectTargetRefs(item, refs))
    return refs
  }
  if (!isObject(value)) return refs
  for (const [key, item] of Object.entries(value)) {
    if (/(?:^|_)(?:id|ids|email|emails)$/i.test(key)) {
      if (typeof item === 'string' && item.trim()) refs.push(item.trim())
      else if (typeof item === 'number' && Number.isFinite(item)) refs.push(String(item))
      else if (Array.isArray(item)) item.forEach(value => {
        if (typeof value === 'string' && value.trim()) refs.push(value.trim())
        else if (typeof value === 'number' && Number.isFinite(value)) refs.push(String(value))
      })
    }
    collectTargetRefs(item, refs)
  }
  return refs
}

function mutationOperations(value: unknown): string[] {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (!text) return []
  const matches = text.match(/(?:\b(?:create|add|update|delete|remove|send|like|comment|request|terminate|cancel)[A-Za-z0-9_]*\b)/gi) ?? []
  return [...new Set(matches.map(item => item.toLowerCase()))].slice(0, 32)
}

export function appworldMutationOperations(value: unknown): string[] {
  const text = typeof value === 'string'
    ? value
    : isObject(value) && typeof value.code === 'string' ? value.code : ''
  if (!text) return []
  const matches = [...text.matchAll(/apis\.[A-Za-z_][A-Za-z0-9_]*\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)]
    .map(match => match[1] ?? '')
    .filter(operation => /^(?:create|append|insert|add|merge|update|delete|remove|send|like|comment|request|terminate|cancel)[A-Za-z0-9_]*$/i.test(operation))
  return [...new Set(matches.map(item => item.toLowerCase()))].slice(0, 32)
}

const MUTATION_OPERATION = /^(?:create|append|insert|add|merge|update|delete|remove|send|like|comment|request|terminate|cancel)[A-Za-z0-9_]*$/i
const IDENTITY_ARGUMENT = /^(?:id|ids|email|emails|username|user)$|_(?:id|ids|email|emails|username)$/i

export function appworldExecutableCode(value: unknown): string {
  if (typeof value === 'string') return value
  if (isObject(value) && typeof value.code === 'string') return value.code
  return ''
}

/** Same blocked call, ignoring comments and spacing, plus the literals that gate rejected. */
export function semanticPrewriteRepeatKey(code: string, literals: readonly string[]): string {
  const normalized = code.replace(/#[^\n]*/g, ' ').replace(/\s+/g, ' ').trim()
  return `${normalized}\n${[...literals].sort().join('\n')}`
}

export function semanticPrewriteGateMessage(literals: readonly string[]): string {
  if (literals.length === 0) return 'AppWorld mutation requires a preceding observation or an explicit target reference.'
  return `SEMANTIC_PREWRITE_GATE: blocked unobserved literal write targets: ${literals.join(', ')}. A literal is a write target only when a mutation API receives it. A login username is not a write target.`
}

/**
 * A write target is a literal passed into a mutation API as an identity argument.
 * An assignment used only as a login username is not a write target.
 */
export function appworldLiteralWriteTargets(value: unknown): string[] {
  const text = appworldExecutableCode(value)
  if (!text) return []
  const assignments = literalAssignments(text)
  const refs = new Set<string>()
  for (const call of apiCalls(text)) {
    if (!MUTATION_OPERATION.test(call.operation)) continue
    for (const arg of call.arguments) {
      if (!arg.name || !IDENTITY_ARGUMENT.test(arg.name)) continue
      const literal = arg.literal ?? (arg.variable ? assignments.get(arg.variable) : undefined)
      if (literal?.trim()) refs.add(literal.trim())
    }
  }
  return [...refs]
}

export function appworldUnknownLiteralWriteTargets(value: unknown, knownEntityIds: readonly string[]): string[] {
  const known = new Set(knownEntityIds)
  return appworldLiteralWriteTargets(value).filter(ref => !known.has(ref))
}

function literalAssignments(code: string): Map<string, string> {
  const assignments = new Map<string, string>()
  const pattern = /(?:^|[;\n])\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(['"])((?:\\.|(?!\2)[\s\S])*)\2/g
  for (const match of code.matchAll(pattern)) {
    const name = match[1]
    const literal = match[3]?.replace(/\\(['"\\])/g, '$1')
    if (name && literal?.trim()) assignments.set(name, literal.trim())
  }
  return assignments
}

interface ApiArgument {
  name?: string
  literal?: string
  variable?: string
}

function apiCalls(code: string): Array<{ operation: string; arguments: ApiArgument[] }> {
  const calls: Array<{ operation: string; arguments: ApiArgument[] }> = []
  const pattern = /apis\.[A-Za-z_][A-Za-z0-9_]*\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g
  for (const match of code.matchAll(pattern)) {
    const open = (match.index ?? 0) + match[0].length - 1
    const close = matchingCloser(code, open, '(', ')')
    if (close < 0) continue
    calls.push({ operation: match[1] ?? '', arguments: parseCallArguments(code.slice(open + 1, close)) })
  }
  return calls
}

function parseCallArguments(source: string): ApiArgument[] {
  const args: ApiArgument[] = []
  for (const part of splitTopLevel(source, ',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const keyword = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*([\s\S]+)$/)
    const raw = (keyword?.[2] ?? trimmed).trim()
    const quoted = raw.match(/^(['"])((?:\\.|(?!\1)[\s\S])*)\1$/)
    const variable = raw.match(/^([A-Za-z_][A-Za-z0-9_]*)$/)
    args.push({
      ...(keyword?.[1] ? { name: keyword[1] } : {}),
      ...(quoted?.[2] !== undefined ? { literal: quoted[2].replace(/\\(['"\\])/g, '$1').trim() } : {}),
      ...(variable?.[1] ? { variable: variable[1] } : {}),
    })
  }
  return args
}

function splitTopLevel(source: string, separator: string): string[] {
  const parts: string[] = []
  let start = 0
  let quote: string | undefined
  const depth = { '(': 0, '[': 0, '{': 0 }
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (quote) {
      if (char === '\\') { index += 1; continue }
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '#') {
      const newline = source.indexOf('\n', index)
      index = newline < 0 ? source.length : newline
      continue
    }
    if (char === '(' || char === '[' || char === '{') depth[char] += 1
    else if (char === ')' && depth['('] > 0) depth['('] -= 1
    else if (char === ']' && depth['['] > 0) depth['['] -= 1
    else if (char === '}' && depth['{'] > 0) depth['{'] -= 1
    else if (char === separator && depth['('] === 0 && depth['['] === 0 && depth['{'] === 0) {
      parts.push(source.slice(start, index))
      start = index + 1
    }
  }
  parts.push(source.slice(start))
  return parts
}

function matchingCloser(source: string, open: number, openChar: string, closeChar: string): number {
  let depth = 0
  let quote: string | undefined
  for (let index = open; index < source.length; index += 1) {
    const char = source[index]
    if (quote) {
      if (char === '\\') { index += 1; continue }
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '#') {
      const newline = source.indexOf('\n', index)
      index = newline < 0 ? source.length : newline
      continue
    }
    if (char === openChar) depth += 1
    else if (char === closeChar) {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function appworldActionLedger(value: unknown): RuntimeAppWorldActionLedger | undefined {
  if (!isObject(value) || !isObject(value.actionLedger)) return undefined
  const raw = value.actionLedger
  if (typeof raw.taskId !== 'string' || typeof raw.codeHash !== 'string'
    || !Array.isArray(raw.readOperations) || !Array.isArray(raw.mutationOperations)
    || !Array.isArray(raw.targetRefs) || typeof raw.mutationCount !== 'number'
    || !isObject(raw.completionProbe) || typeof raw.completionProbe.completed !== 'boolean'
    || typeof raw.completionProbe.checkedAt !== 'string') return undefined
  return {
    taskId: raw.taskId,
    codeHash: raw.codeHash,
    readOperations: raw.readOperations.filter((item): item is string => typeof item === 'string'),
    mutationOperations: raw.mutationOperations.filter((item): item is string => typeof item === 'string'),
    targetRefs: raw.targetRefs.filter((item): item is string => typeof item === 'string'),
    mutationCount: raw.mutationCount,
    ...(typeof raw.beforeSnapshotRef === 'string' ? { beforeSnapshotRef: raw.beforeSnapshotRef } : {}),
    ...(typeof raw.afterSnapshotRef === 'string' ? { afterSnapshotRef: raw.afterSnapshotRef } : {}),
    completionProbe: { completed: raw.completionProbe.completed, checkedAt: raw.completionProbe.checkedAt },
  }
}

export function createSideEffectIntent(input: {
  id: string
  runId: string
  stepId: string
  callId: string
  toolName: string
  arguments: JsonValue
  sideEffects: 'none' | 'workspace-write' | 'external'
  sourceRefs?: string[]
  knownEntityIds?: string[]
  createdAt: string
}): { intent: RuntimeSideEffectIntent; verification: RuntimeVerificationPlan } | undefined {
  if (input.sideEffects === 'none') return undefined
  const argumentHash = stableHash(input.arguments)
  const targetEntityIds = [...new Set([
    ...collectTargetRefs(input.arguments),
    ...(input.toolName === 'appworld_execute' ? appworldLiteralWriteTargets(input.arguments) : []),
  ])]
  const operations = input.toolName === 'appworld_execute'
    ? appworldMutationOperations(input.arguments)
    : mutationOperations(input.arguments)
  const verificationPlanId = `verification:${input.id}`
  const knownEntityIds = new Set(input.knownEntityIds ?? [])
  const unknownLiteralTarget = input.toolName === 'appworld_execute'
    && appworldUnknownLiteralWriteTargets(input.arguments, [...knownEntityIds]).length > 0
  const validation = input.toolName === 'appworld_execute'
    ? (operations.length === 0 || (!unknownLiteralTarget && ((input.sourceRefs?.length ?? 0) > 0 || targetEntityIds.length > 0)) ? 'sufficient' : 'insufficient_evidence')
    : targetEntityIds.length > 0 || operations.length > 0 ? 'sufficient' : 'insufficient_evidence'
  const intent: RuntimeSideEffectIntent = {
    id: input.id,
    runId: input.runId,
    stepId: input.stepId,
    callId: input.callId,
    toolName: input.toolName,
    argumentHash,
    sourceRefs: [...new Set(input.sourceRefs ?? [])],
    targetEntityIds,
    mutationOperations: operations,
    reversibility: input.toolName.includes('terminate') || input.toolName.includes('delete') ? 'irreversible' : 'compensatable',
    validation,
    verificationPlanId,
    createdAt: input.createdAt,
  }
  const verification: RuntimeVerificationPlan = {
    id: verificationPlanId,
    taskId: input.runId,
    runId: input.runId,
    toolName: input.toolName,
    readbackRefs: [],
    assertions: [],
    status: 'pending',
    createdAt: input.createdAt,
  }
  return { intent, verification }
}

export function updateSideEffectResult(
  state: RuntimeSemanticState,
  input: { intentId: string; resultArtifactId: string; result: unknown; ok: boolean },
): RuntimeSemanticState {
  const intent = state.sideEffectIntents.find(item => item.id === input.intentId)
  if (!intent) return state
  const actionLedger = intent.toolName === 'appworld_execute' ? appworldActionLedger(input.result) : undefined
  const appworldCompletion = intent.toolName === 'appworld_execute'
    && isObject(input.result)
    && input.result.completed === true
  const appworldReadOnly = intent.toolName === 'appworld_execute' && actionLedger?.mutationCount === 0
  let verificationPlans = state.verificationPlans.map(plan => {
    if (plan.id !== intent.verificationPlanId) return plan
    const assertion = intent.toolName === 'appworld_execute'
      ? { id: `${plan.id}:completed`, sourceRef: input.resultArtifactId, expression: 'result.completed === true', expected: true,
          severity: 'required' as const, status: appworldCompletion || appworldReadOnly ? 'passed' as const : 'pending' as const,
          ...(appworldCompletion || appworldReadOnly ? {} : { detail: 'AppWorld task completion probe has not passed' }) }
      : undefined
    const status: RuntimeVerificationPlan['status'] = input.ok && (intent.toolName !== 'appworld_execute' || appworldCompletion || appworldReadOnly)
      ? 'passed' : input.ok ? 'pending' : 'failed'
    return { ...plan, assertions: assertion ? [assertion] : plan.assertions,
      status,
      receiptId: input.resultArtifactId }
  })
  if (appworldCompletion) {
    verificationPlans = verificationPlans.map(plan => {
      if (plan.runId !== intent.runId || plan.toolName !== 'appworld_execute'
        || !['pending', 'failed'].includes(plan.status)) return plan
      return {
        ...plan,
        assertions: [...plan.assertions, {
          id: `${plan.id}:task-completed`, sourceRef: input.resultArtifactId,
          expression: 'same AppWorld task completion probe', expected: true,
          severity: 'required' as const, status: 'passed' as const,
        }],
        status: 'passed' as const,
        receiptId: input.resultArtifactId,
      }
    })
  }
  const sideEffectIntents = state.sideEffectIntents.map(item => item.id === intent.id
    ? { ...item, appliedAt: new Date().toISOString(), resultArtifactId: input.resultArtifactId,
        ...(actionLedger ? { appworldActionLedger: actionLedger } : {}) }
    : item)
  const hasFailed = verificationPlans.some(plan => plan.status === 'failed')
  const allVerified = verificationPlans.length > 0 && verificationPlans.every(plan => plan.status === 'passed' || plan.status === 'not_applicable')
  const transactionPhase = hasFailed ? 'needs_reconcile' : allVerified ? 'verified' : 'verifying'
  const currentBundle = state.operationBundle ?? operationBundle(intent.runId)
  return { ...state, revision: state.revision + 1, sideEffectIntents, verificationPlans,
    transactionPhase,
    operationBundle: {
      ...currentBundle,
      phase: transactionPhase,
      sideEffectIntentRefs: unique([...currentBundle.sideEffectIntentRefs, intent.id]),
      verificationPlanRefs: unique([...currentBundle.verificationPlanRefs, intent.verificationPlanId]),
      artifactRefs: unique([...currentBundle.artifactRefs, input.resultArtifactId]),
      receiptRefs: unique([...currentBundle.receiptRefs, input.resultArtifactId]),
    },
  }
}

/**
 * Return a bounded model-facing projection. Full artifacts and hashes remain in
 * the runtime ledger. The prompt receives stable IDs, source links and a small
 * field sample so it can plan without replaying large tool payloads.
 */
export function semanticRuntimeProjection(state: RuntimeSemanticState, maxCharacters = 6000): JsonObject {
  const scalarFields = (fields: JsonObject): JsonObject => Object.fromEntries(
    Object.entries(fields)
      .filter(([key, value]) => /(?:^|_)(?:id|email|amount|status|name|title|date|time|currency|url)$/i.test(key)
        && (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'))
      .map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 64) : value])
      .slice(0, 4),
  )
  const projection: JsonObject = {
    transactionPhase: state.transactionPhase,
    observations: state.observations.slice(-3).map(observation => ({
      id: observation.id,
      toolName: observation.toolName,
      artifactId: observation.artifactId,
      capturedAt: observation.capturedAt,
      valueKind: observation.valueKind,
      status: observation.status,
      sourceHash: observation.sourceHash,
      entities: observation.entitySnapshots.slice(0, 6).map(snapshot => ({
        entityType: snapshot.entityType,
        entityId: snapshot.entityId,
        sourceArtifactId: snapshot.sourceArtifactId,
        fields: scalarFields(snapshot.fields),
      })),
    })),
    derivedSets: state.derivedSets.slice(-3).map(set => ({
      id: set.id,
      name: set.name,
      predicate: set.predicate,
      status: set.status,
      sourceRefs: set.sourceRefs,
      memberIds: set.members.slice(0, 12).map(member => member.entityId),
      excludedMemberIds: (set.excludedMembers ?? []).slice(0, 12).map(member => member.entityId),
      hash: set.hash,
    })),
    sideEffectIntents: state.sideEffectIntents.slice(-3).map(intent => ({
      id: intent.id,
      toolName: intent.toolName,
      targetEntityIds: intent.targetEntityIds,
      mutationOperations: intent.mutationOperations,
      validation: intent.validation,
      verificationPlanId: intent.verificationPlanId,
      ...(intent.appworldActionLedger ? {
        actionLedger: {
          mutationCount: intent.appworldActionLedger.mutationCount,
          mutationOperations: intent.appworldActionLedger.mutationOperations,
          targetRefs: intent.appworldActionLedger.targetRefs,
          completionProbe: intent.appworldActionLedger.completionProbe,
        },
      } : {}),
    })),
    verificationPlans: state.verificationPlans.slice(-3).map(plan => ({
      id: plan.id,
      toolName: plan.toolName,
      status: plan.status,
      readbackRefs: plan.readbackRefs,
      assertions: plan.assertions.slice(-2).map(assertion => ({ id: assertion.id, expression: assertion.expression, status: assertion.status, sourceRef: assertion.sourceRef })),
    })),
    ...(state.delegationRecommendation ? { delegationRecommendation: state.delegationRecommendation as unknown as JsonValue } : {}),
  }
  if (JSON.stringify(projection).length <= maxCharacters) return projection
  const summary: JsonObject = {
    transactionPhase: state.transactionPhase,
    observationCount: state.observations.length,
    observations: state.observations.slice(-2).map(observation => ({
      id: observation.id, toolName: observation.toolName, artifactId: observation.artifactId,
      capturedAt: observation.capturedAt, valueKind: observation.valueKind, status: observation.status,
      entityIds: observation.entitySnapshots.slice(0, 8).map(snapshot => snapshot.entityId),
    })),
    derivedSetCount: state.derivedSets.length,
    derivedSets: state.derivedSets.slice(-2).map(set => ({ id: set.id, name: set.name, status: set.status,
      memberIds: set.members.slice(0, 8).map(member => member.entityId) })),
    sideEffectCount: state.sideEffectIntents.length,
    pendingVerificationCount: state.verificationPlans.filter(plan => plan.status === 'pending').length,
    ...(state.delegationRecommendation ? { delegationRecommendation: {
      required: state.delegationRecommendation.required,
      candidateTaskIds: state.delegationRecommendation.candidateTaskIds.slice(0, 4),
      estimatedToolRounds: state.delegationRecommendation.estimatedToolRounds,
      allowedParallelism: state.delegationRecommendation.allowedParallelism,
    } as unknown as JsonValue } : {}),
    truncated: true,
  }
  if (JSON.stringify(summary).length <= maxCharacters) return summary
  return {
    transactionPhase: state.transactionPhase,
    observationCount: state.observations.length,
    derivedSetCount: state.derivedSets.length,
    sideEffectCount: state.sideEffectIntents.length,
    pendingVerificationCount: state.verificationPlans.filter(plan => plan.status === 'pending').length,
    ...(state.delegationRecommendation ? { delegationRequired: state.delegationRecommendation.required } : {}),
    truncated: true,
  }
}

export function delegationRecommendation(input: {
  taskCount: number
  activeTaskIds: string[]
  delegableTaskIds: string[]
  observations: readonly RuntimeObservation[]
  projectedTools: readonly string[]
}): RuntimeDelegationRecommendation {
  const independentTools = new Set(input.observations.filter(item => item.status === 'completed').map(item => item.toolName))
  const crossApplication = [...independentTools].filter(name => /appworld|spotify|venmo|note|file|search/i.test(name)).length >= 2
  const estimatedToolRounds = input.observations.length + input.activeTaskIds.length * 2
  const required = input.projectedTools.includes('delegate_task')
    && input.delegableTaskIds.length > 0
    && (input.delegableTaskIds.length >= 2 || crossApplication || estimatedToolRounds >= 8)
  return {
    required,
    candidateTaskIds: [...input.delegableTaskIds],
    reason: required
      ? '当前存在可独立读取的分支或跨应用长链路，先委派只读分支并等待父层审核结果。'
      : input.delegableTaskIds.length > 0
        ? '当前存在可委派节点，但规模不足以要求 A2A。'
        : '当前没有满足确定性委派条件的活动节点。',
    estimatedToolRounds,
    allowedParallelism: Math.max(1, Math.min(4, input.delegableTaskIds.length)),
  }
}
