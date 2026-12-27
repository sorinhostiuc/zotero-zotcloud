zotcloud-menu-sync = ZotCloud - Sincronizează acum
zotcloud-menu-progress = ZotCloud - Progresul transferurilor
zotcloud-menu-force-sync = ZotCloud - Forțează sincronizarea completă
zotcloud-menu-browser = ZotCloud - Explorator cloud
zotcloud-menu-settings = Setări ZotCloud...
zotcloud-status-synced = ZotCloud sincronizat
zotcloud-status-syncing = Se sincronizează...
zotcloud-status-progress = Se sincronizează { $done }/{ $total }
zotcloud-status-not-connected = ZotCloud neconectat
zotcloud-status-error = Eroare de sincronizare
zotcloud-status-conflicts = { $count ->
        [one] { $count } conflict
        [few] { $count } conflicte
       *[other] { $count } de conflicte
    }
zotcloud-status-paused = ZotCloud în pauză
zotcloud-status-paused-short = Pauză
zotcloud-status-problems = { $count ->
        [one] { $count } problemă
        [few] { $count } probleme
       *[other] { $count } de probleme
    }
zotcloud-status-notices = { $count ->
        [one] { $count } notificare
        [few] { $count } notificări
       *[other] { $count } de notificări
    }
zotcloud-status-last-sync = Ultima sincronizare: { $time }
zotcloud-status-disconnected-short = Neconectat
zotcloud-title-paused = Sincronizarea automată este în pauză. Clic pentru reluare și sincronizare.
zotcloud-title-sync = Clic pentru sincronizare
zotcloud-title-not-connected = Niciun serviciu cloud nu este conectat. Deschideți Setări ZotCloud pentru a adăuga unul.
zotcloud-toolbar-details = ZotCloud: progresul transferurilor, jurnal și erori
zotcloud-meta-via = { $time } prin { $provider }
zotcloud-meta-provider = prin { $provider }
zotcloud-meta-never = Încă nesincronizat
zotcloud-time-now = chiar acum
zotcloud-time-minutes = acum { $count } min
zotcloud-time-hours = acum { $count } h
zotcloud-time-days = acum { $count } zile
zotcloud-progress-title = Transferuri ZotCloud
zotcloud-progress-cancel = Anulează
zotcloud-progress-sync = Sincronizează acum
zotcloud-progress-resume = Reia
zotcloud-progress-retry = Reîncearcă eșuările
zotcloud-progress-active = În curs
zotcloud-progress-notices = Notificări
zotcloud-progress-problems = Probleme
zotcloud-progress-journal = Jurnal
zotcloud-progress-paused = În pauză: sincronizarea automată este oprită până la reluare
zotcloud-progress-idle = Niciun transfer în curs
zotcloud-progress-cannot-cancel = Acest pas trebuie terminat pentru ca datele din cloud să rămână complete
zotcloud-run-upload = Se încarcă atașamentele
zotcloud-run-download = Se descarcă atașamentele
zotcloud-run-reorganize = Se reorganizează atașamentele
zotcloud-force-failed = Sincronizarea completă forțată a eșuat: { $error }
zotcloud-outcome-failed-files = { $count ->
        [one] { $count } fișier a eșuat, vedeți Progresul transferurilor
        [few] { $count } fișiere au eșuat, vedeți Progresul transferurilor
       *[other] { $count } de fișiere au eșuat, vedeți Progresul transferurilor
    }
