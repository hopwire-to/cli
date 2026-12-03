import { describe, expect, it } from 'vitest'
import {
    CHUNK_SIZE_BYTES,
    CLOSE_CODE_REPLACED,
    CLOSE_CODE_TOKEN_EXPIRED,
    CERTIFICATES_TOKEN_AUDIENCE,
    EDGE_CERTIFICATES_PATH,
    EDGE_STATS_PATH,
    EDGE_CONNECT_PATH,
    EDGE_RESPONSE_TIMEOUT_MS,
    FLOW_ACK_BYTES,
    FLOW_WINDOW_BYTES,
    KEEPALIVE_INTERVAL_MS,
    RANDOM_SUBDOMAIN_BYTES,
    RECONNECT_BACKOFF_MS,
    RESERVED_SUBDOMAINS,
    STATS_TOKEN_AUDIENCE,
    isReservableSubdomain,
    isSubdomain,
    randomSubdomain,
} from '../src/index.js'

describe('subdomain names', () => {
    it.each(['abc', 'my-app', 'a1b', '0a0', 'a'.repeat(63), 't-abcdefghijkl', 'www'])(
        'accepts %s as well formed',
        (name) => {
            expect(isSubdomain(name)).toBe(true)
        }
    )

    it.each([
        ['empty', ''],
        ['two characters', 'ab'],
        ['64 characters', 'a'.repeat(64)],
        ['upper case', 'MyApp'],
        ['a leading hyphen', '-abc'],
        ['a trailing hyphen', 'abc-'],
        ['a dot', 'a.b'],
        ['an underscore', 'a_b'],
        ['a slash', 'ab/c'],
        ['a trailing newline', 'abc\n'],
        ['non-ASCII letters', 'äbc'],
    ])('refuses a name with %s', (_, name) => {
        expect(isSubdomain(name)).toBe(false)
    })

    it('lets a user pick a well-formed name that is neither reserved nor in the space of random names', () => {
        expect(isReservableSubdomain('my-app')).toBe(true)
        expect(isReservableSubdomain('t-abcdefghijkl')).toBe(false)
        expect(isReservableSubdomain('t-x')).toBe(false)
        expect(isReservableSubdomain('ab')).toBe(false)
        for (const reserved of RESERVED_SUBDOMAINS) {
            expect(isReservableSubdomain(reserved)).toBe(false)
        }
    })

    it('makes a random name of t- and 12 base32 characters that is well formed', () => {
        const bytes = Uint8Array.from({ length: RANDOM_SUBDOMAIN_BYTES }, (_, i) => i * 21)
        const name = randomSubdomain(bytes)

        expect(name).toMatch(/^t-[a-z2-7]{12}$/)
        expect(isSubdomain(name)).toBe(true)
        // 5 bits of every byte: 0 is a, 31 is 7
        expect(randomSubdomain(new Uint8Array(12))).toBe('t-aaaaaaaaaaaa')
        expect(randomSubdomain(new Uint8Array(12).fill(255))).toBe('t-777777777777')
        expect(() => randomSubdomain(new Uint8Array(11))).toThrow()
    })
})

describe('edge constants', () => {
    it('carries the values of the spec', () => {
        expect(CHUNK_SIZE_BYTES).toBe(65536)
        expect(EDGE_RESPONSE_TIMEOUT_MS).toBe(30000)
        expect(KEEPALIVE_INTERVAL_MS).toBe(25000)
        expect(RECONNECT_BACKOFF_MS).toEqual({ initial: 500, max: 30000 })
        expect(EDGE_CONNECT_PATH).toBe('/_hopwire/connect')
        expect(EDGE_CERTIFICATES_PATH).toBe('/_hopwire/certificates')
        expect(CERTIFICATES_TOKEN_AUDIENCE).toBe('hopwire-edge-certs')
        expect(EDGE_STATS_PATH).toBe('/_hopwire/stats')
        expect(STATS_TOKEN_AUDIENCE).toBe('hopwire-edge-stats')
        expect(CLOSE_CODE_REPLACED).toBe(4000)
        expect(CLOSE_CODE_TOKEN_EXPIRED).toBe(4001)
    })

    it('acknowledges often enough that a full window always produces an acknowledgement', () => {
        expect(FLOW_WINDOW_BYTES).toBe(1024 * 1024)
        expect(FLOW_ACK_BYTES).toBeLessThanOrEqual(FLOW_WINDOW_BYTES)
        expect(FLOW_WINDOW_BYTES % CHUNK_SIZE_BYTES).toBe(0)
    })
})
