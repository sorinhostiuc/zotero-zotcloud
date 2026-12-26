/**
 * ZotCloud - Bootstrap entry point
 * Zotero 7/8 compatible (manifest_version 2)
 */

var chromeHandle;

function install(data, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  var aomStartup = Components.classes[
    "@mozilla.org/addons/addon-manager-startup;1"
  ].getService(Components.interfaces.amIAddonManagerStartup);
  var manifestURI = Services.io.newURI(rootURI + "manifest.json");
  // Strings are in locale/, which Zotero registers with Fluent by itself.
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "__addonRef__", rootURI + "chrome/content/"],
  ]);

  // Zotero 11 will refuse a jar: URI unless the caller says it is intended.
  Services.scriptloader.loadSubScriptWithOptions(rootURI + "index.js", {
    target: this,
    allowUnsafeURL: true,
  });

  await Zotero.__addonInstance__.hooks.onStartup();
}

async function onMainWindowLoad({ window }, reason) {
  await Zotero.__addonInstance__?.hooks?.onMainWindowLoad({ window });
}

async function onMainWindowUnload({ window }, reason) {
  await Zotero.__addonInstance__?.hooks?.onMainWindowUnload({ window });
}

async function shutdown({ id, version, resourceURI, rootURI }, reason) {
  if (reason === APP_SHUTDOWN) {
    return;
  }

  await Zotero.__addonInstance__?.hooks?.onShutdown();

  if (chromeHandle) {
    chromeHandle.destruct();
    chromeHandle = null;
  }
}

async function uninstall(data, reason) {}
