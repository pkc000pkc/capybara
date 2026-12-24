import assert from 'node:assert/strict'
import test from 'node:test'

import {
  appendDoesNotRewriteVariable,
  compressContextCacheVariable,
  contextCachePrefixUpdate,
  emptyContextCacheVariable,
  materializeContextCacheVariable,
  replaceContextCacheVariableSection,
} from '#core/context-cache-assembly'
import {
  recordedRatiosFromSums,
  sumParsedUsageDetails,
  totalCacheHitAfterTask,
  type CacheRequestDetail,
} from '#core/cache-hit-measurement'

test('new content stays off the frozen variable until compression rewrites the whole variable', () => {
  const assembled = 'stable prefix\n\n# Project Context\nold project\n\n# Session Context\nold session'
  const materialized = materializeContextCacheVariable(emptyContextCacheVariable(), assembled, 0)
  assert.equal(materialized.prefix, 'stable prefix')
  assert.equal(materialized.content, '# Project Context\nold project\n\n# Session Context\nold session')

  const afterAppend = { ...materialized }
  assert.equal(appendDoesNotRewriteVariable(materialized, afterAppend), true)

  const compressed = compressContextCacheVariable(
    materialized,
    'stable prefix\n\n# Project Context\ncompressed project\n\n# Session Context\ncompressed session',
    4,
    '2026-12-24T00:00:00.000Z',
  )
  assert.equal(compressed.compressionCount, 1)
  assert.equal(compressed.coveredThrough, 4)
  assert.equal(compressed.prefix, 'stable prefix')
  assert.equal(compressed.content, '# Project Context\ncompressed project\n\n# Session Context\ncompressed session')
  assert.notEqual(compressed.content, materialized.content)
  assert.equal(
    replaceContextCacheVariableSection(assembled, compressed.content),
    'stable prefix\n\n# Project Context\ncompressed project\n\n# Session Context\ncompressed session',
  )
})

test('a later prefix change appends only the updated project prompt tail', () => {
  const frozen = 'stable protocol\n\n## Project System Prompt (lower priority)\nUser: first'
  const live = 'stable protocol\n\n## Project System Prompt (lower priority)\nUser: second\nLoaded project tools:\n- read_file'
  assert.equal(
    contextCachePrefixUpdate(frozen, live),
    '## Project System Prompt (lower priority)\nUser: second\nLoaded project tools:\n- read_file',
  )
  assert.equal(contextCachePrefixUpdate(frozen, frozen), '')
  const frozenSkills = 'stable protocol\n\n## Project System Prompt (lower priority)\nAvailable skills:\n- project-files: inspect files'
  const liveSkills = 'stable protocol\n\n## Project System Prompt (lower priority)\nAvailable skills: none'
  assert.equal(
    contextCachePrefixUpdate(frozenSkills, liveSkills),
    '## Project System Prompt (lower priority)\nAvailable skills: none',
  )
})

test('task total sums recorded parsed usage and derives ratios only from those fields', () => {
  const details: CacheRequestDetail[] = [
    {
      id: 'd1', runId: 'run-1', taskId: 'task-1', role: 'main', provider: 'custom', protocol: 'chat-completions',
      model: 'glm-5.3-flash', recordedAt: '2026-12-24T00:00:00.000Z', status: 'returned',
      parsedUsage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } },
      parsedResponseUsage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40 },
    },
    {
      id: 'd2', runId: 'run-1', taskId: 'task-1', role: 'main', provider: 'custom', protocol: 'chat-completions',
      model: 'glm-5.3-flash', recordedAt: '2026-12-24T00:00:01.000Z', status: 'returned',
      parsedUsage: { prompt_tokens: 120, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 90 } },
      parsedResponseUsage: { inputTokens: 120, outputTokens: 8, cacheReadTokens: 90 },
    },
    {
      id: 'other', runId: 'run-2', taskId: 'task-2', role: 'main', provider: 'custom', protocol: 'responses',
      model: 'other', recordedAt: '2026-12-24T00:00:02.000Z', status: 'returned',
      parsedUsage: { input_tokens: 9 }, parsedResponseUsage: { inputTokens: 9 },
    },
  ]
  const sums = sumParsedUsageDetails(details.filter((detail) => detail.runId === 'run-1'))
  assert.equal(sums.prompt_tokens, 220)
  assert.equal(sums['prompt_tokens_details.cached_tokens'], 130)
  assert.equal(sums.inputTokens, 220)
  assert.equal(sums.cacheReadTokens, 130)
  const ratios = recordedRatiosFromSums(sums)
  assert.equal(ratios['cacheReadTokens/inputTokens'], 130 / 220)
  assert.equal(ratios['prompt_tokens_details.cached_tokens/prompt_tokens'], 130 / 220)

  const total = totalCacheHitAfterTask({
    runId: 'run-1', taskId: 'task-1', runStatus: 'completed', completedAt: '2026-12-24T00:00:03.000Z', details,
  })
  assert.equal(total.requestCount, 2)
  assert.equal(total.details.length, 2)
  assert.equal(total.summedParsedFields.cacheReadTokens, 130)
  assert.equal(total.recordedRatios['cacheReadTokens/inputTokens'], 130 / 220)
})
