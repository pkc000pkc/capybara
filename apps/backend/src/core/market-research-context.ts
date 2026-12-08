import { ContextDocumentEngine } from '#core/context-document-engine'
import type { ContextClassification } from '#core/context-classification'

const HEADING = ['行情研究约定']
const ANCHOR = 'project:file:.capybara/applications/market-research/goal.json'

/**
 * Write one active project-context entry for the market-research agreements.
 * A later model turn reads this entry from the project projection.
 */
export function writeResearchContextNote(engine: ContextDocumentEngine, input: {
  body: string
  sourceId: string
  previousEntryId?: string
  now?: string
}): { entryId: string; revision: number } {
  const now = input.now ?? new Date().toISOString()
  const classification: ContextClassification = {
    durability: 'project',
    target: 'project',
    confidence: 'high',
    reason: '行情研究约定需要跨会话保留',
    projectAnchors: [ANCHOR],
  }
  const observed = engine.observe({
    candidate: {
      source: { actor: 'tool', sourceId: input.sourceId, toolName: 'update_research_application', capturedAt: now },
      rawArtifactId: input.sourceId,
      normalizedContent: input.body,
      classification,
    },
    evidence: {
      kind: 'external',
      referenceId: '.capybara/applications/market-research/goal.json',
      observedAt: now,
      confidence: 'high',
    },
  })
  const previousActive = input.previousEntryId
    && engine.snapshot().information.some((entry) => entry.id === input.previousEntryId && entry.status === 'active')
    ? input.previousEntryId
    : undefined
  const projection = engine.project({
    id: `research-context-${input.sourceId}`,
    maxCharacters: 12_000,
    includeTools: false,
    includeStructure: false,
    includeSections: ['information', 'candidates'],
    sectionOrder: ['candidates', 'information', 'messages', 'system', 'tools'],
    pinnedCandidateIds: [observed.candidate.id],
    ...(previousActive ? { pinnedEntryIds: [previousActive] } : {}),
  })
  if (!projection.sourceCandidateIds.includes(observed.candidate.id)) {
    throw new Error('research context candidate was not projected')
  }
  const proposal = engine.propose({
    projection,
    candidateId: observed.candidate.id,
    target: previousActive
      ? { section: 'information', entryId: previousActive, headingPath: HEADING }
      : { section: 'information', headingPath: HEADING },
    operation: previousActive ? 'replace_body' : 'add_entry',
    payload: { body: input.body, evidenceRefs: observed.candidate.evidenceRefs, classification },
    actor: 'system',
    idempotencyKey: `research-context:${input.sourceId}`,
    createdAt: now,
  })
  const receipt = engine.apply(proposal)
  if (receipt.result !== 'applied') throw new Error(receipt.errorCode ?? 'research context was not applied')
  const active = receipt.changedEntryIds
    .map((id) => engine.snapshot().information.find((entry) => entry.id === id))
    .find((entry) => entry?.status === 'active')
  if (!active) throw new Error('research context did not leave an active entry')
  return { entryId: active.id, revision: receipt.nextRevision ?? engine.snapshot().revision }
}
