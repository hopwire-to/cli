import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import type { TeamKeyList } from '../src/control-plane-client.js'
import { HopwireError, TemporaryError } from '../src/errors.js'
import { startTeamKeys, type TeamEvent, type TeamKeys, type TeamKeysOptions } from '../src/team-keys.js'

const OWN = 'a'.repeat(64)
const BOB = 'b'.repeat(64)
const CAT = 'c'.repeat(64)

/** A control plane that answers with a list the test changes, or fails as the test says. */
function source(keys: string[]) {
    const state = {
        keys,
        asked: [] as string[],
        fail: null as Error | null,
        /** Holds every answer back until released */
        gate: null as Promise<void> | null,
    }
    return {
        state,
        async teamKeys(peerKey: string): Promise<TeamKeyList> {
            state.asked.push(peerKey)
            const answer = [...state.keys]
            await state.gate
            if (state.fail !== null) {
                throw state.fail
            }
            return { organisation: { id: 'org-1', name: 'Acme' }, keys: answer }
        },
    }
}

describe('the keys of a team (--team)', () => {
    let team: TeamKeys | null = null
    let events: TeamEvent[]

    async function start(from: ReturnType<typeof source>, options: Partial<TeamKeysOptions> = {}): Promise<TeamKeys> {
        events = []
        team = await startTeamKeys({
            source: from,
            peerKey: OWN,
            onEvent: (event) => events.push(event),
            // No fetch by the clock unless a test asks for one
            refreshMs: 3_600_000,
            ...options,
        })
        return team
    }

    afterEach(() => {
        team?.close()
        team = null
    })

    it('registers the key of this machine with the first fetch and lets the listed keys in', async () => {
        const from = source([OWN, BOB])
        const keys = await start(from)

        expect(from.state.asked).toEqual([OWN])
        expect(keys.organisation).toBe('Acme')
        expect(keys.size).toBe(2)
        expect(keys.has(BOB)).toBe(true)
        expect(keys.has(CAT)).toBe(false)
        expect(await keys.admits(BOB)).toBe(true)
        // A key on the list costs no request
        expect(from.state.asked).toHaveLength(1)
    })

    it('fails the start when the control plane refuses or cannot be reached', async () => {
        const refused = source([])
        refused.state.fail = new HopwireError('Needs the Team plan (team_plan_required)')
        await expect(start(refused)).rejects.toThrow('team_plan_required')

        const down = source([])
        down.state.fail = new TemporaryError('The control plane cannot be reached')
        await expect(start(down)).rejects.toBeInstanceOf(TemporaryError)
    })

    it('fetches the list anew when an unknown key knocks, so a teammate who just registered gets in', async () => {
        const from = source([OWN])
        const keys = await start(from)
        const changed: number[] = []
        keys.onChange(() => changed.push(keys.size))

        from.state.keys = [OWN, BOB]
        expect(await keys.admits(BOB)).toBe(true)
        expect(from.state.asked).toHaveLength(2)
        expect(changed).toEqual([2])
        expect(events).toEqual([{ type: 'changed', keys: 2 }])

        // Still unknown after the fetch: refused
        expect(await keys.admits(CAT)).toBe(false)
        expect(from.state.asked).toHaveLength(3)
    })

    it('fetches once more when the fetch under way began before the key knocked', async () => {
        const from = source([OWN])
        const keys = await start(from)

        let release = (): void => {}
        from.state.gate = new Promise((resolve) => {
            release = resolve
        })
        // Answered from the list as it was before BOB registered
        const first = keys.admits(CAT)
        await sleep(10)
        from.state.keys = [OWN, BOB]
        const second = keys.admits(BOB)
        await sleep(10)
        release()
        from.state.gate = null

        expect(await first).toBe(false)
        expect(await second).toBe(true)
        expect(from.state.asked).toHaveLength(3)
    })

    it('lets unknown keys cause only a few fetches a minute', async () => {
        const from = source([OWN])
        const keys = await start(from, { knockFetchesPerMinute: 2 })

        expect(await keys.admits(CAT)).toBe(false)
        expect(await keys.admits(CAT)).toBe(false)
        expect(from.state.asked).toHaveLength(3)
        // Beyond the budget: refused without a request, also a key that is registered by now
        from.state.keys = [OWN, BOB]
        expect(await keys.admits(CAT)).toBe(false)
        expect(await keys.admits(BOB)).toBe(false)
        expect(from.state.asked).toHaveLength(3)
    })

    it('follows the list by the clock and tells when a key left it', async () => {
        const from = source([OWN, BOB])
        const keys = await start(from, { refreshMs: 30 })
        let changes = 0
        keys.onChange(() => changes++)

        await sleep(100)
        // The same list again is no change
        expect(changes).toBe(0)

        from.state.keys = [OWN]
        await expect.poll(() => keys.has(BOB)).toBe(false)
        expect(changes).toBe(1)
        expect(events).toContainEqual({ type: 'changed', keys: 1 })
    })

    it('keeps the last list while the control plane cannot be reached, and says so once', async () => {
        const from = source([OWN, BOB])
        const keys = await start(from, { refreshMs: 30 })

        from.state.fail = new TemporaryError('The control plane at http://cp.test cannot be reached (ECONNREFUSED).')
        await expect.poll(() => events.length).toBe(1)
        await sleep(100)
        expect(events).toEqual([{ type: 'stale', error: from.state.fail }])
        expect(keys.has(BOB)).toBe(true)

        from.state.fail = null
        await expect.poll(() => events.at(-1)).toEqual({ type: 'fresh' })
        expect(keys.has(BOB)).toBe(true)
    })

    it('lets nobody in once the control plane refuses the list, and ends', async () => {
        const from = source([OWN, BOB])
        const keys = await start(from, { refreshMs: 30 })
        let changes = 0
        keys.onChange(() => changes++)

        from.state.fail = new HopwireError('Sharing with your team only needs the Team plan (team_plan_required)')
        const error = await keys.ended
        expect(error.message).toContain('team_plan_required')
        expect(keys.has(BOB)).toBe(false)
        expect(keys.size).toBe(0)
        expect(changes).toBe(1)

        const asked = from.state.asked.length
        expect(await keys.admits(BOB)).toBe(false)
        await sleep(100)
        // No request after the refusal
        expect(from.state.asked).toHaveLength(asked)
    })

    it('asks nothing after it was closed', async () => {
        const from = source([OWN])
        const keys = await start(from, { refreshMs: 30 })
        keys.close()
        await sleep(100)
        expect(await keys.admits(BOB)).toBe(false)
        expect(from.state.asked).toHaveLength(1)
    })
})
