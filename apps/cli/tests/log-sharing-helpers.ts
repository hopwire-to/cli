import { appendFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect } from 'vitest'
import type { CapturedLogEntry, LogEntriesPage } from '@hopwire/protocol'

/** What the phase 15 tests share: a service that writes to its log file per request, and reading the entries back. */

export const MARKER = `log-marker-${randomBytes(6).toString('hex')}`

/**
 * A service that writes to its log file for every request: a two-line entry, a stack trace and a JSON line. With
 * `/together` it holds each request until two are there, so their entries are written while both are in flight.
 */
export function logWritingService(file: () => string): { server: http.Server; requests: string[] } {
    const requests: string[] = []
    let waiting: Array<() => void> = []
    const server = http.createServer((req, res) => {
        void (async () => {
            req.resume()
            await new Promise((resolve) => req.once('end', resolve))
            const id = String(req.headers['x-hopwire-exchange-id'] ?? '')
            requests.push(id)
            if (req.url === '/together') {
                await new Promise<void>((resolve) => {
                    waiting.push(resolve)
                    if (waiting.length === 2) {
                        waiting.forEach((release) => release())
                        waiting = []
                    }
                })
            }
            const stamp = '[2026-11-30 12:00:00]'
            const context = id === '' ? '' : ` {"hopwire":"${id}"}`
            await appendFile(
                file(),
                [
                    `${stamp} local.INFO: ${MARKER} handling ${req.url}${context}`,
                    `  continued on a second line`,
                    `${stamp} local.ERROR: Something failed at ${req.url}${context} {"exception":"[object] (RuntimeException(code: 0): boom at /app/app/Http/Controllers/HookController.php:31)`,
                    '[stacktrace]',
                    '#0 /app/vendor/laravel/framework/src/Illuminate/Routing/Controller.php(54): App\\Http\\Controllers\\HookController->store()',
                    '#1 /app/app/Http/Middleware/Verify.php(20): Illuminate\\Routing\\Controller->callAction()',
                    '#2 {main}',
                    '"}',
                    `{"level":"info","message":"${MARKER} json for ${req.url}","hopwire":"${id}"}`,
                    '',
                ].join('\n')
            )
            // Logged while the request is still in flight
            await sleep(150)
            res.writeHead(200, { 'content-type': 'text/plain' })
            res.end('ok')
        })()
    })
    return { server, requests }
}

export async function entriesOf(inspectorUrl: string | null, query: string): Promise<LogEntriesPage> {
    const answer = await fetch(`${inspectorUrl}/api/log-entries?${query}`)
    expect(answer.status).toBe(200)
    return (await answer.json()) as LogEntriesPage
}

export const flat = (page: LogEntriesPage): CapturedLogEntry[] => page.blocks.flatMap((record) => record.block.entries)

export async function until<T>(read: () => Promise<T>, check: (value: T) => boolean, what: string): Promise<T> {
    let last: T | undefined
    for (let tries = 0; tries < 200; tries++) {
        last = await read()
        if (check(last)) {
            return last
        }
        await sleep(50)
    }
    throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(last)?.slice(0, 500)}`)
}
