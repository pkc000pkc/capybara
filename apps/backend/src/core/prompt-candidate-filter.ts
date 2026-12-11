export interface DuplicateToolCandidate {
  id: string
  status: string
  rawArtifactId: string
  normalizedContent: string
  source: { actor: string }
}

/**
 * Tool observations are copied into context candidates and also kept as tool
 * messages. Drop the candidate from the system prompt when that copy is already
 * in the message channel. A candidate whose tool message was removed stays.
 * User instructions are never treated as tool results.
 */
export function duplicateToolCandidateIds(
  candidates: readonly DuplicateToolCandidate[],
  history: readonly { role: string; content: string }[],
): string[] {
  const toolMessages = history.filter(message => message.role === 'tool' && message.content.length > 0)
  if (toolMessages.length === 0) return []
  const ids: string[] = []
  for (const candidate of candidates) {
    if (candidate.source.actor !== 'tool') continue
    if (candidate.status !== 'pending' && candidate.status !== 'conflict') continue
    const artifactId = candidate.rawArtifactId
    const body = candidate.normalizedContent.trim()
    const duplicated = toolMessages.some(message =>
      (artifactId.length > 0 && !artifactId.startsWith('observation:') && message.content.includes(artifactId))
      || (body.length >= 80 && message.content.includes(body)))
    if (duplicated) ids.push(candidate.id)
  }
  return ids
}
