import { describe, expect, it } from 'vitest'
import { decodeReplayOverrides } from '@hopwire/protocol'
import { base64ToBytes, bytesToBase64 } from '../src/lib/body'
import {
    draftFromExchange,
    overridesFromDraft,
    replayActions,
    replayBlockedReason,
    replayTargetFor,
    replayTargetLabel,
    validateDraft,
} from '../src/lib/replay'
import { exchange, status } from './fixtures'

describe('edit and replay', () => {
    it('fills the form from the stored request', () => {
        const draft = draftFromExchange(exchange({ path: '/hooks?x=1', body: '{"amount":1}' }))

        expect(draft).toEqual({
            method: 'POST',
            path: '/hooks?x=1',
            headers: [
                { name: 'Host', value: '127.0.0.1:4041' },
                { name: 'Content-Type', value: 'application/json' },
            ],
            body: '{"amount":1}',
            bodyEditable: true,
        })
    })

    it('turns the edited form into a replay request the API accepts', () => {
        const draft = draftFromExchange(exchange({ body: '{"amount":1}' }))
        draft.method = 'put'
        draft.path = '/changed'
        draft.body = '{"amount":4200,"name":"Zoë"}'
        draft.headers.push({ name: ' X-Test ', value: ' yes ' }, { name: '', value: '' })

        const overrides = overridesFromDraft(draft)

        expect(validateDraft(draft, exchange())).toBeNull()
        expect(decodeReplayOverrides(JSON.parse(JSON.stringify(overrides)))).toEqual(overrides)
        expect(overrides).toMatchObject({
            method: 'PUT',
            path: '/changed',
            headers: [
                ['Host', '127.0.0.1:4041'],
                ['Content-Type', 'application/json'],
                ['X-Test', 'yes'],
            ],
        })
        expect(new TextDecoder().decode(base64ToBytes(overrides.bodyBase64 ?? ''))).toBe('{"amount":4200,"name":"Zoë"}')
    })

    it('sends an emptied body as empty and leaves a binary body to the stored copy', () => {
        const text = draftFromExchange(exchange({ body: 'x' }))
        text.body = ''
        expect(overridesFromDraft(text).bodyBase64).toBe('')

        const binary = exchange()
        binary.request.bodyBase64 = bytesToBase64(new Uint8Array([0xff, 0x00, 0xfe]))
        const draft = draftFromExchange(binary)

        expect(draft.bodyEditable).toBe(false)
        expect(overridesFromDraft(draft)).not.toHaveProperty('bodyBase64')
    })

    it.each([
        ['an empty method', { method: ' ' }, 'method'],
        ['a path without a slash', { path: 'hooks' }, 'path'],
        ['a path with a space', { path: '/a b' }, 'path'],
        ['a header name with a space', { headers: [{ name: 'x y', value: '1' }] }, 'header name'],
        ['a header value with a line break', { headers: [{ name: 'x-a', value: '1\nx-b: 2' }] }, 'single line'],
    ])('names the problem of %s', (_label, change, expected) => {
        const stored = exchange()
        const draft = { ...draftFromExchange(stored), ...change }

        expect(validateDraft(draft, stored)).toContain(expected)
    })

    it('cannot replay a binary body that was truncated', () => {
        const stored = exchange()
        stored.request.bodyBase64 = bytesToBase64(new Uint8Array([0xff, 0x00]))
        stored.request.bodyTruncated = true

        expect(validateDraft(draftFromExchange(stored), stored)).toContain('binary and was truncated')
    })

    it('replays to the local target of the exchange service', () => {
        expect(replayBlockedReason(status(), exchange())).toBeNull()
        expect(replayTargetFor(status(), exchange())).toBe('http://127.0.0.1:3000')

        const other = exchange({ serviceName: 'web' })
        expect(replayBlockedReason(status(), other)).toContain('"web" is not part of this tunnel')
        expect(replayTargetFor(status(), other)).toBeNull()
    })

    it('replays to the replay target while watching, and says why it cannot without one', () => {
        const watching = status({ watching: true, services: [], replayTarget: 'http://127.0.0.1:9000' })
        expect(replayBlockedReason(watching, exchange())).toBeNull()
        expect(replayTargetFor(watching, exchange())).toBe('http://127.0.0.1:9000')

        const withoutTarget = status({ watching: true, services: [], replayTarget: null })
        expect(replayBlockedReason(withoutTarget, exchange())).toContain('--replay-target')
        expect(replayTargetFor(withoutTarget, exchange())).toBeNull()

        expect(replayBlockedReason(null, exchange())).toContain('not connected')
    })

    it('offers both buttons for a stored request that is complete', () => {
        expect(replayActions(status(), exchange({ body: '{"amount":1}' }))).toEqual({
            replay: null,
            editAndReplay: null,
        })
    })

    it('sends a truncated text body to Edit & Replay, where the body is supplied', () => {
        const truncated = exchange({ body: '{"amount":' })
        truncated.request.bodyTruncated = true

        expect(replayActions(status(), truncated)).toEqual({
            replay: 'The stored body was truncated. Use Edit & Replay to supply the body.',
            editAndReplay: null,
        })
    })

    it('offers neither button for a truncated binary body, which the editor could only refuse', () => {
        const binary = exchange()
        binary.request.bodyBase64 = bytesToBase64(new Uint8Array([0xff, 0xfe, 0x00, 0x01]))
        binary.request.bodyTruncated = true
        const reason = 'The stored body is binary and was truncated, so this request cannot be replayed.'

        expect(replayActions(status(), binary)).toEqual({ replay: reason, editAndReplay: reason })
        // The same sentence the editor would answer with
        expect(validateDraft(draftFromExchange(binary), binary)).toBe(reason)

        binary.request.bodyTruncated = false
        expect(replayActions(status(), binary)).toEqual({ replay: null, editAndReplay: null })
    })

    it('replays the handshake of a WebSocket with its messages, unless a client message was cut', () => {
        const handshake = exchange({ path: '/chat' })
        handshake.request.method = 'GET'
        handshake.response.status = 101
        const message = (direction: 'in' | 'out', truncated: boolean) => ({
            atMs: 0,
            direction,
            binary: false,
            dataBase64: 'YQ==',
            length: truncated ? 100_000 : 1,
            truncated,
        })

        expect(replayActions(status(), handshake)).toEqual({ replay: null, editAndReplay: null })
        expect(replayActions(status(), handshake, [message('out', true)])).toEqual({
            replay: null,
            editAndReplay: null,
        })
        expect(replayActions(status(), handshake, [message('in', true)])).toEqual({
            replay: 'A client message was captured only in part. Use Edit & Replay to replace or remove it.',
            editAndReplay: null,
        })
        // Where nothing can be replayed, that reason is the one shown
        const nowhere =
            'Replay is off because this watch has no replay target. Start hopwire watch with --replay-target <url>.'
        expect(replayActions(status({ watching: true, services: [], replayTarget: null }), handshake)).toEqual({
            replay: nowhere,
            editAndReplay: nowhere,
        })
    })

    it('gives the reason of the tunnel for both buttons when there is nothing to replay to', () => {
        const withoutTarget = status({ watching: true, services: [], replayTarget: null })
        const truncated = exchange({ body: 'text' })
        truncated.request.bodyTruncated = true

        const actions = replayActions(withoutTarget, truncated)

        expect(actions.replay).toContain('--replay-target')
        expect(actions.editAndReplay).toBe(actions.replay)
    })

    it('replays each exchange to its own service when a tunnel runs several', () => {
        const several = status({
            replayTarget: null,
            services: [
                { name: 'web', target: 'http://127.0.0.1:3000', entryUrl: 'http://127.0.0.1:4041' },
                { name: 'api', target: 'http://127.0.0.1:8080', entryUrl: 'http://127.0.0.1:4042' },
            ],
        })

        expect(replayBlockedReason(several, exchange({ serviceName: 'api' }))).toBeNull()
        expect(replayTargetFor(several, exchange({ serviceName: 'api' }))).toBe('http://127.0.0.1:8080')
        expect(replayTargetFor(several, exchange({ serviceName: 'web' }))).toBe('http://127.0.0.1:3000')
    })

    it('labels the replay target in the status bar: the target, each service, or none', () => {
        expect(replayTargetLabel(status())).toEqual({ text: 'http://127.0.0.1:3000', missing: false })
        expect(
            replayTargetLabel(
                status({
                    replayTarget: null,
                    services: [
                        { name: 'web', target: 'http://127.0.0.1:3000', entryUrl: 'http://127.0.0.1:4041' },
                        { name: 'api', target: 'http://127.0.0.1:8080', entryUrl: 'http://127.0.0.1:4042' },
                    ],
                })
            )
        ).toEqual({ text: 'the local target of each service', missing: false })
        expect(replayTargetLabel(status({ watching: true, services: [], replayTarget: null }))).toEqual({
            text: 'none: start hopwire watch with --replay-target <url>',
            missing: true,
        })
        expect(replayTargetLabel(status({ services: [], replayTarget: null }))).toEqual({ text: 'none', missing: true })
    })
})
