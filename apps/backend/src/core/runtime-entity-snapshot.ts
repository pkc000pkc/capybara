import { createHash } from 'node:crypto'

import type { JsonObject, JsonValue, RuntimeEntitySnapshot } from '#protocol/runtime-protocol'

const RECORD_ARRAY_KEYS = ['items', 'data', 'results', 'records', 'entities'] as const
const ENTITY_ID_KEYS = ['id', 'uuid', 'entity_id'] as const

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function recordCandidates(value: unknown): JsonObject[] {
  if (Array.isArray(value)) return value.filter(isJsonObject)
  if (!isJsonObject(value)) return []
  // Result Artifacts commonly wrap tool payloads as `{ ok, result }`.
  // Index the payload while retaining the wrapper as the authoritative artifact.
  if ('result' in value && value.result !== undefined) {
    const wrapped = recordCandidates(value.result)
    if (wrapped.length > 0) return wrapped
  }
  for (const key of RECORD_ARRAY_KEYS) {
    const nested = value[key]
    if (Array.isArray(nested)) return nested.filter(isJsonObject)
  }
  return [value]
}

function entityId(record: JsonObject): string | undefined {
  for (const key of ENTITY_ID_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  const suffixed = Object.keys(record).find(key => key.endsWith('_id'))
  const value = suffixed === undefined ? undefined : record[suffixed]
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function stringAliases(record: JsonObject, entityIdValue: string): string[] {
  const aliases = new Set<string>()
  for (const key of ['name', 'display_name', 'title', 'username', 'email']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() && value.trim() !== entityIdValue) aliases.add(value.trim())
  }
  return [...aliases].slice(0, 8)
}

function relationRefs(record: JsonObject, entityIdValue: string): string[] {
  const refs = new Set<string>()
  for (const [key, value] of Object.entries(record)) {
    if (!/(?:^|_)(?:id|ids)$/i.test(key) || key === 'id') continue
    const values = Array.isArray(value) ? value : [value]
    for (const item of values) {
      if ((typeof item === 'string' || typeof item === 'number') && String(item).trim() && String(item) !== entityIdValue) refs.add(String(item).trim())
    }
  }
  return [...refs].slice(0, 16)
}

function stableHash(value: JsonValue): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/**
 * Derive a small, deterministic index from a structured tool result.
 * The original Result Artifact remains authoritative and is never replaced.
 */
export function extractRuntimeEntitySnapshots(
  value: unknown,
  sourceArtifactId: string,
  capturedAt: string,
  toolName: string,
): RuntimeEntitySnapshot[] {
  const snapshots: RuntimeEntitySnapshot[] = []
  for (const record of recordCandidates(value)) {
    const id = entityId(record)
    if (!id) continue
    const type = typeof record.type === 'string' && record.type.trim()
      ? record.type.trim()
      : typeof record.kind === 'string' && record.kind.trim()
        ? record.kind.trim()
        : toolName
    const fields = structuredClone(record)
    snapshots.push({
      entityType: type,
      entityId: id,
      canonicalId: id,
      aliases: stringAliases(record, id),
      fields,
      sourceArtifactId,
      relationRefs: relationRefs(record, id),
      capturedAt,
      hash: stableHash(fields),
      confidence: 'high',
      status: 'verified',
    })
  }
  return snapshots
}
