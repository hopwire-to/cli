import { describe, expect, it } from 'vitest'
import { HopwireError, listenError, unexpectedFailure } from '../src/errors.js'
import {
    Supervisor,
    superviseProcess,
    unlessAborted,
    type ProcessHooks,
    type ShutdownSignal,
    type Supervised,
} from '../src/supervisor.js'

/** A stand-in for `process`: signals are sent by the test, exits and stderr lines are recorded. */
function fakeProcess(graceMs = 1000) {
    const listeners: Record<ShutdownSignal, Array<() => void>> = { SIGINT: [], SIGTERM: [] }
    const exits: number[] = []
    const errors: string[] = []
    let woken: (() => void) | null = null
    return {
        exits,
        errors,
        hooks: {
            on: (signal: ShutdownSignal, listener: () => void) => listeners[signal].push(listener),
            exit: (code: number) => {
                exits.push(code)
                woken?.()
            },
            error: (line: string) => errors.push(line),
            graceMs,
        },
        signal(name: ShutdownSignal): void {
            for (const listener of listeners[name]) {
                listener()
            }
        },
        /** Resolves once the process was told to exit. */
        exited(): Promise<void> {
            return exits.length > 0
                ? Promise.resolve()
                : new Promise((resolve) => {
                      woken = resolve
                  })
        },
    }
}

/** A command that is already running when the supervisor takes it over. */
async function supervise(running: Supervised, hooks: ProcessHooks): Promise<void> {
    await superviseProcess(() => Promise.resolve(running), hooks)
}

/** A start that the test finishes by hand; it records whether it was told to stop. */
function deferredStart() {
    let succeed: (running: Supervised | null) => void = () => {}
    let fail: (error: Error) => void = () => {}
    let signal: AbortSignal | null = null
    const done = new Promise<Supervised | null>((resolve, reject) => {
        succeed = resolve
        fail = reject
    })
    return {
        start: (given: AbortSignal) => {
            signal = given
            return done
        },
        succeed,
        fail,
        stopped: () => signal?.aborted ?? false,
    }
}

/** A close that the test finishes by hand. */
function deferredClose() {
    let finish: () => void = () => {}
    let fail: (error: Error) => void = () => {}
    let calls = 0
    const done = new Promise<void>((resolve, reject) => {
        finish = resolve
        fail = reject
    })
    return {
        close: () => {
            calls++
            return done
        },
        finish,
        fail,
        calls: () => calls,
    }
}

