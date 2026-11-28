import assert from 'node:assert/strict'
import test from 'node:test'

import { EnqueueOperations, parseEnqueue, type EnqueueDependencies } from '@dashboard/enqueues'
import { HistorySigner, normalizeStoredPlay } from '@dashboard/historyIdentity'

const instanceId = '10000000-0000-4000-8000-000000000001'
const operationId = '10000000-0000-4000-8000-000000000002'
const anchor = '10000000-0000-4000-8000-000000000003'
const recorded = normalizeStoredPlay({
  time: '2026-11-25T00:00:00Z', tags: { source: 'youtube' },
  fields: { songUrl: 'https://www.youtube.com/watch?v=abcdefghijk' },
}, 'test', new HistorySigner('test'))
const catalog = 'https://youtu.be/lmnopqrstuv?t=20'
const intent = (items: unknown[]) => ({
  instanceId, operationId, issuedAt: '2026-11-28T00:00:00Z', expectedQueueId: null,
  placement: 'next', afterQueueItemId: anchor, items,
})

test('catalog references accept exact tracks and canonicalize equivalent links', () => {
  assert.deepEqual(parseEnqueue(intent([{ clientItemId: 'c', uri: catalog }])).items, [
    { clientItemId: 'c', uri: 'https://www.youtube.com/watch?v=lmnopqrstuv' },
  ])
  for (const item of [
    { uri: 'https://example.test/song' },
    { uri: 'https://soundcloud.com/sets/a-list' },
    { uri: catalog, playId: recorded.playId },
  ]) assert.throws(() => parseEnqueue(intent([{ clientItemId: 'c', ...item }])))
})

test('queue-next commits mixed catalog and recorded songs in their requested order', async () => {
  const ops = new EnqueueOperations(instanceId, () => Date.parse('2026-11-28T00:00:00Z'))
  const trackIds: string[] = []
  const resolve: EnqueueDependencies['resolve'] = async (track) => {
    if (track.trackId === recorded.track.trackId) await Promise.resolve()
    return { info: { uri: track.uri } } as Awaited<ReturnType<EnqueueDependencies['resolve']>>
  }
  const actor = { voiceChannel: { id: 'channel' } } as Awaited<ReturnType<EnqueueDependencies['prepareActor']>>
  const first = ops.register('tester', intent([{ clientItemId: 'recorded', playId: recorded.playId }, { clientItemId: 'new', uri: catalog }]), {
    validatePlayId: id => assert.equal(recorded.playId, id),
    readPlay: async id => { assert.equal(recorded.playId, id); return recorded },
    resolve,
    prepareActor: async () => actor,
    commit: async (request, room, resolved, complete) => {
      assert.equal(room, 'channel')
      assert.equal(request.afterQueueItemId, anchor)
      trackIds.push(...resolved.map(item => item.trackId))
      complete(['first', 'second'], { instanceId, queueId: null, queueRevision: 1, revision: 1 }, false)
      return {}
    },
  })
  assert.equal(first.status, 'resolving')
  await new Promise<void>(resolve => setImmediate(resolve))
  const receipt = ops.get('tester', operationId, instanceId)
  assert.equal(receipt.status, 'completed')
  assert.equal(trackIds[0], recorded.track.trackId)
  assert.deepEqual(receipt.results?.map(item => [item.clientItemId, item.queueItemId]), [['recorded', 'first'], ['new', 'second']])
})
