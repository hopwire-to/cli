import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CapturedExchange } from '@hopwire/protocol'
import { ShapeBook, formatDrift, shapeOf } from '../src/shapes.js'

let clock = Date.UTC(2026, 10, 20)
function stripe(
    object: Record<string, unknown>,
    type = 'invoice.paid',
    source: CapturedExchange['source'] = 'public_edge'
): CapturedExchange {
    clock += 60_000
    return {
        id: `ex-${clock}`,
        timestamp: clock,
        serviceName: 'api',
        source,
        request: {
            method: 'POST',
            path: '/hooks',
            headers: [['stripe-signature', 't=1,v1=x']],
            bodyBase64: Buffer.from(JSON.stringify({ id: 'evt_1', type, data: { object } })).toString('base64'),
            bodyTruncated: false,
        },
        response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 1 },
    }
}

const INVOICE = { id: 'in_1', amount: 2400, subscription: 'sub_1', lines: [{ id: 'il_1', amount: 2400 }] }

describe('the shape of a body', () => {
    it('is its dotted paths with their types, array items merged', () => {
        expect(Object.fromEntries(shapeOf({ a: { b: 1, c: [{ d: 'x' }, { d: 'y', e: null }] }, f: true }))).toEqual({
            a: 'object',
            'a.b': 'number',
            'a.c': 'array',
            'a.c[]': 'object',
            'a.c[].d': 'string',
            'a.c[].e': 'null',
            f: 'boolean',
        })
    })
})

describe('payload drift', () => {
    let dir: string

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-shapes-test-'))
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    it('says nothing while it learns, then names a new field, a missing one and a changed type', async () => {
        const book = await ShapeBook.open(dir)
        for (let index = 0; index < 5; index += 1) {
            expect(book.observe(stripe(INVOICE))).toBeNull()
        }
        const rest: Record<string, unknown> = { ...INVOICE }
        delete rest.subscription
        const drift = book.observe(
            stripe({ ...rest, amount: '2400', parent: { type: 'subscription_details', subscription: 'sub_1' } })
        )
        expect(drift).toMatchObject({
            provider: 'stripe',
            event: 'invoice.paid',
            added: ['data.object.parent'],
            missing: ['data.object.subscription'],
            retyped: [{ path: 'data.object.amount', was: ['number'], now: 'string' }],
            samples: 5,
        })
        expect(formatDrift(drift!)).toBe(
            'Drift        stripe invoice.paid: new data.object.parent; missing data.object.subscription; data.object.amount is now string (was number) (against 5 earlier requests since 2026-11-20)'
        )
    })

    it('does not count a field that was only sometimes there as missing, nor a null as a new type', async () => {
        const book = await ShapeBook.open(dir)
        for (let index = 0; index < 6; index += 1) {
            book.observe(stripe(index % 2 === 0 ? INVOICE : { ...INVOICE, discount: 5 }))
        }
        expect(book.observe(stripe({ ...INVOICE, subscription: null }))).toBeNull()
    })

    it('keeps events of other types apart, and leaves replays and other requests out', async () => {
        const book = await ShapeBook.open(dir)
        for (let index = 0; index < 4; index += 1) {
            book.observe(stripe(INVOICE))
        }
        expect(book.observe(stripe({ other: 1 }, 'customer.created'))).toBeNull()
        expect(book.observe(stripe({ ...INVOICE, extra: 1 }, 'invoice.paid', 'replay'))).toBeNull()
        const plain = stripe(INVOICE)
        plain.request.headers = []
        expect(book.observe(plain)).toBeNull()
    })

    it('keeps paths and types in shapes.json, never values, and reads them again', async () => {
        const book = await ShapeBook.open(dir)
        for (let index = 0; index < 3; index += 1) {
            book.observe(stripe(INVOICE))
        }
        await book.save()
        const text = await readFile(path.join(dir, 'shapes.json'), 'utf8')
        expect(text).toContain('data.object.subscription')
        expect(text).not.toContain('sub_1')
        expect(text).not.toContain('2400')

        const again = await ShapeBook.open(dir)
        expect(again.observe(stripe({ ...INVOICE, parent: {} }))?.added).toEqual(['data.object.parent'])
    })

    it('starts empty from a file it cannot read', async () => {
        await import('node:fs/promises').then((fs) => fs.writeFile(path.join(dir, 'shapes.json'), '{nope'))
        const book = await ShapeBook.open(dir)
        expect(book.observe(stripe(INVOICE))).toBeNull()
    })

    it('shows control characters of a body as text', () => {
        const drift = {
            provider: 'stripe',
            event: 'x\u001b[2J',
            added: ['a\u0007'],
            missing: [],
            retyped: [],
            samples: 3,
            since: 0,
        }
        // eslint-disable-next-line no-control-regex -- what must not reach the terminal
        expect(formatDrift(drift)).not.toMatch(/[\u0007\u001b]/)
    })
})
