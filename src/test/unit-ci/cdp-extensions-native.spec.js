const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { createExtensionManager, createExtensionStateStore, createDevModePolicyReader } = require('../../app/lib/cdp-extensions')

const id = 'a'.repeat(32)
const policyId = 'b'.repeat(32)
const storeId = 'c'.repeat(32)

function fixture () {
  const items = [
    { id, name: 'Installed outside Hub', version: '2.0', enabled: false, installType: 'development', mayDisable: true, permissions: ['storage'], hostPermissions: ['https://example.test/*'], path: 'C:\\private\\extension' },
    { id: policyId, name: 'Administrator extension', enabled: true, installType: 'admin', mayDisable: false },
    { id: storeId, name: 'Store extension', enabled: true, installType: 'normal', mayDisable: true }
  ]
  const chrome = {
    runtime: {},
    management: {
      getAll: callback => callback(items),
      setEnabled: (id, value, callback) => {
        items.find(e => e.id === id).enabled = value
        callback()
      }
    },
    developerPrivate: { getProfileConfiguration: done => done({ inDeveloperMode: true }) }
  }
  const opened = []
  const closed = []
  const commands = []
  const tabs = {
    newTab: async options => { opened.push(options); return { tab: { tabId: 'native' } } },
    close: async tabId => { closed.push(tabId) },
    send: async (tabId, method, params) => {
      assert.equal(method, 'Runtime.evaluate')
      assert.equal(params.awaitPromise, true)
      try {
        const value = await vm.runInNewContext(params.expression, { chrome, setTimeout, clearTimeout })
        return { result: { value: JSON.parse(JSON.stringify(value)) } }
      } catch {
        return { exceptionDetails: { text: 'Native failure with C:\\secret\\path' } }
      }
    }
  }
  const client = {
    send: async (method, params) => {
      commands.push(method)
      if (method === 'Extensions.uninstall') items.splice(items.findIndex(e => e.id === params.id), 1)
      return { targetInfos: [{ url: `chrome-extension://${id}/background.js` }] }
    }
  }
  const manager = createExtensionManager({ client, tabs, sleep: async () => {} })
  return { manager, client, tabs, chrome, items, commands, opened, closed }
}

test('native catalog includes existing, disabled, store and policy extensions without local paths', async () => {
  const f = fixture()
  const result = await f.manager.list()
  assert.equal(result.extensions.length, 3)
  assert.equal(result.extensions[0].enabled, false)
  assert.equal(result.extensions[0].installType, 'unpacked')
  assert.deepEqual(result.extensions[0].permissions, ['storage'])
  assert.equal(result.extensions[1].mayModify, false)
  assert.equal(result.extensions[2].installType, 'store')
  assert.equal(result.extensions[2].mayRemove, false)
  assert.equal(result.developerMode, true)
  assert.deepEqual(result.running, [id])
  assert.ok(!JSON.stringify(result).includes('private'))
  assert.deepEqual(f.opened, [{ url: 'chrome://extensions', activate: false }])
  assert.equal(f.closed.length, 1)
})

test('native enable and disable do not uninstall or reload extensions', async () => {
  const f = fixture()
  assert.equal((await f.manager.enable(id)).extension.enabled, true)
  assert.equal((await f.manager.disable(id)).extension.enabled, false)
  assert.equal(f.items.length, 3)
  assert.deepEqual(f.commands, [])
  assert.equal(f.opened.length, f.closed.length)
})

test('new manager reads current browser state instead of remembering earlier commands', async () => {
  const f = fixture()
  await f.manager.enable(id)
  const restarted = createExtensionManager({ client: f.client, tabs: f.tabs })
  assert.equal((await restarted.list()).extensions[0].enabled, true)
  f.items[0].enabled = false
  assert.equal((await restarted.list()).extensions[0].enabled, false)
})

