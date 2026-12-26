import { EntityType } from "./entity";
import { Replica } from "./replica";
import { logError, log } from "../utils/logger";

/**
 * Listens to Zotero's notifier and hands every local change to the replica,
 * which compares the object with its last known version. What the engine wrote
 * itself is equal to that version, so nothing has to be ignored while remote
 * data is being applied, and an edit made at that moment is not lost.
 */
export class ChangeTracker {
  private notifierID: string | null = null;
  private onChange: (() => void) | null = null;

  constructor(private replica: Replica) {}

  /** Register a callback fired after new local changes are saved. */
  setOnChange(cb: () => void) {
    this.onChange = cb;
  }

  /** Register Notifier observer */
  register() {
    const callback = {
      notify: async (event: string, type: string, ids: Array<number | string>, extraData: Record<string, any>) => {
        try {
          await this.handleNotification(event, type, ids, extraData);
        } catch (err) {
          logError("Notifier handler error", err);
        }
      },
    };
    this.notifierID = Zotero.Notifier.registerObserver(
      callback,
      ["item", "collection", "collection-item", "item-tag", "search"] as any,
      "ZotCloud",
    );
    log("Change tracker registered, notifier ID: " + this.notifierID);
  }

  /** Unregister Notifier observer */
  unregister() {
    if (this.notifierID) {
      Zotero.Notifier.unregisterObserver(this.notifierID);
      this.notifierID = null;
      log("Change tracker unregistered");
    }
  }

  private async handleNotification(
    event: string, type: string, ids: Array<number | string>, extraData: Record<string, any>,
  ) {
    let changed = 0;
    if (type === "collection-item" || type === "item-tag") {
      // "<collectionID>-<itemID>" and "<itemID>-<tagID>"
      const part = type === "collection-item" ? 1 : 0;
      const items = new Set(ids.map(id => Number(String(id).split("-")[part])).filter(Number.isFinite));
      changed = await this.replica.captureChanges("item", [...items]);
    } else if (["item", "collection", "search"].includes(type)) {
      if (event === "delete") {
        // Without a key nothing identifies the object; a numeric ID means
        // something else on every device.
        changed = await this.replica.captureErased(ids.flatMap(id => {
          const { key, libraryID } = extraData?.[id] || {};
          return key && libraryID ? [{ type: type as EntityType, libraryID, key }] : [];
        }));
      } else if (["add", "modify", "trash", "refresh", "move"].includes(event)) {
        changed = await this.replica.captureChanges(type as EntityType, ids.map(Number));
      }
    }
    if (changed) this.onChange?.();
  }
}
