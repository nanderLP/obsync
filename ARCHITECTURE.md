# Design decisions

## Approaches considered

| Approach | Useful property | Decision |
| --- | --- | --- |
| [Obsidian Sync](https://obsidian.md/help/sync/troubleshoot) | Automatically combines concurrent Markdown edits and offers conflict copies. | Keep automatic merging, require explicit review for incompatible binary edits and overlapping passages. |
| [Self-hosted LiveSync](https://github.com/vrtmrz/obsidian-livesync) and [CouchDB replication](https://docs.couchdb.org/en/stable/replication/conflicts.html) | Replicas can retain divergent revisions and later reconcile. LiveSync supports several backends. | Store the last applied version separately from the latest relay version. A single SQLite writer simplifies commit ordering and deployment. Clients do all merging. |
| [Syncthing](https://docs.syncthing.net/users/syncing.html) | Combines watchers, scans, block reuse and verification. | Use notifications plus reconciliation scans and keyed content addressing. The relay can serve devices that are never online simultaneously. |
| Editor-operation CRDT | Excellent fit for real-time editing when operations and actor identity survive every edit. | External editors can replace an entire file, and attachments have no common text operation model. Use snapshots and three-way merge. No in-note identifiers or per-note sidecars. |
| Git-backed vault | Immutable objects, history and three-way merge. | Keep files usable without a Git checkout or executable on mobile. Sync one file independently of unresolved conflicts elsewhere. |

The client uses TypeScript, the [Obsidian mobile-compatible API](https://docs.obsidian.md/plugins/mobile), [requestUrl](https://docs.obsidian.md/Reference/TypeScript%20API/requestUrl), Web Crypto and the BSD-licensed jsdiff array differ. A single Node process owns the [SQLite database](https://nodejs.org/api/sqlite.html). Keep WAL on a persistent local filesystem.

## State and invariants

The client holds a map of current relay entries and a map of versions actually applied locally. A random 128-bit file identity maps to a relative path, byte length and ordered block IDs. The encrypted log encodes deletion as a null entry. The current map omits deleted identities. The log retains their previous versions.

For each identity let B be the applied base, L the observed file, and R the latest committed version. Equality includes path and content. File timestamps help select what to rehash and never choose a winner.

| Condition | Action |
| --- | --- |
| L equals R | Advance the base without transferring content. |
| L equals B | Apply R, including a remote deletion. |
| R equals B | Publish L, including a confirmed local deletion. |
| Both changed | Reconcile path and content independently. Combine a move with a separate edit. Compare each side's edit ranges against B. |
| Overlapping edits | Attempt a smaller word-level merge inside changed lines. Keep unresolved hunks for review. |
| Edit versus deletion, two destinations or incompatible binary contents | Hold that identity at B until a choice is made. Check all three versions again at submission. |

Startup and manual checks hash file contents. Events invalidate touched entries. A physical directory scan runs at least every two minutes during successful polling, with content rehashing staggered by path over one hour. The next successful scan catches up on missed slots after sleep. A missing tracked file requires a direct absence check and two observations at least three seconds apart. A failed scan aborts the round. The scanner never writes a deletion based solely on a stale file list.

## Notification and editor lifecycle

The relay accepts a WebSocket upgrade at `/v1/events` on the same origin as HTTP. A client sends the bearer credential in its first frame, keeping it out of the URL. The relay limits frame size, connections and time to authenticate. After authentication the relay sends `ready:N` with its current sequence and broadcasts `changed:N` only after a successful SQLite commit. A 20-second heartbeat detects dead peers. Reconnects use jittered backoff and receive the current sequence again, covering commits missed during a disconnect.

A notification only triggers the existing pull and verification path. It never advances the local cursor. The scheduler coalesces events and retains the earliest deadline. A newer revision arriving during sync prompts another pass unless that revision has already been verified. Idle polling, foreground checks and local file events work independently of the socket.

The plugin observes Markdown editor changes. During a device switch it requests a native save only for a changed editor whose last saved text still matches disk. It defers a file with unsaved edits during planning, rechecks before applying, and checks editor content again inside `Vault.process`. Conflict handling still uses the saved files and their common base. The socket never streams keystrokes or vault keys.

## Protocol and recovery

1. POST `/v1/pull` with the last sequence and chain hash. The relay checks the anchor. Clients authenticate each consecutive entry against its expected sequence and predecessor. Pages contain only encrypted deltas. A fresh client replays metadata from genesis. A warm idle client makes one request.
2. Match rename events and unique byte-identical moves. Reserve occupied paths. Form batches of up to 512 operations, with a block budget to bound metadata. POST `/v1/missing` and PUT missing blocks to `/v1/chunk/<id>`. Writes are immutable and can be retried. Uncommitted blocks may remain after a failure.
3. Write an encrypted pending plan and prospective commit hash to two verified checkpoint slots. POST `/v1/commit` with the expected previous hash, sealed entry and referenced block IDs. SQLite checks the current tip and existence of blocks under BEGIN IMMEDIATE. WAL with synchronous FULL protects committed transactions. HTTP 409 causes a rebase. A lost response is resolved by comparing the next log hash with the saved receipt.
4. Downloads authenticate each block and reuse matching local blocks. Interrupted multi-block transfers save ciphertext in the private state directory. Retries authenticate this cache and refetch damaged blocks. Existing text uses [Vault.process](https://docs.obsidian.md/Plugins/Vault) with an equality check and a recovery copy. Other replacements verify a private stage before moving aside the old file and installing the new one. A pending stage can finish offline after a crash. The adapter exposes no general filesystem transaction or fsync. Recovery operates per file.
5. Save the new applied bases and cursor in mirrored authenticated checkpoints. Partial work is replayable. If a local file changes while downloading, preserve the edit and reconcile again. A broken checkpoint pair triggers conservative reconstruction. Losing all tracking metadata also loses move provenance and the previous rollback anchor.

## Encryption and threat model

Generate a distinct random 256-bit vault key for each relay. HKDF-SHA-256 derives separate AES-256-GCM and HMAC-SHA-256 keys. Each encryption uses a fresh random 96-bit nonce. [AES-GCM associated data](https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams) binds ciphertext to a block identifier, log sequence and predecessor, or local checkpoint purpose. A block ID is an HMAC of its exact bytes. The chain hash is SHA-256 over the base64 sealed entry. Names, file identifiers, relationships inside the manifest and note contents remain encrypted.

The hosting machine can observe access tokens, clients, traffic volume, timing, block lengths, block equality and per-commit block sets. HTTPS protects the bearer token. The relay cannot forge authenticated entries without the vault key. A malicious host can withhold data, present different valid prefixes to different devices, destroy history or deny service. Existing checkpoints pin history, but a fresh install has no independent witness. All devices with the vault key are trusted writers. Rotate the access token for simple credential changes. If a vault key leaks, create a fresh relay and key from a verified clean vault. Previously disclosed ciphertext cannot be revoked.

Plaintext files and recovery copies are available to the OS and other plugins with vault access. Protect devices and backups accordingly.

## Selective configuration sync in 0.3.0

A separate configuration pass shares the relay, vault keys, encrypted blocks and revision chain. Each configuration commit carries an empty ordinary `changes` array and an encrypted `configChanges` array. The server verifies all referenced blocks. Older clients read the empty array and advance normally. Device and configuration-directory specific checkpoint slots store a separate cursor, applied bases, remote inventory, installed IDs and pending operations. This permits later opt-in even when a note-only client has already consumed configuration commits.

Configuration identities are fixed logical names relative to `vault.configDir`. Only paths in `src/config-files.ts` are representable. No arbitrary hidden paths, rename detection, user-selected destinations or suffixing are allowed. The scanner ignores unsupported and excluded plugins. The shared active list is projected onto installed, compatible plugins, preserving local entries like Obsync and remote entries unavailable here. A newly installed plugin joins the next pass for activation and data. A local change or absence needs two stable samples three seconds apart. The client reuses settings and package references only while stamps, plugin schema version, baseline and remote version agree. Enabled plugin lists depend on current membership and are always recomputed. The same hourly schedule applies to cached settings. The configuration pass can skip a duplicate pull only when its sequence and hash match the freshly verified note cursor and there is no outstanding receipt.

The field rules in `src/config-files.ts` project plugin JSON onto its shared fields before hashing and merging. ZotFlow keeps the top-level `viewStates` field locally. A legacy checkpoint with identical shared content retains its original relay reference. Incoming writes restore the current local fields before staging and verify the full original bytes before replacement. Deleting shared data can leave a local-only file, which represents absence in the shared projection.

Object keys are sorted before hashing. Three-way JSON reconciliation distinguishes deletion from null and handles recursively nested object keys. Independent additions merge. On first pairing only, an existing relay property takes precedence on an ambiguous collision. With a base, conflicting properties use escaped JSON Pointer paths and choices are applied only against matching base, local and relay versions. Arrays are indivisible except for known active lists. CSS snippets reuse the text merger. Versions accompany plugin data to defer incompatible schemas.

A release is a single encrypted, content-addressed array of UTF-8 members in fixed order. Only the local allowlist defines destination names. Installs verify the package and each private stage, record the operation group in the mirrored journal and check the physical originals again. The installer moves the old manifest aside first and installs the new manifest last. It can resume acknowledged operations before contacting the relay. The adapter has no multi-file transaction. Concurrent external writes and a crash can still interrupt an install, so retain recovery copies. A separate setting controls individual code approval. Automatic installation trusts every paired writer and does not verify a plugin author's identity.

## Staged Obsync releases in 0.4.0

A separate optional encrypted `update` field carries a single package reference. Versions through 0.3.1 ignore it and still process all ordinary configuration changes. The relay checks the referenced blocks as part of the same commit. The regular configuration allowlist still rejects Obsync. Only the updater handles its exact three-file package. Self-removal, connection settings and activation are outside its scope.

The updater uses plugin sync preferences, compatibility checks, approval decisions, verified stages and the existing checkpoint journal. A version-bound build checksum detects mixed copies. It is not a publisher signature. Only higher versions install. Backups precede replacement, with the manifest last. Desktop uses a temporary sibling and rename per file. Mobile uses the adapter's guarded process operation. The journal handles interruption between replacements. A torn mobile write that prevents plugin startup can require manual recovery. Obsidian loads the new code on restart.