test('native changes respect browser policy and missing extension ids', async () => {
  const f = fixture()
  await assert.rejects(f.manager.disable(policyId), { code: 'POLICY_DENIED' })
  await assert.rejects(f.manager.remove(policyId), { code: 'POLICY_DENIED' })
  await assert.rejects(f.manager.enable('d'.repeat(32)), { code: 'INVALID_REQUEST' })
  await assert.rejects(f.manager.disable('bad-id'), { code: 'INVALID_REQUEST' })
  await assert.rejects(f.manager.remove(storeId), { code: 'CAPABILITY_MISSING' })
  assert.deepEqual(f.commands, [])
})

test('native removal uninstalls an existing disabled unpacked extension', async () => {
  const f = fixture()
  assert.deepEqual(await f.manager.remove(id), { removed: true })
  assert.deepEqual(f.commands, ['Extensions.uninstall'])
  assert.ok(!(await f.manager.list()).extensions.some(e => e.extensionId === id))
})

test('native API failure reports an explicit safe error and always closes temporary tab', async () => {
  const f = fixture()
  f.chrome.runtime.lastError = { message: 'C:\\secret\\profile: native rejected request' }
  await assert.rejects(f.manager.list(), error => {
    assert.equal(error.code, 'EXTENSION_REJECTED')
    assert.ok(!error.message.includes('secret'))
    return true
  })
  assert.equal(f.opened.length, f.closed.length)
})

test('unavailable native API is not reported as an empty successful list', async () => {
  const f = fixture()
  delete f.chrome.management
  await assert.rejects(f.manager.list(), { code: 'CAPABILITY_MISSING' })
  assert.equal(f.closed.length, 1)
})

test('saved extension store isolates profiles, stores opaque ids and rejects corrupt data', t => {
  const fs = require('node:fs')
  const path = require('node:path')
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'anubis-extension-state-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = createExtensionStateStore({ root, userDataDir: 'managed', profileDirectory: 'Profile 1' })
  const other = createExtensionStateStore({ root, userDataDir: 'managed', profileDirectory: 'Default' })
  assert.deepEqual(store.read(), [])
  const state = [{ extensionId: id, stagedId: 'st_123-extension', enabled: false }]
  store.write(state)
  assert.deepEqual(store.read(), state)
  assert.deepEqual(other.read(), [])
  const file = path.join(root, fs.readdirSync(root)[0])
  assert.ok(!fs.readFileSync(file, 'utf8').includes('Profile 1'))
  fs.writeFileSync(file, JSON.stringify([{ ...state[0], stagedId: '..\\outside' }]))
  assert.throws(() => store.read(), { code: 'EXTENSION_REJECTED' })
  fs.writeFileSync(file, JSON.stringify([state[0], state[0]]))
  assert.throws(() => store.read(), { code: 'EXTENSION_REJECTED' })
  fs.writeFileSync(file, '{}')
  assert.throws(() => store.read(), { code: 'EXTENSION_REJECTED' })
})

test('disabled saved extensions are listed explicitly as not loaded, never executed during restore', async () => {
  const f = fixture()
  f.items.splice(0, 1)
  let written
  const saved = [{ extensionId: id, stagedId: 'st_saved', enabled: false }]
  const manager = createExtensionManager({
    client: f.client,
    tabs: f.tabs,
    extensionState: { read: () => saved, write: state => { written = state } },
    resolveSource: () => 'C:\\staging',
    fsApi: { readFileSync: () => JSON.stringify({ manifest_version: 3, name: 'Saved', version: '1.0' }) }
  })
  await manager.restore()
  assert.deepEqual(f.commands, [])
  const list = await manager.list()
  const item = list.extensions.find(e => e.extensionId === id)
  assert.equal(item.enabled, false)
  assert.equal(item.installed, false)
  await manager.remove(id)
  assert.deepEqual(written, [])
  assert.ok(!f.commands.includes('Extensions.uninstall'))
})

const MAX_EXTENSION_BYTES = 64 * 1024 * 1024
const mv3 = JSON.stringify({ manifest_version: 3, name: 'Fixture', version: '1.0.0' })

