# Obsync

An offline-first Obsidian community plugin and a self-hosted, single-vault relay. Edit ordinary files in Obsidian or another editor. Devices can be offline at different times. The next sync reconciles their saved files through encrypted history.

**Preview release.** Start with a copy of your vault. Automated tests use an Obsidian host simulation, real filesystem directories, HTTP and SQLite. Real desktop, iOS and Android validation and an independent security review are still outstanding. Keep independent backups.

## Deploy one relay per vault

Use a machine with Docker Compose and a persistent local disk. Use the entire relay archive, including `.dockerignore`, `compose.yaml`, both package files and `server/`. From a fresh project directory, create a private access token once and start the relay.

```sh
umask 077
printf 'OBSYNC_TOKEN=%s\n' "$(openssl rand -hex 32)" > .env
docker compose up -d --build
docker compose logs obsync
```

**Upgrading from 0.1.0** — Extract the relay archive into the existing Compose project. Keep the same project name, volume, `.env` and vault key. Run `docker compose up -d --build`, then replace the plugin files on each device and reload Obsidian. Existing history and checkpoints are compatible. Older clients and clients on an older relay can still poll.

Keep the existing `.env` when upgrading. The container runs as an unprivileged user with a read-only root filesystem and a named volume mounted at `/data`. Inspect the access token in your private `.env` when pairing devices.

The published port is loopback-only. For desktop testing on the same host, use `http://127.0.0.1:8787`. For phones or other computers, point a DNS name to this machine and terminate HTTPS with a trusted certificate. For example, with Caddy running on the host, use this site block, replacing the hostname.

```caddyfile
sync.example.org {
    reverse_proxy 127.0.0.1:8787
}
```

Use the final HTTPS URL without redirects. Forward Authorization, allow requests up to 8 MiB and support WebSocket upgrades at `/v1/events`. The plugin derives the WSS address from your HTTPS URL. No extra port is needed. Keep access logs private and limit requests and storage at your reverse proxy. The protocol is authenticated with a shared bearer token. A holder can consume storage or block synchronization. Never reuse that token for the vault encryption key.

For a non-container installation, run `npm ci --omit=dev --ignore-scripts` in the project root, set `OBSYNC_TOKEN` in the environment and run `node server/index.mjs` with Node 24+. Defaults are `127.0.0.1`, port `8787` and `./obsync.sqlite`. Override with `HOST`, `PORT` and `OBSYNC_DB`.

## Connect desktop and mobile

1. Use Obsidian 1.11.4 or newer with Web Crypto. Back up your files and stop any other sync service targeting this vault.
2. Unzip the distribution into the vault’s `.obsidian/plugins/` directory, producing `.obsidian/plugins/obsync/main.js`, `manifest.json`, `styles.css` and the bundled license. Use a file manager or transfer the plugin folder to mobile. Enable community plugins and enable **Obsync**.
3. In **Settings → Obsync**, enter the relay URL and access token. On the first device select **Generate** for the vault key. Save this separate 64-character key in a password manager before proceeding. The key is required to recover every version. Obsync stores both secrets through Obsidian SecretStorage.
4. Turn on **Automatic sync** and **Save settings**. Keep the app open for the initial transfer. Use **Sync now** to check progress and force a rescan. Wait for the first vault to finish before adding another device.
5. On each additional device use a new local vault, the same relay URL, token and **the same vault key**. An existing vault also works, but unrelated files will be combined and differing versions of the same path will need review. Avoid copying device state between vaults.

## Switching between devices

Leave both vaults open. Once Obsidian saves a change, the plugin schedules sync within 250 ms. After the relay commits the change, connected devices receive a revision number and immediately check for updates. Actual transfer time depends on file size and network conditions. A second device simply displaying a note does not create an edit.

When the window loses focus or goes into the background, Obsync tries to save changed Markdown editors through Obsidian before syncing. It skips a forced save if the underlying file has diverged from the editor’s saved version. Incoming updates to an unsaved note wait for a save. Other files can continue. Switching back, foregrounding the app and regaining connectivity trigger an immediate check. Mobile operating systems can suspend the app before a save or upload finishes. Let the first device finish syncing before continuing the same note elsewhere.

