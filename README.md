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

Naming and folder patterns can use fields such as author, year, title, journal, and item type. They have no effect on an encrypted folder.

![ZotCloud settings](docs/images/zotcloud-settings.png)

The built-in browser shows files, linked Zotero items, devices, and synchronization history. The settings are under **Tools > ZotCloud Settings** and in Zotero's own settings. The interface is in English and Romanian.

**Push local → Cloud**, **Pull Cloud → Local**, **Delete cloud data** and **Disconnect** ask for confirmation first. Push and Delete remove data from the cloud that may exist nowhere else.

## Encryption

When you connect a cloud folder you can choose to encrypt it with a passphrase. Library data, notes, files and all names are then encrypted on your computer (AES-256-GCM) before upload, and checked after download. Without this choice, everything in the cloud folder is readable by whoever can read that folder.

- **The passphrase cannot be recovered.** Without it nobody can read the data in the cloud. Your local library is not affected. The passphrase is kept in Zotero's password manager on each computer.
- The folder must be new and empty, or already encrypted by ZotCloud on another device. A folder with unencrypted data is never converted: connect a new one, and remove the old data yourself when you no longer need it.
- The server still sees the number of files, their exact sizes, when they change, and your account and address. It can delete or withhold files. A size can be enough to recognise a public PDF.
- ZotCloud 0.1.12-rc.1 and earlier encrypted nothing, even with "Encrypt data before upload" switched on. If it was on, uploads stop after the update until you choose in the settings; what was uploaded before remains unencrypted.
- Disconnect ZotCloud 0.1.12-rc.1 and earlier from an encrypted folder: they cannot read it, would write unencrypted data next to it, and their **Push local → Cloud** deletes it.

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

### Updating from 0.1.11 or earlier

- Update **every** computer that uses the same cloud folder. Earlier versions can still overwrite newer files or bring back old data there.
- Update them one at a time: first the one with your most recent files, let it finish, then the next.
- Make a copy of your Zotero data folder first.
- If "Encrypt data before upload" was on, uploads wait until you choose in **Tools > ZotCloud Settings**.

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
