import assert from 'node:assert/strict'
import test from 'node:test'

import { pickRoomSongs, readDiscoverySeed, relatedSongs } from '@dashboard/discovery'
import { HistorySigner, normalizeStoredPlay } from '@dashboard/historyIdentity'
import { localCalendar, matchesRecall, parseRecallFilters } from '@dashboard/historyRecall'

const now = Date.parse('2026-11-28T17:00:00Z')
const signer = new HistorySigner('test-key')
const alex = { id: '100000000000000001', username: 'Alex' }
const sam = { id: '100000000000000002', username: 'Sam' }
const uri = (id: string) => 'https://www.youtube.com/watch?v=' + id
const song = (id: string, title: string, artist = 'Artist') => ({
  source: 'youtube', title, artist, uri: uri(id), artworkUrl: null, durationMs: 180000,
})
const seed = song('abcdefghijk', 'Anchor')
const neighbor = song('lmnopqrstuv', 'Neighbor', 'Other artist')
const fresh = song('wxyzABCDEFG', 'New discovery', 'Artist - Topic')
const classic = song('classic1234', 'Classic', 'Third artist')
const favorite = song('favorite123', 'Favorite')
const deep = song('deepSong123', 'Deep cut')
const room = '100000000000000010'

function play(track: ReturnType<typeof song>, ageInMinutes: number, requester = alex, channel?: string) {
  const time = new Date(now - ageInMinutes * 60000).toISOString()
  const item = normalizeStoredPlay({
    time, tags: { source: 'youtube', requestedById: requester.id },
    fields: { title: track.title, artist: track.artist, songUrl: track.uri, requestedByUsername: requester.username, voiceChannelId: channel },
  }, 'test', signer)
  return { ...item, local: localCalendar(item.playedAt, 'UTC') }
}

test('related songs combine separate sessions with fresh playable catalog tracks', () => {
  const plays = [play(seed, 300, alex, room), play(neighbor, 304, sam, room), play(seed, 1000, alex, room), play(neighbor, 1003, sam, room)]
  const catalog = [seed, fresh, { ...fresh, uri: 'https://example.test/unsupported' }, { ...neighbor, title: 'Unrelated upload' }]
  const result = relatedSongs(plays, catalog, readDiscoverySeed(seed), [alex, sam], [])
  assert.deepEqual(result.map(item => [item.song.title, item.kind]), [['Neighbor', 'played-together'], ['New discovery', 'same-artist']])
  assert.match(result[0].reason, /2 separate sessions/)
  assert.deepEqual(relatedSongs(plays, [fresh], seed, [sam], [fresh.uri, neighbor.uri]), [])
  const sameSession = [play(seed, 300), play(neighbor, 304), play(seed, 310), play(neighbor, 314)]
  assert.deepEqual(relatedSongs(sameSession, [], seed, [], []), [])
  const differentRooms = [play(seed, 300, alex, room), play(neighbor, 304, sam, 'other'), play(seed, 1000, alex, room), play(neighbor, 1003, sam, 'other')]
  assert.deepEqual(relatedSongs(differentRooms, [], seed, [], []), [])
})

test('room picks prioritize listeners, offer real channel classics, and exclude recent or queued tracks', () => {
  const older = 1440 * 22
  const plays = [
    play(neighbor, 30, alex, room),
    play(favorite, older + 1, alex), play(favorite, older + 2, sam),
    play(deep, older + 100, alex), play(deep, older + 200, alex),
    play(classic, older + 600, alex, room), play(classic, older + 605, sam, room),
  ]
  const items = pickRoomSongs(plays, [alex, sam], room, null, [favorite.uri], [], now)
  assert.deepEqual(items.map(item => item.song.title).sort(), ['Classic', 'Deep cut'])
  const initial = pickRoomSongs(plays, [alex, sam], room, null, [], [], now)
  assert.equal(initial[0].song.title, 'Favorite')
  assert.match(initial[0].reason, /2 people/)
  const shuffled = pickRoomSongs(plays, [alex, sam], room, null, [], [initial[0].song.trackId!], now)
  assert.notEqual(shuffled[0].song.trackId, initial[0].song.trackId)
  const channel = pickRoomSongs(plays, [], room, null, [], [], now)
  assert.equal(channel[0].kind, 'room-classic')
  assert.equal(channel[0].song.title, 'Classic')
  assert.equal(pickRoomSongs(plays, [], undefined, null, [], [], now)[0].kind, 'server')
})

test('recording history filters resolve the exact version even with identical titles', () => {
  const original = play(seed, 8)
  const other = play({ ...seed, uri: fresh.uri }, 7)
  const filters = parseRecallFilters({ timezone: 'UTC', trackId: original.track.trackId }, now)
  assert.equal(matchesRecall(original, filters), true)
  assert.equal(matchesRecall(other, filters), false)
  assert.throws(() => parseRecallFilters({ timezone: 'UTC', trackId: 'malformed' }, now))
})
