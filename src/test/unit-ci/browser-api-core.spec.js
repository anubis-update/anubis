const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createRedactor } = require('../../app/lib/browser-api/redactor')
const { createPolicyEngine, isPrivateHost, DEFAULT_POLICY } = require('../../app/lib/browser-api/policy-engine')
const { createIdempotencyCache, hashRequest } = require('../../app/lib/browser-api/idempotency-cache')
const { createLeaseManager } = require('../../app/lib/browser-api/lease-manager')
const { createAuditLog, sanitize } = require('../../app/lib/browser-api/audit-log')
const { createEventBus } = require('../../app/lib/browser-api/event-bus')
const { createConfirmations } = require('../../app/lib/browser-api/confirmations')
const registry = require('../../app/lib/browser-api/registry.json')

test('redactor strips known secrets in all encodings, deep, and counts', () => {
  const r = createRedactor({ maskPatterns: ['tok_[a-z]+'] })
  r.addSecret('hunter2!')
  const secret = 'hunter2!'
  const input = { a: ['x ' + secret], b: encodeURIComponent(secret), c: Buffer.from(secret).toString('base64'), d: 'tok_abc', [secret]: 1 }
  const out = r.redact(input)
  const s = JSON.stringify(out.value)
  assert.ok(!s.includes(secret) && !s.includes('tok_abc') && !s.includes(encodeURIComponent(secret)))
  assert.ok(out.count >= 4)
})

test('policy: agent default-deny matrix for sensitive/dangerous commands', () => {
  const p = createPolicyEngine()
  for (const c of registry.commands) {
    const e = p.evaluate({ role: 'agent', command: c.name, risk: c.risk }).effect
    if (c.agentDefault === 'deny' || c.risk === 'dangerous') assert.equal(e, 'deny', c.name)
    else if (c.agentDefault === 'confirm') assert.equal(e, 'confirm', c.name)
    else if (c.risk === 'sensitive') assert.notEqual(e, 'allow', c.name)
    else if (c.risk === 'read' || c.risk === 'write') assert.notEqual(e, 'deny', c.name + ' ' + e)
  }
  assert.equal(p.evaluate({ role: 'agent', command: 'page.evaluate', risk: 'dangerous' }).effect, 'deny')
  assert.equal(p.evaluate({ role: 'agent', command: 'cookies.export', risk: 'sensitive' }).effect, 'deny')
  assert.equal(p.evaluate({ role: 'agent', command: 'unknown.cmd', risk: 'sensitive' }).effect, 'deny')
  assert.equal(p.evaluate({ role: 'operator', command: 'devMode.set', risk: 'dangerous' }).effect, 'confirm')
  assert.equal(p.evaluate({ role: 'nobody', command: 'tab.list', risk: 'read' }).effect, 'deny')
})

test('policy: explicit allow overrides default for sensitive; overlay can only add denies', () => {
  const policy = JSON.parse(JSON.stringify(DEFAULT_POLICY))
  policy.roles.agent.rules.unshift({ command: 'history.list', effect: 'allow' })
  const p = createPolicyEngine({ policy, adminOverlay: { roles: { agent: { rules: [{ command: 'tab.close', effect: 'deny' }] } }, limits: { maxTabsPerBrowser: 3 } } })
  assert.equal(p.evaluate({ role: 'agent', command: 'history.list', risk: 'sensitive' }).effect, 'allow')
  assert.equal(p.evaluate({ role: 'agent', command: 'tab.close', risk: 'write' }).effect, 'deny')
  assert.equal(p.limits().maxTabsPerBrowser, 3)
})

test('policy: URL checks block schemes, private nets, IPv6-mapped, lists', () => {
  const p = createPolicyEngine({ adminOverlay: { domains: { deny: ['evil.test'] } } })
  for (const u of ['file:///c:/x', 'chrome://settings', 'javascript:alert(1)', 'data:text/html,x', 'http://127.0.0.1/', 'http://localhost:8080/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://2130706433/', 'http://10.1.2.3/', 'http://192.168.0.1/', 'http://169.254.169.254/', 'https://sub.evil.test/']) {
    assert.equal(p.checkUrl(u).ok, false, u)
  }
  assert.equal(p.checkUrl('https://example.com/a').ok, true)
  assert.equal(p.checkUrl('about:blank').ok, true)
  assert.equal(isPrivateHost('8.8.8.8'), false)
  const al = createPolicyEngine({ policy: { ...DEFAULT_POLICY, domains: { ...DEFAULT_POLICY.domains, mode: 'allowlist', allow: ['*.ok.test'] } } })
  assert.equal(al.checkUrl('https://a.ok.test/').ok, true)
  assert.equal(al.checkUrl('https://b.test/').ok, false)
})

