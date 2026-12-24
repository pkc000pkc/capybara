/**
 * Request-facing context variable.
 *
 * New content stays on the message list. Earlier data in this variable changes
 * only when compression replaces the whole variable.
 */

export const CONTEXT_CACHE_VARIABLE_MARKER = '# Project Context'
export const CONTEXT_CACHE_PROJECT_PROMPT_MARKER = '## Project System Prompt (lower priority)'
export const CONTEXT_CACHE_UPDATE_MESSAGE_NAME = 'context_cache_update'
export const RUNTIME_CACHE_STATE_MESSAGE_NAME = 'runtime_state'

export interface ContextCacheVariable {
  prefix: string
  content: string
  compressionCount: number
  compressedAt: string
  coveredThrough: number
  materialized: boolean
}

export function emptyContextCacheVariable(): ContextCacheVariable {
  return {
    prefix: '',
    content: '',
    compressionCount: 0,
    compressedAt: '',
    coveredThrough: 0,
    materialized: false,
  }
}

export function contextCachePrefixSection(assembledContent: string): string {
  const index = assembledContent.indexOf(CONTEXT_CACHE_VARIABLE_MARKER)
  if (index < 0) return assembledContent.replace(/\s+$/u, '')
  return assembledContent.slice(0, index).replace(/\s+$/u, '')
}

export function contextCacheVariableSection(assembledContent: string): string {
  const index = assembledContent.indexOf(CONTEXT_CACHE_VARIABLE_MARKER)
  if (index < 0) return ''
  return assembledContent.slice(index)
}

export function assembleContextCacheSystem(prefix: string, variableContent: string): string {
  if (!prefix) return variableContent
  return variableContent ? `${prefix}\n\n${variableContent}` : prefix
}

/** Later prefix changes stay on the message list. Unchanged protocol text is not recopied. */
export function contextCachePrefixUpdate(frozenPrefix: string, livePrefix: string): string {
  if (!livePrefix || livePrefix === frozenPrefix) return ''
  const liveMarker = livePrefix.indexOf(CONTEXT_CACHE_PROJECT_PROMPT_MARKER)
  const frozenMarker = frozenPrefix.indexOf(CONTEXT_CACHE_PROJECT_PROMPT_MARKER)
  if (liveMarker >= 0 && frozenMarker >= 0
    && livePrefix.slice(0, liveMarker) === frozenPrefix.slice(0, frozenMarker)) {
    return livePrefix.slice(liveMarker)
  }
  return livePrefix
}

export function replaceContextCacheVariableSection(assembledContent: string, variableContent: string): string {
  return assembleContextCacheSystem(contextCachePrefixSection(assembledContent), variableContent)
}

export function replaceContextCacheSystem(prefix: string, variableContent: string): string {
  return assembleContextCacheSystem(prefix, variableContent)
}

/** First capture establishes the variable. It is not a later rewrite. */
export function materializeContextCacheVariable(
  current: ContextCacheVariable,
  assembledContent: string,
  coveredThrough: number,
): ContextCacheVariable {
  if (current.materialized) return current
  return {
    prefix: contextCachePrefixSection(assembledContent),
    content: contextCacheVariableSection(assembledContent),
    compressionCount: current.compressionCount,
    compressedAt: current.compressedAt,
    coveredThrough,
    materialized: true,
  }
}

/**
 * Compression replaces the whole variable. Callers must not patch earlier
 * fields in place.
 */
export function compressContextCacheVariable(
  current: ContextCacheVariable,
  assembledContent: string,
  coveredThrough: number,
  compressedAt: string,
): ContextCacheVariable {
  if (coveredThrough < current.coveredThrough) {
    throw new Error('CONTEXT_CACHE_COMPRESSION_COVERED_THROUGH_REGRESSED')
  }
  return {
    prefix: contextCachePrefixSection(assembledContent),
    content: contextCacheVariableSection(assembledContent),
    compressionCount: current.compressionCount + 1,
    compressedAt,
    coveredThrough,
    materialized: true,
  }
}

export function appendDoesNotRewriteVariable(
  before: ContextCacheVariable,
  afterAppend: ContextCacheVariable,
): boolean {
  return before.materialized === afterAppend.materialized
    && before.prefix === afterAppend.prefix
    && before.content === afterAppend.content
    && before.compressionCount === afterAppend.compressionCount
    && before.compressedAt === afterAppend.compressedAt
    && before.coveredThrough === afterAppend.coveredThrough
}
