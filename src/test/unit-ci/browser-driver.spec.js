const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createCdpDriver, createRbiDriver, createDriverHub, assertDriver, CAPS } = require('../../app/lib/browser-driver')
const { createFakeCdp } = require('./browser-hub-fake-cdp')

function mk (opts = {}) {
  let n = 0
  const launched = []
  const client = createFakeCdp(opts.handlers || {
    'Target.getTargets': { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://a.test/', title: 'A' }] },
    'Storage.getCookies': { cookies: [{ name: 'sid', value: 'SECRETVAL', domain: '.a.test' }, { name: 'o', value: 'x', domain: 'other.test' }] }
  })
  const events = []
  const driver = createCdpDriver({
    engine: opts.engine,
    launchBrowser: async (o) => {
      launched.push(o)
      const handle = {
        client,
        userDataDir: 'ud',
        profileDirectory: 'Default',
        child: opts.child,
        close () { handle.closed = true },
        warnings: []
      }
      return handle
    },
    catalog: opts.catalog,
    historyReader: opts.historyReader,
    getLimits: () => opts.limits || { maxBrowsers: 1, maxTabsPerBrowser: 5 },
    onActiveTarget: opts.onActiveTarget,
    ...(opts.makeTabs ? { makeTabs: opts.makeTabs } : {}),
    ...(opts.makePage ? { makePage: opts.makePage } : {}),
    ...(opts.makeDownloads ? { makeDownloads: opts.makeDownloads } : {}),
    emit: (e, d) => events.push([e, d]),
    idGen: (p) => p + 'abcd' + String(++n).padStart(4, '0')
  })
  return { driver, launched, client, events }
}

function answerCreateTarget (client) {
  const original = client.send.bind(client)
  let created = 0
  client.send = async (method, params, sessionId) => {
    if (method !== 'Target.createTarget') return original(method, params, sessionId)
    const targetId = 'N' + (++created)
    client.emit('Target.targetCreated', { targetInfo: { type: 'page', targetId, url: params.url || 'about:blank', title: '' } })
    return { targetId }
  }
}

test('contract: RBI stub has no capabilities and rejects with NOT_SUPPORTED_BY_ENGINE', async () => {
  const rbi = createRbiDriver()
  assert.equal(rbi.capabilities().size, 0)
  assert.throws(() => rbi.listTabs('b'), (e) => e.code === 'NOT_SUPPORTED_BY_ENGINE')
  assert.throws(() => assertDriver({}), TypeError)
})

test('launch is dedicated by default, enforces limits, rejects extensions/devMode', async () => {
  const { driver, launched } = mk()
  await assert.rejects(driver.launch({ extensions: ['x'] }), (e) => e.code === 'CAPABILITY_MISSING')
  await assert.rejects(driver.launch({ devMode: true }), (e) => e.code === 'CAPABILITY_MISSING')
  const r = await driver.launch({})
  assert.equal(r.profileMode, 'dedicated')
  assert.equal(launched[0].profileMode, 'dedicated')
  assert.equal(launched[0].unsafeExtensionDebugging, false)
  await assert.rejects(driver.launch({ profileMode: 'ephemeral' }), (e) => e.code === 'LIMIT_EXCEEDED')
})

test('flags are allowlisted', async () => {
  const { driver, launched } = mk()
  await driver.launch({ flags: ['--lang=en', '--remote-debugging-port=1', '--disable-web-security'] })
  assert.deepEqual(launched[0].extraFlags, ['--lang=en'])
})

test('tabs are listed with browserId, routed by tabId, and closed', async () => {
  const { driver, client } = mk()
  const { browserId } = await driver.launch({})
  const { tabs } = driver.listTabs(browserId)
  assert.equal(tabs[0].browserId, browserId)
  assert.equal(driver.ownsTab(tabs[0].tabId), true)
  const hub = createDriverHub({ drivers: [driver, createRbiDriver()] })
  assert.equal(hub.forTab(tabs[0].tabId), driver)
  assert.equal(hub.forBrowser(browserId), driver)
  assert.throws(() => hub.forBrowser('b_nope'), (e) => e.code === 'BROWSER_NOT_FOUND')
  client.send = ((o) => async (m, p, s) => { const r = await o(m, p, s); if (m === 'Target.closeTarget') client.emit('Target.targetDestroyed', { targetId: p.targetId }); return r })(client.send.bind(client))
  assert.deepEqual(await driver.closeTab(tabs[0].tabId), { closed: true })
  await driver.closeBrowser(browserId)
  assert.equal(driver.listBrowsers().length, 0)
})

test('capabilities: history only when reader available; profiles when catalog', () => {
  assert.ok(!mk().driver.capabilities().has(CAPS.HISTORY))
  const { driver } = mk({ historyReader: { available: true }, catalog: {} })
  assert.ok(driver.capabilities().has(CAPS.HISTORY))
  assert.ok(driver.capabilities().has(CAPS.PROFILES))
})

test('cookies filter by domain', async () => {
  const { driver } = mk()
  const { browserId } = await driver.launch({})
  const all = await driver.cookies(browserId)
  assert.equal(all.length, 2)
  assert.equal((await driver.cookies(browserId, { domains: ['a.test'] })).length, 1)
})

test('profile selection goes through catalog and picks the directory', async () => {
  const catalog = { resolve: (id) => id === 'p_x' ? { engine: 'chrome', dir: 'Profile 1' } : null, selected: () => null, select: (e, id) => id === 'p_x', enumerate: () => ({ profiles: [] }) }
  const { driver, launched } = mk({ catalog })
  await assert.rejects(driver.launch({ profileId: 'p_bad' }), (e) => e.code === 'PROFILE_NOT_FOUND')
  await driver.launch({ profileId: 'p_x', profileMode: 'managed-copy' })
  assert.equal(launched[0].profileDirectory, 'Profile 1')
})

test('adopts Browser engine handles once and unregisters only after the last view closes', async () => {
  const { driver, client, launched, events } = mk()
  let closed = 0
  const handle = { client, userDataDir: 'user-profile', profileId: 'p_shared', close: () => { closed++ } }
  const first = await driver.attach(handle, { sessionId: 'view-one', targetId: 'T1' })
  const second = await driver.attach(handle, { sessionId: 'view-two', targetId: 'T1' })
  assert.equal(first.browserId, second.browserId)
  assert.equal(launched.length, 0)
  assert.equal(driver.listBrowsers()[0].profileId, 'p_shared')
  assert.deepEqual(driver.listBrowsers()[0].sessionIds, ['view-one', 'view-two'])
  driver.detachSession('view-one')
  assert.deepEqual(driver.listBrowsers()[0].sessionIds, ['view-two'])
  driver.detachSession('view-two')
  assert.deepEqual(driver.listBrowsers(), [])
  assert.equal(closed, 0, 'Detaching the Hub must not kill Browser engine')
  const count = events.length
  client.emit('Target.targetCreated', { targetInfo: { targetId: 'orphan', type: 'page' } })
  assert.equal(events.length, count, 'Detached managers must not emit ghost tab events')
})

test('cookie domain filters match a site and its subdomains only', async () => {
  const { driver } = mk({
    handlers: {
      'Target.getTargets': { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://a.test/', title: 'A' }] },
      'Storage.getCookies': {
        cookies: [
          { name: 'apex', domain: '.a.test' },
          { name: 'sub', domain: 'sub.a.test' },
          { name: 'prefix', domain: 'nota.test' },
          { name: 'lookalike', domain: 'a.test.evil.com' }
        ]
      }
    }
  })
  const { browserId } = await driver.launch({})
  const names = (await driver.cookies(browserId, { domains: ['a.test'] })).map((cookie) => cookie.name).sort()
  assert.deepEqual(names, ['apex', 'sub'])
})

test('a second dedicated browser cannot reuse a live profile, while ephemeral can', async () => {
  let n = 0
  const launched = []
  const driver = createCdpDriver({
    launchBrowser: async (options) => {
      launched.push(options)
      return {
        client: createFakeCdp({
          'Target.getTargets': { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://a.test/', title: 'A' }] }
        }),
        userDataDir: 'ud',
        close () {},
        warnings: []
      }
    },
    getLimits: () => ({ maxBrowsers: 3, maxTabsPerBrowser: 5 }),
    idGen: (prefix) => prefix + String(++n)
  })
  const first = await driver.launch({})
  await assert.rejects(driver.launch({}), (e) => e.code === 'BROWSER_ALREADY_RUNNING')
  assert.equal(launched.length, 1)
  const ephemeral = await driver.launch({ profileMode: 'ephemeral' })
  assert.equal(ephemeral.profileMode, 'ephemeral')
  assert.notEqual(ephemeral.browserId, first.browserId)
  assert.equal(launched[1].profileMode, 'ephemeral')
  assert.equal(driver.listBrowsers().length, 2)
})

test('native password transfer requires a visible browser and that browser process', async () => {
  const child = { pid: 4242 }
  const limits = { maxBrowsers: 1, maxTabsPerBrowser: 5 }
  const headless = mk({ limits, child, engine: 'edge' })
  const hidden = await headless.driver.launch({ headless: true })
  let called = false
  await assert.rejects(
    async () => headless.driver.nativePasswordTransfer(hidden.browserId, () => { called = true }, { kind: 'export' }),
    (e) => e.code === 'CAPABILITY_MISSING'
  )
  assert.equal(called, false)

  const visible = mk({ limits, child, engine: 'edge' })
  const shown = await visible.driver.launch({})
  const result = await visible.driver.nativePasswordTransfer(shown.browserId, (options) => {
    assert.equal(options.engine, 'edge')
    assert.equal(options.kind, 'export')
    assert.equal(options.pid, 4242)
    assert.equal(options.client, visible.client)
    assert.equal(typeof options.tabs.get, 'function')
    return { imported: true }
  }, { kind: 'export' })
  assert.deepEqual(result, { imported: true })

  const missing = mk({ limits })
  const plain = await missing.driver.launch({})
  await missing.driver.nativePasswordTransfer(plain.browserId, (options) => {
    assert.equal(options.pid, undefined)
    return { imported: false }
  }, { kind: 'import' })
})

test('the visible browser follows the active tab and ignores a background tab', async () => {
  const seen = []
  const { driver, client } = mk({
    limits: { maxBrowsers: 1, maxTabsPerBrowser: 5 },
    onActiveTarget: async (targetClient, targetId) => { seen.push([targetClient, targetId]) }
  })
  const { browserId } = await driver.launch({})
  answerCreateTarget(client)
  const first = driver.listTabs(browserId).tabs[0]
  await driver.activateTab(first.tabId)
  assert.deepEqual(seen, [[client, 'T1']])
  await driver.newTab(browserId, { url: 'https://bg.test/', activate: false })
  assert.deepEqual(seen, [[client, 'T1']])
  await driver.newTab(browserId, { url: 'https://next.test/' })
  assert.deepEqual(seen, [[client, 'T1'], [client, 'N2']])
})

test('failed browser setup closes the launched process and drops the browser', async () => {
  const closed = []
  const disposed = []
  const client = createFakeCdp()
  const driver = createCdpDriver({
    launchBrowser: async () => ({ client, close () { closed.push(client) } }),
    getLimits: () => ({ maxBrowsers: 2 }),
    makeTabs: () => ({
      init: async () => { throw new Error('tabs failed') },
      dispose () { disposed.push(true) }
    }),
    makePage: () => ({}),
    makeDownloads: () => ({ start: async () => { throw new Error('downloads should not start') } }),
    idGen: (p) => p + '1'
  })
  await assert.rejects(driver.launch({}), /tabs failed/)
  assert.deepEqual(closed, [client])
  assert.deepEqual(disposed, [true])
  assert.deepEqual(driver.listBrowsers(), [])
})
