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

if (!TOKEN_SECRET || !PUBLISH_SECRET) {
  console.error(
    "[chat-socket] Missing CHAT_SOCKET_TOKEN_SECRET and/or CHAT_SOCKET_PUBLISH_SECRET"
  );
  process.exit(1);
}

interface AuthedSocket extends WebSocket {
  userId: string;
  isAlive: boolean;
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

function fanout(payload: PublishPayload): void {
  if (!Array.isArray(payload.recipientUserIds)) return;
  const frame = JSON.stringify({
    type: payload.event,
    conversationId: payload.conversationId,
    message: payload.message,
  });
  for (const userId of payload.recipientUserIds) {
    const sockets = userSockets.get(userId);
    if (!sockets) continue;
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN) socket.send(frame);
    }
  }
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

  let set = userSockets.get(socket.userId);
  if (!set) {
    set = new Set();
    userSockets.set(socket.userId, set);
  }
  set.add(socket);

  socket.on("pong", () => {
    socket.isAlive = true;
  });
  // Clients are receive-only for now; ignore anything they send.
  socket.on("message", () => {});
  socket.on("close", () => {
    const sockets = userSockets.get(socket.userId);
    if (!sockets) return;
    sockets.delete(socket);
    if (sockets.size === 0) userSockets.delete(socket.userId);
  });

  socket.send(JSON.stringify({ type: "connected" }));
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