test('idempotency: replay, conflict, pending join, TTL, LRU', async () => {
  let t = 0
  const c = createIdempotencyCache({ ttlMs: 1000, max: 2, now: () => t })
  const h = hashRequest('tab.close', { a: 1 })
  assert.equal(c.begin('x', 'r1', h).state, 'new')
  const pend = c.begin('x', 'r1', h)
  assert.equal(pend.state, 'pending')
  c.finish('x', 'r1', { ok: true })
  assert.deepEqual(await pend.promise, { ok: true })
  assert.equal(c.begin('x', 'r1', h).state, 'replay')
  assert.equal(c.begin('x', 'r1', hashRequest('tab.close', { a: 2 })).state, 'conflict')
  t = 2000
  assert.equal(c.begin('x', 'r1', h).state, 'new')
  assert.equal(hashRequest('c', { a: 1, b: 2 }), hashRequest('c', { b: 2, a: 1 }))
})

test('leases: exclusivity, expiry, takeover, operator bypass', () => {
  let t = 0
  const l = createLeaseManager({ now: () => t })
  const a = l.acquire({ browserId: 'b1', actor: 'agentA', ttlMs: 5000 })
  assert.throws(() => l.acquire({ browserId: 'b1', actor: 'agentB' }), (e) => e.code === 'BUSY')
  assert.throws(() => l.check({ browserId: 'b1', actor: 'agentA', role: 'agent' }), (e) => e.code === 'LEASE_REQUIRED')
  l.check({ browserId: 'b1', actor: 'agentA', role: 'agent', leaseId: a.leaseId })
  l.check({ browserId: 'b1', actor: 'human', role: 'operator' })
  assert.throws(() => l.check({ browserId: 'b1', actor: 'agentB', role: 'agent' }), (e) => e.code === 'BUSY')
  assert.equal(l.takeover('b1'), true)
  assert.throws(() => l.check({ browserId: 'b1', actor: 'agentA', role: 'agent', leaseId: a.leaseId }), (e) => e.code === 'LEASE_EXPIRED')
  const b = l.acquire({ browserId: 'b2', actor: 'agentA', ttlMs: 2000 })
  t = 3000
  assert.throws(() => l.check({ browserId: 'b2', actor: 'agentA', role: 'agent', leaseId: b.leaseId }), (e) => e.code === 'LEASE_EXPIRED')
})

function memFs () {
  const files = new Map()
  return { files, append: (n, l) => files.set(n, (files.get(n) || '') + l), read: (n) => files.get(n) || '', list: () => [...files.keys()].sort(), remove: (n) => files.delete(n) }
}

test('audit: hash chain verifies, tamper detected, sensitive params digested', () => {
  const fsApi = memFs()
  const a = createAuditLog({ fsApi, now: () => Date.parse('2025-01-02T00:00:00Z') })
  a.record({ command: 'page.type', actor: { id: 'a' }, paramsDigest: { text: 'TOPSECRET', ref: 'e1' }, outcome: { ok: true } })
  a.record({ command: 'tab.list', actor: { id: 'a' }, outcome: { ok: true } })
  const raw = [...fsApi.files.values()].join('')
  assert.ok(!raw.includes('TOPSECRET'))
  assert.equal(a.verify().ok, true)
  assert.equal(a.verify().count, 2)
  const f = [...fsApi.files.keys()][0]
  fsApi.files.set(f, fsApi.files.get(f).replace('tab.list', 'tab.evil'))
  assert.equal(a.verify().ok, false)
  assert.equal(a.query({ command: 'page.type' }).length, 1)
  const a2 = createAuditLog({ fsApi: memFs() })
  a2.record({ command: 'x' })
  assert.equal(a2.verify().ok, true)
})

