import type { Cancellable, QueryApi } from '@influxdata/influxdb-client'

import ENV from '@constants/Env'
import { queryApi } from '@hooks/InfluxDb'

import { HistoryError, type StoredPlay } from './historyIdentity'
import type { HistoryRead, HistoryReadOptions } from './historyRecall'

export const assertHistoryScope = (guildId: string, env: Record<string, string | undefined> = process.env) => {
  if (!guildId || env.HISTORY_LEGACY_GUILD_ID !== guildId) throw new HistoryError('HISTORY_SCOPE_UNVERIFIED', 'Verify this history bucket belongs to the configured guild before enabling history.', 503)
}

/** Escape Flux string interpolation too: JSON escaping alone does not escape ${...}. */
export const fluxStringLiteral = (value: string) => JSON.stringify(value).replace(/\$\{/g, '\\${')

const requesterPredicate = ({ requesterIds, requesterUnknown, projection }: HistoryReadOptions) => {
  if (requesterIds?.length) {
    const ids = requesterIds.filter((id) => /^[0-9]{17,20}$/.test(id))
    if (!ids.length) return 'false'
    // Keep padded legacy IDs as candidates. Node applies its exact trim/ID rule.
    return `r.requestedById =~ /^[^0-9]*(${ids.join('|')})[^0-9]*$/`
  }
  if (requesterUnknown) return 'not exists r.requestedById or r.requestedById !~ /^[0-9]{17,20}$/'
  if (projection === 'requesters') return 'r.requestedById =~ /^[^0-9]*[0-9]{17,20}[^0-9]*$/'
  return undefined
}

export const createHistoryRead = (guildId: string, createApi: () => QueryApi = queryApi, bucket = ENV.INFLUX_BUCKET): HistoryRead =>
  (from, to, consume, options = {}) => new Promise((resolve, reject) => {
    let cancellable: Cancellable | undefined
    let settled = false
    let candidates = 0
    let bytes = 0
    const { signal, timeoutMs = 8000 } = options
    const abort = () => finish(new HistoryError('HISTORY_ABORTED', 'The history read was cancelled.', 499))
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (error) {
        cancellable?.cancel()
        reject(error instanceof HistoryError ? error : new HistoryError('HISTORY_UNAVAILABLE', 'History could not be loaded. Try again shortly.', 503))
      } else resolve()
    }
    const timer = setTimeout(() => finish(new HistoryError('HISTORY_TIMEOUT', 'History took too long. Narrow the search and retry.', 504)), timeoutMs)
    if (signal?.aborted) { abort(); return }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      assertHistoryScope(guildId)
      const predicate = requesterPredicate(options)
      const requesterProjection = options.projection === 'requesters'
      // A marker preserves points whose old fields lack a username and avatar.
      // Collapse every unrelated field value without changing the point's series key.
      const projectRequester = requesterProjection ? `
        |> map(fn: (r) => {
          profile = r._field == "requestedByUsername" or r._field == "requestedByAvatar"
          text = if profile and types.isType(v: r._value, type: "string") then string(v: r._value) else ""
          return {r with _field: if profile then r._field else "_historyPoint", _value: text}
        })` : ''
      // Pivot within the complete original tags so two points at the same time stay distinct.
      const query = `${requesterProjection ? 'import "types"\n' : ''}from(bucket: ${fluxStringLiteral(bucket || '')})
        |> range(start: time(v: ${fluxStringLiteral(from)}), stop: time(v: ${fluxStringLiteral(to)}))
        |> filter(fn: (r) => r._measurement == "song_play"${predicate ? ` and (${predicate})` : ''})
        |> filter(fn: (r) => not exists r.guildId or r.guildId == ${fluxStringLiteral(guildId)})${projectRequester}
        |> pivot(rowKey: ["_time"], columnKey: ["_field"], valueColumn: "_value")`
      createApi().queryRows(query, {
        useCancellable: (value) => { cancellable = value; if (settled) value.cancel() },
        next: (values, metadata) => {
          if (settled) return
          try {
            candidates += 1
            bytes += values.reduce((total, value) => total + Buffer.byteLength(value), 0)
            if (candidates > 50_000 || bytes > 64 * 1024 * 1024) throw new HistoryError('HISTORY_QUERY_TOO_BROAD', 'Narrow the history date range or requester.', 422)
            const object = metadata.toObject(values)
            const tags: Record<string, string> = {}
            for (const column of metadata.columns) {
              if (column.group && !['_start', '_stop', '_measurement', '_field', 'result', 'table'].includes(column.label)) tags[column.label] = String(object[column.label])
            }
            const row: StoredPlay = { time: object._time, tags, fields: object }
            consume(row)
          } catch (error) { finish(error) }
        },
        error: finish,
        complete: () => finish(),
      })
    } catch (error) { finish(error) }
  })
