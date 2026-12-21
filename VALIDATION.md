# Release validation

## Automated coverage

Run `npm run build` and `npm test`. The tests use isolated relay instances, deterministic memory disks for fault injection and temporary filesystem vaults for a smoke test of the actual bundle. The Obsidian API in that smoke test is a test double. The suite covers authenticated WebSocket notifications, reconnects, fallback polling, unsaved editors, focus changes, concurrent uploads, file-scoped merging, rename provenance, stale review choices, deletion grace, binary conflicts, idle requests, block reuse, batching, interrupted staging, lost responses, edit races, damaged checkpoints, secret mismatch, chain rollback, tampering and restoration.

## Device checks still required

Run the following on disposable vaults before trusting a release. Record the OS, Obsidian version, vault size and outcome. Include at least one desktop, an iPhone or iPad, and Android. Use a fresh relay, a trusted TLS endpoint and two devices A and B. Keep a separate copy of the input files.

| Exercise | Expected result |
| --- | --- |
| Pair A with a Markdown file, an empty file, a non-ASCII path and a multi-block PDF. Pair empty B. | File paths and byte hashes match. No hidden or configuration files transfer. |
| Leave the same note open on both devices. Edit on A, switch away, then wait on B without tapping Sync. | A saved edit arrives promptly on B, with no conflict or second version. |
| Start typing on B while A changes that note and another file. | The unsaved draft stays intact. The unrelated file arrives. After B saves, independent changes merge. |
| Block WebSocket upgrades while allowing HTTP, then re-enable them. | Polling continues. Live notifications resume automatically. No reconfiguration is needed. |
| Put B in airplane mode, edit a note and restart Obsidian offline. Edit a different file on A. Reconnect B and foreground Obsidian. | Both changes arrive without a review. |
| Change different paragraphs offline, then edit two identical lines differently on each device. | Disjoint edits combine. Overlaps show a passage selector. Resolve one from each side. Both final notes match. |
| Rename a folder on A and edit one of its notes on B. | The moved path contains the edit. Verify any link updates produced by Obsidian. |
| Delete on A and edit on B. Replace a PDF with different files on both sides. | Neither conflict silently discards a version. Test separate-copy recovery and explicit deletion. |
| Modify files outside Obsidian and change a note while a download is active. | Changes are picked up by events or rescanning. Contents remain present or available for review. |
| Suspend the app during a large transfer. Kill and reopen it. Stop and restart the relay during an upload. | Sync resumes. Verify every hash, then run another sync and confirm no repeated writes. |
| Disable the plugin, back up and damage one checkpoint, restart, then repeat with both checkpoints damaged. | The first run uses the mirror. The second reconstructs without propagating missing files as deletions. |
| Recover a deleted file from history. Restore a database snapshot to a second isolated relay. | The recovered copy and the restored vault match the known versions. |
| Test a nearly full device and a large vault. | Check disk use, memory, interaction latency, recovery copies and relay growth. Verify that write failures are visible and recoverable. |

Keep failures and the corresponding encrypted snapshots for investigation. Never share keys, bearer tokens or private vault contents in bug reports.

## Settings and plugin sync

Configuration tests use simulated vaults for JSON conflicts, three restarts without repeat writes, unsupported plugins, approval, removal, staging interruptions, concurrent commits, stale decisions and malformed settings. The filesystem test loads the bundled plugin in two settings-enabled vaults and a third note-only vault. Set `OBSYNC_LEGACY_BUNDLE` to a trusted local 0.2.x main.js when running `npm test` to exercise the old reader on the third vault.

Repeat the following checks on disposable real vaults with the same relay. These checks are still required on desktop, iOS and Android.

1. Opt in on desktop first. Install and enable Linter, change a rule, select a theme and add a snippet. Wait for sync, then opt in on mobile and restart when prompted. Verify the rule, active list, theme and snippet. Verify Obsync still connects and each workspace is unchanged.
2. Change independent Linter rules offline. Reconnect and verify both rules on both devices after restart. Change the same property differently and verify only that property requires a decision. Open and close each vault several times and check that unchanged settings create no history.
3. Exclude a plugin, disable hotkey sync and install a desktop-only plugin on desktop. Verify the other device retains its local choices without removing anything on desktop. Enable individual approval and decline an update. Verify the shared version survives.
4. Interrupt a package replacement and reopen the receiving vault offline. Check that the manifest, JavaScript and CSS belong to one release. Confirm a remote uninstall, inspect the retained data and recover the old package into the private recovery directory.
