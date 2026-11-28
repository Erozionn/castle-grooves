import { groupTracks, type CuratedItem, type CuratedPlay } from './historyCuration'
import { HistoryError, trackIdentity } from './historyIdentity'

const day = 86_400_000
const minute = 60_000
const trackIdPattern = /^t1_[A-Za-z0-9_-]{43}$/
const fold = (value: string) => value.normalize('NFKC').trim().toLowerCase()
const artistKey = (name: string) => fold(name).replace(/\s*-\s*topic$/, '')
export const sameArtist = (left: string, right: string) => Boolean(artistKey(left) && artistKey(left) === artistKey(right))

export type Song = {
  trackId?: string
  title: string
  artist: string
  durationMs: number | null
  uri: string | null
  artworkUrl: string | null
  source: string
}

export type Suggestion = {
  song: Song
  kind: 'favorite' | 'rediscovery' | 'follow-up' | 'room-classic' | 'server' | 'played-together' | 'same-artist'
  reason: string
}

type Member = { id: string; username: string }

export function playableIdentity(song: Song) {
  return trackIdentity({ songUrl: song.uri, title: song.title, artist: song.artist }, song.source, '')
}

function playableSong(song: Song): Song | null {
  const { track } = playableIdentity(song)
  if (track.replay.status !== 'unchecked' || !track.uri) return null
  return { ...song, trackId: track.trackId, uri: track.uri, source: track.source }
}

function songFromPlay(play: CuratedPlay): Song {
  const { trackId, title, artist, durationMs, uri, artworkUrl, source } = play.track
  return { trackId, title: title || 'Untitled song', artist: artist || '', durationMs, uri, artworkUrl, source }
}

function key(song: Song) {
  return song.trackId || playableSong(song)?.trackId || song.uri || song.title + '|' + song.artist
}

function getCatalogSeed(value: unknown, limit: number): string {
  if (value === undefined) return ''
  if (typeof value !== 'string' || value.length > limit) {
    throw new HistoryError('INVALID_DISCOVERY_SEED', 'Choose a song with a valid title and artist.')
  }
  return value.trim()
}

export function readDiscoverySeed(query: Record<string, unknown>): Song {
  const title = getCatalogSeed(query.title, 500)
  const artist = getCatalogSeed(query.artist, 200)
  const trackId = getCatalogSeed(query.trackId, 48)
  const uri = getCatalogSeed(query.uri, 500)
  if (!title || trackId && !trackIdPattern.test(trackId)) {
    throw new HistoryError('INVALID_DISCOVERY_SEED', 'Choose a song to find related tracks.')
  }
  const seed = { title, artist, uri: uri || null, durationMs: null, artworkUrl: null, source: 'unknown' }
  const identity = playableIdentity(seed).track
  return { ...seed, trackId: trackId || (identity.identityKind !== 'unresolved' ? identity.trackId : undefined) }
}

function relatedBySession(plays: CuratedPlay[], seedId?: string) {
  const pairs = new Map<string, Set<number>>()
  const contexts = new Map<string, CuratedPlay[]>()
  for (const play of plays) {
    const channel = play.voiceChannelId || ''
    const list = contexts.get(channel) || []
    list.push(play)
    contexts.set(channel, list)
  }
  let session = 0
  for (const list of contexts.values()) {
    list.sort((left, right) => right.playedAt.localeCompare(left.playedAt))
    let start = 0
    const times = list.map(play => Date.parse(play.playedAt))
    for (let index = 0; index < list.length; index++) {
      const time = times[index]
      if (index === 0 || times[index - 1] - time > 45 * minute) {
        session++
        start = index
      }
      for (let prior = index - 1; prior >= start && prior >= index - 2 && times[prior] - time <= 20 * minute; prior--) {
        const before = list[prior].track.trackId
        const after = list[index].track.trackId
        if (before === after || before !== seedId && after !== seedId) continue
        const other = before === seedId ? after : before
        const seen = pairs.get(other) || new Set<number>()
        seen.add(session)
        pairs.set(other, seen)
      }
    }
  }
  return pairs
}

function recordedCandidates(plays: CuratedPlay[]) {
  return groupTracks(plays.filter(play => play.track.replay.status === 'unchecked' && Boolean(play.track.uri)))
}

