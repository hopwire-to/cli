import type { ExchangeSource } from '@hopwire/protocol'

export type StatusTone = 'success' | 'info' | 'warning' | 'danger' | 'neutral'

/** 2xx green, 3xx sky, 4xx amber, 5xx red; anything else stays neutral. */
export function statusTone(status: number): StatusTone {
    if (status >= 200 && status < 300) {
        return 'success'
    }
    if (status >= 300 && status < 400) {
        return 'info'
    }
    if (status >= 400 && status < 500) {
        return 'warning'
    }
    if (status >= 500 && status < 600) {
        return 'danger'
    }
    return 'neutral'
}

/**
 * Status colours are the semantic tokens of the design system (emerald, sky, amber, red in both themes),
 * separate from the brand accents; the number always stands next to the colour.
 */
export const TONE_CLASSES: Record<StatusTone, string> = {
    success: 'bg-ok-bg text-ok-fg',
    info: 'bg-info-bg text-info-fg',
    warning: 'bg-warn-bg text-warn-fg',
    danger: 'bg-err-bg text-err-fg',
    neutral: 'bg-tag-bg text-tag-fg',
}

const SOURCE_LABELS: Record<ExchangeSource, string> = {
    local: 'local',
    replay: 'replay',
    p2p_peer: 'peer',
    public_edge: 'public',
}

export function sourceLabel(source: ExchangeSource): string {
    return SOURCE_LABELS[source]
}

export function formatDuration(ms: number): string {
    if (ms < 1000) {
        return `${ms} ms`
    }
    return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} kB`
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * What stands in place of a binary body. A complete one is sent again by a replay as it was captured; of a
 * truncated one the log has only the beginning, which is never sent again.
 */
export function binaryBodyNote(bytes: number, truncated: boolean): string {
    return truncated
        ? `Binary body; the log keeps its first ${formatBytes(bytes)}. It is not shown.`
        : `Binary body of ${formatBytes(bytes)}. It is not shown, but it is replayed as captured.`
}

/** Local time of day, HH:MM:SS. */
export function formatTime(timestamp: number): string {
    const date = new Date(timestamp)
    const part = (value: number): string => String(value).padStart(2, '0')
    return `${part(date.getHours())}:${part(date.getMinutes())}:${part(date.getSeconds())}`
}

/** Shortens a 64 character key for display; the copy button still copies all of it. */
export function shortKey(key: string): string {
    return key.length <= 20 ? key : `${key.slice(0, 10)}...${key.slice(-6)}`
}
