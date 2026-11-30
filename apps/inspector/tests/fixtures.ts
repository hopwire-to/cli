import type { CapturedExchange, ExchangeOrigin, ExchangeRecord, InspectorStatus } from '@hopwire/protocol'
import { textToBase64 } from '../src/lib/body'

export function exchange(
    overrides: Partial<CapturedExchange> & { path?: string; body?: string } = {}
): CapturedExchange {
    const { path = '/hooks', body = '', ...rest } = overrides
    return {
        id: `id-${path}-${rest.timestamp ?? 0}`,
        timestamp: 1_000,
        serviceName: 'api',
        source: 'local',
        request: {
            method: 'POST',
            path,
            headers: [
                ['Host', '127.0.0.1:4041'],
                ['Content-Type', 'application/json'],
            ],
            bodyBase64: textToBase64(body),
            bodyTruncated: false,
        },
        response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 3 },
        ...rest,
    }
}

export function record(index: number, value: CapturedExchange, origin: ExchangeOrigin = 'own'): ExchangeRecord {
    return { index, origin, exchange: value }
}

export function status(overrides: Partial<InspectorStatus> = {}): InspectorStatus {
    return {
        mode: 'private',
        services: [{ name: 'api', target: 'http://127.0.0.1:3000', entryUrl: 'http://127.0.0.1:4041' }],
        replayTarget: 'http://127.0.0.1:3000',
        logKey: 'a'.repeat(64),
        peerKey: null,
        publicUrls: [],
        watching: false,
        ...overrides,
    }
}
