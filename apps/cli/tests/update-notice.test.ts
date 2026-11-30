import { describe, expect, it } from 'vitest'
import { createUpdateNotice, isNewerRelease, updateLine } from '../src/update-notice.js'

describe('the notice of a newer release', () => {
    it.each([
        ['1.2.4', '1.2.3', true],
        ['1.3.0', '1.2.9', true],
        ['2.0.0', '1.9.9', true],
        ['1.10.0', '1.9.0', true],
        ['1.2.3', '1.2.3', false],
        ['1.2.2', '1.2.3', false],
        ['0.9.9', '1.0.0', false],
        // A pre-release of a version is older than that version
        ['1.2.3', '1.2.3-beta.1', true],
        ['1.2.3', '1.2.4-beta.1', false],
        ['1.2.3', '1.2.3+build.5', false],
    ])('%s against %s: newer is %s', (latest, current, newer) => {
        expect(isNewerRelease(latest, current)).toBe(newer)
    })

    it.each(['', 'latest', '1.2', '1.2.3.4', 'v1.2.3', '1.2.3-beta', '999999.0.0', '1.2.3\n', ' 1.2.3'])(
        'takes %j from a control plane for no release',
        (latest) => {
            expect(isNewerRelease(latest, '0.0.1')).toBe(false)
        }
    )

    it('is one line that names both versions and how to install', () => {
        expect(updateLine('1.3.0', '1.2.0')).toBe(
            'Update       hopwire 1.3.0 is out (this is 1.2.0); install it with: npm install -g hopwire'
        )
    })

    it('remembers the first answer only, and prints once', async () => {
        const answers = ['1.3.0', '9.9.9']
        const notice = createUpdateNotice('1.2.0')
        const watched = notice.watch({
            subdomain: null,
            connectTokens: {
                connectToken: async (_subdomain: string | null) => ({
                    token: 'a.b.c',
                    subdomain: 'my-app',
                    latestVersion: answers.shift() ?? null,
                }),
            },
        })
        const lines: string[] = []

        notice.print((line) => lines.push(line))
        expect(lines).toEqual([])

        await watched.connectTokens.connectToken(null)
        await watched.connectTokens.connectToken('my-app')
        notice.print((line) => lines.push(line))
        notice.print((line) => lines.push(line))

        expect(lines).toEqual([updateLine('1.3.0', '1.2.0')])
        expect(watched.subdomain).toBeNull()
    })

    it('leaves a tunnel with a dev token as it is and never prints', () => {
        const notice = createUpdateNotice('1.2.0')
        const options = { token: 'dev-token-EXAMPLE' }
        const lines: string[] = []

        expect(notice.watch(options)).toBe(options)
        notice.print((line) => lines.push(line))

        expect(lines).toEqual([])
    })
})
