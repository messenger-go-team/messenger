import { describe, expect, it } from 'vitest'
import { peerMember, peerUsername } from '@/features/chats/peerUsername'

const alice = { id: 'a', username: 'alice_1', avatar_version: 'v1' }
const bob = { id: 'b', username: 'bob_2', avatar_version: null }

describe('peerUsername', () => {
  it('returns the other member username', () => {
    expect(peerUsername([alice, bob], 'a')).toBe('bob_2')
    expect(peerUsername([alice, bob], 'b')).toBe('alice_1')
  })

  it('falls back when the current user is missing from members', () => {
    expect(peerUsername([bob], 'a')).toBe('bob_2')
  })

  it('exposes the peer member for avatar wiring', () => {
    expect(peerMember([alice, bob], 'a')).toEqual(bob)
    expect(peerMember([alice, bob], 'b')?.avatar_version).toBe('v1')
  })
})