test('event bus: seq, collapse, url stripping, redaction, dropped marker', () => {
  const red = createRedactor()
  red.addSecret('s3cretvalue')
  const bus = createEventBus({ redact: (d) => red.redact(d).value, maxEvents: 3 })
  bus.emit('tab.navigated', { tabId: 't_1', data: { url: 'https://a.test/p?token=abc#frag' } })
  bus.emit('tab.title', { tabId: 't_1', data: { title: 'one s3cretvalue' } })
  bus.emit('tab.title', { tabId: 't_1', data: { title: 'two' } })
  let all = bus.since(0)
  assert.equal(all.filter((e) => e.event === 'tab.title').length, 1)
  assert.equal(all[0].data.url, 'https://a.test/p')
  for (let i = 0; i < 5; i++) bus.emit('tab.created', { tabId: 't_' + i, data: { url: 'about:blank' } })
  all = bus.since(0)
  assert.equal(all[0].event, 'events.dropped')
  assert.ok(!JSON.stringify(bus.since(0)).includes('s3cretvalue'))
})

test('confirmations: no approver -> CONFIRMATION_REQUIRED; only local token decides', async () => {
  const c = createConfirmations({ timeoutSec: 5 })
  await assert.rejects(c.request({ command: 'x', summary: 's' }), (e) => e.code === 'CONFIRMATION_REQUIRED')
  c.registerApprover()
  const p = c.request({ command: 'history.list', summary: 's' })
  const id = c.list()[0].confirmationId
  assert.throws(() => c.decide(id, true, 'agent-guess'), (e) => e.code === 'POLICY_DENIED')
  c.decide(id, true, c.localToken())
  assert.equal(await p, true)
  const p2 = c.request({ command: 'x', summary: 's' })
  c.decide(c.list()[0].confirmationId, false, c.localToken())
  await assert.rejects(p2, (e) => e.code === 'CONFIRMATION_REJECTED')
})

