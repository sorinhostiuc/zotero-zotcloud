"""prov.py TAG : round trips of the lot PROV providers inside real Zotero against prov-server.py"""
import sys, urllib.parse
from common import *
tag=sys.argv[1]; xpi=f"{L}/prov-{tag}.xpi"
r=subprocess.run(["bash",L+"/mkprov.sh",os.path.expanduser("~/Work/zotcloud-audit/wt/prov/.scaffold/build/zot-cloud.xpi"),xpi,str(SP)],check=True,capture_output=True,text=True)
server(); ctl("reset?n=0"); ctl("set?faults=false")
ids={"zc.gdrive.clientId":"id","zc.dropbox.clientId":"id","zc.pcloud.clientId":"id"}
z=Zot("prov"+tag,xpi,{**ids,"zc.syncOnStartup":False,"zc.syncInterval":99999999,"zc.syncOnChange":False}).start()
def q(v): return urllib.parse.quote(json.dumps(v))
def knob(**k): ctl("set?"+"&".join(f"{a}={q(b)}" for a,b in k.items()))
def P(k,body,timeout=900):
    return ev(f"""const P=Zotero.ZCP['{k}']; const enc=s=>new TextEncoder().encode(s).buffer, dec=b=>new TextDecoder().decode(new Uint8Array(b));
      const code=async f=>{{try{{await f(); return 'ok'}}catch(e){{return e.name+(e.retryAfterMs?':'+e.retryAfterMs:'')}}}};
      try{{ {body} }}catch(e){{return 'ERR '+e.name+': '+e.message.slice(0,300)}}""",timeout=timeout)
def T(k,name,body,want):
    t=time.time(); got=P(k,body); check(f"[{k}] {name}",got==want, "" if got==want else f"got {got!r}"); return got
