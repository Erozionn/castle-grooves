import { randomUUID } from 'node:crypto'

import { comparePlays, exactTime, instantTime, HistoryError, HistorySigner, normalizeStoredPlay, normalizeStoredRequester, type PlayReference, type RecallPlay, type StoredPlay } from './historyIdentity'

const DAY = 86_400_000
const MAX_SPAN = 3660 * DAY
const fold = (value: string) => value.normalize('NFKC').toLowerCase()
const invalid = () => new HistoryError('INVALID_HISTORY_FILTER', 'Use valid, paired history filters and narrow the date range.')
export const integerFilter = (value: unknown, fallback: number, min: number, max: number): number => {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw invalid()
  return Number(value)
}
export const validateTimezone = (value: unknown): string => {
  if (typeof value !== 'string' || !value || /^[+-]/.test(value)) throw new HistoryError('INVALID_TIMEZONE', 'An explicit IANA timezone is required.')
  try { new Intl.DateTimeFormat('en-CA', { timeZone: value }) } catch { throw new HistoryError('INVALID_TIMEZONE', 'Use a valid IANA timezone.') }
  return value
}
const shiftedDate = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10)
const formatters = new Map<string, Intl.DateTimeFormat>()
export const localCalendar = (playedAt: string, timezone: string, timeFrom?: string, timeTo?: string) => {
  let formatter = formatters.get(timezone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' })
    if (formatters.size >= 100) formatters.clear()
    formatters.set(timezone, formatter)
  }
  const parts = formatter.formatToParts(new Date(playedAt))
  const get = (key: string) => parts.find((part) => part.type === key)!.value
  const date = `${get('year')}-${get('month')}-${get('day')}`
  const time = `${get('hour')}:${get('minute')}:${get('second')}`
  const filterDate = timeFrom && timeTo && timeFrom > timeTo && time.slice(0, 5) < timeTo ? shiftedDate(date, -1) : date
  return { date, time, utcOffset: get('timeZoneName').replace('GMT', '') || '+00:00', weekday: new Date(`${date}T12:00:00Z`).getUTCDay() || 7, filterDate }
}