test('policy: scoped rules, hourly cap, and overlays cannot loosen safety limits', () => {
  const base = JSON.parse(JSON.stringify(DEFAULT_POLICY))
  base.roles.agent.rules = [
    { command: 'page.navigate', effect: 'deny', engines: ['rbi'] },
    { command: 'page.navigate', effect: 'deny', domains: ['evil.test', '*.blocked.test'] },
    { command: 'tab.list', effect: 'allow', maxPerHour: 2 },
    { command: 'page.navigate', effect: 'allow' },
    { command: '*', effect: 'allow' }
  ]
  base.domains = { ...base.domains, mode: 'allowlist', allow: ['a.test', 'b.test'] }
  const p = createPolicyEngine({
    policy: base,
    adminOverlay: {
      domains: { mode: 'denylist', allow: ['b.test', 'c.test'], deny: ['nope.test'], blockPrivateNetworks: false, blockSchemes: ['ftp'] },
      limits: { maxBrowsers: 9, maxTabsPerBrowser: 1, maxCommandsPerMinute: 'nope' },
      confirmation: { timeoutSec: 500 },
      redaction: { maskPatterns: ['tok_[a-z]+'] },
      extensions: { allowInstall: true }
    }
  })
  assert.equal(p.evaluate({ role: 'agent', command: 'page.navigate', risk: 'write', engine: 'rbi', domain: 'a.test' }).effect, 'deny')
  assert.equal(p.evaluate({ role: 'agent', command: 'page.navigate', risk: 'write', engine: 'chrome', domain: 'evil.test' }).effect, 'deny')
  assert.equal(p.evaluate({ role: 'agent', command: 'page.navigate', risk: 'write', engine: 'chrome', domain: 'x.blocked.test' }).effect, 'deny')
  assert.equal(p.evaluate({ role: 'agent', command: 'page.navigate', risk: 'write', engine: 'chrome', domain: 'a.test' }).effect, 'allow')
  assert.equal(p.evaluate({ role: 'admin', command: 'page.evaluate', risk: 'dangerous' }).effect, 'allow')
  assert.equal(p.evaluate({ role: 'operator', command: 'page.evaluate', risk: 'dangerous' }).effect, 'deny')
  const t0 = 1000000
  assert.equal(p.evaluate({ role: 'agent', command: 'tab.list', risk: 'read', now: t0 }).effect, 'allow')
  assert.equal(p.evaluate({ role: 'agent', command: 'tab.list', risk: 'read', now: t0 + 1 }).effect, 'allow')
  assert.equal(p.evaluate({ role: 'agent', command: 'tab.list', risk: 'read', now: t0 + 2 }).effect, 'deny')
  assert.equal(p.evaluate({ role: 'agent', command: 'tab.close', risk: 'write', now: t0 + 2 }).effect, 'allow')
  assert.equal(p.evaluate({ role: 'agent', command: 'tab.list', risk: 'read', now: t0 + 3600001 }).effect, 'allow')

  const snap = p.snapshot()
  assert.equal(snap.domains.mode, 'allowlist')
  assert.deepEqual(snap.domains.allow, ['b.test'])
  assert.deepEqual(snap.domains.deny, ['nope.test'])
  assert.equal(snap.domains.blockPrivateNetworks, true)
  assert.ok(snap.domains.blockSchemes.includes('file'))
  assert.ok(snap.domains.blockSchemes.includes('ftp'))
  assert.equal(snap.limits.maxBrowsers, 2)
  assert.equal(snap.limits.maxTabsPerBrowser, 1)
  assert.equal(snap.limits.maxCommandsPerMinute, 120)
  assert.equal(snap.confirmation.timeoutSec, 120)
  assert.deepEqual(snap.redaction.maskPatterns, ['tok_[a-z]+'])
  assert.equal(p.extensions().allowInstall, false)
  assert.equal(p.checkUrl('https://b.test/x').ok, true)
  assert.equal(p.checkUrl('https://a.test/x').ok, false)
  assert.equal(p.checkUrl('https://c.test/x').ok, false)
  assert.equal(p.checkUrl('ftp://b.test/x').ok, false)
  assert.equal(p.checkUrl('https://NOPE.TEST/x').ok, false)
  assert.equal(p.checkUrl('http://10.1.1.1/').ok, false)
  assert.equal(p.checkUrl('not a url').ok, false)
  assert.equal(p.checkUrl('about:config').ok, false)

  const open = createPolicyEngine()
  const privateHosts = ['172.16.0.1', '172.31.255.255', '224.0.0.1', '0.0.0.0', '167772161', 'fc00::1', 'fe80::1', '::', '::ffff:10.1.2.3', 'printer.local']
  const publicHosts = ['172.15.255.255', '172.32.0.1', '223.255.255.255', '134744072', '2001:4860:4860::8888', '::ffff:0808:0808']
  for (const host of privateHosts) assert.equal(isPrivateHost(host), true, host)
  for (const host of publicHosts) assert.equal(isPrivateHost(host), false, host)
  assert.equal(isPrivateHost('[::1]'), true)
  assert.equal(open.checkUrl('http://[fe80::1]/').ok, false)
  assert.equal(open.checkUrl('http://[::ffff:10.1.2.3]/').ok, false)
  assert.equal(open.checkUrl('http://[::ffff:8.8.8.8]/').ok, true)
  assert.equal(open.checkUrl('http://172.15.255.255/').ok, true)
  assert.equal(open.checkUrl('http://172.16.0.1/').ok, false)

  p.setPolicy(JSON.parse(JSON.stringify(DEFAULT_POLICY)))
  assert.equal(p.limits().maxTabsPerBrowser, 1)
  assert.equal(p.snapshot().domains.mode, 'denylist')
  assert.equal(p.snapshot().domains.blockPrivateNetworks, true)
  assert.equal(p.extensions().allowInstall, false)
})

