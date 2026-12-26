# Errors and notices
zotcloud-enc-decide = Uploads are stopped. "Encrypt data before upload" was switched on, but earlier versions encrypted nothing: what is in this cloud folder is stored unencrypted. Choose in ZotCloud Settings: go on without encryption, or connect a new, encrypted folder. Downloads still work and nothing was deleted.
zotcloud-enc-passphrase-missing = The encryption passphrase is not saved on this computer. Enter it in ZotCloud Settings. Nothing is uploaded or downloaded until then.
zotcloud-enc-passphrase-wrong = This passphrase does not open the encrypted folder, or its encryption.json was altered.
zotcloud-enc-created-elsewhere = Another device has just encrypted this folder with a different passphrase. Connect again and enter that one.
zotcloud-enc-folder-not-empty = This folder already holds data. Encryption needs a new, empty folder; nothing was changed in this one.
zotcloud-enc-folder-is-encrypted = This cloud folder is encrypted. Connect it again in ZotCloud Settings and enter its passphrase. Nothing more is sent.
zotcloud-enc-closed = The encryption settings of this connection are missing or belong to another folder. Connect it again in ZotCloud Settings. Nothing more is sent.
zotcloud-enc-header-missing = encryption.json is missing from the encrypted cloud folder. Nothing more is sent. If the folder was emptied or deleted, connect a new one.
zotcloud-enc-header-changed = encryption.json in the cloud folder is not the one this computer connected to. Nothing more is sent. If the folder was replaced on purpose, connect it again.
zotcloud-enc-header-invalid = encryption.json in the cloud folder is damaged or was not written by ZotCloud.
zotcloud-enc-header-version = This folder was encrypted by a newer version of ZotCloud. Update ZotCloud on this computer.
zotcloud-enc-header-kdf = encryption.json asks for unsafe encryption parameters, so the folder was refused.
zotcloud-enc-damaged = { $path } in the encrypted folder is damaged, altered, or was not written by a device that knows the passphrase. It was not used.
zotcloud-enc-rollback = The cloud returned an older version of { $path } than this computer has already seen. It was not used. If a backup was restored on the server, you can accept this version in ZotCloud Settings.
zotcloud-enc-foreign = { $count ->
    [one] { $connection }: the encrypted folder holds one item that was not encrypted by ZotCloud. It is ignored.
   *[other] { $connection }: the encrypted folder holds { $count } items that were not encrypted by ZotCloud. They are ignored.
  } An older version of ZotCloud on another device may be writing there: disconnect it.
zotcloud-enc-header-hidden = This folder seems to hold encrypted data, but the server returned no encryption.json for it. Nothing is sent there. Restore encryption.json, or choose another folder. The item that looks encrypted: { $name }
zotcloud-enc-being-created = Another device is encrypting this folder now, or was interrupted while doing it: it left the marker file { $file } there. Try again in a minute. If the file is still there and none of your devices is connecting this folder at the moment, you can safely delete that file from the cloud folder (it holds no data) and connect again.
zotcloud-enc-plain-arrived = Something unencrypted was written to this folder while it was being encrypted. Nothing was deleted. Choose another folder for encryption. To go on using this one without encryption, first delete encryption.json from it.
zotcloud-enc-damaged-stored = { $path } in the encrypted folder is damaged, altered, or was not written by a device that knows the passphrase. It was not used and not deleted. Its name on the server: { $stored }
zotcloud-enc-damaged-list = { $path } in the encrypted folder is damaged, altered, or was not written by a device that knows the passphrase. It was not used and nothing was changed. Until it is made again, syncing with this folder is stopped or incomplete: open ZotCloud Settings and choose "Make the list again". Its name on the server: { $stored }
zotcloud-enc-damaged-file-help = Everything else was read. Run "Force full sync" on the computer that wrote the damaged file: it sends its data again. If that computer is gone, choose "Go on without it" in ZotCloud Settings.
zotcloud-enc-name-too-long = This name is too long for an encrypted folder.
zotcloud-enc-file-too-large = This file is too large to be encrypted.
zotcloud-enc-outside = { $path } is outside the encrypted cloud folder.
zotcloud-enc-reserved = This path is reserved for ZotCloud.

# Passphrase
zotcloud-enc-passphrase-short = Use at least 12 characters, for example four or five unrelated words.
zotcloud-enc-passphrase-simple = This passphrase is too easy to guess. Use four or five unrelated words.
zotcloud-enc-passphrase-differs = The two passphrases are not the same.

# Settings
zotcloud-enc-option = Encrypt this folder (AES-256)
zotcloud-enc-folder = Cloud folder (new or already encrypted)
zotcloud-enc-passphrase = Passphrase
zotcloud-enc-passphrase-again = Passphrase again (only for a new folder)
zotcloud-enc-warning = Write the passphrase down. Nobody can recover it: without it the data in the cloud cannot be read, on any device. Your local library is not affected.
zotcloud-enc-what = Titles, notes, files and their names are encrypted before upload. The server still sees how many files there are, the exact size of each, and when they change. The folder must be new and empty, or one you encrypted with ZotCloud on another device. Older ZotCloud versions cannot use it. Folder and file name patterns have no effect on an encrypted folder.
zotcloud-enc-needs-passphrase = This folder is encrypted. Enter its passphrase and connect again.
zotcloud-enc-session-only = The passphrase could not be saved in Zotero's password manager. You will have to enter it again after restarting Zotero.
zotcloud-enc-option-note = Encryption is chosen for each cloud folder, when you connect it. A folder that already holds unencrypted data cannot be converted: connect a new, empty one.
zotcloud-enc-state-encrypted = Encrypted (AES-256)
zotcloud-enc-state-plain = Not encrypted
zotcloud-enc-choice-continue = Go on without encryption
zotcloud-enc-choice-new-folder = Connect a new encrypted folder...
zotcloud-enc-save = Save passphrase
zotcloud-enc-accept = Accept this older version
zotcloud-enc-disconnect-note = The encryption passphrase is also removed from this computer. You will need it to connect this folder again.
zotcloud-enc-rebuild = Make the list again
zotcloud-enc-rebuild-what = Damaged in the cloud: { $path }. A new list can be made from the files in the folder and from what this computer knows. The damaged one is kept as a copy and no file is deleted. Your other computers add what only they know at their next sync.
zotcloud-enc-rebuilt = { $connection }: the damaged list was made again. A copy of what was there is kept in the encrypted folder: { $files }.
zotcloud-enc-rebuilt-unlisted = { $count ->
    [one] One file in the cloud is not in the new list, because this computer does not know its item. It was not deleted; the computer that uploaded it adds it at its next sync.
   *[other] { $count } files in the cloud are not in the new list, because this computer does not know their items. They were not deleted; the computers that uploaded them add them at their next sync.
  }
zotcloud-enc-damaged-files = Damaged change files in the cloud: { $files }. Run "Force full sync" on the computer that wrote them: it sends its data again. If you go on without them, changes that are only in them will be missing here. The files stay in the cloud.
zotcloud-enc-go-on = Go on without it
