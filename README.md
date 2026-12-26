# ZotCloud for Zotero

ZotCloud synchronizes your Zotero library with your own WebDAV server or a supported cloud account.

![ZotCloud overview](docs/images/zotcloud-overview.png)

## What it can synchronize

- Library metadata
- Attachments
- Notes
- PDF annotations

## Storage providers

ZotCloud supports WebDAV, Google Drive, Dropbox, and pCloud. You can set the synchronization interval, maximum file size, automatic startup, and how the plugin responds to local changes.

![ZotCloud providers](docs/images/zotcloud-providers.png)

Naming and folder patterns can use fields such as author, year, title, journal, and item type. They have no effect on an encrypted folder.

![ZotCloud settings](docs/images/zotcloud-settings.png)

The built-in browser shows files, linked Zotero items, devices, and synchronization history.

## Encryption

When you connect a cloud folder you can choose to encrypt it with a passphrase. Library data, notes, files and all names are then encrypted on your computer (AES-256-GCM) before upload, and checked after download. Without this choice, everything in the cloud folder is readable by whoever can read that folder.

- **The passphrase cannot be recovered.** Without it nobody can read the data in the cloud. Your local library is not affected. The passphrase is kept in Zotero's password manager on each computer.
- The folder must be new and empty, or already encrypted by ZotCloud on another device. A folder with unencrypted data is never converted: connect a new one, and remove the old data yourself when you no longer need it.
- The server still sees the number of files, their exact sizes, when they change, and your account and address. It can delete or withhold files. A size can be enough to recognise a public PDF.
- ZotCloud 0.1.12-rc.1 and earlier encrypted nothing, even with "Encrypt data before upload" switched on. If it was on, uploads stop after the update until you choose in the settings; what was uploaded before remains unencrypted.
- Disconnect ZotCloud 0.1.12-rc.1 and earlier from an encrypted folder: they cannot read it, would write unencrypted data next to it, and their **Push local → Cloud** deletes it.

## Background transfers

Synchronization runs in the background and never opens a window by itself. The toolbar indicator shows progress and problems. Open **Tools > ZotCloud - Transfer Progress** (or the `⋯` button next to the indicator) for active files, the journal, errors, **Cancel** and **Retry failed**. Cancel also pauses automatic synchronization until you resume it or restart Zotero.

## Installation

1. Download the latest `.xpi` from [Releases](https://github.com/sorinhostiuc/zotero-zotcloud/releases/latest).
2. In Zotero, open **Tools > Plugins**.
3. Choose **Install Plugin From File**, select the `.xpi`, and restart Zotero if asked.

ZotCloud supports Zotero 7 and later (including Zotero 10 and beyond).

## Development

```bash
npm ci
npm test
npm run build
```

## License

[MIT](LICENSE)
