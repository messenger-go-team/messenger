import { WebSocket } from "k6/websockets";
import { setTimeout, clearTimeout } from "k6/timers";
import { randomBytes } from "k6/crypto";
import exec from "k6/execution";
import { Counter, Trend } from "k6/metrics";
import { fixturePairs } from "./fixtures.js";
import { handshake, integer, socketUrl } from "./profile-config.js";

const rate = integer("K6_MESSAGES_PER_SECOND", 2, 1, 200);
const seconds = integer("K6_SEND_SECONDS", 10, 1, 1200);
const pairs = integer("K6_PAIRS", 2, 1, Math.min(fixturePairs.length, rate));
const planned = rate * seconds;
const warmupMs = 4000;
const drainMs = 5000;
const sent = new Counter("messages_sent");
const acked = new Counter("messages_acked");
const delivered = new Counter("messages_delivered");
const missingAck = new Counter("ack_timeouts");
const missingDelivery = new Counter("undelivered_messages");
const errors = new Counter("message_errors");
const ackLatency = new Trend("ack_ms", true);
const deliveryLatency = new Trend("delivery_ms", true);

export const options = {
  scenarios: {
    messages: { executor: "per-vu-iterations", vus: pairs, iterations: 1, maxDuration: (seconds + 30) + "s" },
  },
  thresholds: {
    messages_sent: ["count==" + planned],
    messages_acked: ["count==" + planned],
    messages_delivered: ["count==" + planned],
    ack_timeouts: ["count==0"],
    undelivered_messages: ["count==0"],
    message_errors: ["count==0"],
  },
};

function uuid() {
  const bytes = new Uint8Array(randomBytes(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export default function () {
  const index = exec.vu.idInTest - 1;
  const pair = fixturePairs[index];
  const begin = exec.scenario.startTime + warmupMs;
  const end = begin + seconds * 1000;
  const sockets = [pair.a, pair.b].map((account) =>
    new WebSocket(socketUrl, null, { headers: handshake(account, seconds + 30) }));
  const pending = new Map();
  let slot = index;
  let sendTimer;
  let finished = false;

  function sendNext() {
    if (slot >= planned) return;
    const due = begin + Math.floor(slot * 1000 / rate);
    sendTimer = setTimeout(() => {
      if (Date.now() >= end || sockets.some((s) => s.readyState !== WebSocket.OPEN)) {
        errors.add(1);
        return;
      }
      const id = uuid();
      const frame = {
        type: "message.send",
        id,
        ts: new Date().toISOString(),
        payload: { chat_id: pair.chatId, client_msg_id: uuid(), body: "T154 sample " + slot },
      };
      const wire = JSON.stringify(frame);
      pending.set(frame.payload.client_msg_id, { frame, time: Date.now() });
      sockets[0].send(wire);
      sent.add(1);
      slot += pairs;
      sendNext();
    }, Math.max(0, due - Date.now()));
  }

  sockets.forEach((socket, side) => {
    socket.onmessage = (event) => {
      const receivedAt = Date.now();
      const frame = JSON.parse(event.data);
      const payload = frame.payload ?? {};
      if (frame.type === "error") {
        errors.add(1);
        return;
      }
      const item = pending.get(payload.client_msg_id);
      const kind = side === 0 && frame.type === "message.ack" ? "ack" :
        side === 1 && frame.type === "message.new" ? "delivery" : null;
      if (!item || !kind) return;
      const { chat_id, body } = item.frame.payload;
      if (item[kind] || payload.chat_id !== chat_id || !payload.message_id ||
          !Number.isSafeInteger(payload.seq) || payload.seq <= pair.lastSeq ||
          (kind === "ack" ? frame.id !== item.frame.id : payload.sender_id !== pair.a.id || payload.body !== body)) {
        errors.add(1);
        return;
      }
      if (receivedAt - item.time > drainMs) return;
      item[kind] = { id: payload.message_id, seq: payload.seq, receivedAt };
      if (kind === "ack") {
        acked.add(1);
        ackLatency.add(receivedAt - item.time);
      } else {
        delivered.add(1);
        deliveryLatency.add(receivedAt - item.time);
      }
      if (item.ack && item.delivery && (item.ack.id !== item.delivery.id || item.ack.seq !== item.delivery.seq)) {
        errors.add(1);
      }
    };
    socket.onerror = () => { errors.add(1); };
    socket.onclose = () => { if (!finished) errors.add(1); };
  });

  sendNext();
  setTimeout(() => {
    finished = true;
    clearTimeout(sendTimer);
    for (const item of pending.values()) {
      missingAck.add(item.ack ? 0 : 1);
      missingDelivery.add(item.delivery ? 0 : 1);
      console.info(JSON.stringify({
        kind: "message", pair: index + 1, chatId: pair.chatId, sentAt: item.time,
        body: item.frame.payload.body, ack: item.ack ?? null, delivery: item.delivery ?? null,
      }));
    }
    if (!pending.size) {
      missingAck.add(0);
      missingDelivery.add(0);
    }
    errors.add(0);
    sockets.forEach((socket) => socket.close());
  }, Math.max(0, end + drainMs - Date.now()));
}
