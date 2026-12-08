import ws from "k6/ws";
import exec from "k6/execution";
import { check } from "k6";
import { Counter, Trend } from "k6/metrics";
import { fixturePairs } from "./fixtures.js";
import { handshake, integer, socketUrl } from "./profile-config.js";

const connections = integer("K6_CONNECTIONS", 4, 1, 2000);
const hold = integer("K6_HOLD_SECONDS", 32, 30, 1800);
if (fixturePairs.length * 2 < connections) throw new Error("Not enough fixture accounts");

const heartbeats = new Counter("server_pings");
const lifetime = new Trend("connection_lifetime_ms", true);

export const options = {
  scenarios: {
    connections: { executor: "per-vu-iterations", vus: connections, iterations: 1, maxDuration: (hold + 30) + "s" },
  },
  thresholds: { checks: ["rate==1"], iterations: ["count==" + connections], server_pings: ["count>=" + connections] },
};

export default function () {
  const index = exec.vu.idInTest - 1;
  const account = fixturePairs[Math.floor(index / 2)][index % 2 === 0 ? "a" : "b"];
  let openedAt = 0;
  let closedAt = 0;
  let pings = 0;
  let completed = false;
  let socketError = false;
  const response = ws.connect(socketUrl, { headers: handshake(account, hold + 30) }, (socket) => {
    socket.on("open", () => {
      openedAt = Date.now();
      socket.setTimeout(() => {
        completed = true;
        closedAt = Date.now();
        socket.close();
      }, hold * 1000);
    });
    socket.on("ping", () => {
      pings++;
      heartbeats.add(1);
    });
    socket.on("error", () => { socketError = true; });
  });
  const duration = completed ? closedAt - openedAt : 0;
  lifetime.add(duration);
  check(response, {
    "WS handshake 101": (r) => r.status === 101,
    "server heartbeat and full hold": () => completed && pings > 0 && !socketError,
  });
  console.info(JSON.stringify({ kind: "connection", vu: index + 1, openedAt, closedAt, pings, duration }));
}
