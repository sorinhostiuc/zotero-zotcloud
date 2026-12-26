zotcloud-menu-sync = ZotCloud - Sync Now
zotcloud-menu-progress = ZotCloud - Transfer Progress
zotcloud-menu-force-sync = ZotCloud - Force Full Sync
zotcloud-menu-browser = ZotCloud - Cloud Browser
zotcloud-menu-settings = ZotCloud Settings...
zotcloud-status-synced = ZotCloud synced
zotcloud-status-syncing = Syncing...
zotcloud-status-progress = Syncing { $done }/{ $total }
zotcloud-status-not-connected = ZotCloud not connected
zotcloud-status-error = Sync error
zotcloud-status-conflicts = { $count ->
        [one] { $count } conflicts
       *[other] { $count } conflicts
    }
zotcloud-status-paused = ZotCloud paused
zotcloud-status-paused-short = Paused
zotcloud-status-problems = { $count ->
        [one] { $count } problem
       *[other] { $count } problems
    }
zotcloud-status-notices = { $count ->
        [one] { $count } notice
       *[other] { $count } notices
    }
zotcloud-status-last-sync = Last sync: { $time }
zotcloud-status-disconnected-short = Not connected
zotcloud-title-paused = Automatic sync is paused. Click to resume and sync now.
zotcloud-title-sync = Click to sync now
zotcloud-title-not-connected = No cloud provider is connected. Open ZotCloud Settings to add one.
zotcloud-toolbar-details = ZotCloud: transfer progress, journal and errors
zotcloud-meta-via = { $time } via { $provider }
zotcloud-meta-provider = via { $provider }
zotcloud-meta-never = Not synced yet
zotcloud-time-now = just now
zotcloud-time-minutes = { $count } min ago
zotcloud-time-hours = { $count }h ago
zotcloud-time-days = { $count }d ago
zotcloud-progress-title = ZotCloud Transfers
zotcloud-progress-cancel = Cancel
zotcloud-progress-sync = Sync now
zotcloud-progress-resume = Resume
zotcloud-progress-retry = Retry failed
zotcloud-progress-active = In progress
zotcloud-progress-notices = Notices
zotcloud-progress-problems = Problems
zotcloud-progress-journal = Journal
zotcloud-progress-paused = Paused: automatic sync is off until you resume
zotcloud-progress-idle = No transfer in progress
zotcloud-progress-cannot-cancel = This step has to finish to keep the cloud copy complete
zotcloud-run-upload = Uploading attachments
zotcloud-run-download = Downloading attachments
zotcloud-run-reorganize = Reorganizing attachments
zotcloud-force-failed = Force full sync failed: { $error }
zotcloud-outcome-failed-files = { $count ->
        [one] { $count } file failed, see Transfer Progress
       *[other] { $count } files failed, see Transfer Progress
    }
zotcloud-error-busy = A sync is already in progress. Wait for it to finish.
zotcloud-notice-defaults = Now on by default: { $options }. You can change this in ZotCloud Settings.
zotcloud-notice-not-encrypted = Encryption is not available yet: what ZotCloud uploads is NOT encrypted.
zotcloud-option-syncAttachments = attachment sync
zotcloud-option-syncStandaloneNotes = standalone notes
zotcloud-option-syncChildNotes = child notes
zotcloud-option-syncAnnotations = PDF annotations
zotcloud-option-syncOnStartup = sync on startup
zotcloud-option-maxAttachmentSize = a 100 MB attachment size limit
zotcloud-settings-title = ZotCloud Settings
zotcloud-settings-providers = Cloud providers
zotcloud-settings-sync-options = Sync options
zotcloud-settings-file-organization = File organization
zotcloud-settings-this-device = This device
zotcloud-settings-connected-devices = Connected devices
zotcloud-settings-sync-interval = Sync interval
zotcloud-settings-max-attachment = Max attachment size
zotcloud-settings-sync-attachments = Sync attachments (PDFs, snapshots)
zotcloud-settings-sync-standalone-notes = Sync standalone notes
zotcloud-settings-sync-child-notes = Sync child notes (attached to items)
zotcloud-settings-sync-annotations = Sync PDF annotations (highlights, comments)
zotcloud-settings-sync-on-startup = Sync on startup
zotcloud-settings-sync-on-change = Sync on item change (debounced, 30s)
zotcloud-settings-encrypt = Encrypt data before upload (AES-256)
zotcloud-encryption-unavailable = Encryption is not available yet, so this cannot be switched on. What ZotCloud uploads is stored unencrypted.
zotcloud-interval-minutes = { $count ->
        [one] 1 minute
       *[other] { $count } minutes
    }
