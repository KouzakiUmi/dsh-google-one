import { createHash, createHmac, randomBytes } from 'node:crypto'
import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'

const fields = ['requests', 'reportedRequests', 'inputTokens', 'outputTokens', 'reasoningTokens', 'cacheReadTokens', 'totalTokens'] as const
type Field = typeof fields[number]
export type UsageDelta = Partial<Record<Field, number>>
export interface UsageLedgerRow {
  model: string
  requests: number
  reportedRequests: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  totalTokens: number
}

type Provider = 'vertex' | 'aistudio'
export const USAGE_MODEL_CAP = { aistudio: 64, vertex: 128 } as const
const MAX_ROWS = 8192
const RETENTION_DAYS = 30
const DAY_MS = 86_400_000
// A short per-operation timeout keeps a permanently locked ledger from blocking generation for long.
// Cold open/BEGIN may encounter several consecutive owners. Retry those pre-write steps only.
const BUSY_SLICE_MS = 100
const LOCK_BUDGET_MS = 1600
const MAX = Number.MAX_SAFE_INTEGER
const pacificDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })
export const pacificDay = (timestamp: number): string => pacificDate.format(timestamp)
const digestPattern = /^(?:aistudio|vertex):[0-9a-f]{64}$/u
const datePattern = /^\d{4}-\d{2}-\d{2}$/u
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/u

const empty = (model: string): UsageLedgerRow => ({ model, requests: 0, reportedRequests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, totalTokens: 0 })
const cap = (id: string) => USAGE_MODEL_CAP[id.startsWith('vertex:') ? 'vertex' : 'aistudio']
const groupKey = (id: string, day: string) => `${day}|${id}` // Only ISO dates and our opaque, domain-separated identities.

function validDay(day: string, oldest: string, today: string): boolean {
  if (typeof day !== 'string' || day < oldest || day > today || !datePattern.test(day)) return false
  const date = Date.parse(`${day}T00:00:00Z`)
  return Number.isFinite(date) && new Date(date).toISOString().slice(0, 10) === day
}

/** Only accept own, numeric fields. Do not inspect/serialize unknown keys (including logs and credentials). */
function cleanDelta(delta: UsageDelta): UsageDelta | undefined {
  const result: UsageDelta = {}
  if (!delta || typeof delta !== 'object') return
  let nonzero = false
  for (const key of fields) {
    if (!Object.hasOwn(delta, key)) continue
    const value = delta[key]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || ((key === 'requests' || key === 'reportedRequests') && value < 0)) return
    result[key] = value
    nonzero ||= value !== 0
  }
  return nonzero ? result : undefined
}

function increment(row: UsageLedgerRow | undefined, model: string, delta: UsageDelta): UsageLedgerRow | undefined {
  // A completion for a completely evicted group must not resurrect it with tokens but no dispatch.
  if (!row && !delta.requests) return
  const next = row ? { ...row } : empty(model)
  for (const key of fields) next[key] = Math.min(MAX, Math.max(0, next[key] + (delta[key] ?? 0)))
  next.reportedRequests = Math.min(next.requests, next.reportedRequests)
  return next
}

/** This bounded mirror is also the fallback if an open database later fails. Never replay it to disk. */
class MemoryRows {
  private readonly groups = new Map<string, Map<string, UsageLedgerRow>>()
  private size = 0

  forget(key: string): void {
    this.size -= this.groups.get(key)?.size ?? 0
    this.groups.delete(key)
  }

  prune(oldest: string): void {
    for (const key of this.groups.keys()) if (key.slice(0, 10) < oldest) this.forget(key)
  }

  remember(key: string, row: UsageLedgerRow): void {
    let group = this.groups.get(key)
    if (!group?.has(row.model)) {
      if (this.size >= MAX_ROWS) {
        let victim: string | undefined
        for (const other of this.groups.keys()) if (other !== key && (victim === undefined || other < victim)) victim = other
        if (victim !== undefined) this.forget(victim)
      }
      if (!group) { group = new Map(); this.groups.set(key, group) }
      this.size++
    }
    group!.set(row.model, row)
  }

