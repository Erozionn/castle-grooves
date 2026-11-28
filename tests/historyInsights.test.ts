import assert from 'node:assert/strict'
import test from 'node:test'

import { HISTORY_INSIGHTS_MAX_PLAYS, ROOM_PICK_LIMIT, rankRoomPicks, readRecentStarts } from '@dashboard/insights'
import { normalizeHistoryPlay } from '@dashboard/history'

test('uses a bounded read size for dashboard insight aggregation', () => {
  assert.equal(HISTORY_INSIGHTS_MAX_PLAYS, 1000)
})

test('gives every listener their distinct most repeated songs, using recency to break ties', () => {
  const play = (songTitle: string, requestedById: string, requestedByUsername: string, time: string) =>
    normalizeHistoryPlay({ songTitle, songUrl: '', songThumbnail: '', requestedById, requestedByUsername, requestedByAvatar: '', serializedTrack: '', source: 'youtube', _time: time, playing: true })
  const picks = rankRoomPicks(
    [{ id: 'mira', username: 'Mira', avatarUrl: '' }, { id: 'noah', username: 'Noah', avatarUrl: '' }],
    [
      play('Artist - First choice', 'mira', 'Mira', '2026-09-01T00:00:00.000Z'),
      play('Artist - First choice', 'mira', 'Mira', '2026-09-03T00:00:00.000Z'),
      play('Artist - Recent tie-breaker', 'mira', 'Mira', '2026-09-04T00:00:00.000Z'),
      play('Artist - Older tie-breaker', 'mira', 'Mira', '2026-09-02T00:00:00.000Z'),
      play('Artist - Noah choice', 'noah', 'Noah', '2026-09-04T00:00:00.000Z'),
    ],
  )

  assert.equal(ROOM_PICK_LIMIT, 3)
  assert.equal(picks.length, 2)
  assert.deepEqual(picks[0].picks.map((pick) => [pick.play.track.title, pick.playCount]), [['First choice', 2], ['Recent tie-breaker', 1], ['Older tie-breaker', 1]])
  assert.equal(picks[1].picks[0].play.track.title, 'Noah choice')
})

test('annual insights read recent windows first and distinguish an exact sample from truncation', async () => {
  const now = Date.parse('2026-11-28T05:00:00Z')
  const day = 86_400_000
  const play = normalizeHistoryPlay({ songTitle: 'A - B', songUrl: '', songThumbnail: '', requestedById: '', requestedByUsername: '', requestedByAvatar: '', serializedTrack: '', source: 'youtube', _time: new Date(now - day).toISOString(), playing: true })
  for (const olderPlay of [false, true]) {
    let calls = 0
    let previousStart = now
    const result = await readRecentStarts('yearly', async ({ from, to, limit }) => {
      assert.equal(Date.parse(to!), previousStart)
      previousStart = Date.parse(from!)
      if (calls++ === 0) {
        assert.equal(previousStart, now - 7 * day)
        assert.equal(limit, HISTORY_INSIGHTS_MAX_PLAYS)
        return { items: Array.from({ length: limit }, () => play), nextCursor: null }
      }
      assert.equal(limit, 1)
      return { items: olderPlay ? [play] : [], nextCursor: null }
    }, now)
    assert.equal(result.items.length, HISTORY_INSIGHTS_MAX_PLAYS)
    assert.equal(result.isTruncated, olderPlay)
    if (olderPlay) assert.equal(calls, 2)
    else assert.equal(previousStart, now - 365 * day)
  }
})
