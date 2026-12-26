# ZotCloud for Zotero

ZotCloud synchronizes your Zotero library with your own WebDAV server or a supported cloud account.

![ZotCloud overview](docs/images/zotcloud-overview.png)

## What it can synchronize

- Library metadata
- Attachments
- Notes
- PDF annotations

## Storage providers

ZotCloud supports WebDAV, Google Drive, Dropbox, and pCloud. You can set the synchronization interval (or choose manual only), the maximum file size, synchronization at startup, and synchronization after local changes.

![ZotCloud providers](docs/images/zotcloud-providers.png)

Until you change them, attachments, notes and annotations are synchronized, synchronization runs at startup, after changes and every 5 minutes, and files larger than 100 MB are skipped. The cloud folder setting applies to providers you connect afterwards.

**Encryption is not available yet.** Everything ZotCloud uploads (library data, notes and files) is stored unencrypted in your cloud folder, readable by whoever can read that folder. The setting is shown but cannot be switched on.

Naming and folder patterns can use fields such as author, year, title, journal, and item type.

![ZotCloud settings](docs/images/zotcloud-settings.png)

The built-in browser shows files, linked Zotero items, devices, and synchronization history. The settings are under **Tools > ZotCloud Settings** and in Zotero's own settings. The interface is in English and Romanian.

**Push local → Cloud**, **Pull Cloud → Local**, **Delete cloud data** and **Disconnect** ask for confirmation first. Push and Delete remove data from the cloud that may exist nowhere else.

## Background transfers

Synchronization runs in the background and never opens a window by itself. The toolbar indicator shows progress and problems. Open **Tools > ZotCloud - Transfer Progress** (or the `⋯` button next to the indicator) for active files, the journal, errors, **Cancel** and **Retry failed**. Cancel also pauses automatic synchronization until you resume it or restart Zotero.

## Conflicts

When the same value was changed on two computers, nothing is overwritten on either: each keeps its own
version and records a conflict. The toolbar shows how many wait for a decision. Click that number, or
Tools → ZotCloud Conflicts, to compare the two versions and keep one, the other or (where possible) both.
The version not kept can be restored later. The window never opens by itself.

## Installation

1. Download the latest `.xpi` from [Releases](https://github.com/sorinhostiuc/zotero-zotcloud/releases/latest).
2. In Zotero, open **Tools > Plugins**.
3. Choose **Install Plugin From File**, select the `.xpi`, and restart Zotero if asked.

ZotCloud supports Zotero 7 to 11. Disabling or updating it takes effect without restarting Zotero.

## Uninstalling

Removing the add-on stops synchronization and removes its interface. It does not delete anything by itself. These remain, and you may remove them by hand:

- the files in your cloud folder;
- preferences starting with `extensions.zotero.extensions.zotcloud.` (in **Settings > Advanced > Config Editor**);
- saved sign-in data: passwords saved by ZotCloud appear in Zotero's password store, and earlier versions also kept the WebDAV password or sign-in tokens in the preferences above. Disconnect each provider before uninstalling;
- the tables `zotcloudChangeLog` and `zotcloudPendingDownloads` in `zotero.sqlite`, and `zotcloud-apply-errors.log` in the data directory.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
```

## License

[MIT](LICENSE)