try:
    print("VERSION",ev("return Zotero.version+' gecko '+Services.appinfo.platformVersion"))
    ev(f"""Zotero.ZCP={{}}; for (const k of ['google-drive','dropbox','pcloud','webdav']) {{ const P=Zotero.ZCLab.create(k);
      if (k==='webdav') Object.assign(P,{{baseUrl:'http://127.0.0.1:{SP}',username:'test',password:'test'}});
      else {{ P.token={{accessToken:'stored',expiresAt:Date.now()+36e5,tokenType:'Bearer'}}; }}
      Zotero.ZCP[k]=P; }}""")
    NAMES=["Ștefănescu ț 2020.pdf","O'Brien #1 100% ü.pdf","a b..c (1) ș.pdf"]
    for k in ["webdav","google-drive","dropbox","pcloud"]:
        dirp="/ZotCloud/attachments/Ștefănescu's #1/2020"
        T(k,"names round trip in nested folders",f"""const out=[]; for (const n of {json.dumps(NAMES)}) {{ const p={json.dumps(dirp)}+'/'+n; await P.upload(p,enc(n)); out.push(dec(await P.download(p))===n); }} return out.join()""","true,true,true")
        T(k,"listing of them",f"return (await P.list({json.dumps(dirp)})).map(x=>x.name).sort().join('|')","|".join(sorted(NAMES,key=lambda s:[ord(c) for c in s])))
        T(k,"listed paths download",f"const l=await P.list({json.dumps(dirp)}); const o=[]; for (const f of l) o.push(dec(await P.download(f.path))===f.name); return o.join()","true,true,true")
        T(k,"empty file","await P.upload('/ZotCloud/empty.bin',new ArrayBuffer(0)); return (await P.download('/ZotCloud/empty.bin')).byteLength",0)
        knob(page=3)
        T(k,"8 files, server page size 3","for (let i=0;i<8;i++) await P.upload('/ZotCloud/many/f'+i+'.json',enc(''+i)); return (await P.list('/ZotCloud/many')).length",8)
        knob(page=1000)
        T(k,"missing file / folder","return [await code(()=>P.download('/ZotCloud/none.json')), await code(()=>P.list('/ZotCloud/nodir')), await P.exists('/ZotCloud/none.json')].join()","NotFoundError,NotFoundError,false")
        v=P(k,"const v=await P.writeVersioned('/ZotCloud/v.json','one',null); const r=await P.readVersioned('/ZotCloud/v.json'); return [dec(r.data), typeof r.version, v===null || v===r.version, await code(()=>P.writeVersioned('/ZotCloud/v.json','x',null))].join()")
        check(f"[{k}] versioned create",v=="one,string,true,ConflictError",v)
        ver=P(k,"return (await P.readVersioned('/ZotCloud/v.json')).version")
        P(k,"await P.upload('/ZotCloud/v.json','other device'); return 1")
        T(k,"version conflict",f"return [await code(()=>P.writeVersioned('/ZotCloud/v.json','mine',{json.dumps(ver)})), dec(await P.download('/ZotCloud/v.json'))].join()","ConflictError,other device")
        T(k,"write with current version","const r=await P.readVersioned('/ZotCloud/v.json'); await P.writeVersioned('/ZotCloud/v.json','mine',r.version); return dec(await P.download('/ZotCloud/v.json'))","mine")
        T(k,"delete file, again, folder","await P.delete('/ZotCloud/v.json'); await P.delete('/ZotCloud/v.json'); await P.delete('/ZotCloud/many'); return [await P.exists('/ZotCloud/v.json'), await code(()=>P.list('/ZotCloud/many'))].join()","false,NotFoundError")
        T(k,"dot segments and root","return [await code(()=>P.upload('/ZotCloud/../x','1')), await code(()=>P.delete('/'))].join()","Error,Error")
        m={"webdav":"DELETE /ZotCloud","google-drive":"PATCH /gapi","dropbox":"POST delete_v2","pcloud":"GET deletefile"}[k]
        knob(fail={m:500})
        T(k,"refused delete is an error","return (await code(()=>P.delete('/ZotCloud/empty.bin')))!=='ok'",True)
        m={"webdav":"GET empty.bin","google-drive":"GET /gapi","dropbox":"POST files/download","pcloud":"GET getfilelink"}[k]
        knob(fail={m:429})
        T(k,"429 with Retry-After","return await code(()=>P.download('/ZotCloud/empty.bin'))","RateLimitError:30000")
        knob(fail={})
        t=time.time()
        T(k,"200 MB round trip",f"""const d=new Uint8Array(200*1024*1024); for (let i=0;i<d.length;i+=4) {{ d[i]=i>>>2; d[i+1]=i>>>10; d[i+2]=i>>>18; d[i+3]=7; }}
          await P.upload('/ZotCloud/big.bin',d.buffer); const b=new Uint8Array(await P.download('/ZotCloud/big.bin'));
          if (b.length!==d.length) return 'length '+b.length; for (let i=0;i<d.length;i++) if (b[i]!==d[i]) return 'differs at '+i; return 'same'""","same")
        print(f"   {k}: 200 MB in {time.time()-t:.0f} s",flush=True)
        P(k,"await P.delete('/ZotCloud/big.bin'); return 1")
    c=ctl("calls")
    check("dropbox used an upload session",any("upload_session/finish" in x for x in c["dbx"]))
    check("drive used resumable chunks",len(c["ranges"])==25,len(c["ranges"]))
    check("drive delete = trash",any(x.endswith("v.json") for x in c["trash"]),c["trash"][:3])
    check("pcloud token never in a URL",not any("access_token" in x[2] for x in ctl("log?n=100000")))
    # D-11: the server answers after 35 s / reads slowly for longer than the 60 s stall window
    knob(put_delay=35)
    T("webdav","server answers after 35 s","return await code(()=>P.upload('/ZotCloud/slow.bin','x'))","ok")
    knob(put_delay=0,put_rate=700000)
    t=time.time()
    T("webdav","64 MB at 700 kB/s","return await code(()=>P.upload('/ZotCloud/slow2.bin',new ArrayBuffer(64*1024*1024)))","ok")
    print(f"   slow upload took {time.time()-t:.0f} s")
    # G-05: one POST upload through XMLHttpRequest, longer than the stall window, then one that stops moving
    knob(put_rate=700000)
    t=time.time()
    T("pcloud","64 MB POST at 700 kB/s","return await code(()=>P.upload('/ZotCloud/slow3.bin',new ArrayBuffer(64*1024*1024)))","ok")
    print(f"   slow POST took {time.time()-t:.0f} s")
    knob(put_rate=10)
    t=time.time()
    got=P("dropbox","try{ await P.upload('/ZotCloud/stuck.bin',new ArrayBuffer(8*1024*1024)); return 'ok' }catch(e){ return e.message }")
    check("[dropbox] stalled upload is aborted","stalled" in got,(got,f"{time.time()-t:.0f} s"))
    knob(put_rate=0)
    knob(html=True)
    T("webdav","web page instead of WebDAV","return [await code(()=>P.list('/')), await code(()=>P.upload('/ZotCloud/h.txt','x'))].join()","Error,Error")
    knob(html=False)
    errs=ev("return Zotero.getErrors(true).filter(e=>/zotcloud/i.test(e)).slice(0,5)"); print("zotero errors:",errs)
    print(f"SUMMARY {tag}: {sum(R)}/{len(R)}")
finally: z.kill()
