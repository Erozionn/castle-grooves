import crypto from 'node:crypto'
import path from 'node:path'
import type { Server } from 'node:http'

import express, { type Request, type Response } from 'express'
import { BaseGuildTextChannel, type GuildMember } from 'discord.js'

import type { ClientType } from '@types'
import { getSongsPlayedStrict, HistoryUnavailableError } from '@utils/songHistoryV2'
import { createLogger } from '@utils/logger'
import { PlayerControllerError, type QueuePatch } from '@lib/PlayerController'
import {
  DashboardAuthError,
  assertMutationOrigin,
  exchangeDiscordCode,
  getAuthorizedDashboardActor,
  getGuildMemberForUser,
  originIsAllowed,
} from '@dashboard/auth'
import { getDashboardConfig } from '@dashboard/config'
import { HistoryError, HistorySigner } from '@dashboard/historyIdentity'
import { getHistoryPageStrict } from '@dashboard/history'
import { HistoryRecall } from '@dashboard/historyRecall'
import { pickRoomSongs, playableIdentity, readDiscoverySeed, relatedSongs } from '@dashboard/discovery'
import { HistoryCuration, type CurationMode } from '@dashboard/historyCuration'
import { assertHistoryScope, createHistoryRead } from '@dashboard/historyStore'
import { EnqueueOperations } from '@dashboard/enqueues'
import { listDashboardVoiceChannels, parseVoiceChannelId, resolveDashboardVoiceChannel } from '@dashboard/voiceChannels'
import ENV from '@constants/Env'
import { getHistoryInsightsStrict, getHistoryRoomPicksStrict, type HistoryRange } from '@dashboard/insights'
import { getDashboardRole, canControlPlayer } from '@dashboard/permissions'
import { clearSession, consumeOauthState, createOauthState, createSession } from '@dashboard/session'
import { DASHBOARD_CONTRACT_VERSION, type PlayerAction } from '@dashboard/types'
import { attachDashboardWebSocket } from '@dashboard/websocket'
import { startRequestTiming } from '@dashboard/requestTiming'

const logger = createLogger('api')

type ApiError = { error: { code: string; message: string; requestId: string } }
type ApiRequest = Request & { requestId?: string }
const requestIds = new WeakMap<object, string>()
const getRequestId = (request: object) => requestIds.get(request) || crypto.randomUUID()

