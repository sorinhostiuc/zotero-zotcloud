import Addon from "./addon";
import * as hooks from "./hooks";
import { retireInstance } from "./modules/utils/lifecycle";

// New code always replaces whatever an earlier load left behind: keeping the
// old object would keep the old version running until Zotero restarts.
const previous = (Zotero as any).ZotCloud;
if (previous) retireInstance(previous);

const addon = new Addon();
Zotero.ZotCloud = addon;
(Zotero.ZotCloud as any).hooks = hooks;
