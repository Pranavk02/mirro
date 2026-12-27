# Mirro

An infinite whiteboard that many people edit at once. Edits merge without conflicts, including edits made offline, and an AI facilitator groups sticky notes, draws diagrams from text and summarises the board.

## Run it

Needs Node 24 or later. Nothing else: without `DATABASE_URL` and `REDIS_URL` it starts its own local Postgres and Redis.

```bash
npm ci && npm run test:setup   # the second part compiles a local Redis, once
npm run build
EVAL_HOOKS=1 npm start         # http://localhost:3000
```

With Docker, one container per service: `EVAL_HOOKS=1 docker compose up --build`.

For AI, copy `.env.example` to `.env` and set `ANTHROPIC_API_KEY`. Without it everything else works, and the AI panel says it is off.

## What it does

| | |
|---|---|
| Permissions | Accounts, workspaces, boards; owner, editor, commenter and viewer roles checked on the server for HTTP and for every WebSocket write; share links that let guests join |
| Canvas | Pan, zoom, pinch; stickies, rectangles, ellipses, text, connectors, frames; select, move, resize, duplicate, copy between boards; undo and redo per user |
| Realtime | Yjs sync, live cursors, names and selections, character-level merging of text |
| Offline | Boards open and stay editable with no network, then merge on reconnect |
| History | Named and automatic versions; restoring is a live edit, and saves the previous state first |
| Comments | Threads on objects, @mentions, live notifications |
| AI | Cluster notes, text to diagram, board summary with action items: queued, with progress, synced, undoable by any editor |
| Extras | PNG, SVG and PDF export; retro and user journey templates; voice to sticky notes; AI design critique as comments; two sync servers joined by Redis |

## Test hooks

Set `EVAL_HOOKS=1`. `POST /api/eval/session` returns `board_id`, `owner_token`, `editor_token`, `commenter_token` and `viewer_token`. The object endpoints are always on:

```
GET    /api/boards/{board_id}/objects
POST   /api/boards/{board_id}/objects          {"type","x","y","w","h","text"}  ->  {"id"}
PATCH  /api/boards/{board_id}/objects/{id}     any of x y w h z text color from to
DELETE /api/boards/{board_id}/objects/{id}
```

To open that board in a browser as one of the users, go to `/board/{board_id}?token={token}`. The token stays in that tab, so different roles can be open side by side. The board element carries `data-loaded`, `data-status`, `data-role` and `data-count`, and each object has `data-id` and `data-type`.

## Tests

```bash
npm test           # CRDT and layout units, then the API and sockets against the real services
npm run test:e2e   # Playwright; run `npx playwright install chromium` first
```

The suites start real Postgres, Redis, two sync servers and a worker. They cover the full role matrix, 10 sockets plus 200 REST writes on two instances, six separate browsers editing at once, offline edits across a page reload, killing a sync server mid-write, and load time and pan smoothness at 2,000 objects. `AI_STUB=1` replaces Claude with fixed answers, so tests cost nothing; it is never used unless set.

## Deploy

`render.yaml` is a Render blueprint. Any host that runs a Dockerfile and supports WebSockets works: supply Postgres, Redis and the variables in `.env.example`. The image's default command runs every service in one container and restarts any that exits. To scale, run the services separately as `docker-compose.yml` does.

How it works inside: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