export type RecallFilters = {
  timezone: string; q: string; trackId?: string; requesterIds: string[]; requesterUnknown: boolean; sources: string[]
  from: string | null; to: string | null; dateFrom: string | null; dateTo: string | null
  weekdays: number[]; timeFrom?: string; timeTo?: string; order: 'asc' | 'desc'; limit: number
  scanFrom: string; scanTo: string; range?: string
}
export const parseRecallFilters = (query: Record<string, unknown>, now = Date.now(), requesters = false): RecallFilters => {
  const allowed = ['timezone', 'q', 'trackId', 'requesterIds', 'requesterUnknown', 'sources', 'from', 'to', 'dateFrom', 'dateTo', 'weekdays', 'timeFrom', 'timeTo', 'order', 'limit', 'range', 'requesterId', 'weekday', 'hourFrom', 'hourTo']
  if (Object.entries(query).some(([key, value]) => !allowed.includes(key) || typeof value !== 'string')) throw invalid()
  const text = (key: string) => query[key] as string | undefined
  const timezone = validateTimezone(text('timezone'))
  const trackId = text('trackId')
  if (trackId !== undefined && (requesters || !/^t1_[A-Za-z0-9_-]{43}$/.test(trackId))) throw invalid()
  const q = text('q')?.trim() || ''
  if (Array.from(q).length > 200 || query.q !== undefined && !q) throw invalid()
  const list = (key: string, max: number, pattern: RegExp) => {
    if (query[key] === undefined) return []
    const entries = text(key)!.split(',')
    if (entries.length > max || entries.some((item) => !pattern.test(item)) || new Set(entries).size !== entries.length) throw invalid()
    return entries
  }
  const requesterIds = list('requesterIds', 20, /^\d{17,20}$/)
  if (query.requesterId !== undefined) {
    if (requesterIds.length || !/^\d{17,20}$/.test(text('requesterId')!)) throw invalid()
    requesterIds.push(text('requesterId')!)
  }
  const requesterUnknown = text('requesterUnknown') === 'true'
  if (query.requesterUnknown !== undefined && !['true', 'false'].includes(text('requesterUnknown')!) || requesterUnknown && requesterIds.length) throw invalid()
  const sources = list('sources', 10, /^[a-z][a-z0-9_]{0,31}$/)
  const weekdays = list('weekdays', 7, /^[1-7]$/).map(Number)
  if (query.weekday !== undefined) {
    if (weekdays.length) throw invalid()
    weekdays.push(integerFilter(query.weekday, 0, 0, 6) || 7)
  }
  let timeFrom = text('timeFrom')
  let timeTo = text('timeTo')
  if (query.hourFrom !== undefined || query.hourTo !== undefined) {
    if (timeFrom || timeTo || query.hourFrom === undefined || query.hourTo === undefined) throw invalid()
    const start = integerFilter(query.hourFrom, 0, 0, 23)
    const end = integerFilter(query.hourTo, 0, 0, 24)
    if (start !== end && !(start === 0 && end === 24)) {
      timeFrom = `${String(start).padStart(2, '0')}:00`
      timeTo = `${String(end % 24).padStart(2, '0')}:00`
    }
  }
  if (Boolean(timeFrom) !== Boolean(timeTo) || timeFrom && (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeFrom) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(timeTo!) || timeFrom === timeTo)) throw invalid()
  const from = text('from') || null
  const to = text('to') || null
  const dateFrom = text('dateFrom') || null
  const dateTo = text('dateTo') || null
  if (Boolean(from) !== Boolean(to) || Boolean(dateFrom) !== Boolean(dateTo) || from && dateFrom) throw invalid()
  const instant = (value: string) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value))
  const dateValid = (value: string) => /^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
  const ranges: Record<string, number> = { '24h': DAY, weekly: 7 * DAY, monthly: 30 * DAY, yearly: 365 * DAY }
  const range = text('range')
  if (range && !ranges[range]) throw invalid()
  let start = now - (range ? ranges[range] : requesters ? MAX_SPAN : 30 * DAY)
  let end = now
  if (from && to) {
    if (!instant(from) || !instant(to)) throw invalid()
    start = Date.parse(from); end = Date.parse(to)
  }
  if (dateFrom && dateTo) {
    if (!dateValid(dateFrom) || !dateValid(dateTo)) throw invalid()
    start = Date.parse(dateFrom); end = Date.parse(dateTo)
  }
  if ((from && to ? instantTime(from) >= instantTime(to) : end <= start) || end - start > MAX_SPAN) throw invalid()
  // UTC pruning deliberately overreads both local-midnight offsets and the overnight tail.
  // Calendar predicates below use IANA conversion, including 23/25 hour days.
  const scanFrom = new Date(start - (dateFrom ? DAY : 0)).toISOString()
  const scanTo = new Date(end + (dateFrom ? 2 * DAY : to ? 1 : 0)).toISOString()
  const order = text('order') || 'desc'
  if (!['asc', 'desc'].includes(order)) throw invalid()
  return { timezone, q, ...(trackId ? { trackId } : {}), requesterIds, requesterUnknown, sources, from: dateFrom ? null : from || scanFrom, to: dateFrom ? null : to || scanTo, dateFrom, dateTo, weekdays, timeFrom, timeTo, order: order as 'asc' | 'desc', limit: integerFilter(query.limit, 50, 1, requesters ? 50 : 100), scanFrom, scanTo, range }
}

