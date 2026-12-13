const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createAegisService } = require('../../app/lib/aegis-service')

function fixture (root) {
  const calls = []
  let latest = null
  const runner = {
    validatePaths: payload => calls.push(['validate', payload]),
    start: payload => {
      calls.push(['start', payload])
      latest = { runId: 'a'.repeat(32), state: 'running', findings: [] }
      return latest
    },
    latest: () => latest,
    get: () => latest,
    cancel: () => { latest.state = 'cancelled'; return latest },
    dispose: () => {},
    result: value => { latest = value }
  }
  const service = createAegisService({ dataDir: root, modulesRoot: root, runner })
  return { service, runner, calls }
}

function absoluteOfLength (root, length) {
  const prefix = path.resolve(root) + path.sep
  return prefix + 'a'.repeat(length - prefix.length)
}

test('Aegis persists installation defaults once and revision-checks target-side settings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-settings-'))
  try {
    const { service, calls } = fixture(root)
    const initial = service.handle('settings', {})
    assert.match(initial.jsModulePath, /cve-scanner-js$/)
    assert.match(initial.pythonModulePath, /cve-scanner-py$/)
    assert.equal(initial.revision, 0)
    assert.equal(fs.existsSync(path.join(root, 'settings.json')), true)
    const next = { ...initial, jsModulePath: path.join(root, 'Modules', 'new-js') }
    assert.equal(service.handle('configure', next).revision, 1)
    assert.equal(calls[0][0], 'validate')
    assert.throws(() => service.handle('configure', next), { code: 'STALE_REF' })
    assert.equal(fixture(root).service.handle('settings', {}).jsModulePath, next.jsModulePath)
    assert.throws(() => service.handle('start', initial), { code: 'INVALID_REQUEST' })
    assert.throws(() => service.handle('start', { confirmed: false }), { code: 'INVALID_REQUEST' })
    service.handle('start', { confirmed: true })
    assert.deepEqual(calls.at(-1), ['start', { jsModulePath: next.jsModulePath, pythonModulePath: next.pythonModulePath }])
    assert.throws(() => service.handle('configure', { ...next, revision: 1 }), { code: 'BUSY' })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Aegis pages full findings without losing stored data and validates cursors', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-pages-'))
  try {
    const { service, runner } = fixture(root)
    const runId = 'a'.repeat(32)
    runner.result({ runId, state: 'done', findings: Array.from({ length: 205 }, (_, i) => ({ id: 'CVE-2026-' + (1000 + i) })) })
    const first = service.handle('latest', {})
    assert.equal(first.findings.length, 100)
    assert.equal(first.totalFindings, 205)
    assert.equal(first.nextOffset, 100)
    assert.equal(service.handle('get', { runId, offset: 200, limit: 100 }).findings.length, 5)
    assert.equal(service.handle('get', { runId, offset: 200, limit: 100 }).nextOffset, null)
    for (const payload of [{ runId, offset: -1 }, { runId, limit: 101 }, { runId, command: 'cmd' }, { runId: '../settings' }]) {
      assert.throws(() => service.handle('get', payload), { code: 'INVALID_REQUEST' })
    }
    assert.equal(runner.latest().findings.length, 205)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('corrupt Aegis settings never reset the installation configuration silently', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-corrupt-'))
  try {
    fs.writeFileSync(path.join(root, 'settings.json'), '{broken')
    const diagnostics = []
    const service = createAegisService({ dataDir: root, onError: message => diagnostics.push(message) })
    assert.throws(() => service.handle('settings', {}), { code: 'INTERNAL' })
    assert.throws(() => service.handle('start', { confirmed: true }), { code: 'INTERNAL' })
    assert.equal(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'), '{broken')
    assert.equal(diagnostics.length, 1)
    service.dispose()
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Aegis rejects unsafe module settings and does not persist a rejected save', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-reject-'))
  try {
    const calls = []
    let latest = null
    const diagnostics = []
    const runner = {
      validatePaths: payload => {
        calls.push(payload.jsModulePath.length)
        if (payload.jsModulePath.length > 1000 || payload.jsModulePath.endsWith('rejected')) {
          throw Object.assign(new Error('module folder was rejected'), { code: 'E_MODULE_INVALID' })
        }
      },
      start: payload => {
        calls.push(['start', payload])
        latest = { runId: 'ab'.repeat(16), state: 'running', findings: [] }
        return latest
      },
      latest: () => latest,
      get: () => latest,
      cancel: id => {
        calls.push(['cancel', id])
        latest = { ...latest, state: 'cancelled' }
        return latest
      },
      dispose () {},
      result: value => { latest = value }
    }
    const service = createAegisService({
      dataDir: root,
      modulesRoot: root,
      runner,
      onError: message => diagnostics.push(message)
    })
    const file = path.join(root, 'settings.json')
    const saved = () => fs.readFileSync(file, 'utf8')
    const initial = service.handle('settings', {})
    const original = saved()
    const good = {
      jsModulePath: path.join(root, 'js'),
      pythonModulePath: path.join(root, 'py'),
      revision: initial.revision
    }
    assert.equal(service.handle('latest', {}), null)
    for (const payload of [
      null,
      [],
      { ...good, extra: true },
      { ...good, jsModulePath: 'relative/js' },
      { ...good, pythonModulePath: good.pythonModulePath + '\n' },
      { ...good, jsModulePath: absoluteOfLength(root, 32769) },
      { ...good, revision: -1 },
      { ...good, revision: 1.5 },
      { ...good, revision: '0' },
      { jsModulePath: good.jsModulePath, pythonModulePath: good.pythonModulePath }
    ]) {
      assert.throws(() => service.handle('configure', payload), { code: 'INVALID_REQUEST' })
    }
    assert.throws(() => service.handle('configure', { ...good, jsModulePath: absoluteOfLength(root, 32768) }), { code: 'E_MODULE_INVALID' })
    assert.deepEqual(calls, [32768])
    assert.throws(() => service.handle('configure', { ...good, revision: 9 }), { code: 'STALE_REF' })
    latest = { runId: 'ab'.repeat(16), state: 'queued', findings: [] }
    assert.throws(() => service.handle('configure', good), { code: 'BUSY' })
    latest = { ...latest, state: 'running' }
    assert.throws(() => service.handle('configure', good), { code: 'BUSY' })
    latest = { ...latest, state: 'cancelled' }
    assert.throws(() => service.handle('configure', { ...good, jsModulePath: path.join(root, 'rejected') }), { code: 'E_MODULE_INVALID' })
    assert.equal(saved(), original)
    assert.equal(service.handle('settings', {}).revision, 0)
    assert.equal(calls.filter(entry => entry === 32768).length, 1)

    const updated = service.handle('configure', good)
    assert.equal(updated.revision, 1)
    assert.equal(updated.jsModulePath, good.jsModulePath)
    assert.equal(JSON.parse(saved()).revision, 1)
    assert.equal(fs.existsSync(file + '.' + process.pid + '.tmp'), false)

    fs.rmSync(file)
    fs.mkdirSync(file)
    assert.throws(() => service.handle('configure', { ...good, revision: 1 }), { code: 'INTERNAL' })
    assert.equal(service.handle('settings', {}).revision, 1)
    assert.equal(service.handle('settings', {}).jsModulePath, good.jsModulePath)
    assert.equal(diagnostics.some(message => message.includes('Could not save Aegis module paths')), true)
    assert.equal(fs.existsSync(file + '.' + process.pid + '.tmp'), false)

    for (const payload of [{}, { confirmed: false }, { confirmed: 1 }, { confirmed: true, extra: 1 }]) {
      assert.throws(() => service.handle('start', payload), { code: 'INVALID_REQUEST' })
    }
    assert.equal(calls.some(entry => Array.isArray(entry) && entry[0] === 'start'), false)
    assert.equal(service.handle('start', { confirmed: true }).state, 'running')
    const runId = 'ab'.repeat(16)
    const findings = [{ id: '1' }, { id: '2' }, { id: '3' }]
    latest = { runId, state: 'done', findings }
    assert.equal(service.handle('get', { runId }).findings.length, 3)
    assert.equal(service.handle('get', { runId, limit: 1 }).findings.length, 1)
    assert.equal(findings.length, 3)
    for (const payload of [
      { runId, limit: 0 },
      { runId, offset: 1.2 },
      { runId, offset: '0' },
      { runId, command: 'cmd' }
    ]) {
      assert.throws(() => service.handle('get', payload), { code: 'INVALID_REQUEST' })
    }
    assert.throws(() => service.handle('cancel', { runId, force: true }), { code: 'INVALID_REQUEST' })
    assert.throws(() => service.handle('cancel', { runId: 'g'.repeat(32) }), { code: 'INVALID_REQUEST' })
    assert.throws(() => service.handle('cancel', { runId: 'ab'.repeat(15) }), { code: 'INVALID_REQUEST' })
    assert.equal(service.handle('cancel', { runId }).state, 'cancelled')
    assert.deepEqual(calls.at(-1), ['cancel', runId])
    assert.throws(() => service.handle('settings', { revision: 1 }), { code: 'INVALID_REQUEST' })
    assert.throws(() => service.handle('latest', { offset: 0 }), { code: 'INVALID_REQUEST' })
    assert.throws(() => service.handle('drop', { runId }), { code: 'INVALID_REQUEST' })
    assert.throws(() => service.handle('get', null), { code: 'INVALID_REQUEST' })
    assert.throws(() => service.handle('configure', []), { code: 'INVALID_REQUEST' })
    service.dispose()
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Aegis keeps an invalid or unreadable settings file instead of writing defaults', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-keep-'))
  try {
    const broken = JSON.stringify({
      jsModulePath: 'relative/js',
      pythonModulePath: path.join(root, 'py'),
      revision: 0,
      extra: true
    })
    const settings = path.join(root, 'settings.json')
    fs.writeFileSync(settings, broken)
    const diagnostics = []
    const invalid = createAegisService({
      dataDir: root,
      modulesRoot: root,
      runner: { dispose () {} },
      onError: message => diagnostics.push(message)
    })
    assert.throws(() => invalid.handle('settings', {}), { code: 'INTERNAL' })
    assert.throws(() => invalid.handle('configure', {
      jsModulePath: path.join(root, 'js'),
      pythonModulePath: path.join(root, 'py'),
      revision: 0
    }), { code: 'INTERNAL' })
    assert.equal(fs.readFileSync(settings, 'utf8'), broken)
    invalid.dispose()

    const blocked = path.join(root, 'blocked')
    fs.writeFileSync(blocked, 'not-a-directory')
    const unreadable = createAegisService({
      dataDir: blocked,
      modulesRoot: root,
      runner: { dispose () {} },
      onError: message => diagnostics.push(message)
    })
    assert.throws(() => unreadable.handle('settings', {}), { code: 'INTERNAL' })
    assert.throws(() => unreadable.handle('start', { confirmed: true }), { code: 'INTERNAL' })
    assert.equal(fs.readFileSync(blocked, 'utf8'), 'not-a-directory')
    assert.equal(diagnostics.length, 2)
    unreadable.dispose()
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