describe('supervisor', () => {
    describe('shutdown order', () => {
        it('closes servers, then sockets, then swarm and DHT, then the store, whatever the start order was', async () => {
            const supervisor = new Supervisor()
            const closed: string[] = []
            const closer = (name: string) => async () => {
                closed.push(name)
            }

            // The order a tunnel starts things in: log, entry points, sharing, edge bridges, inspector
            supervisor.add('store', closer('corestore'))
            supervisor.add('servers', closer('entry point web'))
            supervisor.add('servers', closer('entry point api'))
            supervisor.add('p2p', closer('swarm and dht'))
            supervisor.add('sockets', closer('edge bridge web'))
            supervisor.add('sockets', closer('edge bridge api'))
            supervisor.add('servers', closer('inspector'))
            await supervisor.close()

            expect(closed).toEqual([
                'inspector',
                'entry point api',
                'entry point web',
                'edge bridge api',
                'edge bridge web',
                'swarm and dht',
                'corestore',
            ])
        })

        it('waits for one closer before it starts the next', async () => {
            const supervisor = new Supervisor()
            const events: string[] = []
            supervisor.add('store', async () => {
                events.push('store')
            })
            supervisor.add('servers', async () => {
                await new Promise((resolve) => setTimeout(resolve, 30))
                events.push('server closed')
            })

            await supervisor.close()

            expect(events).toEqual(['server closed', 'store'])
        })

        it('runs every closer even when one fails, and reports the first failure', async () => {
            const supervisor = new Supervisor()
            const closed: string[] = []
            supervisor.add('store', async () => {
                closed.push('store')
            })
            supervisor.add('sockets', async () => {
                throw new Error('socket would not close')
            })
            supervisor.add('servers', async () => {
                closed.push('server')
            })

            await expect(supervisor.close()).rejects.toThrow('socket would not close')
            expect(closed).toEqual(['server', 'store'])
        })

        it('closes once, however often it is asked', async () => {
            const supervisor = new Supervisor()
            let calls = 0
            supervisor.add('servers', async () => {
                calls++
            })

            await Promise.all([supervisor.close(), supervisor.close()])
            await supervisor.close()

            expect(calls).toBe(1)
        })
    })

    describe('signals', () => {
        it.each(['SIGINT', 'SIGTERM'] as const)('closes everything on %s and exits 0', async (signal) => {
            const proc = fakeProcess()
            const running = deferredClose()
            await supervise(running, proc.hooks)

            proc.signal(signal)
            expect(running.calls()).toBe(1)
            // Not before the shutdown is through
            expect(proc.exits).toEqual([])

            running.finish()
            await proc.exited()
            expect(proc.exits).toEqual([0])
            expect(proc.errors).toEqual([])
        })

        it.each([
            ['SIGINT', 130],
            ['SIGTERM', 143],
        ] as const)('exits at once on a second %s, without waiting for the shutdown', async (signal, code) => {
            const proc = fakeProcess()
            const running = deferredClose()
            await supervise(running, proc.hooks)

            proc.signal('SIGINT')
            expect(proc.exits).toEqual([])
            proc.signal(signal)

            // The close is still pending: the exit did not wait for it
            expect(proc.exits).toEqual([code])
            expect(running.calls()).toBe(1)
        })

        it('exits 1 when the shutdown failed', async () => {
            const proc = fakeProcess()
            const running = deferredClose()
            await supervise(running, proc.hooks)

            proc.signal('SIGTERM')
            running.fail(new Error('the store would not close'))
            await proc.exited()

            expect(proc.exits).toEqual([1])
        })

        it('does not wait for a shutdown that hangs: it exits when the grace time is over', async () => {
            const proc = fakeProcess(50)
            const running = deferredClose()
            await supervise(running, proc.hooks)
            const started = Date.now()

            proc.signal('SIGINT')
            await proc.exited()

            expect(proc.exits).toEqual([0])
            expect(Date.now() - started).toBeLessThan(1000)
            expect(proc.errors).toEqual(['Shutdown took too long; exiting without waiting for the rest.'])
        })

        it('allows a shutdown less than the five seconds a user waits for Ctrl-C', async () => {
            const { SHUTDOWN_GRACE_MS } = await import('../src/supervisor.js')

            expect(SHUTDOWN_GRACE_MS).toBeLessThan(5000)
        })
    })

    describe('signals while the command is still starting', () => {
        it.each(['SIGINT', 'SIGTERM'] as const)(
            'tells the start to stop on %s and exits 0 once it has closed what it began',
            async (signal) => {
                const proc = fakeProcess()
                const command = deferredStart()
                const supervised = superviseProcess(command.start, proc.hooks)

                expect(command.stopped()).toBe(false)
                proc.signal(signal)
                expect(command.stopped()).toBe(true)
                // Not before the start has given up and closed what it had
                await new Promise((resolve) => setImmediate(resolve))
                expect(proc.exits).toEqual([])

                command.fail(new Error('The start was stopped'))
                await proc.exited()
                expect(proc.exits).toEqual([0])
                expect(proc.errors).toEqual([])
                // What the stopped start failed with is not an error of the command
                await expect(supervised).resolves.toBeUndefined()
            }
        )

        it('closes a command whose start was through just when the signal came', async () => {
            const proc = fakeProcess()
            const command = deferredStart()
            const running = deferredClose()
            const supervised = superviseProcess(command.start, proc.hooks)

            proc.signal('SIGINT')
            command.succeed({ close: running.close })
            await supervised
            expect(running.calls()).toBe(1)
            expect(proc.exits).toEqual([])

            running.finish()
            await proc.exited()
            expect(proc.exits).toEqual([0])
        })

        it('exits 0 when the stopped start ended as a command that leaves nothing running', async () => {
            const proc = fakeProcess()
            const command = deferredStart()
            const supervised = superviseProcess(command.start, proc.hooks)

            proc.signal('SIGTERM')
            command.succeed(null)
            await supervised
            await proc.exited()

            expect(proc.exits).toEqual([0])
        })

        it.each([
            ['SIGINT', 130],
            ['SIGTERM', 143],
        ] as const)('exits at once on a second %s, without waiting for the start', async (signal, code) => {
            const proc = fakeProcess()
            const command = deferredStart()
            void superviseProcess(command.start, proc.hooks)

            proc.signal('SIGINT')
            expect(proc.exits).toEqual([])
            proc.signal(signal)

            expect(proc.exits).toEqual([code])
        })

        it('does not wait for a start that will not stop: it exits when the grace time is over', async () => {
            const proc = fakeProcess(50)
            const command = deferredStart()
            void superviseProcess(command.start, proc.hooks)
            const started = Date.now()

            proc.signal('SIGINT')
            await proc.exited()

            expect(proc.exits).toEqual([0])
            expect(Date.now() - started).toBeLessThan(1000)
            expect(proc.errors).toEqual(['Shutdown took too long; exiting without waiting for the rest.'])
        })

        it('passes on the error of a start that failed by itself, and exits nothing', async () => {
            const proc = fakeProcess()
            const command = deferredStart()
            const supervised = superviseProcess(command.start, proc.hooks)

            command.fail(new HopwireError('Port 4041 for the entry point is already in use.'))

            await expect(supervised).rejects.toThrow('Port 4041 for the entry point is already in use.')
            expect(command.stopped()).toBe(false)
            expect(proc.exits).toEqual([])
        })

        it('leaves a command that is done at once alone', async () => {
            const proc = fakeProcess()

            await superviseProcess(() => Promise.resolve(null), proc.hooks)

            expect(proc.exits).toEqual([])
        })
    })

    describe('unlessAborted', () => {
        it('settles as the work does while the signal is quiet', async () => {
            const controller = new AbortController()

            await expect(unlessAborted(Promise.resolve('done'), controller.signal)).resolves.toBe('done')
            await expect(unlessAborted(Promise.reject(new Error('failed')), controller.signal)).rejects.toThrow(
                'failed'
            )
            await expect(unlessAborted(Promise.resolve('no signal'), undefined)).resolves.toBe('no signal')
        })

        it('rejects at once with the reason of the signal, whatever the work still does', async () => {
            const controller = new AbortController()
            const never = new Promise<string>(() => {})
            const waiting = unlessAborted(never, controller.signal)

            controller.abort()

            await expect(waiting).rejects.toBe(controller.signal.reason)
            // Already fired: nothing is waited for
            await expect(unlessAborted(never, controller.signal)).rejects.toBe(controller.signal.reason)
        })

        it('leaves no unhandled rejection behind when the work fails after the signal', async () => {
            const controller = new AbortController()
            let fail: (error: Error) => void = () => {}
            const work = new Promise<string>((_resolve, reject) => {
                fail = reject
            })
            const waiting = unlessAborted(work, controller.signal)

            controller.abort()
            await expect(waiting).rejects.toBe(controller.signal.reason)
            fail(new Error('closed while it waited'))
            // An unhandled rejection would fail the test run
            await new Promise((resolve) => setImmediate(resolve))
        })
    })

    describe('a command that ended by itself', () => {
        it('says why on stderr, closes everything and exits 1', async () => {
            const proc = fakeProcess()
            const running = deferredClose()
            let end: (error: HopwireError) => void = () => {}
            const ended = new Promise<HopwireError>((resolve) => {
                end = resolve
            })
            await supervise({ close: running.close, ended }, proc.hooks)

            end(new HopwireError('Another tunnel connected for the subdomain my-app and replaced this one.'))
            await new Promise((resolve) => setImmediate(resolve))
            expect(proc.errors).toEqual(['Another tunnel connected for the subdomain my-app and replaced this one.'])
            expect(running.calls()).toBe(1)

            running.finish()
            await proc.exited()
            expect(proc.exits).toEqual([1])
        })

        it('is not reported when the user stopped the tunnel first', async () => {
            const proc = fakeProcess()
            const running = deferredClose()
            let end: (error: HopwireError) => void = () => {}
            const ended = new Promise<HopwireError>((resolve) => {
                end = resolve
            })
            await supervise({ close: running.close, ended }, proc.hooks)

            proc.signal('SIGINT')
            end(new HopwireError('The edge closed the tunnel.'))
            running.finish()
            await proc.exited()

            expect(proc.errors).toEqual([])
            expect(proc.exits).toEqual([0])
        })
    })
})