const recallMatcher = (filters: RecallFilters) => {
  const from = filters.from && instantTime(filters.from)
  const to = filters.to && instantTime(filters.to)
  const { dateFrom, dateTo, timezone, timeFrom, timeTo, weekdays } = filters
  const terms = fold(filters.q).split(/\s+/).filter(Boolean)
  return {
    time(playedAt: string) {
      if (from && playedAt < from || to && playedAt >= to) return false
      if (!dateFrom && !weekdays.length && !timeFrom) return true
      const local = localCalendar(playedAt, timezone, timeFrom, timeTo)
      if (dateFrom && (local.filterDate < dateFrom || local.filterDate >= dateTo!)) return false
      if (weekdays.length) {
        const weekday = new Date(`${local.filterDate}T12:00:00Z`).getUTCDay() || 7
        if (!weekdays.includes(weekday)) return false
      }
      const time = local.time.slice(0, 5)
      return !timeFrom || !timeTo || (timeFrom < timeTo ? time >= timeFrom && time < timeTo : time >= timeFrom || time < timeTo)
    },
    requester(requester: RecallPlay['requester']) {
      return (!filters.requesterIds.length || filters.requesterIds.includes(requester?.id || '')) && (!filters.requesterUnknown || !requester)
    },
    track(track: RecallPlay['track'], matchText = true) {
      if (filters.trackId && track.trackId !== filters.trackId) return false
      if (filters.sources.length && !filters.sources.includes(track.source)) return false
      if (!matchText || !terms.length) return true
      const text = fold(`${track.title || ''} ${track.artist || ''}`)
      return terms.every((term) => text.includes(term))
    },
    aliases(aliases: Set<string>) {
      if (!terms.length) return true
      const text = fold([...aliases].join(' '))
      return terms.every((term) => text.includes(term))
    },
  }
}

export const matchesRecall = (play: RecallPlay, filters: RecallFilters) => {
  const matcher = recallMatcher(filters)
  return matcher.time(exactTime(play.playedAt)) && matcher.requester(play.requester) && matcher.track(play.track)
}

export const historyCoverage = { datasets: ['song_play'], legacySongIncluded: false, completeness: 'unknown', earliestVerifiedPlayAt: null, latestVerifiedPlayAt: null }
export type HistoryReadOptions = {
  projection?: 'requesters'
  requesterIds?: string[]
  requesterUnknown?: boolean
  signal?: AbortSignal
  timeoutMs?: number
}
export type HistoryRead = (from: string, to: string, consume: (row: StoredPlay) => void, options?: HistoryReadOptions) => Promise<void>

const SNAPSHOT_TTL = 600_000
const SNAPSHOT_BYTES = 8 * 1024 * 1024
const MAX_SNAPSHOTS_PER_KIND = 3
const MAX_SINGLE_PAGES = 512
const MAX_RETAINED_BYTES = 64 * 1024 * 1024
const MAX_SCAN_TIME = 24_000
const scanTimeout = () => new HistoryError('HISTORY_TIMEOUT', 'History took too long. Narrow the date range and retry.', 504)
const scanOverflow = () => new HistoryError('HISTORY_QUERY_TOO_BROAD', 'Narrow the history date range, requester, or search text.', 422)
const busy = () => new HistoryError('HISTORY_BUSY', 'Too many history searches are open or in progress. Try again shortly.', 429)
const cancelled = () => new HistoryError('HISTORY_ABORTED', 'The history read was cancelled.', 499)

type SnapshotRef = { owner: string; kind: string; expires: number; timer?: ReturnType<typeof setTimeout> }
type Snapshot = SnapshotRef & { bytes: number; items: unknown[]; envelope: Record<string, unknown>; limit: number }
type SearchWindow = { add: (row: StoredPlay) => void; commit: () => void }
type RequesterMatch = {
  id: string
  username: string | null
  avatarUrl: string | null
  lastPlayedAt: string
  playCount: number
  aliases: Set<string>
}

export class HistoryRecall {
  private snapshots = new Map<string, Snapshot>()
  private singlePages = new Map<string, SnapshotRef>()
  private reservations = new Map<string, number>()
  private contextReservations = new Map<string, number>()
  private replacements = new Set<string>()
  constructor(readonly dataset: string, readonly signer: HistorySigner, private readonly read: HistoryRead, private readonly now = Date.now) {}

  private pendingSearches() { return [...this.reservations.values()].reduce((sum, value) => sum + value, 0) }
  private pendingContexts() { return [...this.contextReservations.values()].reduce((sum, value) => sum + value, 0) }

  private deleteSnapshot(id: string) {
    clearTimeout((this.snapshots.get(id) || this.singlePages.get(id))?.timer)
    this.snapshots.delete(id)
    this.singlePages.delete(id)
  }

  private snapshotRef(id: string) {
    const snapshot = this.snapshots.get(id) || this.singlePages.get(id)
    if (snapshot && snapshot.expires <= this.now()) {
      this.deleteSnapshot(id)
      return undefined
    }
    return snapshot
  }