zotcloud-error-unreadable = { $count } obiect(e) din biblioteca Zotero nu pot fi citite, deci operația nu s-a făcut și nu s-a schimbat nimic: { $names }
zotcloud-notice-rebuilt = Baza de date proprie a ZotCloud (zotcloud.sqlite) lipsea și este refăcută prin compararea bibliotecii cu cloudul. Diferențele apar drept conflicte. Elementele șterse definitiv aici cu puțin timp înainte pot reveni.
zotcloud-notice-manifest-repaired = { $connection }: fișierul manifest.json din cloud era trunchiat și niciun calculator nu putea sincroniza. A fost completat din restul datelor din cloud; o copie a fișierului deteriorat este în { $file }
zotcloud-notice-unread = { $count } obiect(e) din biblioteca Zotero nu pot fi citite și sunt lăsate în afara sincronizării; restul se sincronizează. ZotCloud le încearcă din nou la fiecare sincronizare: { $names }
zotcloud-notice-library = ZotCloud nu a putut citi complet biblioteca Zotero, deci nu sincronizează. Încearcă din nou la fiecare sincronizare. { $error }
zotcloud-error-busy = O sincronizare este deja în curs. Așteptați să se termine.
zotcloud-notice-defaults = Activate acum în mod implicit: { $options }. Puteți schimba în Setări ZotCloud.
zotcloud-option-syncAttachments = sincronizarea atașamentelor
zotcloud-option-syncStandaloneNotes = notele independente
zotcloud-option-syncChildNotes = notele atașate
zotcloud-option-syncAnnotations = adnotările PDF
zotcloud-option-syncOnStartup = sincronizarea la pornire
zotcloud-option-syncOnChange = sincronizare după o modificare
zotcloud-settings-title = Setări ZotCloud
zotcloud-settings-providers = Servicii cloud
zotcloud-settings-sync-options = Opțiuni de sincronizare
zotcloud-settings-file-organization = Organizarea fișierelor
zotcloud-settings-this-device = Acest dispozitiv
zotcloud-settings-connected-devices = Dispozitive conectate
zotcloud-settings-sync-interval = Interval de sincronizare
zotcloud-settings-max-attachment = Dimensiunea maximă a atașamentelor
zotcloud-settings-sync-attachments = Sincronizează atașamentele (PDF-uri, capturi)
zotcloud-settings-sync-standalone-notes = Sincronizează notele independente
zotcloud-settings-sync-child-notes = Sincronizează notele atașate înregistrărilor
zotcloud-settings-sync-annotations = Sincronizează adnotările PDF (evidențieri, comentarii)
zotcloud-settings-sync-on-startup = Sincronizează la pornire
zotcloud-settings-sync-on-change = Sincronizează la modificări (cu întârziere de 30 s)
zotcloud-interval-minutes = { $count ->
        [one] 1 minut
        [few] { $count } minute
       *[other] { $count } de minute
    }
zotcloud-interval-hour = 1 oră
zotcloud-interval-manual = Doar manual
zotcloud-size-unlimited = Fără limită
zotcloud-settings-organize-by = Organizează fișierele după
zotcloud-settings-organize-none = Fără (un singur dosar)
zotcloud-settings-organize-author = Autor
zotcloud-settings-organize-year = An
zotcloud-settings-organize-itemtype = Tipul înregistrării
zotcloud-settings-organize-journal = Revistă
zotcloud-settings-organize-author-year = Autor / An
zotcloud-settings-organize-year-author = An / Autor
zotcloud-settings-filename-pattern = Șablon pentru numele fișierului
zotcloud-settings-filename-separator = Separator între câmpuri
zotcloud-separator-space = Spațiu ( )
zotcloud-separator-underscore = Liniuță jos (_)
zotcloud-separator-hyphen = Cratimă (-)
zotcloud-separator-dot = Punct (.)
zotcloud-settings-starred-folder = Dosar pentru lucrările marcate (gol = dezactivat)
zotcloud-settings-trashed-folder = Dosar pentru elementele din coș (gol = dezactivat)
zotcloud-settings-tags = Câmpuri: { $tags }
zotcloud-settings-preview = Previzualizare:
zotcloud-reorganize = Reorganizează fișierele existente
zotcloud-reorganize-busy = Se reorganizează...
zotcloud-reorganize-no-provider = Niciun serviciu cloud conectat.
zotcloud-reorganize-done = { $count ->
        [one] Gata: { $count } fișier mutat.
        [few] Gata: { $count } fișiere mutate.
       *[other] Gata: { $count } de fișiere mutate.
    }
