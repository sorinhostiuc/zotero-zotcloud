const PREFIX = "[ZotCloud]";

/** Ordinary lines go to Zotero's debug output; the error console is for errors. */
export function log(message: string, ...args: any[]) {
  Zotero.debug(`${PREFIX} ${message}`);
  if (args.length > 0) {
    Zotero.debug(`${PREFIX} ${JSON.stringify(args)}`);
  }
}

export function logError(message: string, error?: unknown) {
  // A cancelled request is what was asked for, not a fault.
  if (error instanceof Error && error.name === "TransferCancelledError") {
    log(`${message}: cancelled`);
    return;
  }
  Zotero.log(`${PREFIX} ERROR: ${message}`, "error");
  if (error instanceof Error) {
    Zotero.log(`${PREFIX} ${error.stack || error.message}`, "error");
  }
}