function trackedManager ({ fsApi, resolveSource, extensionState, readDevModePolicy, tabs, client, engine } = {}) {
  const calls = []
  const resolved = []
  const manager = createExtensionManager({
    client: client || {
      async send (method) {
        calls.push(method)
        throw new Error('stop-after-acceptance')
      }
    },
    tabs: tabs || {
      newTab: async () => { throw new Error('extensions page must not open') },
      close: async () => {},
      send: async () => { throw new Error('extensions page must not be scripted') }
    },
    fsApi,
    resolveSource: resolveSource || (source => {
      resolved.push(source)
      return source && source.dir
    }),
    extensionState,
    readDevModePolicy,
    engine,
    sleep: async () => {}
  })
  return { manager, calls, resolved }
}

function memoryExtension ({ manifest = mv3, names = ['manifest.json'], size = 1, link = null } = {}) {
  return {
    readFileSync () { return manifest },
    readdirSync () {
      return names.map(name => ({
        name,
        isSymbolicLink: () => name === link,
        isDirectory: () => false
      }))
    },
    statSync () { return { size } }
  }
}

function realExtension (t, manifest = mv3) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anubis-ext-load-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'unpacked')
  fs.mkdirSync(path.join(dir, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), manifest)
  return { root, dir }
}

test('unpacked install rejects symlinks, bad manifests and oversized trees before CDP', async t => {
  const secret = 'extension-secret-canary'
  const linked = realExtension(t)
  const outside = path.join(linked.root, 'outside.txt')
  fs.writeFileSync(outside, secret)
  fs.symlinkSync(outside, path.join(linked.dir, 'nested', 'escape'))
  const real = trackedManager()
  await assert.rejects(real.manager.install({ source: { stagedId: 'st_linked', dir: linked.dir } }), error => {
    assert.equal(error.code, 'EXTENSION_REJECTED')
    assert.equal(error.message, 'Extension contains a symbolic link')
    assert.equal(error.message.includes(secret), false)
    assert.equal(error.message.includes(outside), false)
    return true
  })
  assert.deepEqual(real.calls, [])

  const rejected = [
    ['{', 'manifest.json is missing or invalid'],
    [JSON.stringify({ manifest_version: 2, name: 'Old' }), 'Only unpacked Manifest V3 extensions are supported'],
    [JSON.stringify({ manifest_version: 3, name: '' }), 'manifest.json has no name'],
    [JSON.stringify({ manifest_version: 3 }), 'manifest.json has no name']
  ]
  for (const [manifest, message] of rejected) {
    const gate = trackedManager({ fsApi: memoryExtension({ manifest }) })
    await assert.rejects(gate.manager.install({ source: { stagedId: 'st_bad', dir: 'unused' } }), error => {
      return error.code === 'EXTENSION_REJECTED' && error.message === message
    })
    assert.deepEqual(gate.calls, [])
  }

  for (const fsApi of [
    memoryExtension({ names: ['escape.link'], link: 'escape.link' }),
    memoryExtension({ names: Array.from({ length: 3001 }, (_, index) => 'f' + index) }),
    memoryExtension({ size: MAX_EXTENSION_BYTES + 1 })
  ]) {
    const gate = trackedManager({ fsApi })
    await assert.rejects(gate.manager.install({ source: { stagedId: 'st_large', dir: 'unused' } }), error => {
      return error.code === 'EXTENSION_REJECTED' || error.code === 'LIMIT_EXCEEDED'
    })
    assert.deepEqual(gate.calls, [], 'rejected extension trees must not reach Extensions.loadUnpacked')
  }

  const bom = trackedManager({ fsApi: memoryExtension({ manifest: '\uFEFF' + mv3 }) })
  await assert.rejects(bom.manager.install({ source: { stagedId: 'st_bom', dir: 'unused' } }), error => {
    return error.code === 'EXTENSION_REJECTED' && error.message.includes('stop-after-acceptance')
  })
  assert.deepEqual(bom.calls, ['Extensions.loadUnpacked'])
  const exact = trackedManager({ fsApi: memoryExtension({ size: MAX_EXTENSION_BYTES }) })
  await assert.rejects(exact.manager.install({ source: { stagedId: 'st_exact', dir: 'unused' } }), error => {
    return error.code === 'EXTENSION_REJECTED' && error.message.includes('stop-after-acceptance')
  })
  assert.deepEqual(exact.calls, ['Extensions.loadUnpacked'])
})

