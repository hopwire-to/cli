import { RESERVED_SUBDOMAINS } from './constants.js'

/** One DNS label of 3 to 63 characters: lowercase letters, digits and inner hyphens. */
const SUBDOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])$/

/** Start of the names the CLI makes up for a public tunnel without --subdomain. */
export const RANDOM_SUBDOMAIN_PREFIX = 't-'

const RANDOM_SUBDOMAIN_LENGTH = 12
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

/** Whether a name is well formed: what the edge routes, random names included. */
export function isSubdomain(name: string): boolean {
    return SUBDOMAIN_PATTERN.test(name)
}

/** Whether a user can pick the name: well formed, not in the space of random names and not reserved. */
export function isReservableSubdomain(name: string): boolean {
    return (
        isSubdomain(name) &&
        !name.startsWith(RANDOM_SUBDOMAIN_PREFIX) &&
        !RESERVED_SUBDOMAINS.some((reserved) => reserved === name)
    )
}

/** Number of random bytes `randomSubdomain` takes. */
export const RANDOM_SUBDOMAIN_BYTES = RANDOM_SUBDOMAIN_LENGTH

/** `t-` followed by 12 lowercase base32 characters, 5 bits from each of the 12 random bytes given. */
export function randomSubdomain(randomBytes: Uint8Array): string {
    if (randomBytes.length < RANDOM_SUBDOMAIN_LENGTH) {
        throw new Error(`A random subdomain needs ${RANDOM_SUBDOMAIN_LENGTH} random bytes`)
    }
    let name = RANDOM_SUBDOMAIN_PREFIX
    for (let i = 0; i < RANDOM_SUBDOMAIN_LENGTH; i++) {
        name += BASE32[(randomBytes[i] as number) & 31]
    }
    return name
}