  add(id: string, day: string, model: string, delta: UsageDelta): void {
    const key = groupKey(id, day)
    const group = this.groups.get(key)
    if (group && !group.has(model) && group.size - Number(group.has('')) >= cap(id)) model = ''
    const row = increment(group?.get(model), model, delta)
    if (row) this.remember(key, row)
  }

  read(key: string): UsageLedgerRow[] {
    return Array.from(this.groups.get(key)?.values() ?? [], row => ({ ...row })).sort((a, b) => a.model.localeCompare(b.model))
  }
}

function absoluteEnv(name: string): string | undefined {
  const value = process.env[name]
  return value && isAbsolute(value) ? value : undefined
}

function defaultDirectory(): string {
  const profile = process.env.DSH_PROFILE_DIR
  if (profile && !isAbsolute(profile)) throw new Error('Invalid ledger profile') // Never silently switch profiles.
  const base = profile || (process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
    : absoluteEnv('XDG_DATA_HOME') || join(homedir(), '.local', 'share'))
  if (!isAbsolute(base)) throw new Error('Missing user data directory')
  return join(base, 'dsh-google-one', 'usage')
}

function localWindowsPath(value?: string): string | undefined {
  // No UNC, device namespace, drive-relative paths, ADS, traversal, DOS devices or ambiguous
  // trailing spaces/dots. Never normalize such a path into one that *looks* trusted.
  if (!value || !/^[a-z]:[\\/]/iu.test(value) || /[<>:"|?*\u0000-\u001f]/u.test(value.slice(2))) return
  const parts = value.slice(3).split(/[\\/]+/u).filter(Boolean)
  if (!parts.length || parts.some(part => /[. ]$/u.test(part) || /^(?:con|prn|aux|nul|(?:com|lpt)[1-9])(?:\.|$)/iu.test(part))) return
  return win32.normalize(`${value.slice(0, 2)}\\${parts.join('\\')}`)
}

function withinWindows(root: string, path: string): boolean {
  const relative = win32.relative(root, path)
  return relative !== '..' && !relative.startsWith('..\\') && !win32.isAbsolute(relative)
}

/** Pure policy so Windows path/namespace cases can be exercised even by non-Windows test runners. */
export function windowsLedgerDirectory(localAppData?: string, profile?: string, explicitDirectory?: string): string | undefined {
  const root = localWindowsPath(localAppData)
  if (!root) return
  if (explicitDirectory !== undefined) {
    const directory = localWindowsPath(explicitDirectory)
    return directory && win32.relative(root, directory) && withinWindows(root, directory) ? directory : undefined
  }
  if (!profile) return win32.join(root, 'dsh-google-one', 'usage')
  const privateProfile = localWindowsPath(profile)
  if (!privateProfile) return
  if (withinWindows(root, privateProfile)) return win32.join(privateProfile, 'dsh-google-one', 'usage')
  // External local profile: hash a normalized path as a partition name, never write in it and
  // never place its cleartext path in the ledger. Database identities still use secret-key HMAC.
  const partition = createHash('sha256').update(privateProfile.toLowerCase()).digest('hex')
  return win32.join(root, 'dsh-google-one', 'profiles', partition, 'usage')
}

function privateWindowsFile(explicit?: string): string {
  const root = localWindowsPath(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'))
  const directory = windowsLedgerDirectory(root, process.env.DSH_PROFILE_DIR, explicit)
  if (!root || !directory) throw new Error('Private user data directory unavailable')
  // Trust the OS-managed user's LocalAppData ACL, not POSIX chmod on Windows. Check ancestors
  // before creating children to avoid following symbolic links / junctions to shared locations.
  let current = win32.parse(root).root
  for (const part of directory.slice(current.length).split('\\')) {
    current = win32.join(current, part)
    if (withinWindows(root, current) && win32.relative(root, current)) mkdirSync(current, { recursive: true })
    if (!lstatSync(current).isDirectory()) throw new Error('Unsafe ledger directory')
  }
  const path = win32.join(directory, 'usage.sqlite3')
  reservePrivateDatabase(path)
  return path
}

function reservePrivateDatabase(path: string, uid?: number): void {
  // Never open+close an existing SQLite inode outside SQLite: on POSIX a close can release
  // the locks of *other connections in this process*. Only the creator needs a file descriptor.
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    try {
      const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (uid === undefined ? 0 : constants.O_NOFOLLOW), 0o600)
      closeSync(fd)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
    }
  }
  // The parent and its ownership/ACL have already been checked. No chmod of an existing object.
  const file = lstatSync(path)
  if (!file.isFile() || file.nlink !== 1 || (uid !== undefined && (file.uid !== uid || (file.mode & 0o077) !== 0))) throw new Error('Unsafe ledger file')
}

function privateDatabaseFile(explicit?: string): string {
  if (process.platform === 'win32') return privateWindowsFile(explicit)
  const directory = explicit === undefined ? defaultDirectory() : resolve(explicit)
  const uid = process.geteuid?.()
  if (uid === undefined || !constants.O_NOFOLLOW) throw new Error('Private file permissions unavailable')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const parent = lstatSync(directory)
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) !== 0) throw new Error('Unsafe ledger directory')
  // A 0700 leaf cannot protect a reopen-by-path if another user can rename it from above.
  // Check both the path as supplied (a symlink itself must be trusted) and its resolved parents.
  for (const start of new Set([dirname(directory), dirname(realpathSync(directory))])) {
    for (let current = start; ; current = dirname(current)) {
      const stat = lstatSync(current)
      if ((stat.uid !== uid && stat.uid !== 0) || (!stat.isSymbolicLink() && (stat.mode & 0o022) !== 0 && !(stat.mode & 0o1000))) throw new Error('Unsafe ledger ancestor')
      if (current === dirname(current)) break
    }
  }
  const path = join(directory, 'usage.sqlite3')
  reservePrivateDatabase(path, uid)
  return path
}

