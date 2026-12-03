import { describe, expect, it } from 'vitest'
import { networkLines } from '../src/commands/doctor.js'
import { sameNetworkFailure } from '../src/p2p.js'

/** The words `hopwire doctor --network` finds for what the DHT probe found. */
describe('doctor --network lines', () => {
    it('says a teammate on another network can connect, and one on this same network cannot without the relay', () => {
        // The network of the report this was built for: a NAT that keeps its port, but no way back in to itself
        const [nat, same] = networkLines({ nat: 'consistent', sameNetwork: 'fails' })

        expect(nat).toContain('direct P2P with teammates on other networks should work')
        expect(same).toContain('direct P2P with a teammate on this same network will fail')
        expect(same).toContain('On the Team plan both sides add --team --relay')
        expect(same).toContain('without it, public mode works from here')
    })

    it('says a teammate on this same network can connect when the connection to itself came about', () => {
        const [, same] = networkLines({ nat: 'consistent', sameNetwork: 'works' })
        expect(same).toContain('a teammate on this same network can connect directly')
        expect(same).not.toContain('--relay')
    })

    it('names the relay and the plan for a symmetric NAT and for a DHT out of reach', () => {
        expect(networkLines({ nat: 'randomized', sameNetwork: 'fails' })[0]).toContain(
            'On the Team plan both sides add --team --relay'
        )
        const [nat, same] = networkLines({ nat: 'unreachable', sameNetwork: 'unknown' })
        expect(nat).toContain('no DHT node answered from this network')
        expect(nat).toContain('--team --relay')
        expect(same).toBe('not tested: the DHT could not be reached')
    })

    it('does not claim a result when the test did not get as far as a hole punch', () => {
        expect(networkLines({ nat: 'open', sameNetwork: 'unknown' })[1]).toContain('not tested')
    })

    it('counts only a failed hole punch as a failure of the network', () => {
        expect(sameNetworkFailure(Object.assign(new Error('x'), { code: 'HOLEPUNCH_ABORTED' }))).toBe('fails')
        expect(sameNetworkFailure(Object.assign(new Error('x'), { code: 'REMOTE_NOT_HOLEPUNCHABLE' }))).toBe('fails')
        // The lookup found nobody: the announcement had not spread yet, which says nothing about the network
        expect(sameNetworkFailure(Object.assign(new Error('x'), { code: 'PEER_NOT_FOUND' }))).toBe('unknown')
        expect(sameNetworkFailure(new Error('no code'))).toBe('unknown')
    })
})
