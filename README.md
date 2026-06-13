# chat-socket

Standalone WebSocket fan-out server for Nutricare CRM chat. It is deployed
**separately** from the Next app (Neon/serverless can't hold long-lived
WebSockets) and holds **no database** — the Next app is the sole source of
truth and tells this server exactly who should receive each message.

## How it fits together

```
client  ──(WS, ?token=…)──►  chat-socket  ◄──(POST /publish, shared secret)──  Next app
   ▲                              │
   └──────── message.created ─────┘   (fanned out to recipientUserIds only)
```

- **Connect:** the browser fetches a short-lived HMAC token from the Next app
  (`GET /api/chat/socket-token`) and connects to `ws://HOST/ws?token=…`. This
  server verifies the token (no DB) and indexes the socket by `userId`.
- **Publish:** when the Next app writes a message it POSTs
  `{ event, conversationId, recipientUserIds, message }` to `/publish`
  (guarded by `x-publish-secret`). This server forwards the frame to every live
  socket whose `userId` is in `recipientUserIds` (the sender is already
  excluded by the app).
- **Routing by userId, not rooms:** membership lives in the app's DB; embedding
  it here would duplicate that authority. Sending the recipient list per publish
  keeps this server stateless and trivially correct.

## Run

```bash
cd nutricare-chat-socket    # sibling of the Nutritcare_CRM app
cp .env.example .env        # fill in the two secrets
npm install
npm run dev                 # tsx watch (dev)
# or for production:
npm run build && npm run serve
```

Health check: `GET http://localhost:4001/health` → `{ "ok": true, "users": N }`.

## Environment

| Var | Purpose |
|---|---|
| `PORT` | Listen port (default 4001) |
| `CHAT_SOCKET_TOKEN_SECRET` | HMAC secret for connect tokens — **must match** the Next app |
| `CHAT_SOCKET_PUBLISH_SECRET` | Shared secret for `/publish` — **must match** the Next app |

## Matching config in the Next app (`.env`)

```
CHAT_SOCKET_TOKEN_SECRET=<same as here>
CHAT_SOCKET_PUBLISH_SECRET=<same as here>
CHAT_SOCKET_PUBLISH_URL=http://localhost:4001        # server-to-server base URL
NEXT_PUBLIC_CHAT_SOCKET_URL=ws://localhost:4001       # browser connect base URL
```

If these are unset in the Next app, the chat simply runs without realtime
(optimistic UI only) — nothing breaks.
