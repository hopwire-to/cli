/**
 * Plans and daily limits as the edge and the CLI see them. The control plane signs the plan and its limits into
 * every connect token (claims `plan` and `lim`); the edge enforces them per organisation and UTC day and reports
 * what was counted. Only numbers are counted: no path, header, body or address.
 */

/** The plans of an account. Private mode needs no account and has no plan. */
export const PLAN_NAMES = ['free', 'pro', 'team'] as const
export type PlanName = (typeof PLAN_NAMES)[number]

/** What the edge counts per organisation and UTC day. */
export const USAGE_METERS = ['requests', 'bytes', 'inflight'] as const
export type UsageMeter = (typeof USAGE_METERS)[number]

/** The limits of a plan, as the claim `lim` of a connect token carries them. */
export interface PlanLimitsClaims {
    /** Requests a day the edge serves before it answers 429 (for Pro and Team the hard stop, not the published number) */
    requestsPerDay: number
    /** Request and response body bytes a day, both directions, WebSocket payloads included */
    bytesPerDay: number
    /**
     * Milliseconds requests and WebSockets may be open, summed over a day. No limit any more (spec decision 160): the
     * control plane signs a number nobody reaches, for an edge that still enforces it
     */
    inflightMsPerDay: number
    /** CLI connections of the organisation at the edge at once */
    tunnelsOnline: number
    /** Longest single response in milliseconds */
    responseMs: number
    /** A tunnel without a request for this long is closed; 0 for never */
    idleMs: number
    /** Browser navigations get the warning page first */
    warningPage: boolean
}

/** The keys of `lim`, in the order the control plane signs them. */
const LIMIT_NUMBERS = [
    'requestsPerDay',
    'bytesPerDay',
    'inflightMsPerDay',
    'tunnelsOnline',
    'responseMs',
    'idleMs',
] as const

export function isPlanName(value: unknown): value is PlanName {
    return typeof value === 'string' && (PLAN_NAMES as readonly string[]).includes(value)
}

/** A non-negative whole number that JSON carries exactly. */
function isCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** The claim `lim` of a connect token, null unless every limit is there with a valid value. */
export function decodePlanLimits(value: unknown): PlanLimitsClaims | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return null
    }
    const record = value as Record<string, unknown>
    for (const key of LIMIT_NUMBERS) {
        if (!isCount(record[key])) {
            return null
        }
    }
    if (typeof record.warningPage !== 'boolean') {
        return null
    }
    return {
        requestsPerDay: record.requestsPerDay as number,
        bytesPerDay: record.bytesPerDay as number,
        inflightMsPerDay: record.inflightMsPerDay as number,
        tunnelsOnline: record.tunnelsOnline as number,
        responseMs: record.responseMs as number,
        idleMs: record.idleMs as number,
        warningPage: record.warningPage,
    }
}

/**
 * The meters that can be billed beyond the daily limit when the owner switches metered usage on (spec phase 9,
 * decision 82): requests and data. In-flight time is counted only.
 */
export const METERED_METERS = ['requests', 'bytes'] as const
export type MeteredMeter = (typeof METERED_METERS)[number]

/** A price of a metered meter: minor units of the currency (cents) per unit, and the unit size in base units. */
export type MeteredPrice = [minorPerUnit: number, unitSize: number]

/**
 * The claim `met` of a connect token: whether the organisation's metered usage is on, its monthly cap and its
 * locked prices. `v` orders the claims of one organisation: the edge keeps the highest it has seen. With `on`
 * false nothing else counts. A token without `met` counts as METERING_OFF.
 */
export type MeteringClaims =
    | { v: number; on: false }
    | {
          v: number
          on: true
          /** ISO 4217, lower case (eur, usd) */
          cur: string
          /** The monthly cap in minor units */
          capMinor: number
          price: Record<MeteredMeter, MeteredPrice>
          /** The cap is what is left of a signup credit: nothing is billed, and no owner can raise it */
          credit?: true
      }

export const METERING_OFF: MeteringClaims = { v: 0, on: false }

function isPrice(value: unknown): value is MeteredPrice {
    return Array.isArray(value) && value.length === 2 && isCount(value[0]) && isCount(value[1]) && value[1] > 0
}

/** The claim `met` of a connect token; METERING_OFF when it is absent, null when it is malformed. */
export function decodeMeteringClaims(value: unknown): MeteringClaims | null {
    if (value === undefined) {
        return METERING_OFF
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return null
    }
    const record = value as Record<string, unknown>
    if (!isCount(record.v) || typeof record.on !== 'boolean') {
        return null
    }
    if (!record.on) {
        return { v: record.v, on: false }
    }
    const price = record.price as Record<string, unknown> | null | undefined
    if (
        typeof record.cur !== 'string' ||
        !/^[a-z]{3}$/.test(record.cur) ||
        !isCount(record.capMinor) ||
        record.capMinor === 0 ||
        typeof price !== 'object' ||
        price === null ||
        !isPrice(price.requests) ||
        !isPrice(price.bytes)
    ) {
        return null
    }
    return {
        v: record.v,
        on: true,
        cur: record.cur,
        capMinor: record.capMinor,
        price: { requests: [price.requests[0], price.requests[1]], bytes: [price.bytes[0], price.bytes[1]] },
        ...(record.credit === true ? { credit: true as const } : {}),
    }
}

