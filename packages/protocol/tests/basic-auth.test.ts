import { describe, expect, it } from 'vitest'
import {
    BASIC_AUTH_HEADER,
    BASIC_AUTH_MAX_BYTES,
    BASIC_AUTH_REALM,
    HOPWIRE_YAML_FILE,
    HOPWIRE_YAML_VERSION,
    isBasicCredentials,
} from '../src/index.js'

describe('basic auth credentials', () => {
    it.each([
        ['user and password', 'demo:secret'],
        ['a password with colons', 'demo:se:cr:et'],
        ['a password with spaces', 'demo:correct horse battery staple'],
        ['characters outside ASCII', 'jürgen:pässwört'],
        ['the longest allowed', `u:${'p'.repeat(BASIC_AUTH_MAX_BYTES - 2)}`],
    ])('accepts %s', (_, value) => {
        expect(isBasicCredentials(value)).toBe(true)
    })

    it.each([
        ['an empty text', ''],
        ['no colon', 'demo'],
        ['no user', ':secret'],
        ['no password', 'demo:'],
        ['a line break', 'demo:sec\nret'],
        ['a NUL byte', 'demo:sec\0ret'],
        ['more bytes than allowed', `u:${'p'.repeat(BASIC_AUTH_MAX_BYTES - 1)}`],
        ['more bytes than allowed in UTF-8', `u:${'ä'.repeat(BASIC_AUTH_MAX_BYTES / 2)}`],
    ])('refuses %s', (_, value) => {
        expect(isBasicCredentials(value)).toBe(false)
    })

    it('has the names of the protocol', () => {
        expect(BASIC_AUTH_HEADER).toBe('Hopwire-Basic-Auth')
        expect(BASIC_AUTH_REALM).toBe('Hopwire')
        expect(HOPWIRE_YAML_FILE).toBe('hopwire.yaml')
        expect(HOPWIRE_YAML_VERSION).toBe(1)
    })
})
