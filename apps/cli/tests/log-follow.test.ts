import { appendFile, mkdtemp, rename, rm, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isCapturedLogEntries, type CapturedLogEntries, type CapturedLogEntry } from '@hopwire/protocol'
import {
    InFlightExchanges,
    cutUtf8,
    defaultLogName,
    followLogFile,
    isEntryStart,
    type LogFollowLimits,
    type LogFollower,
} from '../src/log-follow.js'

const FAST: Partial<LogFollowLimits> = { idleMs: 40, batchIntervalMs: 40 }

let dir: string
const followers: LogFollower[] = []

beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'hopwire-log-follow-'))
})

afterEach(async () => {
    await Promise.all(followers.splice(0).map((follower) => follower.stop()))
    await rm(dir, { recursive: true, force: true })
})

async function follow(
    file: string,
    options: { limits?: Partial<LogFollowLimits>; inFlight?: InFlightExchanges; agents?: boolean } = {}
) {
    const blocks: CapturedLogEntries[] = []
    const notices: string[] = []
    const follower = await followLogFile({
        path: file,
        name: defaultLogName(file),
        serviceName: 'api',
        inFlight: options.inFlight ?? new InFlightExchanges(),
        append: async (block) => {
            expect(isCapturedLogEntries(block)).toBe(true)
            blocks.push(block)
        },
        agents: options.agents,
        onNotice: (line) => notices.push(line),
        limits: { ...FAST, ...options.limits },
        pollIntervalMs: 10,
    })
    followers.push(follower)
    const entries = (): CapturedLogEntry[] => blocks.flatMap((block) => block.entries)
    const until = async (check: () => boolean): Promise<void> => {
        for (let tries = 0; tries < 300 && !check(); tries++) {
            await sleep(10)
        }
        expect(check()).toBe(true)
    }
    return { follower, blocks, notices, entries, until }
}

const TRACE = [
    '[2026-11-30 12:00:01] local.ERROR: Division by zero {"exception":"[object] (DivisionByZeroError(code: 0): Division by zero at /app/Http/Controllers/Hook.php:12)',
    '[stacktrace]',
    '#0 /app/vendor/laravel/framework/src/Illuminate/Routing/Controller.php(54): App\\Http\\Controllers\\Hook->handle()',
    '#1 {main}',
    '"}',
].join('\n')

