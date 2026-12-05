const tabId = crypto.randomUUID?.() ?? Math.random().toString(36)
const READ_COMMITTED = 'read-committed'

function openChannel(userId: string, sessionEpoch: number): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null
  try {
    return new BroadcastChannel(`messenger:chat-read:${userId}:${sessionEpoch}`)
  } catch {
    return null
  }
}

export function subscribeToRemoteReads(
  userId: string,
  sessionEpoch: number,
  onReadCommitted: () => void,
): (() => void) | undefined {
  const channel = openChannel(userId, sessionEpoch)
  if (!channel) return
  channel.onmessage = ({ data }) => {
    if (data?.type === READ_COMMITTED && typeof data.tabId === 'string' && data.tabId !== tabId) {
      onReadCommitted()
    }
  }
  return () => channel.close()
}

export function broadcastReadCommitted(userId: string, sessionEpoch: number): void {
  const channel = openChannel(userId, sessionEpoch)
  if (!channel) return
  channel.postMessage({ type: READ_COMMITTED, tabId })
  channel.close()
}