Open **Settings → Obsync** to check whether live notifications are connected. If WebSockets are unavailable, HTTP sync still works. The plugin retries the connection with backoff and continues 30-second idle polls even while connected. Saved offline edits remain on disk and sync on reconnect. Several offline edits to one file can produce one published version.

## Review and recover

- Open **Obsync → Review changes** from the command palette, the desktop status item or the ribbon when a conflict is pending. Select a passage, combine versions or edit the result. Uncontested text is preserved. Choose a destination for different renames. Whole-file choices also cover deletion versus editing and binary attachments. **Save relay copy separately** lets you inspect a second file first. If either side changed during review, reopen the review.
- Use **Recover a version** to search published history, including deleted paths. Restoring writes to a new `Recovered/<id>/` folder. This copy syncs like any other visible file.
- The private `.obsync-recovery/` directory holds local plaintext originals from replacements and deletions. A subdirectory preserves the original relative path. Retain it when recovering from interruptions. The plugin never automatically purges these copies or published history. Monitor disk usage on devices and relay.
- If one checkpoint is damaged, the plugin uses its authenticated mirror. If both are unreadable as encrypted records, it reconstructs the remote inventory and compares it with visible files without inferring any local deletions. Missing files may return, including previously deleted files. Divergent copies may need review. Do not remove checkpoints to clear a normal conflict.
- If the relay has rolled back, stop syncing and preserve all device files, recovery directories and relay backups. Recover the latest consistent database. If only an older backup exists, open it as a separate relay with a fresh empty vault, recover missing versions, and reconcile copies before switching devices. Existing checkpoints reject an inconsistent history.

## Backup

Keep an off-host backup of the SQLite database and a separate copy of the vault key. For a live container, the following uses SQLite's online backup API. Change the backup filename for repeated snapshots. Keep enough free space for the extra database.

```sh
docker compose exec -T obsync node --input-type=module -e '
  import { DatabaseSync, backup } from "node:sqlite"
  const db = new DatabaseSync(process.env.OBSYNC_DB)
  await backup(db, "/data/snapshot.sqlite")
  db.close()
'
docker compose cp obsync:/data/snapshot.sqlite ./snapshot.sqlite
```

To test recovery, start a separate local relay using a copy of that snapshot as `OBSYNC_DB`, a fresh token and a different port. Connect a scratch vault with the original vault key. Check notes and attachments against known originals. Copying a live database file alone can miss committed WAL data. Removing the Compose volume deletes server history.

## Scope and limits

- Sync covers regular visible files, including Markdown, canvas files and attachments. Dot paths, plugin state, Obsidian configuration and empty directories are excluded. Folders are created as needed. Empty folders may remain. Avoid symlinks, overlapping vaults, case-only duplicates and names invalid on another platform. A file blocking a folder, unsupported name or unsafe normalization can stop a scan until renamed.
- Three-way merge applies to valid UTF-8 `.md`, `.markdown` and `.txt` up to 2 MiB. Larger files and other formats use whole-version review for concurrent content changes. Merge is syntactic. Review linked changes, Markdown semantics and YAML when important.
- A rename event provides identity even with edits. Without an event, unique unchanged content can identify a move. A simultaneous rename and rewrite while Obsidian is closed can appear as a creation and deletion. Ambiguous identical copies cannot always be distinguished. Two identities competing for one path get distinct suffixed names.
- Blocks are 1 MiB. Interrupted multi-block downloads retain encrypted partial data until assembly completes. The Obsidian adapter reads and writes whole files in memory. Large attachments must fit in device memory along with staging buffers and require local disk space for recovery. A newly paired device scans encrypted metadata history and fetches current content. History grows indefinitely.
- The plugin cannot guarantee protection against a failed disk, an external writer racing the final filesystem rename, files lost before the first sync, simultaneous loss of all copies, or a compromised endpoint. No plugin can flush unsaved editor buffers after a power failure.

## Build and verify

Use Node 24+ and npm in the source directory.

```sh
npm ci
npm run build
npm test
```

The installable folder is `dist/obsync/`. The relay uses the pinned `ws` package. The plugin uses the host WebSocket API. Tests bind only temporary loopback ports. See [architecture and research](ARCHITECTURE.md) and [device validation](VALIDATION.md).
