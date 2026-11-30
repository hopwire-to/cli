import { describe, expect, it } from 'vitest'
import {
    TONE_CLASSES,
    binaryBodyNote,
    formatBytes,
    formatDuration,
    formatTime,
    shortKey,
    sourceLabel,
    statusTone,
} from '../src/lib/format'

describe('formatting', () => {
    it.each([
        [200, 'success'],
        [204, 'success'],
        [301, 'info'],
        [404, 'warning'],
        [422, 'warning'],
        [500, 'danger'],
        [502, 'danger'],
        [101, 'neutral'],
    ] as const)('maps status %i to the %s tone', (status, tone) => {
        expect(statusTone(status)).toBe(tone)
    })

    it('colours every status with a semantic token pair, never with a brand accent', () => {
        expect(TONE_CLASSES).toEqual({
            success: 'bg-ok-bg text-ok-fg',
            info: 'bg-info-bg text-info-fg',
            warning: 'bg-warn-bg text-warn-fg',
            danger: 'bg-err-bg text-err-fg',
            neutral: 'bg-tag-bg text-tag-fg',
        })
        expect(Object.values(TONE_CLASSES).join(' ')).not.toMatch(/hop-green|green-text|wire-cyan|link-blue/)
    })

    it('says of a binary body that it is replayed as captured only when the log has all of it', () => {
        expect(binaryBodyNote(2048, false)).toBe(
            'Binary body of 2.0 kB. It is not shown, but it is replayed as captured.'
        )
        expect(binaryBodyNote(2 * 1024 * 1024, true)).toBe(
            'Binary body; the log keeps its first 2.0 MB. It is not shown.'
        )
    })

    it('formats durations and sizes', () => {
        expect(formatDuration(0)).toBe('0 ms')
        expect(formatDuration(999)).toBe('999 ms')
        expect(formatDuration(1240)).toBe('1.24 s')
        expect(formatDuration(12_340)).toBe('12.3 s')
        expect(formatBytes(512)).toBe('512 B')
        expect(formatBytes(1536)).toBe('1.5 kB')
        expect(formatBytes(2 * 1024 * 1024)).toBe('2.0 MB')
    })

    it('formats the local time of day', () => {
        expect(formatTime(new Date(2026, 10, 25, 9, 5, 7).getTime())).toBe('09:05:07')
    })

    it('labels the sources and shortens keys', () => {
        expect(sourceLabel('local')).toBe('local')
        expect(sourceLabel('replay')).toBe('replay')
        expect(sourceLabel('p2p_peer')).toBe('peer')
        expect(sourceLabel('public_edge')).toBe('public')
        expect(shortKey('a'.repeat(10) + 'b'.repeat(48) + 'c'.repeat(6))).toBe('aaaaaaaaaa...cccccc')
        expect(shortKey('short')).toBe('short')
    })
})