test('redactor keeps every secret encoding and fails closed on depth or a bad pattern', () => {
  const secret = 'p@ss"word'
  const r = createRedactor({ maskPatterns: ['[', 'tok_[a-z]+'] })
  r.addSecret(secret)
  r.addSecret('no')
  r.addSecret(1234)
  assert.equal(r.secretCount(), 5)
  const hex = Buffer.from(secret, 'utf8').toString('hex')
  const jsonForm = JSON.stringify(secret).slice(1, -1)
  const out = r.redact({ hex, wrapped: `before ${jsonForm} after`, token: 'tok_abc', short: 'no' })
  assert.equal(out.value.hex, '[REDACTED]')
  assert.equal(out.value.wrapped.includes(jsonForm), false)
  assert.equal(out.value.wrapped.includes('[REDACTED]'), true)
  assert.equal(out.value.token, '[REDACTED]')
  assert.equal(out.value.short, 'no')
  let deep = secret
  for (let i = 0; i < 25; i++) deep = [deep]
  assert.equal(JSON.stringify(r.redact(deep).value).includes(secret), false)
  const plain = createRedactor({ stripKnownSecrets: false, maskPatterns: ['tok_[a-z]+'] })
  plain.addSecret(secret)
  assert.equal(plain.secretCount(), 0)
  assert.equal(plain.redact(secret).value, secret)
  assert.equal(plain.redact('tok_abc').value, '[REDACTED]')
})

test('leases: release is actor-bound, ttl is clamped, touch extends, admin bypasses', () => {
  let t = 0
  const l = createLeaseManager({ now: () => t })
  const short = l.acquire({ browserId: 'b1', actor: 'agentA', ttlMs: 1 })
  assert.equal(short.ttlMs, 1000)
  const renewed = l.acquire({ browserId: 'b1', actor: 'agentA', ttlMs: 5000 })
  assert.equal(renewed.leaseId, short.leaseId)
  assert.equal(renewed.ttlMs, 5000)
  assert.throws(() => l.release(short.leaseId, 'agentB'), (e) => e.code === 'POLICY_DENIED')
  l.check({ browserId: 'b1', actor: 'agentA', role: 'agent', leaseId: short.leaseId })
  t = 4000
  l.touch('b1', 'intruder')
  t = 5000
  assert.throws(() => l.check({ browserId: 'b1', actor: 'agentA', role: 'agent', leaseId: short.leaseId }), (e) => e.code === 'LEASE_EXPIRED')
  const again = l.acquire({ browserId: 'b1', actor: 'agentA', ttlMs: 5000 })
  assert.notEqual(again.leaseId, short.leaseId)
  t = 8000
  l.touch('b1', 'agentA')
  t = 12999
  l.check({ browserId: 'b1', actor: 'agentA', role: 'agent', leaseId: again.leaseId })
  t = 13000
  assert.throws(() => l.check({ browserId: 'b1', actor: 'agentA', role: 'agent', leaseId: again.leaseId }), (e) => e.code === 'LEASE_EXPIRED')

  t = 0
  const held = l.acquire({ browserId: 'b2', actor: 'agentA', ttlMs: 99999999 })
  assert.equal(held.ttlMs, 600000)
  l.check({ browserId: 'b2', actor: 'human', role: 'admin' })
  assert.equal(l.release('l_missing', 'agentA').released, false)
  assert.equal(l.release(held.leaseId, 'agentA').released, true)
  l.check({ browserId: 'b2', actor: 'agentB', role: 'agent' })
  const next = l.acquire({ browserId: 'b2', actor: 'agentB', ttlMs: 5000 })
  assert.equal(l.takeover('b2'), true)
  const after = l.acquire({ browserId: 'b2', actor: 'agentC', ttlMs: 5000 })
  assert.notEqual(after.leaseId, next.leaseId)
  assert.throws(() => l.check({ browserId: 'b2', actor: 'agentC', role: 'agent', leaseId: next.leaseId }), (e) => e.code === 'LEASE_EXPIRED')
  l.check({ browserId: 'b2', actor: 'agentC', role: 'agent', leaseId: after.leaseId })
})

