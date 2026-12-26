/**
 * Core data types for ZotCloud sync protocol.
 * See ZotCloud_Architecture_Spec.md sections 3.x for full documentation.
 */

/** Vector clock: maps deviceId to a monotonically increasing counter */
export type VectorClock = Record<string, number>;

/** Creator as stored in a ChangeEvent */
export interface Creator {
  firstName: string;
  lastName: string;
  creatorType: string;
  /** 1 = single-field name (institution), kept in lastName. */
  fieldMode?: number;
}

/** Tag as stored in a ChangeEvent */
export interface Tag {
  tag: string;
  type?: number;
}

/** PDF annotation data */
export interface AnnotationData {
  type: string;           // highlight, note, underline, strikethrough, image, ink, text
  pageLabel?: string;
  position: string;       // JSON-encoded position data
  color?: string;
  comment?: string;
  text?: string;          // selected/highlighted text
  sortIndex?: string;
  tags?: Tag[];
  authorName?: string;
  isExternal?: boolean;
}

/** Data payload for a ChangeEvent */
export interface ChangeEventData {
  fields?: Record<string, any>;
  creators?: Creator[];
  tags?: Tag[];
  collections?: string[];
  /** Predicate -> objects. "@KEY" is an item of the same library. */
  relations?: Record<string, string[]>;
  /** File name of a stored file (0.1.11 sent the absolute local path). */
  attachmentPath?: string;
  attachmentHash?: string;
  /** Attachment link mode as a Zotero API-JSON string ("imported_file",
   * "imported_url", "linked_file", "linked_url"). Needed to rebuild the
   * itemAttachments row on the receiving side — without it fromJSON creates a
   * bare, broken attachment item. */
  linkMode?: string;
  /** Attachment MIME type (e.g. "application/pdf"). */
  contentType?: string;
  /** Stored file name for imported attachments (basename of the file). */
  filename?: string;
  charset?: string;
  /** Path of a linked file as Zotero stores it. Kept apart from attachmentPath
   * because 0.1.11 turns that one into a file name, which Zotero refuses for
   * linked files and which then blocks the whole sync there. */
  linkedPath?: string;
  /** In the Trash. Absent in events of 0.1.11, which means unknown. */
  deleted?: boolean;
  /** Erased for good on the sending device. */
  erased?: boolean;
  dateAdded?: string;
  dateModified?: string;
  /** Parent item key (for attachment items linking to their parent reference) */
  parentKey?: string;
  /** HTML content for note items */
  noteContent?: string;
  /** Annotation data for PDF annotation items */
  annotationData?: AnnotationData;
}

/**
 * Which edit each value comes from. Optional: 0.1.11 neither writes nor reads
 * it. See conflict-resolver.ts for how two versions are merged.
 */
export interface EventVersions {
  /** Field -> stamp of the edit that wrote it; "*" covers all other fields. */
  s: Record<string, string>;
  /** Device -> newest edit of this entity already included in the payload. */
  v: Record<string, number>;
  /** Values written at the same time as the one in the payload. */
  x?: Record<string, Sibling[]>;
  /** Field -> hashes of values that were replaced. */
  o?: Record<string, string[]>;
  /** Stamp of a 0.1.11 edit -> its counter in that device's vector clock. */
  c?: Record<string, number>;
}

/** One of several values written at the same time on different devices. */
export interface Sibling {
  v: any;
  s: string;
}

/** A single change event in the sync changelog */
export interface ChangeEvent {
  id: string;
  deviceId: string;
  timestamp: number;
  vectorClock: VectorClock;
  type: "add" | "modify" | "delete";
  entityType: "item" | "collection" | "search" | "collection-item" | "tag";
  entityKey: string;
  libraryID: number;
  data: ChangeEventData;
  previousData?: {
    fields?: Record<string, any>;
  };
  /** Set for entities of a group library; libraryID differs between devices. */
  groupID?: number;
  sync?: EventVersions;
}

/** Sync state persisted per device */
export interface SyncState {
  deviceId: string;
  lastSyncTimestamp: number;
  vectorClock: VectorClock;
  provider: string;
  lastSuccessfulSync: number;
  pendingChanges: number;
  status: "idle" | "syncing" | "error" | "conflict";
}

/** Cloud manifest stored at /ZotCloud/manifest.json */
export interface CloudManifest {
  /** The push that made the folder what it is; every push has another one. */
  pushId?: string;
  version: string;
  schemaVersion: number;
  libraryName: string;
  libraryID: number;
  createdAt: string;
  lastModified: string;
  devices: Record<
    string,
    {
      name: string;
      lastSeen: string;
      zoteroVersion: string;
      pluginVersion: string;
      /** 2 = understands ChangeEvent.sync. Absent up to 0.1.12-rc.1. */
      protocol?: number;
    }
  >;
  vectorClock: VectorClock;
  totalItems: number;
  totalAttachments: number;
  snapshotInterval: number;
}

/** File metadata returned by cloud providers */
export interface FileMetadata {
  name: string;
  path: string;
  size: number;
  lastModified: string;
  isDirectory: boolean;
  etag?: string;
  /** Checksums of the content, where the service reports them. */
  sha256?: string;
  dropboxHash?: string;
}

/** Auth token returned by providers */
export interface AuthToken {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  tokenType: string;
  /** pCloud: the API host of the account's region. */
  apiHost?: string;
}

/** Cloud provider quota info */
export interface QuotaInfo {
  used: number;
  total: number;
}

/** One value that differs between the two versions of a conflict. */
export interface ConflictField {
  /** Name in the sync state, for example "f:title" or "deleted". */
  name: string;
  /** Name to show: a Zotero field name, "creators", "note", "Trash"... */
  label: string;
  local: any;
  remote: any;
  /** More versions, when more than two devices changed it. */
  others?: any[];
}

export interface ConflictSide {
  deviceId: string;
  deviceName: string;
  /** Time of the edit on that device's clock; 0 = before versions were kept. */
  date: number;
}

/**
 * The same value was changed on two devices, or one deleted what the other
 * changed. The local version stays in the library; the other one is kept here.
 */
export interface ConflictRecord {
  id: string;
  /** Sync identity, see refId(). */
  entity: string;
  entityType: "item" | "collection" | "search";
  entityKey: string;
  title: string;
  status: "open" | "resolved";
  kind: "edit" | "delete";
  /** Set when a parent item has the same conflict; it is resolved with it. */
  parent?: string;
  local: ConflictSide;
  remote: ConflictSide;
  fields: ConflictField[];
  /** "both" makes a copy, which is impossible for files and deletions. */
  canKeepBoth: boolean;
  createdAt: number;
  resolvedAt?: number;
  /** "elsewhere": another device decided, "pull": Pull Cloud -> Local did. */
  resolution?: ConflictChoice | "elsewhere" | "pull" | "restored";
  /** Both complete versions. */
  localVersion: Record<string, any>;
  remoteVersion: Record<string, any>;
}

export type ConflictChoice = "local" | "remote" | "both";

/** Only for ui/conflict-dialog.ts, which is not connected to anything yet. */
export interface SyncConflict {
  entityKey: string;
  entityType: string;
  fieldName: string;
  localValue: any;
  remoteValue: any;
  localDeviceId: string;
  remoteDeviceId: string;
  localTimestamp: number;
  remoteTimestamp: number;
}

export type ConflictResolution = "keep-local" | "keep-remote" | "keep-both";
