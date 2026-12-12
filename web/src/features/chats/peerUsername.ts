import type { UserSummary } from '@/api/auth'

/** Участник-собеседник в личном чате (не текущий пользователь). */
export function peerMember(
  members: UserSummary[],
  currentUserId: string,
): UserSummary | undefined {
  return members.find((member) => member.id !== currentUserId) ?? members[0]
}

/** Username собеседника в личном чате; для текущего пользователя не подходит. */
export function peerUsername(members: UserSummary[], currentUserId: string): string {
  return peerMember(members, currentUserId)?.username ?? 'Чат'
}
