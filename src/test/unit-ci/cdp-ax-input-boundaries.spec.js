const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createPageDriver, parseKey } = require('../../app/lib/cdp-ax')

function fakeTabs (handlers) {
  const calls = []
  return {
    calls,
    get: () => ({ url: 'https://a.test/', title: 'T' }),
    send: async (tabId, method, params) => {
      calls.push({ method, params })
      const handler = handlers[method]
      return typeof handler === 'function' ? handler(params) : (handler || {})
    }
  }
}

function textbox ({ nodeId, name, value, backendDOMNodeId }) {
  return {
    nodeId,
    parentId: '1',
    role: { value: 'textbox' },
    ...(name ? { name: { value: name } } : {}),
    ...(value !== undefined ? { value: { value } } : {}),
    backendDOMNodeId
  }
}

const ROOT = { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'T' } }
const ATTRS = {
  12: ['type', 'password'],
  13: ['autocomplete', 'section-login current-password', 'type', 'text'],
  14: ['autocomplete', 'new-password', 'type', 'text'],
  15: ['autocomplete', 'one-time-code', 'type', 'tel'],
  16: ['autocomplete', 'username', 'type', 'text'],
  17: ['type', 'password'],
  18: ['autocomplete', 'one-time-code', 'type', 'text']
}

function secretTree () {
  return {
    nodes: [
      ROOT,
      textbox({ nodeId: '2', name: 'Pass', value: 'synthetic-password', backendDOMNodeId: 12 }),
      textbox({ nodeId: '3', name: 'Current', value: 'synthetic-current', backendDOMNodeId: 13 }),
      textbox({ nodeId: '4', name: 'New', value: 'synthetic-new', backendDOMNodeId: 14 }),
      textbox({ nodeId: '5', name: 'OTP', value: 'synthetic-otp', backendDOMNodeId: 15 }),
      textbox({ nodeId: '6', name: 'User', value: 'public-user', backendDOMNodeId: 16 }),
      textbox({ nodeId: '7', name: 'Empty', backendDOMNodeId: 17 }),
      textbox({ nodeId: '8', value: 'synthetic-unlabeled-otp', backendDOMNodeId: 18 })
    ]
  }
}

function secretTabs (extra = {}) {
  return fakeTabs({
    'Accessibility.getFullAXTree': secretTree(),
    'DOM.describeNode': (params) => ({ node: { attributes: ATTRS[params.backendNodeId] || ['type', 'text'] } }),
    'DOM.getBoxModel': { model: { content: [0, 0, 10, 0, 10, 10, 0, 10], width: 10, height: 10 } },
    ...extra
  })
}

function typed (calls) {
  return calls.filter((call) => call.method === 'Input.insertText' || call.method === 'Input.dispatchKeyEvent' || call.method === 'DOM.focus')
}

test('snapshot masks password and autocomplete secret values, including unlabeled and empty fields', async () => {
  const page = createPageDriver({ tabs: secretTabs() })
  const snap = await page.snapshot('t')
  const body = JSON.stringify(snap)
  for (const secret of ['synthetic-password', 'synthetic-current', 'synthetic-new', 'synthetic-otp', 'synthetic-unlabeled-otp']) {
    assert.equal(body.includes(secret), false, secret)
  }
  for (const name of ['Pass', 'Current', 'New', 'OTP']) {
    const node = snap.nodes.find((item) => item.name === name)
    assert.equal(node.value, '•••')
    assert.ok(node.states.includes('password'))
  }
  const empty = snap.nodes.find((item) => item.name === 'Empty')
  assert.equal(empty.value, undefined)
  assert.ok(empty.states.includes('password'))
  const unlabeled = snap.nodes.find((item) => item.states && item.states.includes('password') && !item.name)
  assert.equal(unlabeled.value, '•••')
  assert.equal(snap.nodes.find((item) => item.name === 'User').value, 'public-user')
})

