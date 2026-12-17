const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createBrowserApi } = require('../../app/lib/browser-api')
const { createFakeCdp } = require('./browser-hub-fake-cdp')

const SECRET = 'canary-title-secret'
const agent = { id: 'agent1', role: 'agent', kind: 'agent' }
const admin = { id: 'admin1', role: 'admin', kind: 'admin' }
let requestNumber = 0

function requestId () {
  requestNumber += 1
  return 'req_' + String(requestNumber).padStart(8, '0')
}

function memFs () {
  const files = new Map()
  return {
    files,
    append: (name, line) => files.set(name, (files.get(name) || '') + line),
    read: (name) => files.get(name) || '',
    list: () => [...files.keys()].sort(),
    remove: (name) => files.delete(name)
  }
}

function landed (url) {
  return { frame: { id: 'main', url } }
}

function session (configure) {
  const handlers = {}
  const client = createFakeCdp(handlers)
  Object.assign(handlers, {
    'Target.getTargets': { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://a.test/', title: 'A' }] },
    'Target.attachToTarget': (params) => ({ sessionId: 'S_' + params.targetId }),
    'Target.createTarget': () => ({ targetId: 'Tcreated' }),
    'Accessibility.getFullAXTree': { nodes: [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Go' }, backendDOMNodeId: 5 }] },
    'DOM.getBoxModel': { model: { content: [0, 0, 8, 0, 8, 8, 0, 8], width: 8, height: 8 } },
    'Page.getNavigationHistory': { currentIndex: 1, entries: [{ id: 1, url: 'https://a.test/from' }, { id: 2, url: 'https://a.test/' }] },
    'Page.navigate': () => ({}),
    'Page.reload': () => ({}),
    'Page.navigateToHistoryEntry': () => ({}),
    'Runtime.evaluate': { result: { value: false } }
  }, configure(client))
  const api = createBrowserApi({
    launchBrowser: async () => ({ client, userDataDir: 'ud', profileDirectory: 'Default', close () {}, warnings: [] }),
    resolveSourceDir: () => null,
    auditFs: memFs(),
    deviceInfo: () => ({ deviceId: 'dev1', anubisVersion: '5.7.58' })
  })
  return { api, client }
}

async function openTab (configure) {
  const { api, client } = session(configure)
  const launched = await api.dispatcher.execute({
    v: 1,
    requestId: requestId(),
    command: 'browser.launch',
    params: { engine: 'chrome' }
  }, admin)
  assert.equal(launched.ok, true, JSON.stringify(launched))
  const listed = await api.dispatcher.execute({
    v: 1,
    requestId: requestId(),
    command: 'tab.list',
    browserId: launched.result.browserId,
    params: {}
  }, agent)
  assert.equal(listed.ok, true, JSON.stringify(listed))
  return { api, client, tabId: listed.result.tabs[0].tabId }
}

async function run (api, command, params, extra = {}) {
  return api.dispatcher.execute({ v: 1, requestId: requestId(), command, params, ...extra }, agent)
}

function navigationsSince (client, mark) {
  return client.calls.slice(mark).filter((call) => call.method === 'Page.navigate').map((call) => call.params.url)
}

test('page.title is untrusted, bounded, and redacts known secrets', async () => {
  const title = SECRET + 'T'.repeat(10001)
  const { api, tabId } = await openTab(() => ({
    'Runtime.evaluate': (params) => {
      assert.match(params.expression, /document\.title/)
      return { result: { value: { title, url: 'https://a.test/callback?token=' + SECRET } } }
    }
  }))
  api.redactor.addSecret(SECRET)
  const result = await run(api, 'page.title', {}, { tabId })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.result.untrusted, true)
  assert.equal(result.result.title.startsWith('[REDACTED]'), true)
  assert.equal(result.result.title.includes(SECRET), false)
  assert.equal(result.result.title.length < 10000, true)
  assert.equal(result.result.url.includes(SECRET), false)
  assert.equal(result.result.url.includes('[REDACTED]'), true)
  assert.equal(JSON.stringify(result).includes(SECRET), false)
})

test('page.title fails closed when metadata is missing or the page throws', async () => {
  const script = { title: 12, url: 'https://a.test/' + SECRET, extra: SECRET }
  const responses = [
    { result: { value: script } },
    { result: { value: null } },
    { result: { value: { title: 'ok', url: { href: SECRET } } } },
    { exceptionDetails: { text: SECRET }, result: { value: { title: SECRET, url: SECRET } } }
  ]
  const { api, tabId } = await openTab(() => ({
    'Runtime.evaluate': () => responses.shift()
  }))
  for (const code of ['INTERNAL', 'INTERNAL', 'INTERNAL', 'INVALID_REQUEST']) {
    const result = await run(api, 'page.title', {}, { tabId })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, code)
    assert.equal(JSON.stringify(result).includes(SECRET), false)
    assert.equal(result.result, undefined)
  }
  assert.equal(responses.length, 0)
})

test('history, reload, and input that land on a blocked URL are blanked and denied', async () => {
  const cases = [
    {
      command: 'tab.back',
      params: {},
      canary: 'canary-back',
      url: 'http://127.0.0.1/canary-back',
      configure: (client) => ({
        'Page.getNavigationHistory': { currentIndex: 1, entries: [{ id: 7, url: 'http://127.0.0.1/canary-back' }, { id: 8, url: 'https://a.test/' }] },
        'Page.navigateToHistoryEntry': () => {
          client.emit('Page.frameNavigated', landed('http://127.0.0.1/canary-back'))
          client.emit('Page.loadEventFired')
          return {}
        }
      })
    },
    {
      command: 'tab.forward',
      params: {},
      canary: 'canary-forward',
      url: 'http://192.168.0.8/canary-forward',
      configure: (client) => ({
        'Page.getNavigationHistory': { currentIndex: 0, entries: [{ id: 3, url: 'https://a.test/' }, { id: 4, url: 'http://192.168.0.8/canary-forward' }] },
        'Page.navigateToHistoryEntry': () => {
          client.emit('Page.frameNavigated', landed('http://192.168.0.8/canary-forward'))
          client.emit('Page.loadEventFired')
          return {}
        }
      })
    },
    {
      command: 'tab.reload',
      params: {},
      canary: 'canary-reload',
      url: 'http://10.9.8.7/canary-reload',
      configure: (client) => ({
        'Page.reload': () => {
          client.emit('Page.frameNavigated', landed('http://10.9.8.7/canary-reload'))
          client.emit('Page.loadEventFired')
          return {}
        }
      })
    },
    {
      command: 'page.click',
      params: null,
      canary: 'canary-click',
      url: 'http://169.254.169.254/canary-click',
      configure: (client) => ({
        'Input.dispatchMouseEvent': (params) => {
          if (params.type === 'mouseReleased') client.emit('Page.frameNavigated', landed('http://169.254.169.254/canary-click'))
          return {}
        }
      })
    },
    {
      command: 'page.press',
      params: { key: 'Enter' },
      canary: 'canary-press',
      url: 'file:///tmp/canary-press',
      configure: (client) => ({
        'Input.dispatchKeyEvent': (params) => {
          if (params.type === 'keyUp') client.emit('Page.frameNavigated', landed('file:///tmp/canary-press'))
          return {}
        }
      })
    },
    {
      command: 'page.type',
      params: null,
      canary: 'canary-type',
      url: 'javascript:canary-type',
      configure: (client) => ({
        'Input.insertText': () => {
          client.emit('Page.frameNavigated', landed('javascript:canary-type'))
          return {}
        }
      })
    },
    {
      command: 'tab.goto',
      params: { url: 'https://a.test/go' },
      canary: 'canary-goto',
      url: 'http://[::ffff:7f00:1]/canary-goto',
      configure: (client) => ({
        'Page.navigate': (params) => {
          if (params.url === 'about:blank') return {}
          setImmediate(() => {
            client.emit('Page.frameNavigated', landed('http://[::ffff:7f00:1]/canary-goto'))
            client.emit('Page.loadEventFired')
          })
          return {}
        }
      })
    }
  ]

  for (const item of cases) {
    const { api, client, tabId } = await openTab(item.configure)
    let params = item.params
    if (item.command === 'page.click' || item.command === 'page.type') {
      const snap = await run(api, 'page.snapshot', {}, { tabId })
      assert.equal(snap.ok, true, JSON.stringify(snap))
      const target = { ref: 'e1', snapshotId: snap.result.snapshotId }
      params = item.command === 'page.click' ? { target } : { target, text: 'ok' }
    }
    const mark = client.calls.length
    const result = await run(api, item.command, params, { tabId })
    assert.equal(result.ok, false, item.command + ' ' + JSON.stringify(result))
    assert.equal(result.error.code, 'POLICY_DENIED', item.command)
    assert.equal(JSON.stringify(result).includes(item.canary), false, item.command)
    assert.deepEqual(navigationsSince(client, mark), item.command === 'tab.goto' ? ['https://a.test/go', 'about:blank'] : ['about:blank'], item.command)
  }
})

test('about:blank and an empty location are not treated as blocked navigations', async () => {
  for (const url of ['about:blank', '']) {
    const { api, client, tabId } = await openTab((opened) => ({
      'Input.dispatchMouseEvent': (params) => {
        if (params.type === 'mouseReleased') opened.emit('Page.frameNavigated', landed(url))
        return {}
      }
    }))
    const snap = await run(api, 'page.snapshot', {}, { tabId })
    const mark = client.calls.length
    const result = await run(api, 'page.click', { target: { ref: 'e1', snapshotId: snap.result.snapshotId } }, { tabId })
    assert.equal(result.ok, true, url + ' ' + JSON.stringify(result))
    assert.deepEqual(navigationsSince(client, mark), [])
  }
})

test('a blocked landing is still denied when the corrective blank navigation fails', async () => {
  const { api, client, tabId } = await openTab((opened) => ({
    'Page.navigate': (params) => {
      if (params.url === 'about:blank') throw new Error('corrective navigation failed: canary-blank')
      return {}
    },
    'Page.reload': () => {
      opened.emit('Page.frameNavigated', landed('http://10.1.2.3/canary-blank'))
      opened.emit('Page.loadEventFired')
      return {}
    }
  }))
  const mark = client.calls.length
  const result = await run(api, 'tab.reload', {}, { tabId })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'POLICY_DENIED')
  assert.equal(JSON.stringify(result).includes('canary-blank'), false)
  assert.deepEqual(navigationsSince(client, mark), ['about:blank'])
})
