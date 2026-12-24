/**
 * Per-request parsed usage detail, and the statistical total computed after a
 * task ends. This records whatever the provider returned. It does not lock a
 * measurement source, model, protocol, formula, or acceptance threshold.
 */

export interface CacheRequestDetail {
  id: string
  runId: string | null
  taskId: string | null
  role: string
  provider: string
  protocol: string
  model: string
  recordedAt: string
  status: 'returned' | 'failed'
  parsedUsage: Record<string, unknown> | null
  parsedResponseUsage: Record<string, unknown> | null
  error?: string
}

export interface CacheHitTaskTotal {
  runId: string
  taskId: string | null
  runStatus: string
  completedAt: string
  requestCount: number
  details: CacheRequestDetail[]
  summedParsedFields: Record<string, number>
  recordedRatios: Record<string, number>
}

export function parsedUsageRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return { ...(value as Record<string, unknown>) }
}

export function collectNumericFields(value: unknown, prefix = ''): Record<string, number> {
  const numbers: Record<string, number> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return numbers
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (typeof nested === 'number' && Number.isFinite(nested)) numbers[path] = nested
    else if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      Object.assign(numbers, collectNumericFields(nested, path))
    }
  }
  return numbers
}

export function sumParsedUsageDetails(details: readonly CacheRequestDetail[]): Record<string, number> {
  const totals: Record<string, number> = {}
  for (const detail of details) {
    const fields = {
      ...collectNumericFields(detail.parsedUsage),
      ...collectNumericFields(detail.parsedResponseUsage),
    }
    for (const [key, value] of Object.entries(fields)) {
      totals[key] = (totals[key] ?? 0) + value
    }
  }
  return totals
}

/**
 * Ratios are derived from recorded numeric fields after the task ends.
 * They are observations, not a locked hit-rate definition.
 */
export function recordedRatiosFromSums(sums: Record<string, number>): Record<string, number> {
  const ratios: Record<string, number> = {}
  const pairs: Array<[string, string, string]> = [
    ['cacheReadTokens', 'inputTokens', 'cacheReadTokens/inputTokens'],
    ['cached_tokens', 'prompt_tokens', 'cached_tokens/prompt_tokens'],
    ['cached_tokens', 'input_tokens', 'cached_tokens/input_tokens'],
    ['prompt_tokens_details.cached_tokens', 'prompt_tokens', 'prompt_tokens_details.cached_tokens/prompt_tokens'],
    ['input_tokens_details.cached_tokens', 'input_tokens', 'input_tokens_details.cached_tokens/input_tokens'],
    ['prompt_cache_hit_tokens', 'prompt_tokens', 'prompt_cache_hit_tokens/prompt_tokens'],
    ['cache_read_input_tokens', 'input_tokens', 'cache_read_input_tokens/input_tokens'],
  ]
  for (const [numeratorKey, denominatorKey, label] of pairs) {
    const numerator = sums[numeratorKey]
    const denominator = sums[denominatorKey]
    if (numerator === undefined || denominator === undefined || denominator === 0) continue
    ratios[label] = numerator / denominator
  }
  return ratios
}

export const CACHE_MEASUREMENT_RELATIVE_PATH = '.capybara/cache-measurement.json'

export interface CacheMeasurementExport {
  updatedAt: string
  details: CacheRequestDetail[]
  totals: CacheHitTaskTotal[]
}

export function cacheMeasurementExport(input: {
  updatedAt: string
  details: readonly CacheRequestDetail[]
  totals: readonly CacheHitTaskTotal[]
}): CacheMeasurementExport {
  return {
    updatedAt: input.updatedAt,
    details: input.details.map((detail) => ({ ...detail })),
    totals: input.totals.map((total) => ({ ...total, details: total.details.map((detail) => ({ ...detail })) })),
  }
}

export function totalCacheHitAfterTask(input: {
  runId: string
  taskId: string | null
  runStatus: string
  completedAt: string
  details: readonly CacheRequestDetail[]
}): CacheHitTaskTotal {
  const details = input.details.filter((detail) => detail.runId === input.runId)
  const summedParsedFields = sumParsedUsageDetails(details)
  return {
    runId: input.runId,
    taskId: input.taskId,
    runStatus: input.runStatus,
    completedAt: input.completedAt,
    requestCount: details.length,
    details: details.map((detail) => ({ ...detail })),
    summedParsedFields,
    recordedRatios: recordedRatiosFromSums(summedParsedFields),
  }
}
