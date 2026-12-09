import { appworldExecutableCode, appworldMutationOperations } from '#core/runtime-semantic-ledger'

/**
 * Named relationships the instruction can use as a selection constraint.
 * The list detects that a relationship was named. It does not choose which
 * app or field supplies it.
 */
const RELATIONSHIP_STEMS = [
  'friend', 'roommate', 'coworker', 'colleague', 'housemate', 'flatmate',
  'neighbor', 'neighbour', 'classmate', 'teammate', 'spouse', 'partner',
  'relative', 'family', 'sibling', 'parent', 'boss', 'manager',
  'acquaintance', 'employee', 'landlord', 'tenant',
] as const

const GENERIC_FIELDS = /^(?:relationship|relation|relations|role|roles|label|labels|category|categories|type|types|group|groups|name|names|title|titles|tag|tags)$/i
const RECORD_KEYS = ['instruction_sentence', 'filter', 'source', 'field'] as const

export interface RelationshipComparison {
  instructionSentence: string
  filter: string
  source: string
  field: string
}

export interface RelationshipSourceBlock {
  relationships: string[]
  reason: 'missing_record' | 'field_cannot_express_or_record_not_from_instruction'
}

export function relationshipStems(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  return RELATIONSHIP_STEMS.filter(stem => {
    const pattern = new RegExp(`(?:^|[^a-z])${stem}(?:s|es)?(?:[^a-z]|$)`, 'u')
    return pattern.test(normalized)
  })
}

/**
 * Before a mutation, a named relationship needs a comparison that starts from
 * the current instruction text. The record quotes that sentence and names the
 * filter, the source the code actually calls, and the field that expresses
 * the relationship. A missing record, or a field that cannot express the
 * relationship, blocks the mutation.
 */
export function relationshipSourceBlock(instruction: string, args: unknown): RelationshipSourceBlock | undefined {
  const code = appworldExecutableCode(args)
  const named = relationshipStems(instruction)
  if (named.length === 0 || appworldMutationOperations(code).length === 0) return undefined
  const records = comparisonRecords(code)
  const codeOutsideRecords = removeSpans(code, records.map(record => record.span))
  const uncovered = named.filter(stem => !records.some(record => recordCovers(instruction, codeOutsideRecords, record.comparison, stem)))
  if (uncovered.length === 0) return undefined
  return {
    relationships: uncovered,
    reason: records.length === 0 ? 'missing_record' : 'field_cannot_express_or_record_not_from_instruction',
  }
}

export function relationshipSourceFailure(block: RelationshipSourceBlock): {
  code: 'RELATIONSHIP_SOURCE_GATE'
  message: string
  details: { relationships: string[]; reason: RelationshipSourceBlock['reason'] }
} {
  const names = block.relationships.join(', ')
  return {
    code: 'RELATIONSHIP_SOURCE_GATE',
    message: `RELATIONSHIP_SOURCE_GATE: The instruction names ${names}. Before this mutation, include a relationship_comparison whose instruction_sentence is copied from the current instruction, plus the code filter, the data source, and the field in that source that expresses the relationship. The mutation was not executed.`,
    details: { relationships: [...block.relationships], reason: block.reason },
  }
}

function recordCovers(
  instruction: string,
  codeOutsideRecords: string,
  record: RelationshipComparison,
  stem: string,
): boolean {
  if (!sentenceFromInstruction(instruction, record.instructionSentence)) return false
  if (!relationshipStems(record.instructionSentence).includes(stem)) return false
  if (!textOccurs(codeOutsideRecords, record.filter) || !textOccurs(codeOutsideRecords, record.source)) return false
  return fieldExpresses(record.field, record.filter, stem)
}

function sentenceFromInstruction(instruction: string, sentence: string): boolean {
  const quote = normalizeText(sentence)
  if (quote.length < 12) return false
  return normalizeText(instruction).includes(quote)
}

function fieldExpresses(field: string, filter: string, stem: string): boolean {
  const namedByField = relationshipStems(field)
  if (namedByField.includes(stem)) return true
  if (namedByField.length > 0) return false
  if (!GENERIC_FIELDS.test(field.trim())) return false
  return relationshipStems(filter).includes(stem)
}

function textOccurs(code: string, fragment: string): boolean {
  const needle = loose(fragment)
  return needle.length >= 3 && loose(code).includes(needle)
}

function loose(value: string): string {
  return value.replace(/["']/g, '"').replace(/\s+/g, ' ').trim()
}

function normalizeText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

function comparisonRecords(code: string): Array<{ comparison: RelationshipComparison; span: [number, number] }> {
  const records: Array<{ comparison: RelationshipComparison; span: [number, number] }> = []
  for (let index = 0; index < code.length; index += 1) {
    if (code[index] !== '{') continue
    const close = matchingBrace(code, index)
    if (close < 0) continue
    const body = code.slice(index, close + 1)
    const comparison = comparisonFromObject(body)
    if (comparison) records.push({ comparison, span: [index, close + 1] })
    index = close
  }
  return records
}

function comparisonFromObject(body: string): RelationshipComparison | undefined {
  const values = Object.fromEntries(RECORD_KEYS.map(key => [key, objectField(body, key)]))
  if (RECORD_KEYS.some(key => !values[key])) return undefined
  return {
    instructionSentence: values.instruction_sentence ?? '',
    filter: values.filter ?? '',
    source: values.source ?? '',
    field: values.field ?? '',
  }
}

function objectField(body: string, key: string): string | undefined {
  const pattern = new RegExp(`(?:['"]${key}['"]|\\b${key}\\b)\\s*:\\s*`, 'g')
  const match = pattern.exec(body)
  if (!match) return undefined
  return readQuoted(body, match.index + match[0].length)
}

function readQuoted(source: string, index: number): string | undefined {
  const quote = source[index]
  if (quote !== '"' && quote !== "'") return undefined
  let value = ''
  for (let cursor = index + 1; cursor < source.length; cursor += 1) {
    const char = source[cursor]
    if (char === '\\') {
      value += source[cursor + 1] ?? ''
      cursor += 1
      continue
    }
    if (char === quote) return value.trim() ? value : undefined
    value += char
  }
  return undefined
}

function matchingBrace(source: string, open: number): number {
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
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function removeSpans(source: string, spans: Array<[number, number]>): string {
  const ordered = [...spans].sort((left, right) => left[0] - right[0])
  let cursor = 0
  let result = ''
  for (const [start, end] of ordered) {
    if (start < cursor) continue
    result += source.slice(cursor, start)
    cursor = end
  }
  return result + source.slice(cursor)
}
