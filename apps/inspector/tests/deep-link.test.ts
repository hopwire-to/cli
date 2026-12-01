import { describe, expect, it } from 'vitest'
import { exchangeFromHash } from '../src/lib/deep-link'

describe('a link to one exchange', () => {
    it('names the exchange after #exchange=', () => {
        expect(exchangeFromHash('#exchange=3f2a-9c1d')).toBe('3f2a-9c1d')
        expect(exchangeFromHash('#exchange=ex%2F1')).toBe('ex/1')
    })

    it('names none for any other hash', () => {
        expect(exchangeFromHash('')).toBeNull()
        expect(exchangeFromHash('#logs')).toBeNull()
        expect(exchangeFromHash('#exchange=')).toBeNull()
        expect(exchangeFromHash('#exchange=%E0%A4%A')).toBeNull()
    })
})