describe('error sentences', () => {
    const failure = (code: string, extra: Record<string, unknown> = {}): Error =>
        Object.assign(new Error(code), { code, ...extra })

    it('names the port and the option for a port that is in use or needs privileges', () => {
        expect((listenError(failure('EADDRINUSE'), 4041, 'entry point', '--listen <port>') as Error).message).toBe(
            'Port 4041 for the entry point is already in use; choose another one with --listen <port>.'
        )
        expect((listenError(failure('EACCES'), 80, 'entry point', '--listen <port>') as Error).message).toBe(
            'Port 80 for the entry point needs privileges this user does not have; choose a port above 1023 with --listen <port>.'
        )
        // Anything else is passed on as it is
        const other = failure('EADDRNOTAVAIL')
        expect(listenError(other, 80, 'entry point', '--listen <port>')).toBe(other)
    })

    it('names a file or directory that cannot be used', () => {
        expect(unexpectedFailure(failure('EACCES', { path: '/data/hopwire/store' }))).toBe(
            'Hopwire cannot use /data/hopwire/store (EACCES); check that it exists and that this user may write to it, or choose another data directory with --data-dir <path>.'
        )
    })

    it('reports everything else with its code and what to do', () => {
        expect(unexpectedFailure(failure('ECONNRESET'))).toBe(
            'Hopwire stopped on an unexpected error (ECONNRESET); run the command again and report the problem if it happens again.'
        )
        expect(unexpectedFailure(new Error('no code'))).toContain('(UNKNOWN)')
        expect(unexpectedFailure('just a string')).toContain('(UNKNOWN)')
    })
})