test('known secret refs refuse type, clear, and submit before any key or text is sent', async () => {
  const tabs = secretTabs()
  const page = createPageDriver({ tabs })
  await page.snapshot('t')
  for (const ref of ['e1', 'e2', 'e3', 'e4', 'e6', 'e7']) {
    await assert.rejects(
      page.type('t', { ref, text: 'synthetic-typed', clear: true, submit: true }),
      (error) => error.code === 'POLICY_DENIED'
    )
  }
  assert.equal(typed(tabs.calls).length, 0)
  await page.type('t', { ref: 'e5', text: 'public-name' })
  assert.deepEqual(tabs.calls.filter((call) => call.method === 'Input.insertText').map((call) => call.params.text), ['public-name'])
})

test('coordinates cannot bypass a known password ref', async () => {
  const tabs = secretTabs()
  const page = createPageDriver({ tabs })
  await page.snapshot('t')
  await assert.rejects(
    page.type('t', { ref: 'e1', x: 4, y: 5, text: 'synthetic-typed', clear: true, submit: true }),
    (error) => error.code === 'POLICY_DENIED'
  )
  assert.equal(typed(tabs.calls).length, 0)
  assert.equal(tabs.calls.some((call) => call.method === 'Input.dispatchMouseEvent'), false)
})

test('coordinate typing refuses a focused password field and does not insert text', async () => {
  const secret = fakeTabs({
    'Runtime.evaluate': { result: { value: true } }
  })
  const denied = createPageDriver({ tabs: secret })
  await assert.rejects(
    denied.type('t', { x: 3, y: 4, text: 'synthetic-typed', clear: true, submit: true }),
    (error) => error.code === 'POLICY_DENIED'
  )
  assert.equal(typed(secret.calls).length, 0)

  const plain = fakeTabs({
    'Runtime.evaluate': { result: { value: false } }
  })
  const allowed = createPageDriver({ tabs: plain })
  assert.deepEqual(await allowed.type('t', { x: 3, y: 4, text: 'public-name' }), { typed: 11 })
  assert.deepEqual(plain.calls.filter((call) => call.method === 'Input.insertText').map((call) => call.params.text), ['public-name'])
})

test('printable keys are denied in a password field; non-printable chords still dispatch', async () => {
  const tabs = fakeTabs({
    'Runtime.evaluate': { result: { value: true } }
  })
  const page = createPageDriver({ tabs })
  for (const key of ['a', '1', 'Space', 'Shift+a', 'Shift+Space']) {
    await assert.rejects(page.press('t', { key }), (error) => error.code === 'POLICY_DENIED')
  }
  assert.equal(tabs.calls.filter((call) => call.method === 'Input.dispatchKeyEvent').length, 0)
  await page.press('t', { key: 'Control+a' })
  await page.press('t', { key: 'ArrowLeft' })
  await page.press('t', { key: 'Control+Shift+Enter' })
  assert.deepEqual(
    tabs.calls.filter((call) => call.method === 'Input.dispatchKeyEvent').map((call) => [call.params.type, call.params.key]),
    [
      ['rawKeyDown', 'a'], ['keyUp', 'a'],
      ['rawKeyDown', 'ArrowLeft'], ['keyUp', 'ArrowLeft'],
      ['keyDown', 'Enter'], ['keyUp', 'Enter']
    ]
  )
})

test('parseKey rejects unknown input and treats shift-modified characters as printable text', () => {
  assert.throws(() => parseKey('Logo+a'), (error) => error.code === 'INVALID_REQUEST')
  assert.throws(() => parseKey('Shift+Nope'), (error) => error.code === 'INVALID_REQUEST')
  assert.equal(parseKey('Shift+a').printable, true)
  assert.equal(parseKey('Shift+Space').printable, true)
  assert.equal(parseKey('Control+a').printable, false)
  assert.equal(parseKey('Control+Shift+a').printable, false)
  assert.equal(parseKey('Enter').printable, false)
})