const respondError = (response: Response, status: number, code: string, message: string, requestId: string) => {
  const payload: ApiError = { error: { code, message, requestId } }
  response.status(status).json(payload)
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null

const parsePlayerAction = (body: unknown): PlayerAction => {
  const action = asRecord(body)
  if (!action || typeof action.type !== 'string') throw new PlayerControllerError('INVALID_ACTION', 'A valid player action is required.')
  switch (action.type) {
    case 'pause':
    case 'resume':
    case 'skip':
    case 'previous':
      return { type: action.type }
    case 'stop':
      if (action.disconnect !== true) throw new PlayerControllerError('INVALID_ACTION', 'Stop must explicitly disconnect.')
      return { type: 'stop', disconnect: true }
    case 'seek':
      if (typeof action.positionMs !== 'number') throw new PlayerControllerError('INVALID_ACTION', 'Seek requires positionMs.')
      return { type: 'seek', positionMs: action.positionMs }
    case 'setVolume':
      if (typeof action.volume !== 'number') throw new PlayerControllerError('INVALID_ACTION', 'setVolume requires volume.')
      return { type: 'setVolume', volume: action.volume }
    case 'setRepeatMode':
      if (!['off', 'track', 'queue'].includes(String(action.repeatMode))) throw new PlayerControllerError('INVALID_ACTION', 'Invalid repeat mode.')
      return { type: 'setRepeatMode', repeatMode: action.repeatMode as 'off' | 'track' | 'queue' }
    default:
      throw new PlayerControllerError('INVALID_ACTION', 'Unknown player action.')
  }
}

const parseQueuePatch = (body: unknown): QueuePatch => {
  const patch = asRecord(body)
  if (!patch || typeof patch.type !== 'string') throw new PlayerControllerError('INVALID_QUEUE_PATCH', 'A valid queue patch is required.')
  if (patch.expectedQueueRevision !== undefined && (!Number.isSafeInteger(patch.expectedQueueRevision) || Number(patch.expectedQueueRevision) < 0)) throw new PlayerControllerError('INVALID_QUEUE_PATCH', 'Invalid queue revision.')
  if (patch.expectedQueueId !== undefined && typeof patch.expectedQueueId !== 'string') throw new PlayerControllerError('INVALID_QUEUE_PATCH', 'Invalid queue ID.')
  const expected = { expectedQueueRevision: patch.expectedQueueRevision as number | undefined, expectedQueueId: patch.expectedQueueId as string | undefined }
  if (patch.type === 'clear') return { type: 'clear', ...expected }
  if (patch.type === 'reorder' && Array.isArray(patch.queueItemIds) && patch.queueItemIds.every((id) => typeof id === 'string')) {
    return { type: 'reorder', queueItemIds: patch.queueItemIds, ...expected }
  }
  throw new PlayerControllerError('INVALID_QUEUE_PATCH', 'Invalid queue patch.')
}

const statusFor = (error: unknown): number => {
  if (error instanceof HistoryError) return error.status
  if (error instanceof DashboardAuthError) return error.code === 'UNAUTHENTICATED' ? 401 : 403
  if (error instanceof HistoryUnavailableError) return 503
  if (error instanceof PlayerControllerError) {
    if (['QUEUE_ITEM_NOT_FOUND', 'HISTORY_PLAY_NOT_FOUND'].includes(error.code)) return 404
    if (['NO_ACTIVE_QUEUE', 'INVALID_PLAYER_STATE', 'VOICE_CHANNEL_MISMATCH', 'VOICE_CHANNEL_REQUIRED', 'VOICE_CHANNEL_UNAVAILABLE', 'VOICE_CHANNEL_NOT_JOINABLE', 'VOICE_CHANNEL_MOVE_FAILED'].includes(error.code)) return 409
    return 400
  }
  return 500
}

function initApi(client: ClientType): Server {
  const config = getDashboardConfig()
  const guildId = process.env.GUILD_ID
  const defaultTextChannelId = process.env.DEFAULT_TEXT_CHANNEL
  const playbackIdentity = process.env.ADMIN_USER_ID
  if (!guildId || !defaultTextChannelId || !playbackIdentity) {
    throw new Error('GUILD_ID, DEFAULT_TEXT_CHANNEL, and ADMIN_USER_ID are required for the HTTP API')
  }

  const controller = client.playerController
  const historyDataset = `${ENV.INFLUX_ORG}/${ENV.INFLUX_BUCKET}/song_play`
  const historySigner = new HistorySigner(process.env.HISTORY_ID_SECRET || config.sessionSecret)
  const historyRead = createHistoryRead(guildId)
  const history = new HistoryRecall(historyDataset, historySigner, historyRead)
  const curation = new HistoryCuration(historyDataset, historySigner, historyRead)
  const enqueues = new EnqueueOperations(controller.getQueueVersion().instanceId)
  const app = express()
  app.set('trust proxy', 1)
  app.use((request: ApiRequest, response, next) => {
    const id = crypto.randomUUID()
    requestIds.set(request, id)
    response.setHeader('X-Request-Id', id)
    const origin = request.get('origin')
    if (config.devOrigin && origin === config.devOrigin) {
      response.setHeader('Access-Control-Allow-Origin', config.devOrigin)
      response.setHeader('Access-Control-Allow-Credentials', 'true')
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, PATCH, OPTIONS')
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Request-Id')
      response.setHeader('Vary', 'Origin')
    }
    if (request.method === 'OPTIONS') {
      response.sendStatus(originIsAllowed(origin, config) && origin === config.devOrigin ? 204 : 403)
      return
    }
    next()
  })
  app.use(express.json({ limit: '32kb' }))
  app.use('/static', express.static(path.resolve('public')))

  const protectedRoute = (mutation: boolean, handler: (request: ApiRequest, response: Response, user: Awaited<ReturnType<typeof getAuthorizedDashboardActor>>['user'], member: GuildMember) => Promise<unknown>) =>
    async (request: ApiRequest, response: Response) => {
      const id = getRequestId(request)
      const timing = startRequestTiming(request, response, id)
      try {
        if (mutation) assertMutationOrigin(request, config)
        const { user, member } = await getAuthorizedDashboardActor(request, client, guildId, config)
        timing.authComplete()
        await handler(request, response, user, member)
      } catch (error) {
        timing.authComplete()
        if (statusFor(error) === 500) logger.error('Dashboard API request failed', error, { requestId: id })
        const code = error instanceof DashboardAuthError || error instanceof PlayerControllerError || error instanceof HistoryError
          ? error.code
          : error instanceof HistoryUnavailableError
            ? 'HISTORY_UNAVAILABLE'
            : 'INTERNAL_ERROR'
        const message = statusFor(error) === 500 ? 'Unexpected server error.' : error instanceof Error ? error.message : 'Unexpected server error.'
        if (statusFor(error) === 429) response.setHeader('Retry-After', '60')
        respondError(response, statusFor(error), code, message, id)
      }
    }

  app.get('/healthz', (_request, response) => response.json({ status: 'ok', contractVersion: DASHBOARD_CONTRACT_VERSION }))
  app.get('/auth/discord', (_request, response) => {
    if (!config.oauthConfigured) {
      respondError(
        response,
        503,
        'OAUTH_NOT_CONFIGURED',
        'Set DISCORD_OAUTH_CLIENT_ID and DISCORD_OAUTH_CLIENT_SECRET in .env.dev to enable Discord login.',
        crypto.randomUUID()
      )
      return
    }
    const state = createOauthState(response, config)
    const url = new URL('https://discord.com/api/oauth2/authorize')
    url.search = new URLSearchParams({ client_id: config.oauthClientId, redirect_uri: config.oauthRedirectUri, response_type: 'code', scope: 'identify', state }).toString()
    response.redirect(url.toString())
  })
  app.get('/auth/discord/callback', async (request: ApiRequest, response) => {
    const id = getRequestId(request)
    try {
      const code = typeof request.query.code === 'string' ? request.query.code : undefined
      const state = typeof request.query.state === 'string' ? request.query.state : undefined
      if (!code || !consumeOauthState(request, response, state, config)) throw new DashboardAuthError('UNAUTHENTICATED', 'Discord login state is invalid or expired.')
      const identity = await exchangeDiscordCode(code, config)
      if (!getDashboardRole(identity.id, config.permissions)) throw new DashboardAuthError('FORBIDDEN', 'Your Discord account is not allowed to use this dashboard.')
      await getGuildMemberForUser(identity.id, client, guildId)
      createSession(response, identity.id, config)
      logger.info('Dashboard login succeeded', { userId: identity.id, requestId: id })
      response.redirect(config.publicUrl.toString())
    } catch (error) {
      logger.warn('Dashboard login rejected', { requestId: id, code: error instanceof DashboardAuthError ? error.code : 'INTERNAL_ERROR' })
      respondError(response, statusFor(error), error instanceof DashboardAuthError ? error.code : 'INTERNAL_ERROR', error instanceof Error ? error.message : 'Login failed.', id)
    }
  })
  app.post('/auth/logout', async (request: ApiRequest, response) => {
    const id = getRequestId(request)
    try {
      assertMutationOrigin(request, config)
      clearSession(response, config)
      response.status(204).end()
    } catch (error) {
      respondError(response, statusFor(error), error instanceof DashboardAuthError ? error.code : 'FORBIDDEN', error instanceof Error ? error.message : 'Logout failed.', id)
    }
  })

  app.get('/api/v1/me', protectedRoute(false, async (_request, response, user) => response.json({ user, contractVersion: DASHBOARD_CONTRACT_VERSION })))
  app.get('/api/v1/state', protectedRoute(false, async (_request, response, user) => response.json({ state: controller.getState(user.role) })))
  app.get('/api/v1/voice-channels', protectedRoute(false, async (_request, response, _user, member) => {
    response.json({ channels: await listDashboardVoiceChannels(member) })
  }))
  app.use('/api/v1/history', (_request, response, next) => { response.setHeader('Cache-Control', 'private, no-store'); next() })
  app.use('/api/v1/queue/enqueues', (_request, response, next) => { response.setHeader('Cache-Control', 'private, no-store'); next() })
  app.get('/api/v1/queue/enqueues/:operationId', protectedRoute(false, async (request, response, user) => {
    const receipt = enqueues.get(`${guildId}:${user.id}`, request.params.operationId, typeof request.query.instanceId === 'string' ? request.query.instanceId : '')
    response.status(receipt.status === 'resolving' ? 202 : 200).json(receipt)
  }))
  app.post('/api/v1/queue/enqueues', protectedRoute(true, async (request, response, user) => {
    if (!canControlPlayer(user.role)) throw new DashboardAuthError('FORBIDDEN', 'DJ permission is required.')
    const voiceChannelId = parseVoiceChannelId(request.body)
    const prepareActor = async () => {
      const { user: currentUser, member } = await getAuthorizedDashboardActor(request, client, guildId, config)
      if (!canControlPlayer(currentUser.role)) throw new DashboardAuthError('FORBIDDEN', 'DJ permission is required.')
      const textChannel = await member.guild.channels.fetch(defaultTextChannelId) as BaseGuildTextChannel | null
      if (!textChannel) throw new HistoryError('TEXT_CHANNEL_NOT_FOUND', 'The configured text channel is unavailable.', 409)
      const actor = { member, textChannel, voiceChannel: await resolveDashboardVoiceChannel(member, voiceChannelId, controller.getQueue()), channelOverride: Boolean(voiceChannelId) }
      controller.validateHistoryActor(actor)
      return actor
    }
    const receipt = enqueues.register(`${guildId}:${user.id}`, request.body, {
      validatePlayId: (id) => { assertHistoryScope(guildId); return history.reference(id) },
      readPlay: (id) => history.resolvePlay(id),
      resolve: (recording) => controller.resolveExactTrack(recording), prepareActor,
      commit: (body, voiceChannelId, tracks, committed) => controller.commitHistoryEnqueue(body, voiceChannelId, tracks, prepareActor, committed),
    })
    response.status(receipt.status === 'resolving' ? 202 : 200).json(receipt)
  }))
  app.post('/api/v1/player/actions', protectedRoute(true, async (request, response, user) => {
    if (!canControlPlayer(user.role)) throw new DashboardAuthError('FORBIDDEN', 'DJ permission is required.')
    await controller.performAction(parsePlayerAction(request.body))
    logger.info('Dashboard player action', { userId: user.id, requestId: getRequestId(request), action: String(asRecord(request.body)?.type) })
    response.json({ state: controller.getState(user.role) })
  }))
  app.get('/api/v1/search', protectedRoute(false, async (request, response) => {
    const query = typeof request.query.q === 'string' ? request.query.q.trim() : ''
    if (!query || query.length > 200) throw new PlayerControllerError('INVALID_SEARCH_QUERY', 'q must be between 1 and 200 characters.')
    const source = request.query.source === 'ytmsearch' ? 'ytmsearch' : request.query.source === 'scsearch' ? 'scsearch' : 'ytsearch'
    const result = await controller.search(query, source)
    response.json({ results: result.tracks.slice(0, 25).map(({ info }) => {
      const song = { title: info.title, artist: info.author, durationMs: info.length, uri: info.uri, artworkUrl: info.artworkUrl, source: info.sourceName }
      const identity = playableIdentity(song).track
      return { ...song, ...(identity.identityKind !== 'unresolved' ? { trackId: identity.trackId } : {}) }
    }) })
  }))
  app.use('/api/v1/discovery', (_request, response, next) => {
    response.setHeader('Cache-Control', 'private, no-store')
    next()
  })
  const listeners = (member: GuildMember) => [...(member.voice.channel?.members.values() || [])]
    .filter(person => !person.user.bot).map(person => ({ id: person.id, username: person.displayName }))
  const getDiscoveryPlays = () => {
    assertHistoryScope(guildId)
    return curation.discoveryPlays()
  }
  const discoveryQueue = (role: Parameters<typeof controller.getState>[0]) => {
    const state = controller.getState(role)
    const blocked = [state.currentTrack, ...state.queueItems].flatMap(track => track?.uri ? [track.uri] : [])
    return { seed: state.currentTrack, activeRoomId: state.voiceChannel?.id, blocked }
  }
  app.get('/api/v1/discovery/related', protectedRoute(false, async (request, response, user, member) => {
    const seed = readDiscoverySeed(request.query)
    const { blocked } = discoveryQueue(user.role)
    const [recorded, catalog] = await Promise.allSettled([
      Promise.resolve().then(getDiscoveryPlays),
      seed.artist ? controller.search(`"${seed.artist}" songs`, 'ytmsearch') : Promise.resolve(null),
    ])
    const tracks = catalog.status === 'fulfilled' ? catalog.value?.tracks.slice(0, 25).map(({ info }) => ({
      title: info.title, artist: info.author, durationMs: info.length, uri: info.uri, artworkUrl: info.artworkUrl, source: info.sourceName,
    })) || [] : []
    response.json({
      items: relatedSongs(recorded.status === 'fulfilled' ? recorded.value : [], tracks, seed, listeners(member), blocked),
      catalogUnavailable: catalog.status === 'rejected' || catalog.value?.loadType === 'error',
      historyUnavailable: recorded.status === 'rejected',
    })
  }))
  app.get('/api/v1/discovery/room', protectedRoute(false, async (request, response, user, member) => {
    const voice = member.voice.channel
    const audience = listeners(member)
    const previous = typeof request.query.previous === 'string'
      ? request.query.previous.split(',').filter(id => /^t1_[A-Za-z0-9_-]{43}$/.test(id)).slice(0, 3) : []
    const { seed, activeRoomId, blocked } = discoveryQueue(user.role)
    const picks = await getDiscoveryPlays()
    response.json({
      room: voice ? { id: voice.id, name: voice.name } : null,
      items: pickRoomSongs(picks, audience, voice?.id, voice?.id === activeRoomId ? seed : null, blocked, previous, Date.now()),
    })
  }))
  app.post('/api/v1/queue/items', protectedRoute(true, async (request, response, user, member) => {
    if (!canControlPlayer(user.role)) throw new DashboardAuthError('FORBIDDEN', 'DJ permission is required.')
    const body = asRecord(request.body)
    if (!body || typeof body.query !== 'string' || !body.query.trim() || body.query.length > 500) throw new PlayerControllerError('INVALID_QUEUE_ITEM', 'query must be between 1 and 500 characters.')
    const guild = client.guilds.cache.get(guildId)
    const textChannel = guild
      ? ((await guild.channels.fetch(defaultTextChannelId)) as BaseGuildTextChannel | null)
      : null
    if (!textChannel) throw new PlayerControllerError('TEXT_CHANNEL_NOT_FOUND', 'The configured text channel is unavailable.')
    const voiceChannelId = parseVoiceChannelId(body)
    await controller.enqueueQuery({ member, textChannel, voiceChannel: await resolveDashboardVoiceChannel(member, voiceChannelId, controller.getQueue()), channelOverride: Boolean(voiceChannelId) }, body.query)
    logger.info('Dashboard queue item added', { userId: user.id, requestId: getRequestId(request) })
    response.status(201).json({ state: controller.getState(user.role) })
  }))
  app.post('/api/v1/history/queue', protectedRoute(true, async (request, response, user, member) => {
    if (!canControlPlayer(user.role)) throw new DashboardAuthError('FORBIDDEN', 'DJ permission is required.')
    const body = asRecord(request.body)
    const queries = body?.queries
    if (!Array.isArray(queries) || !queries.length || queries.length > 25 || !queries.every((query) => typeof query === 'string' && query.trim() && query.length <= 500)) {
      throw new PlayerControllerError('INVALID_QUEUE_ITEM', 'queries must contain between 1 and 25 non-empty track references.')
    }
    const guild = client.guilds.cache.get(guildId)
    const textChannel = guild
      ? ((await guild.channels.fetch(defaultTextChannelId)) as BaseGuildTextChannel | null)
      : null
    if (!textChannel) throw new PlayerControllerError('TEXT_CHANNEL_NOT_FOUND', 'The configured text channel is unavailable.')
    const voiceChannelId = parseVoiceChannelId(body)
    await controller.enqueueQueries({ member, textChannel, voiceChannel: await resolveDashboardVoiceChannel(member, voiceChannelId, controller.getQueue()), channelOverride: Boolean(voiceChannelId) }, queries.map((query) => query.trim()))
    logger.info('Dashboard history queue batch added', { userId: user.id, count: queries.length, requestId: getRequestId(request) })
    response.status(201).json({ state: controller.getState(user.role) })
  }))
  app.delete('/api/v1/queue/items/:queueItemId', protectedRoute(true, async (request, response, user) => {
    if (!canControlPlayer(user.role)) throw new DashboardAuthError('FORBIDDEN', 'DJ permission is required.')
    await controller.removeQueueItem(request.params.queueItemId)
    response.json({ state: controller.getState(user.role) })
  }))
  app.patch('/api/v1/queue', protectedRoute(true, async (request, response, user) => {
    if (!canControlPlayer(user.role)) throw new DashboardAuthError('FORBIDDEN', 'DJ permission is required.')
    await controller.patchQueue(parseQueuePatch(request.body))
    response.json({ state: controller.getState(user.role) })
  }))
  app.get('/api/v1/history', protectedRoute(false, async (request, response) => {
    assertHistoryScope(guildId)
    const range = typeof request.query.range === 'string' ? request.query.range : 'monthly'
    if (!['24h', 'weekly', 'monthly', 'yearly'].includes(range)) throw new PlayerControllerError('INVALID_HISTORY_RANGE', 'Invalid history range.')
    const parsedLimit = Number(request.query.limit || 25)
    const limit = Number.isInteger(parsedLimit) ? Math.max(1, Math.min(parsedLimit, 100)) : 25
    const history = await getSongsPlayedStrict(range, limit)
    response.json({ items: history.map((item) => ({ playedAt: item._time, title: item.songTitle, uri: item.songUrl, artworkUrl: item.songThumbnail, requester: { id: item.requestedById, username: item.requestedByUsername, avatarUrl: item.requestedByAvatar }, source: item.source })) })
  }))
  const sendHistorySearch = async (request: ApiRequest, response: Response, owner: string, kind = 'plays') => {
    if (response.destroyed) return
    assertHistoryScope(guildId)
    const abort = new AbortController()
    const onClose = () => abort.abort()
    response.once('close', onClose)
    try {
      const result = await history.search(owner, request.query, kind, abort.signal)
      if (!abort.signal.aborted) response.json(result)
    } catch (error) {
      if (!abort.signal.aborted) throw error
    } finally {
      response.off('close', onClose)
    }
  }
  app.get('/api/v1/history/recent', protectedRoute(false, async (_request, response) => {
    assertHistoryScope(guildId)
    const { items } = await getHistoryPageStrict({ range: 'weekly', limit: 5 })
    response.json({ items })
  }))
  app.get('/api/v1/history/plays', protectedRoute(false, async (request, response, user) => {
    await sendHistorySearch(request, response, user.id)
  }))
  app.get('/api/v1/history/curation', protectedRoute(false, async (request, response, user, member) => {
    assertHistoryScope(guildId)
    const mode = typeof request.query.mode === 'string' ? request.query.mode : 'people'
    const timezone = typeof request.query.timezone === 'string' ? request.query.timezone : 'America/Toronto'
    const selectedId = parseVoiceChannelId(request.query)
    const state = controller.getState(user.role)
    const channel = selectedId ? await resolveDashboardVoiceChannel(member, selectedId, controller.getQueue()) : member.voice.channel || controller.getQueue()?.voiceChannel
    const members = channel ? [...channel.members.values()].filter(person => !person.user.bot).map(person => ({ id: person.id, username: person.displayName })) : []
    const queuedUris = [state.currentTrack, ...state.queueItems].flatMap(track => track?.uri ? [track.uri] : [])
    response.setHeader('Cache-Control', 'private, no-store')
    response.json(await curation.curation(mode as CurationMode, timezone, members, queuedUris))
  }))
  app.get('/api/v1/history/requesters/:id/summary', protectedRoute(false, async (request, response) => {
    assertHistoryScope(guildId)
    response.setHeader('Cache-Control', 'private, no-store')
    response.json(await curation.requesterSummary(request.params.id, typeof request.query.timezone === 'string' ? request.query.timezone : 'America/Toronto'))
  }))
  app.get('/api/v1/history/tracks/:trackId/summary', protectedRoute(false, async (request, response) => {
    assertHistoryScope(guildId)
    response.setHeader('Cache-Control', 'private, no-store')
    response.json(await curation.trackSummary(request.params.trackId, typeof request.query.timezone === 'string' ? request.query.timezone : 'America/Toronto'))
  }))
  app.get('/api/v1/history/artists/summary', protectedRoute(false, async (request, response) => {
    assertHistoryScope(guildId)
    const name = typeof request.query.name === 'string' ? request.query.name : ''
    response.setHeader('Cache-Control', 'private, no-store')
    response.json(await curation.artistSummary(name, typeof request.query.timezone === 'string' ? request.query.timezone : 'America/Toronto'))
  }))
  app.get('/api/v1/history/requesters', protectedRoute(false, async (request, response, user) => {
    await sendHistorySearch(request, response, user.id, 'requesters')
  }))
  app.get('/api/v1/history/insights', protectedRoute(false, async (request, response) => {
    assertHistoryScope(guildId)
    const range = typeof request.query.range === 'string' ? request.query.range : 'monthly'
    if (!['24h', 'weekly', 'monthly', 'yearly'].includes(range)) throw new PlayerControllerError('INVALID_HISTORY_RANGE', 'Invalid history range.')
    const timezone = typeof request.query.timezone === 'string' ? request.query.timezone : 'America/Toronto'
    try { new Intl.DateTimeFormat('en-CA', { timeZone: timezone }) } catch { throw new PlayerControllerError('INVALID_TIMEZONE', 'timezone must be a valid IANA timezone.') }
    const insights = await getHistoryInsightsStrict(range as HistoryRange, timezone)
    response.setHeader('Cache-Control', 'private, no-store')
    response.json(insights)
  }))
  app.get('/api/v1/history/room-picks', protectedRoute(false, async (request, response, user) => {
    assertHistoryScope(guildId)
    const range = typeof request.query.range === 'string' ? request.query.range : 'monthly'
    if (!['24h', 'weekly', 'monthly', 'yearly'].includes(range)) throw new PlayerControllerError('INVALID_HISTORY_RANGE', 'Invalid history range.')
    const timezone = typeof request.query.timezone === 'string' ? request.query.timezone : 'America/Toronto'
    try { new Intl.DateTimeFormat('en-CA', { timeZone: timezone }) } catch { throw new PlayerControllerError('INVALID_TIMEZONE', 'timezone must be a valid IANA timezone.') }
    const members = controller.getState(user.role).voiceMembers
    if (!members.length) return response.json({ timezone, range, isTruncated: false, items: [] })
    const picks = await getHistoryRoomPicksStrict(range as HistoryRange, members)
    response.setHeader('Cache-Control', 'private, no-store')
    response.json({ timezone, range, ...picks })
  }))
  app.get('/api/v1/history/plays/:playId/context', protectedRoute(false, async (request, response, user) => {
    assertHistoryScope(guildId)
    response.json(await history.context(user.id, request.params.playId, request.query))
  }))

  const playFromRequest = async (request: ApiRequest, response: Response) => {
    const query = typeof request.params.query === 'string' ? request.params.query : typeof request.query.query === 'string' ? request.query.query : undefined
    const userId = typeof request.params.userId === 'string' ? request.params.userId : typeof request.query.userId === 'string' ? request.query.userId : playbackIdentity
    if (!query?.trim()) return response.status(400).send('A song query is required.')
    try {
      const guild = client.guilds.cache.get(guildId)
      if (!guild) return response.status(400).json({ message: 'Guild not found.' })
      const channel = (await guild.channels.fetch(defaultTextChannelId)) as BaseGuildTextChannel | null
      const member = await guild.members.fetch(userId)
      if (!channel || !member.voice.channel) return response.status(400).json({ message: 'User is not in a voice channel.' })
      await controller.enqueueQuery({ member, textChannel: channel }, query)
      response.type('html').send('<script>window.close();</script><p>Song queued. You can close this tab.</p>')
    } catch (error) {
      logger.error('Legacy playback request failed', error, { requestId: getRequestId(request) })
      response.status(400).send('Error joining your channel.')
    }
  }
  app.get('/play', playFromRequest)
  app.get('/play/:query/:userId?', playFromRequest)

  const server = app.listen(process.env.WEBSERVER_PORT || 8080, () => logger.info('HTTP API listening', { port: process.env.WEBSERVER_PORT || 8080 }))
  attachDashboardWebSocket(server, client, controller, guildId, config)
  return server
}

export default initApi