zotcloud-reorganize-nothing = Toate fișierele sunt deja la locul lor.
zotcloud-failed-with = Eșec: { $error }
zotcloud-settings-cloud-folder = Calea dosarului din cloud
zotcloud-settings-cloud-folder-hint = Se aplică serviciilor conectate de acum înainte. Cele deja conectate își păstrează dosarul.
zotcloud-settings-device-name = Numele dispozitivului
zotcloud-settings-device-id = ID dispozitiv: { $id }
zotcloud-device-this = acest dispozitiv
zotcloud-device-online = Activ acum
zotcloud-device-last-seen = Văzut ultima dată: { $time }
zotcloud-provider-connected = Conectat
zotcloud-provider-disabled = Dezactivat
zotcloud-provider-connect = Conectează
zotcloud-provider-disconnect = Deconectează
zotcloud-provider-add-another = Adaugă alt serviciu...
zotcloud-provider-select = Alegeți serviciul...
zotcloud-actions-title = Acțiuni de sincronizare
zotcloud-actions-help = Folosiți-le când sincronizarea s-a decalat. Trimiterea suprascrie cloudul cu biblioteca locală. Aducerea suprascrie datele locale cu cele din cloud.
zotcloud-actions-push = Trimite local → Cloud
zotcloud-actions-pushing = Se trimite...
zotcloud-actions-pull = Adu Cloud → Local
zotcloud-actions-pulling = Se aduce...
zotcloud-actions-force = Forțează sincronizarea completă (în ambele sensuri)
zotcloud-actions-deleting = Se șterge...
zotcloud-actions-deleted = Șters!
zotcloud-action-done = Gata!
zotcloud-action-failed = Eșec
zotcloud-settings-danger-zone = Zonă periculoasă
zotcloud-settings-delete-cloud = Șterge datele din cloud
zotcloud-settings-export-log = Exportă jurnalul de depanare
zotcloud-export-title = Salvează jurnalul de depanare
zotcloud-export-saved = Salvat în { $path }
zotcloud-export-copied = Fișierul nu a putut fi salvat; jurnalul a fost copiat în clipboard.
zotcloud-export-failed = Jurnalul de depanare nu a putut fi exportat.
zotcloud-confirm-cancel = Anulează
zotcloud-confirm-target = { $provider }: dosarul { $folder }
zotcloud-confirm-push-title = Trimiteți biblioteca locală în cloud?
zotcloud-confirm-push-action = Trimite local → Cloud
zotcloud-confirm-push-summary = Datele ZotCloud din dosarul de mai sus sunt înlocuite cu biblioteca de pe acest calculator.
zotcloud-confirm-push-irreversible = Acțiunea nu poate fi anulată: ce există doar în cloud, inclusiv modificările de pe alte dispozitive, se poate pierde.
zotcloud-confirm-pull-title = Aduceți copia din cloud în această bibliotecă?
zotcloud-confirm-pull-action = Adu Cloud → Local
zotcloud-confirm-pull-summary = Starea din cloud se aplică bibliotecii locale. Elementele care există doar aici sunt păstrate.
zotcloud-confirm-pull-irreversible = Acțiunea nu poate fi anulată: modificările locale ale elementelor existente și în cloud sunt suprascrise.
zotcloud-confirm-delete-title = Ștergeți datele din cloud?
zotcloud-confirm-delete-action = Șterge datele din cloud
zotcloud-confirm-delete-summary = Fișierele din lista de mai jos sunt șterse din dosarul de mai sus. Fișierele care nu sunt create de ZotCloud rămân, iar biblioteca locală nu este atinsă.
zotcloud-confirm-delete-irreversible = Acțiunea nu poate fi anulată. Fișierele care nu au fost descărcate pe acest calculator se pierd.
zotcloud-confirm-disconnect-title = Deconectați acest serviciu?
zotcloud-confirm-disconnect-action = Deconectează
zotcloud-confirm-disconnect-summary = ZotCloud nu mai sincronizează cu el și uită datele de autentificare. Nu se șterge nimic, nici din cloud, nici din bibliotecă.
zotcloud-confirm-disconnect-irreversible = Pentru a sincroniza din nou va trebui să vă autentificați din nou.
zotcloud-form-server-url = Adresa serverului
zotcloud-form-username = Utilizator
zotcloud-form-password = Parolă
zotcloud-form-import = Importă din Zotero
zotcloud-form-test = Testează conexiunea
zotcloud-form-testing = Se testează...
zotcloud-form-connecting = Se conectează...
zotcloud-form-success = Conexiune reușită!
zotcloud-form-need-url = Introduceți o adresă WebDAV.
zotcloud-form-initial-sync = Se face prima sincronizare...
zotcloud-form-preset-hint = Folosește datele obișnuite ale contului — nu sunt necesare chei API.
zotcloud-form-imported = Datele au fost importate din setările de sincronizare Zotero.
zotcloud-form-not-imported = Zotero nu are sincronizare WebDAV configurată sau parola nu a fost găsită.
zotcloud-form-client-id = Client ID / cheia aplicației
zotcloud-form-client-secret = Client Secret
zotcloud-form-need-client-id = Client ID este obligatoriu.
zotcloud-form-authenticate = Autentifică și conectează
zotcloud-form-console = Deschide consola pentru dezvoltatori
zotcloud-form-opening = Se deschide browserul pentru autorizare...
zotcloud-browser-title = Explorator ZotCloud
zotcloud-browser-provider = Serviciu
zotcloud-browser-refresh = Reîmprospătează
zotcloud-browser-user = Utilizator
zotcloud-browser-pass = Parolă
zotcloud-browser-folder = Dosar
zotcloud-browser-user-placeholder = utilizator
zotcloud-browser-pass-placeholder = parolă
zotcloud-browser-overview = Prezentare
zotcloud-browser-library = Bibliotecă
zotcloud-browser-attachments = Atașamente
zotcloud-browser-changelog = Istoric
zotcloud-browser-raw = Date brute
zotcloud-browser-empty = Conectați un serviciu cloud pentru a vedea datele sincronizate.
zotcloud-browser-references = Referințe
zotcloud-browser-from-snapshot = Din ultima copie
zotcloud-browser-files = Fișiere atașate
zotcloud-browser-collections = Colecții
zotcloud-browser-devices = Dispozitive
zotcloud-browser-modified = Ultima modificare
zotcloud-browser-no-manifest = Niciun manifest pe server. Ați sincronizat cel puțin o dată?
zotcloud-browser-no-snapshot = Nicio copie găsită. Rulați întâi o sincronizare.
zotcloud-browser-no-attachments = Niciun manifest de atașamente.
zotcloud-browser-no-changelog = Nicio intrare în istoric.
zotcloud-browser-search-references = Caută referințe...
zotcloud-browser-search-files = Caută fișiere...
zotcloud-browser-all-types = Toate tipurile
zotcloud-browser-col-title = Titlu
zotcloud-browser-col-authors = Autori
zotcloud-browser-col-type = Tip
zotcloud-browser-col-filename = Nume fișier
zotcloud-browser-col-path = Cale în cloud
zotcloud-browser-col-size = Dimensiune
zotcloud-browser-col-key = Cheie
zotcloud-browser-col-hash = Hash
zotcloud-browser-col-uploaded = Încărcat
zotcloud-browser-col-download = Descarcă
zotcloud-browser-first = Prima
zotcloud-browser-last = Ultima
zotcloud-browser-download-failed = Descărcarea a eșuat: { $error }
# Conflict dialog (not opened yet)
zotcloud-notice-too-large = { $name } nu a fost încărcat: { $size } MB depășește limita de mărime a atașamentelor din Setările ZotCloud.
zotcloud-transfer-cancel-file = Anulează acest fișier
zotcloud-plan-remove-files = Marchează și aceste fișiere pentru eliminare. Ele există numai în cloud și rămân acolo deocamdată.
zotcloud-files-title = Fișiere și operații întrerupte
zotcloud-missing-show = Arată fișierele lipsă
zotcloud-missing-none = Niciun fișier nu lipsește de pe acest calculator.
zotcloud-missing-recover = Descarcă selecția
zotcloud-missing-recovering = Se descarcă...
zotcloud-missing-recovered = S-au descărcat { $done } din { $total } fișiere.
zotcloud-missing-reason-never-downloaded = nu a fost descărcat niciodată pe acest calculator
zotcloud-missing-reason-removed-here = șters de pe acest calculator
zotcloud-missing-reason-error = descărcarea a eșuat
zotcloud-missing-reason-waiting = așteaptă să fie descărcat
zotcloud-missing-reason-linked = fișier legat care nu poate fi accesat
zotcloud-missing-not-in-cloud = nu există în cloud
zotcloud-operation-push = Trimitere în cloud, începută la { $time } ({ $connection })
zotcloud-operation-delete = Ștergerea datelor din cloud, începută la { $time } ({ $connection })
zotcloud-operation-cleanup = Curățarea cloudului, începută la { $time } ({ $connection })
zotcloud-operation-abandon = Abandonează
zotcloud-operation-abandoned = Abandonată.
zotcloud-plan-cloud-only = Fișiere care există doar în cloud
zotcloud-plan-items-replaced = Elemente care există doar în cloud și vor fi înlocuite
zotcloud-plan-removed = Fișiere care vor fi șterse
zotcloud-plan-checking = Se verifică datele din cloud...
zotcloud-plan-foreign = Fișiere care nu sunt create de ZotCloud și rămân
zotcloud-operation-again-push = Trimite din nou
zotcloud-operation-again-delete = Șterge din nou
zotcloud-confirm-abandon-title = Abandonați trimiterea neterminată?
zotcloud-confirm-abandon-summary = Trimiterea neterminată a lăsat în cloud fișierele de mai jos. Abandonarea le elimină. Cele folosite între timp de alte date se păstrează. Atașamentele deja încărcate nu apar în listă și rămân în cloud.
zotcloud-confirm-abandon-irreversible = Ce era în cloud înainte de trimitere rămâne neschimbat.
zotcloud-missing-files = { $count ->
        [one] { $count } fișier este în cloud, dar nu pe acest calculator. Adu Cloud → Local îl descarcă.
        [few] { $count } fișiere sunt în cloud, dar nu pe acest calculator. Adu Cloud → Local le descarcă.
       *[other] { $count } de fișiere sunt în cloud, dar nu pe acest calculator. Adu Cloud → Local le descarcă.
    }