describe('followLogFile', () => {
    it('reads nothing that was in the file before it started, and groups lines into entries', async () => {
        const file = path.join(dir, 'laravel.log')
        await writeFile(file, '[2026-11-30 11:00:00] local.INFO: before the start\n')
        const { entries, until, follower } = await follow(file)
        expect(follower.waiting).toBe(false)

        await appendFile(
            file,
            `[2026-11-30 12:00:00] local.INFO: first\nsecond line\n${TRACE}\n{"level":"error","msg":"json"}\n`
        )
        await until(() => entries().length === 3)
        expect(entries().map((entry) => entry.text)).toEqual([
            '[2026-11-30 12:00:00] local.INFO: first\nsecond line',
            TRACE,
            '{"level":"error","msg":"json"}',
        ])
        expect(entries().every((entry) => !entry.truncated && entry.exchangeIds.length === 0)).toBe(true)
    })

    it('waits for a file that does not exist yet and reads it whole once it appears', async () => {
        const file = path.join(dir, 'later.log')
        const { entries, until, follower } = await follow(file)
        expect(follower.waiting).toBe(true)
        await writeFile(file, 'one\ntwo\n')
        // No line starts with a timestamp: one entry per line
        await until(() => entries().length === 2)
        expect(entries().map((entry) => entry.text)).toEqual(['one', 'two'])
    })

    it('links an entry to the exchanges in flight, and marks it ambiguous with several', async () => {
        const file = path.join(dir, 'app.log')
        await writeFile(file, '')
        const inFlight = new InFlightExchanges()
        const { entries, until } = await follow(file, { inFlight })

        const end = inFlight.begin('11111111-1111-4111-8111-111111111111')
        await appendFile(file, '[2026-11-30 12:00:00] local.INFO: one\n')
        await until(() => entries().length === 1)
        const endOther = inFlight.begin('22222222-2222-4222-8222-222222222222')
        await appendFile(file, '[2026-11-30 12:00:01] local.INFO: two\n')
        await until(() => entries().length === 2)
        end()
        endOther()
        await sleep(300)
        await appendFile(file, '[2026-11-30 12:00:02] local.INFO: three\n')
        await until(() => entries().length === 3)

        const [one, two, three] = entries()
        expect(one).toMatchObject({ exchangeIds: ['11111111-1111-4111-8111-111111111111'], ambiguous: false })
        expect(two?.exchangeIds.sort()).toEqual([
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
        ])
        expect(two?.ambiguous).toBe(true)
        expect(three).toMatchObject({ exchangeIds: [], ambiguous: false })
    })

    it('links an entry that names a known exchange id to that one alone', async () => {
        const file = path.join(dir, 'app.log')
        await writeFile(file, '')
        const inFlight = new InFlightExchanges()
        const { entries, until } = await follow(file, { inFlight })
        const a = '11111111-1111-4111-8111-111111111111'
        const b = '22222222-2222-4222-8222-222222222222'
        const endA = inFlight.begin(a)
        const endB = inFlight.begin(b)
        await appendFile(file, `[2026-11-30 12:00:00] local.INFO: handled {"hopwire":"${b}"}\n`)
        await until(() => entries().length === 1)
        endA()
        endB()
        expect(entries()[0]).toMatchObject({ exchangeIds: [b], ambiguous: false })
    })

    it('follows truncation and rotation without losing an entry', async () => {
        const file = path.join(dir, 'app.log')
        await writeFile(file, 'old content that is never read\n')
        const { entries, until } = await follow(file)

        await appendFile(file, '[2026-11-30 12:00:00] a\n')
        await until(() => entries().length === 1)
        await truncate(file, 0)
        await sleep(30)
        await appendFile(file, '[2026-11-30 12:00:01] b\n')
        await until(() => entries().length === 2)

        // Rotation: the last lines of the old file are written after the rename, then a new file is created
        await rename(file, `${file}.1`)
        // A look falls between the rename and the new file: the old one must still be read to its end
        await sleep(60)
        await appendFile(`${file}.1`, '[2026-11-30 12:00:02] c\n')
        await sleep(60)
        await writeFile(file, '[2026-11-30 12:00:03] d\n')
        await until(() => entries().length === 4)
        expect(entries().map((entry) => entry.text.slice(-1))).toEqual(['a', 'b', 'c', 'd'])
    })

    it('switches to the newest file of a * pattern, reading the new one from its start', async () => {
        await writeFile(path.join(dir, 'laravel-2026-11-29.log'), 'yesterday, never read\n')
        const today = path.join(dir, 'laravel-2026-11-30.log')
        await writeFile(today, 'before the start\n')
        const old = new Date('2026-11-29T12:00:00Z')
        await utimes(path.join(dir, 'laravel-2026-11-29.log'), old, old)

        const { entries, until, follower } = await follow(path.join(dir, 'laravel-*.log'))
        expect(follower.name).toBe('laravel')
        await appendFile(today, '[2026-11-30 23:59:59] last of the day\n')
        await until(() => entries().length === 1)
        await writeFile(path.join(dir, 'laravel-2026-12-01.log'), '[2026-12-01 00:00:00] first of the next\n')
        await until(() => entries().length === 2)
        expect(entries().map((entry) => entry.text)).toEqual([
            '[2026-11-30 23:59:59] last of the day',
            '[2026-12-01 00:00:00] first of the next',
        ])
    })

    it('cuts an entry at the entry limit and counts what the limits leave out', async () => {
        const file = path.join(dir, 'app.log')
        await writeFile(file, '')
        const { blocks, entries, notices, until } = await follow(file, {
            limits: { entryBytes: 32, entriesPerSecond: 3 },
        })
        await appendFile(file, `[2026-11-30 12:00:00] ${'é'.repeat(40)}\n`)
        await until(() => entries().length === 1)
        expect(entries()[0]).toMatchObject({ truncated: true, length: 22 + 80 })
        expect(Buffer.byteLength(entries()[0]?.text ?? '')).toBeLessThanOrEqual(32)

        await sleep(1000 - (Date.now() % 1000) + 20)
        await appendFile(
            file,
            Array.from({ length: 6 }, (_, index) => `[2026-11-30 12:00:0${index}] n${index}`).join('\n') + '\n'
        )
        await until(() => blocks.some((block) => block.omitted !== undefined))
        await until(() => entries().length === 4)
        const omitted = blocks.reduce((sum, block) => sum + (block.omitted?.entries ?? 0), 0)
        expect(omitted).toBe(3)
        expect(notices.some((line) => line.includes('entries in one second'))).toBe(true)
    })

    it('stops capturing a file past its bytes per run', async () => {
        const file = path.join(dir, 'app.log')
        await writeFile(file, '')
        const { blocks, entries, until } = await follow(file, { limits: { sourceBytes: 60 } })
        await appendFile(file, `${'a'.repeat(40)}\n${'b'.repeat(40)}\n`)
        await until(() => blocks.some((block) => block.omitted !== undefined))
        expect(entries().map((entry) => entry.text)).toEqual(['a'.repeat(40)])
        expect(blocks.find((block) => block.omitted)?.omitted).toEqual({ entries: 1, bytes: 40 })
    })

    it('marks batches for agents only when asked, and numbers them', async () => {
        const file = path.join(dir, 'app.log')
        await writeFile(file, '')
        const { blocks, until } = await follow(file, { agents: true })
        await appendFile(file, 'one\n')
        await until(() => blocks.length === 1)
        await appendFile(file, 'two\n')
        await until(() => blocks.length === 2)
        expect(blocks.map((block) => [block.seq, block.agents, block.source, block.serviceName])).toEqual([
            [0, true, 'app', 'api'],
            [1, true, 'app', 'api'],
        ])
    })

    it('turns bytes that are not UTF-8 into U+FFFD', async () => {
        const file = path.join(dir, 'app.log')
        await writeFile(file, '')
        const { entries, until } = await follow(file)
        await appendFile(file, Buffer.from([0x61, 0xff, 0x62, 0x0d, 0x0a]))
        await until(() => entries().length === 1)
        expect(entries()[0]?.text).toBe('a�b')
    })

    it('writes what is left when it stops', async () => {
        const file = path.join(dir, 'app.log')
        await writeFile(file, '')
        const { follower, entries } = await follow(file, { limits: { idleMs: 60_000, batchIntervalMs: 60_000 } })
        await appendFile(file, 'pending line without end')
        await sleep(50)
        await follower.stop()
        expect(entries().map((entry) => entry.text)).toEqual(['pending line without end'])
    })
})