  private reserve(owner: string, kind: string, replaceSnapshot?: string) {
    const key = `${kind}:${owner}`
    const pending = this.pendingSearches()
    if ((this.reservations.get(key) || 0) >= MAX_SNAPSHOTS_PER_KIND ||
      pending + this.pendingContexts() >= 8 || replaceSnapshot && this.replacements.has(replaceSnapshot)) throw busy()
    this.reservations.set(key, (this.reservations.get(key) || 0) + 1)
    if (replaceSnapshot) this.replacements.add(replaceSnapshot)
    return () => {
      const count = this.reservations.get(key)! - 1
      if (count) this.reservations.set(key, count); else this.reservations.delete(key)
      if (replaceSnapshot) this.replacements.delete(replaceSnapshot)
    }
  }

  private reserveContext(owner: string) {
    const count = this.contextReservations.get(owner) || 0
    if (count >= 2 || this.pendingSearches() + this.pendingContexts() >= 8) throw new HistoryError('HISTORY_BUSY', 'Too many history reads are in progress. Try again shortly.', 429)
    this.contextReservations.set(owner, count + 1)
    return () => {
      const remaining = this.contextReservations.get(owner)! - 1
      if (remaining) this.contextReservations.set(owner, remaining); else this.contextReservations.delete(owner)
    }
  }

  private freeze(owner: string, kind: string, items: unknown[], envelope: Record<string, unknown>, limit: number, replaceSnapshot?: string) {
    const id = randomUUID()
    const capturedAt = this.now()
    const expires = capturedAt + SNAPSHOT_TTL
    const snapshot = { id, capturedAt: new Date(capturedAt).toISOString(), expiresAt: new Date(expires).toISOString() }
    const serialized = JSON.stringify({ items, envelope: { ...envelope, snapshot, coverage: historyCoverage, contractVersion: '1.1.0' } })
    const bytes = Buffer.byteLength(serialized)
    if (bytes > SNAPSHOT_BYTES) throw scanOverflow()
    const hasMore = items.length > limit
    if (hasMore) {
      for (const id of this.snapshots.keys()) this.snapshotRef(id)
      let active = 0
      let retainedBytes = bytes
      for (const [activeId, entry] of this.snapshots) {
        if (activeId === replaceSnapshot) continue
        if (entry.owner === owner && entry.kind === kind) active += 1
        retainedBytes += entry.bytes
      }
      if (active >= MAX_SNAPSHOTS_PER_KIND || retainedBytes > MAX_RETAINED_BYTES) throw busy()
    }

    const copy = JSON.parse(serialized) as Pick<Snapshot, 'items' | 'envelope'>
    const entry: Snapshot = { owner, kind, expires, bytes, ...copy, limit }
    const result = this.page(id, entry, 0)
    if (replaceSnapshot) this.deleteSnapshot(replaceSnapshot)
    const timer = setTimeout(() => this.deleteSnapshot(id), SNAPSHOT_TTL)
    timer.unref()
    if (hasMore) this.snapshots.set(id, { ...entry, timer })
    else {
      // Single-page responses need only enough state to authorize replacement.
      if (this.singlePages.size >= MAX_SINGLE_PAGES) this.deleteSnapshot(this.singlePages.keys().next().value!)
      this.singlePages.set(id, { owner, kind, expires, timer })
    }
    return result
  }

  private page(id: string, snapshot: Snapshot, offset: number): Record<string, any> {
    const items = snapshot.items.slice(offset, offset + snapshot.limit)
    const hasMore = offset + items.length < snapshot.items.length
    const nextCursor = hasMore ? this.signer.sign('hc1', { id, offset: offset + items.length, owner: snapshot.owner, kind: snapshot.kind, expires: snapshot.expires }) : null
    return structuredClone({ ...snapshot.envelope, items, nextCursor, page: { limit: snapshot.limit, returned: items.length, hasMore, nextCursor } })
  }

