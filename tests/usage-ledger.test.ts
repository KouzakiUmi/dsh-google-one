import { execFile } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pacificDay, UsageLedger, USAGE_MODEL_CAP, windowsLedgerDirectory } from '../src/runtime/usage-ledger.js'

const now = () => Date.parse('2026-11-27T12:00:00Z')
const day = '2026-11-27'
const run = promisify(execFile)
const moduleUrl = new URL('../src/runtime/usage-ledger.ts', import.meta.url).href
const dirs: string[] = []
const ledgers: UsageLedger[] = []
const root = () => { const path = mkdtempSync(join(tmpdir(), 'google-test-ledger-')); dirs.push(path); return path }
function open(options: ConstructorParameters<typeof UsageLedger>[0] = {}) {
  const ledger = new UsageLedger({ now, ...options }); ledgers.push(ledger); return ledger
}
const sql = () => process.getBuiltinModule('node:sqlite').DatabaseSync
const posix = typeof process.geteuid === 'function'
const diskTest = it.skipIf(!posix) // Windows path policy is independently tested below.
afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close()
  for (const directory of dirs.splice(0)) {
    if (dirname(resolve(directory)) !== resolve(tmpdir()) || !basename(directory).startsWith('google-test-ledger-')) throw new Error('Unexpected cleanup path')
    rmSync(directory, { recursive: true, force: true })
  }
  vi.unstubAllEnvs()
})

