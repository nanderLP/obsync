# Obsync

An offline-first Obsidian community plugin and a self-hosted, single-vault relay. Edit ordinary files in Obsidian or another editor. Devices can be offline at different times. The next sync reconciles their saved files through encrypted history.

**Preview release.** Start with a copy of your vault. Automated tests use an Obsidian host simulation, real filesystem directories, HTTP and SQLite. Real desktop, iOS and Android validation and an independent security review are still outstanding. Keep independent backups.

**Self-updates from 0.4.0** — Install the complete `dist/obsync` release once on each device. With **Sync settings and plugins** and **Installed community plugins** enabled, install a newer build on one device. The other devices receive it through the existing relay. Restart Obsidian when prompted. Running code stays loaded until restart. This uses the same trust and individual approval settings as other community plugins. To opt out, add `obsync` to **Excluded plugin IDs**. An older client can still sync normally but cannot update itself.

The updater checks file consistency, compatibility and version order. It accepts only a higher three-part version. The build checksum detects incomplete copies. Anyone with vault write access can supply code, so only pair trusted devices. For recovery, reinstall a complete build from a trusted copy. Local backups are in `.obsync-recovery/`. No relay upgrade is required.

**Upgrading to 0.3.1** — Update each device that syncs settings. ZotFlow reading positions, zoom and other `viewStates` entries stay on the device. Other ZotFlow preferences and themes still sync. Older clients can still publish reading positions. Older encrypted history stays intact. No relay or checkpoint changes are needed.

Automatic sync uses file events, live relay hints and a 30-second fallback. Directory checks catch missed file events about every two minutes. Content checks rotate over an hour of continuous polling, so an external edit that preserves all file timestamps and size and emits no event may take up to an hour plus the next poll. Startup and **Sync now and check all files** still check the entire vault.

**Upgrading from 0.2.x** — Install the current plugin on each device and reload Obsidian. Keep the existing relay, vault key and local checkpoints. The 0.2.x plugin can continue to sync notes on the same relay. Settings sync is opt-in on each device.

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

## Sync settings and plugins

On the device with your preferred setup, turn on **Settings → Obsync → Sync settings and plugins**, then **Save settings**. Wait for **Synced** and repeat on each trusted device. This one switch covers compatible community plugins, their enabled state and settings, general settings, hotkeys, appearance, supported core plugins, themes and CSS snippets. All categories start selected. Workspaces, Obsync activation and connection details, arbitrary plugin files and other hidden paths stay local.

**Only enable this for trusted vaults.** A device with the vault key and relay access can distribute executable plugin code to your devices. Incoming installs and updates are automatic by default. Under **Customize settings sync on this device**, you can require individual approval, disable categories or exclude plugin IDs (folder names such as `obsidian-linter`). Exclusions cover installation, activation and settings. Some plugins store secrets, local paths or frequently changing data in `data.json`. Exclude those plugins before the first sync. Turning off sync does not erase previously published history or private recovery copies.

- Each device uses its own Obsidian configuration folder. The first sync combines independent JSON properties and enabled lists. If the same property already has different values with no shared history, the existing relay value wins and a private recovery copy preserves the local file. Start with the device whose settings you prefer.
- Later edits to independent properties merge automatically. Formatting and object key order do not trigger sync. If the same property changed differently, **Review changes** shows the common value and both edits. Choose only the disputed values. Arrays other than recognized membership lists are reviewed as a unit. Invalid local settings stay untouched until repaired. Other files continue syncing.
- Obsync scans configuration during sync, including foreground checks and idle polls. A local change must remain stable across two observations at least three seconds apart. Keep the app open until sync finishes. Some plugins retain settings in memory. Restart Obsidian when prompted to load installed plugins and settings. Obsync does not force a restart or execute downloaded code itself.
- Standard plugin releases contain `manifest.json`, `main.js` and optional `styles.css`. Themes contain `manifest.json` and `theme.css`. Other package assets and private plugin databases are outside the sync scope. Desktop-only plugins stay off mobile. Obsync skips packages that require a newer app and waits for compatible plugin settings. If two releases compete, the higher three-part numeric version wins. Different builds with the same version require review.
- Removing a package on one device prompts for confirmation on other devices. Accepting removes managed package files and leaves plugin data intact. **Recover a version** saves configuration copies under `.obsync-recovery/`, outside the active configuration folder. A restored package is unpacked there for inspection.

## Check sync progress

The desktop status bar shows the current step and counts, such as **Scanning 240/800 files**. Open **Settings → Obsync** on desktop or mobile to see a live progress bar and the current file path. You can leave the panel open throughout the transfer.

Counts show completed work for the current step. Uploads count only missing blocks in this batch, so identical files can share one upload. Large downloads show blocks for the current file. Between batches, Obsync shows how many files are pending. Wait for **Synced** and a time before switching devices.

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

- Sync covers regular visible files, including Markdown, canvas files and attachments. The ordinary file scanner excludes dot paths, Obsidian configuration and empty directories. The optional settings scanner handles only the categories described above. Folders are created as needed. Empty folders may remain. Avoid symlinks, overlapping vaults, case-only duplicates and names invalid on another platform. A file blocking a folder, unsupported name or unsafe normalization can stop a scan until renamed.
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
