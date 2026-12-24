/**
 * Request-facing context variable.
 *
 * New content stays on the message list. Earlier data in this variable changes
 * only when compression replaces the whole variable.
 */

export const CONTEXT_CACHE_VARIABLE_MARKER = '# Project Context'
export const CONTEXT_CACHE_UPDATE_MESSAGE_NAME = 'context_cache_update'

export interface ContextCacheVariable {
  content: string
  compressionCount: number
  compressedAt: string
  coveredThrough: number
  materialized: boolean
}

export function emptyContextCacheVariable(): ContextCacheVariable {
  return {
    content: '',
    compressionCount: 0,
    compressedAt: '',
    coveredThrough: 0,
    materialized: false,
  }
}

export function contextCacheVariableSection(assembledContent: string): string {
  const index = assembledContent.indexOf(CONTEXT_CACHE_VARIABLE_MARKER)
  if (index < 0) return ''
  return assembledContent.slice(index)
}

export function replaceContextCacheVariableSection(assembledContent: string, variableContent: string): string {
  const index = assembledContent.indexOf(CONTEXT_CACHE_VARIABLE_MARKER)
  if (index < 0) return variableContent ? `${assembledContent}\n\n${variableContent}` : assembledContent
  const prefix = assembledContent.slice(0, index).replace(/\s+$/u, '')
  return variableContent ? `${prefix}\n\n${variableContent}` : prefix
}

/** First capture establishes the variable. It is not a later rewrite. */
export function materializeContextCacheVariable(
  current: ContextCacheVariable,
  assembledContent: string,
  coveredThrough: number,
): ContextCacheVariable {
  if (current.materialized) return current
  return {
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
    && before.content === afterAppend.content
    && before.compressionCount === afterAppend.compressionCount
    && before.compressedAt === afterAppend.compressedAt
    && before.coveredThrough === afterAppend.coveredThrough
}
