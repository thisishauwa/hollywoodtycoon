// Guest mode: a small stand-in for the Supabase client that keeps everything in this browser.
// It lets someone try the app without an account. Nothing is sent to Supabase.
// Turn it on with enableGuestMode(); turn it off with disableGuestMode().

const FLAG = 'guest_mode'
const PREFIX = 'guest_db:'

export const isGuestMode = (): boolean => {
  try { return typeof window !== 'undefined' && window.localStorage.getItem(FLAG) === '1' } catch { return false }
}
export const enableGuestMode = () => { try { localStorage.setItem(FLAG, '1') } catch { /* storage blocked */ } window.location.reload() }
export const disableGuestMode = () => {
  try {
    localStorage.removeItem(FLAG)
    Object.keys(localStorage).filter((k) => k.startsWith(PREFIX)).forEach((k) => localStorage.removeItem(k))
  } catch { /* storage blocked */ }
  window.location.reload()
}

const GUEST_ID = '00000000-0000-4000-8000-000000000000'
export const guestUser: any = {
  id: GUEST_ID,
  email: 'guest@example.com',
  aud: 'authenticated',
  role: 'authenticated',
  user_metadata: { full_name: 'Guest', name: 'Guest' },
  app_metadata: { provider: 'guest' },
  created_at: new Date().toISOString(),
}
const guestSession: any = { user: guestUser, access_token: 'guest', refresh_token: 'guest', expires_at: 4102444800, token_type: 'bearer' }

const memory: Record<string, any[]> = {}
const load = (t: string): any[] => {
  try { const raw = localStorage.getItem(PREFIX + t); if (raw) return JSON.parse(raw) } catch { /* fall back to memory */ }
  return memory[t] ?? []
}
const save = (t: string, rows: any[]) => {
  memory[t] = rows
  try { localStorage.setItem(PREFIX + t, JSON.stringify(rows)) } catch { /* keep in memory */ }
}

// Fill a table with example rows the first time a guest opens the app.
export const seedGuestTable = (table: string, rows: any[]) => {
  try { if (localStorage.getItem(PREFIX + table) !== null) return } catch { /* ignore */ }
  save(table, rows)
}

const uuid = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : 'g-' + Math.random().toString(36).slice(2) + Date.now().toString(36))
const ok = (data: any, extra: any = {}) => ({ data, error: null, status: 200, statusText: 'OK', ...extra })

