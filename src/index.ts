import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { loadEnv } from "./env.js";
import { verifySocketToken } from "./token.js";

loadEnv();

const PORT = Number(process.env.PORT ?? 4001);
const TOKEN_SECRET = process.env.CHAT_SOCKET_TOKEN_SECRET ?? "";
const PUBLISH_SECRET = process.env.CHAT_SOCKET_PUBLISH_SECRET ?? "";
const MAX_PUBLISH_BYTES = 1_000_000;
const HEARTBEAT_MS = 30_000;
const MAX_TYPING_RECIPIENTS = 200;
const TYPING_MIN_INTERVAL_MS = 1_000;

if (!TOKEN_SECRET || !PUBLISH_SECRET) {
  console.error(
    "[chat-socket] Missing CHAT_SOCKET_TOKEN_SECRET and/or CHAT_SOCKET_PUBLISH_SECRET"
  );
  process.exit(1);
}

interface AuthedSocket extends WebSocket {
  userId: string;
  isAlive: boolean;
  /** Timestamp of the last accepted typing frame, for per-socket throttling. */
  lastTypingAt: number;
}

// The whole routing table: userId -> live sockets (one per open tab/device).
// No DB, no conversation rooms — the Next app sends the recipient list.
const userSockets = new Map<string, Set<AuthedSocket>>();

type PublishPayload = {
  event: string;
  conversationId: string;
  recipientUserIds: string[];
  message: unknown;
};

/** Send one pre-serialized frame to every live socket of the given users. */
function sendTo(userIds: Iterable<string>, frame: string): void {
  for (const userId of userIds) {
    const sockets = userSockets.get(userId);
    if (!sockets) continue;
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN) socket.send(frame);
    }
  }
}

/** Send to every connected socket — used for presence, which is not per-thread. */
function broadcast(frame: string): void {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(frame);
  }
}

function fanout(payload: PublishPayload): void {
  if (!Array.isArray(payload.recipientUserIds)) return;
  const frame = JSON.stringify({
    type: payload.event,
    conversationId: payload.conversationId,
    message: payload.message,
  });
  sendTo(payload.recipientUserIds, frame);
}

/**
 * Relay an ephemeral typing hint. The client supplies the recipient list (it
 * got the member ids from the app when the thread loaded), but `userId` is
 * stamped from the authenticated socket — a client can never claim to be
 * someone else. Worst case abuse is a phantom "typing…", and the per-socket
 * throttle keeps it from being a fan-out amplifier.
 */
function relayTyping(socket: AuthedSocket, raw: unknown): void {
  if (typeof raw !== "object" || raw === null) return;
  const msg = raw as {
    type?: unknown;
    conversationId?: unknown;
    recipientUserIds?: unknown;
    typing?: unknown;
  };
  if (msg.type !== "typing") return;
  if (typeof msg.conversationId !== "string" || !msg.conversationId) return;
  if (!Array.isArray(msg.recipientUserIds)) return;

  // Throttle "started" frames only. A "stopped" frame is terminal and rare, and
  // dropping it is exactly what leaves a stuck "typing…" on the other screen.
  const typing = msg.typing !== false;
  if (typing) {
    const now = Date.now();
    if (now - socket.lastTypingAt < TYPING_MIN_INTERVAL_MS) return;
    socket.lastTypingAt = now;
  }

  const recipients = msg.recipientUserIds
    .filter((id): id is string => typeof id === "string")
    .slice(0, MAX_TYPING_RECIPIENTS);
  if (recipients.length === 0) return;

  sendTo(
    recipients,
    JSON.stringify({
      type: "typing",
      conversationId: msg.conversationId,
      userId: socket.userId,
      typing,
    })
  );
}

const server = http.createServer((req, res) => {
  // Health probe for the host/load balancer.
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, users: userSockets.size }));
    return;
  }

  // Authoritative publish from the Next app (server-to-server, shared secret).
  if (req.method === "POST" && req.url === "/publish") {
    if (req.headers["x-publish-secret"] !== PUBLISH_SECRET) {
      res.writeHead(401);
      res.end();
      return;
    }
    let raw = "";
    let aborted = false;
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > MAX_PUBLISH_BYTES) {
        aborted = true;
        res.writeHead(413);
        res.end();
        req.destroy();
      }
    });
    req.on("end", () => {
      if (aborted) return;
      try {
        fanout(JSON.parse(raw) as PublishPayload);
        res.writeHead(204);
        res.end();
      } catch {
        res.writeHead(400);
        res.end();
      }
    });
    return;
  }

  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const socket = ws as AuthedSocket;

  // Browsers can't set headers on a WebSocket, so the token rides the query.
  const url = new URL(req.url ?? "", "http://localhost");
  const claims = verifySocketToken(url.searchParams.get("token") ?? "", TOKEN_SECRET);
  if (!claims) {
    socket.close(4001, "unauthorized");
    return;
  }

  socket.userId = claims.userId;
  socket.isAlive = true;
  socket.lastTypingAt = 0;

  let set = userSockets.get(socket.userId);
  const cameOnline = !set || set.size === 0;
  if (!set) {
    set = new Set();
    userSockets.set(socket.userId, set);
  }
  set.add(socket);

  socket.on("pong", () => {
    socket.isAlive = true;
  });
  socket.on("message", (data) => {
    try {
      relayTyping(socket, JSON.parse(data.toString()));
    } catch {
      // ignore malformed frames
    }
  });
  socket.on("close", () => {
    const sockets = userSockets.get(socket.userId);
    if (!sockets) return;
    sockets.delete(socket);
    // Only go offline when the LAST tab/device closes.
    if (sockets.size === 0) {
      userSockets.delete(socket.userId);
      broadcast(
        JSON.stringify({ type: "presence.update", userId: socket.userId, online: false })
      );
    }
  });

  // Seed this socket with who's already online, then tell everyone else about
  // this user — but only on their first connection, not every extra tab.
  socket.send(
    JSON.stringify({ type: "presence.snapshot", userIds: [...userSockets.keys()] })
  );
  socket.send(JSON.stringify({ type: "connected" }));
  if (cameOnline) {
    broadcast(
      JSON.stringify({ type: "presence.update", userId: socket.userId, online: true })
    );
  }
});

// Heartbeat: drop sockets that stopped responding to pings.
const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    const socket = client as AuthedSocket;
    if (!socket.isAlive) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, HEARTBEAT_MS);

wss.on("close", () => clearInterval(heartbeat));

server.listen(PORT, () => {
  console.log(`[chat-socket] listening on :${PORT} (ws path /ws)`);
});

function shutdown() {
  console.log("[chat-socket] shutting down");
  clearInterval(heartbeat);
  for (const client of wss.clients) client.close(1001, "server shutting down");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
