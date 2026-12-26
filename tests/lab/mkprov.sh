#!/bin/bash
# mkmock.sh IN.xpi OUT.xpi PORT
d=$(mktemp -d); cd $d; unzip -q $1
sed -i -e "s#https://www.googleapis.com/drive/v3#http://127.0.0.1:$3/gapi/drive/v3#g; s#https://www.googleapis.com/upload/drive/v3#http://127.0.0.1:$3/gapi/upload/drive/v3#g; s#https://oauth2.googleapis.com/token#http://127.0.0.1:$3/goauth/google#g; s#https://api.dropboxapi.com/oauth2/token#http://127.0.0.1:$3/goauth/dropbox#g; s#https://api.dropboxapi.com/2#http://127.0.0.1:$3/dbx#g; s#https://content.dropboxapi.com/2#http://127.0.0.1:$3/dbx#g; s#https://api.pcloud.com#http://127.0.0.1:$3/pcl#g; s#https://eapi.pcloud.com#http://127.0.0.1:$3/pcle#g; s#https://\${linkData#http://\${linkData#g" index.js
zip -qr $2 .; grep -c "127.0.0.1:$3" index.js
sed -i 's/^\(\s*\)function createProvider(type) {/\1Zotero.ZCLab = { create: (t) => createProvider(t) };\n&/' index.js; zip -qr $2 index.js; grep -c "Zotero.ZCLab" index.js
