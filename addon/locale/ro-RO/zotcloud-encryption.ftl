# Erori și avertizări
zotcloud-enc-decide = Încărcările sunt oprite. „Criptează datele înainte de încărcare” era bifată, dar versiunile anterioare nu criptau nimic: ce se află în acest dosar din cloud este stocat necriptat. Alegeți în setările ZotCloud: continuați fără criptare sau conectați un dosar nou, criptat. Descărcările funcționează în continuare și nu s-a șters nimic.
zotcloud-enc-passphrase-missing = Fraza de acces pentru criptare nu este salvată pe acest calculator. Introduceți-o în setările ZotCloud. Până atunci nu se încarcă și nu se descarcă nimic.
zotcloud-enc-passphrase-wrong = Această frază de acces nu deschide dosarul criptat sau fișierul encryption.json a fost modificat.
zotcloud-enc-created-elsewhere = Alt dispozitiv tocmai a criptat acest dosar cu altă frază de acces. Conectați din nou și introduceți-o pe aceea.
zotcloud-enc-folder-not-empty = Acest dosar conține deja date. Criptarea are nevoie de un dosar nou și gol; în acesta nu s-a schimbat nimic.
zotcloud-enc-folder-is-encrypted = Acest dosar din cloud este criptat. Conectați-l din nou în setările ZotCloud și introduceți fraza lui de acces. Nu se mai trimite nimic.
zotcloud-enc-closed = Setările de criptare ale acestei conexiuni lipsesc sau aparțin altui dosar. Conectați din nou în setările ZotCloud. Nu se mai trimite nimic.
zotcloud-enc-header-missing = Fișierul encryption.json lipsește din dosarul criptat din cloud. Nu se mai trimite nimic. Dacă dosarul a fost golit sau șters, conectați unul nou.
zotcloud-enc-header-changed = Fișierul encryption.json din dosarul din cloud nu este cel cu care s-a conectat acest calculator. Nu se mai trimite nimic. Dacă dosarul a fost înlocuit intenționat, conectați-l din nou.
zotcloud-enc-header-invalid = Fișierul encryption.json din dosarul din cloud este deteriorat sau nu a fost scris de ZotCloud.
zotcloud-enc-header-version = Acest dosar a fost criptat de o versiune mai nouă de ZotCloud. Actualizați ZotCloud pe acest calculator.
zotcloud-enc-header-kdf = Fișierul encryption.json cere parametri de criptare nesiguri, așa că dosarul a fost refuzat.
zotcloud-enc-damaged = { $path } din dosarul criptat este deteriorat, modificat sau nu a fost scris de un dispozitiv care cunoaște fraza de acces. Nu a fost folosit.
zotcloud-enc-rollback = Serverul a trimis o versiune a fișierului { $path } mai veche decât cea văzută deja de acest calculator. Nu a fost folosită. Dacă pe server s-a restaurat o copie de rezervă, puteți accepta această versiune în setările ZotCloud.
zotcloud-enc-foreign = { $count ->
    [one] { $connection }: în dosarul criptat este un element care nu a fost criptat de ZotCloud. El este ignorat.
    [few] { $connection }: în dosarul criptat sunt { $count } elemente care nu au fost criptate de ZotCloud. Ele sunt ignorate.
   *[other] { $connection }: în dosarul criptat sunt { $count } de elemente care nu au fost criptate de ZotCloud. Ele sunt ignorate.
  } Este posibil ca o versiune mai veche de ZotCloud de pe alt dispozitiv să scrie acolo: deconectați-o.
zotcloud-enc-header-hidden = Acest dosar pare să conțină date criptate, dar serverul nu a trimis fișierul encryption.json. Nu se trimite nimic acolo. Restaurați encryption.json sau alegeți alt dosar. Elementul care pare criptat: { $name }
zotcloud-enc-being-created = Alt dispozitiv criptează acum acest dosar sau a fost întrerupt în timp ce îl cripta: a lăsat acolo fișierul marcaj { $file }. Încercați din nou peste un minut. Dacă fișierul este tot acolo și niciunul dintre dispozitivele dvs. nu conectează acum acest dosar, puteți șterge fără risc acest fișier din dosarul din cloud (nu conține date) și vă puteți conecta din nou.
zotcloud-enc-plain-arrived = În acest dosar s-a scris ceva necriptat în timp ce era criptat. Nu s-a șters nimic. Alegeți alt dosar pentru criptare. Pentru a-l folosi în continuare pe acesta fără criptare, ștergeți întâi encryption.json din el.
zotcloud-enc-damaged-stored = { $path } din dosarul criptat este deteriorat, modificat sau nu a fost scris de un dispozitiv care cunoaște fraza de acces. Nu a fost folosit și nu a fost șters. Numele lui pe server: { $stored }
zotcloud-enc-damaged-list = { $path } din dosarul criptat este deteriorat, modificat sau nu a fost scris de un dispozitiv care cunoaște fraza de acces. Nu a fost folosit și nu s-a schimbat nimic. Până când este refăcut, sincronizarea cu acest dosar este oprită sau incompletă: deschideți setările ZotCloud și alegeți „Refă lista”. Numele lui pe server: { $stored }
zotcloud-enc-damaged-file-help = Restul a fost citit. Pe calculatorul care a scris fișierul deteriorat alegeți „Forțează sincronizarea completă”: își trimite datele din nou. Dacă acel calculator nu mai există, alegeți „Continuă fără el” în setările ZotCloud.
zotcloud-enc-name-too-long = Acest nume este prea lung pentru un dosar criptat.
zotcloud-enc-file-too-large = Acest fișier este prea mare pentru a fi criptat.
zotcloud-enc-outside = { $path } este în afara dosarului criptat din cloud.
zotcloud-enc-reserved = Această cale este rezervată pentru ZotCloud.

