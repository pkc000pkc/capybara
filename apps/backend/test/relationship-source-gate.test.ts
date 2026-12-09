import assert from 'node:assert/strict'
import test from 'node:test'
import { relationshipSourceBlock, relationshipSourceFailure } from '#core/relationship-source-gate'

function code(body: string): { code: string } {
  return { code: body }
}

const roommatePayment = [
  'relationship_comparison = {',
  '  "instruction_sentence": "Pay my roommates.",',
  '  "filter": "person[\'relationship\'] == \'roommate\'",',
  '  "source": "apis.phone.search_contacts",',
  '  "field": "relationship",',
  '}',
  'people = [person for person in apis.phone.search_contacts() if person[\'relationship\'] == \'roommate\']',
  'apis.venmo.create_payment_request(user_id=people[0]["id"], amount=10)',
].join('\n')

test('a mutation with no named relationship does not need a comparison record', () => {
  assert.equal(relationshipSourceBlock(
    'Pay the outstanding bills.',
    code('apis.venmo.create_payment_request(user_id="user-2", amount=10)'),
  ), undefined)
  assert.equal(relationshipSourceBlock(
    'Pay my roommates.',
    code('apis.phone.search_contacts()'),
  ), undefined)
})

test('a named relationship blocks a mutation until the record quotes the instruction and the field expresses it', () => {
  const instruction = 'Pay my roommates.'
  const missing = relationshipSourceBlock(instruction, code('apis.venmo.create_payment_request(user_id="user-2", amount=10)'))
  assert.equal(missing?.reason, 'missing_record')
  assert.deepEqual(missing?.relationships, ['roommate'])
  const failure = relationshipSourceFailure(missing!)
  assert.equal(failure.code, 'RELATIONSHIP_SOURCE_GATE')
  assert.match(failure.message, /roommates|roommate/)
  assert.equal(failure.message.includes('phone'), false)
  assert.equal(relationshipSourceBlock(instruction, code(roommatePayment)), undefined)
})

test('the comparison starts from the instruction text, and a different relationship field does not pass', () => {
  const instruction = 'Request payment from my coworkers.'
  const restated = [
    'relationship_comparison = {',
    '  "instruction_sentence": "Use the users returned by search_friends.",',
    '  "filter": "apis.venmo.search_friends()",',
    '  "source": "apis.venmo.search_friends",',
    '  "field": "friends",',
    '}',
    'friends = apis.venmo.search_friends()',
    'apis.venmo.create_payment_request(user_id=friends[0]["id"], amount=10)',
  ].join('\n')
  const blocked = relationshipSourceBlock(instruction, code(restated))
  assert.equal(blocked?.reason, 'field_cannot_express_or_record_not_from_instruction')
  assert.deepEqual(blocked?.relationships, ['coworker'])

  const quotedButWrongField = [
    'relationship_comparison = {',
    '  "instruction_sentence": "Request payment from my coworkers.",',
    '  "filter": "apis.venmo.search_friends()",',
    '  "source": "apis.venmo.search_friends",',
    '  "field": "friends",',
    '}',
    'friends = apis.venmo.search_friends()',
    'apis.venmo.create_payment_request(user_id=friends[0]["id"], amount=10)',
  ].join('\n')
  assert.deepEqual(
    relationshipSourceBlock(instruction, code(quotedButWrongField))?.relationships,
    ['coworker'],
  )
})

test('friends may come from a friend field, and roommates may come from a group name', () => {
  const friends = [
    'relationship_comparison = {',
    '  "instruction_sentence": "Pay my friends.",',
    '  "filter": "apis.venmo.search_friends()",',
    '  "source": "apis.venmo.search_friends",',
    '  "field": "friends",',
    '}',
    'friends = apis.venmo.search_friends()',
    'apis.venmo.create_payment_request(user_id=friends[0]["id"], amount=10)',
  ].join('\n')
  assert.equal(relationshipSourceBlock('Pay my friends.', code(friends)), undefined)

  const group = [
    'relationship_comparison = {',
    '  "instruction_sentence": "Pay my roommates.",',
    '  "filter": "group[\'name\'] == \'Roommates\'",',
    '  "source": "apis.splitwise.search_groups",',
    '  "field": "name",',
    '}',
    'groups = [group for group in apis.splitwise.search_groups() if group[\'name\'] == \'Roommates\']',
    'apis.venmo.create_payment_request(user_id=groups[0]["id"], amount=10)',
  ].join('\n')
  assert.equal(relationshipSourceBlock('Pay my roommates.', code(group)), undefined)
})

test('a record whose filter or source is not in the code does not authorize the mutation', () => {
  const decorative = [
    'relationship_comparison = {',
    '  "instruction_sentence": "Pay my roommates.",',
    '  "filter": "person[\'relationship\'] == \'roommate\'",',
    '  "source": "apis.phone.search_contacts",',
    '  "field": "relationship",',
    '}',
    'friends = apis.venmo.search_friends()',
    'apis.venmo.create_payment_request(user_id=friends[0]["id"], amount=10)',
  ].join('\n')
  assert.equal(
    relationshipSourceBlock('Pay my roommates.', code(decorative))?.reason,
    'field_cannot_express_or_record_not_from_instruction',
  )
})
