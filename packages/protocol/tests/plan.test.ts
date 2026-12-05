import { describe, expect, it } from 'vitest'
import {
    ProtocolError,
    decodeEdgeToCliMessage,
    decodeMeteringClaims,
    decodePlanLimits,
    decodeUsageSnapshot,
    encodeMessage,
    encodeUsageSnapshot,
    isPlanName,
    isUtcDay,
    msUntilUtcMidnight,
    utcDay,
    utcMonth,
    type PlanLimitsClaims,
    type UsageSnapshot,
} from '../src/index.js'

/** The Free limits as the control plane signs them (docs/business/phase8_design.md 3.3). */
const FREE: PlanLimitsClaims = {
    requestsPerDay: 2000,
    bytesPerDay: 200_000_000,
    inflightMsPerDay: 1_200_000,
    tunnelsOnline: 1,
    responseMs: 300_000,
    idleMs: 86_400_000,
    warningPage: true,
}

describe('plan claims', () => {
    it('knows the three plans of an account and nothing else', () => {
        expect(['free', 'pro', 'team'].every(isPlanName)).toBe(true)
        expect(isPlanName('private')).toBe(false)
        expect(isPlanName('Free')).toBe(false)
        expect(isPlanName(undefined)).toBe(false)
    })

    it('decodes the limits of a connect token', () => {
        expect(decodePlanLimits({ ...FREE })).toEqual(FREE)
        // Keys the control plane adds later are left out, not refused
        expect(decodePlanLimits({ ...FREE, somethingNew: 1 })).toEqual(FREE)
    })

    it.each([
        ['no object', 'free'],
        ['a list', [1, 2]],
        ['null', null],
        ['a missing limit', { ...FREE, tunnelsOnline: undefined }],
        ['a negative limit', { ...FREE, requestsPerDay: -1 }],
        ['a fraction', { ...FREE, bytesPerDay: 1.5 }],
        ['a number as text', { ...FREE, responseMs: '300000' }],
        ['a number beyond 2^53', { ...FREE, bytesPerDay: 2 ** 60 }],
        ['no warning page flag', { ...FREE, warningPage: undefined }],
        ['a warning page flag as number', { ...FREE, warningPage: 1 }],
    ])('refuses limits with %s', (_, value) => {
        expect(decodePlanLimits(value)).toBeNull()
    })
})

describe('usage snapshot', () => {
    const snapshot: UsageSnapshot = {
        plan: 'free',
        day: '2026-11-26',
        requests: [12, 2000],
        bytes: [1_200_000, 200_000_000],
        inflightMs: [60_000, 1_200_000],
        tunnels: [1, 1],
    }

    it('round-trips through the header', () => {
        expect(decodeUsageSnapshot(encodeUsageSnapshot(snapshot))).toEqual(snapshot)
    })

    it('reads the example of the design', () => {
        expect(
            decodeUsageSnapshot(
                '{"plan":"free","day":"2026-11-26","requests":[12,2000],"bytes":[1200000,200000000],"inflightMs":[60000,1200000],"tunnels":[1,1]}'
            )
        ).toEqual(snapshot)
    })

    it.each([
        ['no header', null],
        ['no JSON', 'free plan'],
        ['an unknown plan', encodeUsageSnapshot({ ...snapshot, plan: 'gold' as 'free' })],
        ['a day that does not exist', encodeUsageSnapshot({ ...snapshot, day: '2026-02-30' })],
        ['a pair with one number', JSON.stringify({ ...snapshot, requests: [12] })],
        ['a negative count', JSON.stringify({ ...snapshot, bytes: [-1, 5] })],
        ['an oversized header', JSON.stringify({ ...snapshot, padding: 'x'.repeat(2000) })],
    ])('is null for %s', (_, text) => {
        expect(decodeUsageSnapshot(text)).toBeNull()
    })
})

describe('UTC day', () => {
    it('names the day in UTC whatever the time of day', () => {
        expect(utcDay(Date.UTC(2026, 10, 26, 0, 0, 0))).toBe('2026-11-26')
        expect(utcDay(Date.UTC(2026, 10, 26, 23, 59, 59, 999))).toBe('2026-11-26')
        expect(utcDay(Date.UTC(2026, 10, 27))).toBe('2026-11-27')
    })

    it('counts the milliseconds to the next midnight, at least one', () => {
        expect(msUntilUtcMidnight(Date.UTC(2026, 10, 26, 23, 59, 59))).toBe(1000)
        expect(msUntilUtcMidnight(Date.UTC(2026, 10, 26))).toBe(86_400_000)
        expect(msUntilUtcMidnight(Date.UTC(2026, 11, 31, 12))).toBe(43_200_000)
    })

    it('checks the format and the calendar', () => {
        expect(isUtcDay('2026-11-26')).toBe(true)
        expect(isUtcDay('2028-02-29')).toBe(true)
        expect(isUtcDay('2026-02-29')).toBe(false)
        expect(isUtcDay('26-11-2026')).toBe(false)
        expect(isUtcDay(20261126)).toBe(false)
    })
})