zotcloud-interval-hour = 1 hour
zotcloud-interval-manual = Manual only
zotcloud-size-unlimited = No limit
zotcloud-settings-organize-by = Organize files by
zotcloud-settings-organize-none = None (flat folder)
zotcloud-settings-organize-author = Author
zotcloud-settings-organize-year = Year
zotcloud-settings-organize-itemtype = Item Type
zotcloud-settings-organize-journal = Journal
zotcloud-settings-organize-author-year = Author / Year
zotcloud-settings-organize-year-author = Year / Author
zotcloud-settings-filename-pattern = Filename pattern
zotcloud-settings-filename-separator = Separator between tags
zotcloud-separator-space = Space ( )
zotcloud-separator-underscore = Underscore (_)
zotcloud-separator-hyphen = Hyphen (-)
zotcloud-separator-dot = Dot (.)
zotcloud-settings-starred-folder = Starred papers folder (empty = disabled)
zotcloud-settings-trashed-folder = Trashed items folder (empty = disabled)
zotcloud-settings-tags = Tags: { $tags }
zotcloud-settings-preview = Preview:
zotcloud-reorganize = Reorganize existing files
zotcloud-reorganize-busy = Reorganizing...
zotcloud-reorganize-no-provider = No cloud provider connected.
zotcloud-reorganize-done = { $count ->
        [one] Done! { $count } file moved.
       *[other] Done! { $count } files moved.
    }
