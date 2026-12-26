// Loaded by preferences.xhtml (inline scripts are blocked by the chrome CSP to come).
window.addEventListener("load", function() {
  try {
    // Zotero global may come from: window.arguments, opener, or Components
    var Z = window.arguments && window.arguments[0] && window.arguments[0].Zotero;
    if (!Z) Z = window.opener && window.opener.Zotero;
    if (!Z && window.parent !== window) Z = window.parent.Zotero; // the Settings pane
    if (!Z) {
      try { Z = Components.classes["@zotero.org/Zotero;1"]
        .getService(Components.interfaces.nsISupports).wrappedJSObject; } catch(e2) {}
    }
    if (Z && Z.ZotCloud && Z.ZotCloud.initPreferences) {
      if (Z.ZotCloud.tr) document.title = Z.ZotCloud.tr("zotcloud-settings-title");
      Z.ZotCloud.initPreferences(document);
    } else {
      document.getElementById("zotcloud-settings-root").textContent =
        "ZotCloud not initialized. Please restart Zotero.";
    }
  } catch(e) {
    document.getElementById("zotcloud-settings-root").textContent =
      "Error loading settings: " + e.message;
  }
});
