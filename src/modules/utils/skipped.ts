/**
 * A file left out of the cloud because of the size limit is shown in the
 * indicator until it is uploaded: a skipped file must never be silent.
 */
import { transferMonitor } from "../core/transfer-monitor";
import { tr } from "./l10n";

const noticeKey = (item: any) => `too-large:${item.libraryID}:${item.key}`;

export function reportTooLarge(item: any, size: number): void {
  transferMonitor.notice(noticeKey(item), tr("zotcloud-notice-too-large", {
    name: item.getDisplayTitle?.() || item.key,
    size: Math.ceil(size / 1048576),
  }), true);
}

export function clearTooLarge(item: any): void {
  transferMonitor.clearNotice(noticeKey(item));
}
