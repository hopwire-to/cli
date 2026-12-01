import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { CapturedExchange } from '@hopwire/protocol'
import { curlCommand } from '../src/curl.js'

function request(
    headers: Array<[string, string]>,
    body: string | Buffer = '',
    bodyTruncated = false,
    path = '/hooks?x=1'
): CapturedExchange {
    return {
        id: 'id',
        timestamp: 1,
        serviceName: 'api',
        source: 'local',
        request: {
            method: 'POST',
            path,
            headers,
            bodyBase64: Buffer.from(body).toString('base64'),
            bodyTruncated,
        },
        response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 1 },
    }
}

describe('a request as curl', () => {
    it('sends method, path, headers and body to the entry point', () => {
        const copy = curlCommand(
            request(
                [
                    ['Host', 'abc.hwr.sh'],
                    ['Content-Type', 'application/json'],
                    ['Content-Length', '11'],
                    ['X-Forwarded-For', '1.2.3.4'],
                ],
                '{"a":"b c"}'
            ),
            'http://127.0.0.1:4041/'
        )
        expect(copy.command).toBe(
            `curl -X 'POST' 'http://127.0.0.1:4041/hooks?x=1' -H 'Content-Type: application/json' --data-binary '{"a":"b c"}'`
        )
        expect(copy).toMatchObject({ credentials: [], bodyLeftOut: null })
    })

    it('quotes so that a shell expands nothing', async () => {
        const body = `it's $HOME \`id\` "x" \\ ;`
        const copy = curlCommand(request([['X-Note', "a'b $(id)"]], body, false, "/p?q='$x'"), 'http://127.0.0.1:1')
        // The shell's own reading of the words, through printf instead of curl
        const words = copy.command.replace(/^curl /, '')
        const { stdout } = await promisify(execFile)('/bin/sh', ['-c', `printf '%s\\n' ${words}`])
        expect(stdout.split('\n')).toEqual([
            '-X',
            'POST',
            "http://127.0.0.1:1/p?q='$x'",
            '-H',
            "X-Note: a'b $(id)",
            '--data-binary',
            body,
            '',
        ])
    })

    it('names the credentials it carries, and leaves out a body it cannot reproduce', () => {
        expect(curlCommand(request([['Authorization', 'Bearer x']]), 'http://h').credentials).toEqual(['Authorization'])
        expect(curlCommand(request([], 'abc', true), 'http://h')).toMatchObject({
            bodyLeftOut: 'the body was longer than the capture limit',
        })
        const binary = curlCommand(request([], Buffer.from([0, 1, 2, 255])), 'http://h')
        expect(binary.bodyLeftOut).toBe('the body is binary')
        expect(binary.command).not.toContain('--data-binary')
    })
})
