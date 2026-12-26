import { transferMonitor } from "../core/transfer-monitor";
import { localize } from "../utils/localize";
import { tr } from "../utils/l10n";

/**
 * A manual action resolves with a summary even when some providers or files
 * failed. Those must not be shown as success.
 */
export function actionOutcome(summary: string): { ok: boolean; text: string } {
  const failed = transferMonitor.getState().failures.length;
  if (failed > 0) {
    return { ok: false, text: `${localize(summary)}. ${tr("zotcloud-outcome-failed-files", { count: failed })}` };
  }
  return { ok: !/\((errors|warnings): /.test(summary), text: localize(summary) };
}
