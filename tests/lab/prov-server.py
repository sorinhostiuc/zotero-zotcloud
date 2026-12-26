"""Lab server (lot PROV): audit D's server plus ETags, rev, upload sessions, Drive resumable and trash,
slow uploads (put_rate, bytes/s) and injected answers (fail: {"METHOD substring": status or [status, body]}).
Usage: python3 prov-server.py PORT
WebDAV (Basic test:test), /gapi (Drive v3), /dbx (Dropbox v2), /pcl (pCloud US), /pcle (pCloud EU), /goauth.
Extra /ctl/set knobs (JSON values): page (list page size, Drive and Dropbox), dbx_limit (bytes, files/upload),
put_delay (seconds before WebDAV PUT answers), fail ({"METHOD substring": status}), html (WebDAV answers 200 HTML),
oauth_delay (seconds), abs_href (bool), href_lower (percent escapes as Apache writes them), pcl_region ("us"|"eu").
/ctl/put?path=&data= and /ctl/get?path= write/read one stored file.
Drive: opaque ids, strict q parsing (quotes and backslashes must be escaped), pageSize/nextPageToken.
Dropbox: Dropbox-API-Arg must be pure ASCII, list_folder has_more/cursor, 409 path/not_found, 150 MiB cap.
pCloud: HTTP 200 + result codes as documented; createfolderifnotexists and uploadfile need the parent."""
import json,sys,time,threading,hashlib,random,re,base64
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from urllib.parse import unquote,urlparse,parse_qs,quote
PORT=int(sys.argv[1]); LOCK=threading.RLock()
N=120
class St: pass
st=St()
def seed(n=N,prefix="A",snap_ts=1000,reset=True):
    if reset:
        st.files={}; st.dirs={"/","/ZotCloud"}; st.hits={}; st.log=[]; st.active=0; st.peak=0; st.auth_ok=True; st.faults=True; st.speed=1.0; st.token_ok=True; st.oauth=[]
        st.truth={}; st.page=1000; st.dbx_limit=150*1024*1024; st.put_delay=0; st.fail={}; st.html=False; st.abs_href=False; st.href_lower=False; st.pcl_region='us'; st.ids={}; st.seq=0; st.cursors={}; st.oauth_delay=0
        st.revs={}; st.sessions={}; st.trash={}; st.put_rate=0; st.dbx_calls=[]; st.ranges=[]
    alphabet="ABCDEFGHIJKLMNPQRSTUVWXYZ23456789"
    ev=[];man={}
    if not reset and "/ZotCloud/attachments/_manifest.json" in st.files:
        man=json.loads(st.files["/ZotCloud/attachments/_manifest.json"])["files"]
    rnd=random.Random(prefix)
    for i in range(n):
        pk=prefix+"P"+"".join(rnd.choice(alphabet) for _ in range(6)); ak=prefix+"T"+"".join(rnd.choice(alphabet) for _ in range(6))
        size=rnd.randint(20_000,400_000)
        data=b"%PDF-1.4\n"+f"synthetic {prefix}{i}\n".encode()+rnd.randbytes(size)
        h=hashlib.sha256(data).hexdigest(); name=f"synthetic-{prefix}{i:03d}.pdf"
        kind="slow" if i%10==3 else "flaky" if i%10==6 else "dead" if i in(50,90) else "trunc" if i==70 else "ok"
        cp=f"attachments/{kind}-{name}"
        st.files["/ZotCloud/"+cp]=data
        man[h]=dict(originalName=name,size=len(data),uploadedBy="peer",uploadedAt="2026-01-01T00:00:00Z",extension=".pdf",cloudPath=cp,itemKey=ak,itemKeys=[ak],parentItemKey=pk)
        st.truth[ak]=dict(hash=h,name=name,kind=kind)
        b=dict(deviceId="peer",timestamp=snap_ts,vectorClock={"peer":1},type="add",entityType="item",libraryID=1)
        ev.append({**b,"id":"e"+pk,"entityKey":pk,"data":{"fields":{"itemType":"journalArticle","title":f"Synthetic article {prefix}{i}","date":"2024"},"creators":[{"firstName":"T","lastName":f"Author{i}","creatorType":"author"}],"tags":[],"collections":[]}})
        ev.append({**b,"id":"e"+ak,"entityKey":ak,"data":{"fields":{"itemType":"attachment","title":name},"creators":[],"tags":[],"collections":[],"parentKey":pk,"linkMode":"imported_file","contentType":"application/pdf","filename":name,"attachmentPath":"/peer/"+name,"attachmentHash":h}})
    f=st.files
    f["/ZotCloud/attachments/_manifest.json"]=json.dumps({"files":man}).encode()
    f[f"/ZotCloud/snapshots/{snap_ts}.json"]=json.dumps(ev).encode()
    f[f"/ZotCloud/snapshots/{snap_ts}.meta.json"]=json.dumps(dict(timestamp=snap_ts,deviceId="peer",itemCount=2*n,collectionCount=0,schemaVersion=1)).encode()
    f["/ZotCloud/manifest.json"]=json.dumps(dict(version="1.0",schemaVersion=1,libraryName="t",libraryID=1,createdAt="",lastModified="",devices={"peer":dict(name="peer",lastSeen="2026-01-01T00:00:00Z",zoteroVersion="",pluginVersion="")},vectorClock={"peer":1},totalItems=n,totalAttachments=n,snapshotInterval=86400)).encode()
    for d in("changelog","changelog/peer","snapshots","attachments"): st.dirs.add("/ZotCloud/"+d)