test('install accepts only a staged or catalog folder and never a caller-supplied digest', async () => {
  const gate = trackedManager({ resolveSource: () => { throw new Error('path resolver must not run') } })
  for (const source of [null, {}, { sha256: 'ab'.repeat(32) }, { stagedId: 'st_ok', sha256: 'ab'.repeat(32) }]) {
    await assert.rejects(gate.manager.install({ source }), { code: 'CAPABILITY_MISSING' })
  }
  assert.deepEqual(gate.calls, [])
  const unknown = trackedManager({ resolveSource: () => null })
  await assert.rejects(unknown.manager.install({ source: { stagedId: 'missing' } }), { code: 'INVALID_REQUEST' })
  await assert.rejects(unknown.manager.install({ source: { catalogId: 'missing' } }), { code: 'INVALID_REQUEST' })
  assert.deepEqual(unknown.calls, [])
})

function browserBackedManager (t, { savedId, onLoad }) {
  const folder = realExtension(t)
  const writes = []
  const commands = []
  const items = []
  const chrome = {
    runtime: {},
    management: { getAll: callback => callback(items) },
    developerPrivate: { getProfileConfiguration: done => done({ inDeveloperMode: false }) }
  }
  const { manager } = trackedManager({
    client: {
      async send (method) {
        commands.push(method)
        if (method === 'Extensions.loadUnpacked') {
          const extensionId = onLoad(items)
          return { id: extensionId }
        }
        return { targetInfos: [] }
      }
    },
    tabs: {
      newTab: async () => ({ tab: { tabId: 'native' } }),
      close: async () => {},
      send: async (tabId, method, params) => {
        const value = await vm.runInNewContext(params.expression, { chrome, setTimeout, clearTimeout })
        return { result: { value: JSON.parse(JSON.stringify(value)) } }
      }
    },
    resolveSource: () => folder.dir,
    extensionState: {
      read: () => [{ extensionId: savedId, stagedId: 'st_saved', enabled: true }],
      write: state => writes.push(state)
    }
  })
  return { manager, commands, writes }
}

test('restore accepts the saved extension id and refuses a folder that loads as a different one', async t => {
  const savedId = id
  const loadedId = 'd'.repeat(32)
  const extension = {
    name: 'Fixture',
    version: '1.0.0',
    enabled: true,
    installType: 'development',
    mayDisable: true
  }
  const matched = browserBackedManager(t, {
    savedId,
    loadedId,
    onLoad (items) {
      items.push({ ...extension, id: savedId })
      return savedId
    }
  })
  await matched.manager.restore()
  assert.deepEqual(matched.writes, [])
  assert.deepEqual(matched.commands, ['Extensions.loadUnpacked'])

  const swapped = browserBackedManager(t, {
    savedId,
    loadedId,
    onLoad (items) {
      items.push({ ...extension, id: loadedId })
      return loadedId
    }
  })
  await assert.rejects(swapped.manager.restore(), error => {
    return error.code === 'EXTENSION_REJECTED' && error.message === 'Saved extension identity changed'
  })
  assert.deepEqual(swapped.writes, [])
  assert.deepEqual(swapped.commands, ['Extensions.loadUnpacked'])
})