  private async scanSearch(filters: RecallFilters, options: HistoryReadOptions, startWindow: () => SearchWindow) {
    const started = this.now()
    const from = Date.parse(filters.scanFrom)
    const to = Date.parse(filters.scanTo)
    const requesters = options.projection === 'requesters'
    const maxWindow = (requesters ? 365 : 90) * DAY
    const maxCandidates = requesters ? 250_000 : 100_000
    let reads = 0
    let candidates = 0
    const readWindow = async (start: number, stop: number): Promise<void> => {
      if (options.signal?.aborted) throw cancelled()
      const remaining = MAX_SCAN_TIME - (this.now() - started)
      if (++reads > 128 || remaining <= 0) throw scanTimeout()
      const window = startWindow()
      let consumerFailed = false
      try {
        await this.read(new Date(start).toISOString(), new Date(stop).toISOString(), (row) => {
          try {
            if (++candidates > maxCandidates) throw scanOverflow()
            window.add(row)
          } catch (error) {
            consumerFailed = true
            throw error
          }
        }, { ...options, timeoutMs: Math.min(8000, remaining) })
      } catch (error) {
        if (consumerFailed || !(error instanceof HistoryError) || !['HISTORY_TIMEOUT', 'HISTORY_QUERY_TOO_BROAD'].includes(error.code) || stop - start <= 1) throw error
        // Retrying a partial window must never count any of its rows twice.
        const middle = Math.floor((start + stop) / 2)
        await readWindow(middle, stop)
        await readWindow(start, middle)
        return
      }
      if (options.signal?.aborted) throw cancelled()
      window.commit()
    }
    for (let stop = to; stop > from; stop -= maxWindow) {
      await readWindow(Math.max(from, stop - maxWindow), stop)
    }
  }

  private async searchPlays(filters: RecallFilters, options: HistoryReadOptions) {
    const matcher = recallMatcher(filters)
    const plays: Array<RecallPlay & { local: ReturnType<typeof localCalendar> }> = []
    let bytes = 0
    await this.scanSearch(filters, options, () => {
      const staged: typeof plays = []
      let stagedBytes = 0
      return {
        add: (row) => {
          const playedAt = exactTime(row.time)
          const requester = normalizeStoredRequester(row)
          if (!matcher.requester(requester) || !matcher.time(playedAt)) return
          const play = normalizeStoredPlay(row, this.dataset, this.signer, playedAt, requester)
          if (!matcher.track(play.track)) return
          const item = { ...play, local: localCalendar(playedAt, filters.timezone, filters.timeFrom, filters.timeTo) }
          stagedBytes += Buffer.byteLength(JSON.stringify(item))
          if (plays.length + staged.length >= 10_000 || bytes + stagedBytes > SNAPSHOT_BYTES) throw scanOverflow()
          staged.push(item)
        },
        commit: () => {
          bytes += stagedBytes
          plays.push(...staged)
        },
      }
    })
    const direction = filters.order === 'asc' ? 1 : -1
    plays.sort((a, b) => {
      const left = a.playedAt === b.playedAt ? a.playId : a.playedAt
      const right = a.playedAt === b.playedAt ? b.playId : b.playedAt
      return (left < right ? -1 : left > right ? 1 : 0) * direction
    })
    return plays
  }