/**
 * The metered usage of an organisation in a UTC month, as the edge counts it: the cost of what it granted beyond
 * the daily limits (rounded up to a minor unit, so it is never below what is billed), the cap, and whether the cap
 * is reached.
 */
export interface MeteredSnapshot {
    /** The UTC month, YYYY-MM */
    month: string
    currency: string
    costMinor: number
    capMinor: number
    capped: boolean
    /** The cap is what is left of a signup credit, not a cap the owner set; absent otherwise */
    credit?: true
}

/** Used and limit of one meter. */
export type UsagePair = [used: number, limit: number]

/**
 * Today's numbers of an organisation, sent by the edge with the answer to a connect request (header
 * Hopwire-Usage). Counted usage is an upper bound: what a tunnel holds as allowance counts as used until it is
 * given back.
 */
export interface UsageSnapshot {
    plan: PlanName
    /** The UTC day, YYYY-MM-DD */
    day: string
    requests: UsagePair
    bytes: UsagePair
    inflightMs: UsagePair
    /** Tunnels online and how many the plan allows */
    tunnels: UsagePair
    /** This month's metered usage; only while the organisation has metered usage on */
    metered?: MeteredSnapshot
}

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/

/** The metered part of a usage snapshot or frame, null when it is malformed. */
export function decodeMeteredSnapshot(value: unknown): MeteredSnapshot | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return null
    }
    const record = value as Record<string, unknown>
    if (
        typeof record.month !== 'string' ||
        !MONTH_PATTERN.test(record.month) ||
        typeof record.currency !== 'string' ||
        !/^[a-z]{3}$/.test(record.currency) ||
        !isCount(record.costMinor) ||
        !isCount(record.capMinor) ||
        typeof record.capped !== 'boolean'
    ) {
        return null
    }
    return {
        month: record.month,
        currency: record.currency,
        costMinor: record.costMinor,
        capMinor: record.capMinor,
        capped: record.capped,
        ...(record.credit === true ? { credit: true as const } : {}),
    }
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** Whether a string is a UTC day as the edge writes it. */
export function isUtcDay(value: unknown): value is string {
    if (typeof value !== 'string' || !DAY_PATTERN.test(value)) {
        return false
    }
    const parsed = new Date(`${value}T00:00:00Z`)
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function isPair(value: unknown): value is UsagePair {
    return Array.isArray(value) && value.length === 2 && isCount(value[0]) && isCount(value[1])
}

/** The Hopwire-Usage header, null when it is missing or malformed. */
export function decodeUsageSnapshot(text: string | null | undefined): UsageSnapshot | null {
    if (typeof text !== 'string' || text.length > 1024) {
        return null
    }
    let value: unknown
    try {
        value = JSON.parse(text)
    } catch {
        return null
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return null
    }
    const record = value as Record<string, unknown>
    if (
        !isPlanName(record.plan) ||
        !isUtcDay(record.day) ||
        !isPair(record.requests) ||
        !isPair(record.bytes) ||
        !isPair(record.inflightMs) ||
        !isPair(record.tunnels)
    ) {
        return null
    }
    // A malformed metered part leaves the daily numbers intact
    const metered = record.metered === undefined ? null : decodeMeteredSnapshot(record.metered)
    return {
        plan: record.plan,
        day: record.day,
        requests: [record.requests[0], record.requests[1]],
        bytes: [record.bytes[0], record.bytes[1]],
        inflightMs: [record.inflightMs[0], record.inflightMs[1]],
        tunnels: [record.tunnels[0], record.tunnels[1]],
        ...(metered === null ? {} : { metered }),
    }
}

export function encodeUsageSnapshot(snapshot: UsageSnapshot): string {
    return JSON.stringify(snapshot)
}

/** The UTC day of a moment (epoch milliseconds), YYYY-MM-DD. */
export function utcDay(epochMs: number): string {
    return new Date(epochMs).toISOString().slice(0, 10)
}

/** The UTC month of a moment (epoch milliseconds), YYYY-MM. */
export function utcMonth(epochMs: number): string {
    return new Date(epochMs).toISOString().slice(0, 7)
}

/** Milliseconds from a moment until the next 00:00 UTC, at least 1. */
export function msUntilUtcMidnight(epochMs: number): number {
    const midnight = Date.UTC(
        new Date(epochMs).getUTCFullYear(),
        new Date(epochMs).getUTCMonth(),
        new Date(epochMs).getUTCDate() + 1
    )
    return Math.max(1, midnight - epochMs)
}
