import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeAppworldCompletionCode, normalizeQuantityAnswer, withNormalizedAppworldAnswer } from '#core/answer-normalization'

const quantity = 'How much money is in the account?'
const bothDirections = 'How much money have I sent or received since March?'

test('prose with one stated total becomes that scalar', () => {
  const prose = 'After checking the ledger, the total is 1213, with 10 pending and 4 already settled.'
  assert.equal(normalizeQuantityAnswer(quantity, prose), '1213')
  const code = 'print("checked")\napis.supervisor.complete_task(answer="After checking the ledger, the total is 1213, with 10 pending and 4 already settled.")'
  assert.equal(
    normalizeAppworldCompletionCode(quantity, code),
    'print("checked")\napis.supervisor.complete_task(answer="1213")',
  )
})

test('an answer that is already a number is left unchanged', () => {
  assert.equal(normalizeQuantityAnswer(quantity, '786'), '786')
  assert.equal(normalizeQuantityAnswer(quantity, '786.0'), '786.0')
  assert.equal(normalizeQuantityAnswer(quantity, '{"answer":"786"}'), '{"answer":"786"}')
  const code = 'apis.supervisor.complete_task(answer="786")'
  assert.equal(normalizeAppworldCompletionCode(quantity, code), code)
  const numeric = 'apis.supervisor.complete_task(answer=786)'
  assert.equal(normalizeAppworldCompletionCode(quantity, numeric), numeric)
})

test('ambiguous prose with several numbers is left unchanged', () => {
  const prose = 'I see 10 in one place and 20 in another.'
  assert.equal(normalizeQuantityAnswer(quantity, prose), prose)
  const code = `apis.supervisor.complete_task(answer='${prose}')`
  assert.equal(normalizeAppworldCompletionCode(quantity, code), code)
})

test('empty and missing completions stay empty', () => {
  assert.equal(normalizeQuantityAnswer(quantity, ''), '')
  assert.equal(normalizeQuantityAnswer(quantity, 'None'), 'None')
  for (const code of [
    'apis.supervisor.complete_task()',
    'apis.supervisor.complete_task(answer=None)',
    'apis.supervisor.complete_task(answer="")',
    'apis.supervisor.complete_task(answer=answer)',
  ]) {
    assert.equal(normalizeAppworldCompletionCode(quantity, code), code)
    assert.equal(normalizeAppworldCompletionCode('Reject every pending request.', code), code)
  }
})

test('sent and received amounts are added only when the question asks for both', () => {
  const prose = 'SENT 759.0 and RECEIVED 454.0, so the net is -305.0.'
  assert.equal(normalizeQuantityAnswer(bothDirections, prose), '1213')
  assert.equal(normalizeQuantityAnswer('How much money have I sent since March?', prose), '759')
  const several = 'I sent 100 to one person and sent 200 to another, and received 50.'
  assert.equal(normalizeQuantityAnswer(bothDirections, several), several)
})

test('a non-quantity instruction does not rewrite a prose completion', () => {
  const code = 'apis.supervisor.complete_task(answer="Denied 8 requests and left 13 untouched.")'
  assert.equal(normalizeAppworldCompletionCode('Reject every pending request from the existing list.', code), code)
})

test('only an appworld execution code argument is rewritten', () => {
  const request = {
    name: 'appworld_execute',
    arguments: { code: 'apis.supervisor.complete_task(answer="The total is 42.")' },
  }
  assert.equal(withNormalizedAppworldAnswer(quantity, request).arguments.code, 'apis.supervisor.complete_task(answer="42")')
  const other = { name: 'read_file', arguments: { code: request.arguments.code } }
  assert.equal(withNormalizedAppworldAnswer(quantity, other), other)
})