seed()
class H(BaseHTTPRequestHandler):
    protocol_version="HTTP/1.1"
    def log_message(self,*a): pass
    def out(self,code,body=b"",hdr=None):
        if isinstance(body,(dict,list)): body=json.dumps(body).encode()
        self.send_response(code)
        for k,v in (hdr or {}).items(): self.send_header(k,v)
        self.send_header("Content-Length",str(len(body))); self.end_headers()
        if self.command!="HEAD": self.wfile.write(body)
    def body(self):
        n=int(self.headers.get("Content-Length") or 0)
        if not (st.put_rate and self.command in("PUT","POST") and n>65536): return self.rfile.read(n)
        out=bytearray()
        while len(out)<n:
            d=self.rfile.read(min(65536,n-len(out)))
            if not d: break
            out+=d; time.sleep(len(d)/st.put_rate)
        return bytes(out)
    def serve_file(self,p,hdr=None):
        """GET with faults keyed by the file's kind."""
        data=st.files.get(p)
        if data is None: return False
        base=p.rsplit("/",1)[-1]; isatt="/attachments/" in p and not base.startswith("_")
        if isatt:
            with LOCK:
                st.active+=1; st.peak=max(st.peak,st.active); st.hits[p]=st.hits.get(p,0)+1; hit=st.hits[p]
        try:
            if isatt and st.faults:
                time.sleep(0.12*st.speed)
                if base.startswith("flaky") and hit<=2: self.out(503,b"busy"); return True
                if base.startswith("dead"): self.out(500,b"dead"); return True
                if base.startswith("trunc") and hit<=1: self.out(200,data[:len(data)//2],hdr); return True
                if base.startswith("slow"):
                    self.send_response(200); self.send_header("Content-Length",str(len(data))); self.end_headers()
                    c=max(1,len(data)//10)
                    for i in range(0,len(data),c): self.wfile.write(data[i:i+c]); self.wfile.flush(); time.sleep(0.3*st.speed)
                    return True
            self.out(200,data,hdr); return True
        finally:
            if isatt:
                with LOCK: st.active-=1
    def children(self,p):
        p=p.rstrip("/"); r={}
        for d in st.dirs:
            if d.startswith(p+"/") and "/" not in d[len(p)+1:] and d!="/": r[d]=None
        for f,v in st.files.items():
            if f.startswith(p+"/") and "/" not in f[len(p)+1:]: r[f]=len(v)
        return r
    def href(self,path):
        h=quote(path,safe="/")
        if st.href_lower: h=re.sub(r"%[0-9A-F]{2}",lambda x:x[0].lower(),h)
        return ("http://"+self.headers.get("Host","")+h) if st.abs_href else h
    def handle_any(self):
        u=urlparse(self.path); p=unquote(u.path); q={k:v[0] for k,v in parse_qs(u.query).items()}; m=self.command
        with LOCK: st.log.append((round(time.time(),3),m,p[:140]))
        if not p.startswith("/ctl/"):
            for k,code in st.fail.items():
                km,_,sub=k.partition(" ")
                if km==m and sub in p: 
                    self.body(); code,body=code if isinstance(code,list) else (code,{"error":"injected"})
                    return self.out(code,body,{"Retry-After":"30"} if code in(429,503) else None)
        for pre,fn in (("/ctl/",self.ctl),("/gapi",self.gdrive),("/goauth",self.oauth),("/dbx",self.dropbox),("/pcle",lambda p,q,m:self.pcloud(p,q,m,"eu")),("/pcl",self.pcloud)):
            if p.startswith(pre): return fn(p,q,m)
        return self.dav(p,m)
    do_GET=do_PUT=do_POST=do_PATCH=do_DELETE=do_HEAD=do_PROPFIND=do_MKCOL=do_MOVE=lambda s:s._safe()
    def _safe(self):
        try: self.handle_any()
        except (BrokenPipeError,ConnectionResetError): self.close_connection=True
    def ctl(self,p,q,m):
        c=p[5:]
        if c=="reset": seed(int(q.get("n",N)),q.get("prefix","A"))
        elif c=="more": seed(int(q["n"]),q["prefix"],int(q["ts"]),reset=False)
        elif c=="set":
            for k,v in q.items(): setattr(st,k,json.loads(v))
        elif c=="put": st.files[q["path"]]=q["data"].encode()
        elif c=="get": return self.out(200,st.files.get(q["path"],b""))
        elif c=="drop": st.files.pop(q["path"],None)
        elif c=="stat": return self.out(200,dict(peak=st.peak,active=st.active,hits=st.hits,oauth=st.oauth,nreq=len(st.log)))
        elif c=="truth": return self.out(200,st.truth)
        elif c=="calls": return self.out(200,dict(dbx=st.dbx_calls,ranges=st.ranges,trash=sorted(st.trash),dirs=sorted(st.dirs)))
        elif c=="log": return self.out(200,st.log[-int(q.get("n",50)):])
        elif c=="files": return self.out(200,{k:hashlib.sha256(v).hexdigest() for k,v in st.files.items()})
        self.out(200,b"ok")
    # --- WebDAV
    def dav(self,p,m):
        body=self.body()
        if not st.auth_ok or self.headers.get("Authorization")!="Basic "+base64.b64encode(b"test:test").decode():
            return self.out(401,b"no",{"WWW-Authenticate":'Basic realm="lab"'})
        if m!="GET" and p!="/": p=p.rstrip("/")
        if st.html: return self.out(200,b"<html><body><form>Please log in</form></body></html>",{"Content-Type":"text/html"})
        if m=="PUT" and st.put_delay: time.sleep(st.put_delay)
        tag=lambda b:'"'+hashlib.sha1(b).hexdigest()+'"'
        if m=="GET":
            if not self.serve_file(p,{"ETag":tag(st.files.get(p,b""))}): self.out(404,b"nf")
        elif m=="PUT":
            old=st.files.get(p); im=self.headers.get("If-Match"); inm=self.headers.get("If-None-Match")
            if (inm=="*" and old is not None) or (im and (old is None or tag(old)!=im)): return self.out(412,b"precondition")
            st.files[p]=body; self.out(201 if old is None else 204,hdr={"ETag":tag(body)})
        elif m=="DELETE":
            with LOCK:
                for k in [k for k in st.files if k==p or k.startswith(p+"/")]: del st.files[k]
                for k in [k for k in st.dirs if k==p or k.startswith(p+"/")]: st.dirs.discard(k)
            self.out(204)
        elif m=="MKCOL": st.dirs.add(p); self.out(201)
        elif m=="MOVE":
            d=unquote(urlparse(self.headers["Destination"]).path); st.files[d]=st.files.pop(p); self.out(201)
        elif m=="PROPFIND":
            isd=p in st.dirs; 
            if not isd and p not in st.files: return self.out(404,b"nf")
            def r(path,size):
                return f'<D:response><D:href>{self.href(path)}{"/" if size is None else ""}</D:href><D:propstat><D:prop><D:resourcetype>{"<D:collection/>" if size is None else ""}</D:resourcetype><D:getcontentlength>{size or 0}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'
            x=r(p,None if isd else len(st.files[p]))
            if self.headers.get("Depth")=="1" and isd: x+="".join(r(k,v) for k,v in self.children(p).items())
            self.out(207,f'<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">{x}</D:multistatus>'.encode(),{"Content-Type":"application/xml"})
        else: self.out(405)
    # --- OAuth token endpoint (all providers)
    def oauth(self,p,q,m):
        time.sleep(st.oauth_delay); b=parse_qs(self.body().decode()); st.oauth.append((p,b.get("grant_type",["?"])[0]))
        if not st.token_ok: return self.out(400,{"error":"invalid_grant"})
        self.out(200,dict(access_token="fresh",expires_in=3600,token_type="Bearer"))
    def bearer(self):
        if self.headers.get("Authorization","").replace("Bearer ","") not in("fresh","stored"): self.out(401,{"error":"unauth"}); return False
        return True
    # --- Google Drive v3 (opaque ids; a re-created path gets a new id)
    def gid(self,path):
        with LOCK:
            if path not in st.ids: st.seq+=1; st.ids[path]=f"id{st.seq:06d}"
            return st.ids[path]
    def gpath(self,i):
        return next((k for k,v in st.ids.items() if v==i and (k in st.files or k in st.dirs)),None)
    def gdrive(self,p,q,m):
        body=self.body()
        if not self.bearer(): return
        if "/session/" in p:
            ss=st.sessions[p]; a,b,total=map(int,re.match(r"bytes (\d+)-(\d+)/(\d+)",self.headers["Content-Range"]).groups())
            if a!=len(ss["data"]): return self.out(400,{"error":{"message":"bad range"}})
            ss["data"]+=body; st.ranges.append([a,b,total])
            if len(ss["data"])<total: return self.out(308,hdr={"Range":f"bytes=0-{len(ss['data'])-1}"})
            st.files[ss["path"]]=bytes(ss["data"]); return self.out(200,dict(id=self.gid(ss["path"]),name=ss["path"].split("/")[-1],size=str(total)))
        def session(path):
            st.seq+=1; key=f"/gapi/session/{st.seq}"; st.sessions[key]=dict(path=path,data=bytearray())
            return self.out(200,hdr={"Location":f"http://127.0.0.1:{PORT}{key}"})
        F="application/vnd.google-apps.folder"
        nf=lambda i:self.out(404,{"error":{"code":404,"message":f"File not found: {i}.","errors":[{"reason":"notFound"}]}})
        mt=re.match(r".*/files/([^/?]+)$",p)
        if mt:
            path=self.gpath(mt[1])
            if path is None: return nf(mt[1])
            if m=="GET" and q.get("alt")=="media":
                if not self.serve_file(path): nf(mt[1])
                return
            if m=="PATCH" and q.get("uploadType")=="resumable": return session(path)
            if m=="PATCH" and "/upload/" not in p and json.loads(body or b"{}").get("trashed"):
                for k in [k for k in list(st.files) if k==path or k.startswith(path+"/")]: st.trash[k]=st.files.pop(k); st.ids.pop(k,None)
                for k in [k for k in list(st.dirs) if k==path or k.startswith(path+"/")]: st.dirs.discard(k); st.ids.pop(k,None)
                return self.out(200,dict(id=mt[1],trashed=True))
            if m=="PATCH" and "/upload/" in p: st.files[path]=body; return self.out(200,dict(id=mt[1],name=path.split("/")[-1],size=str(len(body))))
            if m=="DELETE":
                for k in [k for k in list(st.files) if k==path or k.startswith(path+"/")]: st.files.pop(k); st.ids.pop(k,None)
                for k in [k for k in list(st.dirs) if k==path or k.startswith(path+"/")]: st.dirs.discard(k); st.ids.pop(k,None)
                return self.out(204)
            return self.out(200,dict(id=mt[1],name=path.split("/")[-1]))
        if m=="GET":
            qs=q.get("q","")
            lit=r"'((?:[^'\\]|\\.)*)'"
            clause=rf"(?:name\s*=\s*{lit}|{lit}\s+in\s+parents|trashed\s*=\s*false|mimeType\s*=\s*{lit})"
            if not re.fullmatch(rf"\s*{clause}(\s+and\s+{clause})*\s*",qs): return self.out(400,{"error":{"code":400,"message":"Invalid Value","errors":[{"reason":"invalid","location":"q"}]}})
            par=re.search(rf"{lit}\s+in\s+parents",qs); nm=re.search(rf"name\s*=\s*{lit}",qs)
            name=re.sub(r"\\(.)",r"\1",nm[1]) if nm else None
            pp="" if not par or par[1]=="root" else self.gpath(par[1])
            if pp is None: return nf(par[1])
            res=[dict(id=self.gid(k),name=k.split("/")[-1],size=str(v or 0),mimeType=F if v is None else "application/pdf") for k,v in sorted(self.children(pp).items()) if name is None or k.split("/")[-1]==name]
            size=min(int(q.get("pageSize",100)),st.page); off=int(q.get("pageToken",0)); out={"files":res[off:off+size]}
            if off+size<len(res): out["nextPageToken"]=str(off+size)
            return self.out(200,out)
        def child(meta):
            par=(meta.get("parents")or["root"])[0]
            base="" if par=="root" else self.gpath(par)
            return None if base is None else base+"/"+meta["name"]
        if m=="POST" and q.get("uploadType")=="resumable":
            meta=json.loads(body); k=child(meta)
            return nf(meta["parents"][0]) if k is None else session(k)
        if m=="POST" and "/upload/" in p:
            bd=self.headers["Content-Type"].split("boundary=")[1].encode(); parts=body.split(b"--"+bd); meta=json.loads(parts[1].split(b"\r\n\r\n",1)[1]); data=parts[2].split(b"\r\n\r\n",1)[1][:-2]
            k=child(meta)
            if k is None: return nf(meta["parents"][0])
            st.files[k]=data; return self.out(200,dict(id=self.gid(k),name=meta["name"],size=str(len(data))))
        if m=="POST":
            meta=json.loads(body); k=child(meta)
            if k is None: return nf(meta["parents"][0])
            st.dirs.add(k); return self.out(200,dict(id=self.gid(k),name=meta["name"]))
        self.out(400)
    # --- Dropbox v2
    def dropbox(self,p,q,m):
        body=self.body()
        if not self.bearer(): return
        raw=self.headers.get("Dropbox-API-Arg") or "{}"
        if any(ord(c)>126 for c in raw): return self.out(400,b'Error in call to API function: HTTP header "Dropbox-API-Arg": could not decode input as JSON',{"Content-Type":"text/plain"})
        arg=json.loads(raw)
        def err(tag): self.out(409,{"error_summary":tag+"/..","error":{".tag":tag.split("/")[0]}})
        nf=lambda t="path/not_found":err(t)
        def rev(k): 
            if k not in st.revs: st.seq+=1; st.revs[k]=f"{st.seq:09x}"
            return st.revs[k]
        ent=lambda k,v:{".tag":"folder" if v is None else "file","name":k.split("/")[-1],"path_display":k,"size":v or 0}
        def page(items,limit):
            n=min(limit,st.page); cur=""
            if len(items)>n:
                st.seq+=1; cur=f"c{st.seq}"; st.cursors[cur]=(items[n:],limit)
            self.out(200,{"entries":items[:n],"cursor":cur,"has_more":bool(cur)})
        def commit(a,data):
            k=a["path"]; old=st.files.get(k); mode=a.get("mode",{}).get(".tag")
            if (mode=="add" and old is not None) or (mode=="update" and (old is None or rev(k)!=a["mode"]["update"])): return err("path/conflict/file")
            st.files[k]=data; st.revs.pop(k,None)
            d=k.rsplit("/",1)[0]
            while d: st.dirs.add(d); d=d.rsplit("/",1)[0]
            self.out(200,dict(name=k.split("/")[-1],path_display=k,size=len(data),rev=rev(k)))
        st.dbx_calls.append(p.split("/dbx/",1)[1])
        if "/files/upload" in p and len(body)>st.dbx_limit: return err("payload_too_large")
        if p.endswith("/files/download"):
            k=arg["path"]
            if k not in st.files or not self.serve_file(k,{"Dropbox-API-Result":json.dumps({"rev":rev(k)})}): nf()
        elif p.endswith("/files/upload"): commit(arg,body)
        elif p.endswith("/upload_session/start"):
            st.seq+=1; i=f"s{st.seq}"; st.sessions[i]=bytearray(body); self.out(200,{"session_id":i})
        elif p.endswith("/upload_session/append_v2") or p.endswith("/upload_session/finish"):
            data=st.sessions[arg["cursor"]["session_id"]]
            if len(data)!=arg["cursor"]["offset"]: return err("lookup_failed/incorrect_offset")
            data+=body
            if p.endswith("finish"): commit(arg["commit"],bytes(data))
            else: self.out(200,b"null")
        elif p.endswith("/get_metadata"):
            k=json.loads(body)["path"]
            if k not in st.files and k not in st.dirs: return nf()
            self.out(200,ent(k,None if k in st.dirs else len(st.files[k])))
        elif p.endswith("/list_folder"):
            a=json.loads(body)
            if a["path"] not in st.dirs and a["path"]!="": return nf()
            page([ent(k,v) for k,v in sorted(self.children(a["path"]).items())],a.get("limit",2000))
        elif p.endswith("/list_folder/continue"): page(*st.cursors.pop(json.loads(body)["cursor"]))
        elif p.endswith("create_folder_v2"):
            k=json.loads(body)["path"]
            if k in st.dirs: return err("path/conflict/folder")
            st.dirs.add(k); self.out(200,{})
        elif p.endswith("delete_v2"):
            a=json.loads(body)["path"]
            if a not in st.files and a not in st.dirs: return nf("path_lookup/not_found")
            for k in [k for k in list(st.files) if k==a or k.startswith(a+"/")]: del st.files[k]
            for k in [k for k in list(st.dirs) if k==a or k.startswith(a+"/")]: st.dirs.discard(k)
            self.out(200,{})
        else: self.out(200,{})
    # --- pCloud (every answer is HTTP 200 with "result")
    def pcloud(self,p,q,m,region="us"):
        body=self.body(); c=p.split("/")[2]
        err=lambda n,t:self.out(200,{"result":n,"error":t})
        if c=="dl":
            if not self.serve_file("/"+p.split("/",3)[3]): self.out(404)
            return
        tok=self.headers.get("Authorization","").replace("Bearer ","") or q.get("access_token","")
        if region!=st.pcl_region or tok not in("fresh","stored"): return err(2000,"Log in failed.")
        if c=="userinfo": return self.out(200,{"result":0,"quota":10**10,"usedquota":1})
        path=q.get("path",""); parent=path.rsplit("/",1)[0] or "/"
        if c=="getfilelink":
            if path not in st.files: return err(2009,"File not found.")
            return self.out(200,{"result":0,"hosts":[f"127.0.0.1:{PORT}/pcl{'e' if region=='eu' else ''}/dl"],"path":quote(path)})
        if c=="listfolder":
            if path not in st.dirs: return err(2005,"Directory does not exist.")
            return self.out(200,{"result":0,"metadata":{"contents":[dict(name=k.split("/")[-1],size=v or 0,isfolder=v is None) for k,v in self.children(path).items()]}})
        if c=="createfolderifnotexists":
            if parent not in st.dirs: return err(2002,"A component of parent directory does not exist.")
            st.dirs.add(path); return self.out(200,{"result":0})
        fid=lambda k:int(hashlib.sha1(k.encode()).hexdigest()[:8],16)
        if c=="uploadfile":
            if path not in st.dirs: return err(2005,"Directory does not exist.")
            bd=self.headers["Content-Type"].split("boundary=")[1].encode()
            head,data=body.split(b"\r\n\r\n",1); data=data[:-len(b"\r\n--"+bd+b"--\r\n")]
            name=re.search(rb'filename="([^"]*)"',head)[1].decode(); k=path.rstrip("/")+"/"+name; st.files[k]=data
            return self.out(200,{"result":0,"metadata":[{"name":name,"size":len(data),"fileid":fid(k)}]})
        if c=="stat":
            if path not in st.files and path not in st.dirs: return err(2009,"File not found.")
            return self.out(200,{"result":0,"metadata":{"name":path.split("/")[-1],"size":len(st.files.get(path,b"")),"isfolder":path in st.dirs}})
        if c=="renamefile":
            src=next((k for k in st.files if str(fid(k))==q.get("fileid")),path)
            if src not in st.files: return err(2009,"File not found.")
            st.files[q["topath"]]=st.files.pop(src); return self.out(200,{"result":0})
        if c=="deletefile":
            if path not in st.files: return err(2009,"File not found.")
            del st.files[path]; return self.out(200,{"result":0})
        if c=="deletefolderrecursive":
            if path not in st.dirs: return err(2005,"Directory does not exist.")
            for k in [k for k in list(st.files) if k.startswith(path+"/")]: del st.files[k]
            for k in [k for k in list(st.dirs) if k==path or k.startswith(path+"/")]: st.dirs.discard(k)
            return self.out(200,{"result":0})
        self.out(200,{"result":0})
ThreadingHTTPServer(("127.0.0.1",PORT),H).serve_forever()