const columns = fields.join(', ')
type RawRow = ReturnType<StatementSync['get']>
function decode(raw: RawRow): UsageLedgerRow | undefined {
  if (!raw) return
  if (typeof raw.model !== 'string' || (raw.model !== '' && !modelPattern.test(raw.model))) throw new Error('Invalid ledger row')
  const row = empty(raw.model)
  for (const field of fields) {
    const value = raw[field]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid ledger count')
    row[field] = value
  }
  if (row.reportedRequests > row.requests) throw new Error('Invalid ledger coverage')
  return row
}

const pauseWord = new Int32Array(new SharedArrayBuffer(4))
function whileBusy<T>(operation: () => T): T {
  const deadline = performance.now() + LOCK_BUDGET_MS
  let pause = 4
  for (;;) {
    try { return operation() } catch (err) {
      const code = (err as { errcode?: number })?.errcode
      // SQLite extended result codes carry their primary result in the low byte (5 = BUSY).
      if (typeof code !== 'number' || (code & 255) !== 5 || performance.now() >= deadline) throw err
      Atomics.wait(pauseWord, 0, 0, Math.min(pause, deadline - performance.now()))
      pause = Math.min(32, pause * 2)
    }
  }
}

function transaction<T>(db: DatabaseSync, write: () => T): T {
  whileBusy(() => db.exec('BEGIN IMMEDIATE'))
  try {
    const result = write()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* SQLite may already have rolled back. */ }
    throw error
  }
}