zotcloud-reorganize-nothing = All files already in the correct location.
zotcloud-reorganize-failed = { $failed } file(s) could not be moved ({ $moved } moved). See the error console.
zotcloud-failed-with = Failed: { $error }
zotcloud-settings-cloud-folder = Cloud folder path
zotcloud-settings-cloud-folder-hint = Applies to providers you connect from now on. Connected providers keep their folder.
zotcloud-settings-device-name = Device name
zotcloud-settings-device-id = Device ID: { $id }
zotcloud-device-this = this device
zotcloud-device-online = Online now
zotcloud-device-last-seen = Last seen: { $time }
zotcloud-provider-connected = Connected
zotcloud-provider-disabled = Disabled
zotcloud-provider-connect = Connect
zotcloud-provider-disconnect = Disconnect
zotcloud-provider-add-another = Add another provider...
zotcloud-provider-select = Select provider...
zotcloud-actions-title = Sync actions
zotcloud-actions-help = Use these when sync gets out of sync. Push overwrites cloud with your local library. Pull overwrites local with cloud data.
zotcloud-actions-push = Push local → Cloud
zotcloud-actions-pushing = Pushing...
zotcloud-actions-pull = Pull Cloud → Local
zotcloud-actions-pulling = Pulling...
zotcloud-actions-force = Force full sync (bidirectional)
zotcloud-actions-deleting = Deleting...
zotcloud-actions-deleted = Deleted!
zotcloud-action-done = Done!
zotcloud-action-failed = Failed
zotcloud-settings-danger-zone = Danger zone
zotcloud-settings-delete-cloud = Delete cloud data
zotcloud-settings-export-log = Export debug log
zotcloud-export-title = Save Debug Log
zotcloud-export-saved = Saved to { $path }
zotcloud-export-copied = The file could not be saved; the log was copied to the clipboard.
zotcloud-export-failed = The debug log could not be exported.
zotcloud-confirm-cancel = Cancel
zotcloud-confirm-target = { $provider }: folder { $folder }
zotcloud-confirm-push-title = Push the local library to the cloud?
zotcloud-confirm-push-action = Push local → Cloud
zotcloud-confirm-push-summary = The ZotCloud data in the folder above is replaced by the library on this computer.
zotcloud-confirm-push-irreversible = This cannot be undone: whatever exists only in the cloud, including changes from other devices, can be lost.
zotcloud-confirm-pull-title = Pull the cloud copy into this library?
zotcloud-confirm-pull-action = Pull Cloud → Local
zotcloud-confirm-pull-summary = The cloud state is applied to your local library. Items that exist only here are kept.
zotcloud-confirm-pull-irreversible = This cannot be undone: local changes to items that also exist in the cloud are overwritten.
zotcloud-confirm-delete-title = Delete cloud data?
zotcloud-confirm-delete-action = Delete cloud data
zotcloud-confirm-delete-summary = The files listed below are erased from the folder above. Files that ZotCloud did not create stay, and your local library is not touched.
zotcloud-confirm-delete-irreversible = This cannot be undone. Files that were never downloaded to this computer are lost.
zotcloud-confirm-disconnect-title = Disconnect this provider?
zotcloud-confirm-disconnect-action = Disconnect
zotcloud-confirm-disconnect-summary = ZotCloud stops syncing with it and forgets the sign-in. Nothing is deleted, neither in the cloud nor in your library.
zotcloud-confirm-disconnect-irreversible = To sync again you will have to sign in again.
zotcloud-form-server-url = Server URL
zotcloud-form-username = Username
zotcloud-form-password = Password
zotcloud-form-import = Import from Zotero
zotcloud-form-test = Test Connection
zotcloud-form-testing = Testing...
zotcloud-form-connecting = Connecting...
zotcloud-form-success = Connection successful!
zotcloud-form-need-url = Please enter a WebDAV URL.
zotcloud-form-initial-sync = Running initial sync...
zotcloud-form-preset-hint = Uses your regular account credentials — no API keys needed.
zotcloud-form-imported = Imported credentials from Zotero sync settings.
zotcloud-form-not-imported = No WebDAV sync configured in Zotero, or password not found.
zotcloud-form-client-id = Client ID / App Key
zotcloud-form-client-secret = Client Secret
zotcloud-form-need-client-id = Client ID is required.
zotcloud-form-authenticate = Authenticate & Connect
zotcloud-form-console = Open developer console
zotcloud-form-opening = Opening browser for authorization...
zotcloud-browser-title = ZotCloud Browser
zotcloud-browser-provider = Provider
zotcloud-browser-refresh = Refresh
zotcloud-browser-user = User
zotcloud-browser-pass = Pass
zotcloud-browser-folder = Folder
zotcloud-browser-user-placeholder = username
zotcloud-browser-pass-placeholder = password
zotcloud-browser-overview = Overview
zotcloud-browser-library = Library
zotcloud-browser-attachments = Attachments
zotcloud-browser-changelog = Changelog
zotcloud-browser-raw = Raw Data
zotcloud-browser-empty = Connect to a cloud provider to view sync data.
zotcloud-browser-references = References
zotcloud-browser-from-snapshot = From latest snapshot
zotcloud-browser-files = Attachment Files
zotcloud-browser-collections = Collections
zotcloud-browser-devices = Devices
zotcloud-browser-modified = Last Modified
zotcloud-browser-no-manifest = No manifest found on server. Have you synced at least once?
zotcloud-browser-no-snapshot = No snapshot found. Run a sync first.
zotcloud-browser-no-attachments = No attachment manifest found.
zotcloud-browser-no-changelog = No changelog entries found.
zotcloud-browser-search-references = Search references...
zotcloud-browser-search-files = Search files...
zotcloud-browser-all-types = All types
zotcloud-browser-col-title = Title
zotcloud-browser-col-authors = Authors
zotcloud-browser-col-type = Type
zotcloud-browser-col-filename = Filename
zotcloud-browser-col-path = Cloud Path
zotcloud-browser-col-size = Size
zotcloud-browser-col-key = Item Key
zotcloud-browser-col-hash = Hash
zotcloud-browser-col-uploaded = Uploaded
zotcloud-browser-col-download = Download
zotcloud-browser-first = First
zotcloud-browser-last = Last
zotcloud-browser-download-failed = Download failed: { $error }
# Conflict dialog (not opened yet)
zotcloud-conflict-title = Conflict: { $itemTitle }
zotcloud-conflict-field = Field: { $fieldName }
zotcloud-conflict-local = Local: { $value }
zotcloud-conflict-remote = Remote: { $value }
zotcloud-conflict-keep-local = Keep local
zotcloud-conflict-keep-remote = Keep remote
zotcloud-conflict-keep-both = Keep both
zotcloud-conflict-apply-all = Apply to all similar conflicts
zotcloud-conflict-resolve = Resolve
zotcloud-conflict-skip = Skip
zotcloud-conflict-resolve-all = Resolve All
zotcloud-plan-checking = Checking the cloud...
zotcloud-plan-items-replaced = Items that exist only in the cloud and will be replaced
zotcloud-plan-files-kept = Files that exist only in the cloud and are kept
zotcloud-plan-removed = Files that will be erased
zotcloud-plan-foreign = Files not created by ZotCloud, which stay
zotcloud-missing-files = { $count ->
        [one] { $count } file is in the cloud but not on this computer. Pull Cloud → Local downloads it.
       *[other] { $count } files are in the cloud but not on this computer. Pull Cloud → Local downloads them.
    }
zotcloud-interrupted-operation = An operation on the cloud data was interrupted ({ $connections }). Nothing was lost; run it again to finish it.
zotcloud-reorganize-failed = { $failed } file(s) could not be moved and stay where they were; { $moved } moved
