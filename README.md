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

Optional AES-256 encryption protects files before upload. Naming and folder patterns can use fields such as author, year, title, journal, and item type.

![ZotCloud settings](docs/images/zotcloud-settings.png)

The built-in browser shows files, linked Zotero items, devices, and synchronization history.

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