class DiskRows {
  readonly db: DatabaseSync
  readonly salt: Uint8Array
  private readonly getRow: StatementSync
  private readonly countModels: StatementSync
  private readonly countRows: StatementSync
  private readonly oldestGroup: StatementSync
  private readonly evict: StatementSync
  private readonly put: StatementSync
  private readonly byDay: StatementSync
  private readonly expire: StatementSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY;')
    // Fewer syncs/lock transitions than a per-delta DELETE journal. Never replay an UPSERT
    // or COMMIT: only the journal handshake, pre-write lock, and pure reads are retryable.
    const mode = whileBusy(() => db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode)
    // Some filesystems return the previous mode without throwing. A reliable local WAL is
    // required here; let the normal memory-only warning surface instead of implying durability.
    if (mode !== 'wal') throw new Error('Local WAL unavailable')
    db.exec('PRAGMA synchronous=FULL')
    const existing = whileBusy(() => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ledger_secret' AND type='table'").get())
    const readSalt = () => db.prepare('SELECT salt FROM ledger_secret WHERE id=1').get()?.salt
    const storedSalt = existing ? whileBusy(readSalt) : transaction(db, () => {
      db.exec(`CREATE TABLE IF NOT EXISTS ledger_secret (id INTEGER PRIMARY KEY CHECK(id=1), salt BLOB NOT NULL CHECK(length(salt)=32)) STRICT;
        CREATE TABLE IF NOT EXISTS daily_usage (
          identity TEXT NOT NULL, day TEXT NOT NULL, model TEXT NOT NULL,
          ${fields.map(key => `${key} INTEGER NOT NULL CHECK(${key} BETWEEN 0 AND ${MAX})`).join(', ')},
          CHECK(reportedRequests <= requests), PRIMARY KEY(day, identity, model)
        ) STRICT, WITHOUT ROWID;`)
      // One winner even on simultaneous cold starts. Salt is protected/committed with the data,
      // never in a half-written sidecar or derived from a predictable project/key digest.
      let salt = readSalt()
      if (salt === undefined) {
        salt = randomBytes(32)
        db.prepare('INSERT INTO ledger_secret(id, salt) VALUES (1, ?)').run(salt)
      }
      return salt
    })
    if (!(storedSalt instanceof Uint8Array) || storedSalt.length !== 32) throw new Error('Invalid ledger salt')
    this.salt = storedSalt
    this.getRow = db.prepare(`SELECT model, ${columns} FROM daily_usage WHERE identity=? AND day=? AND model=?`)
    this.countModels = db.prepare("SELECT count(*) AS n FROM daily_usage WHERE identity=? AND day=? AND model<>''")
    this.countRows = db.prepare('SELECT count(*) AS n FROM daily_usage')
    this.oldestGroup = db.prepare('SELECT identity, day FROM daily_usage WHERE NOT (identity=? AND day=?) ORDER BY day, identity LIMIT 1')
    this.evict = db.prepare('DELETE FROM daily_usage WHERE identity=? AND day=?')
    this.put = db.prepare(`INSERT INTO daily_usage(identity, day, model, ${columns}) VALUES (?, ?, ?, ${fields.map(() => '?').join(', ')})
      ON CONFLICT(day, identity, model) DO UPDATE SET ${fields.map(key => `${key}=excluded.${key}`).join(', ')}`)
    this.byDay = db.prepare(`SELECT model, ${columns} FROM daily_usage WHERE identity=? AND day=? ORDER BY model`)
    this.expire = db.prepare('DELETE FROM daily_usage WHERE day < ?')
  }

  add(id: string, day: string, model: string, delta: UsageDelta): { row?: UsageLedgerRow; evicted?: string } {
    // The read of prior values, model assignment/eviction and UPSERT all share the write lock.
    // A process never replaces another process's day snapshot or makes decisions from stale data.
    return transaction(this.db, () => {
      let before = decode(this.getRow.get(id, day, model))
      if (!before && model && Number(this.countModels.get(id, day)?.n) >= cap(id)) {
        model = ''
        before = decode(this.getRow.get(id, day, model))
      }
      const row = increment(before, model, delta)
      if (!row) return {}
      let evicted: string | undefined
      if (!before && Number(this.countRows.get()?.n) >= MAX_ROWS) {
        const victim = this.oldestGroup.get(id, day)
        if (typeof victim?.identity !== 'string' || typeof victim.day !== 'string') throw new Error('Invalid ledger size')
        this.evict.run(victim.identity, victim.day)
        evicted = groupKey(victim.identity, victim.day)
      }
      this.put.run(id, day, model, ...fields.map(key => row[key]))
      return { row, evicted }
    })
  }