  private async searchRequesters(filters: RecallFilters, options: HistoryReadOptions) {
    if (filters.requesterUnknown) return []
    const matcher = recallMatcher(filters)
    const requesters = new Map<string, RequesterMatch>()
    const profileBytes = (entry: RequesterMatch) => Buffer.byteLength(entry.username || '') + Buffer.byteLength(entry.avatarUrl || '')
    let bytes = 0
    await this.scanSearch(filters, { ...options, projection: filters.sources.length ? undefined : 'requesters' }, () => {
      const staged = new Map<string, RequesterMatch>()
      let stagedBytes = 0
      return {
        add: (row) => {
          const requester = normalizeStoredRequester(row)
          if (!requester || !matcher.requester(requester)) return
          const playedAt = exactTime(row.time)
          if (!matcher.time(playedAt)) return
          if (filters.sources.length && !matcher.track(normalizeStoredPlay(row, this.dataset, this.signer, playedAt, requester).track, false)) return

          let entry = staged.get(requester.id)
          if (!entry) {
            entry = { id: requester.id, username: null, avatarUrl: null, lastPlayedAt: playedAt, playCount: 0, aliases: new Set() }
            staged.set(requester.id, entry)
            if (staged.size > 1000) throw scanOverflow()
          }
          if (!entry.playCount || playedAt >= entry.lastPlayedAt) {
            stagedBytes -= profileBytes(entry)
            entry.lastPlayedAt = playedAt
            entry.username = requester.usernameAtPlay
            entry.avatarUrl = requester.avatarUrlAtPlay
            stagedBytes += profileBytes(entry)
          }
          if (requester.usernameAtPlay && !entry.aliases.has(requester.usernameAtPlay)) {
            entry.aliases.add(requester.usernameAtPlay)
            stagedBytes += Buffer.byteLength(requester.usernameAtPlay)
          }
          if (stagedBytes > SNAPSHOT_BYTES) throw scanOverflow()
          entry.playCount += 1
        },
        commit: () => {
          for (const [id, entry] of staged) {
            const newer = requesters.get(id)
            if (newer) newer.playCount += entry.playCount
            else {
              requesters.set(id, { ...entry, aliases: new Set() })
              bytes += profileBytes(entry)
            }
            const aliases = requesters.get(id)!.aliases
            for (const alias of entry.aliases) {
              if (aliases.has(alias)) continue
              aliases.add(alias)
              bytes += Buffer.byteLength(alias)
            }
          }
          if (requesters.size > 1000 || bytes > SNAPSHOT_BYTES) throw scanOverflow()
        },
      }
    })
    return [...requesters.values()]
      .filter((entry) => matcher.aliases(entry.aliases))
      .sort((a, b) => a.id < b.id ? -1 : 1)
      .map((entry) => ({ ...entry, aliases: [...entry.aliases].sort() }))
  }

  async search(owner: string, query: Record<string, unknown>, kind = 'plays', signal?: AbortSignal): Promise<Record<string, any>> {
    if (query.cursor !== undefined) {
      if (Object.keys(query).length !== 1 || typeof query.cursor !== 'string') throw new HistoryError('INVALID_CURSOR', 'Use only cursor when continuing a search.')
      const cursor = this.signer.read<{ id: string; offset: number; owner: string; kind: string; expires: number }>('hc1', query.cursor)
      if (cursor.owner !== owner || cursor.kind !== kind) throw new HistoryError('HISTORY_PLAY_NOT_FOUND', 'History snapshot not found.', 404)
      const snapshot = this.snapshots.get(cursor.id)
      if (!snapshot || !this.snapshotRef(cursor.id)) throw new HistoryError('HISTORY_SNAPSHOT_EXPIRED', 'This search expired. Run a fresh search.', 410)
      if (!Number.isInteger(cursor.offset) || cursor.offset < 0 || cursor.offset >= snapshot.items.length) throw new HistoryError('INVALID_CURSOR', 'Invalid history cursor.')
      return this.page(cursor.id, snapshot, cursor.offset)
    }
    const { replaceSnapshot, ...filtersQuery } = query
    const filters = parseRecallFilters(filtersQuery, this.now(), kind === 'requesters')
    if (replaceSnapshot !== undefined) {
      if (typeof replaceSnapshot !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(replaceSnapshot)) throw invalid()
      const previous = this.snapshotRef(replaceSnapshot)
      if (!previous) throw new HistoryError('HISTORY_SNAPSHOT_EXPIRED', 'This search expired. Run a fresh search.', 410)
      if (previous.owner !== owner || previous.kind !== kind) throw new HistoryError('HISTORY_PLAY_NOT_FOUND', 'History snapshot not found.', 404)
    }
    if (signal?.aborted) throw cancelled()
    const release = this.reserve(owner, kind, replaceSnapshot)
    const options = { requesterIds: filters.requesterIds, requesterUnknown: filters.requesterUnknown, signal }
    try {
      if (kind === 'requesters') {
        const items = await this.searchRequesters(filters, options)
        if (signal?.aborted) throw cancelled()
        return this.freeze(owner, kind, items, { timezone: filters.timezone, filters, counts: { totalMatchedRequesters: items.length, exact: true } }, filters.limit, replaceSnapshot)
      }
      const plays = await this.searchPlays(filters, options)
      return this.freeze(owner, kind, plays, { timezone: filters.timezone, range: filters.range, filters, counts: { totalMatchedPlays: plays.length, exact: true } }, filters.limit, replaceSnapshot)
    } finally { release() }
  }

