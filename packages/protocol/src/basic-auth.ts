/** Realm of the challenge the edge answers with for a service that has auth.basic. */
export const BASIC_AUTH_REALM = 'Hopwire'

/** Longest `user:password` the edge takes, in bytes of UTF-8. */
export const BASIC_AUTH_MAX_BYTES = 512

/**
 * Whether a text is `user:password` as `services.<name>.auth.basic` takes it: a user without a colon, a password,
 * no control characters and at most BASIC_AUTH_MAX_BYTES. The password may contain colons.
 */
export function isBasicCredentials(value: string): boolean {
    const colon = value.indexOf(':')
    return colon > 0 && colon < value.length - 1 && !/\p{Cc}/u.test(value) && utf8Length(value) <= BASIC_AUTH_MAX_BYTES
}

/** Bytes a text takes in UTF-8. Counted by hand: this package runs in Node, in Workers and in the browser alike. */
function utf8Length(text: string): number {
    let bytes = 0
    for (const character of text) {
        const codePoint = character.codePointAt(0) ?? 0
        bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4
    }
    return bytes
}
