import { getHistoryPageStrict, type HistoryPlay } from './history'

export type HistoryRange = '24h' | 'weekly' | 'monthly' | 'yearly'
export type HistoryInsights = {
  timezone: string
  range: HistoryRange
  totalStarts: number
  isTruncated: boolean
  daily: Array<{ date: string; starts: number }>
  weekdayHours: Array<{ weekday: number; hour: number; starts: number }>
  topArtists: Array<{ artist: string; starts: number }>
  topTracks: Array<{ title: string; artist: string | null; uri: string | null; trackId?: string; lastPlayedAt: string; starts: number }>
  risingTracks: Array<{ title: string; artist: string | null; uri: string | null; trackId?: string; recentStarts: number; previousStarts: number }>
  topRequesters: Array<{ id: string; username: string; starts: number }>
}

/** A bounded read keeps dashboard data reliable when the history database is under load. */
export const HISTORY_INSIGHTS_MAX_PLAYS = 1000
export const ROOM_PICK_LIMIT = 3

type PageReader = typeof getHistoryPageStrict

/** Read from newest to oldest so a yearly chart can stop once its sample is full. */
export async function readRecentStarts(range: HistoryRange, read: PageReader = getHistoryPageStrict, now = Date.now()) {
  const day = 86_400_000
  const horizon = now - { '24h': 1, weekly: 7, monthly: 30, yearly: 365 }[range] * day
  const items: HistoryPlay[] = []
  let end = now
  let windowDays = 7

  while (end > horizon) {
    const start = Math.max(horizon, end - windowDays * day)
    const remaining = HISTORY_INSIGHTS_MAX_PLAYS - items.length
    const page = await read({
      range,
      from: new Date(start).toISOString(),
      to: new Date(end).toISOString(),
      limit: Math.max(1, remaining),
    })
    if (!remaining && page.items.length) return { items, isTruncated: true }
    items.push(...page.items)
    if (page.nextCursor) return { items, isTruncated: true }
    end = start
    windowDays = Math.min(30, windowDays * 2)
  }
  return { items, isTruncated: false }
}

type RoomMember = { id: string; username: string; avatarUrl: string }
type RoomPick = { play: HistoryPlay; playCount: number; lastPlayedAt: string }

/**
 * Finds each active listener's most reliable remembered songs. Repeats rank
 * first, then the most recently played version breaks ties.
 */
export const rankRoomPicks = (members: RoomMember[], plays: HistoryPlay[]) => {
  const memberIds = new Set(members.map((member) => member.id))
  const picksByMember = new Map<string, Map<string, RoomPick>>()

  for (const play of plays) {
    const requesterId = play.requester?.id
    const title = play.track.title || play.track.uri
    if (!requesterId || !memberIds.has(requesterId) || !title) continue

    const key = play.track.trackId || play.track.sourceIdentifier || play.track.uri || `${play.track.artist || ''}|${title}`
    const picks = picksByMember.get(requesterId) || new Map<string, RoomPick>()
    const known = picks.get(key)
    const isNewer = !known || new Date(play.playedAt) > new Date(known.lastPlayedAt)
    picks.set(key, {
      play: isNewer ? play : known.play,
      playCount: (known?.playCount || 0) + 1,
      lastPlayedAt: isNewer ? play.playedAt : known.lastPlayedAt,
    })
    picksByMember.set(requesterId, picks)
  }

  return members.map((member) => ({
    member,
    picks: [...(picksByMember.get(member.id)?.values() || [])]
      .sort((left, right) => right.playCount - left.playCount || new Date(right.lastPlayedAt).getTime() - new Date(left.lastPlayedAt).getTime())
      .slice(0, ROOM_PICK_LIMIT),
  }))
}

export const getHistoryRoomPicksStrict = async (range: HistoryRange, members: RoomMember[]) => {
  const page = await readRecentStarts(range)
  return {
    isTruncated: page.isTruncated,
    members: rankRoomPicks(members, page.items),
  }
}

