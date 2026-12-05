import { describe, expect, it } from 'vitest'
import type { CapturedExchange } from '@hopwire/protocol'
import {
    dhtUnreachableLine,
    formatExchange,
    formatLimitReached,
    formatMeteredUsage,
    formatUsage,
    printable,
    shareNotice,
    tunnelGuide,
} from '../src/output.js'

function exchange(method: string, requestPath: string): CapturedExchange {
    return {
        id: 'id',
        timestamp: 1,
        serviceName: 'api',
        source: 'local',
        request: { method, path: requestPath, headers: [], bodyBase64: '', bodyTruncated: false },
        response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 12 },
    }
}

describe('line of an exchange in the terminal', () => {
    it('is METHOD path status duration', () => {
        expect(formatExchange(exchange('GET', '/hooks?x=1'))).toBe('GET     /hooks?x=1  200  12ms')
        expect(formatExchange(exchange('POST', '/späti/日本?q=é'))).toBe('POST    /späti/日本?q=é  200  12ms')
    })

    it('shows control characters from a shared log as text instead of sending them to the terminal', () => {
        // Sets the window title, clears the screen and starts a new line when it reaches a terminal as it is
        const line = formatExchange(exchange('GET', '/x\u001b]0;pwned\u0007\u001b[2J\r\nMode  public'))

        expect(line).toBe('GET     /x\\u{001b}]0;pwned\\u{0007}\\u{001b}[2J\\u{000d}\\u{000a}Mode  public  200  12ms')
        expect(/\p{Cc}/u.test(line)).toBe(false)

        expect(formatExchange(exchange('GET\u0008\u0008\u0008', '/'))).toBe(
            'GET\\u{0008}\\u{0008}\\u{0008}  /  200  12ms'
        )
    })

    it('escapes DEL, C1 controls, invisible format characters and line separators as well', () => {
        expect(printable('a\u007fb\u009b31mc‮d e​f')).toBe('a\\u{007f}b\\u{009b}31mc\\u{202e}d\\u{2028}e\\u{200b}f')
        expect(printable('plain text, ümlauts and 🚇 stay')).toBe('plain text, ümlauts and 🚇 stay')
    })
})

describe('notice of a shared tunnel', () => {
    it('is one line that names what the log holds, that it is the whole log, and who can reach it', () => {
        const notice = shareNotice(null)

        expect(notice).not.toContain('\n')
        expect(notice).toContain('The shared log contains headers and bodies as captured, including credentials.')
        // Not only what this run captures
        expect(notice).toContain('It is the whole log of this data directory, earlier runs included.')
        // The peer key is announced to the DHT: without an allowlist it protects nothing
        expect(notice).toContain(
            'anyone with the whole peer key can reach the service (the part after the dot is its secret'
        )
        expect(notice).toContain('restrict both with --allow <pubkey>.')
    })

    it('names the key of hopwire.yaml that restricts it for hopwire up', () => {
        expect(shareNotice(null, 'p2p.allow in hopwire.yaml')).toContain(
            'restrict both with p2p.allow in hopwire.yaml.'
        )
    })

    it('says who can read and connect with an allowlist, and still that the whole log is shared', () => {
        expect(shareNotice(1)).toContain('Only the one allowed key can read it or reach the service.')
        expect(shareNotice(3)).toContain('Only the 3 allowed keys can read it or reach the service.')
        expect(shareNotice(3)).toContain('It is the whole log of this data directory, earlier runs included.')
        expect(shareNotice(3)).not.toContain('not a secret')
    })

    it('names the team whose machines get in with --team, as printable text', () => {
        expect(shareNotice({ team: 'Acme', keys: 1 })).toContain(
            'Only machines of the members of Acme can read it or reach the service (one key now; the list follows the team).'
        )
        expect(shareNotice({ team: 'Acme', keys: 4 })).toContain('(4 keys now; the list follows the team).')
        expect(shareNotice({ team: 'Acme', keys: 4 })).toContain('It is the whole log of this data directory')
        // The name is text of the control plane
        expect(shareNotice({ team: 'Ac\u001b[2Jme', keys: 1 })).toContain('members of Ac\\u{001b}[2Jme can')
    })
})