export function relatedSongs(plays: CuratedPlay[], catalog: Song[], seed: Song, members: Member[], blockedUris: string[]) {
  const seen = new Set([key(seed), ...blockedUris.map(uri => key({ ...seed, trackId: undefined, source: 'unknown', uri }))])
  const titles = new Set([artistKey(seed.artist) + '|' + fold(seed.title)])
  const pairs = relatedBySession(plays, key(seed))
  const attached = recordedCandidates(plays)
  const recorded = new Map(attached.map(item => [item.trackId, item]))
  const memberNames = new Map(members.map(member => [member.id, member.username]))
  const requests = (item?: CuratedItem) => item?.requesterIds.flatMap(id => memberNames.get(id) || []) || []
  const results: Suggestion[] = []
  const add = (song: Song, kind: Suggestion['kind'], reason: string) => {
    const id = key(song)
    const title = artistKey(song.artist) + '|' + fold(song.title)
    if (seen.has(id) || titles.has(title)) return
    seen.add(id)
    titles.add(title)
    results.push({ song, kind, reason })
  }
  const paired = attached.filter(item => (pairs.get(item.trackId)?.size || 0) >= 2)
    .sort((a, b) => pairs.get(b.trackId)!.size - pairs.get(a.trackId)!.size)
  for (const item of paired) {
    add(songFromPlay(item.play), 'played-together', `Played near this song in ${pairs.get(item.trackId)!.size} separate sessions`)
    if (results.length === 3) break
  }
  const fromCatalog = catalog.flatMap(song => playableSong(song) || []).filter(song => sameArtist(song.artist, seed.artist))
    .sort((a, b) => requests(recorded.get(key(b))).length - requests(recorded.get(key(a))).length)
  const byArtist = attached.filter(item => item.play.track.artist && sameArtist(item.play.track.artist, seed.artist))
    .sort((a, b) => requests(b).length - requests(a).length || b.playCount - a.playCount)
  for (const song of [...fromCatalog, ...byArtist.map(item => songFromPlay(item.play))]) {
    if (results.length >= 6) break
    const people = requests(recorded.get(key(song)))
    add(song, 'same-artist', people.length ? `Same artist · requested by ${people[0]}` : 'Same artist')
  }
  return results
}

export function pickRoomSongs(
  plays: CuratedPlay[], members: Member[], roomId: string | undefined, seed: Song | null,
  blockedUris: string[], previous: string[], now: number,
) {
  const blocked = new Set(blockedUris.map(uri => key({ title: '', artist: '', source: 'unknown', durationMs: null, artworkUrl: null, uri })))
  const recent = new Set(plays.filter(play => Date.parse(play.playedAt) > now - day).map(play => play.track.trackId))
  const names = new Map(members.map(person => [person.id, person.username]))
  const roomPlays = new Map<string, number>()
  const roomRequests = new Map<string, Map<string, number>>()
  for (const play of plays) {
    const id = play.track.trackId
    if (roomId && play.voiceChannelId === roomId) roomPlays.set(id, (roomPlays.get(id) || 0) + 1)
    const who = play.requester?.id
    if (who && names.has(who)) {
      const counts = roomRequests.get(id) || new Map<string, number>()
      counts.set(who, (counts.get(who) || 0) + 1)
      roomRequests.set(id, counts)
    }
  }
  const earlier = new Set(previous)
  const results: Suggestion[] = []
  const pickedTitles = new Set<string>()
  const candidates = recordedCandidates(plays).filter(item => !blocked.has(item.trackId) && !recent.has(item.trackId))
  const pairs = seed ? relatedBySession(plays, key(seed)) : null
  const available = (item: CuratedItem) => !blocked.has(item.trackId) && !pickedTitles.has(artistKey(item.play.track.artist || '') + '|' + fold(item.play.track.title || ''))
  const pick = (kind: Suggestion['kind'], rank: (item: CuratedItem) => number, describe: (item: CuratedItem) => string) => {
    const match = candidates.filter(available).map(item => ({ item, score: rank(item) }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => Number(earlier.has(a.item.trackId)) - Number(earlier.has(b.item.trackId)) || b.score - a.score)[0]?.item
    if (!match) return
    blocked.add(match.trackId)
    pickedTitles.add(artistKey(match.play.track.artist || '') + '|' + fold(match.play.track.title || ''))
    results.push({ song: songFromPlay(match.play), kind, reason: describe(match) })
  }
  const requesters = (item: CuratedItem) => roomRequests.get(item.trackId) || new Map<string, number>()
  pick('favorite', item => requesters(item).size * 100 + [...requesters(item).values()].reduce((a, b) => a + b, 0), item => {
    const who = [...requesters(item)]
    return who.length > 1 ? `${who.length} people here have requested this` : `${names.get(who[0][0])} requested this ${who[0][1]} ${who[0][1] === 1 ? 'time' : 'times'}`
  })
  const age = (item: CuratedItem) => Math.floor((now - Date.parse(item.lastPlayedAt)) / day)
  pick('rediscovery', item => age(item) >= 14 && requesters(item).size ? age(item) + item.playCount * 3 : 0, item =>
    `Requested by ${names.get(requesters(item).keys().next().value!)} · last played ${age(item)} days ago`)
  if (seed) {
    pick('follow-up', item => {
      const count = pairs?.get(item.trackId)?.size || 0
      return count >= 2 ? 100 + count : sameArtist(item.play.track.artist || '', seed.artist) ? 1 + requesters(item).size : 0
    }, item => (pairs?.get(item.trackId)?.size || 0) >= 2 ? `Played near ${seed.title} in separate sessions` : `Same artist as ${seed.title}`)
  }
  if (results.length < 3 && roomId) {
    pick('room-classic', item => (roomPlays.get(item.trackId) || 0) >= 2 ? roomPlays.get(item.trackId)! : 0, item =>
      `Played ${roomPlays.get(item.trackId)} times in this channel`)
  }
  while (results.length < 3) {
    const count = results.length
    pick('server', item => item.playCount, item => `Played ${item.playCount} ${item.playCount === 1 ? 'time' : 'times'} on this server`)
    if (count === results.length) break
  }
  return results
}