type Filter = (row: any) => boolean
const like = (pattern: string, flags = '') => new RegExp('^' + String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', flags)

class Query {
  private filters: Filter[] = []
  private orders: [string, boolean][] = []
  private lim: number | null = null
  private from_: number | null = null
  private to_: number | null = null
  private mode: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select'
  private payload: any = null
  private onConflict = 'id'
  private one: 'single' | 'maybe' | null = null
  private wantCount = false
  private headOnly = false

  private table: string
  constructor(table: string) { this.table = table }

  select(_cols?: string, opts?: { count?: string; head?: boolean }) {
    if (opts?.count) this.wantCount = true
    if (opts?.head) this.headOnly = true
    return this
  }
  insert(rows: any) { this.mode = 'insert'; this.payload = rows; return this }
  update(values: any) { this.mode = 'update'; this.payload = values; return this }
  upsert(rows: any, opts?: { onConflict?: string }) { this.mode = 'upsert'; this.payload = rows; if (opts?.onConflict) this.onConflict = opts.onConflict; return this }
  delete() { this.mode = 'delete'; return this }

  eq(c: string, v: any) { this.filters.push((r) => r[c] === v); return this }
  neq(c: string, v: any) { this.filters.push((r) => r[c] !== v); return this }
  gt(c: string, v: any) { this.filters.push((r) => r[c] > v); return this }
  gte(c: string, v: any) { this.filters.push((r) => r[c] >= v); return this }
  lt(c: string, v: any) { this.filters.push((r) => r[c] < v); return this }
  lte(c: string, v: any) { this.filters.push((r) => r[c] <= v); return this }
  in(c: string, vs: any[]) { this.filters.push((r) => vs.includes(r[c])); return this }
  is(c: string, v: any) { this.filters.push((r) => (v === null ? r[c] == null : r[c] === v)); return this }
  like(c: string, p: string) { const re = like(p); this.filters.push((r) => re.test(String(r[c] ?? ''))); return this }
  ilike(c: string, p: string) { const re = like(p, 'i'); this.filters.push((r) => re.test(String(r[c] ?? ''))); return this }
  match(obj: Record<string, any>) { Object.entries(obj).forEach(([c, v]) => this.eq(c, v)); return this }
  not(c: string, op: string, v: any) { this.filters.push((r) => (op === 'is' && v === null ? r[c] != null : r[c] !== v)); return this }
  contains(c: string, v: any) { this.filters.push((r) => Array.isArray(r[c]) && [].concat(v).every((x: any) => r[c].includes(x))); return this }
  or(_expr: string) { return this } // too varied to emulate; returns everything else unfiltered
  filter(c: string, op: string, v: any) { return (this as any)[op] ? (this as any)[op](c, v) : this }
  order(c: string, opts?: { ascending?: boolean }) { this.orders.push([c, opts?.ascending !== false]); return this }
  limit(n: number) { this.lim = n; return this }
  range(a: number, b: number) { this.from_ = a; this.to_ = b; return this }
  single() { this.one = 'single'; return this }
  maybeSingle() { this.one = 'maybe'; return this }
  abortSignal() { return this }
  returns() { return this }

  private matches(r: any) { return this.filters.every((f) => f(r)) }

  private run() {
    let rows = load(this.table)
    let out: any[] = []
    const now = new Date().toISOString()
    const stamp = (r: any) => ({ id: uuid(), created_at: now, updated_at: now, ...r })

    const before = rows
    if (this.mode === 'insert') {
      out = [].concat(this.payload).map(stamp)
      rows = rows.concat(out)
      save(this.table, rows)
      out.forEach((r) => emit(this.table, 'INSERT', r, {}))
    } else if (this.mode === 'upsert') {
      const keys = this.onConflict.split(',').map((k) => k.trim())
      out = [].concat(this.payload).map((p: any) => {
        const i = rows.findIndex((r) => keys.every((k) => p[k] !== undefined && r[k] === p[k]))
        if (i >= 0) { const old = rows[i]; rows[i] = { ...rows[i], ...p, updated_at: now }; emit(this.table, 'UPDATE', rows[i], old); return rows[i] }
        const n = stamp(p); rows.push(n); emit(this.table, 'INSERT', n, {}); return n
      })
      save(this.table, rows)
    } else if (this.mode === 'update') {
      rows = rows.map((r) => (this.matches(r) ? (out.push({ ...r, ...this.payload, updated_at: now }), out[out.length - 1]) : r))
      save(this.table, rows)
      out.forEach((r) => emit(this.table, 'UPDATE', r, before.find((b) => b.id === r.id) ?? {}))
    } else if (this.mode === 'delete') {
      out = rows.filter((r) => this.matches(r))
      save(this.table, rows.filter((r) => !this.matches(r)))
      out.forEach((r) => emit(this.table, 'DELETE', {}, r))
    } else {
      out = rows.filter((r) => this.matches(r))
    }

    for (const [c, asc] of [...this.orders].reverse()) {
      out = [...out].sort((a, b) => (a[c] === b[c] ? 0 : (a[c] > b[c] ? 1 : -1) * (asc ? 1 : -1)))
    }
    const count = out.length
    if (this.from_ !== null) out = out.slice(this.from_, (this.to_ ?? out.length - 1) + 1)
    if (this.lim !== null) out = out.slice(0, this.lim)

    if (this.one) {
      if (out.length === 0) return this.one === 'maybe' ? ok(null) : { data: null, error: { message: 'No rows', code: 'PGRST116' }, status: 406, statusText: 'Not Acceptable' }
      return ok(out[0])
    }
    return ok(this.headOnly ? null : out, this.wantCount ? { count } : {})
  }

  then(resolve: (v: any) => any, reject?: (e: any) => any) {
    try { return Promise.resolve(this.run()).then(resolve, reject) } catch (e) { return Promise.reject(e).then(resolve, reject) }
  }
}

// Local stand-in for Supabase realtime: writes made in this browser are
// delivered to any postgres_changes listeners, the way the server would.
type Sub = { table?: string; event: string; filter?: string; cb: (p: any) => void; ch: any }
let subs: Sub[] = []
const passes = (filter: string | undefined, row: any) => {
  if (!filter) return true
  const m = filter.match(/^([^=]+)=(eq|neq|in)\.(.*)$/)
  if (!m) return true
  const [, col, op, val] = m
  if (op === 'eq') return String(row?.[col]) === val
  if (op === 'neq') return String(row?.[col]) !== val
  return val.replace(/[()]/g, '').split(',').includes(String(row?.[col]))
}
function emit(table: string, eventType: string, next: any, old: any) {
  const payload = { schema: 'public', table, eventType, new: next, old, commit_timestamp: new Date().toISOString(), errors: null }
  const row = eventType === 'DELETE' ? old : next
  for (const s of subs) {
    if (s.table && s.table !== table) continue
    if (s.event !== '*' && s.event !== eventType) continue
    if (!passes(s.filter, row)) continue
    setTimeout(() => { try { s.cb(payload) } catch { /* listener error */ } }, 0)
  }
}

const channel = () => {
  const ch: any = {
    on: (type: string, opts: any, cb: (p: any) => void) => {
      if (type === 'postgres_changes' && typeof cb === 'function') subs.push({ table: opts?.table, event: opts?.event ?? '*', filter: opts?.filter, cb, ch })
      return ch
    },
    subscribe: (cb?: (s: string) => void) => { setTimeout(() => cb?.('SUBSCRIBED'), 0); return ch },
    unsubscribe: async () => { subs = subs.filter((s) => s.ch !== ch); return 'ok' },
    send: async () => 'ok', track: async () => 'ok', untrack: async () => 'ok', presenceState: () => ({}),
  }
  return ch
}

export const createGuestClient = (): any => {
  const listeners: ((e: string, s: any) => void)[] = []
  return {
    from: (t: string) => new Query(t),
    rpc: async () => ok(null),
    channel,
    removeChannel: async (ch: any) => { subs = subs.filter((s) => s.ch !== ch); return 'ok' },
    removeAllChannels: async () => { subs = []; return [] },
    functions: { invoke: async () => ({ data: null, error: { message: 'Not available in guest mode' } }) },
    storage: {
      from: () => ({
        upload: async (path: string) => ok({ path }),
        getPublicUrl: (path: string) => ({ data: { publicUrl: path } }),
        createSignedUrl: async (path: string) => ok({ signedUrl: path }),
        remove: async () => ok([]),
        list: async () => ok([]),
        download: async () => ok(null),
      }),
    },
    auth: {
      getSession: async () => ok({ session: guestSession }),
      getUser: async () => ok({ user: guestUser }),
      onAuthStateChange: (cb: (e: string, s: any) => void) => {
        listeners.push(cb)
        setTimeout(() => cb('SIGNED_IN', guestSession), 0)
        return { data: { subscription: { unsubscribe: () => {} } } }
      },
      signInWithPassword: async () => ok({ user: guestUser, session: guestSession }),
      signUp: async () => ok({ user: guestUser, session: guestSession }),
      signInWithOtp: async () => ok({ user: null, session: null }),
      verifyOtp: async () => ok({ user: guestUser, session: guestSession }),
      signInWithOAuth: async () => ok({ provider: 'guest', url: null }),
      signInAnonymously: async () => ok({ user: guestUser, session: guestSession }),
      updateUser: async (attrs: any) => { Object.assign(guestUser, attrs?.data ? { user_metadata: { ...guestUser.user_metadata, ...attrs.data } } : {}); return ok({ user: guestUser }) },
      refreshSession: async () => ok({ session: guestSession, user: guestUser }),
      setSession: async () => ok({ session: guestSession, user: guestUser }),
      resetPasswordForEmail: async () => ok({}),
      exchangeCodeForSession: async () => ok({ session: guestSession, user: guestUser }),
      signOut: async () => { disableGuestMode(); return { error: null } },
    },
  }
}