describe('usage line', () => {
    it('names the plan and what the organisation used today against each limit', () => {
        expect(
            formatUsage({
                plan: 'free',
                day: '2026-11-26',
                requests: [12, 2000],
                bytes: [1_200_000, 200_000_000],
                inflightMs: [60_000, 1_200_000],
                tunnels: [1, 1],
            })
        ).toBe(
            'Usage        free plan, today (UTC): 12 of 2,000 requests, 1.2 MB of 200 MB, 1 min of 20 min in flight, 1 of 1 tunnel online; resets at 00:00 UTC'
        )
        expect(
            formatUsage({
                plan: 'team',
                day: '2026-11-26',
                requests: [150_000, 150_000],
                bytes: [512, 10_000_000_000],
                inflightMs: [5_400_000, 90_000_000],
                tunnels: [2, 15],
            })
        ).toBe(
            'Usage        team plan, today (UTC): 150,000 of 150,000 requests, 512 B of 10 GB, 1.5 h of 25 h in flight, 2 of 15 tunnels online; resets at 00:00 UTC'
        )
    })

    it('has one line per limit that was reached', () => {
        expect(formatLimitReached('requests')).toBe(
            'Limit        Daily request limit of the plan reached; public requests are answered 429 until 00:00 UTC'
        )
        expect(formatLimitReached('bytes')).toContain('Daily data limit')
        expect(formatLimitReached('inflight')).toContain('Daily in-flight time')
    })

    it("adds the month's metered usage and its cap while metering is on (phase 9)", () => {
        const metered = { month: '2026-11', currency: 'eur', costMinor: 234, capMinor: 1000, capped: false }
        expect(
            formatUsage({
                plan: 'pro',
                day: '2026-11-26',
                requests: [30_000, 30_000],
                bytes: [512, 2_000_000_000],
                inflightMs: [60_000, 18_000_000],
                tunnels: [1, 3],
                metered,
            })
        ).toBe(
            'Usage        pro plan, today (UTC): 30,000 of 30,000 requests, 512 B of 2 GB, 1 min of 5 h in flight, 1 of 3 tunnels online; resets at 00:00 UTC; metered usage this month EUR 2.34 of EUR 10.00 cap'
        )
        expect(formatMeteredUsage({ ...metered, costMinor: 800 })).toBe(
            'Metered      EUR 8.00 of the EUR 10.00 cap used this month (80 %, VAT included)'
        )
        expect(formatLimitReached('cap')).toBe(
            'Limit        Metered usage cap for this month reached; beyond the daily limits public requests are answered 429, and the daily limits come back at 00:00 UTC'
        )
    })

    it('names a signup credit instead of a cap', () => {
        const metered = {
            month: '2026-12',
            currency: 'eur',
            costMinor: 3,
            capMinor: 500,
            capped: false,
            credit: true as const,
        }
        expect(
            formatUsage({
                plan: 'free',
                day: '2026-12-10',
                requests: [2_000, 2_000],
                bytes: [512, 200_000_000],
                inflightMs: [60_000, 1_200_000],
                tunnels: [1, 1],
                metered,
            })
        ).toBe(
            'Usage        free plan, today (UTC): 2,000 of 2,000 requests, 512 B of 200 MB, 1 min of 20 min in flight, 1 of 1 tunnel online; resets at 00:00 UTC; signup credit EUR 4.97 left for usage beyond the daily limits'
        )
        expect(formatMeteredUsage({ ...metered, costMinor: 50 })).toBe(
            'Credit       EUR 0.50 of your signup credit paid for usage beyond the daily limits; EUR 4.50 left, nothing is charged'
        )
        expect(formatLimitReached('cap', true)).toBe(
            'Limit        Signup credit used up; beyond the daily limits public requests are answered 429, and the daily limits come back at 00:00 UTC. Nothing is charged'
        )
    })
})

