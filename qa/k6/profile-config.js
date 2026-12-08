export function integer(name, fallback, min, max) {
  const value = __ENV[name] ?? String(fallback);
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(name + " must be an integer between " + min + " and " + max);
  }
  return parsed;
}

const baseUrl = __ENV.BASE_URL;
if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(baseUrl ?? "")) {
  throw new Error("Use BASE_URL=http://127.0.0.1:<port> of the isolated Compose project");
}
export const socketUrl = "ws" + baseUrl.slice(4) + "/ws";

export function handshake(account, requiredSeconds) {
  if (account.expiresAt <= Date.now() + requiredSeconds * 1000) {
    throw new Error("Prepare fresh fixtures with enough TTL for the entire profile");
  }
  return {
    Origin: baseUrl,
    "Sec-WebSocket-Protocol": "messenger.v1, bearer." + account.accessToken,
  };
}
