/**
 * Turns a prose completion into a scalar only when the instruction asks for a
 * quantity and the submitted text contains one unambiguous number.
 * State-only completions with no answer are left untouched.
 */

const QUANTITY_QUESTION = /\bhow\s+(?:much|many)\b|\bwhat(?:'s| is)\s+the\s+(?:total|amount|sum|number|count)\b|多少|几个|总数|总额|合计/iu
const SENT_WORD = /\b(?:sent|paid|outgoing)\b|发出|转出/iu
const RECEIVED_WORD = /\b(?:received|incoming)\b|收到/iu
const TOTAL_WORD = /\b(?:total|sum|altogether|combined)\b|\bin total\b|合计|总共|总额/iu
const NET_WORD = /\b(?:net|difference)\b/iu
const ORDINAL_RE = /^(?:st|nd|rd|th)\b/iu

function numberPattern(): RegExp {
  return /-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?/gu
}

type AmountRole = 'total' | 'sent' | 'received' | 'net' | 'currency' | 'plain'

interface Amount {
  value: number
  role: AmountRole
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isCleanNumber(text: string): boolean {
  return /^-?\d+(?:\.\d+)?$/.test(text.trim())
}

function formatScalar(value: number): string {
  if (!Number.isFinite(value)) return ''
  const cents = Math.round(value * 100)
  if (Math.abs(value * 100 - cents) > 1e-6) return String(Number(value.toPrecision(12)))
  if (cents % 100 === 0) return String(cents / 100)
  return (cents / 100).toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

function uniqueNumbers(values: number[]): number[] {
  const unique: number[] = []
  for (const value of values) {
    if (!unique.some(item => Math.abs(item - value) < 0.001)) unique.push(value)
  }
  return unique
}

export function asksForQuantity(instruction: string): boolean {
  return QUANTITY_QUESTION.test(instruction)
}

function asksForSent(instruction: string): boolean {
  return SENT_WORD.test(instruction)
}

function asksForReceived(instruction: string): boolean {
  return RECEIVED_WORD.test(instruction)
}

function labelBefore(text: string): AmountRole | undefined {
  const window = text.slice(-48)
  const preceding = [...window.matchAll(numberPattern())]
  const previous = preceding.at(-1)
  const tail = previous ? window.slice((previous.index ?? 0) + previous[0].length) : window
  const sent = SENT_WORD.test(tail)
  const received = RECEIVED_WORD.test(tail)
  const total = TOTAL_WORD.test(tail)
  const net = NET_WORD.test(tail)
  if (sent && received && total) return 'total'
  if (sent && !received) return 'sent'
  if (received && !sent) return 'received'
  if (total) return 'total'
  if (net) return 'net'
  return undefined
}

function labelAfter(text: string): AmountRole | undefined {
  const window = text.slice(0, 24)
  if (SENT_WORD.test(window)) return 'sent'
  if (RECEIVED_WORD.test(window)) return 'received'
  if (TOTAL_WORD.test(window)) return 'total'
  if (NET_WORD.test(window)) return 'net'
  if (/^\s*(?:dollars?|usd|eur|gbp|cny)\b/iu.test(window)) return 'currency'
  return undefined
}

function collectAmounts(text: string): Amount[] {
  const amounts: Amount[] = []
  for (const match of text.matchAll(numberPattern())) {
    const raw = match[0]
    const index = match.index ?? 0
    if (ORDINAL_RE.test(text.slice(index + raw.length))) continue
    const before = text.slice(0, index)
    const after = text.slice(index + raw.length)
    const currencyMarked = /[\$€£¥]\s*$/u.test(before)
    const role = labelBefore(before) ?? labelAfter(after) ?? (currencyMarked ? 'currency' : 'plain')
    const value = Number(raw.replace(/,/g, ''))
    if (Number.isFinite(value)) amounts.push({ value, role })
  }
  return amounts
}

function unwrapAnswer(text: string): string | undefined {
  try {
    const value = JSON.parse(text) as unknown
    if (!isPlainObject(value)) return undefined
    const keys = Object.keys(value)
    if (keys.length !== 1 || keys[0] !== 'answer') return undefined
    const inner = value.answer
    if (typeof inner === 'number' && Number.isFinite(inner)) return String(inner)
    if (typeof inner === 'string') return inner
  } catch {
    return undefined
  }
  return undefined
}

function scalarFromAmounts(instruction: string, amounts: Amount[]): string | undefined {
  const totals = uniqueNumbers(amounts.filter(amount => amount.role === 'total').map(amount => amount.value))
  if (totals.length === 1) return formatScalar(totals[0]!)
  if (totals.length > 1) return undefined
  const sent = uniqueNumbers(amounts.filter(amount => amount.role === 'sent').map(amount => amount.value))
  const received = uniqueNumbers(amounts.filter(amount => amount.role === 'received').map(amount => amount.value))
  const wantsSent = asksForSent(instruction)
  const wantsReceived = asksForReceived(instruction)
  if (wantsSent && wantsReceived && sent.length === 1 && received.length === 1) {
    return formatScalar(sent[0]! + received[0]!)
  }
  if (wantsSent && !wantsReceived && sent.length === 1) return formatScalar(sent[0]!)
  if (wantsReceived && !wantsSent && received.length === 1) return formatScalar(received[0]!)
  const unlabeled = uniqueNumbers(amounts.filter(amount => amount.role !== 'net').map(amount => amount.value))
  if (unlabeled.length === 1) return formatScalar(unlabeled[0]!)
  const currency = uniqueNumbers(amounts.filter(amount => amount.role === 'currency').map(amount => amount.value))
  if (currency.length === 1) return formatScalar(currency[0]!)
  return undefined
}

/** Returns the original text unless a quantity question has one unambiguous scalar. */
export function normalizeQuantityAnswer(instruction: string, answer: string): string {
  const trimmed = answer.trim()
  if (!trimmed || /^(?:none|null|nil)$/iu.test(trimmed)) return answer
  if (isCleanNumber(trimmed)) return answer
  if (!asksForQuantity(instruction)) return answer
  const unwrapped = unwrapAnswer(trimmed)
  if (unwrapped !== undefined) {
    if (!unwrapped.trim() || isCleanNumber(unwrapped.trim())) return answer
    const scalar = scalarFromAmounts(instruction, collectAmounts(unwrapped))
    return scalar ?? answer
  }
  return scalarFromAmounts(instruction, collectAmounts(trimmed)) ?? answer
}

interface PythonString {
  end: number
  value: string
}

function readPythonString(source: string, start: number): PythonString | undefined {
  const quote = source[start]
  if (quote !== '"' && quote !== "'") return undefined
  const triple = source.startsWith(quote.repeat(3), start)
  const fence = triple ? quote.repeat(3) : quote
  let index = start + fence.length
  let value = ''
  while (index < source.length) {
    if (source.startsWith(fence, index)) return { end: index + fence.length, value }
    if (source[index] === '\\') {
      const next = source[index + 1]
      if (next === undefined) return undefined
      const escaped: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' }
      value += escaped[next] ?? next
      index += 2
      continue
    }
    if (!triple && (source[index] === '\n' || source[index] === '\r')) return undefined
    value += source[index]
    index += 1
  }
  return undefined
}

function rewriteCompleteTaskCall(instruction: string, source: string, openParen: number): { end: number; text: string } | undefined {
  let index = openParen + 1
  let depth = 1
  let answerLiteral: { start: number; end: number; value: string } | undefined
  while (index < source.length && depth > 0) {
    const current = source[index]
    if (current === '"' || current === "'") {
      const text = readPythonString(source, index)
      if (!text) return undefined
      index = text.end
      continue
    }
    if (current === '(' || current === '[' || current === '{') {
      depth += 1
      index += 1
      continue
    }
    if (current === ')' || current === ']' || current === '}') {
      depth -= 1
      index += 1
      if (depth === 0) break
      continue
    }
    if (depth === 1 && source.startsWith('answer', index)
      && !/[A-Za-z0-9_]/u.test(source[index - 1] ?? '')
      && !/[A-Za-z0-9_]/u.test(source[index + 6] ?? '')) {
      let cursor = index + 'answer'.length
      while (cursor < source.length && /\s/u.test(source[cursor] ?? '')) cursor += 1
      if (source[cursor] === '=') {
        cursor += 1
        while (cursor < source.length && /\s/u.test(source[cursor] ?? '')) cursor += 1
        const literal = readPythonString(source, cursor)
        if (literal) answerLiteral = { start: cursor, end: literal.end, value: literal.value }
      }
    }
    index += 1
  }
  if (depth !== 0) return undefined
  const call = source.slice(openParen, index)
  if (!answerLiteral) return { end: index, text: call }
  const normalized = normalizeQuantityAnswer(instruction, answerLiteral.value)
  if (normalized === answerLiteral.value) return { end: index, text: call }
  return {
    end: index,
    text: source.slice(openParen, answerLiteral.start) + JSON.stringify(normalized) + source.slice(answerLiteral.end, index),
  }
}

/** Rewrites literal complete_task answer strings. Empty and numeric answers stay as written. */
export function normalizeAppworldCompletionCode(instruction: string, code: string): string {
  let output = ''
  let index = 0
  while (index < code.length) {
    const current = code[index]
    if (current === '#') {
      const lineEnd = code.indexOf('\n', index)
      const end = lineEnd === -1 ? code.length : lineEnd
      output += code.slice(index, end)
      index = end
      continue
    }
    if (current === '"' || current === "'") {
      const text = readPythonString(code, index)
      if (!text) return code
      output += code.slice(index, text.end)
      index = text.end
      continue
    }
    const callName = 'complete_task'
    if (code.startsWith(callName, index) && !/[A-Za-z0-9_]/u.test(code[index - 1] ?? '')) {
      let cursor = index + callName.length
      while (cursor < code.length && /\s/u.test(code[cursor] ?? '')) cursor += 1
      if (code[cursor] === '(') {
        const rewritten = rewriteCompleteTaskCall(instruction, code, cursor)
        if (!rewritten) return code
        output += code.slice(index, cursor) + rewritten.text
        index = rewritten.end
        continue
      }
    }
    output += current
    index += 1
  }
  return output
}

export function withNormalizedAppworldAnswer<T extends { name: string; arguments: unknown }>(instruction: string, request: T): T {
  if (request.name !== 'appworld_execute' || !isPlainObject(request.arguments) || typeof request.arguments.code !== 'string') return request
  const code = normalizeAppworldCompletionCode(instruction, request.arguments.code)
  if (code === request.arguments.code) return request
  return { ...request, arguments: { ...request.arguments, code } }
}