test('idempotency isolates actors, drops unkept results, and evicts the oldest entry', () => {
  const c = createIdempotencyCache({ ttlMs: 100000, max: 2, now: () => 0 })
  const h = hashRequest('tab.close', { a: 1, b: undefined })
  assert.equal(h, hashRequest('tab.close', { a: 1 }))
  assert.equal(c.begin('alice', 'r1', h).state, 'new')
  c.finish('alice', 'r1', { ok: 1 }, { keep: false })
  assert.equal(c.begin('alice', 'r1', h).state, 'new')
  c.finish('alice', 'r1', { ok: 1 })
  assert.equal(c.begin('bob', 'r1', h).state, 'new')
  c.finish('bob', 'r1', { ok: 2 })
  c.begin('alice', 'r2', h)
  c.finish('alice', 'r2', { ok: 3 })
  c.begin('alice', 'r3', h)
  c.finish('alice', 'r3', { ok: 4 })
  const replay = c.begin('alice', 'r2', h)
  assert.equal(replay.state, 'replay')
  assert.deepEqual(replay.response, { ok: 3 })
  assert.equal(c.begin('alice', 'r1', h).state, 'new')
})

test('confirmations time out, truncate the emitted summary, and track approver count', async () => {
  const timers = []
  let cleared = 0
  const events = []
  const c = createConfirmations({
    timeoutSec: 5,
    emit: (name, payload) => events.push({ name, payload }),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimer: () => { cleared++ }
  })
  const offA = c.registerApprover()
  const offB = c.registerApprover()
  const pending = c.request({ command: 'history.clear', summary: 's'.repeat(500), actor: 'agent' })
  assert.equal(timers[0].ms, 5000)
  assert.equal(events[0].payload.data.summary.length, 300)
  assert.equal(events[0].payload.data.summary.includes('s'), true)
  timers[0].fn()
  await assert.rejects(pending, (e) => e.code === 'CONFIRMATION_TIMEOUT')
  assert.equal(c.list().length, 0)
  assert.throws(() => c.decide('c_missing', true, c.localToken()), (e) => e.code === 'INVALID_REQUEST')
  assert.throws(() => c.decide('c_missing', true, 'short'), (e) => e.code === 'POLICY_DENIED')
  offA()
  const allowed = c.request({ command: 'history.clear', summary: 'ok' })
  c.decide(c.list()[0].confirmationId, true, c.localToken())
  assert.equal(await allowed, true)
  assert.equal(cleared, 1)
  offB()
  offB()
  await assert.rejects(c.request({ command: 'history.clear', summary: 'x' }), (e) => e.code === 'CONFIRMATION_REQUIRED')
})

test('audit digests every sensitive field and prune drops expired days', () => {
  const leaked = sanitize({
    password: 'p@ssword1',
    authorization: 'Bearer tok',
    nested: { token: 'abcd-secret', secret: 'xyz', ok: 'visible' },
    headers: { cookie: 'session=1' },
    note: 'n'.repeat(250),
    items: Array.from({ length: 60 }, (_, i) => i)
  })
  const raw = JSON.stringify(leaked)
  assert.equal(raw.includes('p@ssword1'), false)
  assert.equal(raw.includes('Bearer tok'), false)
  assert.equal(raw.includes('abcd-secret'), false)
  assert.equal(raw.includes('session=1'), false)
  assert.equal(leaked.nested.ok, 'visible')
  assert.equal(leaked.password.sha256Prefix8.length, 8)
  assert.equal(leaked.note.length, 201)
  assert.equal(leaked.items.length, 50)
  let nest = { password: 'deep-secret' }
  for (let i = 0; i < 8; i++) nest = { child: nest }
  assert.equal(JSON.stringify(sanitize(nest)).includes('deep-secret'), false)

  const fsApi = memFs()
  let t = Date.parse('2025-01-01T00:00:00Z')
  const a = createAuditLog({ fsApi, now: () => t, retainDays: 1 })
  a.record({ command: 'old.cmd', actor: { id: 'alice' }, paramsDigest: { password: 'p@ssword1' } })
  t = Date.parse('2025-01-03T00:00:00Z')
  a.record({ command: 'new.cmd', actor: { id: 'bob' } })
  assert.equal(JSON.stringify([...fsApi.files.values()]).includes('p@ssword1'), false)
  assert.equal(a.query({ actorId: 'alice' }).length, 1)
  assert.equal(a.query({ limit: 1 })[0].command, 'new.cmd')
  assert.equal(a.query({ limit: 5 }).length, 2)
  a.prune()
  assert.equal(a.query({ command: 'old.cmd' }).length, 0)
  assert.equal(a.query({ command: 'new.cmd' }).length, 1)
  assert.equal(a.verify().ok, true)
})