test('developer-mode policy is a read-only registry lookup and blocks enabling', async () => {
  const queries = []
  const readDevModePolicy = createDevModePolicyReader({
    platform: 'win32',
    execFileSync (command, args, options) {
      queries.push({ command, args, options })
      if (args[1] === 'HKLM\\SOFTWARE\\Policies\\Google\\Chrome') return 'ExtensionDeveloperModeSettings    REG_DWORD    0x1'
      if (args[1] === 'HKCU\\SOFTWARE\\Policies\\Microsoft\\Edge') return 'ExtensionDeveloperModeSettings    REG_DWORD    0x0'
      throw Object.assign(new Error('registry value missing'), { status: 1 })
    }
  })
  assert.equal(readDevModePolicy('chrome'), 'disallow')
  assert.equal(queries.length, 1)
  assert.equal(readDevModePolicy('edge'), 'allow')
  assert.deepEqual(queries.map(query => query.args[0]), ['query', 'query', 'query'])
  assert.deepEqual(queries.map(query => query.command), ['reg', 'reg', 'reg'])
  assert.deepEqual(queries.map(query => query.args[1]), [
    'HKLM\\SOFTWARE\\Policies\\Google\\Chrome',
    'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge',
    'HKCU\\SOFTWARE\\Policies\\Microsoft\\Edge'
  ])
  assert.deepEqual(queries[0].options, { encoding: 'utf8', windowsHide: true, timeout: 3000 })
  const absent = createDevModePolicyReader({
    platform: 'linux',
    execFileSync () { throw new Error('registry must not be queried off Windows') }
  })
  assert.equal(absent('chrome'), undefined)

  const opened = []
  const { manager } = trackedManager({
    readDevModePolicy,
    tabs: {
      newTab: async options => { opened.push(options); return { tab: { tabId: 'should-not-open' } } },
      close: async () => {},
      send: async () => ({ result: { value: true } })
    }
  })
  await assert.rejects(manager.setDevMode(true), { code: 'POLICY_DENIED' })
  assert.deepEqual(await manager.setDevMode(false), { enabled: false, method: 'policy', restartRequired: false })
  assert.deepEqual(opened, [])
})

test('a missing developer-mode toggle closes the extensions tab and does not report success', async () => {
  const closed = []
  const { manager } = trackedManager({
    readDevModePolicy: () => undefined,
    engine: 'edge',
    tabs: {
      newTab: async options => {
        assert.deepEqual(options, { url: 'edge://extensions', activate: false })
        return { tab: { tabId: 'edge-tab' } }
      },
      close: async tabId => { closed.push(tabId) },
      send: async () => ({ result: { value: null } })
    }
  })
  await assert.rejects(manager.setDevMode(true), { code: 'CAPABILITY_MISSING' })
  assert.deepEqual(closed, ['edge-tab'])
  const mismatched = []
  let checks = 0
  const failing = trackedManager({
    readDevModePolicy: () => 'allow',
    tabs: {
      newTab: async () => ({ tab: { tabId: 'chrome-tab' } }),
      close: async tabId => { mismatched.push(tabId) },
      send: async () => ({ result: { value: checks++ === 0 } })
    }
  })
  await assert.rejects(failing.manager.setDevMode(true), { code: 'INTERNAL' })
  assert.deepEqual(mismatched, ['chrome-tab'])
  checks = 0
  const passing = trackedManager({
    readDevModePolicy: () => undefined,
    tabs: {
      newTab: async options => {
        assert.deepEqual(options, { url: 'chrome://extensions', activate: false })
        return { tab: { tabId: 'chrome-tab' } }
      },
      close: async () => {},
      send: async () => ({ result: { value: true } })
    }
  })
  assert.deepEqual(await passing.manager.setDevMode(true), { enabled: true, method: 'ui-toggle', restartRequired: false })
})

test('native read errors and write errors never become empty successful state', () => {
  const store = createExtensionStateStore({
    root: 'root',
    userDataDir: 'managed',
    fsApi: {
      readFileSync () { throw Object.assign(new Error('Cannot read saved state'), { code: 'EACCES' }) },
      mkdirSync () {},
      writeFileSync () { throw new Error('disk full') }
    }
  })
  assert.throws(() => store.read(), /Cannot read/)
  assert.throws(() => store.write([]), /disk full/)
})
