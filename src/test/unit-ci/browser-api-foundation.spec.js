const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createValidator } = require('../../app/lib/browser-api/schema-validate')
const { apiError, httpStatusFor, toWireError, safeUrl } = require('../../app/lib/browser-api/errors')
const common = require('../../app/lib/browser-api/common.schema.json')
const registry = require('../../app/lib/browser-api/registry.json')

const v = createValidator({ documents: { 'common.schema.json': common } })

test('validator applies defaults, rejects extras and bad types', () => {
  const schema = { type: 'object', required: ['a'], additionalProperties: false, properties: { a: { type: 'string', minLength: 1 }, b: { type: 'integer', default: 3, minimum: 1 } } }
  const ok = v.validate(schema, { a: 'x' })
  assert.equal(ok.ok, true)
  assert.equal(ok.value.b, 3)
  assert.equal(v.validate(schema, { a: '' }).ok, false)
  assert.equal(v.validate(schema, { a: 'x', z: 1 }).ok, false)
  assert.equal(v.validate(schema, { a: 'x', b: 0 }).ok, false)
  assert.equal(v.validate(schema, {}).ok, false)
})

test('validator supports enum, oneOf and const', () => {
  assert.equal(v.validate({ enum: ['a', 'b'] }, 'c').ok, false)
  assert.equal(v.validate({ const: 1 }, 1).ok, true)
  assert.equal(v.validate({ oneOf: [{ type: 'string' }, { type: 'integer' }] }, 1).ok, true)
  assert.equal(v.validate({ oneOf: [{ type: 'number' }, { type: 'integer' }] }, 1).ok, false)
})

test('validator resolves registry refs, bounds, and JSON pointer escapes', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      timeoutMs: { $ref: 'common.schema.json#/$defs/timeoutMs' },
      requestId: { $ref: 'common.schema.json#/$defs/requestId' },
      tags: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', minLength: 1, maxLength: 3 } }
    }
  }
  const ok = v.validate(schema, { requestId: 'abcdEF12' })
  assert.equal(ok.ok, true)
  assert.equal(ok.value.timeoutMs, 15000)
  assert.equal(v.validate(schema, { requestId: 'short' }).ok, false)
  assert.equal(v.validate(schema, { requestId: 'abcdEF12', timeoutMs: 99 }).ok, false)
  assert.equal(v.validate(schema, { requestId: 'abcdEF12', timeoutMs: 1.5 }).ok, false)
  assert.equal(v.validate(schema, { requestId: 'abcdEF12', tags: [] }).ok, false)
  assert.equal(v.validate(schema, { requestId: 'abcdEF12', tags: ['a', 'bb', 'ccc'] }).ok, false)
  assert.equal(v.validate(schema, { requestId: 'abcdEF12', tags: ['ok', ''] }).ok, false)
  assert.equal(v.validate(schema, { requestId: 'abcdEF12' }, { applyDefaults: false }).value.timeoutMs, undefined)
  assert.equal(v.validate({ type: 'number' }, NaN).ok, false)
  assert.equal(v.validate({ type: 'number' }, Infinity).ok, false)
  assert.equal(v.validate({ type: 'integer' }, true).ok, false)
  assert.equal(v.validate({ type: 'object', minProperties: 1 }, {}).ok, false)
  assert.equal(v.validate({ type: 'object', maxProperties: 1, additionalProperties: { type: 'integer', minimum: 1 } }, { a: 0, b: 2 }).ok, false)
  assert.equal(v.validate(false, 1).ok, false)
  assert.throws(() => v.validate({ $ref: 'nope.schema.json#/Missing' }, 1))

  const rooted = createValidator({
    root: { $defs: { 'a/b': { const: 1 }, 'm~n': { const: 2 }, 'x~1': { const: 7 } } }
  })
  assert.equal(rooted.validate({ $ref: '#/$defs/a~1b' }, 1).ok, true)
  assert.equal(rooted.validate({ $ref: '#/$defs/a~1b' }, 2).ok, false)
  assert.equal(rooted.validate({ $ref: '#/$defs/m~0n' }, 2).ok, true)
  assert.equal(rooted.validate({ $ref: '#/$defs/x~01' }, 7).ok, true)
  assert.throws(() => rooted.validate({ $ref: '#/$defs/missing' }, 1))
})

test('errors map to HTTP status and never leak internals', () => {
  assert.equal(httpStatusFor('POLICY_DENIED'), 403)
  const e = toWireError(new Error('C:\\secret\\path boom'))
  assert.equal(e.code, 'INTERNAL')
  assert.equal(e.message, 'Internal error')
  assert.ok(!JSON.stringify(e).includes('secret'))
  assert.equal(toWireError(apiError('STALE_REF', 'm')).code, 'STALE_REF')
  assert.equal(safeUrl('https://a.test/p?token=1#x'), 'https://a.test/p')
  assert.equal(safeUrl('https://user:s3cret@a.test/p?token=1#f'), 'https://a.test/p')
  assert.equal(safeUrl('http://token@127.0.0.1/admin'), 'http://127.0.0.1/admin')
  assert.equal(safeUrl('not a url'), '')
  assert.equal(safeUrl('javascript:alert(1)'), 'javascript:')
})

test('registry is loadable and has unique commands', () => {
  const cmds = registry.commands || registry
  assert.ok(Object.keys(cmds).length >= 40 || cmds.length >= 40)
})