# Fraza de acces
zotcloud-enc-passphrase-short = Folosiți cel puțin 12 caractere, de exemplu patru sau cinci cuvinte fără legătură între ele.
zotcloud-enc-passphrase-simple = Această frază de acces este prea ușor de ghicit. Folosiți patru sau cinci cuvinte fără legătură între ele.
zotcloud-enc-passphrase-differs = Cele două fraze de acces nu sunt identice.

# Setări
zotcloud-enc-option = Criptează acest dosar (AES-256)
zotcloud-enc-folder = Dosar din cloud (nou sau deja criptat)
zotcloud-enc-passphrase = Frază de acces
zotcloud-enc-passphrase-again = Fraza de acces, încă o dată (doar pentru un dosar nou)
zotcloud-enc-warning = Notați fraza de acces. Nimeni nu o poate recupera: fără ea, datele din cloud nu pot fi citite pe niciun dispozitiv. Biblioteca locală nu este afectată.
zotcloud-enc-what = Titlurile, notele, fișierele și numele lor sunt criptate înainte de încărcare. Serverul vede în continuare câte fișiere sunt, dimensiunea exactă a fiecăruia și când se schimbă. Dosarul trebuie să fie nou și gol sau unul criptat cu ZotCloud pe alt dispozitiv. Versiunile mai vechi de ZotCloud nu îl pot folosi. Șabloanele pentru dosare și nume de fișiere nu au efect într-un dosar criptat.
zotcloud-enc-needs-passphrase = Acest dosar este criptat. Introduceți fraza lui de acces și conectați din nou.
zotcloud-enc-session-only = Fraza de acces nu a putut fi salvată în managerul de parole Zotero. Va trebui să o introduceți din nou după repornirea Zotero.
zotcloud-enc-option-note = Criptarea se alege pentru fiecare dosar din cloud, când îl conectați. Un dosar care conține deja date necriptate nu poate fi convertit: conectați unul nou și gol.
zotcloud-enc-state-encrypted = Criptat (AES-256)
zotcloud-enc-state-plain = Necriptat
zotcloud-enc-choice-continue = Continuă fără criptare
zotcloud-enc-choice-new-folder = Conectează un dosar nou, criptat...
zotcloud-enc-save = Salvează fraza de acces
zotcloud-enc-accept = Acceptă această versiune mai veche
zotcloud-enc-disconnect-note = Și fraza de acces pentru criptare este ștearsă de pe acest calculator. Veți avea nevoie de ea pentru a conecta din nou acest dosar.
zotcloud-enc-rebuild = Refă lista
zotcloud-enc-rebuild-what = Deteriorat în cloud: { $path }. Se poate face o listă nouă din fișierele aflate în dosar și din ce știe acest calculator. Cea deteriorată se păstrează ca o copie și nu se șterge niciun fișier. Celelalte calculatoare adaugă ce știu numai ele la următoarea lor sincronizare.
zotcloud-enc-rebuilt = { $connection }: lista deteriorată a fost refăcută. O copie a ceea ce era acolo se păstrează în dosarul criptat: { $files }.
zotcloud-enc-rebuilt-unlisted = { $count ->
    [one] Un fișier din cloud nu este în lista nouă, fiindcă acest calculator nu știe cărei înregistrări îi aparține. Nu a fost șters; calculatorul care l-a încărcat îl adaugă la următoarea sincronizare.
    [few] { $count } fișiere din cloud nu sunt în lista nouă, fiindcă acest calculator nu știe căror înregistrări le aparțin. Nu au fost șterse; calculatoarele care le-au încărcat le adaugă la următoarea sincronizare.
   *[other] { $count } de fișiere din cloud nu sunt în lista nouă, fiindcă acest calculator nu știe căror înregistrări le aparțin. Nu au fost șterse; calculatoarele care le-au încărcat le adaugă la următoarea sincronizare.
  }
zotcloud-enc-damaged-files = Fișiere de modificări deteriorate în cloud: { $files }. Pe calculatorul care le-a scris alegeți „Forțează sincronizarea completă”: își trimite datele din nou. Dacă mergeți mai departe fără ele, modificările aflate numai în ele vor lipsi aici. Fișierele rămân în cloud.
zotcloud-enc-go-on = Continuă fără el