describe('private aggregate usage ledger', () => {
  it('does not touch disk before first use, in memory-only mode, or after an unused instance closes', () => {
    const directory = join(root(), 'unused')
    const unused = open({ directory }); unused.close()
    const ledger = open({ directory, memoryOnly: true })
    const id = ledger.identity('vertex', 'synthetic-project')
    expect(ledger.storage).toBe('memory-only')
    ledger.add(id, day, 'gemini-test', { requests: 1, reportedRequests: 1 })
    expect(ledger.readDay(id, day)).toEqual([{ model: 'gemini-test', requests: 1, reportedRequests: 1,
      inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, totalTokens: 0 }])
    expect(existsSync(directory)).toBe(false)
  })

  diskTest('restores only allowlisted aggregates, isolates provider/key/profile, protects secret and database', () => {
    const base = root(); const directory = join(base, 'ledger'); const otherDir = join(base, 'other')
    const secret = 'synthetic-secret-do-not-store'; const project = 'synthetic-project-do-not-store'
    const credPath = '/invented/private-fixture/file.json'; const unusedText = 'synthetic-prompt-do-not-store'
    const ledger = open({ directory })
    const id = ledger.identity('vertex', JSON.stringify([secret, project, credPath]))
    const peer = ledger.identity('aistudio', JSON.stringify([secret, project, credPath]))
    expect(ledger.storage).toBe('persistent')
    expect(peer.split(':')[1]).not.toBe(id.split(':')[1])
    expect(open({ directory: otherDir }).identity('vertex', JSON.stringify([secret, project, credPath]))).not.toBe(id)
    const delta = { requests: 1, reportedRequests: 1, inputTokens: 100, outputTokens: 20, reasoningTokens: 3, cacheReadTokens: 8, totalTokens: 123, prompt: unusedText }
    ledger.add(id, day, 'gemini-test', delta)
    ledger.add(id, day, 'gemini-test', { inputTokens: -20, cacheReadTokens: -10, totalTokens: -20 })
    ledger.add(id, day, 'gemini-test', { requests: 1, reportedRequests: 1, inputTokens: 0 })
    ledger.add(project, day, 'gemini-test', { requests: 1 }) // Raw id must never be bound to a query.
    ledger.add(id, day, credPath, { requests: 1 }) // Unsafe model labels map to the unattributed bucket.
    expect(ledger.readDay(peer, day)).toEqual([])
    ledger.close()
    const restored = open({ directory })
    expect(restored.identity('vertex', JSON.stringify([secret, project, credPath]))).toBe(id)
    expect(restored.readDay(id, day)).toEqual([
      { model: '', requests: 1, reportedRequests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
      { model: 'gemini-test', requests: 2, reportedRequests: 2, inputTokens: 80, outputTokens: 20, reasoningTokens: 3, cacheReadTokens: 0, totalTokens: 103 },
    ])
    expect(restored.readDay(restored.identity('vertex', 'another-project'), day)).toEqual([])
    restored.close()
    const path = join(directory, 'usage.sqlite3')
    expect(statSync(directory).mode & 0o777).toBe(0o700)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readdirSync(directory)).toEqual(['usage.sqlite3'])
    const database = new (sql())(path, { readOnly: true })
    try {
      expect(database.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => row.name)).toEqual(['daily_usage', 'ledger_secret'])
      expect(database.prepare('SELECT count(*) AS n FROM daily_usage').get()?.n).toBe(2)
      expect(database.prepare('SELECT length(salt) AS n FROM ledger_secret').get()?.n).toBe(32)
    } finally { database.close() }
    const contents = readFileSync(path)
    for (const value of [secret, project, credPath, unusedText]) expect(contents.includes(value)).toBe(false)
  })

  diskTest('keeps every atomic increment from simultaneous independent cold-start processes', async () => {
    const directory = join(root(), 'cold')
    const code = `import { UsageLedger } from ${JSON.stringify(moduleUrl)};
      const ledger = new UsageLedger({ directory: process.argv[1], now: () => ${now()} });
      const id = ledger.identity('aistudio', 'parallel-fixture');
      const initial = ledger.storage;
      for (let n=0; n<25; n++) ledger.add(id, ${JSON.stringify(day)}, 'gemini-shared', {requests:1, reportedRequests:1, inputTokens:7});
      console.log(JSON.stringify({initial, final:ledger.storage, id})); ledger.close();`
    const peers = await Promise.all(Array.from({ length: 4 }, () => run(process.execPath, ['--input-type=module', '-e', code, directory], { timeout: 12_000 })))
    const observations = peers.map(result => JSON.parse(result.stdout))
    expect(observations.map(x => [x.initial, x.final])).toEqual(Array(4).fill(['persistent', 'persistent']))
    expect(new Set(observations.map(x => x.id)).size).toBe(1)
    const ledger = open({ directory })
    expect(ledger.readDay(ledger.identity('aistudio', 'parallel-fixture'), day)).toMatchObject([{ requests: 100, reportedRequests: 100, inputTokens: 700 }])
  }, 15_000)

  diskTest('keeps a real delta on disk when a different process releases a transient write lock', async () => {
    const directory = root(), ledger = open({ directory }); const id = ledger.identity('vertex', 'lock-test')
    ledger.add(id, day, 'gemini-fixture', { requests: 1 })
    const ready = join(directory, 'fixture-lock-ready')
    const child = run(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite'; import { writeFileSync } from 'node:fs';
      const db = new DatabaseSync(process.argv[1]); db.exec('BEGIN IMMEDIATE');
      writeFileSync(process.argv[2], 'ready');
      setTimeout(() => { db.exec('ROLLBACK'); db.close() }, 750);
    `, join(directory, 'usage.sqlite3'), ready], { timeout: 6000 })
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 3000, interval: 10 })
      ledger.add(id, day, 'gemini-fixture', { requests: 1, reportedRequests: 1, inputTokens: 9 })
      expect(ledger.storage).toBe('persistent')
      expect(ledger.readDay(id, day)).toMatchObject([{ requests: 2, reportedRequests: 1, inputTokens: 9 }])
    } finally { await child }
    ledger.close()
    expect(open({ directory }).readDay(id, day)).toMatchObject([{ requests: 2, inputTokens: 9 }])
  }, 10_000)

  it('honors the exact Pacific date across DST', () => {
    expect(pacificDay(Date.parse('2026-11-01T06:59:59Z'))).toBe('2026-10-31')
    expect(pacificDay(Date.parse('2026-11-01T07:00:00Z'))).toBe('2026-11-01')
    expect(pacificDay(Date.parse('2026-11-02T07:59:59Z'))).toBe('2026-11-01')
    expect(pacificDay(Date.parse('2026-11-02T08:00:00Z'))).toBe('2026-11-02')
  })

  diskTest('prunes all identities after 30 Pacific calendar days, rejects expired/future/invalid dates and orphan reports', () => {
    let instant = Date.parse('2026-10-30T07:30:00Z')
    const directory = root(); const store = open({ directory, now: () => instant })
    const id = store.identity('vertex', 'first'); const other = store.identity('vertex', 'second')
    for (const scope of [id, other]) store.add(scope, '2026-10-30', 'gemini-expired', { requests: 3 })
    instant = Date.parse('2026-11-28T08:00:00Z')
    expect(store.readDay(id, '2026-10-30')[0]?.requests).toBe(3)
    instant = Date.parse('2026-11-29T08:00:00Z')
    expect(store.readDay(id, '2026-10-30')).toEqual([])
    for (const invalid of ['2026-10-30', '2026-11-31', '2026-11-1', '2026-11-30']) store.add(id, invalid, 'gemini-ignored', { requests: 3 })
    store.add(id, '2026-11-28', 'missing', { reportedRequests: 1, inputTokens: 100 })
    expect(store.readDay(id, '2026-11-28')).toEqual([])
    store.add(id, '2026-10-31', 'kept', { requests: 1 })
    expect(store.readDay(id, '2026-10-31')[0]?.requests).toBe(1)
    store.close()
    const database = new (sql())(join(directory, 'usage.sqlite3'), { readOnly: true })
    try { expect(database.prepare('SELECT day, model FROM daily_usage').all()).toEqual([{ day: '2026-10-31', model: 'kept' }]) } finally { database.close() }
  })

  for (const memoryOnly of posix ? [true, false] : [true]) {
    it(`${memoryOnly ? 'memory' : 'SQLite'} clamps counters, ignores malformed deltas and rolls excess models into one bucket`, () => {
      const ledger = open({ directory: root(), memoryOnly }); const id = ledger.identity('aistudio', 'fixture')
      for (let i = 0; i < USAGE_MODEL_CAP.aistudio + 2; i++) ledger.add(id, day, `model-${i}`, { requests: 1 })
      ledger.add(id, day, `model-${USAGE_MODEL_CAP.aistudio + 1}`, { reportedRequests: 1, inputTokens: 5 })
      ledger.add(id, day, `model-${USAGE_MODEL_CAP.aistudio + 1}`, { inputTokens: -3 })
      for (const value of [-1, NaN, Infinity, 1.1, Number.MAX_SAFE_INTEGER + 1]) ledger.add(id, day, 'bad', { requests: value })
      ledger.add(id, day, 'model-0', { requests: Number.MAX_SAFE_INTEGER, reportedRequests: Number.MAX_SAFE_INTEGER, totalTokens: Number.MAX_SAFE_INTEGER })
      ledger.add(id, day, 'model-0', { requests: 1, totalTokens: 10 })
      ledger.add(id, day, 'model-1', { reportedRequests: 4, inputTokens: -100 })
      const rows = ledger.readDay(id, day)
      expect(rows).toHaveLength(USAGE_MODEL_CAP.aistudio + 1)
      expect(rows.find(row => row.model === '')).toMatchObject({ requests: 2, reportedRequests: 1, inputTokens: 2 })
      expect(rows.find(row => row.model === 'model-0')).toMatchObject({ requests: Number.MAX_SAFE_INTEGER, reportedRequests: Number.MAX_SAFE_INTEGER, totalTokens: Number.MAX_SAFE_INTEGER })
      expect(rows.find(row => row.model === 'model-1')).toMatchObject({ requests: 1, reportedRequests: 1, inputTokens: 0 })
      rows[0]!.requests = -123
      expect(ledger.readDay(id, day).every(row => row.requests >= 0)).toBe(true)
    })
  }

  diskTest('keeps bounded totals by evicting a whole oldest identity/day, never combining identities', () => {
    const directory = root(); const ledger = open({ directory })
    const first = ledger.identity('vertex', 'oldest'); const other = ledger.identity('vertex', 'other')
    for (const model of ['a', 'b']) ledger.add(first, '2026-11-25', model, { requests: 1 })
    // Seed to the high-water mark in one transaction, not 8k fsyncs. All ids are synthetic.
    const database = new (sql())(join(directory, 'usage.sqlite3'))
    try {
      database.exec('BEGIN IMMEDIATE')
      const insert = database.prepare('INSERT INTO daily_usage VALUES (?, ?, ?, 1, 0, 0, 0, 0, 0, 0)')
      for (let i = 0; i < 8190; i++) insert.run(`vertex:${i.toString(16).padStart(64, '0')}`, day, 'seed')
      database.exec('COMMIT')
      ledger.add(other, day, 'gemini-new', { requests: 3 })
      expect(database.prepare('SELECT count(*) AS n FROM daily_usage').get()?.n).toBe(8191)
    } finally { database.close() }
    ledger.add(first, '2026-11-25', 'a', { reportedRequests: 1, inputTokens: 20 })
    expect(ledger.readDay(first, '2026-11-25')).toEqual([])
    expect(ledger.readDay(other, day)[0]?.requests).toBe(3)
    expect(ledger.storage).toBe('persistent')
  })

  diskTest('reports a runtime write failure, continues locally from last observed values, and never replays over another instance', () => {
    const directory = root(); const ledger = open({ directory }); const id = ledger.identity('vertex', 'fixture')
    ledger.add(id, day, 'gemini-fixture', { requests: 2, inputTokens: 5 })
    const database = new (sql())(join(directory, 'usage.sqlite3'))
    try {
      database.exec('BEGIN IMMEDIATE')
      ledger.add(id, day, 'gemini-fixture', { requests: 1, inputTokens: 4 }) // bounded SQLITE_BUSY
      expect(ledger.storage).toBe('memory-only')
      expect(ledger.identity('vertex', 'fixture')).toBe(id)
      expect(ledger.readDay(id, day)).toMatchObject([{ requests: 3, inputTokens: 9 }])
      database.exec('COMMIT')
    } finally { database.close() }
    const other = open({ directory }); other.add(id, day, 'gemini-fixture', { requests: 1, inputTokens: 10 })
    expect(other.readDay(id, day)).toMatchObject([{ requests: 3, inputTokens: 15 }])
  })

  it('continues without SQLite, without leaving salt/files or requiring a replacement package', async () => {
    const directory = join(root(), 'no-sqlite')
    const code = `import { UsageLedger } from ${JSON.stringify(moduleUrl)}; const ledger = new UsageLedger({ directory: process.argv[1], now: () => ${now()} });
      const id = ledger.identity('aistudio', 'not-real'); ledger.add(id, ${JSON.stringify(day)}, '', {requests:1});
      console.log(ledger.storage, ledger.readDay(id, ${JSON.stringify(day)})[0].requests);`
    const child = await run(process.execPath, ['--no-experimental-sqlite', '--input-type=module', '-e', code, directory])
    expect(child.stdout.trim()).toBe('memory-only 1')
    expect(existsSync(directory)).toBe(false)
  })

  diskTest('refuses unsafe existing directories/files or invalid databases without following or altering them', () => {
    const base = root(); const other = join(base, 'unrelated'); writeFileSync(other, 'unchanged', { mode: 0o600 })
    const linked = join(base, 'linked'); symlinkSync(base, linked, 'dir')
    const shared = join(base, 'shared'); mkdirSync(shared, { mode: 0o700 }); chmodSync(shared, 0o755)
    const writableParent = join(base, 'renameable'); mkdirSync(writableParent, { mode: 0o700 }); chmodSync(writableParent, 0o777)
    const cases = [linked, shared, join(writableParent, 'private-child')]
    for (const kind of ['symlink-file', 'hardlink-file', 'shared-file', 'corrupt-file']) {
      const dir = join(base, kind); mkdirSync(dir, { mode: 0o700 }); const file = join(dir, 'usage.sqlite3')
      if (kind === 'symlink-file') symlinkSync(other, file)
      else if (kind === 'hardlink-file') linkSync(other, file)
      else { writeFileSync(file, 'not-a-database', { mode: 0o600 }); if (kind === 'shared-file') chmodSync(file, 0o644) }
      cases.push(dir)
    }
    for (const directory of cases) {
      const ledger = open({ directory }); const id = ledger.identity('aistudio', 'only-in-memory')
      expect(ledger.storage).toBe('memory-only')
      ledger.add(id, day, '', { requests: 1 }); expect(ledger.readDay(id, day)[0]?.requests).toBe(1)
    }
    expect(readFileSync(other, 'utf8')).toBe('unchanged')
    expect(existsSync(join(shared, 'usage.sqlite3'))).toBe(false)
    expect(existsSync(join(writableParent, 'private-child', 'usage.sqlite3'))).toBe(false)
    expect(existsSync(join(base, 'usage.sqlite3'))).toBe(false)
  })

  diskTest('prefers the private DSH profile; with none, uses the OS data home rather than a cache', () => {
    if (process.platform === 'darwin') return // This case asserts XDG paths specifically.
    const base = root(); const profile = join(base, 'profile'); const data = join(base, 'data'); const cache = join(base, 'cache')
    vi.stubEnv('DSH_PROFILE_DIR', profile); vi.stubEnv('XDG_DATA_HOME', data); vi.stubEnv('XDG_CACHE_HOME', cache)
    const id = open().identity('aistudio', 'fixture')
    expect(existsSync(join(profile, 'dsh-google-one', 'usage', 'usage.sqlite3'))).toBe(true)
    expect(existsSync(data)).toBe(false)
    vi.stubEnv('DSH_PROFILE_DIR', undefined)
    expect(open().identity('aistudio', 'fixture')).not.toBe(id)
    expect(existsSync(join(data, 'dsh-google-one', 'usage', 'usage.sqlite3'))).toBe(true)
    expect(existsSync(cache)).toBe(false)
  })
})

describe('Windows private ledger path policy (no real user filesystem)', () => {
  const root = 'C:\\Users\\Fixture\\AppData\\Local'
  it('selects only a local user-data descendant and partitions a local external profile without disclosing its path', () => {
    expect(windowsLedgerDirectory(root)).toBe(`${root}\\dsh-google-one\\usage`)
    expect(windowsLedgerDirectory(root, `${root}\\dsh\\profiles\\test`)).toBe(`${root}\\dsh\\profiles\\test\\dsh-google-one\\usage`)
    const a = windowsLedgerDirectory(root, 'D:\\synthetic-external-profile')!
    expect(a).toMatch(/\\profiles\\[a-f0-9]{64}\\usage$/u); expect(a).not.toContain('synthetic')
    expect(a).toBe(windowsLedgerDirectory(root, 'd:/SYNTHETIC-external-profile/'))
    expect(a).not.toBe(windowsLedgerDirectory(root, 'D:\\a-different-profile'))
    expect(windowsLedgerDirectory(root, undefined, `${root}\\explicit`)).toBe(`${root}\\explicit`)
  })
  it('rejects relative/traversal/device/UNC/ADS paths, root itself and lookalike prefixes', () => {
    for (const bad of ['C:', 'C:relative', '\\\\server\\share', '\\\\?\\C:\\Users\\test', 'C:\\', 'C:\\Temp\\..\\ledger', 'C:\\Temp\\foo:zone', 'C:\\Temp\\NUL.txt', 'C:\\Temp\\app.']) {
      expect(windowsLedgerDirectory(bad)).toBeUndefined()
      expect(windowsLedgerDirectory(root, bad)).toBeUndefined()
      expect(windowsLedgerDirectory(root, undefined, bad)).toBeUndefined()
    }
    for (const outside of [root, `${root}-public\\ledger`, 'D:\\elsewhere']) expect(windowsLedgerDirectory(root, undefined, outside)).toBeUndefined()
  })
})