  reference(playId: string): PlayReference {
    const reference = this.signer.read<PlayReference>('p1', playId, 'INVALID_PLAY_ID')
    if (reference.dataset !== this.dataset || !reference.tags || exactTime(reference.time) !== reference.time) throw new HistoryError('HISTORY_PLAY_NOT_FOUND', 'This recorded start was not found.', 404)
    return reference
  }

  async resolvePlay(playId: string): Promise<RecallPlay> {
    const reference = this.reference(playId)
    let found: RecallPlay | undefined
    await this.read(new Date(reference.time).toISOString(), new Date(Date.parse(reference.time) + 1).toISOString(), (row) => {
      const play = normalizeStoredPlay(row, this.dataset, this.signer)
      if (play.playId === playId) found = play
    })
    if (!found) throw new HistoryError('HISTORY_PLAY_NOT_FOUND', 'This recorded start was not found.', 404)
    return found
  }

  async context(owner: string, playId: string, query: Record<string, unknown>): Promise<Record<string, any>> {
    if (Object.keys(query).some((key) => !['timezone', 'before', 'after', 'radiusMinutes', 'radius', 'range', 'playedAt'].includes(key))) throw invalid()
    const timezone = validateTimezone(query.timezone)
    const before = integerFilter(query.before ?? query.radius, 5, 0, 20)
    const after = integerFilter(query.after ?? query.radius, 5, 0, 20)
    const radiusMinutes = integerFilter(query.radiusMinutes, 360, 1, 360)
    const reference = this.reference(playId)
    const release = this.reserveContext(owner)
    try {
      const earlier: RecallPlay[] = []
      const later: RecallPlay[] = []
      let anchor: RecallPlay | undefined
      const time = Date.parse(reference.time)
      await this.read(new Date(time - radiusMinutes * 60_000).toISOString(), new Date(time + radiusMinutes * 60_000 + 1).toISOString(), (row) => {
        const play = normalizeStoredPlay(row, this.dataset, this.signer)
        if (play.playId === playId) { anchor = play; return }
        const preceding = comparePlays(play, { playedAt: reference.time, playId }) < 0
        const list = preceding ? earlier : later
        list.push(play)
        list.sort(comparePlays)
        if (list.length > (preceding ? before : after) + 1) list.splice(preceding ? 0 : list.length - 1, 1)
      })
      if (!anchor) throw new HistoryError('HISTORY_PLAY_NOT_FOUND', 'This recorded start was not found.', 404)
      const items = [...(before ? earlier.slice(-before) : []), anchor, ...later.slice(0, after)].map((play) => ({ ...play, local: localCalendar(play.playedAt, timezone) }))
      const gaps = items.slice(1).map((play, index) => ({ fromPlayId: items[index].playId, toPlayId: play.playId, elapsedMs: Date.parse(play.playedAt) - Date.parse(items[index].playedAt), showBreak: Date.parse(play.playedAt) - Date.parse(items[index].playedAt) >= 1_800_000 }))
      const capturedAt = this.now()
      const nextCursor = null
      const response = {
        timezone, anchorPlayId: playId, radiusMinutes,
        counts: { beforeReturned: Math.min(before, earlier.length), afterReturned: Math.min(after, later.length) },
        truncated: { before: earlier.length > before, after: later.length > after },
        orderedPlayIds: items.map((play) => play.playId), gaps,
        snapshot: { id: randomUUID(), capturedAt: new Date(capturedAt).toISOString(), expiresAt: new Date(capturedAt + 600_000).toISOString() },
        coverage: historyCoverage, contractVersion: '1.1.0', items, nextCursor,
        page: { limit: items.length, returned: items.length, hasMore: false, nextCursor },
      }
      if (Buffer.byteLength(JSON.stringify(response)) > 8 * 1024 * 1024) throw new HistoryError('HISTORY_QUERY_TOO_BROAD', 'Narrow the history context.', 422)
      return response
    } finally { release() }
  }
}