describe('helpers', () => {
    it('knows the starts of entries', () => {
        expect(isEntryStart('[2026-11-30 12:00:00] local.ERROR: x')).toBe(true)
        expect(isEntryStart('2026-11-30T12:00:00.000Z info')).toBe(true)
        expect(isEntryStart('[30-Nov-2026 12:00:00 UTC] PHP Warning')).toBe(true)
        expect(isEntryStart('{"level":"info"}')).toBe(true)
        expect(isEntryStart('#0 /app/x.php(12)')).toBe(false)
    })

    it('names a file after itself', () => {
        expect(defaultLogName('/app/storage/logs/laravel.log')).toBe('laravel')
        expect(defaultLogName('/app/storage/logs/laravel-*.log')).toBe('laravel')
        expect(defaultLogName('/var/log/worker')).toBe('worker')
    })

    it('cuts UTF-8 between characters', () => {
        expect(cutUtf8('aé€', 3)).toBe('aé')
        expect(cutUtf8('aé€', 5)).toBe('aé')
        expect(cutUtf8('aé€', 6)).toBe('aé€')
    })

    it('forgets an ended exchange after the grace time', () => {
        let time = 0
        const inFlight = new InFlightExchanges(() => time, 250)
        const end = inFlight.begin('a')
        expect(inFlight.current()).toEqual(['a'])
        end()
        time = 200
        expect(inFlight.current()).toEqual(['a'])
        time = 300
        expect(inFlight.current()).toEqual([])
        expect(inFlight.knows('a')).toBe(true)
    })
})

describe('linking by time', () => {
    it('links to the exchanges in flight alone, and to one that just ended only when none is', () => {
        let time = 0
        const inFlight = new InFlightExchanges(() => time, 250)
        const endFirst = inFlight.begin('first')
        time = 100
        endFirst()
        const endSecond = inFlight.begin('second')
        expect(inFlight.current()).toEqual(['second'])
        endSecond()
        expect(inFlight.current()).toEqual(['first', 'second'])
        time = 400
        expect(inFlight.current()).toEqual([])
    })
})
