# Architecture

```
browser ──► gateway ──/api──► API ──────────┐ internal ops
   │           │                            ▼
   │           └──/sync (WebSocket)──► sync 1 ◄──Redis pub/sub──► sync 2 ◄── AI worker ──► Claude
   ▼                                        │                        │            ▲
IndexedDB                                   └──────► Postgres ◄──────┘────────────┘ job queue
```

| Service | File | Job |
|---|---|---|
| Web client | `web/src` | Canvas, local copy of the CRDT, offline cache |
| Gateway | `server/gateway.ts` | Static files, `/api` proxy, WebSockets spread round robin over sync servers |
| API | `server/api.ts` | Accounts, workspaces, roles, links, comments, versions, AI job intake |
| Sync | `server/sync.ts` | The only writer of board content; realtime, presence, persistence |
| Worker | `server/worker.ts` | Runs AI jobs |

`shared/board.ts` defines the board's schema and every edit to it. The browser, the servers and the tests all use that one file.

## How a conflict is resolved

A board is a Yjs document: a map from object id to a map of fields.

- **Different objects or different fields.** Both edits stay. One person can move a note while another recolours it.
- **The same field.** Each field is a last-writer-wins register. If two people set `x` at the same moment, Yjs picks a winner from the client ids, so every replica picks the same one without asking a server.
- **Text.** `text` is a `Y.Text`, a sequence of characters with stable identities. Two people typing in one note keep every character. A `PATCH` that sends a whole string is reduced to the part that differs before it is applied (`setText`).
- **Delete against edit.** Delete wins. The person who deleted can undo, which brings the object back.

Updates can arrive in any order and more than once with the same result. Offline editing needs no special case: on reconnect, client and server exchange state vectors and send each other what is missing.

## How data is stored

1. A sync server collects a board's updates for 20 ms, merges them and inserts one row into `updates`.
2. After the insert succeeds, it answers the REST call, acknowledges the browser (which then shows “Saved”) and publishes the update to Redis. If the server dies earlier, the browser still holds the edit and sends it again on reconnect.
3. At 200 rows, or when the last person leaves, compaction runs in one transaction. It takes a per-board advisory lock, merges the snapshot and those rows into a new snapshot, and deletes exactly the rows it merged. Rows written meanwhile are untouched.
4. Loading a board reads the snapshot and remaining rows in one SQL statement, so it never sees half a compaction.

**Versions** are full copies of the state: named ones, and one every 10 minutes while a board is being edited. Restoring compares the version with the current board and applies the difference as a normal edit, after saving the current state. Open browsers change live, and a restore can itself be reverted.

## Two sync servers

Two people on one board are often on different instances. Each instance holds its own copy of the document and forwards what it receives over Redis.

Redis pub/sub does not replay missed messages, so correctness never depends on it. An instance subscribes before it reads the database, and writers persist before they publish, so an update is in one or the other. After a Redis reconnect, or if an update arrives whose predecessor is missing, the instance reads the board from Postgres again.

## How AI edits stay undoable

1. The API stores a job in Postgres. A worker claims it with `FOR UPDATE SKIP LOCKED`. Progress goes to everyone on the board. If a worker dies, another picks the job up after 90 seconds.
2. Claude returns JSON limited to a schema: themes with note ids, or nodes and edges. It never chooses coordinates or edits the board. `server/layout.ts` checks the ids and computes positions, so a note cannot be lost or placed twice.
3. The worker asks the sync server to apply the result as one transaction. It is an ordinary CRDT edit, so it is stored, synced and merged like any other. It is keyed by job id, so a retry changes nothing.

The usual undo stack lives in the browser that made the edit, and no browser made this one. So the same transaction also writes an entry to an `ai` map in the document: the ids it created, and the old and new position of everything it moved. Any editor's browser can compute the inverse from that. The person who asked can press Ctrl+Z, and everyone else has an Undo button in the message and in the AI panel.

Undo respects later work. A note is moved back only if it is still where the AI put it. Created objects are saved as they were at that moment, so redo keeps edits people made to them. If two people undo at once, both write the same result.

A person's own undo uses `Y.UndoManager` limited to their own transactions, so it never reverts someone else.

## Permissions

A user's role on a board is the stronger of their board role and workspace role. The API checks it on every request. The sync server checks it when a socket opens and refuses document writes from commenters and viewers. When a role changes, that person's sockets are closed and reopen with the new role. Comments live in Postgres rather than the document, because commenters may not write to the document.

Session tokens are random and stored hashed. Passwords use scrypt.

## Known limits

- Every object has a DOM element. Above 500 objects the canvas skips painting distant shapes and stickies, with 500 pixels of overscan. Below 20% zoom, shape and sticky labels are hidden until you zoom in or edit them.
- An editor's browser can write unusual values into the document. Readers ignore anything malformed, but the server does not reject it.
- Comments, history and AI need a connection. Only canvas edits work offline.
- Voice input uses the browser's speech recognition, which Firefox lacks. Chrome sends the audio to Google to transcribe it.