describe('limit_reached frame', () => {
    it('round-trips', () => {
        const frame = { type: 'limit_reached', meter: 'bytes', resetsInMs: 3_600_000 } as const

        expect(decodeEdgeToCliMessage(encodeMessage(frame))).toEqual(frame)
    })

    it('refuses an unknown meter and a missing reset time', () => {
        expect(() => decodeEdgeToCliMessage('{"type":"limit_reached","meter":"tunnels","resetsInMs":1}')).toThrow(
            ProtocolError
        )
        expect(() => decodeEdgeToCliMessage('{"type":"limit_reached","meter":"requests"}')).toThrow(ProtocolError)
    })
})

describe('metered usage (phase 9)', () => {
    const met = { v: 3, on: true, cur: 'eur', capMinor: 1000, price: { requests: [5, 10_000], bytes: [5, 1e9] } }

    it('decodes the met claim: absent is off at version 0, off needs nothing else, on needs all of it', () => {
        expect(decodeMeteringClaims(undefined)).toEqual({ v: 0, on: false })
        expect(decodeMeteringClaims({ v: 7, on: false, cur: 'nonsense' })).toEqual({ v: 7, on: false })
        expect(decodeMeteringClaims(met)).toEqual(met)
        // a signup credit as the cap: only true is carried, and a claim without it stays as it was
        expect(decodeMeteringClaims({ ...met, credit: true })).toEqual({ ...met, credit: true })
        expect(decodeMeteringClaims({ ...met, credit: 'yes' })).toEqual(met)
        for (const bad of [
            null,
            'on',
            { on: true },
            { v: 1.5, on: false },
            { ...met, cur: 'EUR' },
            { ...met, capMinor: 0 },
            { ...met, price: { requests: [5, 10_000] } },
            { ...met, price: { requests: [-1, 10_000], bytes: [5, 1e9] } },
            { ...met, price: { requests: [5, 0], bytes: [5, 1e9] } },
        ]) {
            expect(decodeMeteringClaims(bad)).toBeNull()
        }
    })

    it("carries the month's metered usage in the usage header, and drops only a malformed metered part", () => {
        const day = {
            plan: 'pro',
            day: '2026-11-26',
            requests: [1, 30_000],
            bytes: [2, 2_000_000_000],
            inflightMs: [3, 18_000_000],
            tunnels: [1, 3],
        } as const
        const metered = { month: '2026-11', currency: 'eur', costMinor: 234, capMinor: 1000, capped: false }
        const snapshot = {
            ...day,
            requests: [1, 30_000],
            bytes: [2, 2_000_000_000],
            inflightMs: [3, 18_000_000],
            tunnels: [1, 3],
            metered,
        } as Parameters<typeof encodeUsageSnapshot>[0]
        expect(decodeUsageSnapshot(encodeUsageSnapshot(snapshot))).toEqual(snapshot)
        const broken = decodeUsageSnapshot(JSON.stringify({ ...day, metered: { ...metered, month: '2026-13' } }))
        expect(broken).not.toBeNull()
        expect(broken?.metered).toBeUndefined()
        expect(utcMonth(Date.UTC(2026, 10, 30, 23, 59))).toBe('2026-11')
    })

    it('has a limit_reached frame for the cap and a metered_usage frame', () => {
        const cap = { type: 'limit_reached', meter: 'cap', resetsInMs: 1000 } as const
        expect(decodeEdgeToCliMessage(encodeMessage(cap))).toEqual(cap)
        const usage = {
            type: 'metered_usage',
            month: '2026-11',
            currency: 'usd',
            costMinor: 12,
            capMinor: 1200,
            capped: false,
        } as const
        expect(decodeEdgeToCliMessage(encodeMessage(usage))).toEqual(usage)
        expect(() => decodeEdgeToCliMessage('{"type":"metered_usage","month":"2026-11","currency":"usd"}')).toThrow(
            ProtocolError
        )
    })
})