export const getHistoryInsightsStrict = async (range: HistoryRange, timezone: string): Promise<HistoryInsights> => {
  const page = await readRecentStarts(range)
  const daily = new Map<string, number>()
  const weekdayHours = new Map<string, number>()
  const artists = new Map<string, number>()
  const tracks = new Map<string, { title: string; artist: string | null; uri: string | null; trackId?: string; lastPlayedAt: string; starts: number; recentStarts: number; previousStarts: number }>()
  const requesters = new Map<string, { id: string; username: string; starts: number }>()
  const splitAt = Date.now() - ({ '24h': 86_400_000, weekly: 7 * 86_400_000, monthly: 30 * 86_400_000, yearly: 365 * 86_400_000 }[range] / 2)
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', hourCycle: 'h23' })
  for (const play of page.items) {
    const parts = formatter.formatToParts(new Date(play.playedAt))
    const value = (type: string) => parts.find((part) => part.type === type)?.value || ''
    const day = `${value('year')}-${value('month')}-${value('day')}`
    const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(value('weekday'))
    const hour = Number(value('hour'))
    daily.set(day, (daily.get(day) || 0) + 1)
    if (weekday >= 0 && hour >= 0) weekdayHours.set(`${weekday}-${hour}`, (weekdayHours.get(`${weekday}-${hour}`) || 0) + 1)
    if (play.track.artist) artists.set(play.track.artist, (artists.get(play.track.artist) || 0) + 1)
    const title = play.track.title || play.track.uri
    if (title) {
      const key = play.track.trackId || play.track.sourceIdentifier || play.track.uri || `${play.track.artist || ''}|${title}`
      const known = tracks.get(key)
      const isRecent = new Date(play.playedAt).getTime() >= splitAt
      tracks.set(key, { title, artist: play.track.artist, uri: play.track.uri, trackId: play.track.trackId, lastPlayedAt: !known || new Date(play.playedAt) > new Date(known.lastPlayedAt) ? play.playedAt : known.lastPlayedAt, starts: (known?.starts || 0) + 1, recentStarts: (known?.recentStarts || 0) + Number(isRecent), previousStarts: (known?.previousStarts || 0) + Number(!isRecent) })
    }
    if (play.requester?.id && play.requester.usernameAtPlay) {
      const known = requesters.get(play.requester.id)
      requesters.set(play.requester.id, { id: play.requester.id, username: known?.username ?? play.requester.usernameAtPlay, starts: (known?.starts || 0) + 1 })
    }
  }
  const ranked = (values: Map<string, number>) => [...values.entries()].sort((left, right) => right[1] - left[1]).slice(0, 5).map(([name, starts]) => ({ artist: name, starts }))
  return {
    timezone,
    range,
    totalStarts: page.items.length,
    isTruncated: page.isTruncated,
    daily: [...daily.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([date, starts]) => ({ date, starts })),
    weekdayHours: [...weekdayHours.entries()].map(([key, starts]) => { const [weekday, hour] = key.split('-').map(Number); return { weekday, hour, starts } }),
    topArtists: ranked(artists),
    topTracks: [...tracks.values()].filter(track => track.starts >= 2).sort((left, right) => right.starts - left.starts).slice(0, 5),
    risingTracks: [...tracks.values()].filter((track) => track.recentStarts >= 2 && track.recentStarts > track.previousStarts).sort((left, right) => (right.recentStarts - right.previousStarts) - (left.recentStarts - left.previousStarts) || right.recentStarts - left.recentStarts).slice(0, 5).map(({ title, artist, uri, trackId, recentStarts, previousStarts }) => ({ title, artist, uri, trackId, recentStarts, previousStarts })),
    topRequesters: [...requesters.values()].sort((left, right) => right.starts - left.starts).slice(0, 5),
  }
}