test('zero-area elements are not clicked or typed into', async () => {
  const tabs = fakeTabs({
    'Accessibility.getFullAXTree': {
      nodes: [
        ROOT,
        { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Go' }, backendDOMNodeId: 11 },
        textbox({ nodeId: '3', name: 'User', value: 'public-user', backendDOMNodeId: 16 })
      ]
    },
    'DOM.describeNode': { node: { attributes: ['autocomplete', 'username', 'type', 'text'] } },
    'DOM.getBoxModel': { model: { content: [0, 0, 10, 0, 10, 0, 0, 0], width: 10, height: 0 } }
  })
  const page = createPageDriver({ tabs })
  await page.snapshot('t')
  await assert.rejects(page.click('t', { ref: 'e1' }), (error) => error.code === 'ELEMENT_NOT_ACTIONABLE')
  await assert.rejects(page.type('t', { ref: 'e2', text: 'public-name' }), (error) => error.code === 'ELEMENT_NOT_ACTIONABLE')
  assert.equal(tabs.calls.some((call) => call.method === 'Input.dispatchMouseEvent' || call.method === 'Input.insertText' || call.method === 'DOM.focus'), false)
})

test('a ref with no DOM node is not clicked', async () => {
  const tabs = fakeTabs({
    'Accessibility.getFullAXTree': {
      nodes: [
        ROOT,
        { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Ghost' } }
      ]
    }
  })
  const page = createPageDriver({ tabs })
  await page.snapshot('t')
  await assert.rejects(page.click('t', { ref: 'e1' }), (error) => error.code === 'STALE_REF')
  assert.equal(tabs.calls.some((call) => call.method === 'Input.dispatchMouseEvent'), false)
})

test('select passes option values as arguments and refuses a non-select or a miss', async () => {
  function driver (result) {
    const tabs = fakeTabs({
      'Accessibility.getFullAXTree': {
        nodes: [ROOT, { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Go' }, backendDOMNodeId: 11 }]
      },
      'DOM.resolveNode': { object: { objectId: 'obj1' } },
      'Runtime.callFunctionOn': { result: { value: result } }
    })
    return { tabs, page: createPageDriver({ tabs }) }
  }
  const payload = "x');alert(1)//"
  const ok = driver(1)
  await ok.page.snapshot('t')
  assert.deepEqual(await ok.page.select('t', { ref: 'e1', values: [payload, 2] }), { selected: 1 })
  const call = ok.tabs.calls.find((item) => item.method === 'Runtime.callFunctionOn')
  assert.equal(call.params.functionDeclaration.includes(payload), false)
  assert.deepEqual(call.params.arguments, [{ value: [payload, '2'] }])

  const notSelect = driver(-1)
  await notSelect.page.snapshot('t')
  await assert.rejects(notSelect.page.select('t', { ref: 'e1', values: ['a'] }), (error) => error.code === 'ELEMENT_NOT_ACTIONABLE')
  const missing = driver(0)
  await missing.page.snapshot('t')
  await assert.rejects(missing.page.select('t', { ref: 'e1', values: ['a'] }), (error) => error.code === 'ELEMENT_NOT_FOUND')
})

test('stale refs and missing selectors do not resolve or upload files', async () => {
  const tabs = fakeTabs({
    'Accessibility.getFullAXTree': {
      nodes: [ROOT, { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Go' }, backendDOMNodeId: 11 }]
    },
    'DOM.resolveNode': { object: { objectId: 'obj1' } },
    'Runtime.callFunctionOn': { result: { value: true } },
    'DOM.getDocument': { root: { nodeId: 4 } },
    'DOM.querySelector': {}
  })
  const page = createPageDriver({ tabs })
  const first = await page.snapshot('t')
  await page.snapshot('t')
  await assert.rejects(page.select('t', { ref: 'e1', snapshotId: first.snapshotId, values: ['a'] }), (error) => error.code === 'STALE_REF')
  await assert.rejects(page.upload('t', { selector: '#missing', files: ['C:\\stage\\a.txt'] }), (error) => error.code === 'ELEMENT_NOT_FOUND')
  assert.equal(tabs.calls.some((call) => call.method === 'Runtime.callFunctionOn' || call.method === 'DOM.setFileInputFiles' || call.method === 'DOM.resolveNode'), false)
})

test('script exceptions are not returned as evaluate results', async () => {
  const failed = fakeTabs({
    'Runtime.evaluate': { exceptionDetails: { text: 'boom' }, result: { value: 'synthetic-leak' } }
  })
  await assert.rejects(
    createPageDriver({ tabs: failed }).evaluate('t', { expression: 'document.cookie' }),
    (error) => error.code === 'INVALID_REQUEST'
  )
  assert.equal(JSON.stringify(failed.calls).includes('synthetic-leak'), false)
  const ok = fakeTabs({ 'Runtime.evaluate': { result: { value: { n: 1 } } } })
  assert.deepEqual(await createPageDriver({ tabs: ok }).evaluate('t', { expression: '1+1' }), { value: { n: 1 }, untrusted: true })
})

test('wait quotes page text and selectors, caps explicit sleeps, and times out', async () => {
  const found = fakeTabs({ 'Runtime.evaluate': { result: { value: true } } })
  let slept = false
  const ready = createPageDriver({
    tabs: found,
    sleep: () => { slept = true; return Promise.resolve() }
  })
  const selector = 'img"]'
  assert.deepEqual(await ready.wait('t', { selector, timeoutMs: 1000 }), { waited: true })
  assert.equal(slept, false)
  assert.equal(found.calls[0].params.expression, `!!document.querySelector(${JSON.stringify(selector)})`)

  let bounded = null
  const timed = fakeTabs({})
  const sleeper = createPageDriver({
    tabs: timed,
    sleep: (ms) => { bounded = ms; return Promise.resolve() }
  })
  assert.deepEqual(await sleeper.wait('t', { ms: 5000, timeoutMs: 100 }), { waited: true })
  assert.equal(bounded, 100)
  assert.equal(timed.calls.length, 0)

  const pending = fakeTabs({ 'Runtime.evaluate': { result: { value: false } } })
  let sleeps = 0
  const waiting = createPageDriver({
    tabs: pending,
    sleep: () => {
      sleeps++
      if (sleeps > 3) throw new Error('wait loop did not honor timeoutMs')
      return new Promise((resolve) => setTimeout(resolve, 20))
    }
  })
  const text = '");alert(1)//'
  await assert.rejects(waiting.wait('t', { text, timeoutMs: 10 }), (error) => error.code === 'TIMEOUT')
  assert.equal(pending.calls[0].params.expression, `document.body&&document.body.innerText.includes(${JSON.stringify(text)})`)
  assert.ok(sleeps >= 1 && sleeps <= 3)
})

test('extract and snapshot limits drop the remainder instead of returning a partial secret', async () => {
  const hidden = 'VISIBLE!HIDDEN-TAIL'
  const tabs = fakeTabs({
    'Accessibility.getFullAXTree': {
      nodes: [ROOT, { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Body' }, backendDOMNodeId: 21 }]
    },
    'DOM.resolveNode': { object: { objectId: 'obj1' } },
    'Runtime.callFunctionOn': { result: { value: hidden } }
  })
  const page = createPageDriver({ tabs })
  await page.snapshot('t')
  const extracted = await page.extract('t', { ref: 'e1', maxChars: 8 })
  assert.deepEqual(extracted, { text: 'VISIBLE!', truncated: true, untrusted: true })
  assert.equal(JSON.stringify(extracted).includes('HIDDEN'), false)

  const secret = 'synthetic-dropped-secret'
  let described = 0
  const limited = fakeTabs({
    'Accessibility.getFullAXTree': {
      nodes: [
        ROOT,
        { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'N'.repeat(250) + 'TAIL' }, backendDOMNodeId: 11 },
        textbox({ nodeId: '3', name: 'Drop', value: secret, backendDOMNodeId: 12 })
      ]
    },
    'DOM.describeNode': () => { described++; return { node: { attributes: ['type', 'password'] } } }
  })
  const snap = await createPageDriver({ tabs: limited }).snapshot('t', { maxNodes: 1 })
  assert.equal(snap.truncated, true)
  assert.equal(snap.nodes.length, 1)
  assert.equal(snap.nodes[0].name.length, 200)
  assert.equal(JSON.stringify(snap).includes('TAIL'), false)
  assert.equal(JSON.stringify(snap).includes(secret), false)
  assert.equal(described, 0)
})
