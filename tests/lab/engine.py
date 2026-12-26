"""engine.py TYPE : a whole library sync through one provider against prov-server.py (Zotero 10)"""
import sys, urllib.parse
from common import *
K=sys.argv[1]; xpi=f"{L}/prov-e-{K}.xpi"
subprocess.run(["bash",L+"/mkprov.sh",os.path.expanduser("~/Work/zotcloud-audit/wt/prov/.scaffold/build/zot-cloud.xpi"),xpi,str(SP)],check=True,capture_output=True)
server(); ctl("reset?n=5"); ctl("set?faults=false"); ctl("set?page=3")
conf=[dict(key=K,type=K,cloudFolder="/ZotCloud",lastSyncedTimestamp=0,enabled=True)]
prefs={"zc.providers":json.dumps(conf),"zc.provider":K,"zc.syncOnStartup":False,"zc.syncInterval":99999999,"zc.syncOnChange":False,"zc.gdrive.clientId":"id","zc.dropbox.clientId":"id","zc.pcloud.clientId":"id"}
z=Zot("eng"+str(["webdav","google-drive","dropbox","pcloud"].index(K)),xpi,prefs).start()
try:
    TN={"google-drive":"GoogleDrive","dropbox":"Dropbox","pcloud":"pCloud"}.get(K)
    if TN:
        t=json.dumps(dict(accessToken="stored",refreshToken="r",expiresAt=time.time()*1000+3600e3,tokenType="Bearer"))
        ev(f"""const li=Components.classes['@mozilla.org/login-manager/loginInfo;1'].createInstance(Components.interfaces.nsILoginInfo); li.init('chrome://zotcloud',null,'ZotCloud {TN}','oauth',{json.dumps(t)},'',''); await Services.logins.addLoginAsync(li)""")
        z.quit(); z.start()
    check(f"[{K}] connection restored",wait(lambda: ev(f"return !!Zotero.ZotCloud.syncEngine.getConnection('{K}')"),20))
    r=ev(f"const E=Zotero.ZotCloud.syncEngine; try{{ await E.initialSyncForConnection('{K}'); return 'ok' }}catch(e){{return e.message}}",timeout=120)
    check(f"[{K}] join an existing cloud library",r=="ok",r)
    check(f"[{K}] 5 peer files intact",wait(lambda: z.verify()["ok"]==5,30),z.verify())
    ev("const i=new Zotero.Item('book'); i.setField('title','Ștefan s book'); await i.saveTx(); return 1"); time.sleep(1)
    r=ev("const E=Zotero.ZotCloud.syncEngine; try{ await E.syncNow(); return 'ok' }catch(e){return e.message}",timeout=120)
    time.sleep(2)
    st=ev(STATE)
    check(f"[{K}] sync with a local change",r=="ok" and st["status"]=="idle" and not st["failures"],(r,st["status"],st["notices"],st["failures"]))
    mine=[k for k in ctl("files") if k.startswith("/ZotCloud/changelog/labdevice/") or k.startswith("/ZotCloud/snapshots/")]
    check(f"[{K}] our change reached the cloud",any("changelog/labdevice" in k for k in mine) or len(mine)>2,mine)
    print("errors:",[e[:200] for e in ev("return Zotero.getErrors(true).filter(e=>/ZotCloud/.test(e)&&!/manifest version|Reading manifest/.test(e)).slice(0,6)")])
    print(f"SUMMARY {K}: {sum(R)}/{len(R)}")
finally: z.kill()