  read(id: string, day: string): UsageLedgerRow[] { return whileBusy(() => this.byDay.all(id, day)).map(raw => decode(raw)!) }
  prune(oldest: string): void {
    // New peers often have nothing to expire: a read avoids competing with actual generation writes.
    if (whileBusy(() => this.db.prepare('SELECT 1 FROM daily_usage WHERE day < ? LIMIT 1').get(oldest))) {
      transaction(this.db, () => this.expire.run(oldest))
    }
  }
}

interface LedgerOptions { directory?: string; memoryOnly?: boolean; now?: () => number }

/** Daily plugin observations only. Minutes, per-attempt data, 429s and raw credentials never enter SQLite. */
export class UsageLedger {
  private readonly memory = new MemoryRows()
  private readonly now: () => number
  private readonly directory?: string
  private salt = Uint8Array.from(randomBytes(32))
  private initialized: boolean
  private disk?: DiskRows
  private today = ''
  private oldest = ''

  constructor(options: LedgerOptions = {}) {
    this.now = options.now ?? Date.now
    this.directory = options.directory
    this.initialized = options.memoryOnly === true
  }

  private open(): void {
    if (this.initialized) return
    this.initialized = true
    let db: DatabaseSync | undefined
    try {
      // No static runtime import: some Electron/Node builds omit this experimental builtin.
      const sqlite = process.getBuiltinModule('node:sqlite')
      if (!sqlite?.DatabaseSync) return
      const path = privateDatabaseFile(this.directory)
      db = new sqlite.DatabaseSync(path, { timeout: BUSY_SLICE_MS })
      const disk = new DiskRows(db)
      this.salt = Uint8Array.from(disk.salt)
      this.disk = disk
    } catch {
      try { db?.close() } catch { /* Ignore cleanup errors; no I/O failure may abort generation. */ }
    }
  }

  get storage(): 'persistent' | 'memory-only' { this.open(); return this.disk ? 'persistent' : 'memory-only' }

  identity(provider: Provider, value: string): string {
    if ((provider !== 'vertex' && provider !== 'aistudio') || typeof value !== 'string' || !value) return ''
    this.open()
    return `${provider}:${createHmac('sha256', this.salt).update(provider).update('\0').update(value).digest('hex')}`
  }

  private inWindow(id: string, day: string): boolean {
    // Check the complete value, including length; never bind a raw id/path as a SQL parameter.
    if (typeof id !== 'string' || !digestPattern.test(id)) return false
    this.open()
    const today = pacificDay(this.now())
    if (today !== this.today) {
      // Subtract civil days from the Pacific date label, not 24-hour instants across DST.
      this.oldest = new Date(Date.parse(`${today}T00:00:00Z`) - (RETENTION_DAYS - 1) * DAY_MS).toISOString().slice(0, 10)
      this.today = today
      try { this.disk?.prune(this.oldest) } catch { this.close() }
      this.memory.prune(this.oldest)
    }
    return validDay(day, this.oldest, today)
  }

  add(id: string, day: string, model: string, delta: UsageDelta): void {
    try {
      const safe = cleanDelta(delta)
      if (!safe || !this.inWindow(id, day)) return
      if (typeof model !== 'string' || !modelPattern.test(model)) model = ''
      if (this.disk) {
        try {
          const { row, evicted } = this.disk.add(id, day, model, safe)
          if (evicted) this.memory.forget(evicted)
          if (row) this.memory.remember(groupKey(id, day), row)
          return
        } catch { this.close() }
      }
      this.memory.add(id, day, model, safe)
    } catch { /* Bad observations (e.g. broken clocks or getters) must not interrupt inference. */ }
  }

  readDay(id: string, day: string): UsageLedgerRow[] {
    try {
      if (!this.inWindow(id, day)) return []
      const key = groupKey(id, day)
      if (this.disk) {
        try {
          const rows = this.disk.read(id, day)
          this.memory.forget(key)
          for (const row of rows) this.memory.remember(key, { ...row })
          return rows
        } catch { this.close() }
      }
      return this.memory.read(key)
    } catch { return [] }
  }

  close(): void {
    this.initialized = true
    const disk = this.disk
    this.disk = undefined
    try { disk?.db.close() } catch { /* Never expose filesystem errors or paths in the model route. */ }
  }
}