describe('next steps of a tunnel', () => {
    const service = { name: 'default', url: 'http://127.0.0.1:4041', target: 'http://127.0.0.1:3000' }
    const widenWith = { share: '--share', public: '--public' }
    const peerKey = 'a'.repeat(64)
    const logKey = 'b'.repeat(64)

    it('says where requests go and how to let others in for a local tunnel', () => {
        expect(
            tunnelGuide({ services: [{ ...service, publicUrl: null }], share: null, inspector: true, widenWith })
        ).toEqual([
            '',
            'Next steps',
            '  Send requests to http://127.0.0.1:4041 instead of http://127.0.0.1:3000.',
            '  Only this machine can reach it. --share lets a teammate in, --public gives a public HTTPS URL.',
            '  Open the Inspector address above in your browser to read, edit and replay every request. Keep it to yourself.',
            '  Guide: https://hopwire.to/docs/getting-started',
            '',
            'Requests appear below as they arrive: method, path, status, duration. Press Ctrl+C to stop.',
        ])
    })

    it('says whom to give the public URL to, on a line of its own, and that it stays the same for an account', () => {
        const lines = tunnelGuide({
            services: [{ ...service, publicUrl: 'https://t-k3v9qzr2m7xa.hwr.sh', stableUrl: true }],
            share: null,
            inspector: true,
            widenWith,
        })

        expect(lines.slice(2, 7)).toEqual([
            '  Give the public URL to whoever should call your service, for example as the webhook URL at a provider:',
            '      https://t-k3v9qzr2m7xa.hwr.sh',
            '  Paths are kept: https://t-k3v9qzr2m7xa.hwr.sh/hooks reaches http://127.0.0.1:3000/hooks, for as long as this command runs.',
            '  Anyone who knows the URL can call it, so share it only where it is needed.',
            '  The URL stays the same on every start, so a provider needs it only once.',
        ])
        expect(lines).toContain('  Guide: https://hopwire.to/docs/public-mode')
        // A name made up for this start is not called lasting
        expect(
            tunnelGuide({
                services: [{ ...service, publicUrl: 'http://127.0.0.1:8787/t-abc' }],
                share: null,
                inspector: true,
                widenWith,
            }).join('\n')
        ).not.toContain('stays the same')
    })

    it('gives the commands a teammate runs, with the keys in them', () => {
        const lines = tunnelGuide({
            services: [{ ...service, publicUrl: null }],
            share: { peerKey, logKey, allowed: null, restrictWith: '--allow <their key>' },
            inspector: true,
            widenWith,
        })

        expect(lines).toContain(`      hopwire connect ${peerKey} --port 4141`)
        expect(lines).toContain(`      hopwire watch ${logKey} --replay-target http://127.0.0.1:3000`)
        expect(lines).toContain(
            '  Anyone who gets a key can use it. To choose who gets in, ask each teammate for the output of "hopwire id" and set --allow <their key>.'
        )
        expect(lines).toContain('  Guide: https://hopwire.to/docs/private-mode')
    })

    it('names the service in the command when several are shared, and who gets in with an allowlist', () => {
        const lines = tunnelGuide({
            services: [
                { ...service, name: 'web', publicUrl: null },
                { ...service, name: 'api', publicUrl: null },
            ],
            share: { peerKey, logKey, allowed: 2, restrictWith: 'p2p.allow in hopwire.yaml' },
            inspector: true,
            widenWith,
        })

        expect(lines).toContain(`      hopwire connect ${peerKey} --port 4141 --service web`)
        expect(lines.join('\n')).toContain('--service is one of web, api')
        expect(lines).toContain(
            '  Only the allowed keys get in. A teammate who is refused sends you the output of "hopwire id" for p2p.allow in hopwire.yaml.'
        )
    })

    it('puts --team into the commands of a tunnel shared with the team, and says how a machine is cut off', () => {
        const lines = tunnelGuide({
            services: [{ ...service, publicUrl: null }],
            share: { peerKey, logKey, allowed: { team: 'Acme', keys: 3 }, restrictWith: '--allow <their key>' },
            inspector: true,
            widenWith,
        })

        expect(lines).toContain(`      hopwire connect ${peerKey} --port 4141 --team`)
        expect(lines).toContain(`      hopwire watch ${logKey} --replay-target http://127.0.0.1:3000 --team`)
        expect(lines).toContain(
            '  Only machines of the members of Acme get in. A teammate runs "hopwire login" in that organisation once; --team then registers their machine.'
        )
        expect(lines.join('\n')).toContain('Revoke its API token on the API tokens page, or remove the member')
        expect(lines.join('\n')).not.toContain('hopwire id')
    })
})

describe('dhtUnreachableLine', () => {
    it('names what to add to what the tunnel already runs with', () => {
        expect(dhtUnreachableLine({ team: false, relay: false })).toContain(
            'On the Team plan restart with --team --relay; without it, use public mode (--public)'
        )
        expect(dhtUnreachableLine({ team: true, relay: false })).toContain('On the Team plan restart with --relay;')
        const relayed = dhtUnreachableLine({ team: true, relay: true })
        expect(relayed).toMatch(/; they reach it through the relay$/)
        expect(relayed).not.toContain('restart')
        // hopwire up names the keys of hopwire.yaml instead of flags
        expect(dhtUnreachableLine({ team: false, relay: false, yaml: true })).toContain(
            'On the Team plan set p2p.team: true and p2p.relay: true in hopwire.yaml; without it, make the service public (public: true)'
        )
    })
})
