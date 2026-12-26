import { PermanentError } from "../utils/errors";
import { AuthRequiredError } from "../utils/transfer";
import { say } from "./messages";

/** The folder or its settings do not allow this. Repeating it cannot help. */
export class EncryptionError extends PermanentError {
  constructor(message: string) {
    super(message);
    this.name = "EncryptionError";
  }
}

/**
 * Waits for the user: no passphrase, a wrong one, or no decision yet about a
 * folder believed to be encrypted. Handled like a missing sign-in, so a run
 * stops at once, with one notice and no retries.
 */
export class PassphraseError extends AuthRequiredError {
  constructor(message: string) {
    super("ZotCloud");
    this.name = "PassphraseError";
    this.message = message;
  }
}

/** Not written by a device that knows the passphrase, or not for this place. */
export class EncryptedDataError extends Error {
  /** `stored`: the name on the server, the only one the user can look for there. */
  constructor(readonly path: string, stored = "", list = false) {
    super(say(list ? "zotcloud-enc-damaged-list" : stored ? "zotcloud-enc-damaged-stored" : "zotcloud-enc-damaged", { path, stored }));
    this.name = "EncryptedDataError";
  }
}

/** Genuine, but older than what this computer has already seen. */
export class RollbackError extends Error {
  constructor(path: string) {
    super(say("zotcloud-enc-rollback", { path }));
    this.name = "RollbackError";
  }
}