zotcloud-interrupted-operation = O operație asupra datelor din cloud a fost întreruptă ({ $connections }). Nu s-a pierdut nimic; rulați-o din nou pentru a o încheia.
zotcloud-reorganize-failed = { $failed } fișiere nu au putut fi mutate și au rămas la locul lor; { $moved } mutate
zotcloud-menu-conflicts = Conflicte ZotCloud...
zotcloud-toolbar-conflicts = Conflicte de decis: { $count }. Arată-le
zotcloud-notice-conflicts = { $count } conflict(e): modificări aici și pe alt dispozitiv. Versiunea locală a fost păstrată, cealaltă este memorată
zotcloud-notice-file-conflicts = { $count } fișier(e) modificate aici și pe alt dispozitiv: acest calculator își păstrează versiunea, cealaltă este în cloud
zotcloud-conflicts-title = Conflicte ZotCloud
zotcloud-conflicts-open = Așteaptă decizia dumneavoastră
zotcloud-conflicts-decided = Deja decise
zotcloud-conflicts-none = Nimic nu așteaptă o decizie.
zotcloud-conflict-column-field = Câmp
zotcloud-conflict-column-local = Acest calculator ({ $device })
zotcloud-conflict-column-remote = Cloud ({ $device })
zotcloud-conflict-changed = Modificat
zotcloud-conflict-no-date = data nu a fost înregistrată
zotcloud-conflict-or = -- sau --
zotcloud-conflict-empty = (gol)
zotcloud-conflict-yes = da
zotcloud-conflict-in-trash = În coșul de gunoi
zotcloud-conflict-not-in-trash = Nu este în coșul de gunoi
zotcloud-conflict-field-trash = Coș de gunoi
zotcloud-conflict-field-note = Notă
zotcloud-conflict-field-creators = Creatori
zotcloud-conflict-field-parent = Element părinte
zotcloud-conflict-keep-local = Păstrează versiunea acestui calculator
zotcloud-conflict-keep-remote = Păstrează versiunea din cloud
zotcloud-conflict-keep-both = Păstrează-le pe amândouă
zotcloud-conflict-restore = Restaurează versiunea care nu a fost păstrată
zotcloud-conflict-restore-file = Adaugă versiunea care nu a fost păstrată ca al doilea atașament
zotcloud-conflict-working = Se lucrează...
zotcloud-conflict-done = Gata. Versiunea care nu a fost păstrată poate fi restaurată mai jos.
zotcloud-conflict-restored = Restaurat.
zotcloud-conflict-was-local = Păstrată versiunea acestui calculator, { $time }
zotcloud-conflict-was-remote = Păstrată versiunea din cloud, { $time }
zotcloud-conflict-was-both = Păstrate amândouă, { $time }
zotcloud-conflict-was-elsewhere = Decis pe alt dispozitiv, { $time }
zotcloud-conflict-was-pull = Înlocuit prin Adu Cloud → Local, { $time }
zotcloud-conflict-was-restored = Restaurat, { $time }
zotcloud-conflict-file-local = Acest calculator ({ $device }): { $size } kB, modificat { $time }
zotcloud-conflict-file-cloud = Cloud ({ $connection }): alt conținut al acestui fișier, găsit { $time }
zotcloud-conflict-file-was-local = Păstrat fișierul acestui calculator, { $time }
zotcloud-conflict-file-was-remote = Păstrat fișierul din cloud, { $time }
zotcloud-conflict-file-added = Cealaltă versiune a fost adăugată ca al doilea atașament.
zotcloud-conflict-file-unavailable = Elementul sau conexiunea nu mai există.
zotcloud-conflict-column-before = Înainte de restaurare
zotcloud-conflict-column-after = Restaurat
zotcloud-abandon-removed = Eliminate din cloud ({ $count }): { $names }
zotcloud-abandon-removed-none = Nu s-a eliminat nimic din cloud.
zotcloud-abandon-kept = Păstrate pentru că sunt folosite ({ $count }): { $names }
zotcloud-abandon-failed = Nu s-au putut elimina: { $names } ({ $error }). Operația rămâne înregistrată; puteți alege din nou Abandonează.
