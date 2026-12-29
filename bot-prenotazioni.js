// ============================================================================
//  Bot prenotazioni — il pezzo di iStudio che ASCOLTA invece di parlare soltanto
// ============================================================================
//
//  Sta in un file suo e non dentro server.js perché è un sottosistema intero
//  (tabelle, macchina a stati, orari, avvisi al personale): infilarlo nel file
//  unico l'avrebbe portato oltre le 4000 righe, e la parte che tocca WhatsApp
//  ha bisogno di essere leggibile per forza.
//
//  ⚠️ REGOLA CHE VALE PER TUTTO IL FILE: **il bot non indovina mai.**
//  Se non è sicuro di aver capito, passa la parola a una persona. Un bot che
//  tira a indovinare prenota otto persone quando erano quattro, e quella sera
//  il locale ha un tavolo sbagliato e un cliente arrabbiato. Ogni volta che
//  sotto trovi un `return null`, è questa regola.
//
//  Il file è diviso in due metà nette:
//   - la PRIMA metà non sa cosa sia WhatsApp: prende testo, guarda il database,
//     restituisce testo. È quella che si può provare davvero (`prova-bot.js`);
//   - la SECONDA metà collega quella logica al client di whatsapp-web.js.
//  Se un giorno si passasse alla Cloud API ufficiale, si riscrive solo la
//  seconda metà.
// ============================================================================

'use strict';

// ---------------------------------------------------------------------------
//  Tabelle
// ---------------------------------------------------------------------------

function preparaDatabase(db) {
  db.exec(`
    -- Le prenotazioni. 'tavolo' è scritto A MANO dalla sala e il bot non lo
    -- legge né lo conta: è lo spazio degli umani. Il bot ragiona sui coperti.
    CREATE TABLE IF NOT EXISTS prenotazioni (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telefono TEXT NOT NULL,
      nome TEXT NOT NULL DEFAULT '',
      data TEXT NOT NULL,                     -- aaaa-mm-gg, ora LOCALE
      ora TEXT NOT NULL,                      -- hh:mm
      persone INTEGER NOT NULL,
      zona TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      tavolo TEXT NOT NULL DEFAULT '',
      stato TEXT NOT NULL DEFAULT 'confermata', -- confermata|presentata|annullata
      -- (in pagina: Confermata | Conclusa | Cancellata)
      origine TEXT NOT NULL DEFAULT 'bot',      -- bot|manuale
      contact_id INTEGER,
      creata_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      annullata_at TEXT,
      promemoria_at TEXT,
      recensione_at TEXT
    );

    -- A che punto è ogni conversazione. Una riga per numero: il bot non tiene
    -- niente in memoria, così un riavvio non perde nessuno a metà prenotazione.
    CREATE TABLE IF NOT EXISTS bot_conversazioni (
      telefono TEXT PRIMARY KEY,
      passo TEXT NOT NULL DEFAULT 'inizio',
      dati TEXT NOT NULL DEFAULT '{}',
      aggiornata_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      richiamata_at TEXT,
      muto_fino TEXT,                          -- presa in carico o parola OPERATORE
      risposte_oggi INTEGER NOT NULL DEFAULT 0,
      giorno_risposte TEXT
    );

    -- Parole chiave → risposta, scritte dal ristoratore.
    -- Chi ha chiesto il menu, e quando: è l'unica cosa che si può contare
    -- (i clic sul collegamento no: il computer del locale non è in rete, e
    -- WhatsApp apre i link da sé per l'anteprima). Serve al report.
    CREATE TABLE IF NOT EXISTS bot_menu_richieste (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telefono TEXT NOT NULL,
      passo TEXT NOT NULL DEFAULT '',
      quando TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
    CREATE TABLE IF NOT EXISTS bot_faq (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parole TEXT NOT NULL,
      risposta TEXT NOT NULL,
      usi INTEGER NOT NULL DEFAULT 0
    );

    -- Le frasi che il bot non ha riconosciuto, con quante volte sono tornate.
    -- È il meccanismo con cui il bot migliora senza programmatore: le domande
    -- le portano i clienti veri, in ordine di frequenza.
    CREATE TABLE IF NOT EXISTS bot_non_capite (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      testo TEXT NOT NULL,
      normalizzato TEXT NOT NULL,
      volte INTEGER NOT NULL DEFAULT 1,
      ultima_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      risolta INTEGER NOT NULL DEFAULT 0
    );

    -- Chi riceve gli avvisi. Questi numeri sono SEMPRE esclusi dal percorso di
    -- prenotazione: se il responsabile scrive al locale, il bot non deve
    -- chiedergli per quante persone vuole un tavolo.
    CREATE TABLE IF NOT EXISTS bot_personale (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL,
      telefono TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      canale TEXT NOT NULL DEFAULT 'whatsapp',   -- whatsapp|email|entrambi
      riceve TEXT NOT NULL DEFAULT 'riepilogo',  -- immediato|riepilogo|annullamenti|niente
      appello INTEGER NOT NULL DEFAULT 1
    );

    -- Chi scrive al numero del locale PER LAVORO e a cui il bot non deve mai
    -- rispondere (Chi avvisare → «Il bot non risponde a», 23 ottobre 2026):
    -- camerieri, cuochi, chi consegna. chat_id si impara la prima volta che
    -- scrive col numero, come per il personale: con gli indirizzi @lid il
    -- numero può non arrivare.
    CREATE TABLE IF NOT EXISTS bot_esclusi (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL DEFAULT '',
      telefono TEXT NOT NULL,
      chat_id TEXT NOT NULL DEFAULT '',
      creato_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- Le conversazioni passate a una persona, con il codice per rispondere.
    CREATE TABLE IF NOT EXISTS bot_richieste (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      codice TEXT NOT NULL,
      telefono TEXT NOT NULL,
      nome TEXT NOT NULL DEFAULT '',
      testo TEXT NOT NULL,
      stato TEXT NOT NULL DEFAULT 'in_attesa',   -- in_attesa|risposta|scaduta
      creata_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      avvisata_at TEXT,
      sollecitata_at TEXT,
      risposta TEXT,
      risposta_at TEXT,
      risposta_da TEXT,
      -- Chi se ne sta occupando adesso, e da quando. Finché è agganciata, quella
      -- persona scrive al cliente NORMALMENTE, senza rimettere il codice davanti.
      presa_da TEXT,
      presa_at TEXT
    );

    -- Giorni in cui il bot non prende prenotazioni. Due motivi diversi che
    -- finiscono allo stesso posto, ma che al cliente vanno detti in due modi:
    -- «chiuso» (ferie, evento privato) e «pieno» (sold out) non sono la stessa
    -- notizia. Sul primo cambia giorno rassegnato, sul secondo prova a
    -- chiamare — ed è giusto così.
    CREATE TABLE IF NOT EXISTS bot_chiusure (
      data TEXT PRIMARY KEY,
      motivo TEXT NOT NULL DEFAULT ''
    );

    -- I numeri imparati da chi scrive. Serve alla Chat: «Aggiungi in rubrica»
    -- prova a leggere il numero dal pannello di WhatsApp, ma sugli account
    -- Business quel pannello il numero non lo mostra proprio — era il limite
    -- «non risolvibile» delle note tecniche. Qui invece il numero arriva
    -- insieme al messaggio, che è la fonte più affidabile che ci sia.
    CREATE TABLE IF NOT EXISTS numeri_visti (
      nome TEXT PRIMARY KEY,
      telefono TEXT NOT NULL,
      visto_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- Messaggi già visti: un riavvio non deve far rispondere due volte.
    CREATE TABLE IF NOT EXISTS bot_visti (
      id TEXT PRIMARY KEY,
      visto_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- Chi ha chiesto di NON ricevere più messaggi. Sta qui e non solo in
    -- rubrica perché la maggior parte di chi prenota su WhatsApp in rubrica
    -- NON C'È: ci finisce solo se il locale ce lo mette a mano. Fidandosi del
    -- solo segno in rubrica, a chi ha scritto STOP si continuava a scrivere —
    -- dopo avergli risposto «non ti scriveremo più».
    CREATE TABLE IF NOT EXISTS bot_stop (
      chiave TEXT PRIMARY KEY,                 -- l'indirizzo della chat
      numero TEXT NOT NULL DEFAULT '',         -- il numero, se lo conosciamo
      quando TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    -- La lista d'attesa. Chi trova pieno lascia il nome invece di andarsene;
    -- quando un posto si libera il bot glielo propone — a UNO alla volta per
    -- giornata, in ordine di arrivo, con un tempo per rispondere. Chi non
    -- risponde torna in coda, non sparisce.
    -- 'ora' vuota vuol dire «qualunque turno di quel giorno».
    CREATE TABLE IF NOT EXISTS bot_attese (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telefono TEXT NOT NULL,                  -- la chiave della chat, come in bot_conversazioni
      nome TEXT NOT NULL DEFAULT '',
      cognome TEXT NOT NULL DEFAULT '',
      persone INTEGER NOT NULL,
      data TEXT NOT NULL,
      ora TEXT NOT NULL DEFAULT '',
      stato TEXT NOT NULL DEFAULT 'in_attesa', -- in_attesa|avvisata|prenotata|rinunciata|scaduta|tolta
      creata_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      avvisata_at TEXT,
      avvisata_ora TEXT NOT NULL DEFAULT '',   -- il turno proposto, quando lo è stato
      scade_at TEXT,                           -- entro quando deve rispondere alla proposta
      prenotazione_id INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_attese_data ON bot_attese(data, stato);

    -- ⚠️ Un contatore che sale a ogni tocco alle prenotazioni, chiunque sia
    -- stato: il bot da WhatsApp, la piattaforma, il tablet della sala, un
    -- altro tablet. Serve alla pagina della sala per accorgersi che qualcosa è
    -- cambiato senza doversi riscaricare tutto ogni pochi secondi: chiede solo
    -- questo numero, che è una riga sola, e ricarica davvero solo se è salito.
    --
    -- Sta come TRIGGER e non come riga di codice perché le prenotazioni si
    -- scrivono da una decina di punti diversi: metterlo in ognuno vuol dire
    -- dimenticarlo in uno, e quello sarebbe proprio il cambiamento che la sala
    -- non vede.
    CREATE TRIGGER IF NOT EXISTS prenotazioni_versione_ins AFTER INSERT ON prenotazioni
    BEGIN
      INSERT INTO settings (key, value) VALUES ('prenotazioni_versione', '1')
        ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
    END;
    CREATE TRIGGER IF NOT EXISTS prenotazioni_versione_upd AFTER UPDATE ON prenotazioni
    BEGIN
      INSERT INTO settings (key, value) VALUES ('prenotazioni_versione', '1')
        ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
    END;
    CREATE TRIGGER IF NOT EXISTS prenotazioni_versione_del AFTER DELETE ON prenotazioni
    BEGIN
      INSERT INTO settings (key, value) VALUES ('prenotazioni_versione', '1')
        ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
    END;

    CREATE INDEX IF NOT EXISTS idx_pren_data ON prenotazioni(data, stato);
    CREATE INDEX IF NOT EXISTS idx_pren_tel ON prenotazioni(telefono, stato);
  `);

  // Migrazioni, con lo stesso schema del resto del progetto: l'indirizzo della
  // conversazione WhatsApp. Serve perché il numero non basta più — le chat in
  // formato `@lid` non lo contengono affatto, e per rispondere occorre
  // l'indirizzo così com'è arrivato.
  // Quando gli è stato chiesto «sei ancora lì?». Una volta sola per
  // conversazione: si azzera quando la conversazione riparte da capo.
  try { db.exec('ALTER TABLE bot_conversazioni ADD COLUMN richiamata_at TEXT'); } catch {}
  // La prenotazione lasciata andare dopo il richiamo (vedi «lasciaAndare»): il
  // passo e i dati, per ricordarla al cliente quando riscrive. In una colonna
  // sua, e non dentro `dati`, perché quelli si copiano di passo in passo.
  try { db.exec('ALTER TABLE bot_conversazioni ADD COLUMN lasciata TEXT'); } catch {}
  // La lingua della chat: 'en' per chi scrive in inglese, vuota per tutti gli
  // altri. Sta sulla riga e non nei dati, così sopravvive a «ricomincia» e
  // alla fine di una prenotazione: chi torna dopo un'ora parla ancora inglese.
  try { db.exec('ALTER TABLE bot_conversazioni ADD COLUMN lingua TEXT'); } catch {}
  // Quando al cliente è stato detto che gli risponde una PERSONA. Serve a dirlo
  // una volta sola per presa in carico: chi risponde dal telefono del locale
  // scrive dieci righe, e l'annuncio va davanti alla prima, non a tutte.
  try { db.exec('ALTER TABLE bot_conversazioni ADD COLUMN persona_at TEXT'); } catch {}
  try { db.exec('ALTER TABLE bot_richieste ADD COLUMN presa_da TEXT'); } catch {}
  try { db.exec('ALTER TABLE bot_richieste ADD COLUMN presa_at TEXT'); } catch {}
  try { db.exec("ALTER TABLE prenotazioni ADD COLUMN chat_id TEXT NOT NULL DEFAULT ''"); } catch {}
  try { db.exec("ALTER TABLE bot_richieste ADD COLUMN chat_id TEXT NOT NULL DEFAULT ''"); } catch {}
  // L'indirizzo della chat del personale, imparato la prima volta che scrive:
  // da lì in poi si riconosce anche quando WhatsApp non passa il numero.
  try { db.exec("ALTER TABLE bot_personale ADD COLUMN chat_id TEXT NOT NULL DEFAULT ''"); } catch {}
  // Due ruoli distinti, perché sono due mestieri diversi: chi risponde ai
  // clienti quando il bot si arrende, e chi vuole solo sapere le prenotazioni.
  try { db.exec('ALTER TABLE bot_personale ADD COLUMN gestisce INTEGER NOT NULL DEFAULT 1'); } catch {}
  // Il codice per collegare il telefono di una persona del personale. Serve
  // perché il numero, da solo, non basta: con gli indirizzi `@lid` WhatsApp
  // può non passarlo mai, e allora il responsabile resterebbe per sempre un
  // cliente qualunque. Con un codice da scrivere in chat il collegamento
  // riesce comunque, qualunque cosa faccia WhatsApp.
  try { db.exec("ALTER TABLE bot_personale ADD COLUMN codice_collegamento TEXT NOT NULL DEFAULT ''"); } catch {}
  try { db.exec('ALTER TABLE bot_personale ADD COLUMN collegato_at TEXT'); } catch {}
  // Il numero a cui richiamare, che può essere diverso da quello che scrive:
  // capita spessissimo che uno prenoti per la moglie, per il capo o per il
  // gruppo, e il locale finisca con l'unico numero che non serve a niente.
  try { db.exec("ALTER TABLE prenotazioni ADD COLUMN telefono_contatto TEXT NOT NULL DEFAULT ''"); } catch {}
  // Il tavolo. Sta nella tabella dal primo giorno, ma per un anno nessuno lo
  // ha scritto: lo assegna la sala, a prenotazione fatta. Un archivio nato da
  // una copia in cui la colonna mancasse non deve rompere la pagina della sala.
  try { db.exec("ALTER TABLE prenotazioni ADD COLUMN tavolo TEXT NOT NULL DEFAULT ''"); } catch {}
  // Il cognome sta in una colonna sua e non attaccato al nome: serve per
  // cercare una prenotazione, per riconoscere chi è già stato qui, e perché la
  // rubrica di iStudio tiene nome e cognome separati da sempre.
  try { db.exec("ALTER TABLE prenotazioni ADD COLUMN cognome TEXT NOT NULL DEFAULT ''"); } catch {}
  // «Per un altro»: la prenotazione è nata correggendo il nome al riepilogo
  // («non sono io», «è per mia madre»). Il numero da cui è arrivata resta di
  // chi ha scritto, non di chi cena: questa riga non fa mai diventare «Anna»
  // il nome del telefono di Marco, e nella scheda dei clienti Anna sta da sola.
  try { db.exec('ALTER TABLE prenotazioni ADD COLUMN per_altri INTEGER NOT NULL DEFAULT 0'); } catch {}
  // L'email del cliente, chiesta come ultimo passo della prenotazione. Sta
  // sulla RIGA e non in rubrica: è l'indirizzo che quella persona ha dato per
  // quella sera, e chi legge la prenotazione lo deve trovare lì.
  try { db.exec("ALTER TABLE prenotazioni ADD COLUMN email TEXT NOT NULL DEFAULT ''"); } catch {}
  // Il pagamento. L'importo sta in CENTESIMI e come numero intero: con gli euro
  // a virgola mobile, 0,1 + 0,2 non fa 0,3, e su una somma di soldi un centesimo
  // che balla è una discussione col cliente.
  try { db.exec('ALTER TABLE prenotazioni ADD COLUMN importo_dovuto INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE prenotazioni ADD COLUMN importo_totale INTEGER NOT NULL DEFAULT 0'); } catch {}
  // Quando scade il tempo per pagare. Finché non è passato, il posto è tenuto.
  try { db.exec('ALTER TABLE prenotazioni ADD COLUMN pagamento_scade_at TEXT'); } catch {}
  try { db.exec('ALTER TABLE prenotazioni ADD COLUMN pagato_at TEXT'); } catch {}
  // Come è stata confermata: da sola (Stripe) o da una persona. Serve a
  // rispondere alla domanda «chi ha detto che questa ha pagato?», che è la
  // prima che si fa quando i conti non tornano.
  try { db.exec("ALTER TABLE prenotazioni ADD COLUMN pagata_da TEXT NOT NULL DEFAULT ''"); } catch {}
  // L'identificativo del pagamento su Stripe. È quello che lega la riga alla
  // sessione: senza, l'elenco dei pagamenti sarebbe un mucchio di incassi senza
  // sapere di chi sono.
  try { db.exec("ALTER TABLE prenotazioni ADD COLUMN pagamento_id TEXT NOT NULL DEFAULT ''"); } catch {}
  // ⚠️ Il promemoria via email ha la SUA colonna. Con una sola, un invio
  // WhatsApp riuscito avrebbe chiuso la partita anche per l'email (e
  // viceversa): i due canali cadono per ragioni diverse — la linea di WhatsApp
  // e la casella di posta — e uno non deve coprire il buco dell'altro.
  try { db.exec('ALTER TABLE prenotazioni ADD COLUMN promemoria_email_at TEXT'); } catch {}
  // L'esperienza scelta («Business lunch», «Menu degustazione»): è il nome,
  // com'era scritto nella scheda quando il cliente ha prenotato. Alla cucina
  // serve sapere che il tavolo 12 è un degustazione.
  try { db.exec("ALTER TABLE prenotazioni ADD COLUMN esperienza TEXT NOT NULL DEFAULT ''"); } catch {}
  // Il locale scelto alla prima domanda («RO bistrot», «REAR Restaurant»), e
  // se quella prenotazione sta FUORI dalla sala di sempre: i suoi coperti non
  // contano sui tavoli del locale principale (vedi «I locali»).
  try { db.exec("ALTER TABLE prenotazioni ADD COLUMN locale_scelto TEXT NOT NULL DEFAULT ''"); } catch {}
  try { db.exec('ALTER TABLE prenotazioni ADD COLUMN fuori_sala INTEGER NOT NULL DEFAULT 0'); } catch {}
  // Perché è stata cancellata, quando la cancella una persona dalla sala o
  // dalla piattaforma (dal titolare, 24 ottobre 2026): «Non si è presentato»,
  // «Ha disdetto», o scritto a mano. Facoltativo. E da dove: 'sala' o
  // 'piattaforma'; vuoto se l'ha cancellata il bot (lì non cambia niente).
  try { db.exec("ALTER TABLE prenotazioni ADD COLUMN motivo_annullamento TEXT NOT NULL DEFAULT ''"); } catch {}
  try { db.exec("ALTER TABLE prenotazioni ADD COLUMN annullata_da TEXT NOT NULL DEFAULT ''"); } catch {}
  // «chiusura» o «pieno». Le righe già scritte sono chiusure: è quello che
  // voleva dire questa tabella prima che il sold out esistesse.
  try { db.exec("ALTER TABLE bot_chiusure ADD COLUMN tipo TEXT NOT NULL DEFAULT 'chiusura'"); } catch {}
  // Il sold out di UN servizio solo (23 dicembre 2026): 'pranzo' o 'cena'.
  // Vuoto vuol dire tutto il giorno, cioè quello che voleva dire fino a qui.
  try { db.exec("ALTER TABLE bot_chiusure ADD COLUMN servizio TEXT NOT NULL DEFAULT ''"); } catch {}

  // ⚠️ Gli altri due agganci della persona: l'indirizzo della chat e il numero
  // lasciato come contatto. Senza indice, `dovePersona` — `chat_id IN (…) OR
  // telefono IN (…)` — non poteva usare `idx_pren_tel` per colpa dell'OR e
  // faceva una SCANSIONE DELL'ARCHIVIO INTERO. Non su una pagina che si apre
  // ogni tanto: su OGNI MESSAGGIO, perché da quando il bot riconosce chi torna
  // `ultimoNomeDi` gira sempre. Misurato con la prova di carico, su un archivio
  // da 50.000 righe (cinque anni di un locale che lavora): 14,20 ms contro
  // 0,14 ms, cioè cento volte tanto, e un messaggio intero da 18,5 a 3,9 ms.
  // Con i due indici SQLite fa `MULTI-INDEX OR` e li usa tutti e due — senza
  // bisogno di ANALYZE, che sul computer di un ristorante non lo lancia nessuno.
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_pren_chat ON prenotazioni(chat_id)'); } catch {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_pren_contatto ON prenotazioni(telefono_contatto)'); } catch {}

  // I tavoli del locale. Vuota di partenza, e vuota vuol dire «si conta a
  // coperti come prima»: vedi `postoPer`.
  //
  // ⚠️ Il nome è unico senza badare alle maiuscole: è quello che la sala
  // scrive nella riga della prenotazione, e con due «T4» non si saprebbe a
  // quale dei due si è seduto qualcuno.
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_tavoli (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL,
      posti INTEGER NOT NULL,
      posti_min INTEGER NOT NULL DEFAULT 1,   -- sotto, il tavolo è troppo grande
      solo_sala INTEGER NOT NULL DEFAULT 0,   -- 1 = il bot non lo dà mai
      ordine INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tavoli_nome ON bot_tavoli(nome COLLATE NOCASE);
  `);
  // Chi ha provato a CHIAMARE su WhatsApp, e quando (vedi «Chi chiama invece di
  // scrivere»): serve al report, e a non ripetere il messaggio a chi richiama.
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_chiamate (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telefono TEXT NOT NULL,
      quando TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      risposto INTEGER NOT NULL DEFAULT 0
    );
  `);
  // Chi ha chiesto degli eventi, e quando (vedi «Gli eventi»): serve al report.
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_eventi_richieste (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telefono TEXT NOT NULL,
      quando TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
  `);
  // Quale menu è partito (menu, degustazione, tutti): colonna arrivata dopo.
  try { db.exec("ALTER TABLE bot_menu_richieste ADD COLUMN quale TEXT NOT NULL DEFAULT 'menu'"); } catch {}
  // Il minimo è arrivato dopo: i tavoli già fatti partono da 1, cioè come prima.
  try { db.exec('ALTER TABLE bot_tavoli ADD COLUMN posti_min INTEGER NOT NULL DEFAULT 1'); } catch {}

  // ⚠️ Gli stati sono passati da quattro a tre: «non presentato» non si può più
  // assegnare. Le righe che ce l'hanno ancora resterebbero in uno stato che
  // nessuna pagina sa disegnare — una prenotazione che non si può né leggere né
  // correggere. Rientrano fra le cancellate, che è il posto più vicino.
  db.prepare("UPDATE prenotazioni SET stato = 'annullata' WHERE stato = 'non_presentato'").run();

  // «Salva le frasi» salva TUTTE le frasi, anche quelle mai toccate: chi ha
  // premuto quel tasto una volta si porta dietro una copia del testo di allora,
  // e da lì in poi le frasi migliorate non gli arrivano più. Se quello che c'è
  // scritto è ancora, parola per parola, un vecchio predefinito, allora nessuno
  // l'ha scelto: si toglie e torna a valere quello nuovo. Un testo cambiato
  // anche di una virgola non si tocca — è una scelta del locale.
  for (const [chiave, vecchi] of Object.entries(TESTI_SUPERATI)) {
    const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(chiave);
    if (r && vecchi.includes(r.value)) db.prepare('DELETE FROM settings WHERE key = ?').run(chiave);
  }
  // Una frase che non esiste più (vedi `bot_t_tutto_pieno`): chi ha premuto
  // «Salva le frasi» con la versione .3 ne ha una copia che nessuno legge.
  db.prepare("DELETE FROM settings WHERE key = 'bot_t_pochi_posti'").run();

  // I menu che c'erano già, collegati alle esperienze (16 ottobre 2026): fino
  // a ieri un'esperienza senza menu scelto riceveva comunque quello generale,
  // e chi aveva caricato la carta e il degustazione se li aspetta su «Alla
  // carta» e «Menu degustazione». UNA volta sola (il segno resta), e solo
  // dove il menu non era scelto: una scelta del titolare non si tocca, e se
  // dopo toglie il collegamento non torna da solo.
  if (leggi(db, 'bot_menu_esperienze_collegati') !== 'true') {
    const lista = esperienzeValide(leggi(db, 'bot_esperienze'));
    const attivi = menuAttivi({
      bot_menu_link: leggi(db, 'bot_menu_link'), bot_menu_file: leggi(db, 'bot_menu_file'),
      bot_menu_degustazione_link: leggi(db, 'bot_menu_degustazione_link'),
      bot_menu_degustazione_file: leggi(db, 'bot_menu_degustazione_file'),
    });
    let cambiate = false;
    for (const e of lista || []) {
      if (e.menu) continue;
      const parole = paroleDellEsperienza(e).join(' ');
      if (attivi.degustazione && /degustazion/.test(parole)) { e.menu = 'degustazione'; cambiate = true; } else if (attivi.menu && /\bcarta\b/.test(parole)) { e.menu = 'menu'; cambiate = true; }
    }
    if (cambiate) scrivi(db, 'bot_esperienze', JSON.stringify(lista));
    scrivi(db, 'bot_menu_esperienze_collegati', 'true');
  }

  // I titoli scritti prima del 23 ottobre 2026 (vedi «nomeConTitolo»): nome
  // «Don.» e cognome «Franco» diventano «Don Franco», nome «Ing.» e cognome
  // «Muto» diventano «Ing. Muto». Messi insieme dicono la stessa cosa di
  // prima: cambia solo che il saluto non è più «Don.!». Si guarda a ogni
  // avvio, e dalla seconda volta non trova più niente. La rubrica no: è del
  // locale, la si corregge dalla scheda del cliente.
  {
    const chiavi = Object.keys(TITOLI);
    const dove = `lower(replace(replace(trim(nome), '.', ''), ' ', '')) IN (${chiavi.map(() => '?').join(',')}) `
      + "AND trim(COALESCE(cognome, '')) <> ''";
    for (const tabella of ['prenotazioni', 'bot_attese']) {
      const righe = db.prepare(`SELECT id, nome, cognome FROM ${tabella} WHERE ${dove}`).all(...chiavi);
      if (!righe.length) continue;
      const scrivi = db.prepare(`UPDATE ${tabella} SET nome = ?, cognome = ? WHERE id = ?`);
      db.transaction(() => {
        for (const r of righe) { const g = nomeConTitolo(r.nome, r.cognome); scrivi.run(g.nome, g.cognome, r.id); }
      })();
    }
  }

  // Le note che dicono «niente» (vedi «NIENTE_DA_SEGNALARE», 22 novembre 2026):
  // «nessuna allergia», «no nessuna», «niente di particolare» scritte quando
  // il bot le prendeva per una nota. Restavano sul foglio della sala come
  // «Attenzione: nessuna allergia», e nella scheda del cliente fra le cose
  // «da ricordare» — in cima, perché si ripetono a ogni prenotazione. Si
  // tolgono qui con la STESSA regola con cui da oggi non si scrivono più: a
  // ogni avvio, e dalla seconda volta non trova più niente.
  {
    const parole = { bot_parole_nessuna: leggi(db, 'bot_parole_nessuna') };
    const righe = db.prepare("SELECT id, note FROM prenotazioni WHERE trim(COALESCE(note, '')) <> ''").all()
      .filter((r) => soloUnNo(r.note, parole));
    if (righe.length) {
      const svuota = db.prepare("UPDATE prenotazioni SET note = '' WHERE id = ?");
      db.transaction(() => { for (const r of righe) svuota.run(r.id); })();
    }
  }

  // Le prenotazioni prese PRIMA che il numero si salvasse da solo hanno il
  // recapito vuoto anche quando la chat lo conteneva. Si riempie qui, una
  // volta, così la sala trova il telefono anche sui tavoli di ieri — sennò la
  // funzione varrebbe solo per chi prenota da domani, e non è quello che serve
  // a chi deve richiamare stasera.
  //
  // ⚠️ SOLO dove manca. Un numero che il cliente ha dettato non si tocca mai:
  // chi prenota per un amico scrive dal proprio WhatsApp e detta il numero
  // dell'amico, e sovrascriverlo con l'indirizzo della chat metterebbe sulla
  // riga il recapito della persona sbagliata.
  //
  // Gli `@lid` restano fuori già dalla query, e quelli che passano vengono
  // comunque ripassati da `numeroDallaChat`: le cifre di un identificativo
  // interno non sono un telefono.
  const senzaRecapito = db.prepare(
    "SELECT id, telefono FROM prenotazioni "
    + "WHERE telefono_contatto = '' AND telefono <> '' AND telefono NOT LIKE '%@lid%'"
  ).all();
  if (senzaRecapito.length) {
    const scrivi = db.prepare('UPDATE prenotazioni SET telefono_contatto = ? WHERE id = ?');
    db.transaction((righe) => {
      for (const r of righe) {
        const n = numeroDallaChat(r.telefono);
        if (n) scrivi.run(n, r.id);
      }
    })(senzaRecapito);
  }
}

// I vecchi testi predefiniti, quelli sostituiti da una versione migliore.
// Serve solo a riconoscerli: non vengono mai riproposti. L'elenco si ricava
// dalla storia del progetto — ogni frase che è stata riscritta lascia qui
// dietro quella di prima.
const TESTI_SUPERATI = {
  // La frase della versione 2026.12.29.3, vissuta un giorno: non diceva per
  // quante persone non c'è posto.
  bot_t_tutto_pieno: [
    'Per {data} non abbiamo più disponibilità 🙏\n\nHo passato la tua richiesta a una persona del locale: ti risponde appena possibile.',
    // Quella della .4: diceva «ho passato la tua richiesta a una persona del
    // locale». Tolta dal titolare (vedi `nessunPosto`): il bot non passa più
    // la mano, e una frase salvata che lo promette sarebbe una bugia.
    'Per {data} non abbiamo disponibilità per {persone} persone 🙏\n\nHo passato la tua richiesta a una persona del locale: ti risponde appena possibile.',
  ],
  // «Le parole del bot» (25 novembre 2026): le frasi di partenza riscritte
  // fase per fase, approvate dal titolare. Quelle riscritte da lui restano sue.
  bot_t_ora_orari: [
    'Per {data}{servizio} ho questi orari:\n\n{orari}\n\nScrivimi l’orario che preferisci.',  ],
  bot_t_ora_turno: [
    'Per {data} c’è disponibilità nei seguenti orari:\n\n{turni}\n\nScrivimi il turno che preferisci (per esempio «il primo») oppure l’orario.',  ],
  bot_t_quante: [
    'Per quante persone desideri prenotare? (esempio: 2)',  ],
  bot_t_bentornato: [
    'Che bello rivederti, {nome}! ✨\n\nPer quante persone desideri prenotare? (esempio: 2)\n',  ],
  // Le voci della prima scelta scritte a mano → {opzioni} (25 novembre 2026):
  // con le feste le voci possono essere tre, e senza gli eventi due diverse.
  bot_t_scelta_benvenuto: [
    '{saluto} ✨\n\nSono {assistente} l\'assistente virtuale di {locale}\n\nCome posso aiutarti?\n\n1. Prenotare un tavolo\n2. Organizzare un evento\n\nScrivi 1 o 2.',  ],
  bot_t_scelta_bentornato: [
    'Che bello rivederti, {nome}! ✨\n\nCome posso aiutarti?\n\n1. Prenotare un tavolo\n2. Organizzare un evento\n\nScrivi 1 o 2.',  ],
  bot_t_scelta: [
    'Come posso aiutarti?\n\n1. Prenotare un tavolo\n2. Organizzare un evento\n\nScrivi 1 o 2.',  ],
  // «…scrivimi pure.» → «…scrivi PRENOTA.» (12 novembre 2026, chiesto dal
  // titolare il giorno stesso): una parola precisa da scrivere, come MENU e
  // RICOMINCIA. «Prenota» al primo messaggio comincia già una prenotazione.
  bot_t_eventi: [
    'Che bello! 🎉 Organizziamo eventi privati, cene aziendali, feste e ricorrenze.\n\nTrovi le proposte e il modulo di richiesta qui:\n👉 {link}\n\nSe vuoi anche prenotare un tavolo, scrivimi pure.',  ],
  bot_t_locali: [
    'Vuoi prenotare per {nomi}?\n\n{scelte}',  ],
  // «Scrivimi il nome o il numero» → «Scrivi il numero: 1, 2 o 3» (19 ottobre 2026).
  bot_t_esperienze: [
    'Ecco cosa puoi prenotare da noi:\n\n{esperienze}\n\nA quale sei interessato? Scrivi il numero: {numeri}.',
    'Ecco cosa puoi prenotare da noi:\n\n{esperienze}\n\nA quale sei interessato? Scrivimi il nome o il numero.',  ],
  bot_t_esperienze_giorno: [
    '{data}{servizio} puoi scegliere:\n\n{esperienze}\n\nQuale preferisci? Scrivimi il nome o il numero.',  ],
  bot_t_esperienza_no: [
    'Non ho capito quale preferisci: scrivimi il nome o il numero.\n\n{esperienze}',  ],
  // Col segnaposto 📍 al posto di 🍝 (19 ottobre 2026, chiesto dal titolare).
  bot_t_gia_altro_locale: [
    '{saluto} {nome}! \nHai già una prenotazione confermata:\n\n📍 {scelto}\n📅 {data}\n🕘 {ora}\n👥 {persone} persone\n\nCosa vuoi fare?\n\n• Per annullarla, scrivi CANCELLA.\n• Per fare un\'altra prenotazione, scrivi NUOVA.',  ],
  bot_t_annulla_altro_locale: [
    'Sei sicuro di voler cancellare la prenotazione?\n\n📍 {scelto}\n📅 {data}\n🕘 {ora}\n👥 {persone} persone\n\nScrivi SÌ per confermare',  ],
  bot_t_turno_unico: [
    'Per {data} a {servizio} ti aspettiamo {arrivo}. ✨\n\nTi va bene? Scrivi SÌ per continuare.',
    'Per {data} a {servizio} c’è un solo turno disponibile, {fascia}. ✨\n\nTi va bene? Scrivi SÌ per continuare.',  ],
  bot_t_menu_invito: [
    '📖 Se vuoi dare prima un’occhiata, scrivi {scelte}.',  ],
  bot_t_menu: [
    'Ecco il nostro menu 🍽️\n👉 {link}\n\nSe vuoi prenotare, dimmi pure per quante persone.',  ],
  bot_t_nota_domanda: [
    'Me la sono segnata 📝\n\nLa trovano scritta sulla prenotazione. Se c’è qualcosa da confermare te lo dicono loro: io non posso farlo al posto del ristorante.',
    // ⚠️ Partiva dal presupposto di aver riconosciuto una DOMANDA, e prometteva
    // una risposta. Su «allergia alle noci» sarebbe stata una risposta attesa e
    // mai arrivata; e «ho bisogno di una torta» non veniva riconosciuto affatto.
    'Me la sono segnata 📝\n\nQuesta però non posso confermartela io: la giro a {locale} e ti rispondono appena possibile.',
  ],
  bot_t_caparra: [
    // Fino al 24 novembre 2026: il collegamento in mezzo al messaggio.
    '✅ Prenotazione confermata, {nome}!\n\n📅 {data}  🕘 {ora}  👥 {persone}\n\nIl tavolo è tuo: non devi fare altro.\n\nSe vuoi, puoi lasciare fin d\'ora un acconto di {importo}:\n👉 {link}\n{resto}\nSe hai un imprevisto scrivi CANCELLA.',
  ],
  bot_t_pagamento: [
    'Perfetto {nome}, ci siamo quasi ✨\nTi collego al pagamento per confermare il tavolo.\n\n📅 {data}  🕘 {ora}  👥 {persone}\n💳 Da pagare adesso: {importo}\n\n👉 Paga qui: {link}\n{resto}\n⚠️ Il tavolo NON è ancora prenotato: lo diventa appena ricevo il pagamento.\nHo tenuto il tuo posto fino alle {scadenza}.',
    // Fino al 24 novembre 2026: il collegamento in mezzo al messaggio.
    'Perfetto {nome}, ci siamo quasi ✨\nTi collego al pagamento per confermare il tavolo.\n\n📅 {data}  🕘 {ora}  👥 {persone}\n💳 Da pagare adesso: {importo}\n\n👉 Paga qui: {link}\n{resto}\n⚠️ Il tavolo NON è ancora prenotato: lo diventa appena ricevo il pagamento.\nHo tenuto il tuo posto fino alle {scadenza}.\n\nDopo aver pagato torna pure qui: appena ricevo il pagamento ti scrivo io la conferma.',
  ],
  bot_t_benvenuto: [
    '{saluto} ✨ \n\nSono {assistente} l\'assistente virtuale di {locale}\nSarà un piacere aiutarti con la tua prenotazione.\n\nPer quante persone desideri prenotare? (esempio: 2)\n',
    'Buonasera! Sono l\'assistente di {locale} 🍽️\nPer quante persone devo prenotare?\n(rispondi con un numero, es. 4)',
    '{saluto}! Sono l\'assistente di {locale} 🍽️\nPer quante persone devo prenotare?\n(rispondi con un numero, es. 4)',

    '{saluto}! Sono {assistente} l\'assistente virtuale di {locale} 🍽️\nPer quante persone devo prenotare?\n(rispondi con un numero, es. 4)',  ],
  bot_t_giorno_no: [
    'Non sono riuscita a capire la data! \n\nPuoi indicarmi il giorno della prenotazione:\n',
    'Non ho capito il giorno. Puoi scrivere «oggi», «domani», il giorno della settimana oppure la data (es. 22/08).',

    'Non ho capito il giorno. Puoi indicarmi la data:',  ],
  bot_t_ora_no: [
    'Non sono riuscita a capire quale orario preferisci!\n\nPuoi indicarmi direttamente l’orario (esempio: 21:30)\n',
    'Non ho capito l\'orario. Rispondi col numero della riga oppure con l\'ora (es. 21:30).',

    'Non ho capito l\'orario. Puoi indicarmi l\'ora:',  ],
  bot_t_nome: [
    'A che nome e cognome segno la prenotazione?\n',
    'A che nome metto la prenotazione?',

    'A che nome metto la prenotazione?\n(nome e cognome)',  ],
  bot_t_riepilogo: [
    'Perfetto! ✨ \nEcco il riepilogo della tua prenotazione:\n\n📅 Data: {data}\n🕘 Orario: {ora}\n👥 Persone: {persone}\n🍽️ {esperienza}\n👤 Nome: {nome}\n📝 Note: {note}\n\nConfermi la prenotazione?\n\nScrivi SÌ per confermare',
    'Ricapitolando:\n📅 {data}  🕘 {ora}  👥 {persone}  👤 {nome}\n\nConfermi? Scrivi SÌ per confermare o NO per annullare.',

    'Perfetto! ✨\nEcco il riepilogo della tua prenotazione:\n\n📅 Data: {data}\n🕘 Orario: {ora}\n👥 Persone: {persone}\n👤 Nome: {nome}\n📞 {telefono}\n\nConfermi la prenotazione?\n\nScrivi SÌ per confermare\noppure NO per annullare.',

    // ⚠️ Senza la riga «Note»: il cliente scriveva «siamo con un bimbo» e poi
    // non se la vedeva scritta da nessuna parte. L'unico modo che ha di
    // accorgersi se è stato capito male è rileggerla.
    'Perfetto! ✨ \nEcco il riepilogo della tua prenotazione:\n\n📅 Data: {data}\n🕘 Orario: {ora}\n👥 Persone: {persone}\n👤 Nome: {nome}\n\nConfermi la prenotazione?\n\nScrivi SÌ per confermare',
    // Senza la riga dell'esperienza.
    'Perfetto! ✨ \nEcco il riepilogo della tua prenotazione:\n\n📅 Data: {data}\n🕘 Orario: {ora}\n👥 Persone: {persone}\n👤 Nome: {nome}\n📝 Note: {note}\n\nConfermi la prenotazione?\n\nScrivi SÌ per confermare',  ],
  bot_t_benvenuto_esperienze: [
    '{saluto} ✨ \n\nSono {assistente} l\'assistente virtuale di {locale}\nSarà un piacere aiutarti con la tua prenotazione.\n',
    // La riga degli orari in un pezzo solo (fino al 20 ottobre 2026), poi a
    // righe (fino al 22): ora gli orari vengono dopo la scelta dell'esperienza.
    '{saluto} ✨ \n\nSono {assistente} l\'assistente virtuale di {locale}\nSarà un piacere aiutarti con la tua prenotazione.\n\n🕒 Siamo aperti {orari}.\n',
    '{saluto} ✨ \n\nSono {assistente} l\'assistente virtuale di {locale}\nSarà un piacere aiutarti con la tua prenotazione.\n\nSiamo aperti:\n{orari}\n',  ],
  bot_t_bentornato_esperienze: [
    'Che bello rivederti, {nome}! ✨\n\n🕒 Siamo aperti {orari}.\n',
    'Che bello rivederti, {nome}! ✨\n\nSiamo aperti:\n{orari}\n',  ],
  bot_t_orari: [
    '🕒 Siamo aperti {orari}.',
  ],
  bot_t_esperienza_menu: [
    'Vuoi dare un\'occhiata al menu? Scrivi SÌ e te lo mando, oppure NO per andare avanti.',  ],
  bot_t_email: [
    'Perfetto! ✨\nEcco il riepilogo della tua prenotazione:\n\n📅 Data: {data}\n🕘 Orario: {ora}\n👥 Persone: {persone}\n🍽️ {esperienza}\n👤 Nome: {nome}\n📝 Note: {note}\n\nPer confermare, scrivimi la tua email: la useremo per mandarti la conferma.\n\n(se hai cambiato idea, scrivi NO)',
    'Perfetto! ✨\nEcco il riepilogo della tua prenotazione:\n\n📅 Data: {data}\n🕘 Orario: {ora}\n👥 Persone: {persone}\n👤 Nome: {nome}\n\nPer confermare, scrivimi la tua email: la useremo per mandarti la conferma.\n\n(se hai cambiato idea, scrivi NO)',
    // Senza la riga dell'esperienza (business lunch, degustazione…).
    'Perfetto! ✨\nEcco il riepilogo della tua prenotazione:\n\n📅 Data: {data}\n🕘 Orario: {ora}\n👥 Persone: {persone}\n👤 Nome: {nome}\n📝 Note: {note}\n\nPer confermare, scrivimi la tua email: la useremo per mandarti la conferma.\n\n(se hai cambiato idea, scrivi NO)',  ],
  bot_email_testo: [
    'Ciao {nome},\n\necco il riepilogo della tua prenotazione:\n\n📅 Giorno: {data}\n🕘 Orario: {ora}\n👥 Persone: {persone}\n👤 A nome di: {nome} {cognome}\n{note}\n{pagamento}\nA presto!\n{locale}',  ],
  bot_t_nonho_chiuso: [
    'Su questa non riesco a risponderti io. Ho passato il messaggio al locale: ti rispondono appena aperto.',

    'Su questa non riesco a risponderti io.\nHo passato il messaggio a una persona del locale: ti risponderà appena il ristorante apre, dalle {apertura}.',  ],
  bot_t_recensione: [
    'Ciao {nome}, grazie per essere stato da {locale}!\nSe ti va, lasciarci una recensione ci aiuta molto: {link}\nSe invece qualcosa non è andato, rispondi pure qui: ci teniamo a saperlo.',

    'Ciao {nome}, grazie per essere stato da {locale}!\nSe ti va, lasciarci una recensione ci aiuta molto: {link}\nSe invece qualcosa non è andato, rispondi pure qui: ci teniamo a saperlo.\n\nSe non vuoi più ricevere messaggi, scrivi STOP.',  ],
  bot_t_gia_prenotato: [
    '{saluto} {nome}! Hai già una prenotazione da noi:\n📅 {data}  🕘 {ora}  👥 {persone}\n\nSe vuoi disdirla scrivi ANNULLA. Se invece vuoi prenotare un altro tavolo, dimmi per quante persone.',
    '{saluto} {nome}! Hai già una prenotazione da noi:\n📅 {data}  🕘 {ora}  👥 {persone}\n\nVuoi SPOSTARLA a un altro giorno o ANNULLARLA?\nSe invece vuoi prenotare un altro tavolo, dimmi per quante persone.',

    '{saluto} {nome}! Hai già una prenotazione da noi:\n📅 {data}  🕘 {ora}  👥 {persone}\n\nScrivi CAMBIA per spostarla a un altro giorno, oppure CANCELLA per annullarla.\nSe invece vuoi prenotare un altro tavolo, dimmi per quante persone.',

    '{saluto} {nome}! \nHai già una prenotazione confermata:\n\n📅 {data}\n🕘 {ora}\n👥 {persone} persone\n\nVuoi modificare la tua prenotazione?\n\n• Per spostarla a un altro giorno, scrivi CAMBIA.\n• Per annullarla, scrivi CANCELLA.\n\nPer effettuare una NUOVA PRENOTAZIONE, dimmi semplicemente per quante persone.\n\n',  ],
  bot_t_conferma: [
    '✅ Prenotazione confermata!\n\nGrazie, {nome}. ✨\nTi aspettiamo da {locale} per una nuova esperienza.\n\nSe dovessi avere un imprevisto, contattami in questa chat.\n\nA presto!',
    '✅ Prenotazione confermata! Ti aspettiamo.\nSe hai un imprevisto scrivi ANNULLA e ci pensiamo noi.',

    '✅ Prenotazione confermata! Ti aspettiamo.\nSe hai un imprevisto scrivi CANCELLA e ci pensiamo noi.',  ],
  bot_t_manuale: [
    'Ciao {nome}! Ti confermiamo la prenotazione da {locale}:\n📅 {data}  🕘 {ora}  👥 {persone}\n\nSe hai un imprevisto scrivi ANNULLA.',

    'Ciao {nome}! Ti confermiamo la prenotazione da {locale}:\n📅 {data}  🕘 {ora}  👥 {persone}\n\nSe hai un imprevisto scrivi CANCELLA.',  ],
  bot_t_spostata: [
    '✅ Spostata! Ti aspettiamo {data} alle {ora}.\nSe hai un imprevisto scrivi ANNULLA.',

    '✅ Spostata! Ti aspettiamo {data} alle {ora}.\nSe hai un imprevisto scrivi CANCELLA.',  ],
  bot_t_persone_no: [
    'Non sono riuscita a capire il numero di persone!\n\nPuoi indicarmi solo il numero?\n(esempio: 2)',
    'Non ho capito il numero di persone. Scrivimi solo la cifra, per esempio 4.',
  ],
  bot_t_giorno: [
    'Quale giorno desideri prenotare?\n',
    'Per che giorno?',
  ],
  bot_t_chiuso: [
    'Quel giorno siamo chiusi. Scegli un altro giorno.',
  ],
  bot_t_ora: [
    'Per {data} abbiamo:',
  ],
  bot_t_ora_piena: [
    'Mi dispiace, alle {ora} siamo già al completo.\nEcco gli orari ancora liberi:',
  ],
  bot_t_ora_tardi: [
    'Per le {ora} non facciamo più in tempo.\nEcco gli orari ancora liberi:',
  ],
  bot_t_completo: [
    'Mi dispiace, per {data} siamo al completo.\nVuoi provare un altro giorno?',
  ],
  bot_t_note: [
    'Prima di completare la prenotazione, c’è qualche allergia, intolleranza o esigenza particolare che dovremmo conoscere?\n\nSe non c’è nulla, scrivi NESSUNA.',
    'Ci sono allergie o richieste particolari? Se no, scrivi NO.',
    // ⚠️ «scrivi NO» invitava a cominciare la frase con un no, che è esattamente
    // la forma che veniva buttata via: «no, ma abbiamo un passeggino».
    'Prima di completare la prenotazione, c’è qualche allergia, intolleranza o esigenza particolare che dovremmo conoscere?\n\nSe non hai nulla da segnalare, scrivi semplicemente NO.',
  ],
  bot_t_telefono: [
    'A quale numero possiamo richiamarti se serve?\nScrivi OK per usare questo, oppure scrivimi il numero giusto.',
  ],
  bot_t_telefono_no: [
    'Non ho capito il numero. Scrivilo tutto (es. 333 1234567), oppure OK per usare questo.',
  ],
  bot_t_rinuncia: [
    'OK! Non ho prenotato niente.\n\nSperiamo di poterti accogliere presto da {locale}. ✨',
    'Va bene, non ho prenotato niente. Se cambi idea scrivimi pure!',
  ],
  bot_t_ricominciamo: [
    'Se preferisci, scrivi RICOMINCIA per ripartire da capo con la prenotazione, oppure OPERATORE per parlare con una persona.',
    '🙂 Se preferisci, scrivi RICOMINCIA per ripartire da capo con la prenotazione, oppure OPERATORE per parlare con una persona.',
  ],
  bot_t_ricominciato: [
    'Va bene, ricominciamo da capo!\n\nPer quante persone devo prenotare?\n',
    'Va bene, ricominciamo da capo!\nPer quante persone devo prenotare?',
  ],
  bot_t_annulla_quale: [
    'Vuoi annullare la prenotazione di {data} alle {ora} per {persone} persone?\nScrivi SÌ per confermare.',
  ],
  bot_t_modificata: [
    'Ciao {nome}, abbiamo aggiornato la tua prenotazione:\n📅 {data}  🕘 {ora}  👥 {persone}\n\nSe qualcosa non va scrivici pure.',
  ],
  bot_t_annullata: [
    'Prenotazione annullata. Grazie per averci avvisato — ci fa davvero comodo. A presto!',
  ],
  bot_t_annullata_locale: [
    'Ciao {nome}, ti avvisiamo che la tua prenotazione da {locale} di {data} alle {ora} è stata annullata. Se pensi ci sia un errore, scrivici pure.',
    // Senza il locale: chi aveva il bistrot non sapeva quale gli avevano tolto (20 ottobre 2026).
    'Ciao {nome}, \nti avvisiamo che la tua prenotazione di {data} alle {ora} è stata cancellata.\n\n{locale}',
  ],
  bot_t_annulla_niente: [
    '⚠️ Non trovo alcuna prenotazione associata al tuo nome.\n\nSe pensi che ci sia un errore o hai bisogno di supporto, scrivi OPERATORE e ti metterò in contatto con una persona del nostro team.',
    'Non trovo prenotazioni future a tuo nome.',
  ],
  bot_t_sposta_quale: [
    'La tua prenotazione è {data} alle {ora} per {persone}.\nPer che giorno vuoi spostarla?',
  ],
  bot_t_sposta_conferma: [
    'Sposto la tua prenotazione a {data} alle {ora} per {persone}?\nScrivi SÌ per confermare o NO per lasciarla dov\'è.',
  ],
  bot_t_sposta_pieno: [
    'Mi dispiace, per {data} alle {ora} non c\'è più posto.\n⚠️ La tua prenotazione di {vecchiaData} alle {vecchiaOra} resta com\'era: non ho toccato niente.',
  ],
  bot_t_gia_prenotate: [
    '{saluto} {nome}! Da noi hai {quante} prenotazioni:\n{elenco}\n\nScrivi CAMBIA o CANCELLA e ti chiedo quale.\nSe invece vuoi prenotare un altro tavolo, dimmi per quante persone.',

    '{saluto} {nome}!\nHai {quante} prenotazioni confermate:\n\n{elenco}\n\nVuoi modificare la tua prenotazione?\n\n• Per spostarla a un altro giorno, scrivi CAMBIA.\n• Per annullarla, scrivi CANCELLA.',
  ],
  bot_t_quale_annulla: [
    'Quale vuoi cancellare?\n{elenco}\n\nRispondi con il numero.',
  ],
  bot_t_quale_sposta: [
    'Quale vuoi cambiare?\n{elenco}\n\nRispondi con il numero.',
  ],
  bot_t_promemoria: [
    'Ciao {nome}! ✨\n\nTi ricordiamo la tua prenotazione di domani alle {ora}, per {persone} persone.\n\nTi aspettiamo!\n{locale}',
    'Ciao {nome}, ti ricordiamo il tavolo di domani alle {ora} per {persone} persone. A presto!',
  ],
  bot_t_nonho_aperto: [
    'Su questa non riesco a risponderti io. Ho avvisato il locale: ti risponde una persona a breve.',
  ],
  bot_t_operatore: [
    'Va bene, ti risponde una persona del locale appena possibile.',
    // ⚠️ Prometteva fretta proprio quando non ce n'è: alle 20:30 di sabato
    // nessuno può guardare il telefono.
    'Certamente! 😊\n\nHo passato la tua richiesta a un operatore.\nTi risponderà appena possibile.\n\nA presto! ✨',
  ],
  bot_t_operatore_chiuso: [
    // Senza il giorno: «dalle 09:00» la domenica sera di un locale chiuso il
    // lunedì si legge come «domani», e sarebbe falso di un giorno.
    'Certamente! 😊\n\nIn questo momento il locale è chiuso, ma ho già passato la tua richiesta a un operatore: ti risponderà alla riapertura, dalle {apertura}.\n\nA presto! ✨',
  ],
  bot_t_umano_finito: [
    // ⚠️ «ti saluta» si legge come «ti manda un saluto»: il contrario.
    '👋 {nome} ti saluta, grazie per aver scritto!\n\nDa qui in avanti ti risponde di nuovo l’assistente virtuale: posso aiutarti con le prenotazioni.\nSe ti serve ancora una persona, scrivi OPERATORE.',
  ],
  bot_t_prefisso_umano: [
    '',
  ],
  bot_t_troppe: [
    'Per oggi ti ho già risposto parecchie volte. Ti faccio richiamare da una persona del locale.',
  ],
  // «Eravamo rimasti a quale esperienza preferisci», «a per che giorno», «a
  // l'orario»: non era italiano (20 ottobre 2026).
  bot_t_richiamo: [
    'Sei ancora lì? 🙂\n\nEravamo rimasti a {cosa}: rispondi pure qui e finiamo in un attimo.\n\nSe preferisci ripartire da capo scrivi RICOMINCIA.',
  ],
};

// ---------------------------------------------------------------------------
//  Impostazioni
// ---------------------------------------------------------------------------
//  Stanno nella tabella `settings` che c'è già, col prefisso `bot_`: una
//  tabella in meno da mantenere, e le funzioni getSetting/setSetting del
//  server funzionano già così.
//
//  Ogni campo ha un valore predefinito sensato, e non è un dettaglio: la
//  prima accensione chiede CINQUE cose, tutto il resto deve funzionare da
//  solo. Una pagina con quaranta campi da riempire non la compila nessuno, e
//  un bot mai acceso non serve a niente.

const PREDEFINITI = {
  bot_attivo: 'false',
  // Il numero WhatsApp del locale, scritto dal server ogni volta che WhatsApp
  // si collega (25 novembre 2026): serve al collegamento «NO NEWSLETTER» in
  // fondo alle email, che apre la chat del locale. Non si scrive a mano.
  bot_numero_locale: '',
  bot_locale: '',
  bot_assistente: '',      // il nome dell'assistente virtuale, es. «Aurora»

  // Orari — 0 è domenica, come getDay() di JavaScript
  //
  // ⚠️ `bot_fasce` è il modo nuovo: per ogni giorno della settimana il pranzo
  // e la cena, a turni — ogni turno con un inizio e una fine. Finché è vuota
  // valgono ancora i tre campi di prima — giorni, pranzo, cena — letti
  // ESATTAMENTE come prima: un locale che si aggiorna non deve trovarsi orari
  // diversi da quelli che aveva. Vedi `fasceDi`.
  bot_fasce: '',
  // Le festività (vedi «Le festività»): JSON, come le esperienze.
  bot_festivita: '',
  // Gli orari da prenotare, scelti giorno per giorno e servizio per servizio
  // (vedi `slotDelGiorno`): {"1":{"cena":["20:00","20:30"]}}. Vuoto di
  // fabbrica: senza, ogni servizio resta a turni.
  bot_slot: '',
  // Le esperienze («business lunch», «alla carta», «menu degustazione»): una
  // lista JSON, vuota di fabbrica. Con meno di due il bot non chiede niente
  // e lavora come sempre. Vedi `esperienzeValide`.
  bot_esperienze: '',
  bot_locali: '',            // la prima domanda: «RO bistrot o REAR?» (vedi «I locali»)
  bot_giorni: '1,2,3,4,5,6,0',
  bot_turni_pranzo: '',
  bot_turni_cena: '19:30,20:00,21:30',
  bot_durata_tavolo: '120',
  bot_preavviso_ore: '2',
  bot_max_giorni: '60',

  // Capienza — a coperti, finché il locale non elenca i suoi tavoli. Con i
  // tavoli impostati (tabella `bot_tavoli`) questi due numeri non decidono più
  // niente: vedi `postoPer`.
  bot_coperti_turno: '40',
  bot_coperti_liberi: '0',
  // Le sale a parte (29 dicembre 2026, dal titolare: «la possibilità di
  // segnare "Saletta" come tavolo assegnato»). Una saletta, un dehors: chi è
  // seduto lì NON occupa i tavoli della sala. Nomi separati da una virgola;
  // vuoto, nessuna. Vedi `saleAParte`.
  bot_sale_a_parte: 'Saletta',
  bot_max_persone: '8',
  bot_min_persone: '1',

  // Quali domande fare
  bot_chiedi_nome: 'true',
  // ⚠️ Riconoscere chi torna dal suo numero: lo saluta per nome e non gli
  // richiede come si chiama. Si può spegnere — un locale che prende molte
  // prenotazioni «per conto di» dallo stesso telefono può preferire di no.
  bot_riconosci: 'true',
  // Gli eventi (vedi «Gli eventi»): spenti finché il locale non li accende e
  // non scrive il collegamento alla sua pagina.
  bot_eventi_attivo: 'false',
  bot_eventi_link: '',
  bot_eventi_parole: 'evento, eventi',
  // Le festività (25 novembre 2026): come gli eventi, un collegamento alla
  // pagina delle feste del locale (vedi «Le festività, col collegamento»).
  bot_feste_attivo: 'false',
  bot_feste_link: '',
  bot_feste_parole: 'feste, festività, natale, capodanno',
  bot_chiedi_note: 'false',
  bot_chiedi_telefono: 'false',

  // La lista d'attesa. Accesa di partenza: quando è pieno, il bot propone di
  // avvisare se si libera un posto invece di chiudere con «siamo al completo».
  // Chi non la vuole la spegne, e il bot torna a dire solo che è pieno.
  bot_lista_attesa: 'true',
  // Quanto tempo ha chi riceve «si è liberato un posto» per dire SÌ, prima che
  // il posto passi al successivo in lista. Troppo poco e nessuno fa in tempo a
  // leggere; troppo e un posto libero resta fermo per uno che non risponde.
  bot_attesa_minuti: '30',
  // Il pagamento della prenotazione. Spento di partenza: acceso per sbaglio
  // vorrebbe dire chiedere soldi a tutti senza che il locale se ne accorga.
  bot_pagamento_attivo: 'false',
  bot_pagamento_prezzo: '0',            // in euro, come lo scrive il locale
  bot_pagamento_modo: 'persona',        // persona | prenotazione
  bot_pagamento_percentuale: '100',     // quanto si paga adesso
  bot_pagamento_minuti: '30',           // il minimo che Stripe consente
  // ⚠️ Il pagamento BLOCCA la prenotazione, oppure no.
  //
  //   obbligatorio (com'è di partenza): il tavolo NON è prenotato finché non si
  //     paga. Scade, e il posto torna libero.
  //   facoltativo: il tavolo è prenotato SUBITO, e la caparra è un invito. Non
  //     scade niente e non si libera niente.
  //
  // Di partenza resta «obbligatorio» perché è quello che faceva prima: chi
  // aveva già acceso il pagamento non deve ritrovarsi, dopo un aggiornamento,
  // dei tavoli tenuti da gente che non ha pagato.
  bot_pagamento_obbligatorio: 'true',
  // ⚠️ La chiave di Stripe è una credenziale che MUOVE DENARO. Vive qui dentro,
  // in `data.db`, che non esce da questa macchina e non è mai andato su GitHub —
  // lo stesso trattamento della password della posta. Nella pagina se ne vedono
  // solo le ultime quattro cifre.
  bot_pagamento_chiave: '',
  // Dove torna il cliente dopo aver pagato. Non serve a noi — la conferma gli
  // arriva in chat — ma Stripe vuole un indirizzo, e mandarlo su una pagina che
  // non esiste è l'ultima cosa che vede di questa prenotazione.
  bot_pagamento_ritorno: '',
  // L'email di riepilogo. Spenta di partenza: chi non ha configurato la posta
  // non deve trovarsi errori di invio che non ha chiesto.
  bot_email_attiva: 'false',
  bot_email_oggetto: 'La tua prenotazione da {locale} — {data}',
  // Il logo del locale, come «data:image/…;base64,…», e un modello HTML
  // facoltativo. Vuoti di partenza: senza logo l'email ha solo il nome del
  // locale in testa; senza modello vale quello incorporato nel server, che
  // per quasi tutti è già la versione «da template».
  bot_email_logo: '',
  bot_email_html: '',
  bot_email_testo: 'Ciao {nome},\n\necco il riepilogo della tua prenotazione:\n\n📅 Giorno: {data}\n🕘 Orario: {ora}\n👥 Persone: {persone}\n{esperienza}👤 A nome di: {nome} {cognome}\n{note}\n{pagamento}\nA presto!\n{locale}',
  // L'email si chiede di suo: è l'ultimo passo, quello che conferma la
  // prenotazione. Chi non la vuole la spegne da qui, e si torna al «SÌ».
  bot_chiedi_email: 'true',

  // Limiti e sicurezza
  bot_max_risposte: '20',
  bot_parola_operatore: 'OPERATORE',
  bot_silenzio_ore: '6',

  // Avvisi al personale
  bot_avvisi_da: '09:00',
  bot_avvisi_a: '23:30',
  bot_raggruppa_min: '10',
  bot_sollecito_min: '15',
  bot_riepilogo_ora: '17:00',
  bot_appello_ora: '23:30',
  bot_appello_senza_risposta: 'presentati',   // presentati|niente

  // ⚠️ Dopo quanti minuti ricordare al responsabile una richiesta rimasta
  // senza risposta. L'avviso partiva UNA volta sola: chi alle 20:30 di sabato
  // aveva le mani occupate non se lo vedeva più ricordare, e quel cliente —
  // a cui il bot aveva promesso una risposta — poteva non riceverla mai.
  // La colonna «sollecitata_at» esisteva in archivio dal primo giorno e non la
  // usava nessuno: era prevista per questo. 0 per spegnerlo.
  bot_sollecito_minuti: '20',

  // ---- Le parole del passo «allergie e richieste» ----
  // ⚠️ Stanno qui e non nel codice perché cambiano da locale a locale, e fin
  // qui per aggiungerne una serviva pubblicare una versione nuova.
  //
  // Queste fanno scattare l'avviso al locale (codice R): sono le cose che un
  // cliente CHIEDE, e a cui qualcuno deve rispondere sì o no. Si possono
  // togliere: restano comunque il punto interrogativo e le aperture da
  // richiesta («ho bisogno di», «mi serve», «vorrei»…), che sono grammatica e
  // non cambiano da locale a locale.
  bot_parole_richiesta: 'torta, torte, dolce, dolci, candeline, regalo, sorpresa, fiori, '
    + 'seggiolone, seggioloni, passeggino, carrozzina, preventivo, menu fisso, '
    + 'menu degustazione, conto separato, conti separati, parcheggio, taxi',
  // Queste invece si AGGIUNGONO a «no / nessuna / niente / nulla / tutto ok»,
  // che restano sempre. Servono per i modi di dire di zona: «apposto», «ok
  // così», «tutto liscio».
  bot_parole_nessuna: '',
  // Altri modi di dire «questa prenotazione non è per me». Si aggiungono a
  // quelli incorporati, non li sostituiscono.
  bot_parole_altro_nome: '',

  // ---- La conversazione lasciata a metà ----
  // Due meccanismi diversi, e il primo è quello che conta.
  //
  // ⚠️ Perché NON si azzera a tempo dopo pochi minuti: chi sta prenotando si
  // distrae — guida, è al lavoro, chiede alla moglie quanti sono. Cinque minuti
  // di silenzio in mezzo a una prenotazione sono la normalità. Azzerare al
  // sesto vuol dire che scrive «4» e si sente rispondere «Ciao! Come posso
  // aiutarti?», con giorno e ora già scelti buttati via. Quel cliente non
  // ricomincia: se ne va. Una conversazione aperta non costa niente a nessuno,
  // un tavolo perso costa una serata.
  //
  // Dopo quanti minuti di silenzio un SALUTO vale come «ricominciamo» invece
  // che come risposta alla domanda in sospeso. È il cliente a decidere, con la
  // sua parola: nessun timer butta via niente.
  bot_riapre_minuti: '10',
  // Quante risposte non capite DI FILA, sulla stessa domanda, prima di passare
  // la conversazione a una persona. Erano due fisse; il titolare ha chiesto
  // più pazienza (13 ottobre 2026): dalla seconda il bot chiede di riscrivere
  // con un esempio (`bot_t_riscrivi`), alla terza passa. Fra 2 e 5.
  bot_tentativi: '3',
  // Il richiamo: dopo quanti minuti il bot chiede «sei ancora lì?». Una volta
  // sola per conversazione, e solo dentro gli orari degli avvisi.
  bot_richiamo_attivo: 'true',
  bot_richiamo_minuti: '15',
  // A chi scrive in inglese il bot risponde in inglese (vedi «L'inglese»).
  // Acceso di fabbrica; si spegne da «Frasi e domande», e allora il bot parla
  // italiano con tutti, com'era prima.
  bot_inglese: 'true',

  // Promemoria
  bot_promemoria_attivo: 'true',
  bot_promemoria_ora: '12:00',
  // E non dopo: vedi «promemoriaDaMandare» nel server (24 ottobre 2026).
  bot_promemoria_fino: '21:00',
  // Quanti giorni prima. 1 = il giorno prima, 0 = lo stesso giorno.
  bot_promemoria_giorni: '1',

  // La pagina della sala, su una porta sua. Spenta di fabbrica: una porta in
  // più aperta su una rete che spesso è quella dei clienti va accesa da chi sa
  // cosa sta facendo, non trovata già aperta.
  bot_sala_attiva: 'false',
  bot_sala_password: '',
  // Come si vede il tablet: 'chiaro', 'scuro' oppure 'auto' — che vuol dire
  // scura dalle 19:00 alle 6:00, a orologio. La sera uno schermo bianco acceso
  // sul bancone dà fastidio a chi sta in sala e si vede dal tavolo accanto.
  // ⚠️ È la scelta di PARTENZA: in sala c'è un tasto che la cambia per quel
  // tablet, e da lì in poi vince quello.
  bot_sala_tema: 'chiaro',

  // Recensioni
  bot_recensione_attiva: 'false',
  bot_recensione_link: '',
  // Il collegamento al menu (un PDF in rete, una pagina): va a chi lo chiede
  // («mi mandi il menu?»), al posto di {link} in `bot_t_menu`. Vuoto = il
  // bot non ne parla. Sta anche in {menu}, per chi lo vuole nel benvenuto.
  bot_menu_link: '',
  bot_menu_degustazione_link: '',
  // Oppure un FILE caricato (PDF o immagine), che il bot allega: il nome del
  // file dentro `allegati-menu/`, scritto dal server. Se c'è, vince sul link.
  bot_menu_file: '',
  bot_menu_degustazione_file: '',
  // Il nome com'era sul computer di chi l'ha caricato, per riconoscerlo in pagina.
  bot_menu_file_nome: '',
  bot_menu_degustazione_file_nome: '',
  bot_recensione_giorni: '2',
  bot_recensione_ora: '11:00',
  bot_recensione_max: '20',

  // I testi. Vengono scritti già pronti: un ristoratore che deve inventarsi
  // tredici messaggi da zero non accende mai il bot.
  bot_t_benvenuto: '{saluto} e benvenuto ✨\nSono {assistente} l\'assistente virtuale di {locale}: prenotiamo insieme in un attimo.\n\nPer quante persone?',
  // ⚠️ La domanda secca, per chi la conversazione l'ha già aperta. Il
  // benvenuto si presenta — «sono l'assistente di…» — e a chi ha appena letto
  // un nostro messaggio quella presentazione dice una cosa sola: che non ci
  // ricordiamo di lui. Chi scrive NUOVA sta rispondendo a noi.
  bot_t_quante: 'Per quante persone?',
  // Con le esperienze (scheda «Esperienze», almeno due) la prima domanda non
  // è «per quante persone» ma «cosa vuoi mangiare»: il benvenuto si ferma
  // prima della domanda, e sotto arriva l'elenco. Deciso dal titolare.
  // Senza gli orari: con le esperienze arrivano dopo la scelta (22 ottobre 2026).
  bot_t_benvenuto_esperienze: '{saluto} e benvenuto ✨\nSono {assistente} l\'assistente virtuale di {locale}: prenotiamo insieme in un attimo.',
  bot_t_bentornato_esperienze: 'Che bello rivederti, {nome}! ✨\n',
  // {numeri} è «1, 2 o 3»: si sceglie col numero (chiesto dal titolare, 19
  // ottobre 2026). Il nome lo capisce lo stesso, ma «business lunch» può
  // valere per due — vedi `bot_t_esperienza_quale`.
  bot_t_esperienze: 'Ecco cosa puoi prenotare da noi:\n\n{esperienze}\n\nQuale ti piacerebbe? Scrivi il numero: {numeri}.',
  // ---- I locali: la prima domanda, prima di tutto (vedi «I locali») ----
  // {nomi} è «RO bistrot o per REAR Restaurant», {scelte} è «Scrivi *bistrot*
  // per RO bistrot e *ristorante* per REAR Restaurant.»; {scelto} è il locale
  // scelto ({locale} resta il nome di tutto, «RO WORLD»).
  bot_t_benvenuto_locali: '{saluto} ✨\n\nSono {assistente} l\'assistente virtuale di {locale}\nSeguirò la tua prenotazione.\n',
  bot_t_bentornato_locali: 'Che bello rivederti, {nome}! ✨\n',
  // Senza «Scrivi *bistrot* per…»: deciso dal titolare (19 ottobre 2026), è
  // scontato — il bot capisce i nomi, le parole e anche «bistot». Le scelte
  // restano in `bot_t_locale_no`, per chi risponde altro.
  bot_t_locali: 'Vuoi prenotare per {nomi}?',
  bot_t_locale_no: 'Non ho capito dove vuoi prenotare.\n\n{scelte}',
  bot_t_locale_preso: 'Perfetto, {scelto} 👍',
  bot_t_altro_locale_pieno: 'Mi dispiace: {scelto} per {data} è al completo. 😔',
  bot_t_altro_locale_restano: 'Mi dispiace, per {scelto} restano solo {posti}: per quante persone vuoi prenotare?',
  bot_t_altro_locale_sposta: 'La prenotazione per {scelto} è per {data}, e quel giorno non si può spostare.\n\nSe non potete venire scrivi ANNULLA, oppure OPERATORE per parlare con una persona.',
  // Chi ha già un posto all'altro locale e riscrive: il promemoria dice DOVE
  // (chi ha prenotato anche il REAR deve capire quale delle due sta leggendo),
  // e non offre CAMBIA — quel giorno non si sposta, e promettergli una cosa
  // per dirgli di no al messaggio dopo è peggio che non dirla. Lo stesso nella
  // domanda prima di cancellare (deciso dal titolare, 19 ottobre 2026).
  // 🍝 e non 📍: l'icona del bistrot, la stessa delle pagine (chiesto dal
  // titolare). Il 📍 resta al locale di sempre, nelle etichette delle pagine.
  bot_t_gia_altro_locale: '{saluto} {nome}! \nHai già una prenotazione confermata:\n\n🍝 {scelto}\n📅 {data}\n🕘 {ora}\n👥 {persone} persone\n\nCosa vuoi fare?\n\n• Per annullarla, scrivi CANCELLA.\n• Per fare un\'altra prenotazione, scrivi NUOVA.',
  bot_t_annulla_altro_locale: 'Sei sicuro di voler cancellare la prenotazione?\n\n🍝 {scelto}\n📅 {data}\n🕘 {ora}\n👥 {persone} persone\n\nScrivi SÌ per confermare',
  // Il giorno l'ha già detto: solo le esperienze che valgono quel giorno.
  bot_t_esperienze_giorno: '{data}{servizio} puoi scegliere:\n\n{esperienze}\n\nQuale preferisci? Scrivi il numero: {numeri}.',
  // Sopra le esperienze delle festività ancora da prenotare, sotto quelle di
  // tutti i giorni (dal titolare, 25 novembre 2026). Vuota: niente titolo.
  bot_t_esperienze_feste: '✨ Per le festività:',
  bot_t_esperienza_no: 'Non ho capito quale preferisci 🙏 Scrivi il numero: {numeri}.\n\n{esperienze}',
  // Alla seconda risposta che non si capisce, al menu: si va avanti e il
  // menu si sceglie al tavolo (24 ottobre 2026). Sotto, la domanda dopo.
  bot_t_esperienza_al_tavolo: 'Nessun problema, il menu lo scegli direttamente al tavolo 😊',
  // Il nome scritto va bene per più d'una («business lunch»: da €35 o da
  // €45?). L'elenco è solo di quelle, coi numeri di prima.
  bot_t_esperienza_quale: 'Ne abbiamo più di uno 🙂\n\n{esperienze}\n\nQuale preferisci? Scrivi il numero: {numeri}.',
  // «No» subito dopo «Perfetto, business lunch 👍»: si sceglie di nuovo.
  bot_t_esperienza_altra: 'Nessun problema 🙂 Ecco di nuovo cosa puoi prenotare:\n\n{esperienze}\n\nQuale preferisci? Scrivi il numero: {numeri}.',
  bot_t_esperienza_presa: 'Perfetto, {esperienza} 👍',
  // Niente domanda «vuoi vedere il menu?»: una riga, e chi lo vuole scrive
  // MENU — e riceve quello dell'esperienza scelta, senza «quale?».
  bot_t_esperienza_menu: '📖 Se vuoi vederlo, scrivi MENU.',
  // Il menu SUO di un'esperienza (file o collegamento caricato nella sua scheda).
  bot_t_menu_esperienza: '📖 {esperienza}: ecco il menu ✨\n👉 {link}',
  // MENU dopo aver scelto un'esperienza che un menu non ce l'ha: si dice, non
  // se ne manda un altro (era il guasto: il business lunch riceveva la carta).
  bot_t_esperienza_senza_menu: 'Per «{esperienza}» non ho un menu da mandarti: te lo raccontano in sala. 🙂',
  // MENU prima di scegliere, con più esperienze che hanno un menu: quale?
  bot_t_menu_quale_esperienze: 'Quale menu vuoi vedere? ✨\n\n{menu}\n\nScrivimi il nome o il numero.',
  // Gli orari d'apertura, una riga per servizio dalle fasce di «Orari e
  // tavoli»: nel benvenuto ({orari} vale in ogni frase) e a chi scrive ORARI.
  bot_t_orari: 'Siamo aperti:\n{orari}',
  // Gli orari di UN giorno (23 novembre 2026, dal titolare): a chi chiede
  // «a che ora aprite sabato?» o «siete aperti il 25 dicembre?» si dice quel
  // giorno, festività comprese — non tutta la settimana. {data} è il giorno
  // («Venerdì 25 dicembre (Natale)»), {orari} le sue righe.
  bot_t_orari_giorno: '{data} siamo aperti:\n{orari}',
  bot_t_orari_giorno_chiuso: '{data} siamo chiusi.',
  // Un giorno in cui il locale c'è ma quell'esperienza no: non è «chiuso».
  bot_t_esperienza_chiusa: '{esperienza}: per {data} non è disponibile ({quando}).\n\nTi va di scegliere un altro giorno?',
  // «No» all'unico giorno (o all'ultimo rimasto) di un'esperienza: non resta
  // un giorno da proporre. Sotto, l'elenco delle esperienze di nuovo.
  bot_t_esperienza_finita: 'Per {esperienza} non ho altri giorni da proporti.',
  // ⚠️ Quando il cliente ha fatto una DOMANDA chiara — «è possibile
  // parcheggiare», «accettate la carta?» — la frase qui sopra è mezza
  // sbagliata: gli propone di prenotare, che non è quello che ha chiesto.
  // Qui la prenotazione passa in fondo, fra parentesi, e davanti c'è la sola
  // cosa che gli serve: come si ottiene una risposta vera.
  // ⚠️ Nel messaggio del pagamento la parola «confermata» non deve comparire:
  // chi legge «richiesta ricevuta» e poi «confermata» due righe sotto capisce
  // di avere un tavolo, e sabato sera si presenta. È il rischio numero uno di
  // tutta questa funzione, e sta in una parola.
  // ⚠️ Il collegamento sta IN FONDO, da solo (24 novembre 2026, dal titolare:
  // «nella chat il link è troppo lungo… rendilo più armonico»). Quello di
  // Stripe sono trecento caratteri e non si può accorciare: in mezzo al
  // messaggio lo spezzava in due, e la riga del resto e l'avviso finivano
  // sotto un muro di lettere. In fondo, il messaggio si legge tutto e poi si
  // preme. Lo stesso per l'acconto facoltativo, qui sotto.
  bot_t_pagamento: 'Perfetto {nome}, ci siamo quasi ✨\n\n📅 {data}  🕘 {ora}  👥 {persone}\n\n💳 Da pagare adesso: {importo}\n{resto}\n⚠️ Il tavolo NON è ancora prenotato: lo diventa appena ricevo il pagamento.\nHo tenuto il tuo posto fino alle {scadenza}.\n\nDopo aver pagato torna pure qui: ti scrivo io la conferma.\n\n👉 Paga qui:\n{link}',
  bot_t_pagata: '✅ Prenotazione CONFERMATA, {nome}!\n\n📅 {data}  🕘 {ora}  👥 {persone}\n💳 Ricevuti {importo}\n\nTi aspettiamo! Se hai un imprevisto scrivi CANCELLA.',
  // «Non ti è stato addebitato niente» sembra ovvia a noi, non a chi ha
  // cliccato un link di pagamento e poi si sente dire «scaduto». Senza quella
  // riga, qualcuno telefona al locale preoccupato.
  // Quando Stripe non risponde: il posto resta tenuto, ed è il collegamento che
  // manca. Dirgli «riprova» sarebbe una bugia — non c'è niente da riprovare.
  bot_t_pagamento_lento: 'Ho preso la tua richiesta, {nome} ✨\n\n📅 {data}  🕘 {ora}  👥 {persone}\n\nSto preparando il collegamento per il pagamento: te lo mando qui appena è pronto.\nHo tenuto il tuo posto.',
  // Il pagamento facoltativo: il tavolo è GIÀ prenotato, e questo va detto per
  // primo. Un messaggio che comincia parlando di soldi si legge come una
  // richiesta, e il cliente che non paga resta col dubbio di non avere il tavolo.
  bot_t_caparra: '✅ Prenotazione confermata, {nome}!\n\n📅 {data}  🕘 {ora}  👥 {persone}\n\nIl tavolo è tuo: non devi fare altro.\nSe hai un imprevisto scrivi CANCELLA.\n\nSe vuoi, puoi lasciare fin d\'ora un acconto di {importo}.\n{resto}\n👉 Versa l\'acconto qui:\n{link}',
  // ⚠️ IL COLLEGAMENTO PER EMAIL (24 novembre 2026, dal titolare: «il bot non
  // mostra nessun link ma dice che arriva un'email… semplifichiamo e diamo
  // valore all'email»). Quello di Stripe sono trecento caratteri; nell'email
  // è un pulsante. Queste due frasi prendono il posto delle due qui sopra
  // quando l'email è PARTITA DAVVERO (lo sa il server): senza indirizzo, o con
  // la posta che non va, resta la frase col collegamento. ⚠️ La parola LINK
  // è la via d'uscita di chi l'email non la trova (lo spam, un indirizzo
  // scritto male): ha mezz'ora, e senza quella riga perderebbe il tavolo
  // senza sapere perché. Niente {link}, e mai «confermata» nella prima.
  bot_t_pagamento_email: 'Perfetto {nome}, ci siamo quasi ✨\n\n📅 {data}  🕘 {ora}  👥 {persone}\n\n💳 Da pagare adesso: {importo}\n{resto}\n📧 Ti ho mandato un\'email a {email} con il pulsante per pagare.\nSe non la trovi guarda anche nello spam, oppure scrivi LINK e te lo mando qui.\n\n⚠️ Il tavolo NON è ancora prenotato: lo diventa appena ricevo il pagamento.\nHo tenuto il tuo posto fino alle {scadenza}.\n\nDopo aver pagato torna pure qui: ti scrivo io la conferma.',
  bot_t_caparra_email: '✅ Prenotazione confermata, {nome}!\n\n📅 {data}  🕘 {ora}  👥 {persone}\n\nIl tavolo è tuo: non devi fare altro.\nSe hai un imprevisto scrivi CANCELLA.\n\nSe vuoi, puoi lasciare fin d\'ora un acconto di {importo}.\n{resto}\n📧 Ti ho mandato un\'email a {email} con il pulsante per versarlo.\nSe non la trovi guarda anche nello spam, oppure scrivi LINK e te lo mando qui.',
  // ---- LE SCRITTE DELL'EMAIL (24 novembre 2026, dal titolare: «metti pure
  // nella sezione frasi il testo del messaggio che riepiloga la
  // prenotazione») ---- Fino a oggi stavano scritte nel server (il riquadro
  // del pagamento) e nel modello pronto (il saluto, la chiusura): per
  // cambiare «Paga ora» bisognava aprire il codice. Sono testo semplice,
  // senza HTML: entrano nell'email rese innocue. Una lasciata vuota torna a
  // quella di partenza — un pulsante senza scritta non serve a nessuno.
  bot_t_posta_intestazione: 'Riepilogo della prenotazione',
  bot_t_posta_apertura: 'Gentile {nome},\ndi seguito trovi il riepilogo della tua prenotazione.',
  bot_t_posta_chiusura: 'Cordiali saluti,',
  bot_t_posta_pag_titolo: 'Pagamento richiesto',
  bot_t_posta_pag_avviso: 'Il tavolo non è ancora riservato: la prenotazione sarà confermata al ricevimento del pagamento.',
  bot_t_posta_pag_adesso: 'Da pagare adesso',
  bot_t_posta_pag_saldo: 'Saldo al ristorante',
  bot_t_posta_pag_entro: 'Da pagare entro',
  bot_t_posta_pag_pulsante: 'Paga ora {importo}',
  bot_t_posta_pag_sicuro: 'Pagamento sicuro con carta, tramite Stripe.',
  bot_t_posta_pag_riserva: 'Se il pulsante non funziona, apri la pagina di pagamento.',
  bot_t_posta_ricevuto_titolo: 'Pagamento ricevuto',
  bot_t_posta_ricevuto_riga: 'Importo ricevuto',
  bot_t_posta_acconto_titolo: 'Tavolo riservato',
  bot_t_posta_acconto_avviso: 'Non è richiesta alcuna azione. Se lo desideri, puoi versare fin d\'ora un acconto.',
  bot_t_posta_acconto_riga: 'Acconto facoltativo',
  bot_t_posta_acconto_pulsante: 'Versa l\'acconto',
  // In fondo a OGNI email — la conferma della prenotazione e le newsletter —
  // la strada per uscire dalle novità (25 novembre 2026, vedi «Il consenso
  // alle novità»). La seconda frase diventa un collegamento che apre la chat
  // del locale con «NO NEWSLETTER» già scritto; senza il numero del locale,
  // si dice di rispondere all'email.
  bot_t_posta_novita: 'Le nostre novità via email arrivano solo a chi ci ha detto sì.',
  bot_t_posta_newsletter: 'Ricevi questa email perché hai scelto di ricevere le novità di {locale}.',
  bot_t_posta_uscita: 'Per non riceverle più, scrivici NO NEWSLETTER su WhatsApp.',

  // ---- IL CONSENSO ALLE NOVITÀ (25 novembre 2026, dal titolare: «dobbiamo
  // far accettare l'uso dei dati come email e numero di telefono per il
  // marketing») ---- Deciso con lui: un SÌ esplicito, chiesto in chat UNA
  // volta, dopo che la prenotazione è fatta (o pagata). ⚠️ Per legge il
  // consenso al marketing è un gesto: prenotare non lo è, e chi non risponde
  // non ha detto sì. Vale per le EMAIL: su WhatsApp le offerte partono solo
  // a chi il locale ha segnato a mano.
  bot_t_consenso_domanda: '📬 Un\'ultima cosa, {nome}: vuoi ricevere ogni tanto via email le novità di {locale} — eventi, menu delle feste, offerte?\n\nRispondi SÌ o NO.',
  bot_t_consenso_si: 'Grazie! ✨ Ti scriveremo a {email} solo quando c\'è qualcosa di bello.\nSe un giorno non vuoi più le nostre novità, scrivi NO NEWSLETTER.',
  bot_t_consenso_no: 'Va benissimo 👍 Non ti manderemo email promozionali.',
  // «NO NEWSLETTER»: la parola del collegamento in fondo alle email. Non è
  // STOP: il bot continua a rispondere e le prenotazioni restano com'erano.
  bot_t_newsletter_no: 'Fatto ✅ Non riceverai più le nostre novità, né via email né su WhatsApp.\nLe prenotazioni funzionano come sempre.',
  bot_t_caparra_ricevuta: '💳 Ricevuto il tuo acconto di {importo}, {nome}. Grazie!\n\n📅 {data}  🕘 {ora}  👥 {persone}\n{resto}\nTi aspettiamo!',
  bot_t_pagamento_scaduto: '⏰ Il tempo per pagare è scaduto e ho liberato il tavolo.\n\nNon ti è stato addebitato niente.\nSe vuoi ancora venire scrivi NUOVA e ricominciamo.',
  bot_t_persone_no: 'Scusami, non ho capito per quante persone 🙏 Scrivimi solo il numero, per esempio: 4',
  bot_t_giorno: 'Quale giorno preferisci? Questi hanno ancora posto:\n',
  bot_t_giorno_no: 'Scusami, non ho capito il giorno 🙏 Scegline uno di questi, o scrivimelo (per esempio «sabato»):\n',
  bot_t_troppo_lontano: 'Per {data} siamo troppo in l\u00e0 nel tempo: ti faccio rispondere da una persona del locale.',
  bot_t_chiuso: 'Purtroppo quel giorno {locale} è chiuso. \n\nTi va di scegliere un altro giorno?',
  bot_t_ora: 'Per {data} abbiamo disponibilità nei seguenti orari:\n',
  // A chi chiede il menu, se il collegamento è impostato. Esce come una
  // risposta pronta: a inizio conversazione e alla domanda sulle persone,
  // dove una domanda su altro non è un numero sbagliato.
  bot_t_menu: 'Ecco il nostro menu 🍽️\n👉 {link}',
  bot_t_menu_degustazione: 'E questo è il menu degustazione ✨\n👉 {link}',
  // Nessun collegamento impostato, e qualcuno lo chiede lo stesso.
  bot_t_menu_nessuno: 'Al momento non riesco a inviarti i menu: chiedi pure in sala, saranno felici di raccontarteli. 🙂',
  // L'ha già ricevuto oggi: non si rimanda da soli, si chiede.
  bot_t_menu_rimando: 'Te l’ho mandato poco fa 🙂 Vuoi che te lo rimandi? Scrivi SÌ o NO.',
  // Sotto il menu: come si va avanti. A chi non ha ancora cominciato si
  // propone di prenotare; a chi era a metà si ridice la domanda a cui era
  // rimasto ({cosa}: «per che giorno», «a che ora», «se confermi la prenotazione»).
  bot_t_menu_prenota: 'Se vuoi prenotare, dimmi pure per quante persone.',
  bot_t_menu_riprendi: 'Riprendiamo da dove eravamo: {cosa}?',
  // La riga sotto il benvenuto, solo se il collegamento c'è. Vuota = nessuna riga.
  // Una riga sola, uguale con uno o due menu (deciso dal titolare): a chi
  // scrive MENU con due menu attivi si chiede poi quale.
  bot_t_menu_invito: '📖 Se vuoi dare prima un’occhiata al menu, scrivi MENU.',
  bot_t_menu_quale: 'Abbiamo due menu: quale vuoi vedere? ✨\nScrivi MENU per il menu oppure DEGUSTAZIONE per il menu degustazione.',
  // Pranzo o cena, prima degli orari (deciso dal titolare). Si chiede solo
  // quando quel giorno sono aperti e liberi tutti e due i servizi, e il
  // cliente non l'ha già detto.
  bot_t_servizio: 'Per {data} preferisci pranzo o cena? 🍽️',
  bot_t_servizio_no: 'Non ho capito: per {data} preferisci pranzo o cena?',
  // Il messaggio dei TURNI, intero: chiesto dal titolare, che nella pagina
  // dei testi vedeva solo la riga sopra e quella sotto, e non l'elenco. Il
  // bot mette l'elenco al posto di {turni}, un turno per riga. Senza turni
  // (orari di prima) vale ancora `bot_t_ora`, con gli orari sotto.
  bot_t_ora_turno: 'Per {data} abbiamo posto in questi turni:\n\n{turni}\n\nQuale preferisci?',
  // Con gli orari scelti dal locale (vedi `slotDelGiorno`), al posto dei turni.
  bot_t_ora_orari: 'Per {data}{servizio} ho questi orari:\n\n{orari}\n\nQuale preferisci?',
  // Un servizio con un turno solo: invece di un elenco di una riga, si chiede
  // se va bene. {arrivo} è «alle 12:30, e il tavolo è tuo fino alle 15:30»
  // (o «alle 12:30» se la fine non è scritta); {fascia} è «dalle 12:30 alle
  // 15:30». Senza la parola «turno»: deciso dal titolare (19 ottobre 2026).
  // Anche {persone} (il numero) ed {esperienza} (vuota se non scelta).
  bot_t_turno_unico: '{riassunto}: ti aspettiamo {data} alle {ora} ✨\n\nTi va bene? Rispondi SÌ e andiamo avanti.',
  // Il servizio chiesto è chiuso (o pieno) e dell'altro resta un turno solo:
  // sotto quel turno, la domanda.
  bot_t_unico_va_bene: 'Ti va bene? Scrivi SÌ per continuare.',
  // «No» all'unico turno del servizio scelto: altri giorni per quel servizio.
  bot_t_unico_no: 'Va bene 👍 Ecco altri giorni in cui c’è posto a {servizio}:\n',
  // …e in fondo, se quel giorno l'altro servizio ha posto, come chiederlo.
  bot_t_unico_no_altro: 'Se invece {data} ti va bene a {altro}, scrivimi «{altro}».',
  // Il cliente ha chiesto un servizio — «a pranzo» — che quel giorno non c'è,
  // o è pieno. Non è un «non ho capito»: si dice com'è, e si propone l'altro.
  bot_t_servizio_chiuso: 'Per {data} a {servizio} siamo chiusi, ma abbiamo disponibilità in questi orari:\n',
  bot_t_servizio_pieno: 'Per {data} a {servizio} non abbiamo più disponibilità, ma ci sono ancora questi orari:\n',
  // Il servizio chiesto c'è, ma l'esperienza scelta lì non vale.
  bot_t_servizio_esperienza: '{esperienza}: per {data} a {servizio} non è disponibile ({quando}), ma ci sono questi orari:\n',
  // L'orario scritto a metà («21», «alle 8»). Deciso dal titolare: se il bot
  // ne sceglie uno vicino lo DICE, sulla stessa risposta, invece di
  // aggiustare in silenzio; se non c'è, lo dice invece di «non ho capito».
  bot_t_ora_vicina: 'ℹ️ Alle {scritto} non abbiamo un turno: ho segnato le {ora}. Se preferisci un altro orario, scrivimelo.',
  bot_t_ora_niente: 'Alle {scritto} non abbiamo un turno. Questi sono quelli disponibili:\n',
  bot_t_ora_quale: 'Alle {scritto} abbiamo più di un turno: scrivimi l’orario preciso.\n',
  bot_t_ora_cambiata: '👍 Ho segnato le {ora}.',
  // Alla domanda dell'orario, un altro giorno con un orario che quel giorno c'è.
  bot_t_giorno_cambiato: '👍 Ho segnato {data} alle {ora}.',
  bot_t_ora_no: 'Scusami, non ho capito quale orario 🙏 Scrivimelo così, per esempio: 21:30\n',
  // Un orario che il locale fa davvero, ma pieno (o troppo vicino), non è una
  // risposta incomprensibile: è un no, e va detto per quello che è.
  bot_t_ora_piena: 'Mi dispiace, alle {ora} siamo già al completo.\n\nEcco gli orari ancora liberi:\n',
  bot_t_ora_tardi: 'Per le {ora} non è possibile.\n\nEcco gli orari ancora liberi:\n',
  bot_t_completo: 'Mi dispiace, per {data} non abbiamo più disponibilità.\n\nVuoi scegliere un altro giorno?\n\n',
  // ⚠️ Per quel numero di persone non c'è posto in NESSUN giorno (29 dicembre
  // 2026, dal titolare, con la schermata). Prima usciva `bot_t_completo` con
  // «i prossimi giorni» al posto della data: ma quella frase finisce con «Vuoi
  // scegliere un altro giorno?» (la sua, con «Ti propongo delle
  // alternative:») e sotto non arrivava NIENTE — non c'era nessun giorno da
  // proporre. Ha una frase SUA, `bot_t_tutto_pieno`, che dice per QUANTE
  // persone non c'è posto ({persone}), e basta.
  // ⚠️ Fino alla .5 finiva con «Ho passato la tua richiesta a una persona del
  // locale: ti risponde appena possibile», e il bot la passava davvero. Tolto
  // dal titolare (29 dicembre 2026, «non mi piace che dice…»): a locale pieno
  // non c'è niente che una persona possa aggiungere, e ogni «no» apriva una
  // richiesta in attesa per il personale. Vedi `nessunPosto`.
  // ⚠️ Per un giorno (versione .3) c'era anche `bot_t_pochi_posti`:
  // «abbiamo ancora alcuni posti… al massimo 2 persone, scrivimi per quante
  // prenoto». Tolta lo stesso giorno, dal titolare: a chi viene in tre non
  // ha senso proporre di venire in due. Si dice che per tre non c'è posto.
  bot_t_tutto_pieno: 'Per {data} non abbiamo disponibilità per {persone} persone 🙏',
  // La lista d'attesa, in quattro momenti: la proposta in coda a un «pieno»,
  // la conferma di essere in lista, l'avviso che un posto si è liberato, e le
  // due uscite (rinuncia, o posto ripreso da altri nel frattempo).
  // {quando} è «per sabato 12 settembre alle 20:00», o senza l'ora se la
  // richiesta era per tutta la giornata.
  bot_t_attesa_proposta: 'Se vuoi, ti scrivo io appena si libera un posto {quando}: rispondi SÌ e ti metto in lista d\'attesa.',
  bot_t_attesa_segnata: 'Perfetto, sei in lista d\'attesa {quando} per {persone} persone. 📝\n\nSe si libera un posto ti scrivo qui, e avrai {minuti} minuti per confermare.\n\nSe cambi idea scrivi CANCELLA.',
  bot_t_attesa_gia: 'Sei già in lista d\'attesa {quando}: appena si libera un posto ti scrivo io.',
  bot_t_attesa_libero: '🎉 Si è liberato un posto {quando} per {persone} persone!\n\nLo vuoi? Rispondi SÌ entro {minuti} minuti, altrimenti lo propongo a chi è in lista dopo di te.',
  bot_t_attesa_rinuncia: 'Va bene, ti ho tolto dalla lista d\'attesa. Se vuoi prenotare un altro giorno, dimmi per quante persone.',
  bot_t_attesa_ripieno: 'Mi dispiace, nel frattempo quel posto è stato preso. 😔\nResti in lista: ti riscrivo se si libera di nuovo.',
  bot_t_attesa_scaduta: 'Non ho ricevuto la tua risposta in tempo, così il posto {quando} è tornato libero per gli altri in lista. 😔\n\nResti in lista: se se ne libera un altro ti riscrivo qui.',
  bot_t_attesa_rimossa: 'Ti ho tolto dalla lista d\'attesa {quando}: non ti scriverò più se si libera un posto.\n\nSe ti serve un tavolo, scrivimi pure quando vuoi.',
  bot_t_attesa_tolta: 'Ti ho tolto dalla lista d\'attesa. Se vuoi prenotare, dimmi per quante persone.',
  bot_t_nome: 'A che nome segno il tavolo? Nome e cognome, per favore.',
  bot_t_note: 'Quasi fatto! C’è qualche allergia, intolleranza o richiesta particolare (un compleanno, un seggiolone…)?\n\nSe non c’è niente, scrivi NESSUNA.',
  bot_t_telefono: 'A quale numero possiamo richiamarti se serve?\n\nScrivi OK per usare questo, oppure scrivimi il numero giusto.',
  bot_t_telefono_no: 'Non ho capito il numero. \nScrivilo intero (esempio 3331234567)',
  bot_t_email: 'Ecco la tua prenotazione:\n\n📅 {data}\n🕘 {ora}\n👥 {quanti}\n🍽️ {esperienza}\n👤 {nome}\n📝 {note}\n\nPer confermarla mi basta la tua email: ti mando lì il riepilogo.\n(Se hai cambiato idea, scrivi NO.)',
  bot_t_daccordo: 'Va bene! 😊\n\nResto qui: se ti serve altro, scrivimi pure.',
  bot_t_email_no: 'Mi serve la tua email per confermare la prenotazione.\nScrivimela per intero, per esempio: nome@esempio.it\n\n(se hai cambiato idea, scrivi NO)',
  bot_t_riepilogo: 'Ecco la tua prenotazione:\n\n📅 {data}\n🕘 {ora}\n👥 {quanti}\n🍽️ {esperienza}\n👤 {nome}\n📝 {note}\n\nConfermi? Scrivi SÌ per confermare.',
  // Esce SOLO quando il nome l'abbiamo messo noi, riconoscendo il numero. A
  // chi il nome l'ha appena scritto questa riga non serve, ed è solo rumore.
  bot_t_bentornato: 'Che bello rivederti, {nome}! ✨\n\nPer quante persone?',
  bot_t_nome_altro: 'Per {nome}, come l\'altra volta?\n\nScrivi SÌ, oppure scrivimi il nome giusto.',
  bot_t_telefono_altro: 'A quale numero possiamo contattare {nome}, se serve?\n\nScrivi NO se preferisci che chiamiamo te.',
  bot_t_nome_nostro: '\n\n(Ho usato il nome dell\'ultima volta. Se prenoti per un\'altra persona, scrivimi il nome giusto.)',
  // ⚠️ Il bot NON dice di sì al posto del ristorante. «Si può avere una torta?»
  // seguito da «OK, grazie» è una promessa che il locale non ha fatto, e quel
  // cliente si presenta aspettandosi la torta.
  // ⚠️ Il nome della chiave è storico: vale per QUALUNQUE nota, non solo per le
  // domande. Non si rinomina perché chi l'ha già riscritta perderebbe il testo.
  // Scelto l'orario, prima della domanda dopo (25 novembre 2026). Vuota: niente.
  bot_t_ora_presa: 'Perfetto, alle {ora} 👍',
  // «Cena» davanti agli orari che sono già quelli della cena (25 novembre 2026).
  bot_t_ora_gia_servizio: 'Sì, a {servizio} 😊 Quale di questi orari preferisci?\n',
  // L'orario scritto nel primo messaggio, preso senza chiederlo (25 novembre 2026).
  bot_t_ora_gia_detta: 'C’è posto {data} alle {ora} ✨',
  // Ha risposto «sì» alla domanda delle allergie, senza dire quale (25 novembre 2026).
  bot_t_note_quale: 'Dimmi pure 😊 Cosa dobbiamo sapere?',
  bot_t_nota_domanda: 'Segnato 📝 La sala lo troverà sulla prenotazione. Se c’è qualcosa da confermare, ti scrive direttamente il ristorante.',
  bot_t_conferma: '✅ Fatto, {nome}: il tavolo è tuo!\n\nPer qualsiasi imprevisto scrivimi pure qui, anche per spostarlo o annullarlo.\n\nA presto da {locale} ✨',
  bot_t_rinuncia: 'Nessun problema, non ho prenotato niente 👍\n\nQuando vuoi, sono qui. Speriamo di vederti presto da {locale} ✨',
  bot_t_lasciato: 'Va bene, non ho toccato niente: la tua prenotazione resta com\'era. ✨',
  // «Arriviamo in ritardo», da chi ha un tavolo oggi. ⚠️ Non promette che il
  // tavolo aspetta: dice che l'avviso è arrivato in sala, che è vero.
  bot_t_ritardo: 'Grazie di averci avvisato 🙏\nL\'ho scritto sulla tua prenotazione di oggi alle {ora}: in sala lo vedono subito.\nSe cambia qualcos\'altro, scrivimi pure qui.',
  bot_t_ricominciamo: 'Se preferisci, scrivi OPERATORE e ti passo una persona del ristorante, oppure RICOMINCIA per ripartire da capo.',
  // Dal secondo «non ho capito» di fila: non la stessa domanda una terza
  // volta, ma «riscrivilo», con un esempio adatto alla domanda ({esempio}).
  bot_t_riscrivi: 'Scusami, non ho capito bene 🙏 Me lo riscrivi in un altro modo?\n{esempio}',
  bot_t_richiamo: 'Sei ancora lì? 🙂\n\nTi stavo chiedendo {cosa}: rispondi pure qui e finiamo in un attimo.\n\nSe preferisci ripartire da capo scrivi RICOMINCIA.',
  // La prenotazione lasciata a metà, ricordata a chi riscrive (vedi «gestisciLaLasciata»).
  bot_t_ripresa: 'Bentornato! 🙂\n\nEravamo rimasti alla prenotazione {prenotazione}.\n\nVuoi che la completiamo? Scrivi SÌ, oppure dimmi pure cosa ti serve.',
  bot_t_ripresa_si: 'Perfetto, riprendiamo da dove eravamo! 👍',
  bot_t_ripresa_no: 'Va bene, lascio stare quella prenotazione.',
  // Gli eventi: la prima scelta (a chi arriva, a chi torna, e la domanda secca)
  // e la risposta col collegamento.
  // Dal 25 novembre 2026 le voci le scrive il bot ({opzioni}): il tavolo, gli
  // eventi se accesi, e le feste finché se ne può prenotare una. I loro nomi
  // sono tre frasi qui sotto.
  bot_t_scelta_benvenuto: '{saluto} ✨\n\nSono {assistente} l\'assistente virtuale di {locale}\n\nCome posso aiutarti?\n\n{opzioni}\n\nScrivi {numeri}.',
  bot_t_scelta_bentornato: 'Che bello rivederti, {nome}! ✨\n\nCome posso aiutarti?\n\n{opzioni}\n\nScrivi {numeri}.',
  bot_t_scelta: 'Come posso aiutarti?\n\n{opzioni}\n\nScrivi {numeri}.',
  bot_t_scelta_tavolo: 'Prenotare un tavolo',
  bot_t_scelta_evento: 'Organizzare un evento',
  bot_t_scelta_feste: '🎄 Festeggia le feste con noi',
  // Chi sceglie le feste: solo le esperienze delle feste ancora prenotabili.
  bot_t_feste_elenco: 'Ecco cosa abbiamo preparato per le feste 🎄\n\n{esperienze}\n\nQuale ti piacerebbe prenotare? Scrivi il numero: {numeri}.',
  // Chi scrive un giorno di festa che ha UN solo menu, senza averlo scelto
  // (25 novembre 2026): glielo si fa vedere, col prezzo, prima di prenderlo.
  bot_t_festa_unica: 'Per {data} ({festa}) abbiamo un menu speciale 🎄\n\n{esperienza}\n\nTi va bene? Rispondi SÌ per prenotarlo, oppure scrivimi un altro giorno.',
  // A chi sceglie la voce delle feste con la card «Festività» accesa.
  // Sotto i menu delle feste, con la card «Festività» accesa (25 novembre
  // 2026, dal titolare: «il bot manda nella chat tipo scopri di più con il
  // link»). Vuota, niente riga.
  bot_t_feste_scopri: '👉 Scopri di più: {link}',
  // Un giorno di festa coi suoi menu, ma nessuno prenotabile (spenti, pieni,
  // tolti): in chat quel giorno non si prenota (25 novembre 2026).
  bot_t_festa_chiusa: 'Per {data} ({festa}) in chat non si prenota 🎄\n\nVuoi un altro giorno? Scrivimelo pure 😊',
  bot_t_feste_link: 'Che bello festeggiare con noi! 🎄\n\nTrovi i menu e tutte le proposte delle feste qui:\n👉 {link}\n\nSe vuoi prenotare subito, scrivimi il giorno che preferisci 😊',
  bot_t_eventi: 'Che bello! 🎉 Organizziamo eventi privati, cene aziendali, feste e ricorrenze.\n\nTrovi le proposte e il modulo di richiesta qui:\n👉 {link}\n\nSe vuoi anche prenotare un tavolo, scrivi PRENOTA.',
  // A chi prova a CHIAMARE il numero su WhatsApp (23 novembre 2026). Vuota, il
  // bot a chi chiama non scrive niente.
  bot_t_chiamata: 'Ciao! 👋 Ho visto che hai provato a chiamarci 📞\n\nSe non riusciamo a risponderti a voce, scrivimi qui: ti aiuto subito.\nPer prenotare un tavolo scrivi PRENOTA.',
  // In cima alla presentazione: la domanda la fa il primo messaggio (20 ottobre 2026).
  bot_t_ricominciato: 'Va bene, ricominciamo da capo! 🙂',
  // «Torna indietro»: in cima alla domanda di prima, riscritta com'era.
  bot_t_indietro: 'Va bene, torniamo indietro 🙂',
  bot_t_indietro_inizio: 'Siamo già alla prima domanda 🙂',
  bot_t_annulla_quale: 'Sei sicuro di voler cancellare la prenotazione?\n\n📅 {data}\n🕘 {ora}\n👥 {persone} persone\n\nScrivi SÌ per confermare',
  bot_t_modificata: 'Ciao {nome}, abbiamo aggiornato la tua prenotazione:\n\n📅 {data} \n🕘 {ora} \n👥 {persone}\n\nA presto!\n',
  bot_t_manuale: 'Ciao {nome}! \nTi confermiamo la prenotazione da {locale}:\n\n📅 {data} \n🕘 {ora}  \n👥 {persone}\n\nSe hai un imprevisto scrivi in questa chat.',
  bot_t_annullata: '✅ Prenotazione cancellata.\n\nGrazie per averci avvisato.\nSperiamo di poterti accogliere presto da {locale}. ✨',
  // {scelto}: il locale della prenotazione («RO bistrot»); {locale} firma.
  bot_t_annullata_locale: 'Ciao {nome}, \nti avvisiamo che la tua prenotazione da {scelto} di {data} alle {ora} è stata cancellata.\n\n{locale}',
  bot_t_annulla_niente: 'Non trovo prenotazioni a questo numero 🤔\n\nSe hai prenotato con un altro numero, o pensi ci sia un errore, scrivi OPERATORE e ti passo una persona del ristorante.',
  bot_t_sposta_quale: 'La tua prenotazione è:\n\n📅 {data}\n🕘 {ora}\n👥 {persone}\n\nChe giorno vuoi spostarla?\n',
  bot_t_sposta_conferma: 'Sposto la tua prenotazione a:\n\n📅 {data}\n🕘 {ora}\n👥 {persone}\n\nScrivi SÌ per confermare',
  bot_t_spostata: '✅ Spostata! \nTi aspettiamo {data} alle {ora}.\n\nSe hai un imprevisto scrivi in questa chat.',
  bot_t_sposta_pieno: 'Mi dispiace, per {data} alle {ora} non c\'è più posto.\n\n⚠️ La tua prenotazione di {vecchiaData} alle {vecchiaOra} resta com\'era: non ho toccato niente.',
  bot_t_gia_prenotate: '{saluto} {nome}!\nHai {quante} prenotazioni confermate:\n\n{elenco}\n\nCosa vuoi fare?\n\n• Per spostarne una a un altro giorno, scrivi CAMBIA.\n• Per annullarne una, scrivi CANCELLA.\n• Per prenotare un altro tavolo, scrivi NUOVA.',
  bot_t_quale_annulla: 'Quale prenotazione vuoi cancellare?\n\n{elenco}\n\nRispondi con il numero indicato.\n',
  bot_t_quale_sposta: 'Quale prenotazione vuoi cambiare?\n\n{elenco}\n\nRispondi con il numero indicato.\n',
  bot_t_gia_prenotato: '{saluto} {nome}! \nHai già una prenotazione confermata:\n\n📅 {data}\n🕘 {ora}\n👥 {persone} persone\n\nCosa vuoi fare?\n\n• Per spostarla a un altro giorno, scrivi CAMBIA.\n• Per annullarla, scrivi CANCELLA.\n• Per prenotare un altro tavolo, scrivi NUOVA.',
  bot_t_promemoria: 'Ciao {nome}! ✨\n\nTi ricordiamo la tua prenotazione: {data} alle {ora}, per {persone} persone.\n\nTi aspettiamo!\n{locale}',
  // L'oggetto dell'email di promemoria. Il TESTO è lo stesso di WhatsApp qui
  // sopra: è la stessa cosa da dire, e tenerla in due posti vorrebbe dire
  // cambiarne uno e dimenticare l'altro.
  bot_t_promemoria_oggetto: 'Promemoria: la tua prenotazione da {locale} — {data}',
  bot_t_recensione: 'Ciao {nome}! ✨\n\nGrazie per aver scelto {locale} e per aver condiviso con noi la tua esperienza.\n\nSe ti sei trovato bene, ci farebbe davvero piacere ricevere una recensione: il tuo parere è prezioso per noi. ❤️\n\n{link}\n\nSe non vuoi più ricevere messaggi come questo, scrivi STOP.\n\nSe invece c’è qualcosa che non è andato come avresti desiderato, scrivici direttamente qui. Saremo felici di ascoltarti.',
  bot_t_nonho_aperto: 'Non sono sicura di aver capito la tua richiesta. 😊\n\nTi metto subito in contatto con un operatore, che potrà aiutarti.',
  bot_t_nonho_chiuso: 'Non ho capito la tua richiesta. 😊\n\nHo passato il messaggio a un operatore, che ti risponderà alla riapertura del ristorante.\n\nA presto! ✨',
  // ⚠️ «Ti risponderà appena possibile» alle 20:30 di sabato è il momento in
  // cui è MENO vero: è esattamente quando nessuno può guardare il telefono.
  // Meglio dire come stanno le cose che promettere una fretta che non c'è.
  bot_t_operatore: 'Certamente! 😊\n\nHo passato la tua richiesta a una persona del locale.\nTi risponde appena si libera — in orario di servizio può volerci qualche minuto.\n\nA presto! ✨',
  // ⚠️ La stessa cosa, ma quando nessuno sta leggendo il telefono. «Ti
  // risponderà appena possibile» scritto alle tre di notte è una promessa che
  // il locale non può mantenere: chi la legge resta col telefono in mano ad
  // aspettare. Dire che il locale è chiuso e da che ora si risponde costa una
  // riga e toglie l'attesa a vuoto. Le due frasi per «non ho capito» erano già
  // sdoppiate così (bot_t_nonho_aperto / _chiuso): questa era rimasta indietro.
  // ⚠️ Un'ora batte un aggettivo: «{quando} dalle {apertura}» è verificabile,
  // «ci vorrà più tempo» no — e toglie certezza invece di darne. {quando} è
  // «oggi», «domani» o il nome del giorno: l'ora senza il giorno, la domenica
  // sera di un locale chiuso il lunedì, si legge come «domani» e sarebbe falso.
  bot_t_operatore_chiuso: 'Certamente! 😊\n\nIn questo momento il locale è chiuso, ma ho già passato la tua richiesta a una persona: ti risponde {quando}, dalle {apertura}.\n\nA presto! ✨',
  // ⚠️ E quando la persona ha finito. Prima il cliente non riceveva NIENTE:
  // stava parlando con Giulia e al messaggio dopo gli rispondeva di nuovo il
  // bot, senza che nessuno gli avesse detto che Giulia era andata via. Non
  // «ha abbandonato la conversazione», che suona come se l'avessero piantato
  // lì: la persona ha finito, e al cliente serve sapere come richiamarla.
  // ⚠️ NON «{nome} ti saluta»: in italiano si legge benissimo come «ti manda un
  // saluto», che è il contrario di quello che vuol dire. Qui serve una cosa
  // sola, detta senza equivoci: quella persona ha finito.
  bot_t_umano_finito: '✅ La conversazione con {nome} è conclusa — grazie di averci scritto!\n\nDa qui in avanti ti risponde di nuovo l’assistente virtuale: posso aiutarti con le prenotazioni.\nSe ti serve di nuovo una persona, scrivi OPERATORE.',
  bot_t_prefisso_umano: '👋 Sei in contatto con {nome} del team {locale}.',
  // Chi risponde dal telefono del locale (o dalla scheda Chat) non ha un
  // codice e non si presenta: lo fa il bot per lui, subito DOPO la sua prima
  // risposta. Senza nome, perché da quel telefono non si sa chi scrive.
  bot_t_ingresso_locale: '👋 Da qui ti risponde una persona di {locale}.',
  // Quando il bot viene riattivato dalla piattaforma («Riattiva il bot»,
  // «Sblocca»): la persona ha finito, e va detto — come su LIBERA.
  bot_t_uscita_locale: '✅ La persona ha finito — grazie di averci scritto!\n\nDa qui in avanti ti risponde di nuovo l\'assistente virtuale: posso aiutarti con le prenotazioni.\nSe ti serve di nuovo una persona, scrivi OPERATORE.',
  bot_t_troppe: 'Per aiutarti al meglio, ti passo a un operatore.\n\nTi risponderà appena possibile. ✨\n',
};

function leggi(db, chiave) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(chiave);
  if (r && r.value !== null && r.value !== undefined && r.value !== '') return r.value;
  // La stringa vuota salvata di proposito (es. un testo svuotato) resta vuota
  if (r && r.value === '') return '';
  return PREDEFINITI[chiave] !== undefined ? PREDEFINITI[chiave] : '';
}

function scrivi(db, chiave, valore) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(chiave, String(valore));
}

function config(db) {
  const c = {};
  for (const k of Object.keys(PREDEFINITI)) c[k] = leggi(db, k);
  // Una chat in inglese (vedi «L'inglese», qui sotto): le frasi inglesi al
  // posto di quelle italiane. Tutto il resto — orari, tavoli, regole — è lo
  // stesso.
  if (linguaInCorso === 'en') Object.assign(c, frasiInglesi(db, c));
  return c;
}

const num = (v, sePerso) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : sePerso;
};
const boolDi = (v) => String(v) === 'true' || v === true;

// ---------------------------------------------------------------------------
//  L'inglese
// ---------------------------------------------------------------------------
//  Dal titolare (29 dicembre 2026): «se un cliente scrive in inglese, il bot
//  gli risponde in automatico in inglese?». Non lo faceva: a «Hello, I would
//  like to book a table for 2 tomorrow at 8pm» rispondeva in italiano «Quale
//  giorno preferisci?», non capiva né «tomorrow» né «8pm», e al secondo «non
//  ho capito» girava la chat a una persona.
//
//  La scelta (sua): SOLO inglese, e SENZA un servizio di intelligenza
//  artificiale — niente abbonamenti, e i messaggi dei clienti non escono dal
//  computer del locale. Quindi tre pezzi, tutti qui:
//
//   1. RICONOSCERE la lingua (`linguaDelMessaggio`), dalle parole, e
//      ricordarla sulla riga della chat (`bot_conversazioni.lingua`): chi ha
//      cominciato in inglese resta in inglese anche quando scrive solo «2».
//   2. CAPIRE: il messaggio inglese viene riscritto in italiano
//      (`daInglese`) PRIMA di arrivare al motore, che resta uno solo. «for
//      two tomorrow at 8pm» diventa «per 2 domani alle 20:00». Non si
//      traduce il significato: si traducono le PAROLE che il motore già
//      riconosce in italiano, come dice il capitolo qui sotto.
//   3. RISPONDERE: mentre si elabora una chat in inglese (`conLingua`),
//      `config` consegna le frasi inglesi al posto di quelle italiane
//      (`FRASI_INGLESI`, o quelle riscritte dal locale: chiave + «_en»), e i
//      pezzi che il motore compone da sé — date, turni, «pranzo», «cena» —
//      escono in inglese (`dico`).
//
//  ⚠️ `linguaInCorso` è una variabile del modulo, non un parametro: le frasi
//  si leggono in più di cento punti, e passare la lingua a tutti voleva dire
//  toccarli tutti. Funziona perché il motore è SINCRONO: `conLingua` la mette,
//  esegue, e la toglie nel `finally` prima di restituire. Chi compone un
//  messaggio fuori da `conLingua` parla italiano, come sempre.
//
//  ⚠️ Nei passi a testo LIBERO (nome, telefono, email, note) non si traduce e
//  non si cambia lingua: «May» è un cognome, non maggio.
let linguaInCorso = 'it';
function conLingua(lingua, fn) {
  const prima = linguaInCorso;
  linguaInCorso = lingua === 'en' ? 'en' : 'it';
  try { return fn(); } finally { linguaInCorso = prima; }
}
// «pranzo» o «lunch», secondo la lingua della chat che si sta elaborando.
const dico = (italiano, inglese) => (linguaInCorso === 'en' ? inglese : italiano);

const GIORNI_INGLESI = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MESI_INGLESI = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

const PASSI_A_ELENCO = new Set(['esperienza', 'locale', 'scelta']);
const PASSI_A_TESTO_LIBERO = new Set(['nome', 'nome_nuovo', 'nome_altro', 'telefono', 'telefono_altro', 'email', 'note']);

// ── 1. Riconoscere ──
// ⚠️ Fuori dall'elenco, di proposito, le parole inglesi che un italiano scrive
// tutti i giorni: «ok», «no», «menu», «stop», «link», «email», «weekend»,
// «lunch» e «business» (il «business lunch» è nella carta di mezzo paese),
// «brunch», «may» (è anche un cognome).
// Due elenchi. Le FORTI sono parole che un italiano non scrive a un
// ristorante («tomorrow», «table», «please»): ne basta una. Le DEBOLI sono
// parolette che stanno anche nei nomi dei menu e dei locali («the», «and»,
// «new») o che da sole dicono poco («two», «first»): contano solo insieme a
// una forte, oppure in due e senza una parola italiana accanto.
const INGLESI_FORTI = new RegExp('\\b(' + [
  'hello', 'hi', 'hey', 'good (?:morning|afternoon|evening)', 'please', 'thanks', 'thank you', 'cheers',
  'table', 'book', 'booking', 'booked', 'reservation', 'reserve', 'people', 'persons', 'guests',
  'tomorrow', 'tonight', 'today', 'this evening', 'dinner', 'would like', "i'?d like", 'i want', 'we are', "we'?re", 'we will',
  'can i', 'could i', 'may i', 'do you', 'are you', 'is there', 'is it', 'available', 'availability',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'yes', 'yeah', 'yep', 'cancel', 'change', 'reschedule', 'opening hours', "o'?clock", 'noon',
  'my name', 'speak', 'english', 'operator', 'restart',
].join('|') + ')\\b|\\b\\d{1,2}(?:[:.]\\d{2})?\\s*[ap]\\.?m\\b', 'gi');
const INGLESI_DEBOLI = new RegExp('\\b(' + [
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'how', 'what', 'when', 'where', 'which', 'the', 'and', 'for', 'at', 'with', 'us', 'none', 'nothing',
  'late', 'sorry', 'first', 'second', 'third', 'new', 'back', 'hours', 'another', 'day', 'time',
].join('|') + ')\\b', 'gi');
const PAROLE_ITALIANE = new RegExp('\\b(' + [
  'ciao', 'buongiorno', 'buonasera', 'salve', 'grazie', 'vorrei', 'volevo', 'prenotare', 'prenotazione', 'prenota', 'tavolo',
  'persone', 'persona', 'domani', 'dopodomani', 'stasera', 'oggi', 'per favore', 'si', 'siamo', 'sono', 'cena', 'pranzo', 'sera',
  'lunedi', 'martedi', 'mercoledi', 'giovedi', 'venerdi', 'sabato', 'domenica',
  'gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre',
  'quando', 'avete', 'posto', 'annulla', 'annullare', 'cancella', 'cancellare', 'sposta', 'spostare', 'disdire', 'orari', 'alle', 'ore',
  'nessuna', 'niente', 'va bene', 'certo', 'perfetto', 'operatore', 'ricomincia', 'cambia', 'nuova', 'degustazione',
  'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove', 'dieci', 'per', 'con', 'il', 'la', 'un', 'una', 'che', 'non', 'mi', 'ci',
  'primo', 'secondo', 'terzo', 'ritardo', 'scusa', 'scusate', 'potete', 'posso', 'possiamo', 'indietro',
].join('|') + ')\\b', 'gi');
// 'en', 'it', oppure null: da queste parole non si capisce (un numero, un
// nome, «ok»), e la chat resta nella lingua in cui era.
function linguaDelMessaggio(testo) {
  const t = String(testo || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const diverse = (re) => new Set((t.match(re) || []).map((x) => x.replace(/\s+/g, ' '))).size;
  const forti = diverse(INGLESI_FORTI);
  const deboli = diverse(INGLESI_DEBOLI);
  const italiane = diverse(PAROLE_ITALIANE);
  if (forti && forti + deboli > italiane) return 'en';
  if (!forti && deboli >= 2 && !italiane) return 'en';
  if (italiane > forti + deboli) return 'it';
  return null;
}
function ingleseAcceso(db) {
  try { return String(leggi(db, 'bot_inglese')) === 'true'; } catch { return false; }
}
// La lingua RICORDATA di una chat, senza un messaggio da leggere: serve a
// quello che parte dal server (promemoria, avvisi, pagamenti). Non deve MAI
// far saltare chi la chiama: nel dubbio, italiano.
function linguaRicordata(db, chi) {
  try {
    if (!ingleseAcceso(db)) return 'it';
    // ⚠️ Di una prenotazione si passa la RIGA, non il numero: la conversazione
    // sta sotto l'indirizzo della chat (`chat_id`), che con gli «@lid» col
    // numero non ha niente a che fare. Il numero resta come ripiego.
    const chiavi = (chi && typeof chi === 'object') ? [chi.chat_id, chi.telefono] : [chi];
    const cerca = db.prepare('SELECT lingua FROM bot_conversazioni WHERE telefono = ?');
    for (const k of chiavi) {
      const chiave = String(k || '');
      if (!chiave) continue;
      let r = cerca.get(chiave);
      // Le prenotazioni fatte a mano portano il numero nudo, la chat no.
      if (!r && /^\d{6,}$/.test(chiave)) r = cerca.get(`${chiave}@c.us`);
      if (r) return r.lingua === 'en' ? 'en' : 'it';
    }
    return 'it';
  } catch { return 'it'; }
}
// Esegue `fa` nella lingua di quella chat, passandole le impostazioni con le
// frasi di quella lingua. Per chi scrive in italiano è `fa(cfg)` e basta.
// ⚠️ `fa` dev'essere SINCRONA: la lingua vale finché `fa` non restituisce, e
// dopo un `await` sarebbe già tornata quella di prima.
function nellaLinguaDi(db, telefono, cfg, fa) {
  if (linguaRicordata(db, telefono) !== 'en') return fa(cfg);
  return conLingua('en', () => fa({ ...cfg, ...frasiInglesi(db, cfg) }));
}
// «Il resto si salda al ristorante», nella lingua in corso.
const restoDetto = (quanto) => dico(`Il resto — ${quanto} — si salda al ristorante.\n`, `The balance — ${quanto} — is paid at the restaurant.\n`);

// La lingua della chat: quella ricordata, corretta da quello che ha appena
// scritto, e ricordata a sua volta per i messaggi dopo.
function linguaDellaChat(db, telefono, testo = null, passo = 'inizio') {
  let lingua = linguaRicordata(db, telefono);
  // Spento dal locale: anche la lingua RICORDATA non vale più.
  if (!ingleseAcceso(db)) return 'it';
  // ⚠️ Dove si sceglie da un elenco (un'esperienza, un locale) la lingua non
  // si cambia: chi risponde «Sunday brunch» sta scrivendo il nome di un menu.
  if (testo === null || PASSI_A_TESTO_LIBERO.has(passo) || PASSI_A_ELENCO.has(passo)) return lingua;
  const scritta = linguaDelMessaggio(testo);
  if (scritta && scritta !== lingua) {
    lingua = scritta;
    try { db.prepare('UPDATE bot_conversazioni SET lingua = ? WHERE telefono = ?').run(lingua === 'en' ? 'en' : null, telefono); } catch { /* resta in italiano */ }
  }
  return lingua;
}

// ── 2. Capire ──
const NUMERI_INGLESI = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const GIORNI_DA_INGLESE = {
  monday: 'lunedì', tuesday: 'martedì', wednesday: 'mercoledì', thursday: 'giovedì', friday: 'venerdì', saturday: 'sabato', sunday: 'domenica',
  mon: 'lunedì', tue: 'martedì', tues: 'martedì', wed: 'mercoledì', thu: 'giovedì', thur: 'giovedì', thurs: 'giovedì', fri: 'venerdì', sat: 'sabato', sun: 'domenica',
};
const MESI_DA_INGLESE = {
  january: 'gennaio', february: 'febbraio', march: 'marzo', april: 'aprile', may: 'maggio', june: 'giugno',
  july: 'luglio', august: 'agosto', september: 'settembre', october: 'ottobre', november: 'novembre', december: 'dicembre',
  jan: 'gennaio', feb: 'febbraio', mar: 'marzo', apr: 'aprile', jun: 'giugno', jul: 'luglio', aug: 'agosto',
  sep: 'settembre', sept: 'settembre', oct: 'ottobre', nov: 'novembre', dec: 'dicembre',
};
// Il messaggio che è TUTTO una risposta o un comando: vale in ogni passo,
// anche in quelli a testo libero («none» alle allergie, «restart» al nome).
const INTERI_DA_INGLESE = [
  [/^(yes|yeah|yep|yup|yes please|sure|of course|absolutely|correct|right|that'?s right|that is correct|confirm|confirmed|i confirm|perfect|great|sounds good|that'?s fine|fine|that works|works for me)$/, 'sì'],
  [/^(no|nope|nah|no thanks|no thank you)$/, 'no'],
  [/^(none|nothing|no allergies|no requests|nope none|no nothing|nothing thanks|none thanks)$/, 'nessuna'],
  [/^(ok|okay|k|alright|all right)$/, 'ok'],
  [/^(operator|human|agent|staff|a person|person|real person|speak to (a |some)?(person|human|one|body)|talk to (a |some)?(person|human|one|body))$/, 'OPERATORE'],
  [/^(restart|start over|start again|reset)$/, 'RICOMINCIA'],
  [/^(cancel|cancel it|cancel booking|cancel reservation)$/, 'CANCELLA'],
  [/^(change|change it|modify|move|move it|reschedule)$/, 'CAMBIA'],
  [/^(new|new booking|new reservation|another table|another booking|another one)$/, 'NUOVA'],
  [/^(tasting|tasting menu)$/, 'DEGUSTAZIONE'],
  [/^(book|book a table|booking)$/, 'PRENOTA'],
  [/^(hours|opening hours|opening times)$/, 'ORARI'],
  [/^(back|go back)$/, 'torna indietro'],
  [/^(thanks|thank you|thanks a lot|thank you very much|many thanks|cheers|thx|ty)$/, 'grazie'],
  [/^(hello|hi|hey|hi there|hello there)$/, 'ciao'],
  [/^(good morning|good afternoon)$/, 'buongiorno'],
  [/^(good evening)$/, 'buonasera'],
  [/^(lunch|for lunch|at lunch)$/, 'pranzo'],
  [/^(dinner|for dinner|at dinner)$/, 'cena'],
  [/^(one|just one|just me|only me)$/, '1'],
];
// ⚠️ «Book», «Fine», «Person» sono anche cognomi: nei passi a testo libero
// (il nome, le note) valgono solo queste poche risposte secche, che un nome
// non possono essere.
const INTERI_A_TESTO_LIBERO = [
  [/^(yes|yeah|yep|yes please)$/, 'sì'],
  [/^(no|nope|no thanks|no thank you)$/, 'no'],
  [/^(none|nothing|no allergies|no requests|nothing thanks|none thanks)$/, 'nessuna'],
  [/^(ok|okay)$/, 'ok'],
  [/^(operator)$/, 'OPERATORE'],
  [/^(restart|start over|start again)$/, 'RICOMINCIA'],
  [/^(cancel|cancel it)$/, 'CANCELLA'],
  [/^(back|go back)$/, 'torna indietro'],
];
const inDue = (n) => String(n).padStart(2, '0');
function daInglese(testo, passo = 'inizio') {
  const pulito = String(testo || '').toLowerCase().replace(/[’`]/g, "'").replace(/[!?.,;]+$/g, '').replace(/\s+/g, ' ').trim();
  const libero = PASSI_A_TESTO_LIBERO.has(passo);
  for (const [re, italiano] of (libero ? INTERI_A_TESTO_LIBERO : INTERI_DA_INGLESE)) if (re.test(pulito)) return italiano;
  if (libero) return testo;
  let t = ` ${String(testo || '').toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, ' ')} `;
  const cambia = (re, con) => { t = t.replace(re, con); };

  // Chi vuole una persona: tutto il resto della frase non serve.
  if (/\b(operator|speak (to|with)|talk (to|with)|real person|a human|someone from|call me)\b/.test(t)) return 'OPERATORE';

  // Chi avvisa che tarda: «we'll be 15 minutes late». Prima di tutto il
  // resto, perché quel 15 non sono né persone né un orario.
  if (/\b(late|delayed|delay)\b/.test(t) && !/\b(too late|later|is it late|late (lunch|dinner|table|booking|reservation|seating))\b/.test(t)) {
    const minuti = t.match(/\b(\d{1,3}) ?(?:min|mins|minutes|minute)\b/);
    return minuti ? `siamo in ritardo di ${minuti[1]} minuti` : 'siamo in ritardo';
  }

  // I numeri a parole, PRIMA degli orari: «around nine» è un'ora.
  for (const [parola, n] of Object.entries(NUMERI_INGLESI)) cambia(new RegExp(`\\b${parola}\\b`, 'g'), `${n}`);

  // Gli orari: «8pm», «8:30 p.m.», «noon», «half past 8», «8 o'clock».
  cambia(/\b(?:at |by |around |about )?(\d{1,2})(?:[:.](\d{2}))?\s*(a|p)\.?m\b\.?/g, (_, h, m, ap) => {
    let ore = Number(h) % 12; if (ap === 'p') ore += 12;
    return ` alle ${inDue(ore)}:${m || '00'} `;
  });
  cambia(/\b(?:at |by |around )?(noon|midday)\b/g, ' alle 12:00 ');
  cambia(/\b(?:at )?half past (\d{1,2})\b/g, ' alle $1:30 ');
  cambia(/\b(?:at |around |about )?(\d{1,2}) ?o'? ?clock\b/g, ' alle $1 ');
  cambia(/\b(?:at|around|about) (\d{1,2})(?:[:.](\d{2}))?\b/g, (_, h, m) => ` alle ${h}${m ? `:${m}` : ''} `);

  // Le date: «January 1st», «the 3rd of January», «next Friday».
  cambia(/\b(\d{1,2})(?:st|nd|rd|th)\b/g, '$1');
  const mesi = Object.keys(MESI_DA_INGLESE).join('|');
  cambia(new RegExp(`\\b(${mesi})\\.? (?:the )?(\\d{1,2})\\b`, 'g'), (_, m, g) => ` ${g} ${MESI_DA_INGLESE[m]} `);
  cambia(new RegExp(`\\b(?:the )?(\\d{1,2}) (?:of )?(${mesi})\\b\\.?`, 'g'), (_, g, m) => ` ${g} ${MESI_DA_INGLESE[m]} `);
  cambia(/\bon (?:the )?(\d{1,2})\b(?! ?[:.]\d)/g, ' il giorno $1 ');
  cambia(/\bthe day after tomorrow\b|\bday after tomorrow\b/g, ' dopodomani ');
  cambia(/\btomorrow (?:evening|night)\b/g, ' domani sera ');
  cambia(/\btomorrow\b/g, ' domani ');
  cambia(/\b(tonight|this evening|this night)\b/g, ' stasera ');
  cambia(/\btoday\b/g, ' oggi ');
  const giorni = Object.keys(GIORNI_DA_INGLESE).join('|');
  cambia(new RegExp(`\\bnext (${giorni})\\b`, 'g'), (_, g) => ` ${GIORNI_DA_INGLESE[g]} prossimo `);
  cambia(new RegExp(`\\b(?:on |this |for )?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\\b`, 'g'), (_, g) => ` ${GIORNI_DA_INGLESE[g]} `);
  cambia(new RegExp(`\\b(?:on|this|next) (mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\\b`, 'g'), (_, g) => ` ${GIORNI_DA_INGLESE[g]} `);
  cambia(/\b(another|a different|some other|other) (day|date)\b/g, ' un altro giorno ');
  cambia(/\b(another|a different|some other|other) (time|hour|slot)\b/g, ' un altro orario ');
  cambia(/\b(for |at )?(lunch ?time|lunch)\b/g, ' a pranzo ');
  cambia(/\b(for |at )?dinner\b/g, ' a cena ');
  cambia(/\b(in the )?evening\b/g, ' sera ');

  // I turni: «the first one», «second seating».
  cambia(/\b(?:the )?first(?: one| seating| sitting| slot| turn| option)?\b/g, ' il primo ');
  cambia(/\b(?:the )?second(?: one| seating| sitting| slot| turn| option)?\b/g, ' il secondo ');
  cambia(/\b(?:the )?third(?: one| seating| sitting| slot| turn| option)?\b/g, ' il terzo ');

  // Le persone.
  cambia(/\b(just me|only me|by myself|myself|on my own|alone|table for one|for one|one person|just one)\b/g, ' 1 persona ');
  cambia(/\b(me and my \w+|my \w+ and (?:i|me)|the two of us|two of us|a couple|just us two|us two)\b/g, ' siamo in 2 ');
  cambia(/\b(\d{1,2}) +of us\b/g, ' siamo in $1 ');
  cambia(/\b(?:a )?table for +(\d{1,2})(?: (?:people|persons|guests|pax))?\b/g, ' un tavolo per $1 persone ');
  cambia(/\b(?:we are|we're|we will be|we'll be|there are|there will be|there'll be|a party of|party of|a group of|group of) +(\d{1,2})\b/g, ' siamo in $1 ');
  cambia(/\b(people|persons|guests|adults|pax|ppl|covers)\b/g, ' persone ');
  cambia(/\b(person|guest)\b/g, ' persona ');

  // Cosa vuole fare. Prima «cancel» e «change»: «cancel my booking» ha dentro «booking».
  if (/\b(cancel\w*|can'?t make it|cannot make it|won'?t make it|can no longer|no longer able|not able to come|can'?t come)\b/.test(t)) {
    cambia(/\b(cancel\w*|can'?t make it|cannot make it|won'?t make it|can no longer \w+|no longer able to \w+|not able to come|can'?t come)\b/g, ' devo cancellare la prenotazione ');
    cambia(/\b(my|the|our|a) (booking|reservation|table)\b/g, ' ');
  } else if (/\b(change|modify|move|reschedule|postpone|amend|switch)\b/.test(t)) {
    cambia(/\b(change|modify|move|reschedule|postpone|amend|switch)\b/g, ' vorrei spostare la prenotazione ');
    cambia(/\bto\b/g, ' a ');
    cambia(/\b(my|the|our|a) (booking|reservation|table|time|date|day)\b/g, ' ');
  } else {
    cambia(/\b(make a reservation|make a booking|book a table|reserve a table|a reservation|a booking|book|reserve|booking|reservation)\b/g, ' prenotare ');
  }
  cambia(/\b(opening hours|opening times|what time do you (open|close)|when are you open|when do you (open|close))\b/g, ' orari ');
  cambia(/\bare you open\b/g, ' siete aperti ');

  // La colla.
  cambia(/\b(i would like to|i'd like to|i would like|i'd like|i want to|i want|we would like to|we'd like to|we would like|we'd like|we want to|can i|could i|may i|can we|could we|is it possible to|i need to|i need|we need to|we need)\b/g, ' vorrei ');
  cambia(/\b(do you have|have you got|is there|are there)\b/g, ' avete ');
  cambia(/\b(good evening)\b/g, ' buonasera ');
  cambia(/\b(good morning|good afternoon)\b/g, ' buongiorno ');
  cambia(/\b(hello|hi|hey)\b/g, ' ciao ');
  cambia(/\b(thanks|thank you)\b/g, ' grazie ');
  cambia(/\b(yes|yeah|yep)\b/g, ' sì ');
  cambia(/\btable\b/g, ' tavolo ');
  cambia(/\bfor\b/g, ' per ');
  cambia(/\b(please|the|a|an|on|at|us|some|any|there)\b/g, ' ');
  cambia(/\band\b/g, ' e ');
  return t.replace(/\s+/g, ' ').replace(/\b(vorrei)( vorrei)+\b/g, '$1').replace(/\b1 persone\b/g, '1 persona').trim() || testo;
}

// I pezzi che il motore compone da sé.
const quantiDetti = (n) => (Number(n) === 1 ? dico('1 persona', '1 person') : `${n} ${dico('persone', 'people')}`);
const ordinaleInglese = (n) => `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' })[n] || 'th'}`;
// I valori che il motore passa alle frasi già in italiano («pranzo», « a cena»).
const VALORI_INGLESI = { pranzo: 'lunch', cena: 'dinner', ' a pranzo': ' for lunch', ' a cena': ' for dinner', 'A pranzo': 'For lunch', 'A cena': 'For dinner' };
function valoriInLingua(extra) {
  if (linguaInCorso !== 'en' || !extra) return extra || {};
  const o = { ...extra };
  for (const k of ['servizio', 'altro', 'data']) if (typeof o[k] === 'string' && VALORI_INGLESI[o[k]]) o[k] = VALORI_INGLESI[o[k]];
  return o;
}

// ── 3. Rispondere ──
// Le frasi di fabbrica in inglese: STESSE chiavi e STESSI segnaposto di
// `PREDEFINITI` (una prova lo controlla frase per frase). Il locale le
// riscrive da «Frasi e domande», scegliendo «English» in cima: la sua copia
// sta in `settings` con la chiave più «_en». Le frasi delle email (`posta_*`)
// e quelle per il personale non ci sono: restano in italiano.
const FRASI_INGLESI = {
  bot_t_benvenuto: '{saluto} and welcome ✨\nI\'m {assistente} the virtual assistant of {locale}: let\'s book your table in a moment.\n\nFor how many people?',
  bot_t_bentornato: 'So nice to see you again, {nome}! ✨\n\nFor how many people?',
  bot_t_quante: 'For how many people?',
  bot_t_persone_no: 'Sorry, I didn\'t catch how many people 🙏 Just send me the number, for example: 4',
  bot_t_scelta_benvenuto: '{saluto} ✨\n\nI\'m {assistente} the virtual assistant of {locale}\n\nHow can I help you?\n\n{opzioni}\n\nReply with {numeri}.',
  bot_t_scelta_bentornato: 'So nice to see you again, {nome}! ✨\n\nHow can I help you?\n\n{opzioni}\n\nReply with {numeri}.',
  bot_t_scelta_tavolo: 'Book a table',
  bot_t_scelta_evento: 'Plan an event',
  bot_t_scelta_feste: '🎄 Celebrate the holidays with us',
  bot_t_feste_elenco: 'Here is what we have prepared for the holidays 🎄\n\n{esperienze}\n\nWhich one would you like to book? Reply with the number: {numeri}.',
  bot_t_festa_chiusa: 'For {data} ({festa}) bookings can\'t be made in this chat 🎄\n\nWould you like another day? Just tell me 😊',
  bot_t_feste_scopri: '👉 Find out more: {link}',
  bot_t_feste_link: 'How lovely to celebrate with us! 🎄\n\nYou can find the menus and all our holiday offers here:\n👉 {link}\n\nIf you\'d like to book right away, tell me the day you prefer 😊',
  bot_t_festa_unica: 'For {data} ({festa}) we have a special menu 🎄\n\n{esperienza}\n\nIs that OK for you? Reply YES to book it, or tell me another day.',
  bot_t_scelta: 'How can I help you?\n\n{opzioni}\n\nReply with {numeri}.',
  bot_t_eventi: 'Wonderful! 🎉 We host private events, corporate dinners, parties and celebrations.\n\nYou can find our offers and the request form here:\n👉 {link}\n\nIf you\'d also like to book a table, write BOOK.',
  bot_t_chiamata: 'Hi! 👋 I saw you tried to call us 📞\n\nIf we can\'t answer by voice, write to me here: I\'ll help you right away.\nTo book a table write BOOK.',
  bot_t_benvenuto_locali: '{saluto} ✨\n\nI\'m {assistente} the virtual assistant of {locale}\nI\'ll take care of your booking.\n',
  bot_t_bentornato_locali: 'So nice to see you again, {nome}! ✨\n',
  bot_t_locali: 'Would you like to book for {nomi}?',
  bot_t_locale_no: 'I didn\'t understand where you\'d like to book.\n\n{scelte}',
  bot_t_locale_preso: 'Perfect, {scelto} 👍',
  bot_t_altro_locale_pieno: 'I\'m sorry: {scelto} is fully booked for {data}. 😔',
  bot_t_altro_locale_restano: 'I\'m sorry, {scelto} only has {posti} left: for how many people would you like to book?',
  bot_t_altro_locale_sposta: 'The booking for {scelto} is for {data}, and that day can\'t be changed.\n\nIf you can\'t come write CANCEL, or OPERATOR to talk to a person.',
  bot_t_gia_altro_locale: '{saluto} {nome}! \nYou already have a confirmed booking:\n\n🍝 {scelto}\n📅 {data}\n🕘 {ora}\n👥 {persone} people\n\nWhat would you like to do?\n\n• To cancel it, write CANCEL.\n• To make another booking, write NEW.',
  bot_t_annulla_altro_locale: 'Are you sure you want to cancel the booking?\n\n🍝 {scelto}\n📅 {data}\n🕘 {ora}\n👥 {persone} people\n\nWrite YES to confirm',
  bot_t_benvenuto_esperienze: '{saluto} and welcome ✨\nI\'m {assistente} the virtual assistant of {locale}: let\'s book your table in a moment.',
  bot_t_bentornato_esperienze: 'So nice to see you again, {nome}! ✨\n',
  bot_t_orari: 'We are open:\n{orari}',
  bot_t_orari_giorno: 'On {data} we are open:\n{orari}',
  bot_t_orari_giorno_chiuso: 'On {data} we are closed.',
  bot_t_esperienze: 'Here is what you can book with us:\n\n{esperienze}\n\nWhich one would you like? Reply with the number: {numeri}.',
  bot_t_esperienze_feste: '✨ For the holidays:',
  bot_t_esperienze_giorno: '{data}{servizio} you can choose:\n\n{esperienze}\n\nWhich one do you prefer? Reply with the number: {numeri}.',
  bot_t_esperienza_no: 'I didn\'t understand which one you prefer 🙏 Reply with the number: {numeri}.\n\n{esperienze}',
  bot_t_esperienza_al_tavolo: 'No problem, you can choose the menu directly at the table 😊',
  bot_t_esperienza_quale: 'We have more than one 🙂\n\n{esperienze}\n\nWhich one do you prefer? Reply with the number: {numeri}.',
  bot_t_esperienza_altra: 'No problem 🙂 Here is again what you can book:\n\n{esperienze}\n\nWhich one do you prefer? Reply with the number: {numeri}.',
  bot_t_esperienza_presa: 'Perfect, {esperienza} 👍',
  bot_t_esperienza_menu: '📖 If you\'d like to see it, write MENU.',
  bot_t_menu_esperienza: '📖 {esperienza}: here is the menu ✨\n👉 {link}',
  bot_t_esperienza_senza_menu: 'I don\'t have a menu to send you for “{esperienza}”: our staff will tell you about it at the table. 🙂',
  bot_t_menu_quale_esperienze: 'Which menu would you like to see? ✨\n\n{menu}\n\nSend me the name or the number.',
  bot_t_esperienza_chiusa: '{esperienza}: not available for {data} ({quando}).\n\nWould you like to choose another day?',
  bot_t_esperienza_finita: 'I have no other days to offer for {esperienza}.',
  bot_t_menu: 'Here is our menu 🍽️\n👉 {link}',
  bot_t_menu_prenota: 'If you\'d like to book, just tell me for how many people.',
  bot_t_menu_riprendi: 'Let\'s pick up where we left off: {cosa}?',
  bot_t_menu_degustazione: 'And this is our tasting menu ✨\n👉 {link}',
  bot_t_menu_nessuno: 'I can\'t send you the menus right now: please ask our staff, they\'ll be happy to tell you about them. 🙂',
  bot_t_menu_rimando: 'I sent it to you a little while ago 🙂 Shall I send it again? Write YES or NO.',
  bot_t_menu_invito: '📖 If you\'d like to take a look at the menu first, write MENU.',
  bot_t_menu_quale: 'We have two menus: which one would you like to see? ✨\nWrite MENU for the menu or TASTING for the tasting menu.',
  bot_t_giorno: 'Which day do you prefer? These still have availability:\n',
  bot_t_giorno_no: 'Sorry, I didn\'t understand the day 🙏 Choose one of these, or write it to me (for example “Saturday”):\n',
  bot_t_chiuso: 'Unfortunately {locale} is closed that day. \n\nWould you like to choose another day?',
  bot_t_troppo_lontano: '{data} is too far ahead: I\'ll have a member of our staff reply to you.',
  bot_t_servizio: 'For {data}, do you prefer lunch or dinner? 🍽️',
  bot_t_servizio_no: 'I didn\'t understand: for {data}, do you prefer lunch or dinner?',
  bot_t_ora_turno: 'For {data} we have availability in these seatings:\n\n{turni}\n\nWhich one do you prefer?',
  bot_t_ora_orari: 'For {data}{servizio} I have these times:\n\n{orari}\n\nWhich one do you prefer?',
  bot_t_ora: 'For {data} we have availability at the following times:\n',
  bot_t_turno_unico: '{riassunto}: we\'ll be expecting you on {data} at {ora} ✨\n\nIs that OK? Reply YES and we\'ll continue.',
  bot_t_unico_va_bene: 'Is that OK? Write YES to continue.',
  bot_t_unico_no: 'All right 👍 Here are other days with availability for {servizio}:\n',
  bot_t_unico_no_altro: 'If instead {data} works for you for {altro}, write “{altro}”.',
  bot_t_servizio_chiuso: 'For {data} we are closed for {servizio}, but we have availability at these times:\n',
  bot_t_servizio_esperienza: '{esperienza}: not available for {data} for {servizio} ({quando}), but there are these times:\n',
  bot_t_servizio_pieno: 'For {data} we are fully booked for {servizio}, but these times are still available:\n',
  bot_t_ora_vicina: 'ℹ️ We don\'t have a seating at {scritto}: I\'ve noted {ora}. If you prefer another time, just tell me.',
  bot_t_ora_niente: 'We don\'t have a seating at {scritto}. These are the available ones:\n',
  bot_t_ora_quale: 'We have more than one seating at {scritto}: please send me the exact time.\n',
  bot_t_ora_cambiata: '👍 I\'ve noted {ora}.',
  bot_t_giorno_cambiato: '👍 I\'ve noted {data} at {ora}.',
  bot_t_ora_no: 'Sorry, I didn\'t understand which time 🙏 Write it like this, for example: 21:30\n',
  bot_t_ora_piena: 'I\'m sorry, we are already fully booked at {ora}.\n\nHere are the times still available:\n',
  bot_t_ora_tardi: '{ora} is not possible.\n\nHere are the times still available:\n',
  bot_t_completo: 'I\'m sorry, we have no more availability for {data}.\n\nWould you like to choose another day?\n\n',
  bot_t_tutto_pieno: 'For {data} we have no availability for {persone} people 🙏',
  bot_t_attesa_proposta: 'If you like, I\'ll write to you as soon as a table becomes available {quando}: reply YES and I\'ll put you on the waiting list.',
  bot_t_attesa_segnata: 'Perfect, you\'re on the waiting list {quando} for {persone} people. 📝\n\nIf a table becomes available I\'ll write to you here, and you\'ll have {minuti} minutes to confirm.\n\nIf you change your mind write CANCEL.',
  bot_t_attesa_gia: 'You\'re already on the waiting list {quando}: as soon as a table becomes available I\'ll write to you.',
  bot_t_attesa_libero: '🎉 A table has become available {quando} for {persone} people!\n\nDo you want it? Reply YES within {minuti} minutes, otherwise I\'ll offer it to the next person on the list.',
  bot_t_attesa_rinuncia: 'All right, I\'ve removed you from the waiting list. If you\'d like to book another day, tell me for how many people.',
  bot_t_attesa_ripieno: 'I\'m sorry, in the meantime that table was taken. 😔\nYou\'re still on the list: I\'ll write again if one becomes available.',
  bot_t_attesa_scaduta: 'I didn\'t receive your reply in time, so the table {quando} went back to the others on the list. 😔\n\nYou\'re still on the list: if another one becomes available I\'ll write to you here.',
  bot_t_attesa_tolta: 'I\'ve removed you from the waiting list. If you\'d like to book, tell me for how many people.',
  bot_t_attesa_rimossa: 'I\'ve removed you from the waiting list {quando}: I won\'t write to you if a table becomes available.\n\nIf you need a table, write to me whenever you like.',
  bot_t_nome: 'What name shall I put the table under? First name and surname, please.',
  bot_t_telefono: 'Which number can we call you on if needed?\n\nWrite OK to use this one, or send me the right number.',
  bot_t_telefono_no: 'I didn\'t understand the number. \nPlease write it in full (for example 3331234567)',
  bot_t_note: 'Almost done! Any allergies, intolerances or special requests (a birthday, a high chair…)?\n\nIf there\'s nothing, write NONE.',
  bot_t_ora_presa: 'Perfect, at {ora} 👍',
  bot_t_ora_gia_servizio: 'Yes, for {servizio} 😊 Which of these times do you prefer?\n',
  bot_t_ora_gia_detta: 'There is availability on {data} at {ora} ✨',
  bot_t_note_quale: 'Go ahead 😊 What should we know?',
  bot_t_nota_domanda: 'Noted 📝 Our staff will find it on your booking. If anything needs confirming, the restaurant will write to you directly.',
  bot_t_riepilogo: 'Here is your booking:\n\n📅 {data}\n🕘 {ora}\n👥 {quanti}\n🍽️ {esperienza}\n👤 {nome}\n📝 {note}\n\nDo you confirm? Write YES to confirm.',
  bot_t_daccordo: 'All right! 😊\n\nI\'m here: if you need anything else, just write to me.',
  bot_t_email: 'Here is your booking:\n\n📅 {data}\n🕘 {ora}\n👥 {quanti}\n🍽️ {esperienza}\n👤 {nome}\n📝 {note}\n\nTo confirm it I just need your email: I\'ll send you the summary there.\n(If you\'ve changed your mind, write NO.)',
  bot_t_email_no: 'I need your email to confirm the booking.\nPlease write it in full, for example: name@example.com\n\n(if you\'ve changed your mind, write NO)',
  bot_t_nome_nostro: '\n\n(I used the name from last time. If you\'re booking for someone else, send me the right name.)',
  bot_t_nome_altro: 'For {nome}, like last time?\n\nWrite YES, or send me the right name.',
  bot_t_telefono_altro: 'Which number can we reach {nome} on, if needed?\n\nWrite NO if you prefer we call you.',
  bot_t_pagamento: 'Perfect {nome}, we\'re almost there ✨\n\n📅 {data}  🕘 {ora}  👥 {persone}\n\n💳 To pay now: {importo}\n{resto}\n⚠️ The table is NOT booked yet: it will be as soon as I receive the payment.\nI\'m holding your table until {scadenza}.\n\nAfter paying come back here: I\'ll send you the confirmation.\n\n👉 Pay here:\n{link}',
  bot_t_pagamento_lento: 'I\'ve received your request, {nome} ✨\n\n📅 {data}  🕘 {ora}  👥 {persone}\n\nI\'m preparing the payment link: I\'ll send it here as soon as it\'s ready.\nI\'m holding your table.',
  bot_t_pagata: '✅ Booking CONFIRMED, {nome}!\n\n📅 {data}  🕘 {ora}  👥 {persone}\n💳 Received {importo}\n\nWe look forward to seeing you! If something comes up write CANCEL.',
  bot_t_caparra: '✅ Booking confirmed, {nome}!\n\n📅 {data}  🕘 {ora}  👥 {persone}\n\nThe table is yours: there\'s nothing else you need to do.\nIf something comes up write CANCEL.\n\nIf you like, you can leave a deposit of {importo} right now.\n{resto}\n👉 Pay the deposit here:\n{link}',
  bot_t_pagamento_email: 'Perfect {nome}, we\'re almost there ✨\n\n📅 {data}  🕘 {ora}  👥 {persone}\n\n💳 To pay now: {importo}\n{resto}\n📧 I\'ve sent an email to {email} with the button to pay.\nIf you can\'t find it check your spam folder too, or write LINK and I\'ll send it here.\n\n⚠️ The table is NOT booked yet: it will be as soon as I receive the payment.\nI\'m holding your table until {scadenza}.\n\nAfter paying come back here: I\'ll send you the confirmation.',
  bot_t_caparra_email: '✅ Booking confirmed, {nome}!\n\n📅 {data}  🕘 {ora}  👥 {persone}\n\nThe table is yours: there\'s nothing else you need to do.\nIf something comes up write CANCEL.\n\nIf you like, you can leave a deposit of {importo} right now.\n{resto}\n📧 I\'ve sent an email to {email} with the button to pay it.\nIf you can\'t find it check your spam folder too, or write LINK and I\'ll send it here.',
  bot_t_caparra_ricevuta: '💳 We\'ve received your deposit of {importo}, {nome}. Thank you!\n\n📅 {data}  🕘 {ora}  👥 {persone}\n{resto}\nWe look forward to seeing you!',
  bot_t_pagamento_scaduto: '⏰ The time to pay has expired and I\'ve released the table.\n\nYou have not been charged.\nIf you\'d still like to come write NEW and we\'ll start again.',
  bot_t_consenso_domanda: '📬 One last thing, {nome}: would you like to receive news from {locale} by email now and then — events, holiday menus, offers?\n\nReply YES or NO.',
  bot_t_consenso_si: 'Thank you! ✨ We\'ll write to {email} only when there\'s something nice to share.\nIf one day you no longer want our news, write NO NEWSLETTER.',
  bot_t_consenso_no: 'That\'s perfectly fine 👍 We won\'t send you promotional emails.',
  bot_t_newsletter_no: 'Done ✅ You won\'t receive our news any more, neither by email nor on WhatsApp.\nBookings work as usual.',
  bot_t_conferma: '✅ Done, {nome}: the table is yours!\n\nIf anything comes up just write to me here, also to move or cancel it.\n\nSee you soon at {locale} ✨',
  bot_t_rinuncia: 'No problem, I haven\'t booked anything 👍\n\nI\'m here whenever you like. We hope to see you soon at {locale} ✨',
  bot_t_ritardo: 'Thank you for letting us know 🙏\nI\'ve written it on your booking for today at {ora}: our staff will see it right away.\nIf anything else changes, just write to me here.',
  bot_t_lasciato: 'All right, I haven\'t changed anything: your booking stays as it was. ✨',
  bot_t_ricominciamo: 'If you prefer, write OPERATOR and I\'ll pass you to a member of our staff, or RESTART to start again.',
  bot_t_riscrivi: 'Sorry, I didn\'t quite understand 🙏 Could you write it another way?\n{esempio}',
  bot_t_ricominciato: 'All right, let\'s start again! 🙂',
  bot_t_indietro: 'All right, let\'s go back 🙂',
  bot_t_indietro_inizio: 'We\'re already at the first question 🙂',
  bot_t_richiamo: 'Are you still there? 🙂\n\nI was asking you {cosa}: just reply here and we\'ll finish in a moment.\n\nIf you prefer to start again write RESTART.',
  bot_t_ripresa: 'Welcome back! 🙂\n\nWe had stopped at the booking {prenotazione}.\n\nShall we complete it? Write YES, or tell me what you need.',
  bot_t_ripresa_si: 'Perfect, let\'s pick up where we left off! 👍',
  bot_t_ripresa_no: 'All right, I\'ll leave that booking.',
  bot_t_gia_prenotato: '{saluto} {nome}! \nYou already have a confirmed booking:\n\n📅 {data}\n🕘 {ora}\n👥 {persone} people\n\nWhat would you like to do?\n\n• To move it to another day, write CHANGE.\n• To cancel it, write CANCEL.\n• To book another table, write NEW.',
  bot_t_gia_prenotate: '{saluto} {nome}!\nYou have {quante} confirmed bookings:\n\n{elenco}\n\nWhat would you like to do?\n\n• To move one to another day, write CHANGE.\n• To cancel one, write CANCEL.\n• To book another table, write NEW.',
  bot_t_annulla_quale: 'Are you sure you want to cancel the booking?\n\n📅 {data}\n🕘 {ora}\n👥 {persone} people\n\nWrite YES to confirm',
  bot_t_annullata: '✅ Booking cancelled.\n\nThank you for letting us know.\nWe hope to welcome you soon at {locale}. ✨',
  bot_t_annulla_niente: 'I can\'t find any bookings under this number 🤔\n\nIf you booked with another number, or think there\'s a mistake, write OPERATOR and I\'ll pass you to a member of our staff.',
  bot_t_quale_annulla: 'Which booking would you like to cancel?\n\n{elenco}\n\nReply with the number shown.\n',
  bot_t_quale_sposta: 'Which booking would you like to change?\n\n{elenco}\n\nReply with the number shown.\n',
  bot_t_sposta_quale: 'Your booking is:\n\n📅 {data}\n🕘 {ora}\n👥 {persone}\n\nWhich day would you like to move it to?\n',
  bot_t_sposta_conferma: 'I\'ll move your booking to:\n\n📅 {data}\n🕘 {ora}\n👥 {persone}\n\nWrite YES to confirm',
  bot_t_spostata: '✅ Moved! \nWe\'ll be expecting you on {data} at {ora}.\n\nIf something comes up write in this chat.',
  bot_t_sposta_pieno: 'I\'m sorry, there\'s no longer availability for {data} at {ora}.\n\n⚠️ Your booking for {vecchiaData} at {vecchiaOra} stays as it was: I haven\'t changed anything.',
  bot_t_annullata_locale: 'Hi {nome}, \nwe\'re writing to let you know that your booking at {scelto} for {data} at {ora} has been cancelled.\n\n{locale}',
  bot_t_manuale: 'Hi {nome}! \nWe confirm your booking at {locale}:\n\n📅 {data} \n🕘 {ora}  \n👥 {persone}\n\nIf something comes up write in this chat.',
  bot_t_modificata: 'Hi {nome}, we\'ve updated your booking:\n\n📅 {data} \n🕘 {ora} \n👥 {persone}\n\nSee you soon!\n',
  bot_t_promemoria: 'Hi {nome}! ✨\n\nA reminder of your booking: {data} at {ora}, for {persone} people.\n\nWe look forward to seeing you!\n{locale}',
  bot_t_recensione: 'Hi {nome}! ✨\n\nThank you for choosing {locale} and for sharing your experience with us.\n\nIf you enjoyed it, we\'d really appreciate a review: your opinion is precious to us. ❤️\n\n{link}\n\nIf you no longer want to receive messages like this, write STOP.\n\nIf instead something didn\'t go as you had hoped, write to us directly here. We\'ll be glad to listen.',
  bot_t_operatore: 'Of course! 😊\n\nI\'ve passed your request to a member of our staff.\nThey\'ll reply as soon as they\'re free — during service it may take a few minutes.\n\nSee you soon! ✨',
  bot_t_operatore_chiuso: 'Of course! 😊\n\nThe restaurant is closed right now, but I\'ve already passed your request to a member of our staff: they\'ll reply {quando}, from {apertura}.\n\nSee you soon! ✨',
  bot_t_prefisso_umano: '👋 You\'re now talking to {nome} from the {locale} team.',
  bot_t_ingresso_locale: '👋 From here a member of the {locale} staff will reply.',
  bot_t_umano_finito: '✅ The conversation with {nome} has ended — thank you for writing to us!\n\nFrom now on the virtual assistant replies again: I can help you with bookings.\nIf you need a person again, write OPERATOR.',
  bot_t_uscita_locale: '✅ Our staff member has finished — thank you for writing to us!\n\nFrom now on the virtual assistant replies again: I can help you with bookings.\nIf you need a person again, write OPERATOR.',
  bot_t_nonho_aperto: 'I\'m not sure I understood your request. 😊\n\nI\'m putting you in touch with a member of our staff, who will be able to help you.',
  bot_t_nonho_chiuso: 'I didn\'t understand your request. 😊\n\nI\'ve passed your message to a member of our staff, who will reply when the restaurant reopens.\n\nSee you soon! ✨',
  bot_t_troppe: 'To help you best, I\'m passing you to a member of our staff.\n\nThey\'ll reply as soon as possible. ✨\n',
};
// Le frasi inglesi IN USO: quelle di fabbrica, con sopra quelle riscritte dal
// locale. Una sola lettura, e solo per le chat in inglese.
//
// ⚠️ Una frase che il locale ha SVUOTATO in italiano (per non farla dire: un
// invito, un avviso) resta vuota anche in inglese, finché non ne scrive una
// inglese: sennò quello che ha tolto ricomparirebbe ai clienti stranieri.
function frasiInglesi(db, italiane = null) {
  let sue = new Map();
  try {
    sue = new Map(db.prepare("SELECT key, value FROM settings WHERE key LIKE 'bot|_t|_%|_en' ESCAPE '|'").all().map((r) => [r.key, r.value]));
  } catch { /* nessuna riscritta */ }
  const f = {};
  for (const [chiave, fabbrica] of Object.entries(FRASI_INGLESI)) {
    const sua = sue.get(`${chiave}_en`);
    if (sua !== undefined && sua !== null) f[chiave] = sua;
    else f[chiave] = (italiane && italiane[chiave] === '') ? '' : fabbrica;
  }
  return f;
}

// ---------------------------------------------------------------------------
//  Capire il testo del cliente
// ---------------------------------------------------------------------------
//  Qui si riconoscono PAROLE, non significati. È il progetto, non un limite da
//  correggere: quando non si riconosce niente si passa a una persona, e va
//  benissimo così.

function normalizza(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')   // via gli accenti, come normalizzaNome() nel server
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

// «una» NON sta in questo elenco, e non è una dimenticanza: «una comitiva»,
// «una tavolata», «siamo una famiglia» diventerebbero tutti «1 persona», cioè
// esattamente l'errore peggiore — il bot che indovina il numero sbagliato. Chi
// è davvero solo scrive «uno» oppure «una persona», gestita qui sotto a parte.
const NUMERI_A_PAROLE = {
  uno: 1, due: 2, tre: 3, quattro: 4, cinque: 5, sei: 6,
  sette: 7, otto: 8, nove: 9, dieci: 10, undici: 11, dodici: 12,
};

// Quante persone. Accetta «4», «siamo 4», «quattro», «4 persone».
// NON accetta «io, mia moglie e i suoceri»: lì restituisce null e passa a una
// persona, che è meglio di prenotare per il numero sbagliato.
function interpretaPersone(testo, adesso = new Date()) {
  // ⚠️ «No, business lunch da 45 euro» diventava «per 45 persone preferisco
  // farti parlare con il locale» (19 ottobre 2026). Un prezzo non è un
  // numero di persone: «45 euro», «45€», «€45», «45,50 €» si tolgono prima.
  const senzaOre = normalizza(testo).replace(/€\s*\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s*(?:€|euro\b|eur\b)/g, ' ')
    // ⚠️ Nemmeno un orario (23 ottobre 2026, da una chat vera): «20.30»,
    // scritto da chi aveva un tavolo subito dopo il promemoria, erano venti
    // persone e una prenotazione nuova. Via «20.30», «20:30», «alle 20».
    .replace(/\b\d{1,2}\s*[:.]\s*\d{2}\b/g, ' ')
    .replace(new RegExp(`\\b${PAROLE_DELL_ORA}\\s*\\d{1,2}\\b`, 'g'), ' ');
  // ⚠️ E nemmeno una DATA (22 novembre 2026, da due email «aspetta un
  // operatore»): vedi «senzaLeDate».
  const t = senzaLeDate(senzaOre, adesso).trim();
  if (!t) return null;
  // ⚠️ «Due coppie» sono QUATTRO (23 dicembre 2026): il «due» veniva preso
  // per il numero di persone, e il tavolo era per due. Solo se è tutto lì:
  // «due coppie e un bimbo» non lo si indovina.
  const coppie = t.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()
    .match(/^(?:siamo |saremo |per )?(?:in )?(\d|due|tre|quattro|cinque) coppie$/);
  if (coppie) return 2 * (parseInt(coppie[1], 10) || NUMERI_A_PAROLE[coppie[1]]);
  const cifre = t.match(/\b(\d{1,2})\b/);
  if (cifre) {
    const n = parseInt(cifre[1], 10);
    return n >= 1 && n <= 50 ? n : null;
  }
  // ⚠️ «Parlo con una persona?» era UNA persona (23 dicembre 2026): il bot
  // rispondeva «Quale giorno preferisci?» a chi chiedeva di parlare con
  // qualcuno. «Con una persona», «a una persona», «una persona vera» non sono
  // un numero: sono la richiesta di un essere umano.
  if (/\buna\s+person[ae]\b/.test(t)) {
    return /\b(?:con|a|ad)\s+una\s+person[ae]\b|\buna\s+person[ae]\s+(?:vera|reale|umana|in carne|fisica|del (?:locale|ristorante))\b/.test(t) ? null : 1;
  }
  for (const [parola, valore] of Object.entries(NUMERI_A_PAROLE)) {
    if (parola === 'sei' && !seiComeNumero(t)) continue;
    if (new RegExp(`(^|\\W)${parola}(\\W|$)`).test(t)) return valore;
  }
  return personeSenzaNumero(t);
}

// ⚠️ Le persone dette SENZA un numero (23 dicembre 2026): «io e mia moglie»,
// «una coppia», «da solo». Alla domanda «per quante persone?» sono risposte
// chiarissime, e il bot diceva «non ho capito» — due volte, e poi passava a una
// persona del locale. Si accettano SOLO le forme che non lasciano dubbi:
//   • «da solo», «solo io»                          → 1
//   • «una coppia», «in coppia», «noi due»          → 2
//   • «io e UNA persona» («io e mia moglie», «io e un amico») → 2
// «Io, mia moglie e i suoceri», «io e i miei», «io e gli amici» restano fuori
// apposta: lì il numero non c'è, e indovinarlo è peggio che chiederlo. Per
// questo «io e…» vale solo se è TUTTO il messaggio, e la persona è una sola.
const UNA_PERSONA_CARA = '(?:(?:mia|la mia) (?:moglie|ragazza|fidanzata|compagna|mamma|madre|figlia|sorella|amica|collega|nonna|zia|socia|signora|meta|dolce meta)'
  + '|(?:mio|il mio) (?:marito|ragazzo|fidanzato|compagno|papa|padre|figlio|fratello|amico|collega|nonno|zio|socio)'
  + '|(?:un|un mio|una|una mia|un\'|l\'altro|un altro|un\'altra) ?(?:amico|amica|collega|cliente|ospite|persona|altra persona|parente)'
  + '|lei|lui)';
const IO_E_UNO = new RegExp(`^(?:siamo |saremo |saremmo |veniamo |verremo |per )?(?:(?:solo|soltanto) )?(?:io e|me e|io con|io piu) ${UNA_PERSONA_CARA}$`);
function personeSenzaNumero(t) {
  const x = String(t || '').replace(/[^a-z'\s]/g, ' ').replace(CORTESIA, ' ').replace(/\s+/g, ' ').trim();
  if (!x) return null;
  if (/^(?:(?:sono|vengo|verro|saro|per) )?da sol[oa]$|^(?:sono|vengo|verro|saro) sol[oa]$|^(?:solo|soltanto) io$|^io (?:da )?sol[oa]$|^solo (?:per )?me$/.test(x)) return 1;
  if (/^(?:(?:siamo|saremo|veniamo|per) )?(?:una|in|la) coppia$|^(?:siamo |saremo |solo )?noi due$/.test(x)) return 2;
  if (IO_E_UNO.test(x)) return 2;
  return null;
}

// ⚠️ «Sei» è anche il verbo. «Ci sei?», «sei ancora lì?» erano sei persone
// (visto il 23 ottobre 2026, nella raffica di `prova-carico.js`): al passo
// delle persone il bot passava a «Quale giorno desideri prenotare?» per sei, e
// come primo messaggio cominciava una prenotazione. Vale come numero solo da
// solo, o detto come persone: «sei persone», «siamo in sei», «per sei», «sei
// o sette».
function seiComeNumero(t) {
  const x = t.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  return x === 'sei'
    || /\bsei\s+(?:persone|persona|pers|pax|coperti|adulti|ospiti|posti|o|oppure)\b/.test(x)
    || /\b(?:siamo|saremo|in|per|tavolo da|tavolo per)\s+sei\b/.test(x);
}

const GIORNI_SETTIMANA = {
  domenica: 0, lunedi: 1, martedi: 2, mercoledi: 3,
  giovedi: 4, venerdi: 5, sabato: 6,
};
const NOMI_GIORNI = ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'];
const NOMI_MESI = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno',
  'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];

// Data locale in aaaa-mm-gg, lo stesso formato usato ovunque nel progetto.
// Con l'ora UTC il giorno cambierebbe all'una o alle due di notte.
function comeData(d) {
  return d.toLocaleDateString('sv-SE');
}

function piuGiorni(d, n) {
  const x = new Date(d.getTime());
  x.setDate(x.getDate() + n);
  return x;
}

// La data in forma corta, per gli elenchi che il responsabile legge sul
// telefono: «mer 26 agosto» invece di «mercoledì 26 agosto». Tre lettere in
// meno per riga sembrano poco, ma su WhatsApp sono la differenza fra una riga
// e due — e un elenco che va a capo ogni riga non si scorre più.
function dataBreve(iso) {
  const [a, m, g] = String(iso).split('-').map(Number);
  const d = new Date(a, m - 1, g);
  return `${NOMI_GIORNI[d.getDay()].slice(0, 3)} ${g} ${NOMI_MESI[m - 1]}`;
}

function dataItaliana(iso) {
  const [a, m, g] = String(iso).split('-').map(Number);
  const d = new Date(a, m - 1, g);
  if (linguaInCorso === 'en') return `${GIORNI_INGLESI[d.getDay()]} ${g} ${MESI_INGLESI[m - 1]}`;
  return `${NOMI_GIORNI[d.getDay()]} ${g} ${NOMI_MESI[m - 1]}`;
}
// Più giorni in poco spazio: «giovedì 24 dicembre» se è uno, «24 e 25
// dicembre», «31 dicembre e 1 gennaio» se sono di più.
function giorniCorti(giorni) {
  if (giorni.length === 1) return dataItaliana(giorni[0]);
  const perMese = [];
  for (const iso of giorni) {
    const [, m, g] = String(iso).split('-').map(Number);
    const ultimo = perMese[perMese.length - 1];
    if (ultimo && ultimo.m === m) ultimo.g.push(g); else perMese.push({ m, g: [g] });
  }
  const insieme = (x) => (x.length === 1 ? String(x[0]) : `${x.slice(0, -1).join(', ')} ${dico('e', 'and')} ${x[x.length - 1]}`);
  const pezzi = perMese.map((x) => `${insieme(x.g)} ${(linguaInCorso === 'en' ? MESI_INGLESI : NOMI_MESI)[x.m - 1]}`);
  return pezzi.length === 1 ? pezzi[0] : `${pezzi.slice(0, -1).join(', ')} ${dico('e', 'and')} ${pezzi[pezzi.length - 1]}`;
}

// ⚠️ IL NUMERO DI UNA DATA NON È UN NUMERO DI PERSONE (22 novembre 2026).
// Trovato leggendo le email «aspetta un operatore» del titolare, e rifatto
// uguale sul motore:
//
//     «Per quante persone?» → «Domenica 15 novembre»
//         → «Per 15 persone preferisco farti parlare con il locale»
//     «posso prenotare in business lunch per martedì 17 novembre»
//         → «Per 17 persone preferisco farti parlare con il locale»
//
// Due clienti che volevano un tavolo, passati a una persona per un numero
// letto nel posto sbagliato. I prezzi e gli orari si toglievano già (vedi
// `interpretaPersone`); le date no. Qui si tolgono le forme che sono una data
// e basta:
//   - «15/11», «15/11/2026», «15-11» — ma «4/5» e «4-5» restano: sono «in
//     quattro o cinque», ed è così che lo si scrive;
//   - «15 novembre», «15 di novembre» (anche col mese storto: «15 novenbre»);
//   - «il 15», «giorno 15», «del 15» — se dopo non c'è «persone»;
//   - «martedì 17»: il giorno della settimana col SUO numero. Si guarda il
//     calendario (vedi `giornoConNumero`): «sabato 28» è una data se il 28 è
//     davvero un sabato dei prossimi giorni, sennò «sabato 4» resta «sabato,
//     in quattro».
// Chi dice tutt'e due le cose — «4 persone sabato 28 novembre» — resta in
// quattro: si toglie solo la data.
const PAROLE_DI_PERSONE = '(?:persone|persona|pers|pax|coperti|adulti|ospiti|posti|bambini|bimbi)';
// Il numero dopo il giorno della settimana, quando NON è seguito da qualcosa
// che lo fa essere altro: «sabato 4 persone», «giovedì 20:30», «giovedì 20 e mezza».
const GIORNO_COL_NUMERO = new RegExp(`\\b(${Object.keys(GIORNI_SETTIMANA).join('|')})\\s+(?:il\\s+)?(\\d{1,2})\\b`
  + `(?!\\s*(?:${PAROLE_DI_PERSONE}\\b|[:.,]\\s*\\d|e\\s+(?:mezza|mezzo|un quarto|\\d)|[°º]|turno))`, 'g');
// Quanto avanti si cerca: chi scrive «martedì 17» senza il mese parla delle
// prossime settimane. Più in là il numero combacerebbe quasi sempre con
// QUALCHE martedì dell'anno, e «sabato 4» non sarebbe mai più «in quattro».
const GIORNI_PER_IL_NUMERO = 45;
// La data di «martedì 17»: il primo giorno, da oggi in avanti, che è martedì
// ED è il 17. null se nei prossimi giorni non ce n'è uno.
function giornoConNumero(nome, numero, adesso) {
  const indice = GIORNI_SETTIMANA[nome];
  if (indice === undefined || !(numero >= 1 && numero <= 31)) return null;
  for (let n = 0; n <= GIORNI_PER_IL_NUMERO; n++) {
    const d = piuGiorni(adesso, n);
    if (d.getDay() === indice && d.getDate() === numero) return comeData(d);
  }
  return null;
}
function senzaLeDate(t, adesso = new Date()) {
  return dateRaddrizzate(String(t || ''))
    .replace(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?\b/g,
      (intero, a, b, anno) => (!anno && +b === +a + 1 ? intero : ' '))
    .replace(new RegExp(`\\b\\d{1,2}\\s+(?:di\\s+)?(?:${NOMI_MESI.join('|')})\\b`, 'g'), ' ')
    .replace(new RegExp(`\\b(?:il|giorno|del)\\s+\\d{1,2}\\b(?!\\s*(?:${PAROLE_DI_PERSONE}\\b|[:.,]\\s*\\d|[°º]|turno))`, 'g'), ' ')
    .replace(GIORNO_COL_NUMERO, (intero, nome, numero) => (giornoConNumero(nome, +numero, adesso) ? `${nome} ` : intero));
}

// ⚠️ LE DATE SCRITTE STORTE: «15 ottore», «3 nomembre», «sabto», «domai».
// Chiesto dal titolare (13 ottobre 2026): prima erano due «non ho capito» e la
// conversazione passava a una persona per una lettera. Si raddrizza una parola
// a UN errore (una lettera sbagliata, mancante, in più, o due invertite: vedi
// `distanzaParole`), di almeno cinque lettere, e solo se la parola giusta è
// una sola. Leggere male costa poco: la risposta dopo dice la data intera, e
// il riepilogo chiede conferma.
//
// Due regole diverse, e il perché:
// - il MESE si raddrizza solo dopo un numero («15 ottore»), e allora ovunque:
//   un numero seguito da una parola a un errore da un mese è quel mese. MA
//   non «marzo»: «per 2 mario rossi» e «per 2 marco» sarebbero il 2 marzo, a
//   una lettera di distanza. Fuori anche i cognomi a un errore dai mesi lunghi
//   («Maggi», «Giugni», «Agosti»);
// - il GIORNO della settimana e «domani» solo quando il bot ha chiesto il
//   giorno (`storti`). Nel testo libero «Domenico» è un nome e «Romani» un
//   cognome: a un errore da «domenica» e da «domani».
const PAROLE_DEI_GIORNI = ['lunedi', 'martedi', 'mercoledi', 'giovedi', 'venerdi', 'sabato', 'domenica',
  'domani', 'dopodomani', 'stasera'];
const NON_SONO_GIORNI = new Set(['domenico', 'romani']);
const MESI_DA_RADDRIZZARE = NOMI_MESI.filter((m) => m !== 'marzo');
const NON_SONO_MESI = new Set(['maggi', 'giugni', 'agosti', 'aprire']);
function parolaVicina(parola, elenco) {
  if (elenco.includes(parola)) return parola;
  if (parola.length < 5) return null;
  const vicine = elenco.filter((p) => distanzaParole(parola, p, 1) <= 1);
  return vicine.length === 1 ? vicine[0] : null;
}
function dateRaddrizzate(t, storti = false) {
  let s = String(t || '').replace(/\b(\d{1,2})\s+([a-z]+)\b/g, (intero, g, parola) => {
    const mese = NON_SONO_MESI.has(parola) ? null : parolaVicina(parola, MESI_DA_RADDRIZZARE);
    return mese ? `${g} ${mese}` : intero;
  });
  if (storti) {
    s = s.replace(/[a-z]+/g, (parola) => (NON_SONO_GIORNI.has(parola) ? parola
      : parolaVicina(parola, PAROLE_DEI_GIORNI) || parola));
  }
  return s;
}

// Interpreta un giorno. Accetta: oggi/stasera, domani, dopodomani, il nome del
// giorno della settimana (prossima occorrenza), 22, 22/8, 22/08/2026, 22 agosto.
// Con `storti` anche il giorno della settimana scritto male (vedi sopra).
function interpretaData(testo, adesso, { storti = false } = {}) {
  const t = dateRaddrizzate(normalizza(testo), storti);
  if (!t) return null;

  // «Questa sera», «sta sera» come «stasera» (24 ottobre 2026: «Per questa
  // sera a cena» al passo del menu non si capiva).
  if (/\b(oggi|stasera|stanotte|stamattina|(?:questa|sta) (?:sera|mattina|notte))\b/.test(t)) return comeData(adesso);
  if (/\bdopodomani\b/.test(t)) return comeData(piuGiorni(adesso, 2));
  if (/\bdomani\b/.test(t)) return comeData(piuGiorni(adesso, 1));

  // 22/08/2026 · 22-08 · 22.8
  const conMese = t.match(/\b(\d{1,2})[\/\-.](\d{1,2})(?:[\/\-.](\d{2,4}))?\b/);
  if (conMese) {
    const g = +conMese[1], m = +conMese[2];
    let a = conMese[3] ? +conMese[3] : adesso.getFullYear();
    if (a < 100) a += 2000;
    const d = new Date(a, m - 1, g);
    if (d.getDate() !== g || d.getMonth() !== m - 1) return null;   // 31/02 non esiste
    // Data già passata senza anno indicato: è l'anno prossimo
    if (!conMese[3] && comeData(d) < comeData(adesso)) d.setFullYear(a + 1);
    return comeData(d);
  }

  // Un numero secco è il giorno del mese: «1» davanti a un elenco che dice
  // «martedì 1 settembre» vuol dire QUEL giorno. Prima non veniva letto affatto,
  // e finiva nella scorciatoia che sceglieva la riga numero 1 — un altro giorno,
  // senza dirlo a nessuno.
  const soloGiorno = t.match(/^(\d{1,2})$/);
  if (soloGiorno) {
    const g = +soloGiorno[1];
    if (g < 1 || g > 31) return null;
    const d = new Date(adesso.getFullYear(), adesso.getMonth(), g);
    if (d.getDate() !== g) return null;                    // «31» a febbraio non esiste
    if (comeData(d) < comeData(adesso)) {                  // già passato: è il mese prossimo
      d.setMonth(d.getMonth() + 1);
      if (d.getDate() !== g) return null;
    }
    return comeData(d);
  }

  // 22 agosto
  const conNomeMese = t.match(/\b(\d{1,2})\s+(gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)\b/);
  if (conNomeMese) {
    const g = +conNomeMese[1];
    const m = NOMI_MESI.indexOf(conNomeMese[2]);
    const d = new Date(adesso.getFullYear(), m, g);
    if (d.getDate() !== g) return null;
    if (comeData(d) < comeData(adesso)) d.setFullYear(adesso.getFullYear() + 1);
    return comeData(d);
  }

  // ⚠️ «MARTEDÌ 17», SENZA IL MESE (22 novembre 2026). Finiva qui sotto, al
  // nome del giorno: il 5 novembre «martedì 17» diventava martedì 10 — il
  // primo che viene — e il 17 spariva. Il bot la data la ripete, ma chi ha
  // scritto «17» legge «martedì» e conferma la settimana sbagliata. Vale solo
  // se nei prossimi giorni c'è davvero un martedì 17: sennò il numero è
  // un'altra cosa («sabato 4» = sabato, in quattro) e resta la regola di sempre.
  GIORNO_COL_NUMERO.lastIndex = 0;
  const colNumero = GIORNO_COL_NUMERO.exec(t);
  GIORNO_COL_NUMERO.lastIndex = 0;
  if (colNumero) {
    const preciso = giornoConNumero(colNumero[1], +colNumero[2], adesso);
    if (preciso) return preciso;
  }

  // ⚠️ Il nome del giorno va cercato PER ULTIMO, dopo tutte le forme che
  // contengono una data vera. Stando in cima si prendeva il «giovedì» di
  // «giovedì 3 settembre» e si prenotava il giovedì prossimo — il 27 agosto —
  // buttando via il resto della frase: il cliente scriveva una data precisa e
  // se ne vedeva confermare un'altra. Chi scrive un giorno del mese sta
  // dicendo qualcosa di più preciso di chi nomina il giorno della settimana,
  // e in caso di disaccordo è la data che vale.
  for (const [nome, indice] of Object.entries(GIORNI_SETTIMANA)) {
    if (new RegExp(`(^|\\W)${nome}(\\W|$)`).test(t)) {
      // «sabato» detto di sabato vuol dire quasi sempre sabato PROSSIMO, non oggi:
      // chi vuole oggi scrive «stasera». Meglio 7 giorni avanti che una
      // prenotazione per fra due ore che il cliente non si aspetta.
      let delta = (indice - adesso.getDay() + 7) % 7;
      if (delta === 0) delta = 7;
      return comeData(piuGiorni(adesso, delta));
    }
  }

  return null;
}

// Più giorni in una frase sola: «oggi, domani, sabato 3 settembre», oppure
// «2 3 4 settembre».
//
// ⚠️ Il caso difficile è l'ultimo: «2 3 4 settembre» sono TRE giorni che si
// spartiscono un mese nominato una volta sola in fondo. Letto pezzo per pezzo,
// «2» e «3» diventerebbero il 2 e il 3 del mese corrente — cioè due giorni
// sbagliati, segnati pieni senza che nessuno se ne accorga fino a quando un
// cliente non si sente dire di no per niente. Quindi: se in fondo c'è il nome
// di un mese, quel mese vale per tutti i numeri sciolti della frase.
//
// Si restituisce un elenco ORDINATO e senza doppioni: «sabato, sabato» è una
// distrazione, non due giorni.
function interpretaGiorni(testo, adesso) {
  const grezzo = String(testo || '').trim();
  if (!grezzo) return [];

  // Il mese scritto una volta sola in fondo, che vale per tutti i numeri.
  const mese = normalizza(grezzo).match(
    new RegExp(`\\b(${NOMI_MESI.join('|')})\\b\\s*$`));

  // Si spezza su virgole, «e» e punti e virgola.
  //
  // ⚠️ NON sulla barra: «1/9» è il primo settembre, e spezzandolo diventava
  // «1» e «9» — due giorni sbagliati segnati pieni senza che nessuno lo
  // chiedesse. Nemmeno sugli spazi, qui: «sabato 3 settembre» è un pezzo solo.
  const pezzi = grezzo.split(/\s*(?:,|;|\be\b)\s*/i).map((p) => p.trim()).filter(Boolean);

  const date = new Set();
  for (const pezzo of pezzi) {
    // Dentro a un pezzo possono esserci più numeri sciolti: «2 3 4 settembre».
    // Si guarda se il pezzo è FATTO solo di numeri (più l'eventuale mese): in
    // quel caso ogni numero è un giorno per conto suo.
    const soloNumeri = pezzo.match(/^\s*(\d{1,2}(?:\s+\d{1,2})+)\s*(?:[a-zà-ù]+)?\s*$/i);
    if (soloNumeri) {
      for (const g of soloNumeri[1].split(/\s+/)) {
        const iso = interpretaData(mese ? `${g} ${mese[1]}` : g, adesso);
        if (iso) date.add(iso);
      }
      continue;
    }
    // Più giorni separati dal solo spazio: «oggi domani», «sabato domenica».
    // Si accetta la divisione SOLO se ogni pezzo, da solo, è un giorno vero:
    // così «sabato 3 settembre» — dove «settembre» da solo non è un giorno —
    // resta tutto intero e non diventa «sabato» più chissà cosa.
    const parole = pezzo.split(/\s+/);
    if (parole.length > 1) {
      const tutte = parole.map((p) => interpretaData(p, adesso));
      if (tutte.every(Boolean)) { for (const d of tutte) date.add(d); continue; }
    }
    const iso = interpretaData(pezzo, adesso);
    if (iso) { date.add(iso); continue; }
    // Un numero secco in un pezzo che il lettore delle date non ha capito, ma
    // con un mese nominato altrove nella frase: «sabato 3 settembre, 4».
    const secco = pezzo.match(/^\d{1,2}$/);
    if (secco && mese) {
      const conMese = interpretaData(`${pezzo} ${mese[1]}`, adesso);
      if (conMese) date.add(conMese);
    }
  }
  return [...date].sort();
}

// ⚠️ L'ORARIO IN UNA FRASE CON ALTRI NUMERI. Visto in una chat vera (23
// ottobre 2026): alla domanda dell'orario il cliente scrive «22 ottobre ore
// 20:30», e il bot prendeva il PRIMO numero — il 22, il giorno — e segnava le
// 22:30 («Alle 22 non abbiamo un turno: ho segnato le 22:30»). Due volte di
// fila, perché il cliente riscriveva la stessa frase. Prima di cercare l'ora
// si tolgono le date («22 ottobre», «22/10», «il 10», «giovedì 10») e le
// persone («4 persone», «siamo in 3»); fra i numeri che restano vale quello
// dopo «ore»/«alle», poi quello coi minuti, poi il primo.
const PAROLE_DELL_ORA = '(?:ore|alle|h|per le|verso le|dopo le|prima delle|dalle)';
function senzaDateNePersone(t) {
  return dateRaddrizzate(t)
    .replace(new RegExp(`\\b\\d{1,2}\\s+(?:di\\s+)?(?:${NOMI_MESI.join('|')})\\b`, 'g'), ' ')
    .replace(/\b\d{1,2}\s*\/\s*\d{1,2}(?:\s*\/\s*\d{2,4})?\b/g, ' ')
    // «giovedì 10», «il 10»: il giorno resta, il numero no. Non «il 2° turno».
    .replace(/\b(lunedi|martedi|mercoledi|giovedi|venerdi|sabato|domenica|il|giorno|del)\s+\d{1,2}\b(?!\s*(?:[:.,]\s*\d|[°º]|turno))/g, '$1 ')
    .replace(/\b\d{1,2}\s*(?:persone|persona|pers|pax|coperti|adulti|bambini|ospiti|posti)\b/g, ' ')
    .replace(/\b(?:siamo|saremo)\s+(?:in\s+)?\d{1,2}\b(?!\s*[:.,]\s*\d)/g, ' ')
    .replace(/\bin\s+\d{1,2}\b(?!\s*[:.,]\s*\d)/g, ' ');
}
// { ore, minuti, conMinuti } dell'orario scritto nel testo, o null.
function oraNelTesto(testo) {
  const t = senzaDateNePersone(normalizza(testo));
  // La virgola vale solo attaccata («20,30»): in «per 2, 20:30» il «2, 20»
  // sarebbero le 2:20.
  const m = t.match(new RegExp(`\\b${PAROLE_DELL_ORA}\\s*(\\d{1,2})(?:(?:\\s*[:.]\\s*|,|\\s*)(\\d{2}))?\\b`))
    || t.match(/\b(\d{1,2})(?:\s*[:.]\s*|,)(\d{2})\b/)
    || t.match(/\b(\d{1,2})(?:\s*[:.]\s*|,|\s*)(\d{2})?\b/);
  if (!m) return null;
  const ore = +m[1];
  const minuti = m[2] ? +m[2] : 0;
  if (ore > 23 || minuti > 59) return null;
  return { ore, minuti, conMinuti: !!m[2] };
}

// Un orario: 21:30 · 21.30 · 2130 · 21
// L'orario come l'ha SCRITTO il cliente: «21» → { scritto: '21', ore: 21 },
// «21.15» → { scritto: '21:15', ore: 21, minuti: 15 }. null se non c'è un orario.
function oraScritta(testo) {
  const o = oraNelTesto(testo);
  if (!o) return null;
  return { ...o,
           scritto: o.conMinuti ? `${String(o.ore).padStart(2, '0')}:${String(o.minuti).padStart(2, '0')}` : String(o.ore) };
}

// Un messaggio che dice un orario e basta: «20.30», «alle 20:30», «facciamo
// alle 21?», «possiamo arrivare alle 20.30». Serve un orario vero — coi
// minuti o dopo «alle»/«ore»: «20» da solo può essere anche venti persone —
// e, tolte l'ora e le parole di contorno, non deve restare niente. Un giorno
// («domani alle 20.30») resta, e allora non è solo un orario.
const CONTORNO_DELL_ORA = /\b(?:ok|okay|va bene|grazie|si|allora|facciamo|meglio|magari|possiamo|posso|si puo|puo|fare|arrivare|venire|arriviamo|arrivo|arriveremo|veniamo|verremo|anticipare|anticipiamo|posticipare|posticipiamo|invece|piuttosto|anzi|no|perfetto|ma|se|ci|e|possibile|ciao|buongiorno|buonasera|scusa|scusate|scusi|per favore|per cortesia|verso|circa)\b/g;
function soloUnOrario(testo) {
  const t = normalizza(testo);
  const conMinuti = /\b\d{1,2}\s*[:.]\s*\d{2}\b/;
  const dopoParola = new RegExp(`\\b${PAROLE_DELL_ORA}\\s*\\d{1,2}(?:(?:\\s*[:.]\\s*|,)\\d{2})?\\b`, 'g');
  if (!conMinuti.test(t) && !dopoParola.test(t)) return false;
  const resto = t.replace(dopoParola, ' ').replace(/\b\d{1,2}\s*[:.]\s*\d{2}\b/g, ' ')
    .replace(/[^a-z\s]/g, ' ').replace(CONTORNO_DELL_ORA, ' ').replace(/\s+/g, ' ').trim();
  return !resto;
}

function interpretaOra(testo, turni) {
  const t = normalizza(testo);
  if (!t) return null;

  // Anche qui niente scorciatoia sul numero di riga: gli orari non sono piu'
  // numerati, e leggere «2» come «la seconda riga» significava confermare un
  // turno che il cliente non aveva chiesto, in silenzio. Meglio richiedere.
  // Le date e le persone della frase non sono l'ora (vedi «oraNelTesto»).
  const o = oraNelTesto(t);
  if (!o) return null;
  const { ore, minuti: min } = o;
  const scritto = `${String(ore).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  if (turni.includes(scritto)) return scritto;
  // Ha scritto un orario che non è un turno: se ce n'è UNO solo che comincia con
  // quell'ora lo si usa, altrimenti non si indovina.
  const vicini = turni.filter((x) => x.startsWith(String(ore).padStart(2, '0') + ':'));
  if (vicini.length === 1) return vicini[0];
  // «alle 8» vuol dire le 20:00: in italiano l'ora di cena si dice quasi sempre
  // così. Vale solo se UN turno solo corrisponde, come sopra: mai indovinare.
  if (ore >= 1 && ore <= 11 && !o.conMinuti) {
    const pomeriggio = turni.filter((x) => x.startsWith(String(ore + 12).padStart(2, '0') + ':'));
    if (pomeriggio.length === 1) return pomeriggio[0];
  }
  return null;
}

// I saluti. Sono la prima cosa che scrive chiunque, e mandarli a una persona
// vuol dire disturbare il responsabile di sala per un «ciao»: il bot diventa
// subito un fastidio invece di un aiuto. Vanno riconosciuti di serie, senza
// che il ristoratore debba impostare niente.
const SALUTI = [
  'ciao', 'ciao ciao', 'salve', 'buongiorno', 'buon giorno', 'buondi', 'buondì',
  'buonasera', 'buona sera', 'buon pomeriggio', 'buonanotte', 'buona notte',
  'hey', 'ehi', 'hola', 'ehilà', 'ehila', 'salvex',
];
// Parole di cortesia che spesso accompagnano il saluto e non cambiano il senso
const CORTESIA = /\b(grazie|per favore|per cortesia|scusi|scusa|scusate|gentilmente|senta|senti|buon|a tutti|ragazzi)\b/g;

// Un cenno del capo: «ok», «va bene», «perfetto», «grazie». Non è una
// richiesta e non è un equivoco — è quello che si scrive quando si è letto e
// non serve altro.
//
// ⚠️ Serve perché il ricordino («hai già una prenotazione, scrivi CAMBIA,
// CANCELLA o NUOVA») è una frase a cui viene naturale rispondere «ok». Senza
// questo, quell'«ok» faceva ripetere il ricordino identico, e un secondo cenno
// girava la conversazione a una persona: il cliente si ritrovava un operatore
// addosso per aver detto che andava bene.
const DACCORDO = [
  'ok', 'okay', 'oki', 'okey', 'va bene', 'vabene', 'vabbe', 'vabbè', 'va benissimo',
  'perfetto', 'certo', 'certamente', 'daccordo', 'd accordo', 'capito', 'ho capito',
  'bene', 'ottimo', 'chiaro', 'si', 'sì', 'tutto ok', 'nulla', 'niente altro',
];

function eSoloDaccordo(testo) {
  let t = normalizza(testo).replace(/[!?.,;:😊😀🙂👋🙏❤️👍✅]/gu, ' ');
  if (!t) return false;
  // Le parole più lunghe per prime: togliendo «bene» da «va bene» resterebbe
  // un «va» orfano, e la frase non risulterebbe più un cenno.
  for (const p of [...DACCORDO].sort((a, b) => b.length - a.length)) {
    t = t.replace(new RegExp(`(^|\\s)${p}(?=\\s|$)`, 'g'), ' ');
  }
  t = t.replace(CORTESIA, ' ').replace(/\s+/g, ' ').trim();
  return t === '' && normalizza(testo) !== '';
}

// ⚠️ UN «GRAZIE» NON È UN CLIENTE IN ATTESA (22 novembre 2026). Sei delle dieci
// email «aspetta un operatore» arrivate al titolare in venti giorni erano
// questo: «Grazie», «grazie mille», «Perfetto 👌🏻», «Perfetto grazie» — e la
// risposta automatica di uno studio legale. Tutte in chat che il locale stava
// seguendo a mano, dove il bot tace e ogni messaggio del cliente viene passato
// a una persona: giusto per una domanda, rumore per un cenno. E il rumore ha un
// prezzo — chi riceve dieci avvisi di cui sei non dicono niente smette di
// aprirli, e a rimetterci è quello vero.
//
// Qui si riconosce il messaggio che NON CHIEDE NIENTE: fatto soltanto di
// ringraziamenti, cenni («perfetto», «ok», «va bene»), saluti e commiati («a
// dopo», «buona serata»), faccine. ⚠️ «Sì» e «no» NO: in una chat seguita a
// mano sono la risposta a una domanda che ha fatto una persona («confermate
// per le 21?»), e quella deve arrivare. E basta una parola in più — «grazie,
// avete il parcheggio?», «ok ma siamo in 5» — perché torni un messaggio vero.
const NON_CHIEDE_NIENTE = [
  'grazie mille', 'grazie tante', 'grazie infinite', 'mille grazie', 'grazie ancora', 'grazie di tutto',
  'grazie di cuore', 'grazie a voi', 'grazie a te', 'grazie a lei', 'grazie', 'ti ringrazio', 'vi ringrazio',
  'la ringrazio', 'gentilissimo', 'gentilissima', 'gentilissimi', 'gentilissime', 'molto gentile', 'molto gentili',
  'troppo gentile', 'troppo gentili', 'ricevuto', 'perfetto', 'perfettissimo', 'benissimo', 'va benissimo',
  'va bene', 'vabene', 'bene', 'ottimo', 'ok', 'okay', 'okey', 'oki', 'd accordo', 'daccordo', 'capito',
  'a dopo', 'a piu tardi', 'a presto', 'a stasera', 'a domani', 'a tra poco', 'a fra poco', 'ci vediamo',
  'ci vediamo dopo', 'ci vediamo stasera', 'ci vediamo domani', 'ci vediamo presto', 'ci vediamo li',
  'buona giornata', 'buona serata', 'buona sera', 'buona notte', 'buonanotte', 'buona domenica',
  'buon pomeriggio', 'buon lavoro', 'buon weekend', 'buon fine settimana',
  'arrivederci', 'saluti', 'un saluto', 'anche a voi', 'anche a te', 'anche a lei', 'altrettanto', 'a voi',
].sort((x, y) => y.length - x.length);
// ⚠️ Il saluto che APRE non è un cenno: «Buonasera» da solo è qualcuno che sta
// per chiedere qualcosa, e chi segue la chat deve saperlo. Vale solo come
// contorno di un cenno vero: «Buonasera, grazie mille».
const CONTORNO_DI_UN_CENNO = ['buongiorno', 'buonasera', 'buon giorno', 'ciao', 'salve', 'allora', 'davvero',
  'tutto', 'molto', 'e'].sort((x, y) => y.length - x.length);
// Faccine, mani, cuori — con il colore della pelle e i giunti che si portano dietro.
const FACCINE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu;
function eSoloUnaCortesia(testo) {
  const grezzo = normalizza(testo);
  // Un «?» chiede sempre qualcosa — anche da solo: è chi sollecita.
  if (!grezzo || grezzo.includes('?')) return false;
  const senzaFaccine = grezzo.replace(FACCINE, ' ');
  let t = senzaFaccine.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  // Serve almeno UN cenno: la punteggiatura da sola («…», «!!») non lo è, e
  // nemmeno il saluto che apre. Una faccina sì.
  let cenni = senzaFaccine !== grezzo ? 1 : 0;
  for (const frase of NON_CHIEDE_NIENTE) {
    t = t.replace(new RegExp(`(^|\\s)${frase}(?=\\s|$)`, 'g'), (intero, prima) => { cenni++; return `${prima} `; });
  }
  for (const frase of CONTORNO_DI_UN_CENNO) {
    t = t.replace(new RegExp(`(^|\\s)${frase}(?=\\s|$)`, 'g'), '$1 ');
  }
  return t.trim() === '' && cenni > 0;
}
// La risposta automatica di un WhatsApp Business («Grazie per aver contattato
// lo Studio… Al momento non siamo disponibili ma risponderemo appena
// possibile»): non l'ha scritta nessuno, e nessuno aspetta una risposta.
const RISPOSTA_AUTOMATICA = new RegExp('\\b(?:(?:messaggio|risposta) automatic[ao]'
  + '|grazie per aver(?:ci)? contattat[oaie]|grazie per aver(?:ci)? scritto'
  + '|grazie per il (?:tuo|vostro|suo) messaggio'
  + '|(?:al momento|attualmente|in questo momento|momentaneamente) non (?:siamo|sono) disponibil[ei]'
  + '|(?:ti |vi |le )?risponder(?:emo|o) (?:appena|il prima|al piu presto|quanto prima))\\b');
function eRispostaAutomatica(testo) {
  return RISPOSTA_AUTOMATICA.test(normalizza(testo).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' '));
}
function nonChiedeNiente(testo) {
  return eSoloUnaCortesia(testo) || eRispostaAutomatica(testo);
}

// Vero solo se il messaggio è UN SALUTO E BASTA. «Ciao, avete il parcheggio?»
// non è un saluto: è una domanda, e va trattata come tale.
function eSaluto(testo) {
  let t = normalizza(testo).replace(/[!?.,;:😊😀🙂👋🙏❤️]/gu, ' ');
  if (!t) return false;
  // Il controllo di fine parola è una PREVISIONE e non un consumo: con
  // `(\s|$)` lo spazio veniva mangiato dalla prima corrispondenza e la seconda
  // non scattava più — «ciao ciao» restava mezzo pieno e non risultava un saluto.
  for (const s of SALUTI) t = t.replace(new RegExp(`(^|\\s)${s}(?=\\s|$)`, 'g'), ' ');
  t = t.replace(CORTESIA, ' ').replace(/\s+/g, ' ').trim();
  return t === '' && normalizza(testo) !== '';
}

// Quanto dista una parola da un'altra, contando anche le lettere INVERTITE
// come un solo errore. Non è un dettaglio da manuale: «cioa» e «slave» sono
// esattamente questo — due dita che arrivano nell'ordine sbagliato su una
// tastiera del telefono — e sono i due sbagli visti per primi in prova.
// Contandoli come due errori (come fa il conto classico) resterebbero fuori
// proprio i casi più comuni.
function distanzaParole(a, b, massimo = 1) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > massimo) return massimo + 1;
  const righe = [];
  for (let i = 0; i <= a.length; i++) righe.push(new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) righe[i][0] = i;
  for (let j = 0; j <= b.length; j++) righe[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const costo = a[i - 1] === b[j - 1] ? 0 : 1;
      righe[i][j] = Math.min(righe[i - 1][j] + 1, righe[i][j - 1] + 1, righe[i - 1][j - 1] + costo);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        righe[i][j] = Math.min(righe[i][j], righe[i - 2][j - 2] + 1);   // due lettere invertite
      }
    }
  }
  return righe[a.length][b.length];
}

// Un saluto scritto storto. Vale SOLO per il primo messaggio, e il motivo è
// tutto qui: lì l'unico danno di uno sbaglio è che il bot saluta e chiede per
// quante persone. Alla domanda sul nome no — «Salvi» e «Salvo» sono cognomi
// veri, e scambiarli per un «salve» vorrebbe dire buttare via il nome di chi
// sta prenotando. Per questo è una funzione a parte e non un `eSaluto` più
// largo: la stessa tolleranza che qui aiuta, là farebbe danni.
function eSalutoStorto(testo) {
  if (eSaluto(testo)) return true;
  const pulito = normalizza(testo)
    .replace(/[!?.,;:😊😀🙂👋🙏❤️]/gu, ' ')
    .replace(/(.)\1{2,}/g, '$1')       // «ciaooo» → «ciao»: l'entusiasmo non è uno sbaglio
    .replace(/\s+/g, ' ')
    .trim();
  if (!pulito) return false;
  const parole = pulito.split(' ');
  if (parole.length > 3) return false;   // una frase lunga non è un saluto storto: è una frase
  return parole.every((parola) => {
    CORTESIA.lastIndex = 0;
    if (CORTESIA.test(parola)) { CORTESIA.lastIndex = 0; return true; }
    CORTESIA.lastIndex = 0;
    if (SALUTI.includes(parola)) return true;
    // Sotto le quattro lettere una lettera sbagliata cambia troppe cose:
    // «hey» diventerebbe «lei», «bel», «hai». Lì si preferisce non capire.
    if (parola.length < 4) return false;
    return SALUTI.some((s) => s.length >= 4 && distanzaParole(parola, s) <= 1);
  });
}

// Buongiorno o buonasera secondo l'ora vera: un bot che dice «buonasera» alle
// dieci del mattino si riconosce subito per quello che è.
// ⚠️ Il nome entra nel SALUTO, non in un segnaposto nuovo: così «Buonasera»
// diventa «Buonasera Marco» in tutte le frasi che già usano {saluto}, comprese
// quelle che un ristorante si è riscritto a modo suo. Un segnaposto nuovo
// avrebbe funzionato solo per chi non ha mai toccato niente.
function salutoOra(adesso = new Date()) {
  if (linguaInCorso === 'en') return adesso.getHours() < 12 ? 'Good morning' : adesso.getHours() < 18 ? 'Good afternoon' : 'Good evening';
  return adesso.getHours() < 14 ? 'Buongiorno' : 'Buonasera';
}

// Divide quello che il cliente scrive in nome e cognome.
//
// Con una parola sola NON si indovina quale sia: al ristorante «a nome Rossi»
// è la cosa più normale del mondo, e infilare «Rossi» nella casella del nome
// di battesimo produrrebbe rubriche piene di cognomi spacciati per nomi.
// Una parola sola resta il nome della prenotazione, e basta.
// Quasi nessuno risponde «Mario Rossi» e basta: si risponde «Certo, Mario
// Rossi», «sì sono Mario Rossi», «mi chiamo Mario Rossi». Prendendo la prima
// parola, in tabella finiva un signor «Certo» — e il cliente si sentiva
// chiamare così all'arrivo.
//
// Si tolgono solo formule di cortesia e presentazioni: nessuna di queste è un
// nome italiano, e quello che resta viene lasciato intatto.
//
// ⚠️ Il confine di parola «\b» qui NON si può usare: in JavaScript vale solo
// per le lettere inglesi, e dopo una vocale accentata («sì», «è») non scatta.
// «Sì Mario Rossi» restava con il «Sì» attaccato. Si guarda invece che dopo
// venga uno spazio, un segno di punteggiatura o la fine della frase — che
// protegge anche i nomi veri: «Perla» non comincia con «per» seguito da spazio.
const FINE_PAROLA = '(?=$|[\\s,.:;!?-])';
const CORTESIE_NOME = new RegExp('^(?:si|sì|certo|certamente|ok|okay|va bene|'
  + 'perfetto|allora|dunque|ecco(?:lo|la)?|grazie|prego|volentieri|come no|'
  + "senz'altro|buonasera|buongiorno|salve|ciao|beh|be)" + FINE_PAROLA + '[\\s,.:;!?-]*', 'i');
// Le stesse cortesie, ma alla FINE: «Cristoforo Colombo certo!».
//
// ⚠️ Qui si va molto più cauti che all'inizio, perché diverse di queste parole
// sono COGNOMI VERI: Prego, Ok, Bene, Certo. Toglierne uno a chi si chiama così
// vuol dire storpiargli il nome per sempre, in rubrica e in sala.
// Quindi si tolgono solo:
//   • le cortesie di più parole, che cognomi non sono («per favore», «va bene»);
//   • le parole singole SOLO se chiuse da punteggiatura — «Colombo Certo!» è
//     una cortesia, «Salvatore Prego» è un signor Prego.
const CORTESIE_IN_FONDO = new RegExp(
  '[\\s,]*\\b(?:'
  + '(?:per favore|per cortesia|va bene|come no|senz\'altro|grazie mille|grazie)[\\s,.:;!?]*'
  + '|(?:si|sì|certo|certamente|ok|okay|perfetto|prego|volentieri|esatto|giusto)[,.:;!?]+[\\s]*'
  + ')$', 'i');

const PRESENTAZIONI_NOME = new RegExp('^(?:(?:io )?sono|mi chiamo|il mio nome (?:è|e)|'
  + 'il nome (?:è|e)|a nome(?: di)?|per|met(?:ti|tila|tilo) a nome(?: di)?|'
  + 'segna(?:la)?(?: a nome)?(?: di)?)' + FINE_PAROLA + '[\\s,.:;-]*', 'i');

function ripulisciNome(testo) {
  let t = String(testo || '').replace(/\s+/g, ' ').trim();
  // Si tolgono a giro finché ce n'è: «certo, sono Mario Rossi» ne ha due.
  for (let giro = 0; giro < 4; giro++) {
    const prima = t;
    t = t.replace(CORTESIE_NOME, '').replace(PRESENTAZIONI_NOME, '').trim();
    if (t === prima) break;
  }
  // ⚠️ Le stesse cortesie stanno anche IN FONDO: «Cristoforo Colombo certo!»
  // finiva in rubrica e negli elenchi della sala con quel «Certo!» attaccato al
  // cognome. Si tolgono solo se resta qualcosa: «certo» da solo è già stato
  // tolto sopra, e in quel caso il nome si richiede.
  for (let giro = 0; giro < 3; giro++) {
    const senzaCoda = t.replace(CORTESIE_IN_FONDO, '').trim();
    if (!senzaCoda || senzaCoda === t) break;
    t = senzaCoda;
  }
  t = t.replace(/^[\s,.:;-]+|[\s,.:;!?]+$/g, '').trim();
  // Se togliendo le cortesie non resta niente, la risposta ERA solo cortesia:
  // meglio richiedere il nome che segnarne uno inventato.
  return t;
}

// I titoli: «Don Franco», «Ing. Muto», «Dott.ssa Bianchi». Un titolo non è un
// nome: diviso come gli altri diventava nome «Don.» e cognome «Franco», e il
// bot avrebbe salutato «Che bello rivederti, Don.!» (dai clienti veri di RO
// WORLD, 23 ottobre 2026). Il titolo resta attaccato a quello che segue, tutto
// nel nome, scritto per bene: così il saluto, la sala («Ing. Muto», non «Muto
// Ing.») e la rubrica dicono la stessa cosa.
const TITOLI = {
  don: 'Don', dott: 'Dott.', dottssa: 'Dott.ssa', dottor: 'Dottor', dottore: 'Dottore', dottoressa: 'Dottoressa',
  dr: 'Dr.', ing: 'Ing.', avv: 'Avv.', prof: 'Prof.', profssa: 'Prof.ssa', professor: 'Professor',
  professore: 'Professore', professoressa: 'Professoressa', sig: 'Sig.', sigra: 'Sig.ra', signor: 'Signor',
  signora: 'Signora', arch: 'Arch.', geom: 'Geom.', rag: 'Rag.', mons: 'Mons.', padre: 'Padre', suor: 'Suor',
  cav: 'Cav.', comm: 'Comm.',
};
const chiaveTitolo = (parola) => String(parola || '').toLowerCase().replace(/[.\s]/g, '');
function nomeConTitolo(nome, cognome) {
  const n = String(nome || '').trim().replace(/\s+/g, ' ');
  const c = String(cognome || '').trim().replace(/\s+/g, ' ');
  const [primo, ...resto] = n.split(' ');
  const titolo = TITOLI[chiaveTitolo(primo)];
  const dopo = [...resto, c].filter(Boolean).join(' ');
  // «Don» da solo non ha niente a cui attaccarsi: resta com'è.
  if (!titolo || !dopo) return { nome: n, cognome: c };
  return { nome: `${titolo} ${dopo}`, cognome: '' };
}

function dividiNome(testo) {
  const pulito = ripulisciNome(testo).slice(0, 80);
  if (!pulito) return { nome: '', cognome: '' };
  const pezzi = pulito.split(' ');
  if (pezzi.length === 1) return { nome: pezzi[0], cognome: '' };
  return nomeConTitolo(pezzi[0], pezzi.slice(1).join(' '));
}

// Un numero di telefono scritto da una persona: con o senza prefisso, con
// spazi, punti o trattini. Sotto le 8 cifre non è un numero — è un civico, un
// orario o un errore di battitura, e prenderlo per buono significa dare al
// locale un contatto che non risponde.
function interpretaTelefono(testo) {
  const t = normalizza(testo).replace(/[^\d+]/g, '');
  const cifre = t.replace(/\D/g, '');
  if (cifre.length < 8 || cifre.length > 15) return null;
  return cifre;
}

const SI = new RegExp('^(si|s|sì|ok|okay|va bene|confermo|certo|perfetto|yes|👍|✅'
  // ⚠️ Queste tre cominciano per «no» e vogliono dire il contrario. Senza,
  // chi rispondeva «nessun problema» al riepilogo si vedeva rifiutare il
  // tavolo. Stanno nel SÌ perché il sì si legge per primo.
  + "|no problem|no problema|nessun problema|non c'?e problema|non ci sono problemi)\\b");
// ⚠️ «non» da solo NON sta più qui, ed è il guasto più caro che questo file
// abbia avuto. Bastava che il messaggio COMINCIASSE per «non» perché venisse
// letto come un rifiuto. Due danni veri, tutti e due silenziosi:
//   «non mangiamo carne»  → alla domanda sulle allergie, nota BUTTATA
//   «non vedo l'ora!»     → al riepilogo, prenotazione RIFIUTATA
// Chi scriveva quelle parole era entusiasta o stava segnalando un'allergia, e
// si è sentito rispondere che non era stata segnata nessuna prenotazione.
// Adesso «non» vale come no solo nelle frasi in cui nega DAVVERO, qui sotto.
const NO = /^(no|n|annulla|lascia|niente|no grazie)\b/;
const NON_CHE_NEGA = new RegExp('^non\\s+(va bene|mi va|mi sta bene|confermo'
  + '|voglio|posso|riesco|serve|mi serve|importa|piu)\\b');

function interpretaSiNo(testo) {
  const t = normalizza(testo);
  if (SI.test(t)) return true;
  if (NO.test(t) || NON_CHE_NEGA.test(t)) return false;
  return null;
}

// ---------------------------------------------------------------------------
//  «Niente da segnalare», alla domanda sulle allergie
// ---------------------------------------------------------------------------
//  ⚠️ Lì la domanda NON è una domanda da sì o no: è «dimmi qualcosa». Usarci un
//  lettore di sì/no era l'errore di fondo, e buttava via note vere:
//
//      «niente glutine per favore»      → letto NO, nota persa
//      «no, ma abbiamo un passeggino»   → letto NO, nota persa
//      «non ho allergie ma mia moglie è celiaca» → letto NO, CELIACA PERSA
//
//  La regola giusta è una sola: un no vale **solo se il messaggio è soltanto
//  quello**. Se dentro c'è dell'altro, quell'altro è la nota — sempre. Meglio
//  una nota inutile in più («no grazie» scritto sulla riga) che un'allergia in
//  meno: la prima la legge chi è in sala e sorride, la seconda manda qualcuno
//  al pronto soccorso.
const SOLO_UN_NO = new RegExp('^(no+|n|nope|negativo|nada|niente|nulla|nessuno|nessuna|nessun'
  + '|annulla|annullare|lascia|lascia stare|lascia perdere|no no|assolutamente no'
  + '|direi di no|meglio di no|per niente|tutto ok|tutto a posto|tutto bene|a posto'
  + '|nessun problema|no problem|no problema)$');
const NON_SOLO_UN_NO = new RegExp('^non\\s+(ho|abbiamo|c\'?e|ci sono)\\s+'
  + '(nulla|niente|allergie|intolleranze|esigenze|preferenze|richieste|problemi'
  + '|allergie particolari|esigenze particolari|richieste particolari)$');

// ⚠️ «NESSUNA ALLERGIA» SCRITTA IN SALA COME UN'ALLERGIA (dal titolare, 22
// novembre 2026). La domanda dice «se non c'è nulla, scrivi NESSUNA», e chi
// risponde con una parola in più — «nessuna allergia», «no nessuna», «niente
// di particolare», «nulla da segnalare» — si ritrovava la frase sulla riga:
// in sala «Attenzione: nessuna allergia», in rosso come una celiachia, e al
// cliente «Me la sono segnata 📝». Un'attenzione che non dice niente insegna a
// non guardare più le attenzioni: è il modo di perdere quella vera.
//
// La regola di sopra NON cambia: un no vale solo se il messaggio è soltanto
// quello. Qui si allarga il «soltanto quello» alle frasi fatte di una negazione
// e di parole GENERICHE (allergie, intolleranze, esigenze…), mai di un alimento:
// «niente glutine», «no lattosio», «zero pesce» restano note, perché la parola
// dopo non sta in questo elenco. E basta una coda qualsiasi — «…ma siamo con un
// bimbo», «…solo un seggiolone» — perché la frase intera torni a essere una nota.
const COSA_GENERICA = '(?:(?:tipo|genere) di )?(?:allergi[ae]|intolleranz[ae]|esigenz[ae]|richiest[ae]'
  + '|segnalazion[ei]|preferenz[ae]|problem[ai]|necessita|restrizion[ei]|particolarita|not[ae]|cosa)'
  + '(?: alimentar[ei])?';
const ELENCO_GENERICO = `${COSA_GENERICA}(?: (?:o|e|ed|ne|oppure|e o) (?:nessun[oa]? )?${COSA_GENERICA})*`;
const COME_GENERICO = '(?: (?:(?:di |in )?(?:particolar[ei]|special[ei]|rilevant[ei]|important[ei]|rilievo)'
  + '|da (?:segnalare|dichiarare|dire|comunicare|annunciare|aggiungere|riferire|sapere|conoscere))){0,2}';
const UN_NIENTE = `(?:(?:no|nessun[oa]?|niente|nulla|zero)(?: ${ELENCO_GENERICO})?${COME_GENERICO}`
  + `|non (?:ho|abbiamo|c'?e|ci sono)(?: (?:nessun[oa]?|alcun[oa]?))? ${ELENCO_GENERICO}${COME_GENERICO}`
  + `|non (?:ho|abbiamo|c'?e|ci sono) (?:niente|nulla)${COME_GENERICO}`
  + `|nessuno(?: di noi)? (?:ha|ne ha)(?: (?:nessun[oa]?|alcun[oa]?))?(?: ${ELENCO_GENERICO})?${COME_GENERICO}`
  + "|non (?:ne ho|ne abbiamo|ce ne sono|ce n'?e|ci sono|c'?e|serve|servono|occorre|occorrono))";
const INTORNO_AL_NIENTE = '(?:ok|okay|direi|al momento|per ora|per adesso|per il momento|assolutamente)';
const NIENTE_DA_SEGNALARE = new RegExp(`^(?:${INTORNO_AL_NIENTE} )?${UN_NIENTE}`
  + `(?: (?:(?:e|o|ne) )?${UN_NIENTE})*(?: ${INTORNO_AL_NIENTE})?$`);
// «ok», «va bene» e basta: alla domanda sulle allergie è «a posto così», e
// sulla riga «Attenzione: ok» non dice niente a nessuno.
const SOLO_UN_VA_BENE = /^(?:ok+|okay|okey|va bene|ok va bene|va bene cosi|ok cosi|a posto cosi|tutto a posto cosi)$/;

// ⚠️ Il danno peggiore che questo programma possa fare è promettere qualcosa
// al posto del ristorante. «Si può avere una torta?» seguito da «OK, grazie» è
// un sì che il locale non ha mai dato: quel cliente si presenta aspettandosi la
// torta e in cucina non ne sanno niente.
//
// ⚠️ La prima versione cercava un «?» o un'apertura da domanda, e l'ha mancato
// al primo colpo su una chat vera: «ho bisogno di una torta» non ha né l'uno né
// l'altra, ed è una richiesta a tutti gli effetti. La lezione è che la
// distinzione fra «ti INFORMO» (allergia alle noci) e «ti CHIEDO» (una torta)
// non si riconosce in modo affidabile — quindi non ci si appoggia per decidere
// cosa dire al cliente. Vedi il passo «note»: la frase è la stessa per tutti e
// non conferma mai niente. Questa serve solo a decidere se AVVISARE il locale,
// dove un falso positivo costa una notifica e un falso negativo costa un
// cliente che aspetta una risposta che non arriverà mai.
const INIZI_DI_RICHIESTA = new RegExp("^(si puo|si riesce|posso|possiamo|potete|puoi|potreste"
  + "|e possibile|sarebbe possibile|avete|fate|c'?e modo|ci sarebbe|vorrei|volevo|vorremmo"
  + "|volevamo|mi sapete dire|si fa in tempo|ho bisogno|abbiamo bisogno|avrei bisogno"
  + "|avremmo bisogno|mi serve|ci serve|mi servirebbe|ci servirebbe|serve|servirebbe"
  + "|mi piacerebbe|ci piacerebbe|riuscite|riuscireste|preparate|potreste preparare"
  + "|chiedo|chiederei|chiediamo|per favore|gradirei|gradiremmo|desidero|desidererei)\\b");

// Un elenco scritto in un campo: virgole o a capo, uno vale l'altro. Le voci
// vuote si buttano, i doppioni pure.
function elencoParole(valore) {
  const viste = new Set();
  for (const pezzo of String(valore || '').split(/[,\n;]/)) {
    const parola = normalizza(pezzo);
    if (parola) viste.add(parola);
  }
  return [...viste];
}

// ⚠️ Queste due liste stanno in un'IMPOSTAZIONE, non nel codice. Le parole che
// contano cambiano da locale a locale — una pasticceria vive di torte, un
// agriturismo di seggioloni e passeggini, chi fa banchetti di preventivi — e
// fin qui per aggiungerne una serviva una versione nuova. Il confronto è per
// pezzo di parola, così «torta» prende anche «una torta al cioccolato».
function coseDaChiedere(cfg) {
  return elencoParole((cfg || PREDEFINITI).bot_parole_richiesta);
}

// ⚠️ Solo le aperture che rendono la frase una DOMANDA SU ALTRO. Volutamente
// più stretta di INIZI_DI_RICHIESTA: lì dentro c'è «vorrei», che quasi sempre
// apre una prenotazione («vorrei per sabato sera»), e qui manderebbe a una
// persona proprio chi voleva un tavolo.
const APERTURE_DI_DOMANDA = new RegExp("^(e |ma |scusa |scusate |senti |buongiorno |buonasera )*"
  + "(possibile|si puo|si riesce|posso|possiamo|potete|puoi|potreste|avete|fate|accettate"
  + "|c'?e |ci sono|quanto|quando|dove|come|quale|quali|per caso|sapete|mi sapete)\\b");

function eUnaRichiesta(testo, cfg) {
  const t = String(testo || '');
  if (t.includes('?')) return true;
  const n = normalizza(t);
  if (INIZI_DI_RICHIESTA.test(n)) return true;
  return coseDaChiedere(cfg).some((parola) => n.includes(parola));
}

// La nota COME VA SCRITTA sulla riga, da qualunque parte arrivi — il cliente
// alla domanda del bot, la sala che detta con NUOVA, chi la batte a mano nella
// piattaforma: tagliata a 200, e vuota se dice soltanto «niente».
// «Sì», «sì c'è», «certo»: alla domanda delle allergie dice che qualcosa c'è,
// ma non cosa. Da solo: «sì, celiaco» è già la nota.
function soloUnSi(testo) {
  const t = normalizza(testo).replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
  return /^(si+|s|yes|certo|certamente|esatto|si certo|si ce|si c e|si ce qualcosa|si qualcosa|si una cosa|si ce n e|si ce ne|si abbiamo|si ho|si grazie)$/.test(t);
}
function notaDaScrivere(testo, cfg) {
  const nota = String(testo || '').trim().slice(0, 200);
  return soloUnNo(nota, cfg) ? '' : nota;
}

function soloUnNo(testo, cfg) {
  const t = normalizza(testo)
    // «allergie/intolleranze» è «allergie o intolleranze»
    .replace(/\//g, ' o ')
    .replace(/[!?.,;:…]/g, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, ' ')
    .replace(/\b(grazie|mille|per favore|per cortesia|comunque)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return false;
  if (SOLO_UN_NO.test(t) || NON_SOLO_UN_NO.test(t)) return true;
  if (NIENTE_DA_SEGNALARE.test(t) || SOLO_UN_VA_BENE.test(t)) return true;
  // ⚠️ Queste si AGGIUNGONO a quelle incorporate, non le sostituiscono: un
  // campo svuotato per sbaglio non deve far finire «no» sulla riga delle
  // allergie di ogni prenotazione. Il confronto è esatto — la frase deve essere
  // SOLO quella — perché è la stessa regola che vale per «no» e «nessuna».
  return elencoParole((cfg || PREDEFINITI).bot_parole_nessuna).includes(t);
}

// ⚠️ «Non sono io» al riepilogo. Il nome l'abbiamo messo noi riconoscendo il
// numero, e il caso vero è il telefono di casa: il figlio prenota per la madre.
// Deve poterlo correggere senza perdere persone, giorno e ora.
//
// ⚠️ Si guarda la FORMA, non una parola sola: «per» da solo comparirebbe in
// mezzo a troppe frasi normali. E si esclude «per 4» e simili, che al riepilogo
// è gente che sta correggendo il numero di persone, non il nome.
const NON_SONO_IO = new RegExp(
  '(^|\\s)('
  + 'non sono io|non (?:e|è) per me|non e per me|'
  + 'non mi chiamo|nome sbagliato|il nome (?:e|è) sbagliato|'
  + '(?:e|è) per (?!\\d)|a nome (?:di )?|prenoto per (?!\\d)|(?:e|è) a nome'
  + ')'
);

function nonSonoIo(testo, cfg) {
  const t = normalizza(testo);
  if (!t) return false;
  if (NON_SONO_IO.test(t)) return true;
  // ⚠️ Queste si AGGIUNGONO a quelle incorporate, non le sostituiscono: un
  // campo svuotato per sbaglio non deve togliere al cliente l'unica via per
  // correggere un nome sbagliato.
  return elencoParole((cfg || PREDEFINITI).bot_parole_altro_nome).includes(t);
}

// Alla domanda sul numero dell'altra persona: chi non lo sa, o non vuole
// darlo, lo dice in questi modi. Non è un numero storto, e non va contato
// come un equivoco.
function nonCeLHa(testo) {
  return /^(non (ce )?l ?ho|non lo so|non so|non ce l ?ho|salta|lascia( stare| perdere)?|nessuno|niente)\b/
    .test(normalizza(testo).replace(/'/g, ' '));
}

// Il nome dentro la stessa frase: «a nome di Anna Bianchi», «è per Marco».
// ⚠️ Solo da forme ESPLICITE. Indovinarlo da una frase qualunque vorrebbe dire
// scrivere sul foglio della sala una parola presa a caso — e un nome sbagliato
// è peggio di una domanda in più. Se non è chiaro, si chiede.
function nomeDentro(testo) {
  const m = String(testo || '').match(
    /(?:a nome(?:\s+di)?|è per|e per|prenoto per)\s+([A-Za-zÀ-ÿ'’]{2,}(?:\s+[A-Za-zÀ-ÿ'’]{2,})?)/i);
  if (!m) return null;
  // «mia madre», «un amico» non sono nomi: sono parentele. Il nome, se c'è,
  // viene dopo — e se non c'è si chiede, che è il comportamento giusto.
  const NON_NOMI = /^(mia|mio|miei|mie|un|una|il|lo|la|i|gli|le|nostro|nostra|sua|suo)\b/i;
  if (NON_NOMI.test(m[1].trim())) return null;
  const { nome, cognome } = dividiNome(m[1].trim());
  return nome ? { nome, cognome } : null;
}

// ---------------------------------------------------------------------------
//  Disponibilità
// ---------------------------------------------------------------------------

// ⚠️ Gli orari dei turni li scrive una persona in un campo di testo, e quel
// campo accettava qualunque cosa: «25:99» finiva davvero fra gli orari
// proposti al cliente, «20:00, 20:00» compariva due volte nella tendina, e un
// «2:0» (che quasi sempre vuol dire 20:00) diventava un turno delle due e un
// minuto. Qui si tiene solo quello che è un'ora vera, una volta sola.
function turniValidi(testo) {
  const buoni = [];
  for (const pezzo of String(testo || '').split(',')) {
    const m = pezzo.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m || +m[1] > 23 || +m[2] > 59) continue;
    const ora = `${String(+m[1]).padStart(2, '0')}:${m[2]}`;
    if (!buoni.includes(ora)) buoni.push(ora);
  }
  return buoni;
}

// ---------------------------------------------------------------------------
//  Le fasce orarie
// ---------------------------------------------------------------------------
//  Prima gli orari erano tre o quattro turni fissi, uguali per tutti i giorni
//  aperti: il sabato non poteva fare orari diversi dal martedì, e un pranzo
//  della domenica voleva dire un pranzo tutti i giorni. Adesso ogni giorno ha
//  le sue fasce — «12:30–14:00» e «19:30–22:00» — e il bot propone un orario
//  ogni `bot_passo` minuti dentro ciascuna.
//
//  ⚠️ Una fascia è dal PRIMO all'ULTIMO ARRIVO, non dall'apertura alla
//  chiusura. «Chiudiamo alle 23» con tavoli da due ore vorrebbe dire ultimo
//  arrivo alle 21, ma più d'uno l'avrebbe scritto pensando alle 22:30: un conto
//  nascosto fatto dal programma è un orario che il locale non riconosce. Qui
//  si scrive l'ora che si vuole veder proporre, e il bot propone quella.

// Il più delle volte ne basta una per servizio; i turni fissi però sono una
// fascia per turno, e quattro turni a pranzo e quattro a cena fanno otto. Il
// tetto c'è solo perché un elenco senza fondo, in una pagina, non è un elenco.
const FASCE_PER_GIORNO = 16;

// ⚠️ Ogni fascia è di un SERVIZIO, pranzo o cena. Il locale lo sceglie nella
// pagina (le due righe di ogni giorno), e quello vale. Quando non c'è scritto
// — i turni di prima, o fasce salvate prima che esistesse — si ricava
// dall'ora: prima delle 17 è pranzo. Serve al bot per dividere gli orari nel
// messaggio («Pranzo: … / Cena: …») e per capire «a pranzo» e «a cena».
const SERVIZI = ['pranzo', 'cena'];
const INIZIO_CENA = 17 * 60;

function servizioPerOrario(hhmm) {
  return inMinuti(hhmm) < INIZIO_CENA ? 'pranzo' : 'cena';
}

// ⚠️ Il passo NON si imposta più. C'era una tendina «proponi un orario ogni…»
// in cima agli orari, e il titolare l'ha fatta togliere: stava da sola,
// staccata da tutto, e contraddiceva il modo in cui il locale lavora — a turni,
// ognuno con l'orario scritto da lui. Resta solo per due cose che non si
// scrivono più ma possono esserci: le fasce «dalle… alle…» salvate prima, e i
// turni di prima delle fasce (vedi `fasceDaiTurni`, che resta esatto con
// qualunque passo).
const PASSO_FISSO = 30;
function passoDi() {
  return PASSO_FISSO;
}

function daMinuti(m) {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
// Mezzanotte (dal titolare, 24 ottobre 2026): al cliente si dice «00:00».
// Dentro resta 23:59, l'ultimo minuto del giorno: con «la fine viene dopo
// l'inizio» funziona in ogni conto, e i turni salvati così non cambiano.
// Chi scrive 00:00 (o 24:00) come FINE intende quello, non un turno che
// finisce prima di cominciare: prima la fascia spariva in silenzio.
const MEZZANOTTE = '23:59';
const oraDetta = (hhmm) => (hhmm === MEZZANOTTE ? '00:00' : hhmm);
function fineDellaFascia(da, a) {
  const fine = String(a == null ? '' : a).trim();
  const inizio = turniValidi(da)[0];
  return /^(?:0?0:00|24:00)$/.test(fine) && inizio && inizio !== '00:00' ? MEZZANOTTE : a;
}

// Le fasce ripulite: ore vere, l'ultimo arrivo non prima del primo, niente
// doppioni, in ordine. `null` vuol dire «non ci sono fasce salvate» — che non
// è la stessa cosa di «tutti i giorni chiusi», che è un oggetto con sette
// elenchi vuoti.
function fasceValide(valore) {
  let grezze = valore;
  if (typeof grezze === 'string') {
    if (!grezze.trim()) return null;
    try { grezze = JSON.parse(grezze); } catch { return null; }
  }
  if (!grezze || typeof grezze !== 'object' || Array.isArray(grezze)) return null;
  const fasce = {};
  for (let g = 0; g < 7; g++) {
    const buone = [];
    for (const f of Array.isArray(grezze[g]) ? grezze[g] : []) {
      if (!f || typeof f !== 'object') continue;
      const [da] = turniValidi(f.da);
      const [a] = turniValidi(fineDellaFascia(f.da, f.a));
      if (!da || !a || inMinuti(a) < inMinuti(da)) continue;
      const servizio = SERVIZI.includes(f.servizio) ? f.servizio : servizioPerOrario(da);
      // Un turno ha un inizio e una fine: il cliente arriva all'inizio, il
      // tavolo è suo fino alla fine. (I turni salvati prima avevano solo
      // l'inizio: `da` uguale ad `a`, e la fine la decide `fineDelTavolo`.)
      const turno = f.turno === true;
      const uguale = buone.find((x) => x.da === da && x.a === a && x.servizio === servizio);
      if (uguale) { if (turno) uguale.turno = true; continue; }
      // Due turni dello stesso servizio che cominciano alla stessa ora sono
      // uno solo: il cliente arriva a quell'ora, e non si saprebbe in quale.
      if (turno && buone.some((x) => x.turno && x.servizio === servizio && x.da === da)) continue;
      buone.push(turno ? { da, a, servizio, turno } : { da, a, servizio });
    }
    buone.sort((x, y) => inMinuti(x.da) - inMinuti(y.da));
    fasce[g] = buone.slice(0, FASCE_PER_GIORNO);
  }
  return fasce;
}

// Le fasce di un locale che non le ha ancora impostate, ricavate dai turni di
// prima. ⚠️ Devono dare GLI STESSI ORARI di prima, uno per uno: i turni che
// distano esattamente un passo diventano una fascia sola, gli altri restano
// fasce di un orario. «19:30, 20:00, 21:30» col passo di 30 diventa
// «19:30–20:00» e «21:30»: le 20:30 e le 21:00, che prima non c'erano, non
// compaiono da sole dopo un aggiornamento.
function fasceDaiTurni(cfg) {
  const aperti = String(cfg.bot_giorni).split(',').map((x) => parseInt(x, 10));
  const passo = passoDi(cfg);
  // Il servizio c'era già, nei due campi di prima: «turni del pranzo» e
  // «turni della cena». Si tiene quello.
  const corse = [];
  for (const [servizio, testo] of [['pranzo', cfg.bot_turni_pranzo], ['cena', cfg.bot_turni_cena]]) {
    let ultima = null;
    for (const o of turniValidi(testo).sort()) {
      if (ultima && inMinuti(o) - inMinuti(ultima.a) === passo) ultima.a = o;
      else { ultima = { da: o, a: o, servizio }; corse.push(ultima); }
    }
  }
  const fasce = {};
  for (let g = 0; g < 7; g++) fasce[g] = aperti.includes(g) ? corse.map((c) => ({ ...c })) : [];
  return fasce;
}

function fasceDi(cfg) {
  return fasceValide(cfg.bot_fasce) || fasceDaiTurni(cfg);
}

// ---- Gli orari da prenotare (dal titolare, 27 ottobre 2026) ----
// «Devo decidere io: lunedì metto disponibile lo slot 20, 20:30, 21, 21:30»,
// e «il vincolo è quello in mezzo»: gli orari d'apertura (le fasce) restano
// il limite. Per un giorno e un servizio con degli orari scelti, il bot
// propone QUELLI (tutti quelli con un tavolo), non i turni; i turni restano
// a dire quando il locale apre e chiude. Senza orari scelti, a turni come
// prima. Un orario fuori dall'apertura non vale (anche se le fasce cambiano
// dopo): lo toglie `slotDelGiorno`, non chi li salva.
function slotValidi(valore) {
  let grezzi = valore;
  if (typeof grezzi === 'string') {
    if (!grezzi.trim()) return {};
    try { grezzi = JSON.parse(grezzi); } catch { return null; }
  }
  if (!grezzi || typeof grezzi !== 'object' || Array.isArray(grezzi)) return null;
  const puliti = {};
  for (let g = 0; g < 7; g++) {
    const giorno = grezzi[g];
    if (!giorno || typeof giorno !== 'object') continue;
    for (const s of SERVIZI) {
      const orari = [...new Set((Array.isArray(giorno[s]) ? giorno[s] : []).flatMap((o) => turniValidi(o)))].sort().slice(0, 48);
      if (orari.length) (puliti[g] = puliti[g] || {})[s] = orari;
    }
  }
  return puliti;
}
// ---------------------------------------------------------------------------
//  Le festività: giorni con orari (ed esperienze) diversi dal solito
// ---------------------------------------------------------------------------
//  Chiesto dal titolare (23 novembre 2026): «nella sezione Orari una sezione
//  per le festività, che avranno giorni e orari diversi: una variazione
//  all'orario di default che il locale segue». Natale solo a pranzo, il cenone
//  con un turno solo, il lunedì di Pasquetta aperto anche se di lunedì si
//  chiude.
//
//  Una festività ha un nome, le sue date (un giorno o un periodo), i suoi
//  turni — fatti come quelli di un giorno della settimana — e le esperienze
//  che valgono QUEL giorno. Per le sue date PRENDE IL POSTO del giorno della
//  settimana: `fasceDelGiorno`, `slotDelGiorno`, `valeIlGiorno` e `ammessoPer`
//  guardano prima qui. Tutto il resto (i coperti, i tavoli, il planning, la
//  sala) passa da quelle quattro, e la segue senza saperlo.
//
//  Deciso con lui:
//  - le esperienze si scelgono festività per festività. Senza nessuna spunta
//    quel giorno si prenota SOLO IL TAVOLO: il bot non chiede l'esperienza, e
//    sulla prenotazione non ne scrive una;
//  - «ogni anno» si sceglie per ognuna: Natale resta, Pasqua si riscrive.
//  - Senza turni la festività è un giorno CHIUSO (come un giorno della
//    settimana senza turni).
const FESTIVITA_MASSIME = 40;
const GIORNI_DI_UNA_FESTIVITA = 31;
function dataVera(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] ? d : null;
}
// La lista ripulita: un array (anche vuoto), o null se non si legge.
function festivitaValide(valore) {
  let grezze = valore;
  if (typeof grezze === 'string') {
    if (!grezze.trim()) return [];
    try { grezze = JSON.parse(grezze); } catch { return null; }
  }
  if (!Array.isArray(grezze)) return null;
  const buone = [];
  for (const f of grezze) {
    if (!f || typeof f !== 'object') continue;
    const nome = String(f.nome || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const dal = dataVera(f.dal);
    if (!nome || !dal) continue;
    // La fine: mancante o prima dell'inizio è lo stesso giorno; mai oltre un
    // mese — un periodo più lungo è un cambio d'orario, e va negli orari.
    let al = dataVera(f.al);
    if (!al || al < dal) al = dal;
    const ultimo = piuGiorni(dal, GIORNI_DI_UNA_FESTIVITA - 1);
    if (al > ultimo) al = ultimo;
    // ⚠️ «COME SEMPRE» (23 novembre 2026, dal titolare: «per gli orari in
    // queste feste il REAR è operativo»): la Vigilia si lavora solo a cena, ma
    // con i turni e gli orari di ogni giovedì sera. Riscriverli a mano in ogni
    // festività vorrebbe dire sbagliarne uno, o dimenticarsi di cambiarli
    // quando cambiano quelli di sempre. `soliti` sono i servizi che quel
    // giorno seguono gli orari del giorno della settimana: i loro turni non
    // si scrivono qui (vedi `fasceDellaFesta`).
    const soliti = SERVIZI.filter((sv) => Array.isArray(f.soliti) && f.soliti.includes(sv));
    const fasce = (fasceValide({ 0: Array.isArray(f.fasce) ? f.fasce.map((x) => ({ ...x, turno: true })) : [] }) || { 0: [] })[0]
      .filter((x) => !soliti.includes(x.servizio));
    const slot = {};
    for (const sv of SERVIZI) {
      if (soliti.includes(sv)) continue;
      const orari = [...new Set(turniValidi(Array.isArray(f.slot && f.slot[sv]) ? f.slot[sv].join(',') : String((f.slot && f.slot[sv]) || '')))].sort();
      if (orari.length) slot[sv] = orari.slice(0, 24);
    }
    const esperienze = [];
    for (const n of Array.isArray(f.esperienze) ? f.esperienze : []) {
      const pulito = String(n || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      if (pulito && !esperienze.some((x) => normalizza(x) === normalizza(pulito))) esperienze.push(pulito);
    }
    buone.push({ nome, dal: comeData(dal), al: comeData(al), ogniAnno: f.ogniAnno === true, fasce, slot,
      esperienze: esperienze.slice(0, ESPERIENZE_MASSIME), ...(soliti.length ? { soliti } : {}),
      // Senza menu prenotabili quel giorno: in chat non si prenota (25 novembre
      // 2026). Senza la spunta, «solo il tavolo», come Santo Stefano.
      ...(f.nonInChat === true ? { nonInChat: true } : {}) });
  }
  return buone.slice(0, FESTIVITA_MASSIME);
}
// Cosa non va in una lista di festività COM'È STATA SCRITTA, a parole. Vuoto
// se va bene. Si guarda quello che la pulizia butterebbe via in silenzio: una
// festività senza nome o senza data, un turno scritto male, due festività
// sullo stesso giorno (varrebbe la prima, e la seconda non si capirebbe perché
// non funziona).
function erroriFestivita(valore) {
  let grezze = valore;
  if (typeof grezze === 'string') {
    if (!grezze.trim()) return [];
    try { grezze = JSON.parse(grezze); } catch { return ['Le festività non si leggono: ricarica la pagina e riprova.']; }
  }
  if (!Array.isArray(grezze)) return ['Le festività non si leggono: ricarica la pagina e riprova.'];
  const errori = [];
  const buone = [];
  grezze.forEach((f, i) => {
    const nome = String((f && f.nome) || '').replace(/\s+/g, ' ').trim();
    const chi = nome ? `«${nome}»` : `La festività n. ${i + 1}`;
    if (!nome) { errori.push(`La festività n. ${i + 1} non ha un nome.`); return; }
    if (!dataVera(f.dal)) { errori.push(`${chi}: manca il giorno (o il primo giorno).`); return; }
    if (f.al && dataVera(f.al) && dataVera(f.al) < dataVera(f.dal)) { errori.push(`${chi}: l'ultimo giorno viene prima del primo.`); return; }
    if (f.al && dataVera(f.al) && dataVera(f.al) > piuGiorni(dataVera(f.dal), GIORNI_DI_UNA_FESTIVITA - 1)) {
      errori.push(`${chi}: dura più di un mese. Per un periodo così lungo cambia gli orari di apertura.`); return;
    }
    const pulita = (festivitaValide([f]) || [])[0];
    if (!pulita) { errori.push(`${chi} non si legge.`); return; }
    if (pulita.fasce.length !== (Array.isArray(f.fasce) ? f.fasce.length : 0)) {
      errori.push(`${chi}: un turno non si legge. Controlla l'inizio e la fine (la fine viene dopo l'inizio).`); return;
    }
    // Nei due versi: una «ogni anno» scritta per il 2030 cade anche sul Natale
    // di quest'anno, che è scritto con la sua data.
    const cadeIn = (una, altra) => {
      for (let n = 0; n < GIORNI_DI_UNA_FESTIVITA; n++) {
        const giorno = comeData(piuGiorni(dataVera(una.dal), n));
        if (giorno > una.al) break;
        if (festivitaDelGiorno({ bot_festivita: JSON.stringify([altra]) }, giorno)) return true;
      }
      return false;
    };
    const altra = buone.find((x) => cadeIn(pulita, x) || cadeIn(x, pulita));
    if (altra) { errori.push(`${chi} e «${altra.nome}» cadono negli stessi giorni: una delle due va spostata.`); return; }
    buone.push(pulita);
  });
  if (grezze.length > FESTIVITA_MASSIME) errori.push(`Le festività sono troppe: al massimo ${FESTIVITA_MASSIME}.`);
  return errori;
}
let festivitaLette = { testo: null, valore: [] };
function festivitaDi(cfg) {
  const testo = String((cfg && cfg.bot_festivita) || '');
  if (festivitaLette.testo !== testo) festivitaLette = { testo, valore: festivitaValide(testo) || [] };
  return festivitaLette.valore;
}
// La festività di quel giorno, o null. «Ogni anno» guarda solo giorno e mese —
// anche a cavallo dell'anno: dal 31 dicembre all'1 gennaio. Se due si
// accavallano vale la prima dell'elenco.
function festivitaDelGiorno(cfg, iso) {
  const lista = festivitaDi(cfg);
  if (!lista.length) return null;
  const giorno = String(iso || '');
  const md = giorno.slice(5);
  for (const f of lista) {
    if (!f.ogniAnno) {
      if (giorno >= f.dal && giorno <= f.al) return f;
      continue;
    }
    const da = f.dal.slice(5), a = f.al.slice(5);
    if (da <= a ? (md >= da && md <= a) : (md >= da || md <= a)) return f;
  }
  return null;
}
// I turni e gli orari da prenotare di QUEL giorno di festa: i suoi, più — per
// i servizi «come sempre» — quelli del giorno della settimana in cui cade.
function fasceDellaFesta(cfg, festa, iso) {
  const soliti = festa.soliti || [];
  if (!soliti.length) return festa.fasce;
  const [a, m, g] = String(iso).split('-').map(Number);
  const diSempre = (fasceDi(cfg)[new Date(a, m - 1, g).getDay()] || []).filter((f) => soliti.includes(f.servizio));
  return [...festa.fasce, ...diSempre].sort((x, y) => inMinuti(x.da) - inMinuti(y.da));
}
function slotDellaFesta(cfg, festa, iso) {
  const soliti = festa.soliti || [];
  if (!soliti.length) return festa.slot;
  const [a, m, g] = String(iso).split('-').map(Number);
  const diSempre = slotDi(cfg)[new Date(a, m - 1, g).getDay()] || {};
  const slot = { ...festa.slot };
  for (const sv of soliti) if ((diSempre[sv] || []).length) slot[sv] = diSempre[sv];
  return slot;
}
// Quel giorno si prenota solo il tavolo: una festività senza esperienze spuntate.
function soloIlTavolo(cfg, iso) {
  const f = iso ? festivitaDelGiorno(cfg, iso) : null;
  return !!f && !f.esperienze.length;
}
const laNomina = (f, e) => f.esperienze.some((n) => normalizza(n) === normalizza(e.nome));

// Letti una volta sola per testo: `fasceDelGiorno` passa di qui a ogni
// prenotazione guardata.
let slotLetti = { testo: null, valore: {} };
function slotDi(cfg) {
  const testo = String(cfg.bot_slot || '');
  if (slotLetti.testo !== testo) slotLetti = { testo, valore: slotValidi(testo) || {} };
  return slotLetti.valore;
}
// Dove finisce un turno, in minuti: la sua fine scritta, o — per un turno di
// prima senza fine — la durata del tavolo.
function fineDellaFasciaSlot(cfg, f) {
  return inMinuti(f.a) > inMinuti(f.da) ? inMinuti(f.a) : inMinuti(f.da) + Math.max(num(cfg.bot_durata_tavolo, 120), 1);
}
// Gli orari scelti di quel giorno, per servizio, SOLO dentro un turno: dal suo
// inizio alla sua fine, la fine esclusa. Ogni orario è DI un turno, e conta
// sui suoi coperti (vedi `fineDelTavolo`): le 21:00 fra un turno che finisce
// alle 21:00 e uno che comincia alle 21:15 non sono di nessuno, e non valgono.
// {} se quel giorno si lavora a turni.
function slotDelGiorno(cfg, iso) {
  const [a, m, g] = String(iso).split('-').map(Number);
  const giorno = new Date(a, m - 1, g).getDay();
  // Una festività ha i suoi turni e i suoi orari: quelli del giorno della
  // settimana, per le sue date, non valgono.
  const festa = festivitaDelGiorno(cfg, iso);
  const scelti = festa ? slotDellaFesta(cfg, festa, iso) : slotDi(cfg)[giorno];
  if (!scelti) return {};
  const fasce = festa ? fasceDellaFesta(cfg, festa, iso) : (fasceDi(cfg)[giorno] || []);
  const esito = {};
  for (const s of SERVIZI) {
    const sue = fasce.filter((f) => f.servizio === s);
    if (!sue.length || !(scelti[s] || []).length) continue;
    const dentro = scelti[s].filter((o) => sue.some((f) => inMinuti(f.da) <= inMinuti(o) && inMinuti(o) < fineDellaFasciaSlot(cfg, f)));
    if (dentro.length) esito[s] = dentro;
  }
  return esito;
}

// Gli orari di una fascia. L'ultimo arrivo c'è SEMPRE, anche quando non cade
// su un passo: è l'ora che il locale ha scritto, e toglierla vorrebbe dire
// chiudere prima di quando ha detto.
function orariDellaFascia(f, passo) {
  // Un turno si propone solo al suo inizio: «19:30 → 21:00» vuol dire che si
  // arriva alle 19:30, non ogni mezz'ora fino alle 21.
  if (f.turno) return [f.da];
  const fine = inMinuti(f.a);
  const orari = [];
  for (let m = inMinuti(f.da); m <= fine; m += passo) orari.push(daMinuti(m));
  if (orari[orari.length - 1] !== f.a) orari.push(f.a);
  return orari;
}

// Di che servizio è un orario di quel giorno: quello della fascia che lo
// contiene, e se nessuna lo contiene (un orario scritto a mano, fuori dalle
// fasce) quello dell'ora.
function fasceDelGiorno(cfg, iso) {
  const [a, m, g] = String(iso).split('-').map(Number);
  const festa = festivitaDelGiorno(cfg, iso);
  const fasce = festa ? fasceDellaFesta(cfg, festa, iso) : (fasceDi(cfg)[new Date(a, m - 1, g).getDay()] || []);
  // Le fasce di un servizio a orari scelti portano il segno `slot`: lì dicono
  // solo quando si apre e si chiude (vedi `fineDelTavolo`, `numeroDelTurno`).
  const slot = slotDelGiorno(cfg, iso);
  return Object.keys(slot).length ? fasce.map((f) => (slot[f.servizio] ? { ...f, slot: true } : f)) : fasce;
}

function servizioDellOra(cfg, iso, ora) {
  const minuti = inMinuti(ora);
  const f = fasceDelGiorno(cfg, iso).find((x) => inMinuti(x.da) <= minuti && minuti <= inMinuti(x.a));
  return f ? f.servizio : servizioPerOrario(ora);
}

// Che turno è quell'orario: 1, 2… se il suo servizio quel giorno è a turni
// fissi, null se è a orari continui (lì non ci sono «turni» da numerare).
function numeroDelTurno(cfg, iso, ora) {
  const fasce = fasceDelGiorno(cfg, iso);
  const servizio = servizioDellOra(cfg, iso, ora);
  const sue = fasce.filter((f) => f.servizio === servizio);
  // A orari scelti non ci sono turni da numerare, anche se le fasce lo sono.
  if (!sue.length || !sue.every((f) => f.turno) || sue.some((f) => f.slot)) return null;
  const i = sue.map((f) => f.da).sort().indexOf(ora);
  return i < 0 ? null : i + 1;
}

// Fin quando tiene il tavolo chi arriva a quell'ora, in minuti dalla
// mezzanotte di quel giorno.
//
// ⚠️ Con i TURNI decide il turno, non la durata: chi prenota un turno tiene il
// tavolo fino alla FINE del turno, scritta dal titolare («19:30 → 21:00»).
// I turni salvati prima che avessero una fine ce l'hanno implicita: chi
// prenota il primo turno tiene il tavolo fino a quando comincia il secondo, e da lì il tavolo è
// di nuovo prenotabile. È il modo in cui lavora un locale a turni: con primo
// turno alle 19:30 e secondo alle 21:00, il tavolo delle 19:30 si rivende alle
// 21:00 anche se la «durata del tavolo» è di due ore. L'ultimo turno di un
// servizio — dopo di lui non c'è un altro turno — tiene il tavolo per la durata.
//
// Tutto il resto (orari continui, i turni di prima delle fasce, un orario
// scritto a mano) tiene il tavolo per la durata, come sempre. I turni di prima
// NON diventano turni fissi da soli: «19:30, 20:00, 21:30» trattati così
// libererebbero alle 20:00 il tavolo delle 19:30.
function fineDelTavolo(cfg, fasceGiorno, ora) {
  const durata = Math.max(num(cfg.bot_durata_tavolo, 120), 1);
  const inizio = inMinuti(ora);
  // A orari scelti (vedi `slotDelGiorno`) la capacità resta quella del TURNO,
  // come prima (dal titolare, 27 ottobre 2026: «nella sala i coperti devono
  // essere come prima»): chi arriva alle 20:00 nel turno 19:30–21:00 tiene il
  // tavolo fino alle 21:00, e conta sui coperti di quel turno insieme a chi
  // arriva alle 19:30 e alle 20:30. (Per poche ore era la durata del tavolo:
  // i turni non c'erano più, e i coperti non tornavano.)
  // ⚠️ Si passa di qui per ogni prenotazione guardata: il conto si fa solo se
  // quel giorno ha davvero orari scelti (la prova di carico lo misura).
  if (fasceGiorno.some((x) => x.slot)) {
    const suo = fasceGiorno.find((x) => x.slot && inMinuti(x.da) <= inizio && inizio < fineDellaFasciaSlot(cfg, x));
    if (suo) return fineDellaFasciaSlot(cfg, suo);
  }
  const turno = fasceGiorno.find((x) => x.turno && inMinuti(x.da) === inizio);
  if (!turno) return inizio + durata;
  // Il turno con la sua fine scritta: il tavolo è suo fino a lì, né prima né
  // dopo. È il caso normale da quando ogni turno ha inizio e fine.
  if (inMinuti(turno.a) > inizio) return inMinuti(turno.a);
  const dopo = fasceGiorno
    .filter((x) => x.turno && x.servizio === turno.servizio && inMinuti(x.da) > inizio)
    .map((x) => inMinuti(x.da));
  return dopo.length ? Math.min(...dopo) : inizio + durata;
}

function turniDelGiorno(cfg, iso) {
  const passo = passoDi(cfg);
  // Un servizio a orari scelti propone quelli; gli altri i loro turni.
  const slot = slotDelGiorno(cfg, iso);
  const tutti = fasceDelGiorno(cfg, iso).filter((f) => !f.slot).flatMap((f) => orariDellaFascia(f, passo))
    .concat(...Object.values(slot));
  // Due fasce che si toccano danno lo stesso orario due volte: è uno solo.
  return [...new Set(tutti)].sort();
}

function inMinuti(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + (m || 0);
}

// Quante volte, in quel giorno, la sala si può riempire da capo. È il numero
// contro cui si misura quanto è piena una giornata.
//
// ⚠️ Prima si moltiplicavano i coperti per il NUMERO DI TURNI, e già con
// «19:30, 20:00, 21:30» il conto era gonfio: chi arriva alle 19:30 e chi alle
// 20:00 non si siedono sugli stessi posti uno dopo l'altro, li occupano
// insieme. Con le fasce — un orario ogni mezz'ora — quel conto sarebbe
// diventato assurdo: sei «turni» da 40 fanno 240 coperti in una sera da 80, e
// il planning avrebbe mostrato mezzo vuota una sala piena. Qui si conta
// quante volte un tavolo si può davvero liberare e rioccupare.
function giriDelGiorno(cfg, iso) {
  const fasce = fasceDelGiorno(cfg, iso);
  let giri = 0;
  let libero = -Infinity;
  for (const t of turniDelGiorno(cfg, iso)) {
    const m = inMinuti(t);
    if (m >= libero) { giri += 1; libero = fineDelTavolo(cfg, fasce, t); }
  }
  return giri;
}

// Coperti già impegnati che si sovrappongono al turno richiesto.
// La durata del tavolo è il motivo per cui questo non è una semplice somma per
// orario: un tavolo delle 19:30 con durata 120 è ancora occupato alle 20:00 ma
// libero alle 21:30. Senza questo conto il locale perderebbe il secondo giro.
// `escludiId` serve a chi sta SPOSTANDO una prenotazione: la sua vecchia riga
// non deve contare contro di lui. Senza, spostare dalle 20:00 alle 21:00 con
// tavoli da due ore lo faceva scontrare col proprio stesso tavolo — e il posto
// risultava occupato da se stesso.
function copertiOccupati(db, cfg, iso, ora, escludiId) {
  return prenotazioniSovrapposte(db, cfg, iso, ora, escludiId).reduce((n, r) => n + r.persone, 0);
}

// Le prenotazioni ancora vive che, a quell'ora, sono sedute (o lo saranno).
// È la domanda che stava dentro `copertiOccupati`, tirata fuori perché adesso
// la fanno in due: chi conta i coperti e chi cerca un tavolo libero.
function prenotazioniSovrapposte(db, cfg, iso, ora, escludiId) {
  // ⚠️ Durata zero (o negativa) NON vuol dire «nessun limite»: con quella, la
  // formula della sovrapposizione non trovava nemmeno un tavolo con SE STESSO,
  // e il locale risultava vuoto sempre — il bot avrebbe accettato prenotazioni
  // all'infinito su ogni turno. Un minuto è il minimo che tiene in piedi il
  // significato: il tavolo occupa almeno il suo orario.
  //
  // Quanto dura, lo dice `fineDelTavolo`: la durata, o il turno dopo.
  const ieri = giornoPrima(iso);
  const fasceOggi = fasceDelGiorno(cfg, iso);
  const fasceIeri = fasceDelGiorno(cfg, ieri);
  const inizio = inMinuti(ora);
  const fine = fineDelTavolo(cfg, fasceOggi, ora);
  // ⚠️ Solo la sala di sempre: chi ha prenotato un altro locale (il bistrot
  // del 25 ottobre) ha i suoi coperti, e non toglie posto ai tavoli di qui.
  const righeDel = (data) => db.prepare(
    'SELECT id, ora, persone, tavolo FROM prenotazioni WHERE data = ? AND fuori_sala = 0 AND stato IN ' + dentro(STATI_VIVI)
  ).all(data);
  const siSovrappone = (scarto, fasce) => (r) => {
    if (escludiId && r.id === escludiId) return false;
    const i = inMinuti(r.ora) - scarto;
    const f = fineDelTavolo(cfg, fasce, r.ora) - scarto;
    return i < fine && f > inizio;
  };
  // ⚠️ E il tavolo che scavalca la mezzanotte: alle 23:30 con due ore di
  // durata si alza all'una e mezza, cioè occupa un turno dell'una del giorno
  // DOPO. Contando solo le righe della data richiesta quel tavolo spariva, e
  // in una notte di Capodanno lo stesso posto veniva promesso due volte.
  // ⚠️ E chi è seduto in una sala a parte («Saletta») non c'è: non occupa né
  // i tavoli né i coperti della sala (vedi `saleAParte`).
  const aParte = sedutoAParte(db, cfg);
  return [
    ...righeDel(iso).filter(siSovrappone(0, fasceOggi)),
    ...righeDel(ieri).filter(siSovrappone(1440, fasceIeri)),
  ].filter((r) => !aParte(r.tavolo));
}

// Un anno avanti è il limite oltre il quale una prenotazione non è più una
// prenotazione: è un appunto. Il locale potrebbe non esserci, gli orari saranno
// altri, e nessuno sfoglierà cinquantadue settimane per accorgersene.
const GIORNI_ORIZZONTE = 365;

function oltreLOrizzonte(iso, adesso = new Date()) {
  const [a, m, g] = String(iso).split('-').map(Number);
  const quando = new Date(a, m - 1, g, 12, 0, 0);
  const oggi = new Date(adesso.getFullYear(), adesso.getMonth(), adesso.getDate(), 12, 0, 0);
  return (quando - oggi) / 86400000 > GIORNI_ORIZZONTE;
}

// Il giorno prima, sempre a mezzogiorno per non farsi spostare dal fuso.
function giornoPrima(iso) {
  const [a, m, g] = String(iso).split('-').map(Number);
  const d = new Date(a, m - 1, g, 12, 0, 0);
  d.setDate(d.getDate() - 1);
  return d.toLocaleDateString('sv-SE');
}

function postiLiberi(db, cfg, iso, ora, escludiId) {
  const capienza = num(cfg.bot_coperti_turno, 40) - num(cfg.bot_coperti_liberi, 0);
  return capienza - copertiOccupati(db, cfg, iso, ora, escludiId);
}

// ---------------------------------------------------------------------------
//  I tavoli
// ---------------------------------------------------------------------------
//  Contare solo i coperti sbaglia in due direzioni. Dice SÌ quando non c'è
//  posto: venti coppie fanno quaranta coperti, ma se i tavoli sono dodici otto
//  coppie restano in piedi. E dice sì a un gruppo che non si può sedere: sei
//  persone con soli tavoli da quattro, e il bot vede «34 posti liberi».
//
//  Con i tavoli la domanda cambia: non più «quanti coperti restano?», ma
//  «c'è un tavolo libero abbastanza grande per QUESTO gruppo?». E le regole
//  sono tre:
//
//   1. Una prenotazione, un tavolo. Due prenotazioni non dividono mai lo
//      stesso tavolo nello stesso momento, anche se di posti ce ne sarebbero:
//      una coppia a un tavolo da quattro lascia due sedie vuote, ed è giusto.
//   2. Il tavolo più piccolo che basta. Una coppia prende un tavolo da due se
//      c'è, poi da quattro, e quello da otto solo se non è rimasto altro: dato
//      alla prima coppia che scrive, lascerebbe fuori il gruppo da sette che
//      arriva dopo. Darlo comunque quando è l'ultimo è meglio che rifiutare.
//   3. Un tavolo è occupato per la durata del tavolo, come prima i coperti: il
//      T4 delle 19:30 con due ore di durata torna libero per le 21:30.
//
//  I tavoli «solo sala» il bot non li dà mai: sono per chi entra senza
//  prenotare. La sala e la piattaforma sì — sono persone che vedono il locale.
//
//  ⚠️ Senza nessun tavolo elencato si conta a coperti come sempre. Un locale
//  che si aggiorna non deve trovarsi il bot che rifiuta tutti perché un
//  elenco che non ha mai compilato è vuoto.

// I tavoli si uniscono a mano, in sala: al bot non si chiede. Dodici è il più
// grande tavolo vero che si prenota da soli; oltre, è un gruppo che vuole
// parlare con qualcuno.
const POSTI_MASSIMI_TAVOLO = 12;

// Il nome del tavolo è anche quello che la sala scrive a mano nella riga della
// prenotazione: «T4», «t4 » e «T4» devono essere lo stesso tavolo.
function chiaveTavolo(nome) {
  return String(nome === null || nome === undefined ? '' : nome).replace(/\s+/g, ' ').trim().toLowerCase();
}

function tavoliDi(db) {
  return db.prepare('SELECT * FROM bot_tavoli ORDER BY ordine, id').all();
}

// ---------------------------------------------------------------------------
//  Le sale a parte: «Saletta»
// ---------------------------------------------------------------------------
//  Dal titolare (29 dicembre 2026): poter segnare «Saletta» come tavolo
//  assegnato. Il campo del tavolo è sempre stato libero, e «Saletta» ci si
//  poteva già scrivere: ma un nome che fra i tavoli non c'è il bot lo contava
//  lo stesso NELLA SALA, al tavolo più piccolo che basta (vedi
//  `occupazioneTavoli`: «quelle persone si siedono da qualche parte»). Per
//  «terrazza» scritto a caso è la scelta prudente. Per una saletta è
//  sbagliata: il gruppo da diciotto del primo dell'anno, seduto in saletta,
//  toglieva tre tavoli alla sala, e il bot diceva di no a chi ci stava.
//
//  Una sala a parte è un NOME dichiarato nella piattaforma (card «Tavoli»):
//  - nella tendina del tavolo compare sotto i tavoli, sempre sceglibile;
//  - chi ce l'ha scritto NON occupa tavoli né coperti della sala
//    (`prenotazioniSovrapposte` non lo vede), quindi il bot continua a darli;
//  - non ha misura e non è «di qualcuno»: ci stanno più prenotazioni insieme,
//    e quante ce ne stanno lo sa chi la apparecchia;
//  - non è «un tavolo che non riconosco» e non è «senza tavolo» negli avvisi.
//  Il bot non ci mette nessuno da sé: il tavolo lo scrive la sala.
//
//  ⚠️ Un TAVOLO con lo stesso nome vince: chi ha messo «Saletta» fra i tavoli
//  (da 8 a 12, solo sala) ha scelto di contarla come un tavolo, e resta così.
function nomiSaleAParte(cfg) {
  return String((cfg && cfg.bot_sale_a_parte) || '').split(',')
    .map((x) => x.replace(/\s+/g, ' ').trim().slice(0, 20)).filter(Boolean).slice(0, 12);
}
function saleAParte(db, cfg, tavoli = tavoliDi(db)) {
  const viste = new Set(tavoli.map((t) => chiaveTavolo(t.nome)));
  return nomiSaleAParte(cfg).filter((n) => {
    const k = chiaveTavolo(n);
    if (viste.has(k)) return false;
    viste.add(k);
    return true;
  });
}
// «Questo tavolo è una sala a parte?», per chi lo chiede riga per riga. I
// tavoli si leggono solo se un nome combacia: è sulla strada di ogni
// messaggio del bot (`prenotazioniSovrapposte`), e quasi nessuna riga è a parte.
function sedutoAParte(db, cfg) {
  const nomi = nomiSaleAParte(cfg).map(chiaveTavolo);
  if (!nomi.length) return () => false;
  let vere = null;
  return (tavolo) => {
    const k = chiaveTavolo(tavolo);
    if (!k || !nomi.includes(k)) return false;
    if (!vere) vere = new Set(saleAParte(db, cfg).map(chiaveTavolo));
    return vere.has(k);
  };
}

function usaTavoli(db) {
  return !!db.prepare('SELECT 1 FROM bot_tavoli LIMIT 1').get();
}

// Il più piccolo prima; a pari posti quello col minimo più basso, poi uno
// prenotabile prima di uno della sala, poi l'ordine in cui il locale li ha
// elencati.
function perMisura(x, y) {
  return x.posti - y.posti || minimoDi(x) - minimoDi(y) || x.solo_sala - y.solo_sala
    || x.ordine - y.ordine || x.id - y.id;
}

// ── Il minimo di un tavolo ──
//
// Deciso dal titolare: ogni tavolo è «da 2 a 4», «da 6 a 10». Sotto il minimo
// il tavolo è troppo grande: una coppia non va al tavolo da 6–10 nemmeno se è
// l'ultimo libero — quello serve al gruppo che arriva dopo.
//
// ⚠️ Con UNA eccezione, scelta da lui: se nessun tavolo del locale copre quel
// numero (5 persone, coi tavoli da 2–4 e da 6–10), il minimo non vale e il
// gruppo va al più piccolo in cui ci sta. Sennò un gruppo da 5 non
// troverebbe posto mai, in un locale mezzo vuoto.
function minimoDi(t) { return Math.max(1, Number(t.posti_min) || 1); }
function giustoPer(t, persone) { return minimoDi(t) <= persone && persone <= t.posti; }
function adattoA(t, persone, tavoli) {
  if (t.posti < persone) return false;
  if (minimoDi(t) <= persone) return true;
  return !tavoli.some((x) => giustoPer(x, persone));
}

// I coperti della sala: la somma dei tavoli, o il numero di prima se di
// tavoli non ce ne sono.
function capienzaDi(db, cfg) {
  const tavoli = tavoliDi(db);
  if (tavoli.length) return tavoli.reduce((n, t) => n + t.posti, 0);
  return num(cfg.bot_coperti_turno, 0);
}

// Chi tiene quale tavolo, a quell'ora. Restituisce id tavolo → id prenotazione.
//
// ⚠️ Non tutte le prenotazioni hanno un tavolo che si riconosce: quelle di
// prima dei tavoli, una scritta a mano «terrazza», un tavolo tolto
// dall'elenco, due prenotazioni che la sala ha messo per sbaglio sullo stesso
// numero. Quelle persone a cena vengono lo stesso, quindi si siedono da
// qualche parte: le si mette al tavolo più piccolo che basta fra quelli
// rimasti, dalla più grande alla più piccola. Ignorarle vorrebbe dire
// promettere a un altro il tavolo su cui stanno mangiando.
function occupazioneTavoli(db, cfg, iso, ora, escludiId, tavoli = tavoliDi(db)) {
  return tavoliPresiDa(prenotazioniSovrapposte(db, cfg, iso, ora, escludiId), tavoli);
}
// Lo stesso conto, per un elenco di prenotazioni già scelto: lo usa anche chi
// guarda «chi è seduto in questo momento» (vedi `riepilogoDellaSala`).
function tavoliPresiDa(prenotazioni, tavoli) {
  const presi = new Map();
  const perNome = new Map(tavoli.map((t) => [chiaveTavolo(t.nome), t]));
  const senza = [];
  // La più vecchia tiene il tavolo: è quella che l'aveva per prima.
  const righe = [...prenotazioni].sort((x, y) => x.id - y.id);
  for (const r of righe) {
    const t = perNome.get(chiaveTavolo(r.tavolo));
    if (t && !presi.has(t.id)) presi.set(t.id, r.id);
    else senza.push(r);
  }
  senza.sort((x, y) => y.persone - x.persone || x.id - y.id);
  for (const r of senza) {
    const liberi = tavoli.filter((t) => !presi.has(t.id));
    // Prima un tavolo della misura giusta; ma la prenotazione c'è già, e
    // quelle persone si siedono comunque: se non resta che uno più grande del
    // suo minimo, nei conti va lì.
    const uno = liberi.filter((t) => adattoA(t, r.persone, tavoli)).sort(perMisura)[0]
      || liberi.filter((t) => t.posti >= r.persone).sort(perMisura)[0];
    if (uno) { presi.set(uno.id, r.id); continue; }
    // Più grande di ogni tavolo libero: in sala li hanno uniti. Si tolgono i
    // più grandi finché ci stanno tutti.
    let restano = r.persone;
    for (const t of liberi.sort((x, y) => y.posti - x.posti)) {
      if (restano <= 0) break;
      presi.set(t.id, r.id);
      restano -= t.posti;
    }
  }
  return presi;
}

// Quanti tavoli tengono, in tutto, le prenotazioni di un giorno: è il numero
// grande del planning della settimana.
//
// ⚠️ NON è «quante prenotazioni ci sono» (29 dicembre 2026). Lo era: «una
// prenotazione occupa un tavolo». Ma un gruppo più grande di ogni tavolo ne
// tiene diversi, uniti (vedi `tavoliPresiDa`): il primo dell'anno, con quattro
// prenotazioni da 5, 18, 20 e 3 persone su dieci tavoli, il planning diceva
// «4 su 10 tavoli» con la barra quasi vuota, e la scheda del turno lì sotto
// «9/10 tavoli · quasi pieno». Dal titolare: «non mi trovo». Aveva ragione la
// scheda — è il conto con cui il bot dice di no — e il planning invitava a
// prendere al telefono sei tavoli che non c'erano.
//
// Ogni prenotazione conta i tavoli che tiene ALLA SUA ORA, una volta sola:
// così la somma si misura contro «tavoli × giri della giornata» senza contare
// due volte chi sta a cavallo di due turni.
function tavoliPresiNelGiorno(db, cfg, iso, tavoli = tavoliDi(db)) {
  if (!tavoli.length) return 0;
  const vive = db.prepare('SELECT id, ora FROM prenotazioni WHERE data = ? AND fuori_sala = 0 AND stato IN ' + dentro(STATI_VIVI)).all(iso);
  let quanti = 0;
  for (const ora of new Set(vive.map((r) => r.ora))) {
    const loro = new Set(vive.filter((r) => r.ora === ora).map((r) => r.id));
    for (const id of occupazioneTavoli(db, cfg, iso, ora, null, tavoli).values()) if (loro.has(id)) quanti += 1;
  }
  return quanti;
}

// ⚠️ Il bot NON scrive il numero del tavolo sulle prenotazioni. Deciso dal
// titolare: i tavoli gli servono per CONTARE — se un gruppo ci sta, senza mai
// due prenotazioni sullo stesso tavolo — ma il numero lo assegna l'operatore,
// prima della serata, guardando la sala. Le prenotazioni senza numero il bot
// le siede nei suoi conti al tavolo più piccolo che basta (`occupazioneTavoli`),
// quindi non promette mai un posto che non c'è. In sala un avviso dice quante
// ne mancano (`daAssegnare`).
//
// Il tavolo scritto dall'operatore, invece, si rispetta: spostando una
// prenotazione resta suo se all'ora nuova è ancora libero (`tavoloCheResta`).
function tavoloCheResta(db, cfg, iso, ora, attuale, escludiId) {
  if (!chiaveTavolo(attuale)) return '';
  return chiTieneIlTavolo(db, cfg, iso, ora, attuale, escludiId) ? '' : attuale;
}

// Le prenotazioni di un giorno che aspettano ancora il numero del tavolo:
// senza, o con un nome che fra i tavoli non c'è (un tavolo tolto, scritto
// male). Vuoto se il locale non ha elencato i tavoli: lì il numero non serve
// a contare, e un avviso su una cosa che nessuno ha chiesto è rumore.
function daAssegnare(db, iso, cfg = config(db)) {
  const tavoli = tavoliDi(db);
  if (!tavoli.length) return { senza: [], sconosciuti: [] };
  // Una sala a parte è un posto che si conosce: non è «scritto male».
  const nomi = new Set([...tavoli.map((t) => t.nome), ...saleAParte(db, cfg, tavoli)].map(chiaveTavolo));
  // Chi è in un altro locale un tavolo di qui non ce l'ha, e non lo aspetta.
  const vive = db.prepare('SELECT * FROM prenotazioni WHERE data = ? AND fuori_sala = 0 AND stato IN ' + dentro(STATI_VIVI)
    + ' ORDER BY ora, id').all(iso);
  return {
    senza: vive.filter((r) => !chiaveTavolo(r.tavolo)),
    sconosciuti: vive.filter((r) => chiaveTavolo(r.tavolo) && !nomi.has(chiaveTavolo(r.tavolo))),
  };
}

// Il tavolo per un gruppo, o null se non ce n'è uno libero abbastanza grande.
//
// `opzioni.ancheSala`: conta anche i tavoli «solo sala» (chi prenota è una
//   persona del locale, non il bot).
// `opzioni.escludiId`: la prenotazione che si sta spostando non occupa se stessa.
// `opzioni.preferito`: il tavolo che ha già. Se va ancora bene lo tiene — la
//   sala ha un piano della serata, e cambiarle i tavoli sotto i piedi per un
//   minuto spostato è peggio di un tavolo un po' più grande del necessario.
function trovaTavolo(db, cfg, iso, ora, persone, opzioni = {}) {
  const tavoli = tavoliDi(db);
  const presi = occupazioneTavoli(db, cfg, iso, ora, opzioni.escludiId, tavoli);
  const buoni = tavoli.filter((t) => !presi.has(t.id) && adattoA(t, persone, tavoli)
    && (opzioni.ancheSala || !t.solo_sala));
  if (!buoni.length) return null;
  const preferito = chiaveTavolo(opzioni.preferito);
  return (preferito && buoni.find((t) => chiaveTavolo(t.nome) === preferito)) || buoni.sort(perMisura)[0];
}

// C'è posto per questo gruppo, a quell'ora? E se ci sono i tavoli, quale.
//
// `tavolo` è null quando il locale conta a coperti: vuol dire «non toccare il
// campo», che resta quello che la sala ci ha scritto.
function postoPer(db, cfg, iso, ora, persone, opzioni = {}) {
  if (!usaTavoli(db)) {
    return { ok: postiLiberi(db, cfg, iso, ora, opzioni.escludiId) >= persone, tavolo: null };
  }
  const t = trovaTavolo(db, cfg, iso, ora, persone, opzioni);
  return { ok: !!t, tavolo: t ? t.nome : null };
}

function ciStanno(db, cfg, iso, ora, persone, opzioni = {}) {
  return postoPer(db, cfg, iso, ora, persone, opzioni).ok;
}

// Il gruppo più grande che, a quell'ora, si può ancora sedere: il tavolo
// libero più grande. Serve alle tendine «quante persone».
function gruppoMassimo(db, cfg, iso, ora, opzioni = {}) {
  const tavoli = tavoliDi(db);
  const presi = occupazioneTavoli(db, cfg, iso, ora, opzioni.escludiId, tavoli);
  return tavoli.filter((t) => !presi.has(t.id) && (opzioni.ancheSala || !t.solo_sala))
    .reduce((m, t) => Math.max(m, t.posti), 0);
}

function tavoliLiberi(db, cfg, iso, ora, opzioni = {}) {
  const tavoli = tavoliDi(db);
  const presi = occupazioneTavoli(db, cfg, iso, ora, opzioni.escludiId, tavoli);
  return tavoli.filter((t) => !presi.has(t.id) && (opzioni.ancheSala || !t.solo_sala));
}

// Chi ha già quel tavolo a quell'ora, se qualcuno ce l'ha. Per la sala, che lo
// scrive a mano: due gruppi allo stesso tavolo si scoprono quando arriva il
// secondo, ed è il momento peggiore per scoprirlo.
// Com'è messa una giornata, per chi la guarda: una riga per TURNO (turni
// fissi) o per SERVIZIO (orari continui) — mai una per ogni mezz'ora.
//
// ⚠️ Visto dal titolare nel pannello: con gli orari continui la scheda «Oggi»
// scriveva quindici righe uguali, «12:30 0/52 coperti», «13:00 0/52
// coperti»… fino alle 23:00. Un elenco così non si legge, e non dice la cosa
// che serve: quanto è pieno il pranzo, quanto la cena.
//
// Con i tavoli si contano i TAVOLI: due sedie vuote al tavolo di una coppia
// non sono vendibili, e un turno coi tavoli tutti presi è pieno anche a metà
// coperti — è così che lo vede il bot. I coperti restano scritti: alla cucina
// servono.
//
// Ogni riga: { servizio, etichetta, testo, pieno, occupati, totale, coperti,
//              tipo, turno, orario, unita } — `etichetta` e `testo` per chi
// legge una riga di testo (WhatsApp, la scheda «Oggi»), il resto per chi la
// disegna (le schede per turno del servizio del giorno).
//   tipo: 'turno' (turni), 'orario' (un orario solo dei turni di prima),
//         'servizio' (orari continui di prima: il momento più pieno),
//         'chiuso' (servizio chiuso, ma con gente prenotata).
//   unita: 'tavoli' o 'coperti' — di cosa sono `occupati` e `totale`.
function riepilogoDelGiorno(db, cfg, iso) {
  // Gli altri locali di quel giorno (il bistrot del 25 ottobre): una scheda
  // ciascuno, coi SUOI coperti. In fondo al loro servizio: pranzo prima di cena.
  const altri = localiDi(cfg).altri.filter((a) => a.data === iso).map((a) => {
    const presi = a.coperti - postiAltroLocale(db, a);
    const pieno = presi >= a.coperti;
    return { servizio: servizioPerOrario(a.da), etichetta: `${a.nome} ${a.da}–${oraDetta(a.a)}`,
             testo: `${presi}/${a.coperti} coperti${pieno ? ' · pieno' : ''}`,
             pieno, occupati: presi, totale: a.coperti, coperti: presi, senzaTavolo: 0,
             tipo: 'locale', turno: null, titolo: a.nome, orario: `${a.da}–${oraDetta(a.a)}`, unita: 'coperti' };
  });
  // Con un altro locale lo stesso giorno, le schede della sala dicono di chi
  // sono: «REAR Restaurant · 1° turno» accanto a «RO bistrot».
  const principale = altri.length ? localiDi(cfg).principale : null;
  const sala = riepilogoDellaSala(db, cfg, iso)
    .map((r) => (principale ? { ...r, locale: principale.nome, etichetta: `${principale.nome} · ${r.etichetta}` } : r));
  return [...sala, ...altri]
    .map((r, i) => [r, i]).sort((x, y) => SERVIZI.indexOf(x[0].servizio) - SERVIZI.indexOf(y[0].servizio) || x[1] - y[1])
    .map(([r]) => r);
}
function riepilogoDellaSala(db, cfg, iso) {
  const fasce = fasceDelGiorno(cfg, iso);
  const tavoli = tavoliDi(db);
  const conTavoli = tavoli.length > 0;
  const totale = conTavoli ? tavoli.length : capienzaDi(db, cfg);
  const passo = passoDi(cfg);
  const tutte = db.prepare('SELECT id, ora, persone, tavolo FROM prenotazioni WHERE data = ? AND fuori_sala = 0 AND stato IN ' + dentro(STATI_VIVI)).all(iso);
  // Chi è in una sala a parte («Saletta») non sta ai tavoli della sala: le
  // schede contano la sala, e loro si dicono accanto — «+18 Saletta» — perché
  // alla cucina quei coperti servono lo stesso.
  const aParte = sedutoAParte(db, cfg);
  const vive = tutte.filter((r) => !aParte(r.tavolo));
  const fuori = tutte.filter((r) => aParte(r.tavolo));
  const sale = saleAParte(db, cfg, tavoli);
  const inPiu = (lista) => {
    if (!lista.length) return null;
    const chiavi = [...new Set(lista.map((r) => chiaveTavolo(r.tavolo)))];
    return { coperti: lista.reduce((n, r) => n + r.persone, 0),
             dove: chiavi.length === 1 ? (sale.find((n) => chiaveTavolo(n) === chiavi[0]) || 'a parte') : 'a parte' };
  };
  const dettoInPiu = (piu) => (piu ? ` · +${piu.coperti} ${piu.dove}` : '');
  // Quante aspettano ancora il numero del tavolo (vedi `daAssegnare`).
  const nomi = new Set(tavoli.map((x) => chiaveTavolo(x.nome)));
  const senzaTavolo = (lista) => (conTavoli ? lista.filter((r) => !nomi.has(chiaveTavolo(r.tavolo))).length : 0);
  const occupatiAlle = (ora) => (conTavoli
    ? occupazioneTavoli(db, cfg, iso, ora, null, tavoli).size
    : copertiOccupati(db, cfg, iso, ora));
  const misura = (occupati) => (conTavoli ? `${occupati}/${totale} tavoli` : `${occupati}/${totale}`);
  const cop = (n) => `${n} ${n === 1 ? 'coperto' : 'coperti'}`;
  const NOMI = { pranzo: 'Pranzo', cena: 'Cena' };
  const righe = [];
  for (const servizio of SERVIZI) {
    const sue = fasce.filter((f) => f.servizio === servizio);
    const delServizio = vive.filter((r) => servizioDellOra(cfg, iso, r.ora) === servizio);
    const coperti = delServizio.reduce((n, r) => n + r.persone, 0);
    const fuoriServizio = fuori.filter((r) => servizioDellOra(cfg, iso, r.ora) === servizio);
    if (!sue.length) {
      // ⚠️ Chiuso, ma con gente dentro: è il caso che spariva. Si dice.
      if (delServizio.length || fuoriServizio.length) {
        const piu = inPiu(fuoriServizio);
        righe.push({ servizio, etichetta: `${NOMI[servizio]} (chiuso)`, testo: `⚠️ ${cop(coperti)} prenotati${dettoInPiu(piu)}`,
                     pieno: false, occupati: 0, totale, coperti, aParte: piu, senzaTavolo: senzaTavolo(delServizio),
                     tipo: 'chiuso', turno: null, orario: '', unita: conTavoli ? 'tavoli' : 'coperti' });
      }
      continue;
    }
    // ⚠️ Anche a orari scelti (vedi `slotDelGiorno`) le schede sono quelle
    // dei TURNI, come prima (dal titolare, 27 ottobre 2026: «nella sala i
    // coperti devono essere come prima»): chi arriva alle 20:00 sta nel turno
    // delle 19:30. Per poche ore c'era una scheda per orario, e la stessa
    // prenotazione si contava su tutte.
    const orari = [...new Set(sue.flatMap((f) => orariDellaFascia(f, passo)))].sort();
    // Orari singoli — i turni fissi, e anche i turni di prima come «20:00,
    // 22:00», che erano due giri di sala — si leggono uno per riga. Solo i
    // turni fissi si chiamano «1° turno».
    if (sue.every((f) => f.turno || f.da === f.a)) {
      orari.forEach((o, i) => {
        // Al turno va chi arriva da quell'ora fino al turno dopo: un orario
        // scritto a mano a metà fra due turni sta in quello cominciato.
        const fino = orari[i + 1] ? inMinuti(orari[i + 1]) : Infinity;
        const delTurno = (r) => (i === 0 || inMinuti(r.ora) >= inMinuti(o)) && inMinuti(r.ora) < fino;
        const loro = delServizio.filter(delTurno);
        const piu = inPiu(fuoriServizio.filter(delTurno));
        const coperti = loro.reduce((n, r) => n + r.persone, 0);
        const occupati = occupatiAlle(o);
        const pieno = occupati >= totale;
        const fissa = sue.find((f) => f.da === o);
        const fascia = fissa && fissa.turno && fissa.a !== fissa.da ? `${o}–${oraDetta(fissa.a)}` : o;
        // Il numero solo se i turni sono più di uno (vedi `turnoDellOra`).
        const numerato = fissa && fissa.turno && orari.length > 1;
        righe.push({ servizio, etichetta: `${NOMI[servizio]} ${numerato ? `· ${i + 1}° turno ` : ''}${fascia}`,
                     testo: (conTavoli ? `${misura(occupati)} · ${cop(coperti)}${pieno ? ' · pieno' : ''}`
                       : `${misura(occupati)} coperti${pieno ? ' · pieno' : ''}`) + dettoInPiu(piu),
                     pieno, occupati, totale, coperti, aParte: piu, senzaTavolo: senzaTavolo(loro),
                     tipo: fissa && fissa.turno ? 'turno' : 'orario', turno: numerato ? i + 1 : null,
                     orario: fascia, unita: conTavoli ? 'tavoli' : 'coperti' });
      });
    } else {
      // Orari continui: il momento più pieno del servizio, perché è lì che
      // il bot comincia a dire di no.
      // ⚠️ Chi è seduto NELLO STESSO MOMENTO, non chi darebbe fastidio a un
      // nuovo arrivo di quell'ora: quella è la domanda del bot, e conta anche
      // chi arriverà fra un'ora. Con le 20:00 e le 22:00 — mai sedute insieme —
      // la riga diceva «al massimo 6 insieme». (Trovato dalla sua prova.) Il
      // momento più pieno cade sempre su un arrivo: si guardano quelli.
      const seduti = (t) => vive.filter((r) => inMinuti(r.ora) <= t && t < fineDelTavolo(cfg, fasce, r.ora));
      const picco = delServizio.reduce((m, r) => {
        const insieme = seduti(inMinuti(r.ora));
        // ⚠️ A tavoli VERI, uniti compresi (29 dicembre 2026): contando le
        // prenotazioni, un gruppo da venti valeva un tavolo come una coppia.
        return Math.max(m, conTavoli ? tavoliPresiDa(insieme, tavoli).size : insieme.reduce((n, x) => n + x.persone, 0));
      }, 0);
      const pieno = picco >= totale;
      const piu = inPiu(fuoriServizio);
      righe.push({ servizio, etichetta: `${NOMI[servizio]} ${orari[0]}${orari.length > 1 ? `–${orari[orari.length - 1]}` : ''}`,
                   testo: (!delServizio.length ? 'nessuna prenotazione'
                     : `${cop(coperti)} · al massimo ${misura(picco)} insieme${pieno ? ' · pieno' : ''}`) + dettoInPiu(piu),
                   pieno, occupati: picco, totale, coperti, aParte: piu, senzaTavolo: senzaTavolo(delServizio),
                   tipo: 'servizio', turno: null,
                   orario: `${orari[0]}${orari.length > 1 ? `–${orari[orari.length - 1]}` : ''}`,
                   unita: conTavoli ? 'tavoli' : 'coperti' });
    }
  }
  return righe;
}

function chiTieneIlTavolo(db, cfg, iso, ora, nome, escludiId) {
  const chiave = chiaveTavolo(nome);
  if (!chiave) return null;
  const r = prenotazioniSovrapposte(db, cfg, iso, ora, escludiId)
    .find((x) => chiaveTavolo(x.tavolo) === chiave);
  return r ? db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(r.id) : null;
}

// Per la tendina della sala: i tavoli che, all'ora di questa prenotazione,
// hanno già il numero scritto su un'ALTRA, e di chi sono. Solo quelli scritti:
// le prenotazioni senza numero un tavolo non ce l'hanno ancora — è proprio
// quello che la sala sta assegnando — e dirle «sedute» al tavolo che il bot
// ha immaginato per i suoi conti farebbe sembrare occupati tavoli liberi.
function tavoliPresiPer(db, cfg, p, tavoli = tavoliDi(db)) {
  const perNome = new Map(tavoli.map((t) => [chiaveTavolo(t.nome), t]));
  const presi = new Map();
  // La più vecchia tiene il tavolo, come in `occupazioneTavoli`.
  for (const r of prenotazioniSovrapposte(db, cfg, p.data, p.ora, p.id).sort((x, y) => x.id - y.id)) {
    const t = perNome.get(chiaveTavolo(r.tavolo));
    if (!t || presi.has(t.id)) continue;
    const chi = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(r.id);
    presi.set(t.id, { nome: t.nome, di: nomeInSala(chi), ora: r.ora, persone: r.persone });
  }
  return [...presi.values()];
}

// Il gruppo più grande che il bot prende da solo. Con i tavoli è anche il
// tavolo prenotabile più grande: un gruppo che non entra in nessun tavolo il
// bot lo cercherebbe giorno dopo giorno senza trovarlo mai, e alla fine
// direbbe «siamo pieni» a chi invece andava passato a una persona — l'unica
// che può decidere di unire due tavoli.
function personeMassimeBot(db, cfg) {
  const max = num(cfg.bot_max_persone, 8);
  const tavoli = tavoliDi(db);
  if (!tavoli.length) return max;
  return Math.min(max, tavoli.filter((t) => !t.solo_sala).reduce((m, t) => Math.max(m, t.posti), 0));
}

// Il giorno è bloccato? E per quale dei due motivi?
//
// ⚠️ Le tre funzioni non sono una sola con un parametro perché rispondono a
// tre domande diverse, e confonderle è già costato: chi decide se PROPORRE un
// giorno deve sapere solo che è bloccato; chi sceglie la FRASE da mandare al
// cliente deve sapere quale dei due motivi, o dirà «siamo chiusi» a chi ha
// trovato il locale pieno.
function giornoBloccato(db, iso) {
  return db.prepare('SELECT data, tipo, motivo, servizio FROM bot_chiusure WHERE data = ?').get(iso) || null;
}

// ⚠️ IL SOLD OUT DI UN SERVIZIO SOLO (23 dicembre 2026, dal titolare:
// «migliora lato sala la questione di mettere i giorni in sold out»). Fino a
// qui un giorno era pieno tutto o niente: per chiudere la cena del sabato si
// perdevano anche le prenotazioni del pranzo. Adesso la riga può dire quale
// servizio è pieno ('pranzo' o 'cena'); vuoto resta «tutto il giorno».
// Di una riga dice cosa è pieno: '' (niente, o è una chiusura), 'tutto',
// 'pranzo', 'cena'.
function pienoDellaRiga(riga) {
  if (!riga || riga.tipo !== 'pieno') return '';
  return SERVIZI.includes(riga.servizio) ? riga.servizio : 'tutto';
}
function servizioPieno(db, iso) {
  return pienoDellaRiga(giornoBloccato(db, iso));
}

// Bloccato TUTTO IL GIORNO, per qualunque motivo: è questo che toglie il
// giorno dalle proposte. Un giorno col solo pranzo pieno non è bloccato: la
// cena si prenota (vedi `turniDisponibili`, che toglie gli orari del servizio).
function eBloccato(db, iso) {
  const r = giornoBloccato(db, iso);
  return !!r && !['pranzo', 'cena'].includes(pienoDellaRiga(r));
}

// Chiuso davvero. Il sold out NON è una chiusura: il locale c'è, i posti no.
function eChiuso(db, iso) {
  const r = giornoBloccato(db, iso);
  return !!r && r.tipo !== 'pieno';
}

// Pieno TUTTO IL GIORNO. Per un servizio solo si chiede a `servizioPieno`.
function ePieno(db, iso) {
  return servizioPieno(db, iso) === 'tutto';
}

// I giorni segnati pieni, dall'oggi in avanti. I passati non si mostrano e non
// si cancellano da soli: restano in archivio come traccia di com'è andata.
function giorniPieni(db, adesso = new Date()) {
  return db.prepare("SELECT data FROM bot_chiusure WHERE tipo = 'pieno' AND data >= ? ORDER BY data")
    .all(comeData(adesso)).map((r) => r.data);
}

// I servizi che il locale fa in quel giorno, pranzo prima della cena.
function serviziDelGiorno(cfg, iso) {
  const fatti = new Set(turniDelGiorno(cfg, iso).map((t) => servizioDellOra(cfg, iso, t)));
  return SERVIZI.filter((s) => fatti.has(s));
}

// Un giorno come lo guarda chi deve decidere se segnarlo pieno: se è aperto,
// che servizi ha, cos'è già pieno ('', 'tutto', 'pranzo', 'cena') e quanta
// gente c'è dentro. È la voce del calendario della sala e dell'elenco dei
// giorni pieni: una lettura sola, così le due cose non si contraddicono.
function giornoPerIlSoldOut(db, cfg, iso, oggi) {
  const blocco = giornoBloccato(db, iso);
  const servizi = serviziDelGiorno(cfg, iso);
  const righe = db.prepare(
    'SELECT persone FROM prenotazioni WHERE data = ? AND fuori_sala = 0 AND stato IN ' + dentro(STATI_VIVI)
  ).all(iso);
  return {
    data: iso,
    passato: iso < oggi,
    oggi: iso === oggi,
    chiuso: !servizi.length || (!!blocco && blocco.tipo !== 'pieno'),
    servizi,
    pieno: pienoDellaRiga(blocco),
    prenotazioni: righe.length,
    coperti: righe.reduce((n, r) => n + r.persone, 0),
  };
}

// I giorni pieni da oggi in avanti, ognuno con COSA è pieno e quanta gente ha
// dentro: per chi li deve mostrare. `giorniPieni` resta per le sole date.
function vociPiene(db, cfg, adesso = new Date()) {
  const oggi = comeData(adesso);
  return giorniPieni(db, adesso).map((iso) => giornoPerIlSoldOut(db, cfg, iso, oggi));
}

// `quanti` giorni di fila da `dal`: il calendario su cui la sala tocca i
// giorni da segnare.
function calendarioPieni(db, cfg, dal, quanti, adesso = new Date()) {
  const oggi = comeData(adesso);
  const [a, mese, g] = String(dal).split('-').map(Number);
  const giorni = [];
  for (let i = 0; i < quanti; i++) {
    giorni.push(giornoPerIlSoldOut(db, cfg, comeData(new Date(a, mese - 1, g + i, 12, 0, 0)), oggi));
  }
  return giorni;
}

// Segna pieno un giorno, o un suo servizio ('pranzo', 'cena'; vuoto o 'tutto'
// = tutto il giorno). Restituisce cosa è pieno DOPO, e `cambiato` dice se è
// successo qualcosa: segnare la cena di un giorno già pieno tutto non cambia
// niente, e chi ha premuto lo deve sapere.
// ⚠️ I due servizi segnati uno dopo l'altro diventano «tutto il giorno»: è la
// stessa cosa, e così la si toglie con un gesto solo.
function segnaPieno(db, iso, servizio = '') {
  const chiesto = SERVIZI.includes(servizio) ? servizio : 'tutto';
  const prima = servizioPieno(db, iso);
  const dopo = prima === 'tutto' || chiesto === 'tutto' || (prima && prima !== chiesto) ? 'tutto' : chiesto;
  db.prepare("INSERT INTO bot_chiusure (data, tipo, motivo, servizio) VALUES (?, 'pieno', '', ?) "
    + "ON CONFLICT(data) DO UPDATE SET tipo = 'pieno', servizio = excluded.servizio")
    .run(iso, dopo === 'tutto' ? '' : dopo);
  return { servizio: dopo, cambiato: dopo !== prima };
}

// ⚠️ Si toglie SOLO se era un sold out. Una chiusura per ferie non deve
// sparire perché qualcuno ha scritto «sold out no» sul giorno sbagliato.
// Con un servizio si riapre solo quello: di un giorno pieno tutto resta pieno
// l'altro. Vero se è cambiato qualcosa.
function togliPieno(db, iso, servizio = '') {
  const prima = servizioPieno(db, iso);
  if (!prima) return false;
  if (!SERVIZI.includes(servizio)) {
    return db.prepare("DELETE FROM bot_chiusure WHERE data = ? AND tipo = 'pieno'").run(iso).changes > 0;
  }
  if (prima === servizio) {
    return db.prepare("DELETE FROM bot_chiusure WHERE data = ? AND tipo = 'pieno'").run(iso).changes > 0;
  }
  if (prima !== 'tutto') return false;   // era pieno l'altro: questo era già aperto
  const altro = servizio === 'pranzo' ? 'cena' : 'pranzo';
  return db.prepare("UPDATE bot_chiusure SET servizio = ? WHERE data = ? AND tipo = 'pieno'").run(altro, iso).changes > 0;
}

// I turni di quel giorno dove ci stanno `persone`, già filtrati per preavviso.
//
// `opzioni.escludiId` toglie dal conto una prenotazione (chi sta spostando la
// propria). `opzioni.senzaPreavviso` salta l'anticipo minimo: chi ha GIÀ un
// tavolo e vuole solo spostarlo di un turno non è come chi prenota all'ultimo
// momento — il locale lo aspettava comunque.
function turniDisponibili(db, cfg, iso, persone, adesso, opzioni = {}) {
  const blocco = giornoBloccato(db, iso);
  const pieno = pienoDellaRiga(blocco);
  // Chiuso, o pieno tutto il giorno: niente da proporre.
  if (blocco && !SERVIZI.includes(pieno)) return [];
  // Con un'esperienza scelta valgono solo gli orari del servizio in cui vale
  // quel giorno: il business lunch non si propone il sabato sera.
  // Con un servizio solo segnato pieno si tolgono i SUOI orari: l'altro resta.
  const turni = turniAmmessi(cfg, iso, opzioni.esperienza, turniDelGiorno(cfg, iso))
    .filter((t) => !pieno || servizioDellOra(cfg, iso, t) !== pieno);
  if (!turni.length) return [];
  const oggi = comeData(adesso);
  const preavviso = opzioni.senzaPreavviso ? 0 : num(cfg.bot_preavviso_ore, 2) * 60;
  const adessoMin = adesso.getHours() * 60 + adesso.getMinutes();
  return turni.filter((t) => {
    // Un turno già cominciato non si propone mai, nemmeno spostando: si può
    // arrivare dieci minuti prima delle 20:00, non alle 20:30 per le 20:00.
    if (iso === oggi && inMinuti(t) < adessoMin) return false;
    if (iso === oggi && inMinuti(t) - adessoMin < preavviso) return false;
    return ciStanno(db, cfg, iso, t, persone, { escludiId: opzioni.escludiId });
  });
}

// ⚠️ Il cliente chiede un orario che il locale fa davvero, ma che non gli è
// stato proposto perché è pieno. `interpretaOra` guarda solo gli orari
// PROPOSTI, quindi restituiva «non ho capito» — e il bot partiva con la
// procedura degli equivoci, che alla seconda volta lo passa a una persona.
// Ma il bot ha capito benissimo: la risposta è «no», non «come, scusa?».
// Dire «non ho capito» a chi si è spiegato bene è il modo più veloce per
// far pensare che dall'altra parte non ci sia nessuno.
function oraNonProposta(db, cfg, dati, testo) {
  if (!dati.data) return null;
  const ora = interpretaOra(testo, turniDelGiorno(cfg, dati.data));
  if (!ora || (dati.turni || []).includes(ora)) return null;
  // Un orario in cui l'esperienza scelta non vale non è «pieno» né «troppo
  // tardi»: è un turno che per lui non c'è, e lo dice `oraSenzaTurno`.
  if (dati.esperienza && !ammessoPer(cfg, esperienzaDi(cfg, dati.esperienza), dati.data, ora)) return null;
  // Pieno e «troppo tardi» sono due no diversi, e al cliente servono distinti:
  // sul primo può scegliere un altro orario, sul secondo un altro giorno.
  return { ora, pieno: !ciStanno(db, cfg, dati.data, ora, dati.persone, { escludiId: dati.id }) };
}

// I prossimi giorni con almeno un turno libero, per proporre un menu.
// `opzioni.servizio`: solo i giorni con posto a QUEL servizio. `opzioni.tranne`:
// i giorni da saltare (quelli appena rifiutati dal cliente).
function giorniDisponibili(db, cfg, persone, adesso, quanti = 5, opzioni = {}) {
  const trovati = [];
  const massimo = num(cfg.bot_max_giorni, 60);
  const tranne = new Set(opzioni.tranne || []);
  for (let i = 0; i <= massimo && trovati.length < quanti; i++) {
    const iso = comeData(piuGiorni(adesso, i));
    if (tranne.has(iso)) continue;
    const turni = turniDisponibili(db, cfg, iso, persone, adesso, opzioni);
    if (opzioni.servizio ? turni.some((o) => servizioDellOra(cfg, iso, o) === opzioni.servizio) : turni.length) trovati.push(iso);
  }
  return trovati;
}

// ---------------------------------------------------------------------------
//  I testi
// ---------------------------------------------------------------------------

// ⚠️ {orari} dal 20 ottobre 2026 sono RIGHE («🍽️ Pranzo: …», «🌙 Cena: …»),
// non più un pezzo di frase (vedi «orariDetti»). Le frasi personalizzate prima
// hanno ancora «🕒 Siamo aperti {orari}.»: messe così darebbero «Siamo aperti
// 🍽️ Pranzo: …» con la cena a capo. Si sistemano qui, al momento di mandarle,
// e il testo salvato non si tocca (è del ristorante): la frase vecchia diventa
// «Siamo aperti:» con le righe sotto, e {orari} in mezzo a una riga va a capo.
// Senza orari la frase che li presenta sparisce tutta: non resta «Siamo
// aperti:» da solo.
function orariARighe(testo, valori) {
  const t = String(testo || '');
  if (!t.includes('{orari}')) return t;
  const sistemato = t.replace(/(?:🕒[ \t]*)?Siamo aperti[ \t]*:?[ \t]*\n?[ \t]*\{orari\}\.?/g, 'Siamo aperti:\n{orari}');
  if (!String((valori && valori.orari) || '').trim()) {
    return sistemato.replace(/Siamo aperti:\n\{orari\}[^\n]*\n?/g, '').replace(/[^\n]*\{orari\}[^\n]*\n?/g, '');
  }
  return sistemato.replace(/([^\s])[ \t]*\{orari\}/g, '$1\n{orari}').replace(/\{orari\}\./g, '{orari}');
}

// ⚠️ La frase del richiamo personalizzata prima del 20 ottobre 2026 ha ancora
// «Eravamo rimasti a {cosa}»: con le voci di COSA_MANCA non è italiano («a
// quale esperienza preferisci», «a l'orario»). Si sistema al momento di
// mandarla, come gli orari; il testo salvato resta del ristorante.
const conCosaSistemata = (t) => t.replace(/Eravamo rimasti a \{cosa\}/g, 'Ti stavo chiedendo {cosa}');

// ⚠️ «Perfetto daniele» (24 novembre 2026, dal titolare): il nome arriva come
// il cliente l'ha battuto su WhatsApp. Se non ha messo NEMMENO una maiuscola
// gliele mettiamo noi, alle iniziali; se ne ha messa anche una sola lo ha
// scritto come voleva («Rossi & figli», «McDonald», «de Rossi») e non si
// tocca. Solo quando lo si DICE (qui sotto, e nell'email): in archivio resta
// com'è, e la ricerca e la rubrica non cambiano.
function comeNome(t) {
  const s = String(t == null ? '' : t).trim();
  return /\p{Lu}/u.test(s) ? s : s.replace(/(^|[\s'’-])(\p{Ll})/gu, (tutto, prima, lettera) => prima + lettera.toUpperCase());
}

// «LINK», «mandami il collegamento», «non mi è arrivata l'email»: chi deve
// pagare e l'email col pulsante non la trova. Vale solo per chi ha un pagamento
// aperto (lo controlla chi chiama): per tutti gli altri è una frase qualunque.
function chiedeIlCollegamento(testo) {
  const t = normalizza(testo).replace(/[’']/g, ' ').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (/\b(link|collegamento)\b/.test(t) && t.split(' ').length <= 8) return true;
  return /\b(e ?mail|mail|posta)\b/.test(t)
    && /\b(non (mi |ci )?(e |ho |l ho |la )?(arrivat\w*|ricevut\w*|trov\w*|ved\w*)|non c e|niente|nessuna|dov e|dove)\b/.test(t);
}

function riempi(testo, valori) {
  const pieno = conCosaSistemata(orariARighe(testo, valori)).replace(/\{(\w+)\}/g, (intero, chiave) => {
    const v = valori[chiave];
    if (v === undefined || v === null) return intero;
    return (chiave === 'nome' || chiave === 'cognome') && typeof v === 'string' ? comeNome(v) : String(v);
  });
  // Un segnaposto lasciato vuoto (il nome dell'assistente, per esempio) lascia
  // dietro di sé uno spazio doppio o una virgola appesa. Sono i dettagli da
  // cui si capisce che dall'altra parte c'è una macchina, e costa due righe
  // evitarli: «Sono  l'assistente virtuale di» si nota subito.
  return pieno
    .split('\n')
    .map((riga) => riga.replace(/[ \t]{2,}/g, ' ').replace(/\s+([,.;:!?])/g, '$1')
      // «Grazie, .» con il nome vuoto diventava «Grazie,.»: la virgola prima
      // di un punto non sta mai bene.
      .replace(/,([.!?])/g, '$1').trimEnd())
    .join('\n');
}

// Il numero di telefono è l'unico dato del riepilogo che può non esserci: il
// locale può aver spento la domanda, o il cliente può non aver risposto. Quindi
// la sua riga non si può lasciare scritta com'è — resterebbe un «📞» che non
// dice niente — e non si può nemmeno appendere in fondo al messaggio, dove
// finirebbe sotto la domanda di conferma, cioè dopo la riga che chiude il
// discorso. Si lavora sul testo PRIMA dei segnaposto: così la riga si toglie
// tutta quando il numero non c'è.
const SEGNAPOSTI_DATI = ['{data}', '{ora}', '{persone}', '{nome}', '{cognome}'];

// Le righe di una frase che vengono PRIMA della prima domanda: da quella col
// punto di domanda in giù (compreso il suo «(esempio: 2)») resta fuori. Serve
// alla frase di RICOMINCIA, che sta sopra una presentazione con la sua
// domanda. Se non resta niente, chi la usa mette quella predefinita.
function primaDellaDomanda(testo) {
  const righe = String(testo || '').split('\n');
  const domanda = righe.findIndex((r) => r.includes('?'));
  return (domanda < 0 ? righe : righe.slice(0, domanda)).join('\n').trim();
}

// ⚠️ «📝 Note:» da sola, senza niente dopo, sembra un guasto. Una riga che
// contiene SOLO segnaposto vuoti si toglie tutta. «Solo»: se sulla stessa riga
// ce n'è anche uno pieno la riga resta, sennò si porterebbe via del testo vero.
function senzaRigheVuote(testo, valori) {
  return orariARighe(testo, valori).split('\n').filter((riga) => {
    const chiavi = (riga.match(/\{(\w+)\}/g) || []).map((x) => x.slice(1, -1));
    if (!chiavi.length) return true;
    return chiavi.some((k) => String(valori[k] == null ? '' : valori[k]).trim() !== '');
  }).join('\n');
}

// L'esempio sotto «me lo riscrivi in un altro modo?» (`bot_t_riscrivi`),
// adatto alla domanda rimasta in sospeso. Dove si può, preso da quello che il
// bot ha appena proposto: un giorno dell'elenco, un orario dei turni. '' dove
// un esempio non aiuta, e la riga allora non esce (vedi `senzaRigheVuote`).
const ESEMPI_FISSI = {
  servizio: 'Per esempio «pranzo» oppure «cena».',
  sposta_servizio: 'Per esempio «pranzo» oppure «cena».',
  esperienza: 'Per esempio il numero: «1».',
  persone: 'Per esempio «4».',
  scelta: 'Per esempio «1» per un tavolo, «2» per un evento.',
  nome: 'Per esempio «Mario Rossi».',
  nome_altro: 'Per esempio «Mario Rossi».',
  nome_nuovo: 'Per esempio «Mario Rossi».',
  telefono: 'Per esempio «333 123 4567».',
  telefono_altro: 'Per esempio «333 123 4567».',
  email: 'Per esempio «nome@esempio.it».',
  conferma: 'Rispondi SÌ oppure NO.',
  sposta_conferma: 'Rispondi SÌ oppure NO.',
  annulla_conferma: 'Rispondi SÌ oppure NO.',
};
const ESEMPI_FISSI_INGLESI = {
  servizio: 'For example “lunch” or “dinner”.',
  sposta_servizio: 'For example “lunch” or “dinner”.',
  esperienza: 'For example the number: “1”.',
  persone: 'For example “4”.',
  scelta: 'For example “1” for a table, “2” for an event.',
  nome: 'For example “John Smith”.',
  nome_altro: 'For example “John Smith”.',
  nome_nuovo: 'For example “John Smith”.',
  telefono: 'For example “333 123 4567”.',
  telefono_altro: 'For example “333 123 4567”.',
  email: 'For example “name@example.com”.',
  conferma: 'Reply YES or NO.',
  sposta_conferma: 'Reply YES or NO.',
  annulla_conferma: 'Reply YES or NO.',
};
function esempioPer(passo, d = {}, adesso = new Date()) {
  if (['giorno', 'sposta_giorno', 'attesa_offerta'].includes(passo)) {
    const giorni = (Array.isArray(d.giorni) ? d.giorni : []).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x)));
    const comeGiorno = (iso) => { const [a, m, g] = iso.split('-').map(Number); return new Date(a, m - 1, g); };
    const primo = giorni.length ? comeGiorno(giorni[0]) : piuGiorni(adesso, 3);
    const altro = giorni.length > 1 ? comeGiorno(giorni[giorni.length - 1]) : piuGiorni(adesso, 10);
    if (linguaInCorso === 'en') return `For example “${GIORNI_INGLESI[primo.getDay()]}” or “${altro.getDate()} ${MESI_INGLESI[altro.getMonth()]}”.`;
    return `Per esempio «${NOMI_GIORNI[primo.getDay()]}» oppure «${altro.getDate()} ${NOMI_MESI[altro.getMonth()]}».`;
  }
  if (passo === 'ora' || passo === 'sposta_ora') {
    const turno = (Array.isArray(d.turni) ? d.turni : []).find((x) => /^\d{1,2}:\d{2}$/.test(String(x)));
    return dico(`Per esempio «${turno || '20:30'}».`, `For example “${turno || '20:30'}”.`);
  }
  return (linguaInCorso === 'en' ? ESEMPI_FISSI_INGLESI : ESEMPI_FISSI)[passo] || '';
}

// La riga dell'esperienza nel riepilogo, per chi ha riscritto la frase prima
// che il segnaposto esistesse: come `colTelefono`, sotto l'ultima riga coi dati.
function conEsperienza(testo, esperienza) {
  const righe = String(testo || '').split('\n');
  if (!esperienza || righe.some((r) => r.includes('{esperienza}'))) return righe.join('\n');
  let dove = -1;
  righe.forEach((r, i) => { if (SEGNAPOSTI_DATI.some((sp) => r.includes(sp))) dove = i; });
  if (dove === -1) righe.push('🍽️ {esperienza}');
  else righe.splice(dove + 1, 0, '🍽️ {esperienza}');
  return righe.join('\n');
}

function colTelefono(testo, numero) {
  const righe = String(testo || '').split('\n');
  if (righe.some((r) => r.includes('{telefono}'))) {
    return numero ? righe.join('\n') : righe.filter((r) => !r.includes('{telefono}')).join('\n');
  }
  if (!numero) return righe.join('\n');
  // Il testo è modificabile dal locale: chi l'ha riscritto prima che questo
  // segnaposto esistesse non ce l'ha. Il numero va comunque INSIEME agli altri
  // dati — sotto l'ultima riga che ne contiene uno — e non in coda al
  // messaggio, dove finirebbe dopo la domanda.
  let dove = -1;
  righe.forEach((r, i) => { if (SEGNAPOSTI_DATI.some((sp) => r.includes(sp))) dove = i; });
  if (dove === -1) righe.push('📞 {telefono}');
  else righe.splice(dove + 1, 0, '📞 {telefono}');
  return righe.join('\n');
}

// Come si scrive un cliente nei messaggi a chi lavora in sala.
//
// ⚠️ Il COGNOME per primo. In un ristorante una prenotazione è «il tavolo
// Rossi»: è il cognome che si cerca sul foglio, che si chiama ad alta voce e
// che il cliente dice arrivando. Scrivere «Daniele» in un avviso obbliga chi
// legge a cercare fra i nomi propri, che in una serata sono tutti uguali.
// Il nome resta comunque, dopo: serve a distinguere due Rossi.
function nomeInSala(p) {
  const cognome = String((p && p.cognome) || '').trim();
  const nome = String((p && p.nome) || '').trim();
  const insieme = [cognome, nome].filter(Boolean).join(' ');
  return insieme || 'senza nome';
}

// Chi ha chiesto di essere lasciato in pace. Va chiesto PRIMA di ogni messaggio
// che parte da noi e che il cliente non ha sollecitato — la richiesta di
// recensione oggi, il promemoria domani.
// Lo stesso numero può arrivare scritto in cinque modi: «+39 333 1234567»,
// «3331234567», «393331234567». Vanno ridotti a una forma sola, o il confronto
// fallisce proprio quando conta.
function numeroConfrontabile(valore) {
  let n = String(valore || '').replace(/\D/g, '');
  if (n.startsWith('00')) n = n.slice(2);
  if (/^3\d{8,9}$/.test(n)) n = '39' + n;   // numero italiano senza prefisso
  return n;
}

// Il numero DELLA CHAT, quando la chat ne ha davvero uno.
//
// ⚠️ Serve perché la spunta «chiedi il numero di telefono» decideva due cose
// diverse: se CHIEDERLO al cliente, e se AVERLO in archivio. Spenta, la sala
// restava senza recapito — e per richiamare chi non si presenta, o avvisare
// che il forno si è rotto, il numero serve. Ma il cliente non l'ha nascosto:
// lo sta dicendo mentre scrive, perché scrive da lì.
//
// Da un indirizzo `@lid` NON si ricava niente: le sue cifre sono un
// identificativo interno di WhatsApp, e scriverle come telefono riempirebbe la
// rubrica di codici che non chiamano nessuno. Da un gruppo nemmeno: un gruppo
// non è una persona. In tutti e due i casi torna stringa vuota — meglio nessun
// numero che un numero falso, che qualcuno prima o poi prova a chiamare.
function numeroDallaChat(chiave) {
  const s = String(chiave || '').trim();
  if (!s || /@lid/i.test(s) || /@g\.us/i.test(s)) return '';
  const n = numeroConfrontabile(s.split('@')[0]);
  return (n.length >= 8 && n.length <= 14) ? n : '';
}

// ---------------------------------------------------------------------------
//  Il pagamento della prenotazione
// ---------------------------------------------------------------------------

// Da euro scritti a mano a centesimi interi.
//
// ⚠️ Il locale scrive «12,50» o «12.50», e con la virgola `Number()` restituisce
// NaN — che diventerebbe zero, cioè un pagamento che non si chiede mai, senza
// nessun errore da nessuna parte. Il guasto silenzioso peggiore: l'impostazione
// dice 12,50 e il bot non chiede niente.
//
// L'arrotondamento è al centesimo, e serve: 0,1 + 0,2 in virgola mobile non fa
// 0,3, e su una somma di soldi un centesimo che balla è una discussione.
function inCentesimi(valore) {
  const t = String(valore == null ? '' : valore).trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(t)) return 0;
  return Math.round(parseFloat(t) * 100);
}

// ⚠️ IL PREZZO STA NELL'ESPERIENZA (24 novembre 2026, dal titolare): «nelle
// esperienze il costo a persona: essendo diversi non posso definirlo nella
// sezione pagamenti», e «quello che stabilisce quale esperienza deve pagare è
// il campo PAGA che è già presente». La regola, una sola:
//   · locale CON esperienze → paga chi sceglie un'esperienza con la spunta
//     «Paga» e un prezzo: al suo prezzo, obbligatorio. Senza spunta — o senza
//     esperienza, come a una festa col solo tavolo — non si paga. L'interruttore
//     e il prezzo di Pagamenti qui non contano: decide la spunta;
//   · locale SENZA esperienze → l'interruttore, il prezzo e l'obbligo di
//     Pagamenti, come è sempre stato: iStudio la usano anche locali che le
//     esperienze non le hanno.
// Modo (a persona o a prenotazione), percentuale e tempo sono di Pagamenti,
// uguali per tutti. Torna { prezzo (in centesimi), obbligatorio } o null.
// (Per mezza giornata, il 24, l'esperienza ha avuto una percentuale sua,
// sempre a persona: vedi `prezziNelleEsperienze` nel server.)
function regolaDelPagamento(cfg, esperienza = '') {
  const scritte = esperienzeScritte(cfg);
  if (!scritte.length) {
    if (!boolDi(cfg.bot_pagamento_attivo)) return null;
    return { prezzo: inCentesimi(cfg.bot_pagamento_prezzo), obbligatorio: boolDi(cfg.bot_pagamento_obbligatorio) };
  }
  const nome = normalizza(esperienza);
  const e = nome ? scritte.find((x) => normalizza(x.nome) === nome) : null;
  if (!e || e.paga !== true || inCentesimi(e.prezzo) <= 0) return null;
  return { prezzo: inCentesimi(e.prezzo), obbligatorio: e.facoltativo !== true };
}
// C'è un pagamento da seguire? Lo chiedono i lavori che parlano con Stripe.
// ⚠️ Anche l'interruttore di Pagamenti, in un locale con le esperienze: lì non
// decide chi paga, ma un pagamento aperto prima va seguito fino in fondo.
function pagamentoInUso(cfg) {
  return boolDi(cfg.bot_pagamento_attivo) || esperienzeScritte(cfg).some((e) => e.paga === true && inCentesimi(e.prezzo) > 0);
}

// Quanto si deve pagare, in centesimi.
//
//   totale  = prezzo × persone (o × 1, se l'importo è a prenotazione)
//   adesso  = totale × percentuale
//   resto   = quello che si salderà al ristorante
//
// Il «resto» non è un di più da mostrare: è la riga che evita la discussione
// all'arrivo — «ma io avevo già pagato». Con il 100% non c'è, e non si scrive.
function importoDaPagare(cfg, persone, esperienza = '') {
  const regola = regolaDelPagamento(cfg, esperienza);
  if (!regola) return { totale: 0, adesso: 0, resto: 0 };
  const quanti = String(cfg.bot_pagamento_modo || 'persona') === 'prenotazione'
    ? 1 : Math.max(num(persone, 0), 0);
  const totale = regola.prezzo * quanti;
  // La percentuale si tiene fra 0 e 100: sopra il 100 si chiederebbe più di
  // quanto il locale ha scritto come prezzo, e nessuno lo vorrebbe.
  const perc = Math.min(Math.max(num(cfg.bot_pagamento_percentuale, 100), 0), 100);
  const adesso = Math.round(totale * perc / 100);
  return { totale, adesso, resto: Math.max(totale - adesso, 0) };
}

// ⚠️ Stripe non addebita meno di mezzo euro, e non lascia scadere una sessione
// prima di mezz'ora né dopo 24 ore. Sono vincoli suoi, non nostri: metterli qui
// vuol dire che il pannello può rifiutare una configurazione impossibile PRIMA
// che ci sbatta contro il primo cliente.
const MINIMO_ADDEBITO = 50;          // centesimi
const MINUTI_MINIMI = 30;
const MINUTI_MASSIMI = 24 * 60;

// Quanto tempo ha il cliente, in minuti, tenuto dentro i limiti di Stripe.
function minutiPerPagare(cfg) {
  return Math.min(Math.max(num(cfg.bot_pagamento_minuti, MINUTI_MINIMI), MINUTI_MINIMI), MINUTI_MASSIMI);
}

// Il momento in cui il posto torna libero, scritto come lo scrive SQLite
// («aaaa-mm-gg hh:mm:ss», ora locale) così si confronta con le altre date
// dell'archivio senza conversioni.
function scadenzaPagamento(cfg, adesso = new Date()) {
  return comeOrario(new Date(adesso.getTime() + minutiPerPagare(cfg) * 60000));
}

// Un momento scritto come lo scrive SQLite: «aaaa-mm-gg hh:mm:ss», ora locale.
//
// ⚠️ Sta separata da `scadenzaPagamento` perché serve anche per dire «adesso», e
// lì il minimo dei 30 minuti NON va applicato. Riusando l'altra, «adesso»
// diventava mezz'ora nel futuro e le prenotazioni scadevano appena nate: il
// posto tornava libero prima che il cliente potesse aprire il link.
function comeOrario(quando) {
  const due = (n) => String(n).padStart(2, '0');
  return `${quando.getFullYear()}-${due(quando.getMonth() + 1)}-${due(quando.getDate())} `
    + `${due(quando.getHours())}:${due(quando.getMinutes())}:${due(quando.getSeconds())}`;
}

// Un importo in centesimi, scritto come lo legge un italiano: «12,50 €».
function euro(centesimi) {
  return (Math.round(num(centesimi, 0)) / 100).toFixed(2).replace('.', ',') + ' €';
}

// Serve un pagamento per questa prenotazione?
//
// ⚠️ Con l'importo a zero NON si chiede niente e si conferma subito. Un link da
// zero euro Stripe lo rifiuta, e il cliente resterebbe appeso a una pagina che
// non funziona — con il tavolo tenuto fermo fino alla scadenza, per niente.
function serveIlPagamento(cfg, persone, esperienza = '') {
  return importoDaPagare(cfg, persone, esperienza).adesso >= MINIMO_ADDEBITO;
}

// Il pagamento BLOCCA la prenotazione?
//
// ⚠️ Sono due domande diverse, e tenerle separate è tutto il senso di questa
// funzione. «C'è qualcosa da pagare?» decide se mandare il collegamento.
// «Blocca?» decide se il tavolo è prenotato o no nel frattempo. Prima erano la
// stessa cosa, e volerne una senza l'altra non si poteva.
//
// Facoltativo vuol dire: il tavolo è prenotato SUBITO, la caparra è un invito.
// Niente scadenza, niente posto che torna libero — e quindi niente di quello
// che, in questo pezzo di programma, può togliere un tavolo a qualcuno.
function pagamentoObbligatorio(cfg, esperienza = '') {
  // Lo dice la regola: l'esperienza, se il locale le ha; sennò Pagamenti.
  // ⚠️ Senza esperienze risponde la tendina di Pagamenti ANCHE a pagamento
  // spento, com'è sempre stato: di partenza è «obbligatorio», e chi accende il
  // pagamento non deve trovarsi con i tavoli non tenuti. Se si paga davvero lo
  // dice `serveIlPagamento`; le due domande restano due.
  if (!esperienzeScritte(cfg).length) return boolDi(cfg.bot_pagamento_obbligatorio);
  const regola = regolaDelPagamento(cfg, esperienza);
  return !!regola && regola.obbligatorio;
}

// Questa prenotazione nasce «in attesa» (e quindi può scadere) oppure
// confermata? È l'unica riga che lo decide, e la usano sia il motore sia le
// prove: due posti che rispondono a questa domanda finirebbero per rispondere
// in modo diverso.
function bloccaLaPrenotazione(cfg, persone, esperienza = '') {
  return serveIlPagamento(cfg, persone, esperienza) && pagamentoObbligatorio(cfg, esperienza);
}

// Da «2026-09-02 20:30:00» a «20:30». Al cliente si dice l'ora, non la data:
// la scadenza è sempre di oggi o al massimo di domani, e una data intera in
// mezzo a un messaggio breve si legge peggio.
function oreEMinuti(quando) {
  const m = String(quando || '').match(/(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : '';
}

// I posti tenuti da chi non ha pagato in tempo tornano liberi.
//
// ⚠️ Torna le righe liberate, non un conto: chi chiama deve poter avvisare
// quelle persone. Liberare un tavolo senza dirlo a chi credeva di averlo è il
// modo più rapido di ritrovarselo alla porta.
//
// Lo stato finale è «annullata» e non uno nuovo: tutto il resto del programma
// sa già cosa farsene di una annullata, mentre uno stato sconosciuto verrebbe
// contato come viva da qualche query dimenticata. Che sia scaduta invece che
// disdetta si vede da `importo_dovuto > 0` con `pagato_at` vuoto.
function liberaScadute(db, adesso = new Date()) {
  const ora = comeOrario(adesso);
  const scadute = db.prepare(
    "SELECT * FROM prenotazioni WHERE stato = 'attesa_pagamento' "
    + 'AND pagamento_scade_at IS NOT NULL AND pagamento_scade_at <= ?'
  ).all(ora);
  if (!scadute.length) return [];
  const chiudi = db.prepare(
    "UPDATE prenotazioni SET stato = 'annullata', annullata_at = datetime('now','localtime') WHERE id = ?"
  );
  db.transaction((righe) => { for (const r of righe) chiudi.run(r.id); })(scadute);
  return scadute;
}

// «Questa ha pagato». La usano sia Stripe sia la persona che spunta a mano, e
// `da` dice quale dei due: è la prima domanda che ci si fa quando i conti non
// tornano.
//
// ⚠️ Ricontrolla che i posti ci siano ANCORA. Un pagamento arrivato un istante
// dopo la scadenza troverebbe il tavolo già dato a un altro, e confermarlo in
// silenzio vorrebbe dire due tavoli sullo stesso posto. Se non ci stanno più,
// non conferma: lo dice, e resta un incasso da restituire — che è una decisione
// di una persona, non del programma.
// `incassato` è quanto è stato pagato DAVVERO, in centesimi, quando lo si sa —
// Stripe lo dice. Serve perché fra il momento in cui il collegamento è stato
// creato e il momento in cui il cliente paga può essere cambiato qualcosa: il
// prezzo nelle impostazioni, o le persone della prenotazione. Senza, la riga
// direbbe «incassati 360 €» su un pagamento da 120: una bugia sui soldi,
// scritta in sala, che nessuno può smentire senza aprire Stripe.
function segnaPagata(db, cfg, id, da = 'mano', adesso = new Date(), incassato = null) {
  const p = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(id);
  if (!p) return { ok: false, motivo: 'non c\'è' };
  // ⚠️ Già confermata NON vuol più dire «già pagata». Col pagamento
  // FACOLTATIVO il tavolo nasce confermato e la caparra arriva dopo — o non
  // arriva affatto. Uscendo di qui senza scrivere niente, quel versamento
  // sparirebbe: incassato su Stripe e invisibile in sala, che è il modo più
  // sicuro di litigare con un cliente all'arrivo.
  //
  // I posti non si ricontrollano: li sta già tenendo, è confermata. Il
  // controllo serve a chi era in attesa, dove il posto poteva essere andato a
  // un altro nel frattempo.
  if (p.stato === 'confermata' || p.stato === 'presentata') {
    if (p.pagato_at) return { ok: true, gia: true, prenotazione: p };
    db.prepare(
      "UPDATE prenotazioni SET pagato_at = datetime('now','localtime'), pagata_da = ?, "
      + 'importo_dovuto = ? WHERE id = ?'
    ).run(String(da || 'mano'), quantoDavvero(p, incassato), id);
    return {
      ok: true,
      // Chi legge deve poter dire cose diverse nei due casi: qui il tavolo era
      // già suo, e annunciargli «prenotazione CONFERMATA» sarebbe una notizia
      // che ha già avuto mezz'ora fa.
      eraGiaConfermata: true,
      prenotazione: db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(id),
    };
  }
  // ⚠️ I posti che sta GIÀ tenendo non contano contro di lei — e la condizione
  // era scritta al rovescio: chi era ancora in attesa (quindi già contato fra
  // gli occupati) risultava senza posto, e chi era scaduto (quindi non contato)
  // veniva confermato sopra il tavolo di un altro. Esattamente il caso che
  // questa funzione esiste per impedire. Escluderla per id fa le due cose
  // giuste insieme: in attesa non conta contro se stessa, scaduta non contava
  // comunque.
  const posto = postoPer(db, cfg, p.data, p.ora, p.persone, { escludiId: p.id, preferito: p.tavolo });
  if (!posto.ok) {
    return { ok: false, motivo: 'niente posto', prenotazione: p };
  }
  db.prepare(
    "UPDATE prenotazioni SET stato = 'confermata', pagato_at = datetime('now','localtime'), "
    + 'pagata_da = ?, importo_dovuto = ?, annullata_at = NULL, tavolo = ? WHERE id = ?'
  ).run(String(da || 'mano'), quantoDavvero(p, incassato),
    posto.tavolo === null ? p.tavolo : tavoloCheResta(db, cfg, p.data, p.ora, p.tavolo, p.id), id);
  return { ok: true, prenotazione: db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(id) };
}

// Quanto è entrato davvero. Se non lo sappiamo — la spunta a mano, dove non
// c'è nessuno a dircelo — resta quello che avevamo chiesto: è l'unica cifra di
// cui disponiamo, e inventarne un'altra sarebbe peggio.
function quantoDavvero(p, incassato) {
  const n = Math.round(num(incassato, -1));
  return n >= 0 ? n : p.importo_dovuto;
}

// Che chiave di Stripe è questa?
//
// ⚠️ La cosa che conta più di tutte è `prova`. Stripe dà due chiavi: una vera e
// una di prova. Un ristorante lasciato per sbaglio in prova incasserebbe
// pagamenti che NON ESISTONO, e nessuno se ne accorgerebbe fino all'estratto
// conto. Va riconosciuto da solo e scritto grosso ovunque.
//
// `forma` è solo un controllo della forma: che cominci come una chiave di
// Stripe. Non dice che sia valida — quello lo può dire solo Stripe — ma prende
// l'errore di incollatura, che è il più frequente.
function chiaveStripe(cfg) {
  const k = String((cfg || {}).bot_pagamento_chiave || '').trim();
  return {
    presente: k.length > 0,
    forma: /^(rk|sk)_(test|live)_[A-Za-z0-9]{8,}$/.test(k),
    prova: /^(rk|sk)_test_/.test(k),
    // La chiave PUBBLICABILE («pk_…»): è una chiave di Stripe vera, ma è
    // quella sbagliata — serve a un sito per mostrare un modulo, non a creare
    // un pagamento. Si riconosce per dirlo chiaro a chi l'ha incollata (24
    // novembre 2026: «non sembra una chiave di Stripe» non lo aiutava).
    pubblicabile: /^pk_(test|live)_/.test(k),
    coda: k ? k.slice(-4) : '',
  };
}

// Il pezzo dell'email che parla di soldi.
//
// ⚠️ È UN pezzo che cambia, dentro UN testo solo, invece di due email diverse.
// Il riepilogo è lo stesso in tutti e due i momenti — quando la prenotazione
// nasce e quando viene pagata — e l'unica cosa che cambia è cosa si dice del
// pagamento. Con due testi separati, chi ne corregge uno lascia l'altro
// indietro, e il cliente riceve due email che si somigliano ma non si dicono
// le stesse cose.
//
// Senza pagamento torna stringa vuota, e il riepilogo resta pulito: nessuna
// riga che parla di soldi dove soldi non ce ne sono.
// I FATTI del pagamento di una prenotazione, senza le parole (24 novembre
// 2026). Li usano il testo qui sotto e il riquadro dell'email in HTML (il
// pulsante «Paga ora», nel server): tre casi, e chi li decide è uno solo —
// sennò il testo e il riquadro finirebbero per dire due cose diverse.
//   · 'ricevuto' — ha pagato (lo dice `pagato_at`, NON lo stato);
//   · 'acconto'  — confermata ma non pagata: la caparra facoltativa;
//   · 'attesa'   — il tavolo non è suo finché non paga.
// Importi in centesimi. null se non c'è niente da pagare.
function fattiDelPagamento(p) {
  if (!p || !p.importo_dovuto) return null;
  const caso = p.pagato_at ? 'ricevuto' : (p.stato === 'confermata' || p.stato === 'presentata') ? 'acconto' : 'attesa';
  return {
    caso,
    adesso: p.importo_dovuto,
    resto: p.importo_totale > p.importo_dovuto ? p.importo_totale - p.importo_dovuto : 0,
    scade: caso === 'attesa' && p.pagamento_scade_at ? oreEMinuti(p.pagamento_scade_at) : '',
  };
}

function bloccoPagamento(p, link) {
  if (!p || !p.importo_dovuto) return '';
  const resto = p.importo_totale > p.importo_dovuto
    ? `Il resto — ${euro(p.importo_totale - p.importo_dovuto)} — si salda al ristorante.` : '';
  // ⚠️ «Ricevuto» lo dice `pagato_at`, NON lo stato. Col pagamento facoltativo
  // il tavolo nasce confermato senza che nessuno abbia versato niente:
  // guardando lo stato, l'email avrebbe ringraziato per un acconto mai
  // arrivato. Fra tutti i modi di sbagliare, questo è quello che il cliente
  // porta al ristorante stampato.
  if (p.pagato_at) {
    return `💳 Pagamento ricevuto: ${euro(p.importo_dovuto)}\n` + (resto ? resto + '\n' : '');
  }
  // Confermata ma non pagata: è la caparra facoltativa. Il tavolo È suo, e
  // quella è la prima cosa da dire — cominciare dai soldi trasformerebbe un
  // invito in una richiesta.
  if (p.stato === 'confermata' || p.stato === 'presentata') {
    const inviti = [`✅ Il tavolo è tuo: non devi fare altro.`];
    if (link) {
      inviti.push(`Se vuoi, puoi lasciare fin d'ora un acconto di ${euro(p.importo_dovuto)}:`);
      inviti.push(`👉 ${link}`);
    }
    if (resto) inviti.push(resto);
    return inviti.join('\n') + '\n';
  }
  const righe = [
    '⚠️ Il tavolo NON è ancora prenotato: lo diventa appena riceviamo il pagamento.',
    `💳 Da pagare adesso: ${euro(p.importo_dovuto)}`,
  ];
  if (link) righe.push(`👉 Paga qui: ${link}`);
  if (p.pagamento_scade_at) righe.push(`Hai tempo fino alle ${oreEMinuti(p.pagamento_scade_at)}.`);
  if (resto) righe.push(resto);
  return righe.join('\n') + '\n';
}

// Gli stati che «tengono il posto»: la prenotazione esiste e va contata.
//
// ⚠️ È un elenco esplicito, e sta scritto UNA volta sola. Prima la stessa
// condizione era ripetuta dentro nove query — `stato IN ('confermata',
// 'presentata')` — e con uno stato nuovo se ne sarebbero aggiornate sette,
// accorgendosi delle altre due un sabato sera, col locale che risulta libero e
// non lo è.
//
// «attesa_pagamento» sta qui dentro di proposito: chi deve ancora pagare TIENE
// il posto. Se non lo tenesse, due persone potrebbero pagare per lo stesso
// ultimo tavolo, e una andrebbe rimborsata — molto peggio di un posto fermo
// mezz'ora. È il tempo limite a rendere accettabile tenerlo.
const STATI_VIVI = ['confermata', 'presentata', 'attesa_pagamento'];

// Quelli su cui si può ancora agire: annullare, spostare. «presentata» non c'è,
// a cena finita non si sposta più niente.
const STATI_TOCCABILI = ['confermata', 'attesa_pagamento'];

// La forma per le query: dentro(STATI_VIVI) → "('confermata','presentata',…)"
const dentro = (elenco) => '(' + elenco.map((x) => `'${x}'`).join(',') + ')';

function segnaBasta(db, chiave, numero) {
  db.prepare('INSERT OR REPLACE INTO bot_stop (chiave, numero) VALUES (?, ?)')
    .run(String(chiave || ''), numeroConfrontabile(numero));
}

// Si guarda per indirizzo E per numero: la stessa persona può aver scritto da
// una chat «@lid» e comparire altrove col numero, e basta che UNA delle due
// combaci perché quel «basta» valga.
function haDettoBasta(db, chiave, numero) {
  const righe = db.prepare('SELECT chiave, numero FROM bot_stop').all();
  const c = String(chiave || '');
  const n = numeroConfrontabile(numero);
  return righe.some((r) => (c && r.chiave === c)
    || (n && r.numero && numeroConfrontabile(r.numero) === n));
}

// ---------------------------------------------------------------------------
//  Domande frequenti e frasi non capite
// ---------------------------------------------------------------------------

function cercaFaq(db, testo) {
  const t = normalizza(testo);
  if (!t) return null;
  const righe = db.prepare('SELECT id, parole, risposta FROM bot_faq').all();
  for (const r of righe) {
    const parole = String(r.parole).split(',').map((p) => normalizza(p)).filter(Boolean);
    for (const p of parole) {
      if (new RegExp(`(^|\\W)${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(t)) {
        db.prepare('UPDATE bot_faq SET usi = usi + 1 WHERE id = ?').run(r.id);
        return r.risposta;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
//  Gli eventi (12 novembre 2026)
// ---------------------------------------------------------------------------
//  Dal titolare: «informare i clienti che possiamo organizzare eventi… una
//  prima domanda dove chiediamo se vuoi prenotare oppure organizzare un evento;
//  se scrivono eventi il bot risponde con un testo e un link… che nel pannello
//  può essere attivato o disattivato». Deciso con lui:
//   - la scelta («1. Prenotare un tavolo  2. Organizzare un evento») si chiede
//     SOLO a chi non ha ancora detto cosa vuole: un saluto, una domanda su
//     altro. «Vorrei prenotare per 4 sabato» va dritto alla prenotazione, e
//     chi ha già un tavolo riceve il suo promemoria, come sempre;
//   - a chi sceglie gli eventi (o li nomina nel primo messaggio): il testo col
//     collegamento, e la conversazione si chiude lì — «se vuoi anche prenotare
//     un tavolo, scrivimi pure». Niente persona da disturbare;
//   - ogni richiesta si segna, per il report («Hanno chiesto degli eventi»);
//   - UN interruttore: spento — o senza un collegamento vero — non c'è niente
//     di tutto questo, e il bot è quello di prima.
function eventiAccesi(cfg) {
  return boolDi(cfg.bot_eventi_attivo) && !!linkDiMenu(cfg.bot_eventi_link);
}
// Le parole che portano agli eventi le sceglie il locale (`bot_eventi_parole`):
// «evento, eventi» di partenza. Parola intera: «eventualmente» non è un evento.
function parlaDiEventi(cfg, testo) {
  const t = ` ${normalizza(testo).replace(/[^a-z0-9]+/g, ' ').trim()} `;
  return elencoParole(cfg.bot_eventi_parole || PREDEFINITI.bot_eventi_parole)
    .map((x) => x.replace(/[^a-z0-9]+/g, ' ').trim()).filter(Boolean)
    .some((x) => t.includes(` ${x} `));
}
// ---------------------------------------------------------------------------
// Le festività, col collegamento (25 novembre 2026, dal titolare: «crea una
// cosa del genere — come gli eventi — per puntare al sito per le festività di
// Natale, con tanto di link; chiamala sezione "Festività"»). Accese, e con un
// collegamento vero: la voce delle feste nella prima domanda c'è anche senza
// menu delle feste prenotabili in chat, e chi la sceglie — o nomina le feste
// nel primo messaggio senza parlare di prenotare — riceve il collegamento,
// con l'invito a scrivere il giorno se vuole prenotare subito. Il giorno
// scritto dopo porta al menu di quel giorno (vedi `proponiLaFesta`).
function festeColLink(cfg) {
  return boolDi(cfg.bot_feste_attivo) && !!linkDiMenu(cfg.bot_feste_link);
}
function parlaDiFeste(cfg, testo) {
  const t = ` ${normalizza(testo).replace(/[^a-z0-9]+/g, ' ').trim()} `;
  return elencoParole(cfg.bot_feste_parole || PREDEFINITI.bot_feste_parole)
    .map((x) => normalizza(x).replace(/[^a-z0-9]+/g, ' ').trim()).filter(Boolean)
    .some((x) => t.includes(` ${x} `));
}
function annotaEvento(db, telefono, adesso) {
  db.prepare('INSERT INTO bot_eventi_richieste (telefono, quando) VALUES (?, ?)').run(telefono, quandoLeggibile(adesso));
}
// Quante richieste di eventi nel periodo, e da quante persone.
function statisticheEventi(db, dal, al) {
  const righe = db.prepare('SELECT telefono, COUNT(*) AS volte FROM bot_eventi_richieste '
    + 'WHERE substr(quando, 1, 10) >= ? AND substr(quando, 1, 10) <= ? GROUP BY telefono').all(dal, al);
  return { richieste: righe.reduce((n, r) => n + r.volte, 0), persone: righe.length };
}

// ---------------------------------------------------------------------------
//  Chi chiama invece di scrivere
// ---------------------------------------------------------------------------
//  Chiesto dal titolare (23 novembre 2026): «per tutte le persone che provano
//  anche a chiamare, in pratica che succede?». Non succedeva niente: una
//  chiamata WhatsApp al numero del locale il programma non la guardava nemmeno,
//  e chi chiamava e non trovava nessuno restava senza una parola — mentre lì
//  accanto c'era un bot capace di dargli un tavolo in un minuto.
//
//  Deciso con lui: il telefono CONTINUA A SQUILLARE (chi è in sala può
//  rispondere: la chiamata non si rifiuta), e intanto il bot gli scrive che
//  può fare tutto per messaggio. Le chiamate si contano nel report.
//
//  - Si segna OGNI chiamata; il messaggio parte una volta sola per ora a
//    testa: chi richiama tre volte di fila non riceve tre volte la stessa frase.
//  - In una chat che il locale sta seguendo a mano il bot tace anche qui.
//  - Con la frase vuota non si scrive niente (le chiamate si contano lo stesso).
//  - Chi è il personale, chi sta nella lista «il bot non risponde» e chi ha
//    scritto STOP lo sa il server, e lì si ferma prima di arrivare qui o di
//    mandare (vedi `chiamataInArrivo`).
const CHIAMATA_MINUTI = 60;
function chiamataRicevuta(db, telefono, adesso = new Date()) {
  const id = db.prepare('INSERT INTO bot_chiamate (telefono, quando) VALUES (?, ?)')
    .run(telefono, quandoLeggibile(adesso)).lastInsertRowid;
  const cfg = config(db);
  const testo = riempi(cfg.bot_t_chiamata || '', { locale: cfg.bot_locale || 'noi' }).trim();
  if (!testo) return { id, testo: null, motivo: 'la frase per chi chiama è vuota' };
  if (eMuto(db, telefono, adesso)) return { id, testo: null, motivo: 'la conversazione è di una persona' };
  const ultima = db.prepare('SELECT quando FROM bot_chiamate WHERE telefono = ? AND risposto = 1 ORDER BY id DESC LIMIT 1').get(telefono);
  const minuti = ultima ? minutiDa(ultima.quando, adesso) : null;
  if (minuti !== null && minuti >= 0 && minuti < CHIAMATA_MINUTI) {
    return { id, testo: null, motivo: 'gliel\'ho già scritto da meno di un\'ora' };
  }
  return { id, testo, motivo: '' };
}
// Il messaggio è partito DAVVERO: solo adesso si segna, sennò un invio fallito
// zittirebbe anche quello dopo. E chi l'ha ricevuto è già in conversazione
// (lo stesso segno di chi ha chiesto degli eventi): se scrive PRENOTA il bot
// va alla prima domanda senza ripresentarsi, e a un «grazie» fa un cenno. Solo
// se non stava prenotando: una prenotazione a metà resta dov'è.
function chiamataRisposta(db, id, telefono, adesso = new Date()) {
  db.prepare('UPDATE bot_chiamate SET risposto = 1 WHERE id = ?').run(id);
  const stato = statoDi(db, telefono, adesso);
  if (stato.passo === 'inizio') {
    scriviStato(db, telefono, 'inizio', { ...stato.dati, dopoEventi: quandoLeggibile(adesso) }, adesso);
  }
}
// Quante chiamate nel periodo, e da quante persone.
function statisticheChiamate(db, dal, al) {
  const righe = db.prepare('SELECT telefono, COUNT(*) AS volte FROM bot_chiamate '
    + 'WHERE substr(quando, 1, 10) >= ? AND substr(quando, 1, 10) <= ? GROUP BY telefono').all(dal, al);
  return { chiamate: righe.reduce((n, r) => n + r.volte, 0), persone: righe.length };
}

// Ogni volta che il menu parte, si segna chi l'ha chiesto e a che punto era.
function annotaMenu(db, telefono, adesso, passo, quale = 'menu') {
  db.prepare('INSERT INTO bot_menu_richieste (telefono, passo, quando, quale) VALUES (?, ?, ?, ?)')
    .run(telefono, passo || '', quandoLeggibile(adesso), quale);
}

// I menu con un collegamento: solo quelli sono «attivi», e solo quelli il
// bot annuncia e manda.
// Ogni menu attivo è { link, file }: col file il bot ALLEGA (PDF o immagine),
// col solo link lo scrive. Il file, se c'è, vince.
// ---------------------------------------------------------------------------
//  Le esperienze: «business lunch», «alla carta», «menu degustazione»
// ---------------------------------------------------------------------------
//  Chiesto dal titolare: in un locale con tre offerte diverse la prima
//  domanda giusta non è «per quante persone» ma «cosa vuoi mangiare», perché
//  da quella discendono i giorni e gli orari possibili. Ogni esperienza ha un
//  nome, le parole con cui la si riconosce, una riga di presentazione, i
//  giorni in cui vale a pranzo e a cena e — volendo — il menu da offrire
//  (quello della scheda Menu) con una frase di cappello.
//
//  ⚠️ Con MENO DI DUE esperienze il bot non chiede niente e lavora come
//  sempre: la lista vuota è la regola, non l'eccezione. Con una sola vale
//  senza domanda: i suoi giorni filtrano, il nome finisce sulla prenotazione.
// Dodici, da sei che erano (23 novembre 2026): con le festività alle esperienze
// di tutti i giorni si aggiungono il cenone, il pranzo di Natale, Santo Stefano…
const ESPERIENZE_MASSIME = 12;
// Il menu dell'esperienza: nessuno, uno dei due della scheda Menu, oppure uno
// SUO ('suo': un file caricato nella sua scheda, o un collegamento).
const MENU_DELLE_ESPERIENZE = ['', 'menu', 'degustazione', 'suo'];
// ⚠️ Il nome del file lo decide il server (`esp-` + dodici cifre esadecimali):
// qui si accetta SOLO quella forma. Il nome finisce in un percorso su disco, e
// un «../» arrivato dalla pagina non deve poter uscire dalla cartella dei menu.
const FILE_MENU_ESPERIENZA = /^esp-[0-9a-f]{12}\.(pdf|png|jpg|webp)$/;
function linkDiMenu(v) {
  const l = String(v || '').trim();
  return /^https?:\/\/\S+$/i.test(l) && l.length <= 500 ? l : '';
}

// La lista letta e ripulita: un array (anche vuoto), o null se non si legge.
function esperienzeValide(valore) {
  let grezze = valore;
  if (typeof grezze === 'string') {
    if (!grezze.trim()) return [];
    try { grezze = JSON.parse(grezze); } catch { return null; }
  }
  if (!Array.isArray(grezze)) return null;
  const giorni = (v) => [...new Set((Array.isArray(v) ? v : []).map((g) => parseInt(g, 10)).filter((g) => g >= 0 && g <= 6))].sort();
  const buone = [];
  for (const e of grezze) {
    if (!e || typeof e !== 'object') continue;
    const nome = String(e.nome || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!nome || buone.some((x) => normalizza(x.nome) === normalizza(nome))) continue;
    buone.push({
      nome,
      parole: String(e.parole || '').split(',').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 12).join(', '),
      riga: String(e.riga || '').replace(/\s+/g, ' ').trim().slice(0, 160),
      pranzo: giorni(e.pranzo),
      cena: giorni(e.cena),
      menu: MENU_DELLE_ESPERIENZE.includes(e.menu) ? e.menu : '',
      cappello: String(e.cappello || '').trim().slice(0, 400),
      menuFile: FILE_MENU_ESPERIENZA.test(String(e.menuFile || '')) ? String(e.menuFile) : '',
      menuNome: String(e.menuNome || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      menuLink: linkDiMenu(e.menuLink),
      // «Solo nelle festività» (vedi «Le festività»): un'esperienza senza
      // giorni della settimana, che vale dove la si spunta in una festività.
      // Il segno c'è solo quando è acceso: le altre restano scritte come prima.
      ...(e.soloFeste === true ? { soloFeste: true } : {}),
      // «Paga» e il suo PREZZO (vedi «regolaDelPagamento»). ⚠️ `paga` resta
      // anche col prezzo vuoto o storto: così chi salva può rifiutarla dicendo
      // perché, invece di perdere la spunta in silenzio. `facoltativo` non ha
      // un tasto: lo scrive solo il passaggio dal pagamento generale (vedi
      // `prezziNelleEsperienze` nel server), per non cambiare a nessuno quello
      // che aveva.
      ...(e.paga === true ? {
        paga: true,
        prezzo: String(e.prezzo == null ? '' : e.prezzo).trim().replace(',', '.').slice(0, 10),
        ...(e.facoltativo === true ? { facoltativo: true } : {}),
      } : {}),
    });
  }
  return buone.slice(0, ESPERIENZE_MASSIME);
}
// Le esperienze COME LE HA SCRITTE il titolare: per la scheda, da mostrare e
// da risalvare. Il bot invece usa `esperienzeDi`, qui sotto.
function esperienzeScritte(cfg) { return esperienzeValide(cfg.bot_esperienze) || []; }
// I servizi aperti, giorno della settimana per giorno, da «Orari e tavoli».
function serviziAperti(cfg) {
  const fasce = fasceDi(cfg);
  const aperti = { pranzo: new Set(), cena: new Set() };
  for (let g = 0; g < 7; g++) {
    for (const f of fasce[g] || []) if (aperti[f.servizio]) aperti[f.servizio].add(g);
  }
  return aperti;
}
// ⚠️ LE ESPERIENZE COME LE VEDE IL BOT: solo i giorni in cui quel servizio è
// APERTO (19 ottobre 2026). Visto dal titolare: «Alla carta» aveva la D
// spuntata anche a cena, la domenica sera in «Orari e tavoli» era chiusa, e il
// bot scriveva «tutti i giorni a cena» e proponeva «Domenica a cena puoi
// scegliere». I giorni dell'esperienza dicono dove VALE, gli orari dove il
// locale è APERTO: per il cliente conta dove valgono tutti e due. Quella che
// non ha più nessun giorno aperto non si propone affatto.
// ⚠️ Il filtro sta QUI e non nel salvataggio: le spunte del titolare restano
// com'erano, e se domani riapre la domenica sera tornano a valere da sole.
// ⚠️ Con le festività (23 novembre 2026) resta anche quella che non vale in
// nessun giorno della settimana ma è spuntata in una festività: il «Menu di
// Natale», il «Cenone». `feste` sono i nomi delle festività che la nominano.
// Non la si propone nell'elenco di tutti i giorni (vedi `elencoDaProporre`),
// e da sola non «vale da sé» (vedi `esperienzaScelta`).
function esperienzeDi(cfg) {
  const aperti = serviziAperti(cfg);
  const feste = festivitaDi(cfg);
  return esperienzeScritte(cfg)
    .map((e) => ({ ...e, pranzo: e.pranzo.filter((g) => aperti.pranzo.has(g)), cena: e.cena.filter((g) => aperti.cena.has(g)) }))
    .map((e) => { const sue = feste.filter((f) => laNomina(f, e)).map((f) => f.nome); return sue.length ? { ...e, feste: sue } : e; })
    .filter((e) => e.pranzo.length || e.cena.length || (e.feste || []).length);
}
// Vale in qualche giorno della settimana (non solo nelle festività).
const diTuttiIGiorni = (e) => !!e && ((e.pranzo || []).length > 0 || (e.cena || []).length > 0);
function esperienzaDi(cfg, nome) {
  if (!nome) return null;
  return esperienzeDi(cfg).find((e) => normalizza(e.nome) === normalizza(nome)) || null;
}

// ---------------------------------------------------------------------------
//  I locali: la prima domanda («RO bistrot o REAR Restaurant?»)
// ---------------------------------------------------------------------------
//  Chiesto dal titolare (19 ottobre 2026): sotto lo stesso nome («RO WORLD»)
//  ci sono due locali. Il PRINCIPALE è quello di sempre: orari, tavoli,
//  esperienze di «Orari e tavoli» e «Esperienze» — non cambia niente. Gli
//  ALTRI sono serate a sé, con TUTTO il loro: una data, un turno, i coperti
//  (il bistrot: il pranzo della Giornata mondiale della Pasta, 25 ottobre,
//  12:30–15:30, 60 coperti, nessun tavolo). Il cliente sceglie per primo, e
//  dall'altro locale non gli si chiede né il giorno né l'ora: sono scritti
//  nella presentazione.
//
//  ⚠️ Le prenotazioni di un altro locale hanno `fuori_sala = 1` e NON contano
//  sui tavoli e sui coperti del principale (`prenotazioniSovrapposte`), né il
//  principale sui loro. Il segno sta sulla riga e non si ricava dal nome: se
//  domani la serata si toglie dalla scheda, le sue prenotazioni non devono
//  cominciare a occupare i tavoli del REAR.
//
//  La domanda c'è solo quando c'è da scegliere: passata la data, l'altro
//  locale sparisce da solo e il bot torna a lavorare come prima.
const LOCALI_MASSIMI = 4;
const DATA_ISO = /^\d{4}-\d{2}-\d{2}$/;
function dataEsiste(iso) {
  if (!DATA_ISO.test(String(iso || ''))) return false;
  const [a, m, g] = iso.split('-').map(Number);
  const d = new Date(a, m - 1, g);
  return d.getFullYear() === a && d.getMonth() === m - 1 && d.getDate() === g;
}
// Letti e ripuliti: { principale: { nome, parole } | null, altri: [...] }.
// Un altro locale senza nome, data, turno o coperti si scarta: la scheda dice
// perché prima di salvare (`erroriLocali`). null se non si legge affatto.
function localiValidi(valore) {
  let grezzi = valore;
  if (typeof grezzi === 'string') {
    if (!grezzi.trim()) return { principale: null, altri: [] };
    try { grezzi = JSON.parse(grezzi); } catch { return null; }
  }
  if (!grezzi || typeof grezzi !== 'object' || Array.isArray(grezzi)) return null;
  const pulito = (x, max) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, max);
  const parole = (x) => String(x == null ? '' : x).split(',').map((p) => pulito(p, 40)).filter(Boolean).join(', ');
  const p = grezzi.principale && typeof grezzi.principale === 'object' ? grezzi.principale : null;
  const principale = p && pulito(p.nome, 40) ? { nome: pulito(p.nome, 40), parole: parole(p.parole) } : null;
  const visti = new Set(principale ? [normalizza(principale.nome)] : []);
  const altri = [];
  for (const a of Array.isArray(grezzi.altri) ? grezzi.altri : []) {
    if (!a || typeof a !== 'object') continue;
    const nome = pulito(a.nome, 40);
    const [da] = turniValidi(a.da);
    const [fine] = turniValidi(fineDellaFascia(a.da, a.a));
    const coperti = parseInt(a.coperti, 10);
    if (!nome || visti.has(normalizza(nome)) || !dataEsiste(a.data) || !da || !fine
        || inMinuti(fine) <= inMinuti(da) || !(coperti >= 1 && coperti <= 5000)) continue;
    visti.add(normalizza(nome));
    altri.push({ nome, parole: parole(a.parole), testo: String(a.testo == null ? '' : a.testo).trim().slice(0, 1000),
      data: a.data, da, a: fine, coperti });
  }
  return { principale, altri: altri.slice(0, LOCALI_MASSIMI) };
}
// Perché un altro locale non si salverebbe: una frase per ognuno, vuoto se
// vanno tutti bene. Per la rotta delle impostazioni.
function erroriLocali(valore) {
  let grezzi = valore;
  if (typeof grezzi === 'string') { try { grezzi = JSON.parse(grezzi || '{}'); } catch { return ['I locali non si leggono.']; } }
  const errori = [];
  const nomi = new Set();
  const p = grezzi && grezzi.principale;
  if (p && String(p.nome || '').trim()) nomi.add(normalizza(p.nome));
  const altri = Array.isArray(grezzi && grezzi.altri) ? grezzi.altri : [];
  if (altri.length > LOCALI_MASSIMI) errori.push(`Al massimo ${LOCALI_MASSIMI} altri locali.`);
  for (const a of altri) {
    const nome = String((a && a.nome) || '').trim();
    const chi = nome ? `«${nome}»` : 'Un locale senza nome';
    if (!nome) { errori.push(`${chi}: scrivi il nome.`); continue; }
    if (nomi.has(normalizza(nome))) errori.push(`${chi}: c'è già un locale con questo nome.`);
    nomi.add(normalizza(nome));
    if (!dataEsiste(a.data)) errori.push(`${chi}: manca la data.`);
    const [da] = turniValidi(a.da);
    const [fine] = turniValidi(fineDellaFascia(a.da, a.a));
    if (!da || !fine) errori.push(`${chi}: scrivi l'orario di inizio e di fine (per esempio 12:30 e 15:30).`);
    else if (inMinuti(fine) <= inMinuti(da)) errori.push(`${chi}: l'orario di fine viene prima dell'inizio.`);
    const c = parseInt(a.coperti, 10);
    if (!(c >= 1 && c <= 5000)) errori.push(`${chi}: scrivi quanti coperti ha (un numero da 1 a 5000).`);
  }
  if (altri.length && !(p && String(p.nome || '').trim())) {
    errori.push('Scrivi anche il nome del locale di sempre: è la seconda scelta della domanda.');
  }
  return errori;
}
function localiDi(cfg) { return localiValidi(cfg.bot_locali) || { principale: null, altri: [] }; }
// Un altro locale per nome, anche passato (serve a dire la sua ora e a
// contarne i posti). null se non c'è.
function altroLocaleDi(cfg, nome) {
  if (!nome) return null;
  return localiDi(cfg).altri.find((a) => normalizza(a.nome) === normalizza(nome)) || null;
}
// Si può ancora prenotare? Fino all'anticipo minimo, come per i turni.
function altroLocaleAperto(cfg, a, adesso = new Date()) {
  const [y, m, g] = a.data.split('-').map(Number);
  const inizio = new Date(y, m - 1, g, Math.floor(inMinuti(a.da) / 60), inMinuti(a.da) % 60);
  return inizio.getTime() - num(cfg.bot_preavviso_ore, 2) * 3600000 > adesso.getTime();
}
// Quello che si propone alla prima domanda: gli altri locali ancora aperti,
// poi quello di sempre. Vuoto se non c'è niente da scegliere (nessun altro
// locale aperto): allora la domanda non si fa.
function localiDaProporre(cfg, adesso = new Date()) {
  const { principale, altri } = localiDi(cfg);
  const aperti = altri.filter((a) => altroLocaleAperto(cfg, a, adesso));
  const tutti = [...aperti, ...(principale ? [principale] : [])];
  return tutti.length >= 2 ? tutti : [];
}
// I posti che restano in un altro locale: i coperti meno le persone già
// prenotate lì (le prenotazioni vive, come per i tavoli).
function postiAltroLocale(db, a, escludiId = null) {
  const r = db.prepare('SELECT COALESCE(SUM(persone), 0) AS n FROM prenotazioni WHERE fuori_sala = 1 AND locale_scelto = ? '
    + 'AND data = ? AND stato IN ' + dentro(STATI_VIVI) + (escludiId ? ' AND id <> ?' : ''))
    .get(...[a.nome, a.data, ...(escludiId ? [escludiId] : [])]);
  return a.coperti - (r ? r.n : 0);
}
// L'ora di una prenotazione, come si dice al cliente: per un altro locale il
// suo turno («12:30 (fino alle 15:30)»), sennò quella di sempre (`oraColTurno`).
function oraDellaPrenotazione(cfg, p) {
  const fuori = p.fuori_sala || p.fuoriSala;
  const a = fuori ? altroLocaleDi(cfg, p.locale_scelto || p.localeScelto) : null;
  if (a && a.da === p.ora) return `${p.ora} (fino alle ${oraDetta(a.a)})`;
  if (fuori) return p.ora;
  return oraColTurno(cfg, p.data, p.ora);
}
// «RO bistrot o per REAR Restaurant» e «Scrivi *bistrot* per RO bistrot e
// *ristorante* per REAR Restaurant.», per la domanda.
function nomiDeiLocali(lista) {
  const n = lista.map((l) => l.nome);
  return n.length <= 1 ? n.join('') : `${n.slice(0, -1).join(', per ')} o per ${n[n.length - 1]}`;
}
function sceltaDeiLocali(lista) {
  const pezzi = lista.map((l) => `*${(String(l.parole || '').split(',')[0] || l.nome).trim().toLowerCase()}* per ${l.nome}`);
  return `Scrivi ${pezzi.length <= 1 ? pezzi.join('') : `${pezzi.slice(0, -1).join(', ')} e ${pezzi[pezzi.length - 1]}`}.`;
}
// Quale ha scelto: come per le esperienze (numero, nome, parole), e in più le
// parole scritte con una lettera sbagliata («bistot»).
// ⚠️ Niente numeri: la domanda chiede una PAROLA, e «2» lì è quasi sempre
// «siamo in 2» — si tiene da parte (vedi il passo «locale»).
function interpretaLocale(testo, lista) {
  const i = esperienzaNominata(testo, lista);
  if (i !== null) return i;
  const parole = normalizza(testo).split(' ').filter(Boolean);
  if (parole.length > 4) return null;
  const trovati = new Set();
  lista.forEach((l, j) => {
    // Una volta sola ciascuna: «bistrot» sta sia nel nome sia fra le parole, e
    // `parolaVicina` vuole UNA parola vicina, non due uguali.
    const sue = [...new Set(paroleDellEsperienza(l).flatMap((x) => x.split(' ')).filter((x) => x.length >= 5))];
    if (parole.some((p) => parolaVicina(p, sue))) trovati.add(j);
  });
  return trovati.size === 1 ? [...trovati][0] : null;
}

// I giorni a parole: «dal lunedì al venerdì», «il sabato», «la domenica»,
// «il venerdì e il sabato». La settimana comincia dal lunedì.
const conArticolo = (g) => (linguaInCorso === 'en' ? `on ${GIORNI_INGLESI[g]}s` : (g === 0 ? 'la domenica' : `il ${NOMI_GIORNI[g]}`));
function giorniDetti(giorni) {
  const ordine = [1, 2, 3, 4, 5, 6, 0];
  const presenti = ordine.filter((g) => giorni.includes(g));
  if (presenti.length === 7) return dico('tutti i giorni', 'every day');
  const serie = [];
  for (const g of presenti) {
    const ultima = serie[serie.length - 1];
    if (ultima && ordine.indexOf(g) === ordine.indexOf(ultima[ultima.length - 1]) + 1) ultima.push(g);
    else serie.push([g]);
  }
  const pezzi = serie.flatMap((s) => (s.length >= 3
    ? [linguaInCorso === 'en' ? `from ${GIORNI_INGLESI[s[0]]} to ${GIORNI_INGLESI[s[s.length - 1]]}`
      : `dal ${NOMI_GIORNI[s[0]]} ${s[s.length - 1] === 0 ? 'alla' : 'al'} ${NOMI_GIORNI[s[s.length - 1]]}`]
    : s.map(conArticolo)));
  return pezzi.length <= 1 ? pezzi.join('') : `${pezzi.slice(0, -1).join(', ')} ${dico('e', 'and')} ${pezzi[pezzi.length - 1]}`;
}
// Quando vale: «dal lunedì al venerdì a pranzo», «dal lunedì al sabato a
// cena e la domenica a pranzo», «tutti i giorni, a pranzo e a cena».
function quandoDetto(e) {
  const p = e.pranzo || [], c = e.cena || [];
  // Solo nelle festività: «per Natale e Capodanno».
  if (!p.length && !c.length) {
    const feste = [...new Set(e.feste || [])];
    return feste.length ? `${dico('per', 'for')} ${feste.length === 1 ? feste[0] : `${feste.slice(0, -1).join(', ')} ${dico('e', 'and')} ${feste[feste.length - 1]}`}` : '';
  }
  if (p.length && c.length && p.join() === c.join()) return `${giorniDetti(p)}, ${dico('a pranzo e a cena', 'for lunch and dinner')}`;
  const pezzi = [];
  if (p.length) pezzi.push([p.length, `${giorniDetti(p)} ${dico('a pranzo', 'for lunch')}`]);
  if (c.length) pezzi.push([c.length, `${giorniDetti(c)} ${dico('a cena', 'for dinner')}`]);
  // Prima il servizio con più giorni: «dal lunedì al sabato a cena e la domenica a pranzo».
  return pezzi.sort((x, y) => y[0] - x[0]).map((x) => x[1]).join(dico(' e ', ' and '));
}
// Chi al menu non sceglie (lo dice, o due risposte che non si capiscono)
// prenota lo stesso: sulla prenotazione, al posto dell'esperienza, c'è questo.
// La sala lo legge; il report lo conta come una voce a sé.
const MENU_AL_TAVOLO = 'Menu da scegliere al tavolo';
// «Non lo so», «non saprei», «decido al tavolo», «scelgo lì», «indifferente»:
// al menu, un «non scelgo» detto chiaro. All'inizio del messaggio: «non so se
// avete il parcheggio» è un'altra cosa. «Boh» e «mah» no: sono anche il
// «non ho capito» di chi legge l'elenco.
function nonSceglieIlMenu(testo) {
  const t = normalizza(testo);
  const dove = '(?:dopo|poi|li|al tavolo|a tavola|in sala|sul posto|al ristorante|quando arrivo|quando arriviamo|la sera stessa)';
  return new RegExp('^(?:mah?\\s+|boh?\\s+|ehm\\s+|guarda\\s+|sinceramente\\s+)?(?:'
    // «Non so se avete il parcheggio» è una domanda: dopo «non so» non deve
    // venire «se», «come», «quando»… («non so quale» sì: è proprio lui).
    + 'non\\s+(?:lo\\s+)?so\\b(?!\\s+(?:se|come|quando|dove|perche|cosa|chi|quanto|quanti|quante)\\b)|non\\s+saprei\\b|non\\s+(?:ho|abbiamo)\\s+(?:ancora\\s+)?deciso\\b|(?:devo|dobbiamo)\\s+ancora\\s+decidere\\b'
    + `|(?:decido|decidiamo|decidero|decideremo|scelgo|scegliamo|sceglieremo|vediamo|vedremo)\\s+${dove}\\b`
    + '|indifferente\\b|non\\s+importa\\b|fa\\s+lo\\s+stesso\\b|(?:e|è)\\s+uguale\\b|uno\\s+qualsiasi\\b|qualsiasi\\b|nessuno\\s+in\\s+particolare\\b)').test(t);
}
const NUMERI_IN_CERCHIO = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣'];
// L'elenco per il cliente: numero, nome in grassetto, la riga. Con `numeri`
// i numeri sono quelli dati (una parte dell'elenco, coi numeri che il cliente
// ha già letto); sennò da 1.
// ⚠️ SENZA i giorni (dal titolare, 22 ottobre 2026): prima la scelta, e gli
// orari a chi li chiede (dal 23 novembre 2026 non si dicono più dopo la
// scelta: vedi «orariDelGiorno»). «· dal lunedì al
// venerdì a pranzo» resta solo dove serve a distinguere: due voci con lo
// stesso nome e giorni diversi, o `conQuando` (chi chiede «quale fra
// queste?» e le sa diverse solo per i giorni).
function elencoEsperienze(esperienze, opzioni = {}) {
  const quandiPerNome = new Map();
  for (const e of esperienze) {
    const k = normalizza(e.nome);
    if (!quandiPerNome.has(k)) quandiPerNome.set(k, new Set());
    quandiPerNome.get(k).add(quandoDetto(e));
  }
  return esperienze.map((e, i) => {
    const distingue = opzioni.conQuando || quandiPerNome.get(normalizza(e.nome)).size > 1;
    // `opzioni.giorni`: il giorno di ognuna, già detto (le esperienze delle feste).
    const quando = opzioni.giorni ? opzioni.giorni[i] : (distingue ? quandoDetto(e) : '');
    const n = opzioni.numeri ? opzioni.numeri[i] : i + 1;
    return `${NUMERI_IN_CERCHIO[n - 1] || `${n}.`} *${e.nome}*${quando ? ` · ${quando}` : ''}${e.riga ? `\n${e.riga}` : ''}`;
  }).join('\n\n');
}
// «1, 2 o 3»: i numeri da scrivere, nella domanda sotto un elenco.
function numeriDetti(numeri) {
  const n = numeri.map(String);
  return n.length <= 1 ? n.join('') : `${n.slice(0, -1).join(', ')} ${dico('o', 'or')} ${n[n.length - 1]}`;
}
const daUnoA = (k) => Array.from({ length: k }, (_, i) => i + 1);
// Vale quel giorno (a quel servizio, se detto)? Per restringere l'elenco a
// chi il giorno l'ha già scritto: «sabato sera» non ha il business lunch.
// ⚠️ In una festività valgono le esperienze spuntate LÌ, non quelle del
// giorno della settimana (serve `cfg`: senza, si guarda la settimana).
function valeIlGiorno(e, iso, servizio, cfg) {
  const festa = cfg ? festivitaDelGiorno(cfg, iso) : null;
  if (festa) return laNomina(festa, e) && (!servizio || fasceDellaFesta(cfg, festa, iso).some((f) => f.servizio === servizio));
  const g = new Date(`${iso}T12:00:00`).getDay();
  return (servizio ? [servizio] : SERVIZI).some((s) => (s === 'pranzo' ? e.pranzo : e.cena).includes(g));
}
// Gli orari d'apertura, dalle fasce di «Orari e tavoli». Una riga per servizio,
// come l'ha scritta il titolare (20 ottobre 2026) — la riga unica di prima, «a
// pranzo 12:30–15:30 dal lunedì al venerdì e la domenica, a cena …», si
// leggeva male:
//   🍽️ Pranzo: 12:30–15:30, dal lunedì al venerdì e la domenica.
//   🌙 Cena: 19:30–23:00, dal lunedì al sabato.
//   Chiusi il martedì.            (solo se c'è un giorno senza niente)
// Quando un servizio ha orari diversi da un giorno all'altro (dal titolare,
// 24 ottobre 2026) la riga unica diventava «12:30–15:30, dal lunedì al
// venerdì; 12:30–16:00, la domenica.», da rileggere due volte. Allora il
// servizio fa da titolo e ogni orario ha la sua riga, coi giorni davanti:
//   🍽️ Pranzo
//   dal lunedì al venerdì · 12:30–15:30
//   la domenica · 12:30–16:00
//
//   🌙 Cena
//   dal lunedì al giovedì · 19:30–23:30
//   venerdì e sabato · 19:30–00:00
// e fra un servizio e l'altro resta una riga vuota. Con un orario solo resta
// la riga unica. I giorni con lo stesso orario stanno insieme; un servizio va
// dal primo arrivo all'ultima fine, e mezzanotte si dice «00:00» (vedi
// `oraDetta`). Niente elenco dei turni. Vuoto se non c'è nessun orario.
// «Siamo aperti:» sta nella frase, non qui.
// Nelle righe «giorni · orario» più giorni sciolti vanno senza articolo
// («venerdì e sabato», non «il venerdì e il sabato»); uno solo lo tiene
// («la domenica»).
function giorniDellaRiga(giorni) {
  const detti = giorniDetti(giorni);
  if (linguaInCorso === 'en') return detti.replace(/\bon /g, '');
  return / e /.test(detti) ? detti.replace(/(^|, | e )(?:il|la) /g, '$1') : detti;
}
function orariDetti(cfg, solo = null) {
  const fasce = fasceDi(cfg);
  const pezzi = [];
  for (const servizio of SERVIZI) {
    const perOrario = new Map();
    for (const g of [1, 2, 3, 4, 5, 6, 0]) {   // dal lunedì: la domenica chiude la settimana
      if (solo && !(solo[servizio] || []).includes(g)) continue;
      const sue = (fasce[g] || []).filter((f) => f.servizio === servizio);
      if (!sue.length) continue;
      const da = Math.min(...sue.map((f) => inMinuti(f.da)));
      const a = Math.max(...sue.map((f) => Math.max(inMinuti(f.a), inMinuti(f.da))));
      // Un orario solo (i turni di prima, senza fine): «dalle 20:00».
      const chiave = a > da ? `${daMinuti(da)}–${oraDetta(daMinuti(a))}` : `${dico('dalle', 'from')} ${daMinuti(da)}`;
      if (!perOrario.has(chiave)) perOrario.set(chiave, []);
      perOrario.get(chiave).push(g);
    }
    if (!perOrario.size) continue;
    const testa = servizio === 'pranzo' ? dico('🍽️ Pranzo', '🍽️ Lunch') : dico('🌙 Cena', '🌙 Dinner');
    const orari = [...perOrario.entries()];
    pezzi.push(orari.length === 1
      ? `${testa}: ${orari[0][0]}, ${giorniDetti(orari[0][1])}.`
      : [testa, ...orari.map(([orario, giorni]) => `${giorniDellaRiga(giorni)} · ${orario}`)].join('\n'));
  }
  if (!pezzi.length) return '';
  const chiusi = solo ? [] : [0, 1, 2, 3, 4, 5, 6].filter((g) => !(fasce[g] || []).length);
  if (chiusi.length) pezzi.push(`${dico('Chiusi', 'Closed')} ${giorniDetti(chiusi)}.`);
  // A righe sciolte, una riga vuota fra un blocco e l'altro: sennò la cena
  // si attacca all'ultimo orario del pranzo.
  return pezzi.join(pezzi.some((p) => p.includes('\n')) ? '\n\n' : '\n');
}
// Gli orari di UN giorno, festività comprese (vedi «bot_t_orari_giorno»): una
// riga per servizio aperto, dal primo arrivo all'ultima fine. Vuoto se quel
// giorno è chiuso — per le fasce, per una festività senza turni, o per un
// giorno di chiusura (ferie). Un giorno segnato PIENO non è chiuso: il locale
// c'è, e gli orari sono quelli.
function orariDelGiorno(db, cfg, iso) {
  if (db && eChiuso(db, iso)) return '';
  const fasce = fasceDelGiorno(cfg, iso);
  const righe = [];
  for (const servizio of SERVIZI) {
    const sue = fasce.filter((f) => f.servizio === servizio);
    if (!sue.length) continue;
    const da = Math.min(...sue.map((f) => inMinuti(f.da)));
    const a = Math.max(...sue.map((f) => Math.max(inMinuti(f.a), inMinuti(f.da))));
    const orario = a > da ? `${daMinuti(da)}–${oraDetta(daMinuti(a))}` : `${dico('dalle', 'from')} ${daMinuti(da)}`;
    righe.push(`${servizio === 'pranzo' ? dico('🍽️ Pranzo', '🍽️ Lunch') : dico('🌙 Cena', '🌙 Dinner')}: ${orario}`);
  }
  return righe.join('\n');
}
// Gli orari di UNA esperienza, nello stesso formato: solo i suoi giorni, a
// ogni servizio, con gli orari di «Orari e tavoli» di quei giorni
// («🍽️ Pranzo: 12:30–15:30, dal lunedì al venerdì.»). Andavano sotto
// «Perfetto, Business lunch 👍» dal 22 ottobre 2026; dal 23 novembre 2026
// (dal titolare) non più: «sono orari dell'attività, non della
// prenotazione». Resta per chi la volesse riusare, e la prova la tiene giusta.
function orariDellEsperienza(cfg, e) {
  return orariDetti(cfg, { pranzo: (e && e.pranzo) || [], cena: (e && e.cena) || [] });
}
// «Che orari fate?», «quando siete aperti?», «a che ora aprite?». Parole
// intere e precise: «alle 20» o «l'orario delle 21» sono risposte, e non
// contengono nessuna di queste.
function chiedeGliOrari(testo) {
  const t = normalizza(testo);
  if (!t) return false;
  return /\b(orari|orario di apertura|orario d'apertura|siete aperti|siete chiusi|quando siete apert\w*|a che ora (aprite|chiudete)|aprite|chiudete)\b/.test(t);
}
// Le parole che la fanno riconoscere: quelle scritte dal locale, più il nome.
function paroleDellEsperienza(e) {
  return [...new Set([e.nome, ...String(e.parole || '').split(',')].map((p) => normalizza(p)).filter(Boolean))];
}
// Quale ha scelto: il numero («2», «2️⃣», «la seconda») oppure una delle sue
// parole, intera. Fra più esperienze che combaciano vince la parola più
// lunga: «menu degustazione» batte «menu». null se nessuna.
function interpretaEsperienza(testo, esperienze) {
  const t = normalizza(testo);
  if (!t || !esperienze.length) return null;
  const n = t.match(/^(?:la |il |l')?(\d)(?:️?⃣)?[.)]?$/);
  if (n) return +n[1] >= 1 && +n[1] <= esperienze.length ? +n[1] - 1 : null;
  const ord = ordinaleDi(testo);
  if (ord && !/\d/.test(t) && ord <= esperienze.length) return ord - 1;
  return esperienzaNominata(testo, esperienze);
}
// Solo per PAROLE, senza numeri: «il menu del business lunch», «menu alla
// carta». Serve alla richiesta del menu, dove un numero non vuol dire
// un'esperienza. Indice, o null.
// ⚠️ Un nome solo, oppure null — anche quando ne nomina più d'una: allora
// indovinarne una è il guasto (vedi `esperienzeNominate`).
function esperienzaNominata(testo, esperienze) {
  const n = esperienzeNominate(testo, esperienze);
  return n.length === 1 ? n[0] : null;
}
// I pezzi di un nome, per spareggiare: «Business lunch da €45» → business,
// lunch, da, 45.
function pezziDelNome(testo) {
  return normalizza(testo).split(/[^a-z0-9]+/).filter(Boolean);
}
// QUALI esperienze nomina il testo (indici). Le parole intere, e vince la più
// lunga: «menu degustazione» batte «menu».
// ⚠️ IL GUASTO, visto in una chat vera (19 ottobre 2026): due esperienze,
// «Business lunch da €35» e «da €45», con le stesse parole. Il cliente
// scriveva «business lunch» e il bot prendeva la PRIMA, senza dirlo. Ora a
// parità spareggia il resto del nome («da 45 euro» ha il 45); se resta il
// pari le restituisce tutte, e il bot chiede quale.
// Senza nessuna parola, vale un prezzo che sta nel nome di una sola — ma solo
// scritto da prezzo: «quello da 45», «45 euro», «45€». «Siamo in 45» sono
// persone, e «2» è la scelta dall'elenco.
function esperienzeNominate(testo, esperienze) {
  const t = normalizza(testo);
  if (!t || !esperienze.length) return [];
  const lunghezze = esperienze.map((e) => {
    let lunga = 0;
    for (const p of paroleDellEsperienza(e)) {
      const re = new RegExp(`(^|[^a-z0-9])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`);
      if (p.length > lunga && re.test(t)) lunga = p.length;
    }
    return lunga;
  });
  const pezzi = new Set(pezziDelNome(t));
  const max = Math.max(...lunghezze);
  if (!max) {
    const prezzi = [...t.matchAll(/(?:\bda\s*€?\s*|€\s*)(\d+)\b|\b(\d+)\s*(?:€|euro\b|eur\b)/g)].map((m) => m[1] || m[2]);
    const col = prezzi.length ? daUnoA(esperienze.length).map((n) => n - 1)
      .filter((i) => pezziDelNome(esperienze[i].nome).some((x) => prezzi.includes(x))) : [];
    return col.length === 1 ? col : [];
  }
  const pari = daUnoA(esperienze.length).map((n) => n - 1).filter((i) => lunghezze[i] === max);
  if (pari.length === 1) return pari;
  const punti = pari.map((i) => pezziDelNome(esperienze[i].nome).filter((x) => pezzi.has(x)).length);
  const meglio = Math.max(...punti);
  const vincono = pari.filter((_, k) => punti[k] === meglio);
  return vincono.length === 1 ? vincono : pari;
}
// ⚠️ IL MENU DI UN'ESPERIENZA (16 ottobre 2026). Chiesto dal titolare: dopo
// «business lunch» il cliente scriveva MENU e gli arrivava quello alla carta,
// perché la scheda Menu ha due posti soli e il business lunch non ne aveva
// uno. Ora ogni esperienza dice qual è il SUO: uno dei due della scheda Menu,
// oppure uno suo (file o collegamento). null se non ne ha — e allora il bot
// lo dice, invece di mandarne un altro.
// `quale` è quello che finisce nel registro dei menu e decide il «te l'ho già
// mandato oggi»: 'menu', 'degustazione', oppure 'esperienza:<nome>'.
function menuDellEsperienza(cfg, e) {
  if (!e) return null;
  const attivi = menuAttivi(cfg);
  if ((e.menu === 'menu' || e.menu === 'degustazione') && attivi[e.menu]) {
    return { quale: e.menu, ...attivi[e.menu], frase: e.menu === 'menu' ? 'bot_t_menu' : 'bot_t_menu_degustazione', esperienza: e.nome };
  }
  if (e.menu === 'suo' && (e.menuFile || e.menuLink)) {
    return { quale: `esperienza:${e.nome}`, link: e.menuLink || '', file: e.menuFile || '', nome: e.menuNome || '',
      frase: 'bot_t_menu_esperienza', esperienza: e.nome };
  }
  return null;
}

// ⚠️ IL NOME DEL FILE CHE ARRIVA AL CLIENTE (23 novembre 2026, dal titolare,
// con la foto della chat: «esce con vari codici e non il nome del file»). Il
// menu di un'esperienza si salva sul computer con un nome inventato
// («esp-44ef9a4357c3.pdf»: due esperienze non devono pestarsi il file), e su
// WhatsApp arrivava COSÌ — al cliente che aveva chiesto il menu di Natale.
// Ora parte col nome che aveva sul computer di chi l'ha caricato
// («MENU_25_REAR_XMAS.pdf»); senza, col nome dell'esperienza («Pranzo di
// Natale.pdf») o «Menu.pdf». L'estensione è sempre quella del file vero: un
// PDF che si chiama «.jpg» il telefono non lo apre.
function nomeDelFileMenu(m) {
  const vero = String((m && m.file) || '');
  const ext = (vero.match(/\.([a-z0-9]{2,5})$/i) || [, 'pdf'])[1].toLowerCase();
  const pulito = (x) => String(x || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  let nome = pulito(m && m.nome).replace(/\.[a-z0-9]{2,5}$/i, '').trim();
  if (!nome) nome = pulito(m && m.esperienza);
  if (!nome) nome = m && m.quale === 'degustazione' ? 'Menu degustazione' : 'Menu';
  return `${nome.slice(0, 70)}.${ext}`;
}

// Vale quel giorno a quell'ora? Il servizio dell'ora, e i giorni
// dell'esperienza per quel servizio.
function ammessoPer(cfg, e, iso, ora) {
  if (!e) return true;
  // In una festività: quelle spuntate lì. Senza nessuna spunta quel giorno si
  // prenota solo il tavolo, e l'esperienza scelta prima non lo impedisce —
  // sulla prenotazione non finisce (vedi `soloIlTavolo`).
  // ⚠️ «Non lo impedisce» vale per quelle di tutti i giorni: un «Cenone» che
  // esiste solo a Capodanno non si prenota a Santo Stefano.
  const festa = festivitaDelGiorno(cfg, iso);
  if (festa) return festa.esperienze.length ? laNomina(festa, e) : diTuttiIGiorni(e);
  const g = new Date(`${iso}T12:00:00`).getDay();
  return (servizioDellOra(cfg, iso, ora) === 'pranzo' ? e.pranzo : e.cena).includes(g);
}
function turniAmmessi(cfg, iso, e, turni) {
  return e ? turni.filter((o) => ammessoPer(cfg, e, iso, o)) : turni;
}

function menuAttivi(cfg) {
  const m = {};
  // `nome`: come si chiamava il file sul computer di chi l'ha caricato (vedi
  // `nomeDelFileMenu`).
  const uno = (link, file, nome) => {
    const l = String(link || '').trim();
    const f = String(file || '').trim();
    return l || f ? { link: l, file: f, nome: String(nome || '').trim() } : null;
  };
  const menu = uno(cfg.bot_menu_link, cfg.bot_menu_file, cfg.bot_menu_file_nome);
  const degustazione = uno(cfg.bot_menu_degustazione_link, cfg.bot_menu_degustazione_file, cfg.bot_menu_degustazione_file_nome);
  if (menu) m.menu = menu;
  if (degustazione) m.degustazione = degustazione;
  return m;
}
// La frase del menu quando parte come allegato: la riga col {link} non ha
// senso sotto un file, e si toglie. Quello che resta è la didascalia.
function senzaLaRigaDelLink(testo) {
  return String(testo || '').split('\n').filter((r) => !r.includes('{link}')).join('\n').trim();
}
// Quale menu chiede: «degustazione» se lo nomina, «menu» per tutto il resto.
function qualeMenu(testo) {
  const t = normalizza(testo);
  if (/\bdegustazion\w*\b/.test(t)) return 'degustazione';
  return chiedeIlMenu(t) ? 'menu' : null;
}
// Gli è già stato mandato oggi? Allora non si rimanda da soli: si chiede.
function menuGiaMandatoOggi(db, telefono, adesso, quale) {
  const oggi = comeData(adesso);
  const righe = db.prepare('SELECT quale FROM bot_menu_richieste WHERE telefono = ? AND substr(quando, 1, 10) = ?').all(telefono, oggi);
  return righe.some((r) => r.quale === 'tutti' || r.quale === quale);
}

// Il menu nel report: quante richieste, da quante persone, e quante di
// quelle persone hanno POI prenotato — una prenotazione viva nata dopo la
// prima richiesta. È il numero che dice se il menu convince.
function statisticheMenu(db, dal, al) {
  const righe = db.prepare(
    'SELECT telefono, MIN(quando) AS prima, COUNT(*) AS volte FROM bot_menu_richieste '
    + 'WHERE substr(quando, 1, 10) >= ? AND substr(quando, 1, 10) <= ? GROUP BY telefono'
  ).all(dal, al);
  const haPrenotato = db.prepare(
    'SELECT 1 FROM prenotazioni WHERE (telefono = ? OR chat_id = ?) AND creata_at >= ? '
    + "AND stato != 'annullata' LIMIT 1");
  return {
    richieste: righe.reduce((n, r) => n + r.volte, 0),
    persone: righe.length,
    poiPrenotato: righe.filter((r) => haPrenotato.get(r.telefono, r.telefono, r.prima)).length,
  };
}

// A che domanda si torna dopo aver mandato il menu, passo per passo. I passi
// che NON ci sono non lo intercettano: «note» è testo libero («menu
// degustazione per il compleanno» è una nota), i nomi sono nomi, le offerte
// della lista d'attesa scadono per conto loro, e i comandi della sala sono
// un'altra cosa.
const DOMANDA_DOPO_IL_MENU_INGLESE = {
  inizio: '', persone: '',
  esperienza: 'which experience do you prefer',
  scelta: 'would you like to book a table or plan an event',
  locale: 'where would you like to book', altro_locale_persone: 'for how many people',
  giorno: 'which day', servizio: 'lunch or dinner', ora: 'what time',
  telefono: 'your phone number', telefono_altro: 'the phone number',
  email: 'your email address', conferma: 'do you confirm the booking',
  sposta_giorno: 'which day shall I move it to', sposta_servizio: 'lunch or dinner', sposta_ora: 'what time shall I move it to',
  sposta_conferma: 'do you confirm the change',
};
const domandaDopoIlMenu = (passo) => (linguaInCorso === 'en' ? DOMANDA_DOPO_IL_MENU_INGLESE : DOMANDA_DOPO_IL_MENU)[passo];
const DOMANDA_DOPO_IL_MENU = {
  inizio: '', persone: '',          // niente da riprendere: si propone di prenotare
  esperienza: 'quale esperienza preferisci',
  scelta: 'vuoi prenotare un tavolo o organizzare un evento',
  locale: 'dove vuoi prenotare', altro_locale_persone: 'per quante persone',
  giorno: 'per che giorno', servizio: 'pranzo o cena', ora: 'a che ora',
  telefono: 'il numero di telefono', telefono_altro: 'il numero di telefono',
  email: "l'indirizzo email", conferma: 'se confermi la prenotazione',
  sposta_giorno: 'per che giorno la sposto', sposta_servizio: 'pranzo o cena', sposta_ora: 'a che ora la sposto',
  sposta_conferma: 'se confermi lo spostamento',
};

// «Mi mandate il menu?», «avete la carta dei vini?», «cosa si mangia?».
// ⚠️ Parole intere: «menu» non deve scattare dentro «menutrasporto», e «carta»
// da sola è anche la carta di credito — vale solo «la carta», «carta dei…».
function chiedeIlMenu(testo) {
  const t = normalizza(testo);
  // «la carta» solo se la si chiede (mandare, vedere, avere…) o se è «la
  // carta dei vini»: «accettate la carta?» e «pago con la carta» sono la
  // carta di credito, e il menu lì sarebbe una risposta da macchina.
  return /\b(menu|(mand\w*|invi\w*|ved\w*|mostr\w*|av\w+|ricev\w*|pass\w*|gir\w*) (mi |ci )?la carta\b|carta (dei|delle|del) \w+|cosa si mangia|cosa (avete|c e|ce) da mangiare|(che|quali) piatti|listino)\b/.test(t);
}

function annotaNonCapita(db, testo) {
  const n = normalizza(testo).slice(0, 200);
  if (!n) return;
  const esiste = db.prepare('SELECT id FROM bot_non_capite WHERE normalizzato = ?').get(n);
  if (esiste) {
    db.prepare("UPDATE bot_non_capite SET volte = volte + 1, ultima_at = datetime('now','localtime') WHERE id = ?").run(esiste.id);
  } else {
    db.prepare('INSERT INTO bot_non_capite (testo, normalizzato) VALUES (?, ?)').run(String(testo).slice(0, 500), n);
  }
}

// ---------------------------------------------------------------------------
//  Lo stato della conversazione
// ---------------------------------------------------------------------------

// ⚠️ Una conversazione lasciata a metà NON dura per sempre. Alla sala questa
// scadenza c'era già (mezz'ora); al cliente no, ed era il lato che fa danno.
//
// Il guasto visto: un cliente comincia a prenotare il 30 agosto e si ferma
// alla domanda sul giorno. Tre settimane dopo torna e scrive «ciao» — e il bot
// gli risponde «non ho capito la data», riproponendogli l'elenco di allora,
// che comincia con «domenica 30 agosto». Se lui scrive quella data,
// interpretaData la porta all'anno dopo (è passata) e il tavolo finisce nel
// 2027. Nessuno se ne accorge: né il cliente, né il locale.
//
// Dodici ore: coprono «stasera ne parlo con mia moglie e ti dico», e non
// arrivano al giorno dopo, quando l'elenco dei giorni proposti è comunque da
// rifare.
const CONVERSAZIONE_ORE = 12;

function conversazioneScaduta(riga, adesso = new Date()) {
  if (!riga || !riga.passo || riga.passo === 'inizio') return false;
  if (!riga.aggiornata_at) return false;
  const quando = new Date(String(riga.aggiornata_at).replace(' ', 'T'));
  if (Number.isNaN(quando.getTime())) return false;
  return (adesso - quando) / 3600000 >= CONVERSAZIONE_ORE;
}

// ---------------------------------------------------------------------------
//  La conversazione lasciata a metà
// ---------------------------------------------------------------------------
//  Due cose diverse, e vale la pena tenerle distinte:
//
//  A. il SALUTO RIAPRE — chi torna dopo un po' e scrive «ciao» vuole
//     ricominciare, non rispondere alla domanda rimasta in sospeso. Prima
//     quel «ciao» veniva letto come risposta e tornava indietro un «non ho
//     capito la data». Nessun timer butta via niente: decide il cliente.
//  B. il RICHIAMO — dopo un po' di silenzio il bot chiede «sei ancora lì?»,
//     una volta sola. È l'unico dei due che RECUPERA prenotazioni invece di
//     limitarsi a non rovinarle.

// Minuti di silenzio su quella riga. null se non si sa.
function minutiFermi(riga, adesso = new Date()) {
  if (!riga || !riga.aggiornata_at) return null;
  const quando = new Date(String(riga.aggiornata_at).replace(' ', 'T'));
  if (Number.isNaN(quando.getTime())) return null;
  return (adesso - quando) / 60000;
}

// ⚠️ I passi su cui il saluto riapre sono un elenco ESPLICITO, non «tutti
// tranne inizio». Fuori restano di proposito:
//  - «nome»: «Salvi» e «Salvo» sono cognomi veri, e scambiarli per un «salve»
//    vorrebbe dire buttare via il nome di chi sta prenotando;
//  - «note»: è testo libero, e «ciao» lì dentro potrebbe essere davvero la nota;
//  - «attesa_*»: c'è un posto offerto che scade per conto suo, e riaprire
//    vorrebbe dire far perdere l'offerta a chi stava per accettarla;
//  - «sposta_*» e «annulla_*»: sono percorsi corti e voluti, non ci si perde;
//  - «sala_*»: sono i comandi del locale, hanno una scadenza loro.
const PASSI_CHE_RIAPRONO = ['locale', 'altro_locale_persone', 'esperienza', 'persone', 'giorno', 'servizio', 'ora', 'telefono', 'email'];

function riapreConUnSaluto(cfg, riga, testo, adesso = new Date()) {
  if (!riga || !PASSI_CHE_RIAPRONO.includes(riga.passo)) return false;
  const minuti = num(cfg.bot_riapre_minuti, 10);
  if (minuti <= 0) return false;            // 0 = spento
  const fermi = minutiFermi(riga, adesso);
  if (fermi === null || fermi < minuti) return false;
  return eSalutoStorto(testo);
}

// Cosa manca, detto a parole, per la frase del richiamo. Un «sei ancora lì?»
// che non dice a cosa costringe a scorrere indietro la chat. Ognuna sta dopo
// «Ti stavo chiedendo …»: «Eravamo rimasti a {cosa}» dava «a quale esperienza
// preferisci», «a per che giorno», «a l'orario» (20 ottobre 2026).
const COSA_MANCA = {
  scelta: 'se vuoi prenotare un tavolo o organizzare un evento',
  locale: 'dove vuoi prenotare',
  altro_locale_persone: 'per quante persone',
  esperienza: 'quale esperienza preferisci',
  persone: 'per quante persone',
  giorno: 'per che giorno',
  servizio: 'se preferisci pranzo o cena',
  ora: "l'orario",
  nome: 'il nome',
  telefono: 'il numero di telefono',
  note: 'se hai allergie o richieste particolari',
  email: "l'indirizzo email",
  // I passi di «non sono io» — sennò chi correggeva il nome e si distraeva
  // non veniva richiamato, a differenza di chi era rimasto su una domanda
  // qualsiasi.
  nome_nuovo: 'il nome',
  nome_altro: 'a che nome segnarla',
  telefono_altro: 'il numero di telefono della persona per cui prenoti',
};
const COSA_MANCA_INGLESE = {
  scelta: 'whether you\'d like to book a table or plan an event',
  locale: 'where you\'d like to book',
  altro_locale_persone: 'for how many people',
  esperienza: 'which experience you prefer',
  persone: 'for how many people',
  giorno: 'for which day',
  servizio: 'whether you prefer lunch or dinner',
  ora: 'the time',
  nome: 'your name',
  telefono: 'your phone number',
  note: 'whether you have any allergies or special requests',
  email: 'your email address',
  nome_nuovo: 'the name',
  nome_altro: 'which name to put it under',
  telefono_altro: 'the phone number of the person you\'re booking for',
};
// Cosa si stava chiedendo, nella lingua della chat che si sta elaborando.
const cosaManca = (passo) => (linguaInCorso === 'en' ? COSA_MANCA_INGLESE : COSA_MANCA)[passo] || dico('i dettagli della prenotazione', 'the details of your booking');
const PASSI_DA_RICHIAMARE = Object.keys(COSA_MANCA);

// «Non voglio più prenotare», «lascia stare», «ho cambiato idea»: il cliente
// RINUNCIA. Visto in una chat vera (23 ottobre 2026): dopo il menu, «Non
// voglio più prenotare» passava per un «no» all'esperienza scelta e il bot
// riproponeva l'elenco; e la conversazione restava aperta, quindi più tardi
// sarebbe partito anche «Sei ancora lì?». Si chiude: «OK! Non ho prenotato
// niente», passo «inizio» — che il richiamo non guarda.
// ⚠️ Solo se il messaggio è QUELLO, tolte le cortesie («no grazie», «ok»,
// «purtroppo»). «Lascia stare il business lunch, prendo la carta» non è una
// rinuncia: è una correzione, e se ne occupa il passo. «Niente» da solo
// neanche: alla domanda delle allergie vuol dire «nessuna».
const CORTESIE_DELLA_RINUNCIA = /\b(no|grazie|mille|ciao|ok|okay|va bene|allora|scusa|scusate|scusami|comunque|per ora|per adesso|alla fine|purtroppo|magari|buona giornata|buona serata|arrivederci|a presto|guarda|senti|ehm|davvero|sorry|per favore|perfavore|per piacere|please)\b/g;
const RINUNCIA = new RegExp('^(?:'
  + 'non (?:voglio|vogliamo|vorrei|vorremmo|devo|dobbiamo|desidero|desideriamo) (?:piu )?(?:prenotare(?: piu)?|prenotarlo|prenotarla|fare la prenotazione|piu)'
  + '|non (?:prenoto|prenotiamo|prenotare|prenotate)(?: piu)?'
  + '|non (?:mi|ci) (?:serve|interessa)(?: piu)?(?: prenotare)?'
  + '|non (?:e|serve) piu(?: (?:necessario|il caso))?'
  + '|non (?:posso|possiamo) piu(?: venire)?|non (?:posso|possiamo) venire piu'
  + '|lascia(?:mo|te)? (?:perdere|stare)'
  + '|(?:ho|abbiamo) cambiato idea|ci (?:ho|abbiamo) ripensato|(?:ho|abbiamo) deciso di non prenotare'
  + '|(?:niente|nessuna) prenotazione'
  + ')$');
function vuoleRinunciare(testo) {
  const t = normalizza(testo).replace(/[^a-z\s]/g, ' ').replace(CORTESIE_DELLA_RINUNCIA, ' ').replace(/\s+/g, ' ').trim();
  return !!t && RINUNCIA.test(t);
}
// «Voglio cambiare il menu», «un altro menu», «cambio esperienza»: dopo aver
// scelto, il cliente ci ripensa (dal titolare, 23 ottobre 2026). Si torna
// all'elenco delle esperienze, tenendo le persone. Solo il messaggio intero,
// come per la rinuncia: «cambio esperienza, prendo la carta» lo prende già il
// passo, che riconosce il nome.
const PAROLE_DEL_CAMBIO = /\b(?:voglio|vorrei|volevo|posso|possiamo|preferisco|preferirei|vorremmo|vogliamo|ho|abbiamo|cambiare|cambio|cambia|cambiamo|scegliere|sceglierne|prendere|sbagliato|il|la|l|un|una|di|altro|altra|diverso|diversa|menu|esperienza|formula|proposta)\b/g;
function vuoleCambiareEsperienza(testo) {
  const t = normalizza(testo).replace(/[^a-z\s]/g, ' ').replace(CORTESIE_DELLA_RINUNCIA, ' ').replace(/\s+/g, ' ').trim();
  if (!/\b(?:menu|esperienza|formula|proposta)\b/.test(t)) return false;
  // Altre parole («il menu di pesce», «la carta dei vini») e non è solo un cambio.
  if (t.replace(PAROLE_DEL_CAMBIO, ' ').trim()) return false;
  // E serve il cambio: «il menu» da solo è la richiesta del menu (MENU).
  return /\b(?:cambiare|cambio|cambia|cambiamo|altro|altra|diverso|diversa|sbagliato)\b/.test(t);
}
// «Torna indietro», «indietro», «ho sbagliato»: la domanda di prima (vedi
// «elaboraMessaggio», che tiene la storia dei passi).
const INDIETRO = /^(?:(?:torna|tornare|torniamo|tornate|vai|andiamo|torno|possiamo tornare|posso tornare|voglio tornare|vorrei tornare) )?(?:indietro|al passo (?:precedente|prima)|alla domanda (?:precedente|di prima)|un passo indietro|passo precedente)$|^(?:ho|abbiamo) sbagliato(?: (?:risposta|scelta|giorno|data|orario|ora|numero|nome))?$/;
function vuoleTornareIndietro(testo) {
  const t = normalizza(testo).replace(/[^a-z\s]/g, ' ').replace(CORTESIE_DELLA_RINUNCIA, ' ').replace(/\s+/g, ' ').trim();
  return !!t && INDIETRO.test(t);
}

// I passi di una prenotazione NUOVA in corso: lì una rinuncia chiude tutto.
// Fuori (nessuna conversazione aperta, chi ha già un tavolo, lo spostamento)
// «non voglio più» può voler dire altro, e se ne occupano quei rami.
const PASSI_DELLA_PRENOTAZIONE = new Set([...PASSI_DA_RICHIAMARE, 'conferma', 'email']);

// Il simulatore della piattaforma usa numeri finti che cominciano per 000:
// non sono su WhatsApp, e niente di automatico deve provare a scrivergli.
function eSimulatore(telefono) {
  return /^000/.test(String(telefono || ''));
}

// Chi va richiamato adesso. NON manda niente: chi manda è il server, che è
// l'unico posto che sa se WhatsApp è collegato.
function daRichiamare(db, cfg, adesso = new Date()) {
  if (!boolDi(cfg.bot_richiamo_attivo)) return [];
  const minuti = num(cfg.bot_richiamo_minuti, 15);
  if (minuti <= 0) return [];
  // ⚠️ Non di notte. Un «sei ancora lì?» alle due del mattino è il modo più
  // rapido di far bloccare il numero del ristorante.
  if (!eOrarioAvvisi(cfg, adesso)) return [];
  const righe = db.prepare(
    'SELECT * FROM bot_conversazioni WHERE richiamata_at IS NULL'
  ).all();
  const adessoTesto = quandoLeggibile(adesso);
  return righe.filter((r) => {
    if (!PASSI_DA_RICHIAMARE.includes(r.passo)) return false;
    // ⚠️ Mai al simulatore: il suo numero finto (000…) non è su WhatsApp, e
    // il richiamo falliva ogni minuto per dodici ore — «1 richiamo non
    // partiti» a raffica nel registro, visto dal titolare.
    if (eSimulatore(r.telefono)) return false;
    // ⚠️ Mai su chi è in mano a una persona. Il silenzio dell'operatore è la
    // colonna «muto_fino» su QUESTA STESSA riga: un richiamo lì vorrebbe dire
    // il bot che parla sopra chi sta rispondendo a mano.
    if (r.muto_fino && r.muto_fino > adessoTesto) return false;
    // Chi ha scritto STOP non riceve più niente, e questo non fa eccezione.
    if (haDettoBasta(db, r.telefono, r.telefono)) return false;
    // Già scaduta: non è più una conversazione da riprendere, è roba vecchia.
    if (conversazioneScaduta(r, adesso)) return false;
    const fermi = minutiFermi(r, adesso);
    return fermi !== null && fermi >= minuti;
  }).map((r) => {
    // A chi scrive in inglese: la cosa che si stava chiedendo, e la frase
    // stessa (`frase`), in inglese. Il server usa quella al posto della sua.
    const inglese = r.lingua === 'en' && boolDi(cfg.bot_inglese);
    return { ...r, cosa: conLingua(inglese ? 'en' : 'it', () => cosaManca(r.passo)), frase: inglese ? frasiInglesi(db, cfg).bot_t_richiamo : '' };
  });
}

// Si lascia andare: passo a «inizio» e dati buttati. ⚠️ Passa da «scriviStato»
// di proposito, che è l'unico posto che sa cosa NON si deve toccare su quella
// riga — «muto_fino» sopra tutto.
// (9 novembre 2026, dal titolare: «fallo ricordare la prenotazione».) Prima
// di buttarli, il passo e i dati si mettono da parte nella colonna `lasciata`:
// se il cliente riscrive, il bot gliela ricorda (vedi «gestisciLaLasciata»).
// Solo se c'è qualcosa da ricordare — le persone o il giorno: una
// conversazione ferma alla prima domanda non ha niente da riprendere.
function lasciaAndare(db, telefono, adesso = new Date()) {
  const r = db.prepare('SELECT passo, dati FROM bot_conversazioni WHERE telefono = ?').get(telefono);
  let dati = {};
  try { dati = JSON.parse((r && r.dati) || '{}') || {}; } catch { dati = {}; }
  scriviStato(db, telefono, 'inizio', {}, adesso);
  const lasciata = r && PASSI_DA_RICHIAMARE.includes(r.passo) && (dati.persone || dati.data)
    ? JSON.stringify({ passo: r.passo, dati, quando: quandoLeggibile(adesso) }) : null;
  db.prepare('UPDATE bot_conversazioni SET lasciata = ? WHERE telefono = ?').run(lasciata, telefono);
}

function segnaRichiamata(db, telefono, adesso = new Date()) {
  db.prepare('UPDATE bot_conversazioni SET richiamata_at = ? WHERE telefono = ?')
    .run(quandoLeggibile(adesso), telefono);
}

// ⚠️ Richiamato e ancora zitto: dopo un'altra attesa si lascia andare. Il
// moltiplicatore è quattro, non uno: col richiamo a 15 minuti vuol dire un'ora,
// che è quanto un ristoratore si aspetta da «poi lascia perdere». E non è mai
// un'amnesia a sorpresa — a quel cliente il bot ha già chiesto «sei ancora lì?».
const DOPO_IL_RICHIAMO = 4;

// ⚠️ L'attesa si conta DAL RICHIAMO, e insieme dall'ultimo messaggio: vale la
// più corta delle due. Si contava solo dall'ultimo messaggio del cliente, e un
// richiamo partito tardi chiudeva la conversazione nello stesso minuto in cui
// partiva. Visto dal titolare in una chat vera (9 novembre 2026): la domanda
// delle allergie alle 16:36, «Sei ancora lì?» alle 18:30 (prima non poteva
// partire: fuori dagli orari degli avvisi, o WhatsApp non collegato), e alle
// 18:30 stesse — 114 minuti di silenzio, più di un'ora — la conversazione
// veniva lasciata andare. Alle 19:03 il cliente rispondeva «non mangiamo
// latticini ma non siamo allergici», e il bot si ripresentava da capo: «Ciao,
// sono Aurora…». La prenotazione era persa, e il cliente aveva fatto tutto giusto.
// L'ultimo messaggio resta nel conto per chi RISPONDE al richiamo e poi si
// ferma di nuovo: il richiamo è uno solo, e un'ora dopo la sua ultima
// risposta si lascia andare come prima.
function minutiDa(quando, adesso = new Date()) {
  if (!quando) return null;
  const d = new Date(String(quando).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? null : (adesso - d) / 60000;
}
function daLasciareAndare(db, cfg, adesso = new Date()) {
  const minuti = num(cfg.bot_richiamo_minuti, 15);
  if (minuti <= 0) return [];
  return db.prepare('SELECT * FROM bot_conversazioni WHERE richiamata_at IS NOT NULL').all()
    .filter((r) => {
      if (!PASSI_DA_RICHIAMARE.includes(r.passo)) return false;
      const fermi = minutiFermi(r, adesso);
      const dalRichiamo = minutiDa(r.richiamata_at, adesso);
      if (fermi === null || dalRichiamo === null) return false;
      return Math.min(fermi, dalRichiamo) >= minuti * DOPO_IL_RICHIAMO;
    });
}

// ---------------------------------------------------------------------------
//  La lista d'attesa
// ---------------------------------------------------------------------------
//  Chi trova pieno lascia il nome. Ogni minuto il server chiede a
//  `chiDaAvvisareInAttesa` se per qualcuno si è liberato un posto, e a quello
//  scrive. Le regole che contano:
//   - UNO alla volta per giornata: un posto solo non si propone a due persone,
//     sennò la seconda che dice SÌ trova di nuovo pieno e ci resta male due volte;
//   - chi riceve la proposta ha un tempo per rispondere (bot_attesa_minuti); se
//     non risponde torna IN CODA, non sparisce — magari stava guidando;
//   - un turno passato chiude l'attesa da solo, senza scrivere niente: «non si
//     è liberato niente» a serata finita è una notizia che non serve a nessuno.
const ATTESE_APERTE = ['in_attesa', 'avvisata'];

function attesaAperta(db, telefono, data) {
  return db.prepare('SELECT * FROM bot_attese WHERE telefono = ? AND data = ? AND stato IN '
    + dentro(ATTESE_APERTE) + ' ORDER BY creata_at LIMIT 1').get(telefono, data);
}

// Una richiesta per persona per giornata: chi scrive due volte «sì» non deve
// finire in lista due volte, e chi chiedeva le 20:00 e poi «qualunque orario»
// tiene la prima richiesta.
function mettiInAttesa(db, d, adesso = new Date()) {
  const gia = attesaAperta(db, d.telefono, d.data);
  if (gia) return { riga: gia, gia: true };
  const info = db.prepare('INSERT INTO bot_attese (telefono, nome, cognome, persone, data, ora, creata_at) '
    + 'VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(d.telefono, d.nome || '', d.cognome || '', d.persone, d.data, d.ora || '', quandoLeggibile(adesso));
  return { riga: db.prepare('SELECT * FROM bot_attese WHERE id = ?').get(info.lastInsertRowid), gia: false };
}

function listaDAttesa(db, data) {
  return db.prepare('SELECT * FROM bot_attese WHERE data = ? AND stato IN ' + dentro(ATTESE_APERTE)
    + ' ORDER BY creata_at, id').all(data);
}

// Se il cliente stava rispondendo a una proposta, la conversazione va
// riportata all'inizio: sennò il suo prossimo «ciao» verrebbe letto come
// risposta a un posto che non c'è più.
function azzeraSeAspettava(db, telefono) {
  db.prepare("UPDATE bot_conversazioni SET passo = 'inizio', dati = '{}' WHERE telefono = ? AND passo = 'attesa_libero'")
    .run(telefono);
}

function togliDallaAttesa(db, id, stato = 'tolta') {
  const r = db.prepare('SELECT * FROM bot_attese WHERE id = ?').get(id);
  if (!r || !ATTESE_APERTE.includes(r.stato)) return null;
  db.prepare('UPDATE bot_attese SET stato = ? WHERE id = ?').run(stato, id);
  azzeraSeAspettava(db, r.telefono);
  return r;
}

// ⚠️ CHI HA UN TAVOLO NON ASPETTA PIÙ UN POSTO PER QUEL GIORNO.
// Vale comunque sia nato il tavolo: dal bot, dalla sala, da una telefonata
// segnata a mano. Prima valeva SOLO per chi prenotava dalla lista (`attesaId`),
// e chi otteneva un tavolo per un'altra strada ci restava dentro: più tardi il
// bot gli scriveva «🎉 Si è liberato un posto!» per un tavolo che aveva già in
// mano, e quello chiamava il locale per capire se ne aveva uno o due.
// Riprodotto, non immaginato.
// ⚠️ Si chiama DOPO aver creato o spostato la prenotazione, e da tutte le
// strade: una sistemata e le altre no è come non averlo fatto.
function esceDallaLista(db, telefono, data, prenotazioneId = null) {
  if (!telefono || !data) return [];
  const righe = db.prepare('SELECT * FROM bot_attese WHERE telefono = ? AND data = ? AND stato IN '
    + dentro(ATTESE_APERTE)).all(telefono, data);
  for (const r of righe) {
    db.prepare("UPDATE bot_attese SET stato = 'prenotata', prenotazione_id = ? WHERE id = ?")
      .run(prenotazioneId, r.id);
    // Se stava rispondendo a «si è liberato un posto», la sua conversazione
    // torna all'inizio: il suo «sì» non deve prenotare una seconda volta.
    azzeraSeAspettava(db, r.telefono);
  }
  return righe;
}

// CANCELLA da chi non ha prenotazioni ma sta in lista: è la lista che vuole lasciare.
function toglieDaTutteLeAttese(db, telefono) {
  const aperte = db.prepare('SELECT id FROM bot_attese WHERE telefono = ? AND stato IN ' + dentro(ATTESE_APERTE)).all(telefono);
  for (const r of aperte) togliDallaAttesa(db, r.id, 'rinunciata');
  return aperte.length;
}

// La proposta non è andata a buon fine (nessuna risposta, o il messaggio non
// è partito): si torna in coda, in fondo. Chi c'era dietro passa avanti.
function rimettiInAttesa(db, id, adesso = new Date()) {
  const r = db.prepare('SELECT * FROM bot_attese WHERE id = ?').get(id);
  if (!r || r.stato !== 'avvisata') return null;
  db.prepare("UPDATE bot_attese SET stato = 'in_attesa', avvisata_at = NULL, avvisata_ora = '', scade_at = NULL, "
    + 'creata_at = ? WHERE id = ?').run(quandoLeggibile(adesso), id);
  azzeraSeAspettava(db, r.telefono);
  return r;
}

function turnoPassato(cfg, r, adesso) {
  const oggi = comeData(adesso);
  if (r.data < oggi) return true;
  if (r.data > oggi) return false;
  const adessoMin = adesso.getHours() * 60 + adesso.getMinutes();
  if (r.ora) return inMinuti(r.ora) <= adessoMin;
  const turni = turniDelGiorno(cfg, r.data);
  return !turni.length || Math.max(...turni.map(inMinuti)) <= adessoMin;
}

// Il turno da proporre a questa richiesta, o '' se non c'è. Passa da
// `turniDisponibili`, cioè dalle stesse regole di chi prenota (posti, preavviso,
// giorno bloccato): un posto che il bot non darebbe a un nuovo cliente non lo
// propone nemmeno a chi aspetta.
function turnoLiberoPer(db, cfg, r, adesso) {
  const liberi = turniDisponibili(db, cfg, r.data, r.persone, adesso);
  if (r.ora) return liberi.includes(r.ora) ? r.ora : '';
  return liberi[0] || '';
}

// Ogni minuto. Fa pulizia (turni passati, proposte senza risposta) e poi
// decide a chi proporre un posto. NON manda niente: restituisce a chi
// scrivere, e il messaggio lo manda il server — che è l'unico a sapere se
// WhatsApp è collegato. Le righe vengono segnate «avvisata» qui, prima
// dell'invio: se l'invio poi fallisce, il server le rimette in coda.
// La pulizia, e chi va avvisato che il suo tempo è finito.
// ⚠️ Chi non risponde in tempo tornava in coda IN SILENZIO: aveva letto «si è
// liberato un posto, rispondi SÌ entro trenta minuti», e poi più niente. Se
// rispondeva al minuto trentacinque si sentiva dire «il posto è stato preso»,
// che per giunta è un'altra cosa — lì il posto l'ha preso qualcun altro, qui è
// il tempo a essere finito. Adesso glielo si dice, e si dice anche che resta
// in lista: è la differenza fra una porta chiusa e una coda.
// ⚠️ NON avvisa chi scade perché il turno è passato (serata finita): «non si è
// liberato niente» a cose fatte è una notizia che non serve a nessuno.
// Come per le proposte, qui non si manda niente: si dice a chi scrivere, e il
// messaggio lo manda il server, che è l'unico a sapere se WhatsApp è collegato.
function scadenzeDellaAttesa(db, cfg, adesso = new Date()) {
  const adessoStr = quandoLeggibile(adesso);
  const aperte = db.prepare('SELECT * FROM bot_attese WHERE stato IN ' + dentro(ATTESE_APERTE)
    + ' ORDER BY creata_at, id').all();
  const tornati = [];
  for (const r of aperte) {
    if (turnoPassato(cfg, r, adesso)) togliDallaAttesa(db, r.id, 'scaduta');
    else if (r.stato === 'avvisata' && r.scade_at && r.scade_at < adessoStr) {
      // L'ora da nominare è quella PROPOSTA, che «rimettiInAttesa» sta per
      // cancellare: si legge prima.
      const ora = r.avvisata_ora || r.ora || '';
      if (rimettiInAttesa(db, r.id, adesso)) tornati.push({ ...r, ora });
    }
  }
  return tornati;
}

function chiDaAvvisareInAttesa(db, cfg, adesso = new Date()) {
  const adessoStr = quandoLeggibile(adesso);
  scadenzeDellaAttesa(db, cfg, adesso);

  const minuti = Math.max(num(cfg.bot_attesa_minuti, 30), 5);
  const scadenza = quandoLeggibile(new Date(adesso.getTime() + minuti * 60 * 1000));
  const proposte = [];
  const giorniConProposta = new Set(db.prepare("SELECT DISTINCT data FROM bot_attese WHERE stato = 'avvisata'").all().map((x) => x.data));
  const inCoda = db.prepare("SELECT * FROM bot_attese WHERE stato = 'in_attesa' ORDER BY creata_at, id").all();
  for (const r of inCoda) {
    if (giorniConProposta.has(r.data)) continue;
    const ora = turnoLiberoPer(db, cfg, r, adesso);
    if (!ora) continue;
    db.prepare("UPDATE bot_attese SET stato = 'avvisata', avvisata_at = ?, avvisata_ora = ?, scade_at = ? WHERE id = ?")
      .run(adessoStr, ora, scadenza, r.id);
    scriviStato(db, r.telefono, 'attesa_libero',
      { attesaId: r.id, persone: r.persone, data: r.data, ora, nome: r.nome, cognome: r.cognome }, adesso);
    giorniConProposta.add(r.data);
    proposte.push({ ...r, ora, minuti });
  }
  return proposte;
}

function statoDi(db, telefono, adesso) {
  let r = db.prepare('SELECT * FROM bot_conversazioni WHERE telefono = ?').get(telefono);
  if (!r) {
    db.prepare('INSERT INTO bot_conversazioni (telefono, passo) VALUES (?, ?)').run(telefono, 'inizio');
    r = db.prepare('SELECT * FROM bot_conversazioni WHERE telefono = ?').get(telefono);
  }
  let dati = {};
  try { dati = JSON.parse(r.dati || '{}'); } catch { dati = {}; }
  // Scaduta: si riparte da capo, e soprattutto si buttano i DATI. Tenerli
  // vorrebbe dire riproporre l'elenco dei giorni di tre settimane fa.
  if (adesso && conversazioneScaduta(r, adesso)) return { ...r, passo: 'inizio', dati: {} };
  return { ...r, dati };
}

// ⚠️ L'ora la si RICEVE, non la si prende dall'orologio. Chi scrive lo stato e
// chi ne misura l'età devono guardare lo stesso orologio: scrivendo l'ora vera
// e leggendola con l'`adesso` di chi ha chiamato, una conversazione appena
// salvata può risultare vecchia di giorni. In prova salta subito; in esercizio
// salterebbe fuori il giorno in cui l'ora del computer viene corretta.
function scriviStato(db, telefono, passo, dati, adesso = new Date()) {
  // ⚠️ Si tocca SOLO quello che riguarda il percorso. In particolare NON si
  // tocca «muto_fino», che sta sulla stessa riga: è il silenzio di quando una
  // persona sta rispondendo a mano, e azzerarlo qui vorrebbe dire il bot che
  // ricomincia a parlare sopra di lei.
  //
  // Il richiamo invece si dimentica quando si riparte da capo: «una volta sola»
  // vale per la conversazione, non per sempre. Senza questo, chi ha prenotato
  // una volta non verrebbe più richiamato mai più.
  db.prepare(
    'UPDATE bot_conversazioni SET passo = ?, dati = ?, aggiornata_at = ?'
    + (passo === 'inizio' ? ', richiamata_at = NULL' : '')
    + ' WHERE telefono = ?'
  ).run(passo, JSON.stringify(dati || {}), quandoLeggibile(adesso), telefono);
}

// «2026-08-30 22:54:37», come lo scriveva SQLite: l'archivio è già pieno di
// righe in quel formato e si confrontano fra loro come testo.
function quandoLeggibile(adesso) {
  const d = adesso instanceof Date ? adesso : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function salvaStato(db, telefono, passo, dati) {
  scriviStato(db, telefono, passo, dati, new Date());
}

function azzeraStato(db, telefono) {
  salvaStato(db, telefono, 'inizio', {});
}

// L'ora di riferimento arriva da fuori e non da `Date.now()`: mescolare due
// sorgenti di tempo nello stesso confronto è il modo classico per ottenere un
// silenzio che non scatta, o che non finisce mai. Tutto il file usa l'ora
// LOCALE nel formato 'sv-SE', come il resto del progetto.
function zittisci(db, telefono, ore, adesso = new Date()) {
  const fino = new Date(adesso.getTime() + ore * 3600 * 1000).toLocaleString('sv-SE');
  // ⚠️ La riga si CREA se manca. Era un UPDATE e basta: a chi non aveva mai
  // scritto al bot — il locale gli risponde a mano per primo — il silenzio non
  // si salvava, e al suo primo messaggio il bot gli parlava sopra alla
  // persona. Trovato dalla prova sull'annuncio della persona, non in sala.
  db.prepare('INSERT OR IGNORE INTO bot_conversazioni (telefono) VALUES (?)').run(telefono);
  db.prepare('UPDATE bot_conversazioni SET muto_fino = ? WHERE telefono = ?').run(fino, telefono);
}

// L'annuncio «ti risponde una persona»: quando è stato fatto, se è recente,
// e come si dimentica quando la persona ha finito. Vale per tutte le strade
// con cui una persona entra (codice R, telefono del locale, scheda Chat): un
// cliente che se lo sente dire due volte pensa che ci siano due persone.
function segnaPersona(db, telefono, adesso = new Date()) {
  db.prepare('INSERT OR IGNORE INTO bot_conversazioni (telefono) VALUES (?)').run(telefono);
  db.prepare('UPDATE bot_conversazioni SET persona_at = ? WHERE telefono = ?')
    .run(adesso.toLocaleString('sv-SE'), telefono);
}

function personaAnnunciata(db, telefono, ore, adesso = new Date()) {
  const r = db.prepare('SELECT persona_at FROM bot_conversazioni WHERE telefono = ?').get(telefono);
  if (!r || !r.persona_at) return false;
  const limite = new Date(adesso.getTime() - Math.max(1, ore) * 3600 * 1000).toLocaleString('sv-SE');
  return r.persona_at > limite;
}

function scordaPersona(db, telefono) {
  return db.prepare('UPDATE bot_conversazioni SET persona_at = NULL WHERE telefono = ? AND persona_at IS NOT NULL')
    .run(telefono).changes;
}

function eMuto(db, telefono, adesso) {
  const r = db.prepare('SELECT muto_fino FROM bot_conversazioni WHERE telefono = ?').get(telefono);
  if (!r || !r.muto_fino) return false;
  return r.muto_fino > adesso.toLocaleString('sv-SE');
}

// Il tetto di risposte per chat, fra 3 e 200 (scritto male vale 20).
function tettoRisposte(cfg) {
  return Math.min(Math.max(num(cfg.bot_max_risposte, 20), 3), 200);
}
// Quante ne ha contate oggi questa chat, senza contarne un'altra.
function risposteDiOggi(db, telefono, adesso) {
  const r = db.prepare('SELECT risposte_oggi, giorno_risposte FROM bot_conversazioni WHERE telefono = ?').get(telefono);
  return r && r.giorno_risposte === comeData(adesso) ? r.risposte_oggi : 0;
}
function rimettiIlConto(db, telefono, adesso, quante) {
  db.prepare('UPDATE bot_conversazioni SET risposte_oggi = ?, giorno_risposte = ? WHERE telefono = ?')
    .run(quante, comeData(adesso), telefono);
}

// Tetto di risposte per chat: se qualcuno scrive a raffica, il bot si ferma
// invece di fare ping-pong all'infinito.
function contaRisposta(db, telefono, adesso) {
  const oggi = comeData(adesso);
  const r = db.prepare('SELECT risposte_oggi, giorno_risposte FROM bot_conversazioni WHERE telefono = ?').get(telefono);
  if (!r || r.giorno_risposte !== oggi) {
    db.prepare('UPDATE bot_conversazioni SET risposte_oggi = 1, giorno_risposte = ? WHERE telefono = ?').run(oggi, telefono);
    return 1;
  }
  const nuovo = r.risposte_oggi + 1;
  db.prepare('UPDATE bot_conversazioni SET risposte_oggi = ? WHERE telefono = ?').run(nuovo, telefono);
  return nuovo;
}

// ---------------------------------------------------------------------------
//  IL CUORE: da un messaggio a una risposta
// ---------------------------------------------------------------------------
//  Non sa cosa sia WhatsApp. Prende testo e restituisce:
//    { risposte: ['...'], passaAUmano: bool, prenotazione: {...} | null }
//  È la parte che `prova-bot.js` fa girare senza telefono e senza internet.

// Senza numeri davanti: un cliente al primo messaggio non sa cosa vuol dire
// «rispondi con 2», e in tanti hanno provato a scrivere «2» pensando fosse il
// numero di persone lasciato a metà. Si risponde ricopiando l'orario o il
// giorno così com'è, che è esattamente quello che interpretaOra/interpretaData
// sanno già leggere.
//
// Uno per riga: in colonna si scorrono con l'occhio, mentre in fila su una riga
// sola diventano un blocco di testo che su un telefono si legge male.
//
// Gli orari vanno a capo SENZA virgola in fondo. Quella virgola è la stessa che
// il ristoratore scrive nelle impostazioni per separare i turni («20:00,22:00»),
// e ritrovarsela stampata nel messaggio al cliente fa sembrare che il bot stia
// ricopiando l'impostazione invece di comporre una frase.
// Gli orari da proporre al cliente. Uno per riga, senza numeri davanti e
// senza virgole: si risponde copiando l'orario (vedi le prove). Ma quando ci
// sono pranzo E cena, dodici righe di fila non si leggono più — e il cliente
// che vuole cenare deve scorrere tutto il pranzo per arrivarci. Allora una
// riga per servizio, con gli orari separati dal punto in mezzo.
//
// ⚠️ Coi TURNI ogni riga dice anche la fascia: «*1° turno* · dalle 19:30
// alle 21:00». Deciso dal titolare: chi prenota sa da subito fin quando il
// tavolo è suo, e nessuno si sente dire a sorpresa «dobbiamo liberare il
// tavolo». La fine si scrive solo se il titolare l'ha scritta: i turni salvati
// col solo inizio dicono «alle 19:30», senza inventare un orario.
function elencoTurni(turni, cfg, iso) {
  if (!cfg || !iso) return turni.join('\n');
  const riga = (t) => rigaTurno(cfg, iso, t);
  const conTurni = turni.some((t) => numeroDelTurno(cfg, iso, t));
  const pranzo = turni.filter((t) => servizioDellOra(cfg, iso, t) === 'pranzo');
  const cena = turni.filter((t) => !pranzo.includes(t));
  // Gli orari scelti (vedi `slotDelGiorno`) stanno su una riga sola:
  // «19:30 · 20:00 · 20:30» — un turno per riga, invece, perché ha la fine.
  const slot = slotDelGiorno(cfg, iso);
  const blocco = (lista, s) => (slot[s] ? lista.join(' · ') : lista.map(riga).join('\n'));
  if (!pranzo.length || !cena.length) return blocco(turni, pranzo.length ? 'pranzo' : 'cena');
  if (conTurni) return `*${dico('Pranzo', 'Lunch')}*\n${blocco(pranzo, 'pranzo')}\n\n*${dico('Cena', 'Dinner')}*\n${blocco(cena, 'cena')}`;
  return `${dico('Pranzo', 'Lunch')}: ${pranzo.join(' · ')}\n${dico('Cena', 'Dinner')}: ${cena.join(' · ')}`;
}

// Il turno di un orario, per dirlo al cliente: { numero, da, a, unico }. `a`
// c'è solo se il titolare ha scritto la fine del turno. `unico`: è l'unico
// turno del suo servizio quel giorno. null se l'orario non è un turno.
//
// ⚠️ Con un turno solo il numero NON si dice (deciso dal titolare, 19 ottobre
// 2026): «1° turno» quando non c'è un secondo sembra un modulo, e al cliente
// non dice niente. Si dice l'orario: «dalle 12:30 alle 15:30», «12:30 (fino
// alle 15:30)». Il numero resta per la logica (`numeroDelTurno`): chi scrive
// comunque «il primo» viene capito lo stesso.
function turnoDellOra(cfg, iso, ora) {
  const numero = numeroDelTurno(cfg, iso, ora);
  if (!numero) return null;
  const fasce = fasceDelGiorno(cfg, iso);
  const f = fasce.find((x) => x.turno && x.da === ora);
  const servizio = servizioDellOra(cfg, iso, ora);
  const unico = fasce.filter((x) => x.servizio === servizio).length === 1;
  return { numero, da: ora, a: f && inMinuti(f.a) > inMinuti(f.da) ? f.a : '', unico };
}
// Il numero del turno da DIRE: null se il turno è l'unico del servizio (vedi
// sopra). Per le tendine della piattaforma e le schede del servizio.
function numeroDaDire(cfg, iso, ora) {
  const t = turnoDellOra(cfg, iso, ora);
  return t && !t.unico ? t.numero : null;
}
function rigaTurno(cfg, iso, ora) {
  const t = turnoDellOra(cfg, iso, ora);
  if (!t) return ora;
  const fascia = t.a ? dico(`dalle ${t.da} alle ${oraDetta(t.a)}`, `from ${t.da} to ${oraDetta(t.a)}`) : dico(`alle ${t.da}`, `at ${t.da}`);
  return t.unico ? fascia : `*${dico(`${t.numero}° turno`, `${ordinaleInglese(t.numero)} seating`)}* · ${fascia}`;
}
// «dalle 13:00 alle 15:00», o «alle 13:00» se la fine non è scritta.
function fasciaDetta(cfg, iso, ora) {
  const t = turnoDellOra(cfg, iso, ora);
  return t && t.a ? dico(`dalle ${ora} alle ${oraDetta(t.a)}`, `from ${ora} to ${oraDetta(t.a)}`) : dico(`alle ${ora}`, `at ${ora}`);
}
// Il numero detto, come turno: «il primo», «2°», «secondo», «turno 3».
// null se il messaggio non sceglie un turno per numero.
function ordinaleDi(testo) {
  const t = normalizza(testo).replace(/^(il|la|al|per il|per la)\s+/, '').replace(/\s*turno\s*/, ' ').trim();
  if (/\d{1,2}\s*[:.,]\s*\d{2}/.test(t) || /\b\d{2}\b/.test(t)) return null;
  const parole = t.split(' ');
  return (ORDINALI.find(([, ovunque, sole]) => sole.includes(t) || parole.some((p) => ovunque.includes(p))) || [])[0] || null;
}

// L'orario col suo turno, per il riepilogo e lo spostamento:
// «19:30 (1° turno, fino alle 21:00)». Fuori dai turni, l'orario e basta.
function oraColTurno(cfg, iso, ora) {
  const t = turnoDellOra(cfg, iso, ora);
  if (!t) return ora;
  if (linguaInCorso === 'en') {
    if (t.unico) return t.a ? `${ora} (until ${oraDetta(t.a)})` : ora;
    return `${ora} (${ordinaleInglese(t.numero)} seating${t.a ? `, until ${oraDetta(t.a)}` : ''})`;
  }
  if (t.unico) return t.a ? `${ora} (fino alle ${oraDetta(t.a)})` : ora;
  return `${ora} (${t.numero}° turno${t.a ? `, fino alle ${oraDetta(t.a)}` : ''})`;
}
// «alle 12:30, e il tavolo è tuo fino alle 15:30», o «alle 12:30» se la fine
// del turno non è scritta. Per la domanda sul turno che resta.
function arrivoDetto(cfg, iso, ora) {
  const t = turnoDellOra(cfg, iso, ora);
  if (linguaInCorso === 'en') return t && t.a ? `at ${ora}, and the table is yours until ${oraDetta(t.a)}` : `at ${ora}`;
  return t && t.a ? `alle ${ora}, e il tavolo è tuo fino alle ${oraDetta(t.a)}` : `alle ${ora}`;
}

// «il primo», «2° turno», «secondo», o un «1» da solo: il turno scelto,
// come orario, o null. Fra i turni PROPOSTI (`turni`), e del servizio
// `servizio` se c'è: «il primo» a pranzo e a cena sono due turni diversi, e
// senza sapere quale non si indovina.
//
// ⚠️ Un «1» da solo, davanti a un elenco di turni numerati, è il primo turno
// e non l'una: leggerlo come orario lo trasformava nelle 13:00 («alle 1» =
// le 13), cioè in un turno che il cliente non aveva chiesto.
// I passi della scelta dell'orario, prenotando e spostando: le stesse
// domande, in due conversazioni diverse.
const PASSI_NUOVA = { servizio: 'servizio', ora: 'ora' };
const PASSI_SPOSTA = { servizio: 'sposta_servizio', ora: 'sposta_ora' };

// Le parole valgono ovunque nel messaggio («va bene il primo»); le cifre e
// «uno», «due»… solo da sole («2», «turno 2»): «alle 2» è un orario, e «siamo
// in due» non è una scelta di turno.
const ORDINALI = [
  [1, ['primo', 'prima', '1°', '1º', '1o'], ['1', 'uno']],
  [2, ['secondo', 'seconda', '2°', '2º', '2o'], ['2', 'due']],
  [3, ['terzo', 'terza', '3°', '3º', '3o'], ['3', 'tre']],
  [4, ['quarto', 'quarta', '4°', '4º', '4o'], ['4', 'quattro']],
];
function interpretaTurno(testo, cfg, iso, turni, servizio) {
  // Un orario scritto («alle 19:30», «20») non è un turno: lo legge interpretaOra.
  const quale = ordinaleDi(testo);
  if (!quale) return null;
  const servizi = servizio ? [servizio] : [...new Set(turni.map((o) => servizioDellOra(cfg, iso, o)))];
  const trovati = servizi.flatMap((sv) => turni.filter((o) => servizioDellOra(cfg, iso, o) === sv
    && numeroDelTurno(cfg, iso, o) === quale));
  return trovati.length === 1 ? trovati[0] : null;
}

// «a pranzo», «domani sera», «per cena»: il servizio che il cliente ha detto,
// o null. Tutti e due nello stesso messaggio non è una scelta: null.
// ⚠️ «sera» e non «buonasera»: i confini di parola tengono fuori il saluto.
function servizioDetto(testo) {
  const t = normalizza(testo);
  const pranzo = /\b(pranzo|pranzare|pranziamo|mezzogiorno)\b/.test(t);
  const cena = /\b(cena|cenare|ceniamo|stasera|sera)\b/.test(t);
  if (pranzo === cena) return null;
  return pranzo ? 'pranzo' : 'cena';
}

// Difesa doppia, e non è per scrupolo: una lista costruita alle 23 con dentro
// «oggi» viene riletta alle 8 del mattino dopo, quando «oggi» è ieri. Sta
// dentro le dodici ore e sarebbe comunque sbagliata. Quello che si propone si
// ricontrolla al momento di proporlo.
function giorniAncoraBuoni(giorni, adesso) {
  const oggi = comeData(adesso);
  return (giorni || []).filter((g) => g >= oggi);
}

function elencoGiorni(giorni) {
  return giorni.map((g) => dataItaliana(g)).join('\n');
}

// Cerca la prenotazione futura di chi sta scrivendo.
//
// ⚠️ Si guarda in DUE colonne, e non è per scrupolo: la riga nasce con
// l'indirizzo della chat nella colonna `telefono`, e subito dopo il server ci
// scrive sopra il numero vero spostando l'indirizzo in `chat_id`. Cercando in
// una sola colonna, ad ANNULLA il bot rispondeva «non trovo prenotazioni a tuo
// nome» a chi la prenotazione ce l'aveva eccome.
// Tutte le facce con cui la stessa persona può comparire in archivio:
// l'indirizzo della chat da cui sta scrivendo adesso e il suo numero di
// telefono, ciascuno anche nella forma «numero@c.us».
//
// ⚠️ Serve perché le due cose non nascono insieme. Una prenotazione presa
// dalla sala («NUOVA», oppure il modulo della pagina) ha SOLO il numero: non è
// mai passata da una chat, quindi non ha nessun `chat_id`. Cercandola con il
// solo indirizzo non si trovava, e al cliente che riscriveva il bot rispondeva
// come se non avesse prenotato niente — invitandolo a prenotare di nuovo. Due
// tavoli per la stessa persona, e nessuno se ne accorgeva fino alla sera.
//
// Da un indirizzo `@lid` NON si ricava un numero: le sue cifre sono un
// identificativo interno di WhatsApp, e prenderle per un telefono accosterebbe
// due persone diverse.
function chiaviDellaPersona(chiave, numero) {
  const chiavi = new Set();
  for (const v of [chiave, numero]) {
    const s = String(v || '').trim();
    if (!s) continue;
    chiavi.add(s);
    if (/@lid/i.test(s)) continue;
    const n = numeroConfrontabile(s);
    if (n.length >= 8 && n.length <= 14) {
      chiavi.add(n); chiavi.add(n + '@c.us');
      // Anche la forma SENZA prefisso: in archivio possono esserci righe
      // vecchie scritte come le ha dettate il cliente («3274670195»). È la
      // regola di numeroConfrontabile letta al contrario, quindi non produce
      // niente che quella non avrebbe già unito.
      if (/^39(3\d{8,9})$/.test(n)) chiavi.add(n.slice(2));
    }
  }
  return [...chiavi];
}

// ---------------------------------------------------------------------------
//  Lo storico di una persona
// ---------------------------------------------------------------------------
//
// La domanda vera non è mai «fammi vedere le prenotazioni passate»: è «chi è
// questo che ha appena prenotato?». È già stato qui, quante volte, in quanti
// viene di solito, ha un'allergia che si ripete. Tutto quello che segue serve
// a rispondere a QUELLA domanda.
//
// ⚠️ Il conto si chiama «prenotazioni», non «visite». Finché non c'è l'appello
// di fine serata il locale non sa chi si è presentato davvero, e chiamarle
// visite sarebbe un numero inventato con l'aria di essere vero — il tipo di
// dato su cui poi qualcuno decide di offrire un tavolo.

// Tutte le facce di una riga: gli indirizzi e i numeri con cui quella persona
// può comparire altrove in archivio. Il nome NON c'entra: di Rossi Mario ce ne
// sono tanti, e unirli vorrebbe dire raccontare a uno la serata di un altro.
function chiaviStoriche(riga) {
  const chiavi = new Set();
  // ⚠️ Una prenotazione fatta PER UN ALTRO appartiene a chi cena, non a chi
  // ha scritto: le sue facce sono il numero lasciato come contatto, e basta.
  // Sennò la madre finiva nella scheda del figlio, e la scheda della madre
  // — aperta dalla sua prenotazione — si portava dietro tutte le sere del
  // figlio. Se un numero suo non c'è (il figlio ha detto «no»), resta legata
  // a chi ha scritto: meglio nella scheda sbagliata che sparita.
  const facce = riga.per_altri && String(riga.telefono_contatto || '').trim()
    ? [riga.telefono_contatto]
    : [riga.chat_id, riga.telefono, riga.telefono_contatto];
  for (const v of facce) {
    for (const k of chiaviDellaPersona(v, '')) chiavi.add(k);
  }
  return [...chiavi];
}

// L'email è una chiave a parte perché si confronta minuscola: «Mario@Esempio.it»
// e «mario@esempio.it» sono la stessa casella, e chi la detta al telefono la fa
// scrivere come capita.
function emailChiave(riga) {
  return String(riga.email || '').trim().toLowerCase();
}

// Tutte le prenotazioni della stessa persona, dalla più recente.
//
// ⚠️ Una riga senza NESSUN recapito (una presa a mano al banco, senza numero e
// senza email) sta da sola: senza un aggancio, «la stessa persona» non si può
// sapere, e tirare a indovinare sul nome accosterebbe estranei.
function prenotazioniDellaPersona(db, id, massimo = 200) {
  const riga = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(id);
  if (!riga) return null;

  // ⚠️ Gli agganci vanno seguiti a CATENA, non solo quelli della riga di
  // partenza. La stessa persona arriva da strade diverse: una prenotazione dal
  // bot ha la chat e il numero, una presa in sala ha solo il numero, una terza
  // ha numero ed email, una quarta solo l'email. Il numero lega le prime tre,
  // e solo la terza lega alla quarta. Fermandosi al primo giro, la scheda
  // mostrava tre prenotazioni su quattro — e aperta dalla quarta ne mostrava
  // due: due persone leggevano due storie diverse della stessa persona.
  //
  // Il prezzo di seguire la catena va detto: due persone che condividono un
  // numero di casa risultano una sola. È come ragiona anche il locale, ma è
  // una scelta, non una verità.
  const chiavi = new Set(chiaviStoriche(riga));
  const email = new Set();
  if (emailChiave(riga)) email.add(emailChiave(riga));
  let righe = [];
  // Cinque giri sono molti più di quanti ne servano: la catena vera è lunga
  // due o tre. Il limite c'è perché un anello senza fine su un archivio grosso
  // blocca la pagina, e nessuno capirebbe perché.
  for (let giro = 0; giro < 5; giro++) {
    const parti = [];
    const valori = [];
    if (chiavi.size) {
      const lista = [...chiavi];
      const seg = lista.map(() => '?').join(',');
      // Per chat e numero contano solo le righe che uno ha fatto PER SÉ: la
      // prenotazione per la madre non è una sera del figlio. Per il numero di
      // contatto invece contano tutte: lì c'è scritto chi cena.
      parti.push(`((chat_id IN (${seg}) OR telefono IN (${seg})) AND per_altri = 0)`,
        `telefono_contatto IN (${seg})`);
      valori.push(...lista, ...lista, ...lista);
    }
    if (email.size) {
      const lista = [...email];
      parti.push(`lower(email) IN (${lista.map(() => '?').join(',')})`);
      valori.push(...lista);
    }
    // Nessun aggancio: la riga è sola con se stessa. Senza questo ramo la
    // condizione sarebbe vuota e tornerebbe l'archivio intero — cioè le serate
    // di tutti gli altri sotto il nome di uno.
    if (!parti.length) { parti.push('id = ?'); valori.push(id); }
    righe = db.prepare(
      `SELECT * FROM prenotazioni WHERE (${parti.join(' OR ')}) ORDER BY data DESC, ora DESC, id DESC LIMIT ?`
    ).all(...valori, massimo);

    let cresciuto = false;
    for (const r of righe) {
      for (const k of chiaviStoriche(r)) if (!chiavi.has(k)) { chiavi.add(k); cresciuto = true; }
      const e = emailChiave(r);
      if (e && !email.has(e)) { email.add(e); cresciuto = true; }
    }
    if (!cresciuto) break;
  }
  return righe;
}

// «Modifica» nella scheda del cliente (23 ottobre 2026): chi ha scritto male
// il suo nome se lo portava dietro per sempre, perché il bot lo riconosce dal
// numero e prende il nome dall'ultima prenotazione. Si corregge su TUTTE le sue
// sere — le stesse righe della scheda, quelle in cui è lui a cenare — e sulla
// lista d'attesa delle stesse chat: da lì in poi il saluto, il riepilogo, i
// promemoria e la sala dicono il nome giusto. Le prenotazioni che ha fatto
// per un'altra persona non sono sue, e non si toccano (la scheda non le ha).
// Il nome passa dai titoli come quello scritto dal cliente.
function rinominaPersona(db, id, nome, cognome) {
  const righe = prenotazioniDellaPersona(db, id, 100000);
  if (!righe || !righe.length) return null;
  const pulito = (x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const giusto = nomeConTitolo(pulito(nome), pulito(cognome));
  if (!giusto.nome && !giusto.cognome) return { errore: 'Scrivi almeno il nome.' };
  const prima = nomeInSala(righe[0]);
  const chiavi = [...new Set(righe.flatMap((r) => chiaviStoriche(r)))];
  db.transaction(() => {
    const scrivi = db.prepare('UPDATE prenotazioni SET nome = ?, cognome = ? WHERE id = ?');
    for (const r of righe) scrivi.run(giusto.nome, giusto.cognome, r.id);
    if (chiavi.length) {
      db.prepare(`UPDATE bot_attese SET nome = ?, cognome = ? WHERE telefono IN (${chiavi.map(() => '?').join(',')})`)
        .run(giusto.nome, giusto.cognome, ...chiavi);
    }
  })();
  return { ...giusto, prima, prenotazioni: righe.length };
}

// «Elimina cliente» dalla scheda (24 ottobre 2026, dal titolare: «così da
// azzerare in memoria il cliente al bot»). Si cancella quello che il bot sa di
// lui — le sue serate (cioè il nome con cui lo saluta e le cose da ricordare),
// la conversazione lasciata a metà, la lista d'attesa, le richieste al
// personale, il menu chiesto, il numero imparato dal profilo — e al prossimo
// messaggio è una persona nuova. Le stesse righe della scheda: quelle in cui è
// lui a cenare. Restano:
// - lo STOP (`bot_stop`). Chi l'ha scritto non riceve più niente, e STOP non
//   si annulla con un tasto: cancellato, il bot ricomincerebbe a scrivergli;
// - le prenotazioni che ha fatto per un'altra persona: sono di chi cena;
// - ⚠️ e un tavolo IN ARRIVO ferma tutto. Cancellarlo da qui vorrebbe dire una
//   sera prenotata che sparisce senza che nessuno l'abbia disdetta, e il
//   cliente che arriva e non c'è. Prima si cancella quello, dal servizio.
// La rubrica è della piattaforma, e la decide il server (vedi la rotta).
function dimenticaPersona(db, id, adesso = new Date()) {
  const righe = prenotazioniDellaPersona(db, id, 100000);
  if (!righe || !righe.length) return null;
  const oggi = comeData(adesso);
  const inArrivo = righe.filter((r) => r.data >= oggi && STATI_VIVI.includes(r.stato))
    .sort((a, b) => (a.data + a.ora < b.data + b.ora ? -1 : 1));
  if (inArrivo.length) {
    const p = inArrivo[0];
    return { errore: `Ha una prenotazione in arrivo (${dataItaliana(p.data)} alle ${p.ora}): `
      + 'prima cancellala dal servizio, poi elimini il cliente.', inArrivo: inArrivo.length };
  }
  const chiavi = [...new Set(righe.flatMap((r) => chiaviStoriche(r)))];
  const numeri = chiavi.filter((k) => /^\d+$/.test(k));
  const conti = { nome: [righe[0].nome, righe[0].cognome].map((x) => String(x || '').trim()).filter(Boolean).join(' '),
    prenotazioni: 0, conversazioni: 0, attese: 0, richieste: 0 };
  db.transaction(() => {
    const via = db.prepare('DELETE FROM prenotazioni WHERE id = ?');
    for (const r of righe) conti.prenotazioni += via.run(r.id).changes;
    if (chiavi.length) {
      const seg = chiavi.map(() => '?').join(',');
      conti.conversazioni = db.prepare(`DELETE FROM bot_conversazioni WHERE telefono IN (${seg})`).run(...chiavi).changes;
      conti.attese = db.prepare(`DELETE FROM bot_attese WHERE telefono IN (${seg})`).run(...chiavi).changes;
      conti.richieste = db.prepare(`DELETE FROM bot_richieste WHERE chat_id IN (${seg}) OR telefono IN (${seg})`)
        .run(...chiavi, ...chiavi).changes;
      db.prepare(`DELETE FROM bot_menu_richieste WHERE telefono IN (${seg})`).run(...chiavi);
      db.prepare(`DELETE FROM bot_eventi_richieste WHERE telefono IN (${seg})`).run(...chiavi);
      db.prepare(`DELETE FROM bot_chiamate WHERE telefono IN (${seg})`).run(...chiavi);
    }
    if (numeri.length) {
      db.prepare(`DELETE FROM numeri_visti WHERE telefono IN (${numeri.map(() => '?').join(',')})`).run(...numeri);
    }
  })();
  return conti;
}

// La scheda: chi è, e cosa si vede a colpo d'occhio.
function schedaPersona(db, id, adesso = new Date()) {
  const righe = prenotazioniDellaPersona(db, id);
  if (!righe || !righe.length) return null;
  const oggi = comeData(adesso);
  const attive = righe.filter((r) => r.stato !== 'annullata');
  const passate = attive.filter((r) => r.data < oggi);
  const prossime = attive.filter((r) => r.data >= oggi);
  const annullate = righe.filter((r) => r.stato === 'annullata');

  // Il nome e i recapiti si prendono dalla riga più recente che ce li ha: sono
  // quelli buoni. Uno vecchio può essere un numero cambiato.
  const primo = (campo) => {
    for (const r of righe) { const v = String(r[campo] || '').trim(); if (v && !v.includes('@lid')) return v; }
    return '';
  };

  // Le note che si RIPETONO sono la cosa più utile della scheda: un'allergia
  // scritta una volta due anni fa vale quanto una scritta ieri.
  //
  // ⚠️ Ma non tutte le note sono un fatto permanente. «Compleanno» e «cenone»
  // valevano per quella sera e basta, e messe sotto «da ricordare» insieme a
  // un'allergia fanno lo stesso rumore: chi legge smette di distinguere, ed è
  // esattamente l'allergia a rimetterci. Si dice quindi anche QUANTE volte una
  // nota è comparsa, e le più ricorrenti vengono per prime.
  const volte = {};
  for (const r of attive) {
    const t = String(r.note || '').trim();
    if (t) volte[t] = (volte[t] || 0) + 1;
  }
  const note = Object.entries(volte)
    .map(([testo, quante]) => ({ testo, volte: quante }))
    .sort((a, b) => b.volte - a.volte || a.testo.localeCompare(b.testo));

  // Le richieste fatte al personale — una torta, un seggiolone, «posso
  // portare il cane?» — con cosa gli è stato risposto, e se qualcuna è ancora
  // in attesa. Sono la parte della storia che le prenotazioni non raccontano.
  const chiaviRichieste = new Set();
  for (const r of righe) for (const k of chiaviStoriche(r)) chiaviRichieste.add(k);
  let richieste = [];
  if (chiaviRichieste.size) {
    const lista = [...chiaviRichieste];
    const seg = lista.map(() => '?').join(',');
    richieste = db.prepare(
      'SELECT codice, testo, stato, creata_at, risposta, risposta_da, risposta_at FROM bot_richieste '
      + `WHERE chat_id IN (${seg}) OR telefono IN (${seg}) ORDER BY id DESC LIMIT 8`
    ).all(...lista, ...lista);
  }

  return {
    nome: [primo('nome'), primo('cognome')].filter(Boolean).join(' '),
    // Anche separati: la rubrica li tiene così, e da qui ci si mette.
    nomeProprio: primo('nome'),
    cognome: primo('cognome'),
    telefono: primo('telefono_contatto') || primo('telefono'),
    email: (righe.find((r) => emailChiave(r)) || {}).email || '',
    // «Prenotazioni» sono TUTTE quelle fatte, annullate comprese: è la domanda
    // «quante volte questa persona ci ha scritto». Le passate non si contano
    // più a parte — si vedono nell'elenco, e un numero in più nella riga dei
    // conti è un numero in meno che si legge.
    prenotazioni: righe.length,
    prossime: prossime.length,
    annullate: annullate.length,
    // Solo quelle segnate a mano come concluse: è l'unica presenza che il
    // locale ha davvero registrato. Finché non c'è l'appello resta un numero
    // piccolo, e va bene così — meglio piccolo che inventato.
    concluse: righe.filter((r) => r.stato === 'presentata').length,
    // Le persone portate, sere annullate escluse: «2» o «40» dicono due
    // clienti diversi (24 ottobre 2026, la scheda rifatta).
    coperti: attive.reduce((n, r) => n + (Number(r.persone) || 0), 0),
    primaVolta: passate.length ? passate[passate.length - 1].data : '',
    ultimaVolta: passate.length ? passate[0].data : '',
    note,
    richieste,
    righe,
  };
}


// TUTTI i clienti, per l'elenco della scheda Clienti: le stesse voci della
// ricerca, senza cercare niente. È da qui che il locale mette in rubrica chi
// ha prenotato — cioè il motivo per cui la piattaforma esiste.
// Il tetto è alto ma c'è: un archivio di anni non deve bloccare la pagina.
function elencoPersone(db, adesso = new Date(), massimo = 3000) {
  const righe = db.prepare('SELECT * FROM prenotazioni ORDER BY data DESC, id DESC LIMIT 20000').all();
  // ⚠️ Chi ha scritto STOP arriva segnato (`stop`), per l'esportazione in CSV
  // (24 novembre 2026): quel file serve alle newsletter, e chi ha detto basta
  // non deve finirci come uno qualunque. Si guarda la chat da cui ha scritto e
  // i suoi numeri — come `haDettoBasta`, ma con una lettura sola per tutti.
  const fermi = db.prepare('SELECT chiave, numero FROM bot_stop').all();
  if (!fermi.length) return raggruppaPersone(righe, massimo, adesso);
  const chat = new Set(fermi.map((r) => String(r.chiave || '')).filter(Boolean));
  const numeri = new Set(fermi.map((r) => numeroConfrontabile(r.numero)).filter(Boolean));
  const haDettoStop = (g) => g.some((r) => {
    // Una prenotazione fatta PER UN ALTRO è di chi cena: la chat è di chi ha
    // scritto, e il suo STOP non è quello dell'ospite (vedi `chiaviStoriche`).
    const perAltri = r.per_altri && String(r.telefono_contatto || '').trim();
    const suoi = perAltri ? [r.telefono_contatto] : [r.chat_id, r.telefono, r.telefono_contatto];
    return suoi.some((v) => v && (chat.has(String(v)) || numeri.has(numeroConfrontabile(String(v).includes('@') ? '' : v))));
  });
  return raggruppaPersone(righe, massimo, adesso, haDettoStop);
}

// Le righe di una stessa persona diventano una voce sola: la stessa catena
// della scheda, letta sulle righe già in mano invece che sull'archivio. La
// ricerca la fa la pagina su questo elenco: una ricerca a parte, con un suo
// modo di raggruppare, faceva comparire lo stesso Rossi in due modi diversi.
function raggruppaPersone(righe, massimo, adesso = new Date(), haDettoStop = null) {
  const oggi = comeData(adesso);
  // ⚠️ Raggruppare per «il primo aggancio disponibile» spezzava la stessa
  // persona in due voci: quella con l'email da una parte e quella col solo
  // numero dall'altra. Si uniscono invece i gruppi che condividono ANCHE UNA
  // SOLA faccia — è la stessa catena della scheda, letta sulle righe già in
  // mano invece che sull'archivio.
  // ⚠️ L'INDICE «di chi è questa faccia» (23 dicembre 2026). Prima, per ogni
  // riga si ripassavano TUTTI i gruppi già fatti a cercare chi ne toccava una
  // faccia: con cinque anni di archivio (ventimila righe, novemila persone)
  // l'elenco dei clienti ci metteva quasi tre secondi ad aprirsi, e con lui
  // il file CSV. Adesso ogni faccia sa già a quale gruppo appartiene, e si
  // guarda quella. Il risultato è lo stesso, voce per voce e nello stesso
  // ordine: `posto` è l'ordine in cui i gruppi sono nati, quello in cui prima
  // li si incontrava ripassandoli.
  const gruppi = [];
  const diChi = new Map();
  for (const r of righe) {
    const facce = new Set(chiaviStoriche(r));
    if (emailChiave(r)) facce.add('email:' + emailChiave(r));
    const tocca = [];
    for (const f of facce) {
      const g = diChi.get(f);
      if (g && !tocca.includes(g)) tocca.push(g);
    }
    if (!tocca.length) {
      const nuovo = { facce, righe: [r], posto: gruppi.length };
      gruppi.push(nuovo);
      for (const f of facce) diChi.set(f, nuovo);
      continue;
    }
    // Se ne tocca più d'uno erano già la stessa persona senza saperlo: si
    // fondono, se no resterebbero due voci che si sdoppiano a ogni ricerca.
    // Resta il più vecchio dei gruppi toccati, come è sempre stato.
    tocca.sort((a, b) => a.posto - b.posto);
    const primo = tocca[0];
    for (const f of facce) { primo.facce.add(f); diChi.set(f, primo); }
    primo.righe.push(r);
    for (const altro of tocca.slice(1)) {
      // ⚠️ Le facce del gruppo assorbito passano al primo ANCHE nell'indice:
      // sennò la prossima riga con una di quelle facce finirebbe in un gruppo
      // che non c'è più, e la persona sparirebbe dall'elenco.
      for (const f of altro.facce) { primo.facce.add(f); diChi.set(f, primo); }
      primo.righe.push(...altro.righe);
      altro.fuso = true;
    }
  }
  // La riga senza nessun aggancio non si fonde con niente: resta una voce sua.
  return gruppi.filter((g) => !g.fuso).slice(0, massimo).map(({ righe: g }) => {
    // Il nome è di chi ha scritto per sé, non l'ultimo passato di lì: se il
    // figlio ha prenotato per la madre senza lasciarne il numero, la voce
    // resta intestata al figlio.
    const mio = g.find((r) => !r.per_altri) || g[0];
    return {
    id: g[0].id,
    nome: [mio.nome, mio.cognome].filter(Boolean).join(' ') || '—',
    // Nome e cognome anche separati: l'elenco dei clienti li mostra in due
    // colonne, e la rubrica li tiene separati da sempre.
    nomeProprio: String(mio.nome || '').trim(),
    cognome: String(mio.cognome || '').trim(),
    // Il numero e l'email si prendono dalla prima riga che ce li ha: la più
    // recente può essere quella in cui il cliente non li ha lasciati.
    telefono: (g.find((r) => r.telefono_contatto) || {}).telefono_contatto
      || (g.find((r) => r.telefono && !String(r.telefono).includes('@')) || {}).telefono || '',
    email: (g.find((r) => r.email) || {}).email || '',
    prenotazioni: g.length,
    // ⚠️ «ultima» dev'essere l'ultima volta che è VENUTO, non l'ultima riga in
    // archivio: con una prenotazione futura in mezzo, l'elenco diceva «ultima
    // 8 settembre» di una sera che deve ancora arrivare. Le due cose si dicono
    // separate, che sono due notizie diverse.
    ultima: (g.find((r) => r.data < oggi && r.stato !== 'annullata') || {}).data || '',
    prossima: [...g].reverse().find((r) => r.data >= oggi && r.stato !== 'annullata')?.data || '',
    // Solo quando è vero: chi non ha detto STOP resta com'era.
    ...(haDettoStop && haDettoStop(g) ? { stop: true } : {}),
    };
  });
}

// Il pezzo di SQL che cerca la persona in entrambe le colonne, con tutte le
// sue facce. Scritto una volta sola: le due ricerche qui sotto devono guardare
// negli stessi posti, altrimenti ANNULLA trova una prenotazione che l'elenco
// non aveva mostrato.
function dovePersona(chiavi) {
  const segnaposti = chiavi.map(() => '?').join(',');
  return `(chat_id IN (${segnaposti}) OR telefono IN (${segnaposti}))`;
}

function prenotazioneFutura(db, chiave, adesso, numero = '') {
  const chiavi = chiaviDellaPersona(chiave, numero);
  return db.prepare(
    `SELECT * FROM prenotazioni WHERE ${dovePersona(chiavi)} `
    + 'AND stato IN ' + dentro(STATI_VIVI) + ' AND data >= ? ORDER BY data, ora LIMIT 1'
  ).get(...chiavi, ...chiavi, comeData(adesso));
}

// ⚠️ Lo stesso numero PUÒ avere più tavoli prenotati: chi ha già una serata
// segnata può prenotarne un'altra, e il bot glielo propone lui. Guardando solo
// la prima, tutto quello che il bot dice al cliente parlava di quella e basta:
// gli mostrava una prenotazione sola, e CAMBIA e CANCELLA lavoravano su quella
// senza dirlo. Chi credeva di aver disdetto restava prenotato — e in sala
// restava un tavolo apparecchiato per nessuno.
function prenotazioniFuture(db, chiave, adesso, massimo = 5, numero = '') {
  const chiavi = chiaviDellaPersona(chiave, numero);
  return db.prepare(
    `SELECT * FROM prenotazioni WHERE ${dovePersona(chiavi)} `
    + 'AND stato IN ' + dentro(STATI_VIVI) + ' AND data >= ? ORDER BY data, ora, id LIMIT ?'
  ).all(...chiavi, ...chiavi, comeData(adesso), massimo);
}

// ⚠️ CHI TORNA NON DEVE RIDIRE COME SI CHIAMA. Il numero lo conosciamo già —
// è lo stesso aggancio con cui il bot dice «hai già un tavolo giovedì» — e il
// nome ce l'ha dato lui l'ultima volta.
//
// ⚠️ Si prende dalle PRENOTAZIONI, mai dal nome del profilo WhatsApp: quello
// non è un nome. È «Mamma», un'emoji, «Idraulico Luca» — e finirebbe stampato
// sul foglio della sala. Qui c'è solo quello che il cliente ci ha detto lui.
//
// Se lo stesso numero ha più nomi (il telefono di casa) vince il più recente, e
// al riepilogo si può correggere senza perdere niente: vedi il passo «conferma».
function ultimoNomeDi(db, chiave, numero = '') {
  const chiavi = chiaviDellaPersona(chiave, numero);
  if (!chiavi.length) return null;
  const seg = chiavi.map(() => '?').join(',');
  // ⚠️ Il TITOLARE del numero è chi ha scritto il nome di suo pugno. Una
  // prenotazione nata da «non sono io» (`per_altri`) è un'eccezione — il figlio
  // che prenota per la madre — e non cambia mai di chi è il telefono: si
  // scarta anche se è l'ultima, anche se è quella con la data più avanti.
  // Fra le sue vince l'ULTIMA CONVERSAZIONE (id), non la data più lontana.
  const r = db.prepare(
    `SELECT nome, cognome FROM prenotazioni WHERE ${dovePersona(chiavi)} AND per_altri = 0 `
    + "AND TRIM(COALESCE(nome, '')) <> '' ORDER BY id DESC LIMIT 1"
  ).get(...chiavi, ...chiavi);
  if (r) return nomeConTitolo(String(r.nome || '').trim(), String(r.cognome || '').trim());
  // Poi: qualcuno ha prenotato lasciando QUESTO numero come contatto. Chi
  // scrive adesso è la persona nominata su quella prenotazione — la madre,
  // dal suo telefono — e va riconosciuta con il suo nome. Si escludono le
  // righe che quel numero le ha scritte lui stesso: lì è già passato sopra.
  const c = db.prepare(
    `SELECT nome, cognome FROM prenotazioni WHERE telefono_contatto IN (${seg}) `
    + `AND chat_id NOT IN (${seg}) AND telefono NOT IN (${seg}) `
    + "AND TRIM(COALESCE(nome, '')) <> '' ORDER BY id DESC LIMIT 1"
  ).get(...chiavi, ...chiavi, ...chiavi);
  if (c) return nomeConTitolo(String(c.nome || '').trim(), String(c.cognome || '').trim());
  // Ripiego: la rubrica del locale, dove il nome l'ha scritto il ristorante.
  // ⚠️ Si guarda prima se la tabella c'è: il motore del bot gira anche su
  // archivi senza le tabelle della piattaforma (è il caso delle prove), e una
  // query su una tabella assente non fallirebbe piano — farebbe saltare tutto.
  try {
    const c = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'contacts'").get();
    if (!c) return null;
    const numeri = chiavi.filter((k) => /^\d+$/.test(k));
    if (!numeri.length) return null;
    const segnaposti = numeri.map(() => '?').join(',');
    const t = db.prepare(
      `SELECT nome, cognome FROM contacts WHERE telefono IN (${segnaposti}) `
      + "AND TRIM(COALESCE(nome, '')) <> '' ORDER BY id DESC LIMIT 1").get(...numeri);
    if (t) return nomeConTitolo(String(t.nome || '').trim(), String(t.cognome || '').trim());
  } catch (e) {
    // Un ripiego che non riesce non deve portarsi via la conversazione: si
    // torna a chiedere il nome, che è come funzionava prima.
    return null;
  }
  return null;
}

// Per chi da questo numero ha già prenotato per qualcun altro: i nomi usati,
// dal più recente, senza doppioni. Serve al riepilogo — «Per Anna, come
// l'altra volta?» — così la seconda volta non si ribatte nemmeno il nome.
function altriNomiDi(db, chiave, numero = '') {
  const chiavi = chiaviDellaPersona(chiave, numero);
  if (!chiavi.length) return [];
  const righe = db.prepare(
    `SELECT nome, cognome, telefono_contatto FROM prenotazioni WHERE ${dovePersona(chiavi)} `
    + "AND per_altri = 1 AND TRIM(COALESCE(nome, '')) <> '' ORDER BY id DESC LIMIT 20"
  ).all(...chiavi, ...chiavi);
  const visti = new Set();
  const fuori = [];
  for (const r of righe) {
    const nome = String(r.nome || '').trim();
    const cognome = String(r.cognome || '').trim();
    const k = normalizza(`${nome} ${cognome}`);
    if (visti.has(k)) continue;
    visti.add(k);
    // Il numero lasciato l'altra volta si ripropone insieme al nome, ma solo
    // se era davvero un numero SUO: se il figlio aveva detto «no», lì c'è il
    // numero del figlio, e riproporlo come «quello di Anna» sarebbe una bugia.
    const suo = String(r.telefono_contatto || '').trim();
    const telefono = suo && !chiavi.includes(suo) && !chiavi.includes(numeroConfrontabile(suo)) ? suo : '';
    fuori.push({ nome, cognome, telefono });
  }
  return fuori;
}

const FRASE_NON_PIU_ATTIVA = 'Quella prenotazione non è più attiva: nel frattempo è cambiata. '
  + 'Scrivimi di nuovo cosa vuoi fare.';

// Legge la cifra e ricontrolla che quella riga sia ancora buona. Il ricontrollo
// non è pignoleria: fra la domanda e la risposta possono passare ore, e in
// mezzo la sala può aver già annullato quella stessa prenotazione.
function sceltaFraCandidati(candidati, testo, db) {
  const lista = candidati || [];
  const n = /^\d+$/.test(String(testo).trim()) ? +String(testo).trim() : 0;
  if (!n || n < 1 || n > lista.length) {
    return { errore: `Rispondi con un numero da 1 a ${lista.length}.` };
  }
  const riga = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(lista[n - 1]);
  if (!riga || !STATI_TOCCABILI.includes(riga.stato)) return { riga: null };
  return { riga };
}

// Un elenco numerato corto: si legge su un telefono e si risponde con una
// cifra sola. Data breve, ora, persone — niente altro: il nome è sempre lo
// stesso (è lui), e le note non aiutano a distinguere una sera dall'altra.
//
// Il locale sì, quando non è quello di sempre: il 25 ottobre chi ha il
// bistrot a pranzo e il REAR a cena deve capire quale delle due sta toccando.
function elencoDaScegliere(righe) {
  return righe.map((r, i) => `${i + 1}. ${dataBreve(r.data)} · ${r.ora} · `
    + quantiDetti(r.persone)
    + (r.fuori_sala && r.locale_scelto ? ` · ${r.locale_scelto}` : '')).join('\n');
}

// Il testo lo scrive il ristoratore, l'elenco lo mette il programma: se nella
// frase c'è {elenco} va lì, altrimenti in fondo. Così una frase riscritta
// senza il segnaposto non lascia il cliente davanti a una domanda («quale?»)
// senza le cose fra cui scegliere.
function conElenco(testo, righe) {
  const elenco = elencoDaScegliere(righe);
  return String(testo || '').includes('{elenco}')
    ? String(testo).replace(/\{elenco\}/g, elenco)
    : `${testo}\n${elenco}`;
}

// Tutte le prenotazioni da oggi in avanti, in un colpo solo. Serve a chi in
// sala vuole farsi un'idea della settimana senza chiedere giorno per giorno.
//
// ---------------------------------------------------------------------------
//  Il report di un periodo
// ---------------------------------------------------------------------------
//
// Tutto in una funzione sola, lontano dalle rotte: così si può provare senza
// far finta di essere un browser, ed è dove sta il conto che poi qualcuno
// guarda per decidere quanti camerieri chiamare sabato.
//
// ⚠️ Le annullate NON si sommano ai coperti. Sembra ovvio scritto qui, ed è
// l'errore che si fa scrivendo in fretta un SELECT: un report che le conta
// racconta una sala più piena di com'era, e su quel numero si prendono
// decisioni vere.

// I gruppi in cui si contano i tavoli. Non uno per ogni numero: da sette in su
// sono casi rari e una barra per ciascuno è rumore.
const DIMENSIONI = [
  { etichetta: '1', dentro: (n) => n === 1 },
  { etichetta: '2', dentro: (n) => n === 2 },
  { etichetta: '3-4', dentro: (n) => n >= 3 && n <= 4 },
  { etichetta: '5-6', dentro: (n) => n >= 5 && n <= 6 },
  { etichetta: '7 o più', dentro: (n) => n >= 7 },
];

const NOMI_SETTIMANA = ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'];

// Quanti giorni ci sono fra due date comprese.
function giorniFra(dal, al) {
  const a = new Date(dal + 'T12:00:00');
  const b = new Date(al + 'T12:00:00');
  return Math.round((b - a) / 86400000) + 1;
}

function reportPrenotazioni(db, cfg, dal, al) {
  const giorni = Math.max(giorniFra(dal, al), 1);
  const righe = db.prepare(
    'SELECT * FROM prenotazioni WHERE data >= ? AND data <= ? ORDER BY data, ora'
  ).all(dal, al);
  const vive = righe.filter((r) => r.stato !== 'annullata');
  const annullate = righe.filter((r) => r.stato === 'annullata');
  const coperti = vive.reduce((n, r) => n + r.persone, 0);

  const somma = (elenco, chiave) => {
    const m = new Map();
    for (const r of elenco) {
      const k = chiave(r);
      if (!m.has(k)) m.set(k, { prenotazioni: 0, coperti: 0 });
      const v = m.get(k);
      v.prenotazioni += 1;
      v.coperti += r.persone;
    }
    return m;
  };

  // ⚠️ Gli altri locali (il bistrot del 25 ottobre) hanno i loro posti e il
  // loro orario: nei conti della SALA non entrano (24 ottobre 2026). Prima i
  // sessanta coperti del bistrot alzavano il riempimento — calcolato sui posti
  // della sala — e gonfiavano le 12:30 di un turno che la sala non aveva. Nei
  // totali ci sono tutti; il bistrot ha la sua riga in `perLocale`.
  const inSala = vive.filter((r) => !r.fuori_sala);
  const copertiSala = inSala.reduce((n, r) => n + r.persone, 0);

  const perTurno = [...somma(inSala, (r) => r.ora).entries()]
    .map(([ora, v]) => ({ ora, ...v }))
    .sort((a, b) => (a.ora < b.ora ? -1 : 1));

  const perSettimana = somma(inSala, (r) => new Date(r.data + 'T12:00:00').getDay());
  const perGiornoSettimana = NOMI_SETTIMANA.map((nome, i) => ({
    giorno: i, nome, ...(perSettimana.get(i) || { prenotazioni: 0, coperti: 0 }),
  }));

  const perDimensione = DIMENSIONI.map((d) => {
    const dentro = vive.filter((r) => d.dentro(r.persone));
    return {
      etichetta: d.etichetta,
      prenotazioni: dentro.length,
      coperti: dentro.reduce((n, r) => n + r.persone, 0),
    };
  });

  // ⚠️ Il passo della serie cambia col periodo. Un anno giorno per giorno sono
  // trecentosessantacinque colonne larghe un pixel: un grafico che non si legge
  // è peggio di nessun grafico, perché sembra che dica qualcosa.
  const passo = giorni <= 62 ? 'giorno' : giorni <= 400 ? 'settimana' : 'mese';
  const inizioSettimana = (iso) => {
    const d = new Date(iso + 'T12:00:00');
    // Settimana che comincia di lunedì, come la legge chi lavora in un locale.
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return comeData(d);
  };
  const chiaveSerie = (r) => (passo === 'giorno' ? r.data
    : passo === 'settimana' ? inizioSettimana(r.data)
    : r.data.slice(0, 7));
  const serie = [...somma(vive, chiaveSerie).entries()]
    .map(([k, v]) => ({ chiave: k, ...v }))
    .sort((a, b) => (a.chiave < b.chiave ? -1 : 1));

  // Quanto si è riempito: i coperti serviti sui coperti che si potevano
  // servire nei giorni in cui il locale era aperto. I giorni chiusi non
  // entrano nel conto — se no un locale chiuso il lunedì risulterebbe sempre
  // mezzo vuoto per il solo fatto di riposare.
  const perTurnoCfg = usaTavoli(db)
    ? capienzaDi(db, cfg)
    : num(cfg.bot_coperti_turno, 0) - num(cfg.bot_coperti_liberi, 0);
  // ⚠️ I giorni in cui iStudio non c'era ancora non contano (27 ottobre 2026,
  // dal titolare, col report di ottobre in mano: «3%» di riempimento, perché
  // il programma è partito il 22 e il conto prendeva anche i ventun giorni
  // prima, aperti e senza nessuna prenotazione scritta). Il primo giorno è
  // quello della prima prenotazione, o di quando è stata scritta se viene
  // prima. Senza nessuna prenotazione si contano tutti: non c'è niente da
  // spostare.
  const primo = (db.prepare('SELECT MIN(MIN(data, substr(creata_at, 1, 10))) AS g FROM prenotazioni').get() || {}).g || '';
  const daContare = primo > dal ? primo : dal;
  let possibili = 0;
  let apertiConta = 0;
  let pieniConta = 0;
  for (let i = 0; i < giorni; i++) {
    const iso = comeData(piuGiorni(new Date(dal + 'T12:00:00'), i));
    const turni = turniDelGiorno(cfg, iso);
    // Anche col sold out di un servizio solo: quel giorno si è riempito.
    if (servizioPieno(db, iso)) pieniConta += 1;
    if (iso < daContare || !turni.length || eBloccato(db, iso)) continue;
    apertiConta += 1;
    possibili += Math.max(perTurnoCfg, 0) * giriDelGiorno(cfg, iso);
  }

  // Chi era già stato qui prima di questo periodo. È la domanda che dice se il
  // locale sta crescendo o sta girando sugli stessi.
  const chiaveCliente = (r) => String(r.email || '').trim().toLowerCase()
    || numeroConfrontabile(r.telefono_contatto || r.telefono)
    || String(r.chat_id || '') || `riga:${r.id}`;
  // ⚠️ Solo le colonne che fanno la chiave (23 dicembre 2026): qui passa TUTTO
  // l'archivio di prima del periodo, e con `SELECT *` cinque anni di righe
  // intere — note, importi, date — venivano lette per guardarne quattro campi.
  // Era più di metà del tempo che il report ci metteva ad aprirsi.
  const prima = new Set(
    db.prepare('SELECT id, email, telefono_contatto, telefono, chat_id FROM prenotazioni WHERE data < ?')
      .all(dal).map(chiaveCliente)
  );
  const clienti = new Set(vive.map(chiaveCliente));
  let diRitorno = 0;
  for (const c of clienti) if (prima.has(c)) diRitorno += 1;

  const piuAlto = (elenco) => elenco.reduce(
    (max, x) => (!max || x.coperti > max.coperti ? x : max), null);

  // ---- Quello che il report non diceva (24 ottobre 2026) ----
  // Pranzo e cena: due servizi con la loro sala e il loro personale.
  const perServizio = { pranzo: { prenotazioni: 0, coperti: 0 }, cena: { prenotazioni: 0, coperti: 0 } };
  for (const r of inSala) {
    const s = servizioDellOra(cfg, r.data, r.ora) === 'pranzo' ? 'pranzo' : 'cena';
    perServizio[s].prenotazioni += 1;
    perServizio[s].coperti += r.persone;
  }
  // Le esperienze: quanto vale il business lunch, quanto il degustazione. Vuoto
  // se nessuna prenotazione ne ha una — allora la sezione non c'è.
  // (27 ottobre 2026, dal titolare: «la scelta delle esperienze», per il
  // commerciale.) Di ognuna anche QUANDO si sceglie (il giorno e il servizio
  // coi coperti più alti), quante persone a tavolo, quanti clienti e quanti
  // nuovi, e quante sono state cancellate: dice cosa proporre, e quando.
  // In fondo «Menu da scegliere al tavolo» (chi non ha scelto) e chi non ne ha.
  const conEsperienza = vive.some((r) => String(r.esperienza || '').trim());
  const espDi = (r) => String(r.esperienza || '').trim();
  const posizione = (nome) => (!nome ? 2 : nome === MENU_AL_TAVOLO ? 1 : 0);
  const perEsperienza = conEsperienza
    ? [...somma(inSala, espDi).entries()].map(([nome, v]) => {
      const sue = inSala.filter((r) => espDi(r) === nome);
      const quando = new Map();
      for (const r of sue) {
        const g = new Date(r.data + 'T12:00:00').getDay();
        const s = servizioDellOra(cfg, r.data, r.ora) === 'pranzo' ? 'pranzo' : 'cena';
        quando.set(`${g}|${s}`, (quando.get(`${g}|${s}`) || 0) + r.persone);
      }
      const [chiave, suoi] = [...quando.entries()].sort((a, b) => b[1] - a[1])[0];
      const loro = new Set(sue.map(chiaveCliente));
      return {
        nome, ...v,
        media: Math.round((v.coperti / v.prenotazioni) * 10) / 10,
        quando: { giorno: NOMI_SETTIMANA[Number(chiave.split('|')[0])], servizio: chiave.split('|')[1], coperti: suoi },
        clienti: loro.size,
        nuovi: [...loro].filter((c) => !prima.has(c)).length,
        annullate: annullate.filter((r) => !r.fuori_sala && espDi(r) === nome).length,
      };
    }).sort((a, b) => posizione(a.nome) - posizione(b.nome) || b.coperti - a.coperti)
    : [];
  // Quanto prima prenotano: se tutti scrivono il giorno stesso, il promemoria
  // del giorno prima non serve a niente, e la sala si decide all'ultimo.
  const ANTICIPI = [
    { etichetta: 'stesso giorno', dentro: (g) => g <= 0 },
    { etichetta: 'giorno prima', dentro: (g) => g === 1 },
    { etichetta: '2–6 giorni prima', dentro: (g) => g >= 2 && g <= 6 },
    { etichetta: '7+ giorni prima', dentro: (g) => g >= 7 },
  ];
  const anticipoDi = (r) => {
    const quando = String(r.creata_at || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(quando) ? giorniFra(quando, r.data) - 1 : null;
  };
  const conAnticipo = vive.map(anticipoDi).filter((g) => g !== null);
  const anticipo = ANTICIPI.map((a) => ({ etichetta: a.etichetta, prenotazioni: conAnticipo.filter(a.dentro).length }));
  // Quando scrivono al bot: a che ora sono arrivate le prenotazioni che ha
  // preso lui. Quelle della notte sono il lavoro che senza bot non si faceva.
  const FASCE_ORARIE = [
    { etichetta: 'notte 0–8', da: 0, a: 8 },
    { etichetta: 'mattina 8–12', da: 8, a: 12 },
    { etichetta: 'pranzo 12–15', da: 12, a: 15 },
    { etichetta: 'pomeriggio 15–19', da: 15, a: 19 },
    { etichetta: 'sera 19–24', da: 19, a: 24 },
  ];
  const dalBot = vive.filter((r) => r.origine !== 'manuale');
  const oraDi = (r) => { const m = String(r.creata_at || '').match(/ (\d{2}):/); return m ? Number(m[1]) : null; };
  const quandoScrivono = FASCE_ORARIE.map((f) => ({
    etichetta: f.etichetta,
    prenotazioni: dalBot.filter((r) => { const h = oraDi(r); return h !== null && h >= f.da && h < f.a; }).length,
  }));
  // I clienti che sono venuti più volte nel periodo: due o più, i primi cinque.
  const perCliente = new Map();
  for (const r of vive) {
    const k = chiaveCliente(r);
    if (!perCliente.has(k)) perCliente.set(k, { nome: '', prenotazioni: 0, coperti: 0, ultima: '' });
    const c = perCliente.get(k);
    c.prenotazioni += 1;
    c.coperti += r.persone;
    if (r.data >= c.ultima) { c.ultima = r.data; c.nome = [r.nome, r.cognome].map((x) => String(x || '').trim()).filter(Boolean).join(' '); }
  }
  const fedeli = [...perCliente.values()].filter((c) => c.prenotazioni >= 2)
    .sort((a, b) => b.prenotazioni - a.prenotazioni || b.coperti - a.coperti || a.nome.localeCompare(b.nome))
    .slice(0, 5)
    .map(({ nome, prenotazioni, coperti: suoi }) => ({ nome: nome || 'senza nome', prenotazioni, coperti: suoi }));
  // I locali, se ce n'è più d'uno con prenotazioni nel periodo: ognuno coi
  // suoi coperti, gli altri anche sui loro posti.
  const fuori = vive.filter((r) => r.fuori_sala);
  const locali = localiDi(cfg);
  const perLocale = fuori.length ? [
    { nome: (locali.principale && locali.principale.nome) || cfg.bot_locale || 'Il locale', prenotazioni: inSala.length, coperti: copertiSala, posti: 0 },
    ...[...somma(fuori, (r) => String(r.locale_scelto || '').trim() || 'Altro locale').entries()].map(([nome, v]) => {
      const a = altroLocaleDi(cfg, nome);
      return { nome, ...v, posti: a ? num(a.coperti, 0) : 0 };
    }),
  ] : [];

  // Le cancellazioni, TUTTE (dal titolare, 24 ottobre 2026: prima «Perché si
  // cancella» guardava solo quelle a mano). Il bot non scrive né motivo né da
  // dove — e non deve —, ma l'ora la scrive sempre (`annullata_at`), mentre le
  // pagine fino al 24 ottobre non la scrivevano. Così:
  //   - sala, piattaforma, appello: il loro motivo (le tre scelte rapide
  //     scritte in qualunque modo; «Altro motivo» quelle a mano; e chi non
  //     l'ha scritto);
  //   - senza «da dove» ma con l'ora: il bot. Scaduta senza pagare (vedi
  //     `liberaScadute`: dovuto, non pagato, con una scadenza) o «Su
  //     WhatsApp» (il cliente che disdice, o il responsabile col comando);
  //   - senza né l'uno né l'altra: a mano, prima del 24 ottobre.
  const RAPIDI = ['Ha disdetto', 'Non si è presentato', 'Errore / doppione'];
  const motivoDi = (r) => {
    if (r.annullata_da) {
      const m = String(r.motivo_annullamento || '').trim();
      return !m ? 'A mano, senza motivo' : (RAPIDI.find((x) => normalizza(x) === normalizza(m)) || 'Altro motivo');
    }
    if (!r.annullata_at) return 'Prima del 24 ottobre';
    return r.importo_dovuto > 0 && !r.pagato_at && r.pagamento_scade_at ? 'Pagamento non arrivato' : 'Su WhatsApp';
  };
  const IN_FONDO = ['Altro motivo', 'A mano, senza motivo', 'Prima del 24 ottobre'];
  const perMotivo = [...somma(annullate, motivoDi).entries()].map(([motivo, v]) => ({ motivo, ...v }))
    .sort((a, b) => IN_FONDO.indexOf(a.motivo) - IN_FONDO.indexOf(b.motivo) || b.prenotazioni - a.prenotazioni);

  return {
    dal, al, giorni,
    totale: {
      prenotazioni: vive.length,
      coperti,
      // I coperti della sala, senza gli altri locali (vedi `inSala`).
      copertiSala,
      annullate: annullate.length,
      copertiPersi: annullate.reduce((n, r) => n + r.persone, 0),
      concluse: righe.filter((r) => r.stato === 'presentata').length,
      // Una media che si legge: «2,4 persone a tavolo», non 2.3999999.
      mediaCoperti: vive.length ? Math.round((coperti / vive.length) * 10) / 10 : 0,
    },
    origine: {
      bot: vive.filter((r) => r.origine !== 'manuale').length,
      manuale: vive.filter((r) => r.origine === 'manuale').length,
    },
    perTurno,
    perGiornoSettimana,
    perDimensione,
    serie: { passo, punti: serie },
    riempimento: {
      possibili, aperti: apertiConta,
      // Il giorno da cui si conta, se il periodo comincia prima di iStudio.
      dal: daContare > dal ? daContare : '',
      // Solo la sala: i posti sono i suoi (vedi `inSala`).
      quota: possibili ? Math.round((copertiSala / possibili) * 100) : 0,
    },
    soldOut: pieniConta,
    clienti: { totali: clienti.size, diRitorno, nuovi: clienti.size - diRitorno },
    menu: statisticheMenu(db, dal, al),
    eventi: statisticheEventi(db, dal, al),
    // Chi ha provato a chiamare su WhatsApp invece di scrivere.
    chiamate: statisticheChiamate(db, dal, al),
    perServizio,
    perEsperienza,
    anticipo,
    quandoScrivono,
    fedeli,
    perLocale,
    perMotivo,
    turnoTop: piuAlto(perTurno),
    giornoTop: piuAlto(perGiornoSettimana.filter((g) => g.coperti > 0)),
  };
}

// Qui NON si stampano telefoni e note: e' una veduta dall'alto, e riempirla di
// dettagli la renderebbe illeggibile proprio nel momento in cui serve corta.
// Per il dettaglio di una serata c'e' gia' PRENOTAZIONI.
function elencoTutte(db, cfg, adesso = new Date(), massimo = 40) {
  const oggi = comeData(adesso);
  const righe = db.prepare(
    'SELECT * FROM prenotazioni WHERE data >= ? AND stato IN ' + dentro(STATI_VIVI) + ' '
    + 'ORDER BY data, ora, id'
  ).all(oggi);

  if (!righe.length) return '📋 Non c\'è nessuna prenotazione da oggi in avanti.';

  // ⚠️ Si legge su WhatsApp, su un telefono: una riga oltre i trenta caratteri
  // va a capo, e un elenco che va a capo a ogni riga non si scorre più — si
  // legge. Quindi righe corte: ora, chi, quanti. Niente «pers.», niente «(a
  // mano)» — quello serve nell'elenco della serata, non nella veduta d'insieme.
  const mostrate = righe.slice(0, massimo);
  const restano = righe.length - mostrate.length;
  const parti = ['📋 Prenotazioni da oggi'];
  let giornoCorrente = null;

  for (const r of mostrate) {
    if (r.data !== giornoCorrente) {
      giornoCorrente = r.data;
      const coperti = righe.filter((x) => x.data === r.data).reduce((n, x) => n + x.persone, 0);
      parti.push('');
      parti.push(`📅 ${r.data === oggi ? 'OGGI' : dataBreve(r.data)} — ${coperti} ${coperti === 1 ? 'coperto' : 'coperti'}`);
    }
    // Le persone fra parentesi in fondo: sono un numero, e un numero si trova
    // a colpo d'occhio meglio di «3 pers.» in mezzo alla riga.
    parti.push(`${r.ora} · ${nomeInSala(r)} (${r.persone})`);
  }

  const coperti = righe.reduce((n, r) => n + r.persone, 0);
  parti.push('');
  if (restano) parti.push(`⚠️ Ne mancano ${restano}: chiedi PRENOTAZIONI di un giorno.`);
  parti.push(`Totale: ${righe.length} ${righe.length === 1 ? 'prenotazione' : 'prenotazioni'} · `
    + `${coperti} ${coperti === 1 ? 'coperto' : 'coperti'}`);
  return parti.join('\n');
}

// ---------- La prenotazione presa dalla sala, chiesta passo per passo ----------
//
// Il responsabile scrive NUOVA e il bot gli fa le stesse domande che farebbe a
// un cliente. Le domande sono le stesse, ma la conversazione è un'altra cosa e
// tenerle separate è voluto:
//
//   • gli interpreti sono gli STESSI del percorso cliente (giorno, ora,
//     persone, nome, telefono). Le regole di lettura restano una sola: se
//     domani «sabato prossimo» cambia significato, cambia per tutti e due;
//   • il percorso invece è diverso, e deve esserlo. Chi è in sala può
//     sforare i coperti, può prendere le 21:15 che non è un turno, può
//     prenotare per stasera fra dieci minuti, e il telefono che scrive è di
//     un ALTRO — non suo. A un cliente niente di tutto questo è permesso.
//
// Le frasi qui sono scritte nel programma e non fra i testi modificabili: le
// legge il personale, non il cliente. Non c'è nessun tono da curare, e una
// manopola in più nelle impostazioni è una manopola che qualcuno sposta.

const PAROLE_NUOVA = /^(nuova|nuovaprenotazione|nuova prenotazione|aggiungi|prenota|prenotazione nuova)\b/i;

// «ANNULLA PRENOTAZIONE Rossi» — due parole, non una sola: la parola singola
// «annulla» è già presa dall'uscita di emergenza qui sopra, e dal cliente che
// disdice la SUA prenotazione (in elaboraMessaggio, un altro percorso). Qui il
// nome è obbligatorio nello stesso messaggio: senza, la sala dovrebbe prima
// scrivere «annulla prenotazione» e poi il nome in un secondo messaggio, e i
// due si confonderebbero con l'uscita di emergenza vista sopra.
// E vale anche «CANCELLA PRENOTAZIONE Rossi»: da quando è CANCELLA la parola
// che il bot dice ai clienti, chi sta in sala la legge tutto il giorno e
// prima o poi la scrive. Farla rimbalzare sarebbe una distinzione che
// esiste solo nella testa di chi ha scritto il programma.
// ⚠️ Quello che si dice PRIMA del verbo, chiedendo di disdire o di spostare
// (23 dicembre 2026). Prima passavano solo «vorrei», «voglio», «posso»,
// «puoi»: «devo disdire», «purtroppo dobbiamo annullare», «buonasera, dovrei
// spostare» ricevevano il ricordino («scrivi CAMBIA, CANCELLA o NUOVA») — e
// il «sì» che veniva dopo si sentiva rispondere «Va bene! Resto qui», che a
// chi voleva disdire sembra una disdetta fatta. Il tavolo restava suo, e in
// sala lo si aspettava.
const PRIMA_DEL_VERBO = '(?:(?:buongiorno|buonasera|buon pomeriggio|salve|ciao|scusa|scusate|scusami|scusatemi|purtroppo|mi dispiace(?: ma)?|per favore|per cortesia'
  + '|vorrei|vorremmo|voglio|vogliamo|volevo|volevamo|posso|possiamo|potrei|potremmo|puoi|potete|potreste'
  + '|devo|dobbiamo|dovrei|dovremmo|mi tocca|ci tocca|sono costrett[oa] a|siamo costretti a'
  + '|ho bisogno di|abbiamo bisogno di|avrei bisogno di|e possibile|si puo|si|la|lo)[ ,]+)*';
const CHIEDE_DI_DISDIRE = new RegExp(`^${PRIMA_DEL_VERBO}(annull\\w*|disdi\\w*|disdett\\w*|cancell\\w*)\\b`);
const CHIEDE_DI_SPOSTARE = new RegExp(`^${PRIMA_DEL_VERBO}(spost\\w*|rimand\\w*|postici?p\\w*|anticip\\w*|cambia\\w* (?:giorno|ora|orario|prenotazione))\\b`);
// «Non riusciamo più a venire», «non possiamo venire», «non veniamo più»: è
// una disdetta detta senza il verbo. Vale solo per chi un tavolo ce l'ha, e
// porta alla DOMANDA («la annullo?»), mai all'annullo.
const NON_VIENE_PIU = new RegExp('\\bnon (?:riesco|riusciamo|riusciro|riusciremo|posso|possiamo|potro|potremo|ce la faccio|ce la facciamo)'
  + '(?: piu| proprio)? (?:a )?(?:venire|esserci|passare)\\b|\\bnon (?:vengo|veniamo|verro|verremo) piu\\b');

// ⚠️ «Arriviamo in ritardo» (23 dicembre 2026). Chi ha un tavolo OGGI e avvisa
// che tarda riceveva il ricordino — «Cosa vuoi fare? CAMBIA, CANCELLA,
// NUOVA» — che non c'entra niente, e in sala non lo sapeva nessuno. Adesso la
// frase si scrive sulla sua prenotazione (la vede chi è in sala) e i
// responsabili ricevono l'avviso. Il bot NON promette che il tavolo aspetta:
// dice che l'ha riferito, che è quello che ha fatto.
const DICE_CHE_TARDA = new RegExp('\\britard(?:o|i|iamo|eremo|ero|are)\\b'
  + '|\\b(?:facciamo|faccio|faremo|faro|arriviamo|arrivo|arriveremo|arrivero|siamo|sono|veniamo|verremo) (?:un (?:po|pochino|attimo) )?(?:piu )?tardi\\b'
  + '|\\btard(?:iamo|eremo|o|ero)\\b|\\b(?:bloccat[oi]|imbottigliat[oi]|fermi|fermo) (?:nel|in) (?:traffico|coda|autostrada|tangenziale)\\b'
  + '|\\b(?:arriviamo|arrivo|arriveremo|arrivero|siamo li|ci siamo|saremo li) (?:tra|fra|in) (?:\\d+|un|una|dieci|venti|cinque|quindici|mezz) ?(?:minut|min\\b|or[ae]\\b|quarto|oretta)');
function diceCheTarda(testo) {
  const t = normalizza(testo).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  // «Possiamo arrivare più tardi?» è una domanda sull'orario: la guarda chi
  // sposta. E «siete in ritardo con…» non parla di lui.
  if (!t || /\b(?:siete|sei|eravate) in ritardo\b/.test(t)) return false;
  // Un orario e basta («arriviamo alle 20:30») è la richiesta di spostare
  // l'ora: la guarda «soloUnOrario», che propone il turno.
  if (soloUnOrario(testo)) return false;
  return DICE_CHE_TARDA.test(t);
}

const PAROLE_ANNULLA_PRENOTAZIONE = /^(?:annulla|cancella)\s+prenotazione(?:\s+(.+))?$/i;

// La parola secca che il bot suggerisce: «CAMBIA», al massimo «cambiare la
// prenotazione». Niente di più lungo, perché una frase intera può chiedere di
// cambiare tutt'altro — le persone, il nome — e su quello il bot non decide.
// «NUOVA» — la parola con cui il cliente fa ripartire una prenotazione da capo.
//
// ⚠️ Prima non c'era. A chi aveva già un tavolo il bot diceva «se vuoi
// prenotarne un altro, dimmi per quante persone» e SI METTEVA IN ATTESA di un
// numero. Chi rispondeva «ok» o «va bene» — cioè quasi tutti — si sentiva dire
// «non ho capito il numero», rispondeva ancora, e alla seconda volta la
// conversazione passava a una persona. Un giro a vuoto nato da una domanda che
// nessuno aveva fatto: il bot aspettava la risposta a una cosa che aveva solo
// accennato.
//
// Con una parola sola il cliente DICE quando vuole ricominciare, e il bot non
// deve indovinarlo.
const PAROLA_NUOVA = /^(?:vorrei |voglio |posso |puoi |fare |una |un |si |sì |ok )*(?:nuova|nuovo)(?:\s+(?:prenotazione|tavolo))?\s*[.!]*$/i;

// Un'email scritta bene. È volutamente permissiva: qui si intercetta chi ha
// battuto «mario.rossi» senza chiocciola, non chi ha una casella che non
// esiste — quello si scopre solo provando a scrivergli. Un controllo severo
// respingerebbe indirizzi veri e farebbe perdere la prenotazione.
const EMAIL_SEMPLICE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const SOLO_CAMBIA = /^(?:vorrei |voglio |posso |puoi |si |sì )*(?:cambia(?:re|la|rla)?|cambio)(?:\s+la)?(?:\s+prenotazione)?\s*[.!]*$/i;

// ⚠️ Una prenotazione dettata a metà e poi lasciata lì bloccava TUTTO. Finché
// quella conversazione risultava «in corso», ogni messaggio successivo del
// responsabile veniva letto come la risposta alla domanda rimasta in sospeso:
// scriveva LISTA e si sentiva rispondere «non ho capito il numero», per
// sempre. E in servizio capita di continuo di cominciare una prenotazione al
// telefono e di essere interrotti.
//
// Mezz'ora è più di quanto serva a dettare una prenotazione, e molto meno di
// quanto passa fra un servizio e l'altro: dopo, il messaggio nuovo è un
// comando nuovo. Quello che era stato dettato resta nell'archivio, ma non
// tiene più in ostaggio la conversazione.
const SALA_MINUTI = 30;

function salaInCorso(db, chiave, adesso = new Date()) {
  const r = db.prepare('SELECT passo, aggiornata_at FROM bot_conversazioni WHERE telefono = ?').get(chiave);
  if (!r || !String(r.passo || '').startsWith('sala_')) return false;
  if (!r.aggiornata_at) return true;
  // Le date qui sono scritte in ora locale con lo spazio in mezzo: la «T» la
  // vuole il costruttore, altrimenti su alcuni motori la lettura fallisce.
  const quando = new Date(String(r.aggiornata_at).replace(' ', 'T'));
  if (Number.isNaN(quando.getTime())) return true;
  return (adesso - quando) / 60000 < SALA_MINUTI;
}

// Un'ora qualsiasi, anche fuori dai turni: «21:15» per un tavolo che si sa che
// si libera. Il cliente non può, la sala sì.
function oraQualsiasi(testo) {
  const m = normalizza(testo).match(/^(\d{1,2})\s*(?::|\.|,|e)?\s*(\d{2})?$/);
  if (!m) return null;
  const ore = +m[1], min = m[2] ? +m[2] : 0;
  if (ore > 23 || min > 59) return null;
  return `${String(ore).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function elaboraMessaggioSala(db, chiave, testo, adesso = new Date()) {
  // Tutto quello che si salva qui dentro porta la data di QUESTO adesso.
  const salvaStato = (d, t, p, dd) => scriviStato(d, t, p, dd, adesso);
  const azzeraStato = (d, t) => scriviStato(d, t, 'inizio', {}, adesso);
  const cfg = config(db);
  const risposte = [];
  const esito = { gestito: true, risposte, prenotazione: null, avvisa: null, annullata: null };
  const t = String(testo || '').trim();
  // ⚠️ L'orologio si PASSA, sempre. Chiamando `statoDi` e `salaInCorso` senza,
  // quelle guardavano l'ora vera mentre lo stato era stato scritto con l'ora
  // ricevuta qui: due orologi diversi sulla stessa conversazione. In esercizio
  // coincidono e non si vede niente; in prova la via d'uscita «ANNULLA» smetteva
  // di funzionare a seconda dell'ora in cui si lanciavano le prove — e sarebbe
  // saltata fuori davvero il giorno in cui si corregge l'ora del computer.
  const stato = statoDi(db, chiave, adesso);
  const dati = stato.dati || {};
  const chiedi = (passo, d, domanda) => { salvaStato(db, chiave, passo, d); risposte.push(domanda); return esito; };

  // Una via d'uscita che funziona a ogni passo. Senza, chi sbaglia a metà
  // resta prigioniero delle domande e l'unico modo di uscirne è aspettare.
  if (/^(annulla|stop|basta|lascia perdere|esci)$/i.test(t) && salaInCorso(db, chiave, adesso)) {
    azzeraStato(db, chiave);
    risposte.push('Lasciato perdere: non ho segnato niente.');
    return esito;
  }

  if (PAROLE_NUOVA.test(t) && !salaInCorso(db, chiave, adesso)) {
    return chiedi('sala_persone', {}, 'Prenotazione a mano.\nPer quante persone?');
  }

  const chiedeAnnullo = t.match(PAROLE_ANNULLA_PRENOTAZIONE);
  if (chiedeAnnullo && !salaInCorso(db, chiave, adesso)) {
    const cercato = normalizza(chiedeAnnullo[1]);
    if (!cercato) {
      risposte.push('Dopo CANCELLA PRENOTAZIONE serve il nome, per esempio: CANCELLA PRENOTAZIONE Rossi.');
      return esito;
    }
    // Solo le attive, da oggi in avanti: una già passata l'ha già gestita
    // l'appello di fine serata (conclusa o cancellata), non questo
    // comando — cercarla qui vorrebbe dire far scegliere alla sala fra
    // dozzine di righe vecchie per trovare quella di stasera.
    const righe = db.prepare(
      'SELECT * FROM prenotazioni WHERE stato IN ' + dentro(STATI_TOCCABILI) + ' AND data >= ? ORDER BY data, ora, id'
    ).all(comeData(adesso)).filter(
      (r) => normalizza([r.nome, r.cognome].filter(Boolean).join(' ')).includes(cercato)
    );
    return avviaAnnullo(righe, chiedeAnnullo[1].trim());
  }

  function rigaAnnullo(r) {
    return `${dataItaliana(r.data)} alle ${r.ora}, ${r.persone} ${r.persone === 1 ? 'persona' : 'persone'}, `
      + nomeInSala(r)
      + (r.note ? ` (${r.note})` : '');
  }

  function avviaAnnullo(righe, query) {
    if (!righe.length) {
      risposte.push(`Non trovo nessuna prenotazione attiva a nome «${query}».`);
      return esito;
    }
    if (righe.length === 1) {
      salvaStato(db, chiave, 'sala_annulla_conferma', { id: righe[0].id });
      risposte.push(`Annullo questa?\n\n📅 ${rigaAnnullo(righe[0])}\n\nScrivi SI per annullarla, NO per lasciar perdere.`);
      return esito;
    }
    // Nove righe bastano a leggersi su un telefono, ma se ce ne sono altre va
    // DETTO: chi cerca un cognome comune sceglierebbe fra le prime nove
    // credendo che siano tutte, e non annullerebbe mai la decima.
    const mostrate = righe.slice(0, 9);
    const restano = righe.length - mostrate.length;
    salvaStato(db, chiave, 'sala_annulla_quale', { candidati: mostrate.map((r) => r.id) });
    risposte.push(`Ne trovo ${righe.length} a nome «${query}»`
      + (restano ? `, ti mostro le prime ${mostrate.length}` : '') + ':\n\n'
      + mostrate.map((r, i) => `${i + 1}. ${rigaAnnullo(r)}`).join('\n')
      + (restano ? `\n\n(altre ${restano}: scrivi il nome per esteso per restringere)` : '')
      + '\n\nQuale? Rispondi con il numero, oppure ANNULLA per lasciar perdere.');
    return esito;
  }

  if (stato.passo === 'sala_annulla_quale') {
    const candidati = dati.candidati || [];
    const n = /^\d+$/.test(t) ? +t : 0;
    if (!n || n < 1 || n > candidati.length) {
      risposte.push(`Rispondi con un numero da 1 a ${candidati.length}, oppure ANNULLA per lasciar perdere.`);
      return esito;
    }
    const scelta = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(candidati[n - 1]);
    if (!scelta || !STATI_TOCCABILI.includes(scelta.stato)) {
      // Nel tempo fra la ricerca e la scelta qualcuno può averla già toccata
      // (un altro responsabile, un cliente che l'ha annullata da sé): meglio
      // dirlo che annullare qualcosa che non è più quello che si vede a video.
      azzeraStato(db, chiave);
      risposte.push('Quella prenotazione non è più attiva: nel frattempo è cambiata. Ripeti pure la ricerca.');
      return esito;
    }
    salvaStato(db, chiave, 'sala_annulla_conferma', { id: scelta.id });
    risposte.push(`Annullo questa?\n\n📅 ${rigaAnnullo(scelta)}\n\nScrivi SI per annullarla, NO per lasciar perdere.`);
    return esito;
  }

  if (stato.passo === 'sala_annulla_conferma') {
    const scelta = interpretaSiNo(t);
    if (scelta === null) {
      risposte.push('Scrivi SI per annullarla oppure NO per lasciar perdere.');
      return esito;
    }
    azzeraStato(db, chiave);
    if (scelta === false) {
      risposte.push('Lasciato perdere: la prenotazione resta attiva.');
      return esito;
    }
    const p = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(dati.id);
    if (!p || !STATI_TOCCABILI.includes(p.stato)) {
      risposte.push('Non è più una prenotazione attiva: qualcuno l\'ha già toccata nel frattempo.');
      return esito;
    }
    db.prepare("UPDATE prenotazioni SET stato = 'annullata', annullata_at = datetime('now','localtime') WHERE id = ?").run(p.id);
    esito.annullata = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(p.id);
    risposte.push(`✅ Annullata: ${rigaAnnullo(esito.annullata)}.`);
    return esito;
  }

  if (stato.passo === 'sala_persone') {
    // Nessun tetto massimo, al contrario del cliente: se la sala scrive 30 è
    // perché ha davvero un gruppo di 30, e il bot non è quello che deve dirle
    // di no. Il controllo sui coperti arriva dopo, al riepilogo.
    const persone = interpretaPersone(t);
    if (!persone || persone < 1 || persone > 300) {
      risposte.push('Non ho capito il numero. Scrivi solo quante persone (per esempio: 4).');
      return esito;
    }
    return chiedi('sala_giorno', { ...dati, persone }, 'Per quale giorno?\n(oggi, domani, sabato, 25/8…)');
  }

  if (stato.passo === 'sala_giorno') {
    const data = interpretaData(t, adesso);
    if (!data) {
      risposte.push('Non ho capito il giorno. Scrivi «oggi», «domani», il nome del giorno oppure 25/8.');
      return esito;
    }
    if (data < comeData(adesso)) {
      risposte.push(`${dataItaliana(data)} è già passato. Che giorno intendevi?`);
      return esito;
    }
    const turni = turniDelGiorno(cfg, data);
    const avviso = eChiuso(db, data) || !turni.length
      ? `\n⚠️ ${dataItaliana(data)} il locale risulta chiuso: se la segno lo stesso, la segno fuori orario.` : '';
    return chiedi('sala_ora', { ...dati, data },
      `${dataItaliana(data)}. A che ora?`
      + (turni.length ? `\nTurni: ${turni.join(' · ')} — o scrivi un'ora qualsiasi.` : '')
      + avviso);
  }

  if (stato.passo === 'sala_ora') {
    const turni = turniDelGiorno(cfg, dati.data);
    const ora = interpretaOra(t, turni) || oraQualsiasi(t);
    if (!ora) {
      risposte.push('Non ho capito l\'ora. Scrivila così: 20:00.');
      return esito;
    }
    return chiedi('sala_nome', { ...dati, ora }, 'A che nome?');
  }

  if (stato.passo === 'sala_nome') {
    const { nome, cognome } = dividiNome(t);
    if (!nome) {
      risposte.push('Mi serve almeno un nome: senza, in sala non si capisce di chi è il tavolo.');
      return esito;
    }
    return chiedi('sala_telefono', { ...dati, nome, cognome },
      'Il telefono del cliente?\n(scrivi NO se non ce l\'hai)');
  }

  if (stato.passo === 'sala_telefono') {
    if (interpretaSiNo(t) === false) return chiedi('sala_note', { ...dati, telefono: '' }, 'Note? (allergie, occasione…)\nScrivi NO se non ce ne sono.');
    const numero = interpretaTelefono(t);
    if (!numero) {
      risposte.push('Quel numero non mi torna. Riscrivilo, oppure scrivi NO per lasciarlo vuoto.');
      return esito;
    }
    // Qui, a differenza del cliente, il prefisso internazionale va aggiunto
    // subito: il numero del cliente lo detta la sala a voce, non arriva già
    // completo dall'indirizzo della chat. Senza questo passaggio il riepilogo
    // mostra un numero e la tabella ne salva un altro — la stessa incoerenza
    // che il resto del bot evita sempre.
    const conPrefisso = /^3\d{8,9}$/.test(numero) ? '39' + numero : numero;
    return chiedi('sala_note', { ...dati, telefono: conPrefisso }, 'Note? (allergie, occasione…)\nScrivi NO se non ce ne sono.');
  }

  if (stato.passo === 'sala_note') {
    // ⚠️ `soloUnNo`, la stessa regola del cliente — non `interpretaSiNo` (22
    // novembre 2026). Con quello, dettando «no glutine» o «niente pesce per
    // uno» la nota veniva letta come un NO e buttata: l'allergia non arrivava
    // sulla riga. E «nessuna», che un no per lui non è, ci finiva scritta.
    const note = notaDaScrivere(t, cfg);
    const d = { ...dati, note };
    salvaStato(db, chiave, 'sala_conferma', d);
    // Il numero che serve qui e' quello che resta DOPO aver segnato questa,
    // non prima: chi sta per scrivere SI vuole sapere com'e' messo il turno
    // quando avra' finito. Dicendo «restano 6» mentre se ne stanno segnando 2
    // sembrava che dopo ne restassero ancora 6, e il conto non tornava mai.
    // Con i tavoli la riga che serve è QUALE tavolo: «restano 6 coperti» non
    // dice se quei sei sono un tavolo o sei sedie sparse. Chi detta dal
    // personale può sforare — è una persona, decide lei — ma lo deve sapere
    // prima del SI, non scoprirlo in sala.
    let posto;
    if (usaTavoli(db)) {
      const t = trovaTavolo(db, cfg, d.data, d.ora, d.persone, { ancheSala: true });
      posto = t
        ? `🪑 C'è un tavolo libero per ${d.persone}: il numero lo assegnate voi in sala.`
        : `⚠️ A quell'ora non c'è un tavolo libero per ${d.persone}: la segno lo stesso, e il posto lo trovate voi.`;
    } else {
      const liberi = postiLiberi(db, cfg, d.data, d.ora);
      const dopo = liberi - d.persone;
      posto = dopo >= 0
        ? `Dopo questa restano ${dopo} ${dopo === 1 ? 'coperto libero' : 'coperti liberi'} su quel turno.`
        : `⚠️ Su quel turno restano ${liberi < 0 ? 0 : liberi} coperti: la sfori di ${-dopo}.`;
    }
    risposte.push(
      `Controlla:\n\n`
      + `📅 ${dataItaliana(d.data)} alle ${d.ora}\n`
      + `👥 ${d.persone} ${d.persone === 1 ? 'coperto' : 'coperti'}\n`
      + `🙍 ${nomeInSala(d)}\n`
      + (d.telefono ? `📞 +${d.telefono}\n` : '📞 —\n')
      + (d.note ? `📝 ${d.note}\n` : '')
      + `\n${posto}\n`
      + `\nScrivi SI per segnarla, NO per lasciar perdere.`);
    return esito;
  }

  if (stato.passo === 'sala_conferma') {
    const scelta = interpretaSiNo(t);
    if (scelta === null) { risposte.push('Scrivi SI per segnarla oppure NO per lasciar perdere.'); return esito; }
    if (scelta === false) { azzeraStato(db, chiave); risposte.push('Lasciato perdere: non ho segnato niente.'); return esito; }

    // `origine = 'manuale'` non è un dettaglio contabile: nella pagina questa
    // prenotazione porta la targhetta «admin», e chi la legge sa che il
    // cliente non ha mai scritto al bot — quindi non ha ricevuto nessuna
    // conferma, se non gliel'hanno mandata apposta.
    // Il tavolo NON si sceglie qui: lo assegna la sala (vedi `daAssegnare`).
    const info = db.prepare(
      'INSERT INTO prenotazioni (telefono, nome, cognome, data, ora, persone, note, telefono_contatto, tavolo, origine) '
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manuale')"
    ).run(dati.telefono || '', dati.nome || '', dati.cognome || '', dati.data, dati.ora,
          dati.persone, dati.note || '', dati.telefono || '', '');
    const p = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(info.lastInsertRowid);
    esito.prenotazione = p;
    // Se quel cliente stava in lista per quel giorno, adesso ha un tavolo.
    esceDallaLista(db, p.telefono, p.data, p.id);

    const occupati = copertiOccupati(db, cfg, p.data, p.ora);
    salvaStato(db, chiave, 'sala_fatta', { ultima: p.id });
    risposte.push(
      `✅ Segnata: ${dataItaliana(p.data)} alle ${p.ora}, ${p.persone} ${p.persone === 1 ? 'coperto' : 'coperti'}, `
      + `${nomeInSala(p)}.\n`
      + (p.tavolo ? `🪑 Tavolo ${p.tavolo}.\n` : '')
      + `Ora ${p.ora} è a ${occupati}/${capienzaDi(db, cfg)}.`
      + (p.telefono ? '\n\nScrivi AVVISA se vuoi che gli mandi la conferma su WhatsApp.' : ''));
    return esito;
  }

  if (stato.passo === 'sala_fatta') {
    // Il messaggio al cliente NON parte da solo, e non è pigrizia: è un
    // WhatsApp a qualcuno che al locale non ha mai scritto. Per una
    // prenotazione presa al telefono ci sta; per un numero copiato di fretta è
    // un messaggio a uno sconosciuto. Lo decide chi era al telefono.
    if (/^avvisa\b/i.test(t)) {
      const p = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(dati.ultima);
      azzeraStato(db, chiave);
      if (!p || !p.telefono) { risposte.push('Di quella prenotazione non ho il telefono.'); return esito; }
      esito.avvisa = p;
      return esito;
    }
    // Qualunque altra cosa: la parentesi è chiusa e il messaggio riparte da
    // capo. Il giro daccapo NON è un vezzo: chi segna due tavoli di fila
    // scrive «NUOVA» subito dopo la conferma, e senza questo passaggio quella
    // parola veniva mangiata dalla domanda «vuoi avvisarlo?» — la seconda
    // prenotazione non partiva e nessuno capiva perché.
    azzeraStato(db, chiave);
    return elaboraMessaggioSala(db, chiave, testo, adesso);
  }

  esito.gestito = false;
  return esito;
}

// ---------- L'elenco per chi è in sala ----------

// Un numero si mostra solo se è davvero un numero. Sopra le 14 cifre è un
// identificativo interno di WhatsApp: stamparlo col + davanti fa credere a un
// recapito vero, e qualcuno prima o poi ci prova a chiamare.
function numeroMostrabile(valore) {
  const t = String(valore || '');
  if (!t || t.includes('@')) return '';
  const cifre = t.replace(/\D/g, '');
  if (cifre.length < 8 || cifre.length > 14) return '';
  return '+' + cifre;
}

// Le prenotazioni di un giorno, scritte come le legge chi è in sala: un solo
// messaggio, in ordine di orario, coi totali per turno in fondo.
//
// La numerazione è la STESSA di `rispondiAppello` (ORDER BY ora, id): chi legge
// questo elenco alle 20:00 e risponde all'appello a mezzanotte deve trovare gli
// stessi numeri accanto agli stessi nomi, altrimenti segna assente chi c'era.
function elencoPrenotazioni(db, cfg, iso, adesso = new Date()) {
  const quando = comeData(adesso) === iso ? 'di oggi'
    : comeData(piuGiorni(adesso, 1)) === iso ? 'di domani'
    : 'di ' + dataItaliana(iso);
  const titolo = `📋 Prenotazioni ${quando} — ${dataItaliana(iso)}`;

  const righe = db.prepare(
    'SELECT * FROM prenotazioni WHERE data = ? AND stato IN ' + dentro(STATI_VIVI) + ' ORDER BY ora, id'
  ).all(iso);

  if (!righe.length) {
    const chiuso = eChiuso(db, iso) || !turniDelGiorno(cfg, iso).length;
    return `${titolo}\n\nNessuna prenotazione.${chiuso ? '\n(quel giorno il locale è chiuso)' : ''}`;
  }

  const parti = [titolo, ''];
  let oraCorrente = null;
  let coperti = 0;
  righe.forEach((r, i) => {
    if (r.ora !== oraCorrente) {
      oraCorrente = r.ora;
      if (i) parti.push('');
      parti.push(`🕗 ${r.ora}`);
    }
    coperti += r.persone;
    const nome = nomeInSala(r);
    const numero = numeroMostrabile(r.telefono_contatto) || numeroMostrabile(r.telefono);
    parti.push(`${i + 1}. ${nome} — ${r.persone} ${r.persone === 1 ? 'coperto' : 'coperti'}`
      + (r.origine === 'manuale' ? ' (admin)' : ''));
    // L'esperienza subito sotto il nome: è la prima cosa che la sala deve
    // sapere di quel tavolo (chiesto dal titolare, 16 ottobre 2026).
    // Il locale, quando non è quello di sempre (il bistrot del 25 ottobre).
    if (r.fuori_sala && r.locale_scelto) parti.push(`   🍝 ${r.locale_scelto}`);
    if (r.esperienza) parti.push(`   🍽️ ${r.esperienza}`);
    if (numero) parti.push(`   📞 ${numero}`);
    if (r.note) parti.push(`   📝 ${r.note}`);
  });

  // I totali per turno: è la riga che serve davvero prima di aprire, perché
  // dice quanti posti restano senza doverli contare a mente. Per turno o per
  // servizio, non per ogni mezz'ora (vedi `riepilogoDelGiorno`).
  const riepilogo = riepilogoDelGiorno(db, cfg, iso).map((r) => `${r.etichetta}: ${r.testo}`).join('\n');

  parti.push('');
  parti.push(`Totale: ${coperti} ${coperti === 1 ? 'coperto' : 'coperti'} su ${righe.length} ${righe.length === 1 ? 'prenotazione' : 'prenotazioni'}.`);
  if (riepilogo) parti.push(riepilogo);
  return parti.join('\n');
}

// ⚠️ IL TETTO NON SI CONSUMA PRENOTANDO (16 ottobre 2026). Il tetto di
// risposte al giorno (`bot_max_risposte`, 20) ferma il ping-pong: un altro
// risponditore automatico, qualcuno che scrive a raffica. Ma contava TUTTO, e
// con le esperienze una prenotazione sono otto-dieci messaggi: il titolare,
// provando dal suo telefono, alla terza prenotazione del giorno si è sentito
// dire «ti passo a un operatore» alla domanda sulle note — e da lì silenzio
// fino a mezzanotte. Un cliente vero che prenota, chiede il menu e gli orari,
// sbaglia una data e poi sposta, ci arriva uguale.
//
// La regola: si conta ogni messaggio (in `rispondiAlMessaggio`), ma quello che
// fa AVANZARE la prenotazione — il passo dopo è un altro, e non è l'inizio —
// viene restituito; e una prenotazione confermata azzera il conto, perché
// dall'altra parte c'è una persona vera. Restano contati i saluti ripetuti, le
// domande, il menu e gli orari chiesti, le risposte non capite, e ogni ritorno
// all'inizio: tutto quello che fa un giro a vuoto.
// ⚠️ NON «dentro una prenotazione non si conta»: passare a una persona non
// zittisce il bot, e un giro a vuoto fatto di «ciao», MENU o domande frequenti
// dentro un passo non finirebbe mai.
// ---- «Torna indietro»: la storia dei passi ----
// Dal titolare (23 ottobre 2026): chi sceglie un menu e ci ripensa scrive
// «torna indietro», e deve ritrovarsi alla domanda di prima. Ogni passo di una
// prenotazione si ricorda la DOMANDA con cui è cominciato (il messaggio del
// bot, così com'era) e i passi prima di lui, con i loro dati: tornare indietro
// è rimettere quelli e riscrivere quella domanda. Si fa qui, attorno a
// `rispondiAlMessaggio`, perché è l'unico punto che vede il passo di prima e
// quello di dopo: dentro, gli stati si scrivono da cinquanta posti diversi.
const MAX_STORIA = 8;
const senzaStoria = (d) => { const { storia, domanda, ...resto } = d || {}; return resto; };
// Le risposte di chi ha ripreso DA CAPO (RICOMINCIA, un saluto dopo un po'):
// la storia di prima è di una prenotazione buttata, e «torna indietro» non deve
// riportarci dentro. Accanto, la frase messa in cima («Va bene, ricominciamo da
// capo!»): non è la domanda, e tornando lì non va ripetuta. A parte, per non
// cambiare la forma dell'esito.
const DA_CAPO = new WeakMap();

function ricordaLaDomanda(db, telefono, prima, esito, adesso) {
  const dopo = statoDi(db, telefono, adesso);
  if (!PASSI_DELLA_PRENOTAZIONE.has(dopo.passo)) return;
  const pd = prima.dati || {};
  let detta = [...(esito.risposte || [])].reverse().find((r) => typeof r === 'string' && r.trim()) || '';
  const testa = DA_CAPO.get(esito);
  const pulita = senzaRigheDiTroppo({ risposte: [testa || ''] }).risposte[0];
  if (pulita && detta.startsWith(pulita)) detta = detta.slice(pulita.length).trim();
  // «Perfetto, alle 20:00 👍», detto appena scelto l'orario, non fa parte della
  // domanda: chi la ritrova (ripresa, «torna indietro») la rilegge senza.
  const oraPresa = (dopo.dati || {}).ora && riempi(String(config(db).bot_t_ora_presa || ''), { ora: dopo.dati.ora }).trim();
  if (oraPresa && detta.startsWith(oraPresa)) detta = detta.slice(oraPresa.length).trim();
  let storia; let domanda;
  const { tentativi: t1, ...datiPrima } = senzaStoria(pd);
  const { tentativi: t2, ...datiDopo } = senzaStoria(dopo.dati);
  if (!PASSI_DELLA_PRENOTAZIONE.has(prima.passo) || testa !== undefined) {
    storia = []; domanda = detta;                       // la prenotazione comincia adesso
  } else if (!Array.isArray(pd.storia)) {
    // ⚠️ Cominciata prima del 23 ottobre 2026, senza storia: dei passi di
    // prima non si sa niente, e una storia cominciata a metà direbbe «siamo
    // già alla prima domanda» a chi è al terzo passo. Resta senza, fino in
    // fondo a quella prenotazione (vedi «tornaIndietro»).
    return;
  } else if (dopo.passo === prima.passo) {
    // Stesso passo. «Non ho capito», una domanda frequente, il MENU: non sono la
    // domanda, e resta quella di prima. Ma se sono cambiati i dati («venerdì»
    // al posto di «giovedì», alla domanda dell'ora) la domanda è quella nuova:
    // la vecchia avrebbe gli orari dell'altro giorno.
    storia = pd.storia || [];
    domanda = JSON.stringify(datiPrima) === JSON.stringify(datiDopo) ? (pd.domanda || '') : detta;
  } else {
    storia = [...(pd.storia || []), { passo: prima.passo, dati: senzaStoria(pd), domanda: pd.domanda || '' }].slice(-MAX_STORIA);
    domanda = detta;
  }
  scriviStato(db, telefono, dopo.passo, { ...senzaStoria(dopo.dati), storia, domanda }, adesso);
}

function tornaIndietro(db, telefono, prima, adesso) {
  const cfg = config(db);
  const valori = { locale: cfg.bot_locale || 'noi' };
  const esito = { risposte: [], passaAUmano: false, prenotazione: null, annullata: null, spostata: null, attesa: null };
  const pd = prima.dati || {};
  const storia = pd.storia || [];
  const domandaDi = (passo, testo) => String(testo || '').trim()
    || dico(`Ti stavo chiedendo ${cosaManca(passo)}.`, `I was asking you ${cosaManca(passo)}.`);
  // Senza storia (vedi «ricordaLaDomanda»): non si sa dove tornare, e lo si dice.
  if (!Array.isArray(pd.storia)) {
    esito.risposte.push(`${domandaDi(prima.passo, '')} Se preferisci ripartire da capo, scrivi RICOMINCIA.`);
    return esito;
  }
  if (!storia.length) {
    esito.risposte.push(`${riempi(cfg.bot_t_indietro_inizio, valori)}\n\n${domandaDi(prima.passo, pd.domanda)}`.trim());
    return esito;
  }
  const torna = storia[storia.length - 1];
  scriviStato(db, telefono, torna.passo, { ...torna.dati, storia: storia.slice(0, -1), domanda: torna.domanda }, adesso);
  esito.risposte.push(`${riempi(cfg.bot_t_indietro, valori)}\n\n${domandaDi(torna.passo, torna.domanda)}`.trim());
  return esito;
}

// ⚠️ Una frase che finisce con un a capo, attaccata a un pezzo che comincia
// con una riga vuota («📖 Se vuoi dare prima un'occhiata al menu…», «Se
// preferisci, scrivi RICOMINCIA…»), lasciava su WhatsApp DUE righe vuote di
// fila. Trovato facendo girare migliaia di conversazioni a caso (19 ottobre
// 2026). Si sistema all'uscita, una volta per tutte le frasi — comprese
// quelle riscritte dai locali.
function senzaRigheDiTroppo(esito) {
  if (Array.isArray(esito.risposte)) {
    esito.risposte = esito.risposte.map((r) => (typeof r === 'string' ? r.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() : r));
  }
  return esito;
}

// ---------------------------------------------------------------------------
//  La prenotazione lasciata a metà, ricordata (9 novembre 2026)
// ---------------------------------------------------------------------------
//  Dal titolare, dopo una chat vera: il cliente risponde al «sei ancora lì?»
//  troppo tardi, la conversazione è già stata lasciata andare, e il bot si
//  ripresenta da capo come a uno sconosciuto. «Fallo ricordare la
//  prenotazione»: al primo messaggio dopo, il bot dice dove si era rimasti —
//  «Bentornato! Eravamo rimasti alla prenotazione per domani alle 20:00, 4
//  persone. Vuoi che la completiamo? Scrivi SÌ, oppure dimmi pure cosa ti
//  serve.» (`bot_t_ripresa`) — e aspetta la risposta nel passo «riprendi».
//   - SÌ: si torna al passo e ai dati di allora. Se il messaggio che l'aveva
//     fatto tornare era la risposta alla domanda di allora («non mangiamo
//     latticini», «20:30»), vale quella: si prova, e si tiene solo se il passo
//     la prende (sennò si annulla tutto e si rifà la domanda).
//   - un «no» e basta: si lascia stare, e si risponde al messaggio di prima
//     come a un messaggio nuovo («dimmi pure cosa ti serve»: l'aveva detto).
//   - qualsiasi altra cosa: è quello che gli serve, e si risponde a quello.
//  Una volta sola: la colonna si svuota alla prima proposta. E mai se è vecchia
//  (le ore di una conversazione), se il giorno è passato o l'orario di oggi è
//  già andato. La parola dell'operatore e RICOMINCIA passano sempre avanti.
function lasciataValida(testo, adesso) {
  let l = null;
  try { l = JSON.parse(String(testo || '') || 'null'); } catch { return null; }
  if (!l || !l.passo || !l.dati || !PASSI_DA_RICHIAMARE.includes(l.passo)) return null;
  const quando = new Date(String(l.quando || '').replace(' ', 'T'));
  if (Number.isNaN(quando.getTime()) || (adesso - quando) / 3600000 >= CONVERSAZIONE_ORE) return null;
  const oggi = comeData(adesso);
  if (l.dati.data && l.dati.data < oggi) return null;
  if (l.dati.data === oggi && l.dati.ora && inMinuti(l.dati.ora) <= adesso.getHours() * 60 + adesso.getMinutes()) return null;
  return l;
}
// «per domani alle 20:00, 4 persone, Menù Degustazione»: quello che si sa, nell'ordine.
function prenotazioneLasciataDetta(d, adesso) {
  const oggi = comeData(adesso);
  const domani = comeData(piuGiorni(new Date(oggi + 'T12:00:00'), 1));
  const quando = [d.data ? `${dico('per', 'for')} ${d.data === oggi ? dico('oggi', 'today') : d.data === domani ? dico('domani', 'tomorrow') : dataItaliana(d.data)}` : '',
    d.ora ? `${dico('alle', 'at')} ${oraDetta(d.ora)}` : ''].filter(Boolean).join(' ');
  const persone = d.persone ? quantiDetti(d.persone) : '';
  const dove = d.fuoriSala && d.localeScelto ? d.localeScelto : '';
  const cosa = !d.fuoriSala && d.esperienza ? d.esperienza : '';
  const tutto = [quando, persone, dove, cosa].filter(Boolean).join(', ');
  return quando ? tutto : (tutto ? `${dico('per', 'for')} ${tutto}` : '');
}
function esitoVuoto() {
  return { risposte: [], passaAUmano: false, prenotazione: null, annullata: null, spostata: null, attesa: null };
}
// Il primo testo dell'esito con `testa` davanti, nello stesso messaggio.
function conInTesta(esito, testa) {
  if (!testa) return esito;
  const i = (esito.risposte || []).findIndex((r) => typeof r === 'string' && r.trim());
  if (i < 0) esito.risposte = [testa, ...(esito.risposte || [])];
  else esito.risposte[i] = `${testa}\n\n${esito.risposte[i]}`;
  return esito;
}
// Prima di tutto il resto, in `elaboraMessaggio`. Restituisce:
//  - { esito }: ha risposto lei;
//  - { testo, testa }: si va avanti come sempre, con questo messaggio (il
//    nuovo, o quello di prima per il «no») e con `testa` in cima alla risposta;
//  - null: non c'era niente da ricordare.
const NON_LA_PRENDE = Symbol('il passo non prende il messaggio');
function gestisciLaLasciata(db, telefono, testo, adesso, contesto) {
  const riga = db.prepare('SELECT passo, lasciata FROM bot_conversazioni WHERE telefono = ?').get(telefono);
  if (!riga) return null;
  const cfg = config(db);
  const t = normalizza(testo);
  const operatore = normalizza(cfg.bot_parola_operatore);
  const passaAvanti = (operatore && t.includes(operatore)) || /^(ricomincia|ricominciamo|da capo|riparti|annulla tutto)\b/i.test(t);
  const valori = { locale: cfg.bot_locale || 'noi', assistente: cfg.bot_assistente || '' };
  const stato = statoDi(db, telefono, adesso);

  // --- La risposta alla proposta ---
  if (stato.passo === 'riprendi') {
    const l = lasciataValida(JSON.stringify((stato.dati || {}).lasciata || null), adesso);
    const primo = String((stato.dati || {}).messaggio || '');
    scriviStato(db, telefono, 'inizio', {}, adesso);
    if (passaAvanti || !l) return { testo };
    if (interpretaSiNo(testo) === true) {
      const testa = riempi(cfg.bot_t_ripresa_si, valori).trim();
      // Il messaggio che l'aveva fatto tornare, se era una risposta: si prova.
      const proviamo = primo.trim() && !eSaluto(primo) && !eSalutoStorto(primo) && interpretaSiNo(primo) === null;
      if (proviamo) {
        try {
          const esito = db.transaction(() => {
            scriviStato(db, telefono, l.passo, l.dati, adesso);
            const primaR = statoDi(db, telefono, adesso);
            const e = senzaRigheDiTroppo(rispondiAlMessaggio(db, telefono, primo, adesso, contesto));
            const dopo = statoDi(db, telefono, adesso);
            if (dopo.passo === l.passo || dopo.passo === 'inizio' || e.passaAUmano) throw NON_LA_PRENDE;
            ricordaLaDomanda(db, telefono, primaR, e, adesso);
            return e;
          })();
          return { esito: conInTesta(esito, testa) };
        } catch (e) {
          if (e !== NON_LA_PRENDE) throw e;
        }
      }
      scriviStato(db, telefono, l.passo, l.dati, adesso);
      const domanda = String(l.dati.domanda || '').trim()
        || dico(`Ti stavo chiedendo ${cosaManca(l.passo)}.`, `I was asking you ${cosaManca(l.passo)}.`);
      const esito = esitoVuoto();
      esito.risposte.push(`${testa}\n\n${domanda}`.trim());
      return { esito };
    }
    if (soloUnNo(testo, cfg) || vuoleRinunciare(testo)) {
      return { testo: primo || testo, testa: riempi(cfg.bot_t_ripresa_no, valori).trim() };
    }
    return { testo };
  }

  // --- Il primo messaggio dopo: la proposta ---
  if (stato.passo !== 'inizio' || !riga.lasciata) return null;
  db.prepare('UPDATE bot_conversazioni SET lasciata = NULL WHERE telefono = ?').run(telefono);
  const l = lasciataValida(riga.lasciata, adesso);
  if (!l || passaAvanti || soloUnNo(testo, cfg) || vuoleRinunciare(testo)) return null;
  const detta = prenotazioneLasciataDetta(l.dati, adesso);
  if (!detta) return null;
  scriviStato(db, telefono, 'riprendi', { lasciata: l, messaggio: String(testo || '').slice(0, 500) }, adesso);
  const esito = esitoVuoto();
  esito.risposte.push(riempi(cfg.bot_t_ripresa, { ...valori, prenotazione: detta }).trim());
  return { esito };
}

// ---- Il consenso alle novità (25 novembre 2026) ----
// La risposta alla domanda «vuoi ricevere le nostre novità via email?».
// ⚠️ Per legge il consenso dev'essere INEQUIVOCABILE. Per questo non vale
// `interpretaSiNo`, che prende per sì anche «ok», «perfetto» e 👍: dopo
// «Prenotazione confermata!» quelle parole rispondono alla conferma, non alla
// domanda. Sì è solo un sì; tutto il resto — tranne un no — è «non ha
// risposto», cioè nessun consenso.
function consensoDetto(testo) {
  const t = normalizza(testo).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  // ⚠️ Solo una risposta corta: «no, voglio annullare la prenotazione» è una
  // richiesta, non un no alle novità, e non deve sparire qui.
  if (!t || t.split(' ').length > 4) return null;
  if (/^(no|nn|no grazie|non mi interessa|non mi interessano|non le voglio|non voglio|niente|nessuna)\b/.test(t)) return false;
  if (/^(si+|s|yes|certo|certamente|volentieri|ok si|si si|si grazie|si certo|va bene si)\b/.test(t) && !/\bno\b/.test(t)) return true;
  return null;
}
// La domanda, dopo una prenotazione fatta (o pagata). La chiama il server, che
// sa se quel cliente ha già risposto (lo dice la rubrica). Si fa solo a chi
// non è in mezzo a un'altra conversazione: una domanda di troppo non deve
// rubare la risposta a quella che il cliente sta facendo. Torna il testo da
// mandare, o '' se non è il momento.
function domandaDelConsenso(db, telefono, p, adesso = new Date()) {
  const stato = statoDi(db, telefono, adesso);
  if (stato.passo !== 'inizio') return '';
  const cfg = config(db);
  const testo = riempi(cfg.bot_t_consenso_domanda, { nome: (p && p.nome) || '', locale: cfg.bot_locale || 'noi' }).trim();
  if (!testo) return '';
  scriviStato(db, telefono, 'consenso', { email: String((p && p.email) || '').trim(), id: (p && p.id) || null }, adesso);
  return testo;
}
// Chi risponde alla domanda. ⚠️ La domanda si chiude in ogni caso: chi scrive
// altro («grazie», «a che ora aprite?») non ha detto sì, e il suo messaggio
// segue la strada di sempre, come se la domanda non ci fosse stata.
function rispostaAlConsenso(db, telefono, testo, adesso) {
  const stato = statoDi(db, telefono, adesso);
  if (stato.passo !== 'consenso') return null;
  const d = stato.dati || {};
  scriviStato(db, telefono, 'inizio', {}, adesso);
  const detto = consensoDetto(testo);
  if (detto === null) return null;
  const cfg = config(db);
  const testoRisposta = riempi(detto ? cfg.bot_t_consenso_si : cfg.bot_t_consenso_no, { email: d.email || '', locale: cfg.bot_locale || 'noi' }).trim();
  return {
    risposte: testoRisposta ? [testoRisposta] : [], passaAUmano: false, prenotazione: null, annullata: null, spostata: null, attesa: null,
    // Lo scrive il server, in rubrica: il motore non tocca i contatti.
    consenso: { valore: detto ? 'si' : 'no', email: d.email || '', prenotazione: d.id || null },
  };
}

function elaboraMessaggio(db, telefono, testo, adesso = new Date(), contesto = {}) {
  // La lingua PRIMA di tutto: anche la risposta alla domanda sulle novità
  // («YES») va capita e detta in inglese. Vedi «L'inglese».
  const passo = statoDi(db, telefono, adesso).passo;
  if (linguaDellaChat(db, telefono, testo, passo) !== 'en') return elaboraNellaLingua(db, telefono, testo, adesso, contesto);
  return conLingua('en', () => elaboraNellaLingua(db, telefono, daInglese(testo, passo), adesso, contesto));
}
function elaboraNellaLingua(db, telefono, testo, adesso, contesto) {
  const alConsenso = rispostaAlConsenso(db, telefono, testo, adesso);
  if (alConsenso) return alConsenso;
  const prima = statoDi(db, telefono, adesso);
  return conLOraGiaDetta(db, telefono, testo, adesso, contesto, prima, elaboraDaSolo(db, telefono, testo, adesso, contesto));
}

// ⚠️ L'ORARIO DETTO NEL PRIMO MESSAGGIO (dal titolare, 25 novembre 2026):
// «vorrei prenotare per 2 sabato sera alle 21:30 alla carta» si sentiva
// richiedere «pranzo o cena?» e poi l'elenco dei turni, come se le 21:30 non
// le avesse scritte. L'orario si ricorda (`oraVoluta`) e, quando il bot arriva
// alla domanda del servizio o dell'orario, risponde da solo se quell'orario
// c'è: la domanda non parte, e si va avanti. Se non c'è, la domanda parte
// come sempre. Dal primo messaggio o da una risposta prima dell'orario
// («giovedì alle 21:30»), e solo scritto da orario: «alle 21», «ore 20:30»,
// «21:30» — «per 2» e «sabato 12» non sono un'ora.
const PASSI_VERSO_L_ORA = new Set(['esperienza', 'persone', 'giorno', 'servizio', 'ora']);
function oraNellaFrase(testo) {
  const t = normalizza(testo);
  const m = t.match(/\b(?:alle|ore|per le|verso le)\s+(\d{1,2})(?:\s*[:.,]\s*(\d{2}))?\b/) || t.match(/\b(\d{1,2}):(\d{2})\b/);
  if (!m) return null;
  const ore = Number(m[1]); const minuti = Number(m[2] || 0);
  if (ore > 23 || minuti > 59) return null;
  return m[2] ? `${String(ore).padStart(2, '0')}:${m[2]}` : `alle ${ore}`;
}
function conLOraGiaDetta(db, telefono, testo, adesso, contesto, prima, esito) {
  // Detto ora (al primo messaggio o a una delle domande prima dell'orario:
  // «giovedì alle 21:30»), o detto prima e ricordato.
  // ⚠️ Un orario scritto DA SOLO non vale: «20:00» a conversazione chiusa è
  // una risposta a qualcosa di prima, non la richiesta di un tavolo.
  const conAltro = (t) => normalizza(t).replace(/\b(?:alle|ore|per le|verso le)?\s*\d{1,2}(?:\s*[:.,]\s*\d{2})?\b/g, ' ').replace(/[^a-z]/g, '').length >= 3;
  const qui = (prima.passo === 'inizio' || (PASSI_VERSO_L_ORA.has(prima.passo) && prima.passo !== 'ora')) && conAltro(testo) ? oraNellaFrase(testo) : null;
  // ⚠️ Quello ricordato vale solo finché si è PRIMA dell'orario: dopo, in
  // un altro passo (la lista d'attesa, uno spostamento), è un orario già
  // provato, e riusarlo prenderebbe un altro giorno a quell'ora senza chiedere.
  const ricordata = PASSI_VERSO_L_ORA.has(prima.passo) && prima.passo !== 'ora' ? (prima.dati || {}).oraVoluta : null;
  const voluta = qui || ricordata;
  if (!voluta || !esito || !Array.isArray(esito.risposte)) return esito;
  let fatto = esito;
  for (let giro = 0; giro < 3; giro++) {
    const ora = statoDi(db, telefono, adesso);
    if (!PASSI_VERSO_L_ORA.has(ora.passo)) return fatto;
    const d = ora.dati || {};
    const scelto = d.data && !d.unico && !d.attesaOra && (ora.passo === 'servizio' || ora.passo === 'ora') ? interpretaOra(voluta, d.turni || []) : null;
    const domanda = fatto.domandaDellOra || '';
    const ultima = fatto.risposte[fatto.risposte.length - 1] || '';
    if (!scelto || !domanda || !ultima.endsWith(domanda)) {
      // Non ancora (manca l'esperienza, le persone, il giorno): si ricorda.
      // Alla domanda dell'orario senza quell'orario fra i liberi: si lascia
      // la domanda, e l'orario si dimentica (ha avuto la sua occasione).
      if (ora.passo !== 'ora' && d.oraVoluta !== voluta) scriviStato(db, telefono, ora.passo, { ...d, oraVoluta: voluta }, adesso);
      if (ora.passo === 'ora' && d.oraVoluta) { const { oraVoluta, ...senza } = d; scriviStato(db, telefono, 'ora', senza, adesso); }
      return fatto;
    }
    // Si risponde da soli, e la domanda appena scritta non parte.
    const risposta = ora.passo === 'servizio' ? servizioDellOra(config(db), d.data, scelto) : scelto;
    const resto = ultima.slice(0, ultima.length - domanda.length).trim();
    const seguito = elaboraDaSolo(db, telefono, risposta, adesso, { ...contesto, oraGiaDetta: true });
    const nuove = [...seguito.risposte];
    // Preso l'orario, lo si dice: il cliente deve sapere cosa abbiamo capito.
    const cfg = config(db);
    const detto = ora.passo === 'ora' && cfg.bot_t_ora_gia_detta ? riempi(cfg.bot_t_ora_gia_detta, { data: dataItaliana(d.data), ora: scelto, persone: d.persone || '' }).trim() : '';
    if (detto && nuove.length) nuove[0] = `${detto}\n\n${nuove[0]}`;
    if (resto) { if (nuove.length) nuove[0] = `${resto}\n\n${nuove[0]}`; else nuove.push(resto); }
    fatto = { ...fatto, ...seguito, risposte: [...fatto.risposte.slice(0, -1), ...nuove],
      passaAUmano: !!(fatto.passaAUmano || seguito.passaAUmano),
      ...((fatto.allegati || seguito.allegati) ? { allegati: [...(fatto.allegati || []), ...(seguito.allegati || [])] } : {}) };
    if (!seguito.domandaDellOra) delete fatto.domandaDellOra;
  }
  return fatto;
}

function elaboraDaSolo(db, telefono, testo, adesso = new Date(), contesto = {}) {
  const ripresa = gestisciLaLasciata(db, telefono, testo, adesso, contesto);
  if (ripresa && ripresa.esito) return senzaRigheDiTroppo(ripresa.esito);
  const esito = elaboraComeSempre(db, telefono, ripresa ? ripresa.testo : testo, adesso, contesto);
  return ripresa && ripresa.testa ? conInTesta(esito, ripresa.testa) : esito;
}

function elaboraComeSempre(db, telefono, testo, adesso = new Date(), contesto = {}) {
  const prima = statoDi(db, telefono, adesso);
  const passoPrima = prima.passo;
  // «Torna indietro» prima di tutto: dentro il passo una parola come
  // «indietro» non vuol dire niente, e diventerebbe «non ho capito».
  if (PASSI_DELLA_PRENOTAZIONE.has(passoPrima) && vuoleTornareIndietro(testo)) {
    return senzaRigheDiTroppo(tornaIndietro(db, telefono, prima, adesso));
  }
  const contoPrima = risposteDiOggi(db, telefono, adesso);
  const esito = senzaRigheDiTroppo(rispondiAlMessaggio(db, telefono, testo, adesso, contesto));
  // Dopo la pulizia: la domanda si ricorda com'è partita.
  ricordaLaDomanda(db, telefono, prima, esito, adesso);
  if (esito.prenotazione || esito.daPagare) {
    rimettiIlConto(db, telefono, adesso, 0);
  } else {
    const passoDopo = statoDi(db, telefono, adesso).passo;
    if (passoDopo !== 'inizio' && passoDopo !== passoPrima && risposteDiOggi(db, telefono, adesso) > contoPrima) {
      rimettiIlConto(db, telefono, adesso, contoPrima);
    }
  }
  return esito;
}

function rispondiAlMessaggio(db, telefono, testo, adesso = new Date(), contesto = {}) {
  // Tutto quello che si salva qui dentro porta la data di QUESTO adesso.
  const salvaStato = (d, t, p, dd) => scriviStato(d, t, p, dd, adesso);
  const azzeraStato = (d, t) => scriviStato(d, t, 'inizio', {}, adesso);
  const cfg = config(db);
  const risposte = [];
  const esito = { risposte, passaAUmano: false, prenotazione: null, annullata: null, spostata: null, attesa: null };
  const t = normalizza(testo);
  let stato = statoDi(db, telefono, adesso);
  // --- Il saluto che riapre una conversazione lasciata a metà ---
  // ⚠️ Il guasto: si comincia a prenotare, ci si distrae, e mezz'ora dopo si
  // torna e si scrive «ciao». Quel «ciao» veniva letto come risposta alla
  // domanda in sospeso, e tornava indietro «non ho capito la data». Dopo
  // qualche minuto di silenzio un saluto non è una risposta: è uno che
  // ricomincia. Non butta via niente a tempo — decide il cliente, e solo sui
  // passi dove un saluto non può essere una risposta vera.
  if (riapreConUnSaluto(cfg, stato, testo, adesso)) {
    scriviStato(db, telefono, 'inizio', {}, adesso);
    stato = { ...stato, passo: 'inizio', dati: {} };
    DA_CAPO.set(esito, '');
  }
  const dati = stato.dati || {};
  // ⚠️ Chi torna non deve ridire come si chiama. Si guarda UNA volta per
  // messaggio: è una lettura d'archivio, e farla a ogni frase sarebbe sprecarla.
  const giaVisto = boolDi(cfg.bot_riconosci) ? ultimoNomeDi(db, telefono, contesto.numero) : null;
  const valori = {
    locale: cfg.bot_locale || 'noi',
    // ⚠️ Il saluto resta «Buonasera» e basta: per un giorno il nome stava qui
    // dentro, e a chi aveva già un tavolo usciva «Buonasera Marco Marco Rossi!»
    // — perché quella frase il nome lo mette da sé. Il nome di chi torna sta
    // in una frase sua (`bot_t_bentornato`), e in {nome}: solo il nome.
    saluto: salutoOra(adesso),
    nome: giaVisto ? giaVisto.nome : '',
    assistente: cfg.bot_assistente || '',
    apertura: cfg.bot_avvisi_da || '',
    // Il collegamento al menu, per chi lo vuole in una frase sua (il benvenuto).
    menu: String(cfg.bot_menu_link || '').trim(),
    degustazione: String(cfg.bot_menu_degustazione_link || '').trim(),
    // Gli orari d'apertura a parole, per il benvenuto e per chi scrive ORARI.
    orari: orariDetti(cfg),
  };

  const di = (chiave, extra) => riempi(cfg[chiave], { ...valori, ...valoriInLingua(extra) });
  // ⚠️ Le frasi con l'elenco delle esperienze le scrive il titolare, l'elenco
  // no. Riscrivendo «Ecco cosa puoi prenotare da noi:» senza {esperienze}, il
  // bot chiedeva «a quale sei interessato?» senza dire le scelte: visto dal
  // titolare, che credeva sparite le esperienze. Se il segnaposto manca
  // l'elenco va in fondo; se la frase è vuota resta l'elenco da solo.
  const diConElenco = (chiave, elenco, extra) => (String(cfg[chiave] || '').includes('{esperienze}')
    ? di(chiave, { ...(extra || {}), esperienze: elenco })
    : [di(chiave, extra).trim(), elenco].filter(Boolean).join('\n\n'));
  // Le esperienze del locale. Con almeno due si chiede; con una vale da sé.
  const esperienze = esperienzeDi(cfg);
  const conEsperienze = esperienze.length >= 2;
  // Le feste ancora prenotabili, lette una volta per messaggio (vedi `festeInArrivo`).
  let festeLette = null;
  // Le persone, senza il prezzo di un'esperienza: in «no quello da 45» o
  // «business lunch da 45 per 4» il 45 è il business lunch, non la tavolata
  // (visto in una chat vera, 19 ottobre 2026). Solo «da» + un numero che sta
  // nel nome di un'esperienza: «siamo in 45» resta 45.
  const numeriDeiNomi = new Set(esperienze.flatMap((e) => pezziDelNome(e.nome)).filter((x) => /^\d+$/.test(x)));
  // ⚠️ E nemmeno il numero che sta DENTRO il nome (22 novembre 2026, da
  // un'email «aspetta un operatore»): alla domanda delle persone «Menu 7
  // portate» erano sette persone — il bot andava avanti per sette, o passava
  // la mano dove il massimo è sei. Si tolgono il nome intero e le sue parole
  // («7 portate», «sette portate»), e il numero attaccato a una parola del
  // nome («menu 7»). Mai un numero da solo, e mai accanto a una parola corta:
  // con «Cena per 2» fra le esperienze, «per 2» resta due persone.
  const pezziConUnNumero = (() => {
    const numero = new RegExp(`^(?:\\d+|${Object.keys(NUMERI_A_PAROLE).join('|')})$`);
    const parola = (x) => !!x && x.length >= 4 && !numero.test(x) && !new RegExp(`^${PAROLE_DI_PERSONE}$`).test(x);
    const trovati = new Set();
    for (const e of esperienze) {
      for (const frase of paroleDellEsperienza(e)) {
        const pezzi = pezziDelNome(frase);
        if (pezzi.some((x) => numero.test(x)) && pezzi.some(parola)) trovati.add(pezzi.join(' '));
        pezzi.forEach((x, i) => {
          if (!numero.test(x)) return;
          if (parola(pezzi[i - 1])) trovati.add(`${pezzi[i - 1]} ${x}`);
          if (parola(pezzi[i + 1])) trovati.add(`${x} ${pezzi[i + 1]}`);
        });
      }
    }
    return [...trovati].sort((x, y) => y.length - x.length)
      .map((f) => new RegExp(`(^|[^a-z0-9])${f.split(' ').join('[^a-z0-9]+')}(?=[^a-z0-9]|$)`, 'g'));
  })();
  const personeDette = (x) => {
    let t = normalizza(x);
    if (numeriDeiNomi.size) t = t.replace(/\bda\s*€?\s*(\d+)\b/g, (intero, n) => (numeriDeiNomi.has(n) ? ' ' : intero));
    for (const re of pezziConUnNumero) t = t.replace(re, '$1 ');
    return interpretaPersone(t, adesso);
  };
  // Gli eventi (vedi «Gli eventi»): accesi solo con un collegamento vero.
  const eventiAttivi = eventiAccesi(cfg);
  const festeLink = festeColLink(cfg);
  // ⚠️ Chi ha appena ricevuto la risposta sugli eventi è GIÀ in conversazione
  // (12 novembre 2026, dal titolare: «fallo senza ripresentarsi»). La risposta
  // gli dice «se vuoi anche prenotare un tavolo, scrivi PRENOTA», lui lo
  // scrive, e il bot ripartiva da «Buonasera ✨ Sono Aurora…» — due volte la
  // presentazione nella stessa chat. `rispostaEventi` lascia scritto quando ha
  // risposto; per le ore di una conversazione chi riscrive riceve la domanda
  // e basta, come chi ha già un tavolo, e a un «grazie» un cenno. Con l'ora
  // dentro, e non un segno e basta: il passo «inizio» non scade mai, e un
  // segno rimasto lì farebbe saltare il benvenuto anche un mese dopo.
  const minutiDagliEventi = stato.passo === 'inizio' && dati.dopoEventi ? minutiDa(dati.dopoEventi, adesso) : null;
  const giaInConversazione = minutiDagliEventi !== null && minutiDagliEventi >= 0 && minutiDagliEventi < CONVERSAZIONE_ORE * 60;
  const ancoraInConversazione = () => (giaInConversazione ? { dopoEventi: dati.dopoEventi } : {});
  // I locali della prima domanda (vedi «I locali»): vuoto se non c'è da scegliere.
  const localiProposti = localiDaProporre(cfg, adesso);
  const conLocali = localiProposti.length >= 2;
  const localePrincipale = localiDi(cfg).principale;
  // La domanda, con le scelte anche se il titolare ha riscritto la frase senza
  // {nomi} né {scelte} (come per l'elenco delle esperienze).
  const diLocali = (chiave, extra) => {
    const scritta = String(cfg[chiave] || '');
    const scelte = sceltaDeiLocali(localiProposti);
    const piena = di(chiave, { ...(extra || {}), nomi: nomiDeiLocali(localiProposti), scelte }).trim();
    if (!piena) return scelte;
    const nominati = localiProposti.every((l) => normalizza(scritta).includes(normalizza(l.nome)));
    return scritta.includes('{nomi}') || scritta.includes('{scelte}') || nominati ? piena : `${piena}\n\n${scelte}`;
  };
  // ⚠️ Un altro locale (il bistrot) non ha le esperienze del locale di sempre:
  // con una sola, quella valeva «da sé» anche per lui.
  // ⚠️ «Vale da sé» solo quella di tutti i giorni: un «Cenone» che esiste solo
  // a Capodanno, da solo in elenco, toglierebbe il posto a ogni altro giorno.
  const esperienzaScelta = (d = dati) => (d.fuoriSala ? null
    : esperienzaDi(cfg, d.esperienza) || (esperienze.length === 1 && diTuttiIGiorni(esperienze[0]) ? esperienze[0] : null));
  const perEsperienza = (d = dati) => { const e = esperienzaScelta(d); return e ? { esperienza: e } : {}; };
  // «Menu da scegliere al tavolo» (vedi il passo del menu) viaggia come un
  // nome, ma non è un'esperienza: non restringe giorni e turni.
  const nomeEsperienza = (d = dati) => {
    const e = esperienzaScelta(d);
    if (e) return { esperienza: e.nome };
    return d.esperienza === MENU_AL_TAVOLO && !d.fuoriSala ? { esperienza: MENU_AL_TAVOLO } : {};
  };

  // Quante risposte non capite di fila prima di passare (`bot_tentativi`).
  const tentativiMassimi = Math.min(Math.max(num(cfg.bot_tentativi, 3), 2), 5);
  // «Me lo riscrivi?» con l'esempio adatto alla domanda. '' se la frase è vuota.
  const riscrivi = (passo, d = {}) => {
    // Alla prima domanda l'esempio segue le voci vere: con gli eventi spenti
    // il «2» sono le feste, non un evento (25 novembre 2026).
    const voci = passo === 'scelta' ? vociDellaScelta() : null;
    const esempio = voci ? `Per esempio ${voci.slice(0, 2).map(([k], i) => `«${i + 1}» ${k === 'tavolo' ? 'per un tavolo' : k === 'evento' ? 'per un evento' : 'per le feste'}`).join(', ')}.`
      : esempioPer(passo, d, adesso);
    return riempi(senzaRigheVuote(cfg.bot_t_riscrivi, { esempio }), { ...valori, esempio }).trim();
  };
  // Erano due, fisse: ora sono `tentativiMassimi` (tre di partenza), su
  // QUALSIASI domanda — non solo
  // sulla prima. Chi risponde a un'altra cosa («ma avete il parcheggio?»)
  // si sentiva ripetere la stessa domanda all'infinito: da lì in poi
  // insistere non serve, e il cliente se ne va senza che nessuno lo sappia.
  //
  // Prima di contare un errore si guarda fra le domande frequenti: se la
  // risposta ce l'abbiamo, quello non e' un fallimento — e' una domanda a cui
  // si risponde, e la conversazione resta dov'era.
  // ⚠️ UN CENNO NON È UN EQUIVOCO (23 dicembre 2026). «Ok», «👍», «grazie»,
  // «buona serata» scritti davanti a una domanda contavano come «non ho
  // capito»: al secondo il bot chiamava una persona del locale — per uno che
  // aveva scritto «ok». La domanda si ripete e il conto non si muove. Due
  // volte al massimo per domanda: poi torna il conto di sempre, sennò chi
  // risponde solo «ok» girerebbe in tondo senza che nessuno lo sappia.
  const soloUnCenno = (passo, d, daRipetere) => {
    if ((d.cenni || 0) >= 2 || !(nonChiedeNiente(testo) || eSoloDaccordo(testo))) return false;
    salvaStato(db, telefono, passo, { ...d, cenni: (d.cenni || 0) + 1 });
    risposte.push(daRipetere);
    return true;
  };
  const nonCapito = (passo, d, testoDaRipetere) => {
    const risposta = cercaFaq(db, testo);
    if (risposta) { risposte.push(riempi(risposta, valori)); return esito; }
    if (soloUnCenno(passo, d, testoDaRipetere)) return esito;
    const tentativi = (d.tentativi || 0) + 1;
    if (tentativi >= tentativiMassimi) {
      annotaNonCapita(db, testo);
      azzeraStato(db, telefono);
      esito.passaAUmano = true;
      return esito;
    }
    salvaStato(db, telefono, passo, { ...d, tentativi });
    // Ripetere le STESSE identiche parole e' quello che fa sentire il cliente
    // davanti a un muro. La seconda volta la domanda arriva con una frase di
    // ricucitura davanti, che dice anche come uscirne. Si puo' svuotare dalle
    // impostazioni per tornare alla sola domanda.
    // La guida va IN FONDO, non davanti: prima si legge cosa fare, poi la via
    // d'uscita. Messa in cima diceva «non mi sono spiegato» subito prima di
    // «non ho capito», cioe' due volte la stessa cosa.
    // Dal secondo sbaglio di fila non si ripete la stessa domanda: si chiede
    // di riscriverla, con un esempio. Svuotata la frase, torna la domanda.
    const corpo = (tentativi >= 2 && riscrivi(passo, d)) || testoDaRipetere;
    // ⚠️ La via d'uscita (RICOMINCIA, OPERATORE) dalla SECONDA volta («Le parole
    // del bot», 25 novembre 2026): alla prima basta richiedere, e il paragrafo
    // in fondo a ogni equivoco lo faceva sembrare un guasto. Con due soli
    // tentativi la seconda non c'è: allora già alla prima.
    const guida = tentativi >= Math.min(2, tentativiMassimi - 1) ? di('bot_t_ricominciamo') : '';
    risposte.push(guida ? `${corpo}\n\n${guida}` : corpo);
    return esito;
  };

  // Ogni passo superato azzera il conto: i due tentativi valgono per la
  // domanda in corso, non per tutta la conversazione.
  const avanzato = (d) => { const { tentativi, cenni, ...resto } = d; return resto; };
  // ⚠️ La conversazione è CHIUSA, e il bot l'ha appena detto («non ho prenotato
  // niente», «prenotazione cancellata», «non ho toccato niente»). Il messaggio
  // che viene dopo è quasi sempre «ok» o «grazie»: senza questo segno il bot
  // rispondeva ripresentandosi — «Buongiorno e benvenuto ✨ … Per quante
  // persone?» — a uno che aveva appena disdetto (23 dicembre 2026). Il segno
  // scade con la conversazione, come tutto lo stato.
  const chiudi = () => salvaStato(db, telefono, 'inizio', { appenaChiusa: true });

  // ---- La lista d'attesa, dentro la conversazione ----
  const listaAttiva = boolDi(cfg.bot_lista_attesa);
  const minutiAttesa = Math.max(num(cfg.bot_attesa_minuti, 30), 5);
  const quandoAttesa = (data, ora) => (ora ? `${dico('per', 'for')} ${dataItaliana(data)} ${dico('alle', 'at')} ${ora}` : `${dico('per', 'for')} ${dataItaliana(data)}`);
  // La proposta in coda a un «pieno»: una riga in più, o niente se la lista è spenta.
  const propostaAttesa = (data, ora) => (listaAttiva
    ? `\n\n${di('bot_t_attesa_proposta', { quando: quandoAttesa(data, ora), data: dataItaliana(data), ora: ora || '' })}`
    : '');
  // «Sì», ma anche «mettimi in lista» o «attesa»: la proposta usa quelle parole.
  const vuoleLaAttesa = () => interpretaSiNo(testo) === true || /\b(attesa|lista)\b/.test(t);
  function mettiInLista(d) {
    const r = mettiInAttesa(db, { telefono, nome: d.nome || '', cognome: d.cognome || '',
      persone: d.persone, data: d.data, ora: d.ora || '' }, adesso);
    esito.attesa = r.riga;
    risposte.push(di(r.gia ? 'bot_t_attesa_gia' : 'bot_t_attesa_segnata',
      { quando: quandoAttesa(d.data, d.ora), persone: d.persone, minuti: minutiAttesa }));
    azzeraStato(db, telefono);
    return esito;
  }
  // Il giorno è pieno e non c'è nessun altro turno da proporre: o la lista, o
  // il saluto di sempre. `ora` è quella chiesta, e in lista si aspetta quella.
  function tuttoPieno(d, ora) {
    risposte.push(di('bot_t_completo', { data: dataItaliana(d.data) }) + propostaAttesa(d.data, ora));
    if (!listaAttiva) { azzeraStato(db, telefono); return esito; }
    salvaStato(db, telefono, 'attesa_offerta', { ...avanzato(d), ora });
    return esito;
  }

  // --- La parola che zittisce il bot, sempre prima di tutto ---
  const parolaOperatore = normalizza(cfg.bot_parola_operatore);
  if (parolaOperatore && t.includes(parolaOperatore)) {
    zittisci(db, telefono, num(cfg.bot_silenzio_ore, 6), adesso);
    azzeraStato(db, telefono);
    // ⚠️ «qualcunoLegge», non «eOrarioAvvisi»: nel giorno di riposo alle 15:00
    // si è dentro la finestra oraria e la sala è vuota. Il cliente si sentiva
    // promettere una risposta imminente da nessuno.
    if (qualcunoLegge(db, cfg, adesso)) {
      risposte.push(di('bot_t_operatore'));
    } else {
      const fra = prossimaLettura(db, cfg, adesso);
      risposte.push(riempi(cfg.bot_t_operatore_chiuso,
        { ...valori, quando: fra.quando, apertura: fra.ora }));
    }
    esito.passaAUmano = true;
    return esito;
  }

  // --- «RICOMINCIA»: si riparte dalla presentazione ---
  // Chi si è incartato a metà prenotazione poteva solo continuare a sbagliare
  // o chiedere un operatore: ripartire da capo è spesso quello che vuole, e
  // non deve costare il disturbo di una persona.
  // ⚠️ DA CAPO vuol dire da capo (chiesto dal titolare, 20 ottobre 2026): la
  // presentazione e la prima domanda, come al primo messaggio — con più
  // locali «RO bistrot o REAR Restaurant?», con le esperienze l'elenco. Prima
  // si chiedevano subito le persone, e chi ricominciava proprio per passare
  // dal REAR al bistrot non aveva più la domanda per farlo. Il promemoria del
  // tavolo che ha già non c'entra: ha scritto RICOMINCIA, sta prenotando.
  // Risponde QUI, prima di tutto il resto: «annulla tutto» è un ricomincia, e
  // più sotto diventerebbe «vuoi cancellare la prenotazione?».
  // ⚠️ La frase va IN CIMA alla presentazione, che la domanda la fa lei. Fino
  // al 20 ottobre 2026 la domanda la faceva la frase («…per quante persone?»),
  // e chi l'aveva personalizzata se l'è tenuta così: il cliente riceveva DUE
  // domande, le persone e subito sotto «RO bistrot o REAR?» (visto dal
  // titolare, con uno screenshot, il giorno stesso). Della frase va solo
  // quello che sta prima della domanda (vedi «primaDellaDomanda»).
  if (/^(ricomincia|ricominciamo|da capo|riparti|annulla tutto)\b/i.test(t)) {
    azzeraStato(db, telefono);
    const testa = primaDellaDomanda(di('bot_t_ricominciato')) || riempi(PREDEFINITI.bot_t_ricominciato, valori);
    DA_CAPO.set(esito, testa);
    // Con gli eventi accesi la prima domanda è la scelta: da capo è da lì.
    return eventiAttivi || festeNellaScelta() ? chiediLaScelta(testa) : presentati({}, null, testa);
  }

  // --- «Non voglio più prenotare» (vedi «vuoleRinunciare») ---
  if (PASSI_DELLA_PRENOTAZIONE.has(stato.passo) && vuoleRinunciare(testo)) {
    chiudi();
    risposte.push(di('bot_t_rinuncia'));
    return esito;
  }

  // --- «Voglio cambiare il menu» (vedi «vuoleCambiareEsperienza») ---
  // Solo dove un'esperienza c'è da scegliere o è stata scelta: dal bistrot,
  // che non ne ha, la frase non porta all'elenco del REAR.
  if (conEsperienze && PASSI_DELLA_PRENOTAZIONE.has(stato.passo) && (dati.esperienza || stato.passo === 'esperienza')
    && vuoleCambiareEsperienza(testo)) {
    return sceltaDaCapo(dati.persone ? { persone: dati.persone } : {});
  }

  // --- Tetto di risposte ---
  // Si conta qui ogni messaggio; quello che fa avanzare la prenotazione viene
  // restituito dopo, in `elaboraMessaggio` (vedi lì il perché).
  const quante = contaRisposta(db, telefono, adesso);
  const tetto = tettoRisposte(cfg);
  if (quante > tetto) {
    if (quante === tetto + 1) {
      risposte.push(di('bot_t_troppe'));
      esito.passaAUmano = true;
    }
    return esito;   // oltre, silenzio totale: insistere peggiora
  }

  // --- ANNULLA, in qualunque momento ---
  // --- «SPOSTA»: cambiare giorno o ora senza disdire ---
  //
  // ⚠️ La regola che decide tutto: si cerca PRIMA il posto nuovo, si fa
  // confermare, e solo alla fine si sposta. Liberando prima il vecchio, un
  // cliente che scopre il turno pieno resterebbe senza niente — e per colpa
  // nostra. Se il posto non c'è, la prenotazione vecchia non viene sfiorata.
  //
  // «CAMBIA» da solo è una delle due parole che il bot mette in bocca al
  // cliente: se lui la scrive e il bot non la capisce, è il bot ad avergli
  // fatto sbagliare. Vale però SOLO da sola: «cambia il numero di persone»
  // non è uno spostamento di giorno, e deve continuare ad arrivare a una
  // persona invece di finire nella tendina delle date.
  const soloCambia = SOLO_CAMBIA.test(t);
  const chiedeSposta = CHIEDE_DI_SPOSTARE.test(t);
  // E vale solo se c'è davvero qualcosa da cambiare: senza una prenotazione in
  // archivio «cambia» è quasi sempre una parola detta mentre si prenota
  // («cambia, siamo in quattro»), e non deve buttare all'aria il percorso.
  // Da qui in poi lo spostamento vero: vale su UNA prenotazione, quella scelta.
  const avviaSposta = (p) => {
    // ⚠️ Un altro locale (il bistrot) ha un giorno solo: non si sposta. Lo si
    // dice, invece di proporre i giorni del locale di sempre.
    if (p.fuori_sala) {
      risposte.push(di('bot_t_altro_locale_sposta', { scelto: p.locale_scelto, data: dataItaliana(p.data) }));
      azzeraStato(db, telefono);
      return esito;
    }
    // Chi sposta ha già un tavolo: l'anticipo minimo non lo riguarda, e la sua
    // riga non deve contare contro di lui nel cercare il posto nuovo.
    const opzioni = { escludiId: p.id, senzaPreavviso: true, ...perEsperienza({ esperienza: p.esperienza }) };
    const giorni = giorniDisponibili(db, cfg, p.persone, adesso, 5, opzioni);
    if (!giorni.length) {
      return nessunPosto({ esperienza: p.esperienza }, p.persone,
        dico(`\n\n⚠️ La tua prenotazione di ${dataItaliana(p.data)} alle ${p.ora} resta com'era: non ho toccato niente.`,
            `\n\n⚠️ Your booking for ${dataItaliana(p.data)} at ${p.ora} stays as it was: I haven't changed anything.`));
    }
    salvaStato(db, telefono, 'sposta_giorno', { id: p.id, persone: p.persone, giorni, ...(p.esperienza ? { esperienza: p.esperienza } : {}) });
    risposte.push(`${di('bot_t_sposta_quale', {
      data: dataItaliana(p.data), ora: oraColTurno(cfg, p.data, p.ora), persone: p.persone,
    })}\n${elencoGiorni(giorni)}`);
    return esito;
  };

  if ((chiedeSposta || (soloCambia && prenotazioneFutura(db, telefono, adesso, contesto.numero)))
      && !String(stato.passo).startsWith('sposta_')) {
    const tutte = prenotazioniFuture(db, telefono, adesso, 5, contesto.numero);
    if (!tutte.length) {
      risposte.push(di('bot_t_annulla_niente'));
      azzeraStato(db, telefono);
      return esito;
    }
    // ⚠️ Con più tavoli prenotati NON si sceglie per lui il primo: spostargli
    // la serata sbagliata senza nemmeno dirglielo è peggio che chiedere.
    if (tutte.length > 1) {
      salvaStato(db, telefono, 'sposta_scegli', { candidati: tutte.map((r) => r.id) });
      risposte.push(conElenco(di('bot_t_quale_sposta'), tutte));
      return esito;
    }
    return avviaSposta(tutte[0]);
  }

  // La risposta alla nota «ho segnato le 21:30. Se preferisci un altro
  // orario, scrivimelo»: un orario, un turno col suo numero o un «no» secco
  // tornano alla scelta dell'orario, invece di finire nel nome; un «ok» alla
  // domanda del nome la fa solo ripetere. Il segno si toglie comunque, al
  // primo messaggio: tre passi dopo, «20:30» è quello che è lì.
  let cambiaOra = false;
  if (dati.notaOra) {
    const passoOra = dati.notaOra;
    delete dati.notaOra;
    salvaStato(db, telefono, stato.passo, dati);
    const t = normalizza(testo);
    const unTurno = ordinaleDi(testo) && (/\bturno\b|[°º]/.test(t) || /^(il |la )?(prim|second|terz|quart)[oa]$/.test(t));
    if (oraScritta(testo) || unTurno) {
      stato.passo = passoOra;
      cambiaOra = true;
    } else if (interpretaSiNo(testo) === false) {
      return proponiOrari(passoOra, dati, dati.data, dati.turni || [], dati.servizio);
    } else if (stato.passo === 'nome' && eSoloDaccordo(testo)) {
      risposte.push(di('bot_t_nome'));
      return esito;
    }
  }

  if (stato.passo === 'sposta_scegli') {
    const scelta = sceltaFraCandidati(dati.candidati, t, db);
    if (scelta.errore) { risposte.push(scelta.errore); return esito; }
    if (!scelta.riga) { azzeraStato(db, telefono); risposte.push(FRASE_NON_PIU_ATTIVA); return esito; }
    return avviaSposta(scelta.riga);
  }

  if (stato.passo === 'sposta_giorno') {
    const iso = interpretaData(testo, adesso, { storti: true });
    if (!iso) {
      const buoni = giorniAncoraBuoni(dati.giorni, adesso);
      return nonCapito('sposta_giorno', dati, `${di('bot_t_giorno_no')}\n${elencoGiorni(
        buoni.length ? buoni : giorniDisponibili(db, cfg, dati.persone || 2, adesso))}`);
    }
    const opzioni = { escludiId: dati.id, senzaPreavviso: true, ...perEsperienza() };
    const turni = turniDisponibili(db, cfg, iso, dati.persone, adesso, opzioni);
    if (!turni.length) {
      const alternativi = giorniDisponibili(db, cfg, dati.persone, adesso, 5, opzioni);
      risposte.push(`${di(eChiuso(db, iso) || !turniDelGiorno(cfg, iso).length ? 'bot_t_chiuso' : 'bot_t_completo', { data: dataItaliana(iso) })}\n${elencoGiorni(alternativi)}`);
      salvaStato(db, telefono, 'sposta_giorno', { ...avanzato(dati), giorni: alternativi });
      return esito;
    }
    return chiediServizio(PASSI_SPOSTA, dati, iso, turni, servizioDetto(testo));
  }

  if (stato.passo === 'sposta_servizio') {
    const chiesto = servizioDetto(testo);
    if (chiesto) return proponiOrari('sposta_ora', dati, dati.data, dati.turni || [], chiesto);
    if (!oraScelta(dati)) {
      return nonCapito('sposta_servizio', dati, di('bot_t_servizio_no', { data: dataItaliana(dati.data) }));
    }
    stato.passo = 'sposta_ora';
  }

  if (stato.passo === 'sposta_ora') {
    const ora = oraScelta(dati);
    if (!ora) {
      const no = oraNonProposta(db, cfg, dati, testo);
      if (no) return rispondiOraNo(no, 'sposta_ora', dati, { escludiId: dati.id, senzaPreavviso: true });
      const chiesto = servizioDetto(testo);
      if (chiesto) return proponiOrari('sposta_ora', dati, dati.data, dati.turni || [], chiesto);
      const nonTrovata = oraSenzaTurno('sposta_ora', dati);
      if (nonTrovata) return nonTrovata;
      return nonCapito('sposta_ora', dati, `${di('bot_t_ora_no')}\n${elencoTurni(turniDaMostrare(dati), cfg, dati.data)}`);
    }
    return conLaNotaDellOra(ora, 'sposta_ora', () => chiediConfermaSposta(avanzato(dati), ora));
  }

  if (stato.passo === 'sposta_conferma') {
    const scelta = interpretaSiNo(testo);
    if (scelta === null) {
      return nonCapito('sposta_conferma', dati, dico('Non ho capito: scrivi SÌ per spostarla o NO per lasciarla dov\'è.', 'I didn\'t understand: write YES to move it or NO to leave it where it is.'));
    }
    const p = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(dati.id);
    if (scelta === false) {
      // ⚠️ NON «bot_t_rinuncia»: qui il cliente ha detto NO a uno SPOSTAMENTO,
      // e la sua prenotazione è viva. Con la frase della rinuncia si sentiva
      // dire che non c'era più niente — e a quel punto non si presenta.
      risposte.push(di('bot_t_lasciato'));
      chiudi();
      return esito;
    }
    if (!p || !STATI_TOCCABILI.includes(p.stato)) {
      risposte.push(di('bot_t_annulla_niente'));
      azzeraStato(db, telefono);
      return esito;
    }
    // Ultimo controllo prima di toccare la riga: fra la proposta e il «sì»
    // qualcun altro può aver preso quel posto.
    const posto = postoPer(db, cfg, dati.data, dati.ora, p.persone, { escludiId: p.id, preferito: p.tavolo });
    if (!posto.ok) {
      risposte.push(di('bot_t_sposta_pieno', {
        data: dataItaliana(dati.data), ora: dati.ora,
        vecchiaData: dataItaliana(p.data), vecchiaOra: p.ora,
      }));
      azzeraStato(db, telefono);
      return esito;
    }
    // ⚠️ Il tavolo assegnato dalla sala vale per QUELLA serata: portato su un
    // altro giorno, il numero lì appartiene a qualcun altro, e la sera si
    // trovano due gruppi allo stesso tavolo. Con i tavoli elencati il bot sa
    // se all'ora nuova quel tavolo è ancora libero: allora resta, sennò si
    // azzera. Un numero NUOVO non lo sceglie lui — lo assegna la sala, e
    // l'avviso «da assegnare» lo ricorda. Senza tavoli si azzera, come sempre.
    db.prepare('UPDATE prenotazioni SET data = ?, ora = ?, tavolo = ? WHERE id = ?')
      .run(dati.data, dati.ora, usaTavoli(db) ? tavoloCheResta(db, cfg, dati.data, dati.ora, p.tavolo, p.id) : '', p.id);
    // Spostandosi può essere finito proprio sul giorno per cui era in lista.
    esceDallaLista(db, p.telefono, dati.data, p.id);
    // `prima` serve a chi legge l'avviso in sala: «spostata» senza sapere DA
    // dove non dice niente a chi ha il foglio del servizio in mano.
    esito.spostata = {
      prima: { data: p.data, ora: p.ora, tavolo: p.tavolo || '' },
      dopo: db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(p.id),
    };
    risposte.push(di('bot_t_spostata', {
      data: dataItaliana(dati.data), ora: oraColTurno(cfg, dati.data, dati.ora), persone: p.persone,
    }));
    azzeraStato(db, telefono);
    return esito;
  }

  // --- «Arriviamo in ritardo» (vedi «diceCheTarda») ---
  // Solo fuori da una conversazione, e solo per il tavolo di OGGI: «sabato
  // faremo tardi» scritto il mercoledì non è un avviso per la sala di stasera.
  if (stato.passo === 'inizio' && diceCheTarda(testo)) {
    const oggi = comeData(adesso);
    const sua = prenotazioniFuture(db, telefono, adesso, 5, contesto.numero).find((p) => p.data === oggi);
    if (sua) {
      const ora = `${String(adesso.getHours()).padStart(2, '0')}:${String(adesso.getMinutes()).padStart(2, '0')}`;
      const riga = `⏰ alle ${ora}: «${String(testo).replace(/\s+/g, ' ').trim().slice(0, 140)}»`;
      // In coda alla nota, mai al suo posto: lì può esserci un'allergia.
      db.prepare('UPDATE prenotazioni SET note = ? WHERE id = ?').run([sua.note, riga].filter((x) => String(x || '').trim()).join(' · '), sua.id);
      esito.ritardo = { prenotazione: db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(sua.id), detto: String(testo).replace(/\s+/g, ' ').trim().slice(0, 140) };
      salvaStato(db, telefono, 'inizio', { tentativi: 0 });
      risposte.push(di('bot_t_ritardo', { data: dataItaliana(sua.data), ora: sua.ora, persone: sua.persone,
        nome: sua.nome || '', scelto: sua.locale_scelto || '' }));
      return esito;
    }
  }

  const chiediConfermaAnnullo = (p) => {
    salvaStato(db, telefono, 'annulla_conferma', { id: p.id });
    // Dall'altro locale: dove, e fino a che ora (vedi `bot_t_gia_altro_locale`).
    risposte.push(p.fuori_sala ? di('bot_t_annulla_altro_locale', {
      scelto: p.locale_scelto, data: dataItaliana(p.data), ora: oraDellaPrenotazione(cfg, p), persone: p.persone,
    }) : di('bot_t_annulla_quale', {
      data: dataItaliana(p.data), ora: p.ora, persone: p.persone,
    }));
    return esito;
  };

  // «Non riusciamo più a venire»: solo per chi un tavolo ce l'ha (sennò è una
  // frase qualunque, e va per la sua strada), e solo fuori da una conversazione:
  // «non possiamo venire sabato, facciamo domenica» mentre si prenota è una
  // correzione del giorno, non la disdetta di un altro tavolo.
  const disdice = CHIEDE_DI_DISDIRE.test(t)
    || (stato.passo === 'inizio' && NON_VIENE_PIU.test(t) && prenotazioniFuture(db, telefono, adesso, 5, contesto.numero).length > 0);
  if (disdice && stato.passo !== 'annulla_conferma' && stato.passo !== 'annulla_scegli') {
    const tutte = prenotazioniFuture(db, telefono, adesso, 5, contesto.numero);
    if (!tutte.length) {
      // Niente da disdire, ma in lista d'attesa sì: è quella che vuole lasciare.
      if (toglieDaTutteLeAttese(db, telefono)) {
        risposte.push(di('bot_t_attesa_tolta'));
        azzeraStato(db, telefono);
        return esito;
      }
      risposte.push(di('bot_t_annulla_niente'));
      azzeraStato(db, telefono);
      return esito;
    }
    // ⚠️ Qui l'errore costa più che altrove: annullare per lui la prima e non
    // dirglielo vuol dire che il cliente crede di aver disdetto la serata
    // sbagliata, e la sala tiene un tavolo per uno che non viene.
    if (tutte.length > 1) {
      salvaStato(db, telefono, 'annulla_scegli', { candidati: tutte.map((r) => r.id) });
      risposte.push(conElenco(di('bot_t_quale_annulla'), tutte));
      return esito;
    }
    return chiediConfermaAnnullo(tutte[0]);
  }

  if (stato.passo === 'annulla_scegli') {
    const scelta = sceltaFraCandidati(dati.candidati, t, db);
    if (scelta.errore) { risposte.push(scelta.errore); return esito; }
    if (!scelta.riga) { azzeraStato(db, telefono); risposte.push(FRASE_NON_PIU_ATTIVA); return esito; }
    return chiediConfermaAnnullo(scelta.riga);
  }

  if (stato.passo === 'annulla_conferma') {
    const scelta = interpretaSiNo(testo);
    if (scelta === true) {
      db.prepare("UPDATE prenotazioni SET stato = 'annullata', annullata_at = datetime('now','localtime') WHERE id = ?").run(dati.id);
      esito.annullata = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(dati.id);
      risposte.push(di('bot_t_annullata'));
      chiudi();
      return esito;
    }
    if (scelta === false) {
      // ⚠️ Il caso peggiore di tutti, visto in prova: il cliente chiede di
      // annullare, ci ripensa e scrive NO — e si sentiva rispondere «la
      // prenotazione è stata cancellata». Il tavolo era ancora suo, ma lui
      // non lo sapeva più: non si presenta, e la sala tiene un tavolo vuoto
      // in una sera piena.
      risposte.push(di('bot_t_lasciato'));
      chiudi();
      return esito;
    }
    return nonCapito('annulla_conferma', dati, dico('Non ho capito: scrivi SÌ per annullare o NO per lasciare tutto com\'è.', 'I didn\'t understand: write YES to cancel or NO to leave everything as it is.'));
  }

  // --- Gli eventi (vedi «Gli eventi») ---
  // La domanda secca a chi ricomincia (con la sua frase in cima), il benvenuto
  // a chi arriva, «che bello rivederti» a chi è già stato qui.
  function chiediLaScelta(testa = '') {
    salvaStato(db, telefono, 'scelta', {});
    // La domanda secca anche a chi ha appena parlato col bot (vedi «giaInConversazione»).
    const frase = testa || giaInConversazione ? 'bot_t_scelta' : (giaVisto ? 'bot_t_scelta_bentornato' : 'bot_t_scelta_benvenuto');
    risposte.push([testa, testoDellaScelta(frase)].filter(Boolean).join('\n\n'));
    return esito;
  }
  // ---- Le feste nella prima domanda (dal titolare, 25 novembre 2026) ----
  // «Dividere le festività già dal primo messaggio, come terza opzione»: finché
  // c'è un'esperienza delle feste che si può ancora prenotare, la prima
  // domanda ha una voce per le feste. Con gli eventi spenti la domanda nasce
  // apposta (tavolo o feste), e sparisce da sola dopo l'ultima festa. Solo con
  // le esperienze di tutti i giorni e un locale solo: sennò la voce «tavolo»
  // non avrebbe niente da proporre di diverso.
  function festeNellaScelta() {
    // Con la card «Festività» accesa la voce c'è sempre: porta al collegamento.
    if (festeLink) return true;
    return conEsperienze && !conLocali && esperienze.some(diTuttiIGiorni) && festeInArrivo().length > 0;
  }
  function vociDellaScelta() {
    const voci = [['tavolo', di('bot_t_scelta_tavolo').trim() || PREDEFINITI.bot_t_scelta_tavolo]];
    if (eventiAttivi) voci.push(['evento', di('bot_t_scelta_evento').trim() || PREDEFINITI.bot_t_scelta_evento]);
    if (festeNellaScelta()) voci.push(['feste', di('bot_t_scelta_feste').trim() || PREDEFINITI.bot_t_scelta_feste]);
    return voci;
  }
  function testoDellaScelta(chiave) {
    const voci = vociDellaScelta();
    const opzioni = voci.map(([, nome], i) => `${i + 1}. ${nome}`).join('\n');
    const numeri = numeriDetti(daUnoA(voci.length));
    const scritta = String(cfg[chiave] || '');
    if (scritta.includes('{opzioni}')) return di(chiave, { opzioni, numeri }).trim();
    // ⚠️ Una frase riscritta PRIMA del 25 novembre, con le due voci a mano: con
    // gli eventi accesi vale ancora, e la voce delle feste si aggiunge sotto la
    // seconda; con gli eventi spenti parlerebbe di eventi, e vale quella nuova.
    if (eventiAttivi && scritta.trim()) {
      let t = di(chiave).trim();
      if (voci.some(([k]) => k === 'feste')) {
        t = t.replace(/^(\s*2[.)][^\n]*)$/m, `$1\n3. ${voci[voci.length - 1][1]}`).replace(/Scrivi 1 o 2/, `Scrivi ${numeri}`);
      }
      return t;
    }
    return riempi(PREDEFINITI[chiave], { ...valori, opzioni, numeri }).trim();
  }
  function proponiLeFeste() {
    const feste = festeInArrivo();
    if (!feste.length) return presentati({}, true);
    if (feste.length === 1) return presaLEsperienza(feste[0].e, {});
    const valide = feste.map((x) => x.e);
    salvaStato(db, telefono, 'esperienza', { scelte: valide.map((e) => e.nome) });
    risposte.push(diConElenco('bot_t_feste_elenco', conScopri(elencoEsperienze(valide, { giorni: feste.map((x) => giorniCorti(x.giorni)) })),
      { numeri: numeriDetti(daUnoA(valide.length)) }));
    return esito;
  }
  // «👉 Scopri di più: …» sotto i menu delle feste, con la card «Festività»
  // accesa e un collegamento vero; sennò niente.
  function scopriDiPiu() {
    if (!festeLink) return '';
    return di('bot_t_feste_scopri', { link: linkDiMenu(cfg.bot_feste_link) }).trim();
  }
  function conScopri(elenco) { return [elenco, scopriDiPiu()].filter(Boolean).join('\n\n'); }
  // La voce delle feste: col collegamento, se la card «Festività» è accesa;
  // sennò l'elenco dei menu delle feste, come prima.
  function rispostaFeste() {
    if (!festeLink) return proponiLeFeste();
    const link = linkDiMenu(cfg.bot_feste_link);
    // Chiusa come dopo gli eventi, ma ancora in conversazione: il giorno
    // scritto subito dopo non si sente ripresentare il bot.
    salvaStato(db, telefono, 'inizio', { dopoEventi: quandoLeggibile(adesso) });
    const scritta = String(cfg.bot_t_feste_link || '');
    const frase = di('bot_t_feste_link', { link }).trim();
    risposte.push(scritta.includes('{link}') ? frase : [frase, `👉 ${link}`].filter(Boolean).join('\n\n'));
    esito.feste = true;
    return esito;
  }
  // Il testo lo scrive il locale, il collegamento lo mette il programma: se
  // nella frase {link} non c'è più, va in fondo (come per l'elenco).
  function rispostaEventi() {
    const link = linkDiMenu(cfg.bot_eventi_link);
    annotaEvento(db, telefono, adesso);
    // Chiusa, ma con l'ora: chi riscrive fra poco è già in conversazione.
    salvaStato(db, telefono, 'inizio', { dopoEventi: quandoLeggibile(adesso) });
    const scritta = String(cfg.bot_t_eventi || '');
    const frase = di('bot_t_eventi', { link }).trim();
    risposte.push(scritta.includes('{link}') ? frase : [frase, `👉 ${link}`].filter(Boolean).join('\n\n'));
    esito.evento = true;
    return esito;
  }
  // Nominati al primo messaggio, o alla scelta: il collegamento, subito. Prima
  // delle domande frequenti — l'interruttore è una scelta esplicita del locale.
  if (eventiAttivi && (stato.passo === 'inizio' || stato.passo === 'scelta') && parlaDiEventi(cfg, testo)) {
    return rispostaEventi();
  }
  // Le feste nominate senza parlare di prenotare («cosa fate a Natale?»): il
  // collegamento. «Vorrei prenotare per Natale», «siamo in 4 il 25»: si
  // prenota, come sempre.
  if (festeLink && (stato.passo === 'inizio' || stato.passo === 'scelta') && parlaDiFeste(cfg, testo)
    && !/(prenot|tavolo|posto|posti|coperti|disponibil|riserv)/.test(t) && personeDette(testo) === null && !giornoDettoInsieme(testo)) {
    return rispostaFeste();
  }
  if (stato.passo === 'scelta') {
    // Spenti nel frattempo: si riparte come se fosse il primo messaggio.
    if (!eventiAttivi && !festeNellaScelta()) {
      azzeraStato(db, telefono);
      return rispondiAlMessaggio(db, telefono, testo, adesso, contesto);
    }
    const secca = t.replace(/[^a-z0-9]+/g, ' ').trim();
    const voci = vociDellaScelta();
    const conFeste = voci.some(([k]) => k === 'feste');
    const numero = /^(1|uno|una|la prima|il primo|prima|primo|numero 1|n 1)$/.test(secca) ? 1
      : /^(2|due|la seconda|il secondo|seconda|secondo|numero 2|n 2)$/.test(secca) ? 2
        : /^(3|tre|la terza|il terzo|terza|terzo|numero 3|n 3)$/.test(secca) ? 3 : 0;
    const quale = numero ? (voci[numero - 1] || [])[0] : null;
    if (quale === 'tavolo') return presentati(conFeste ? { senzaFeste: true } : {}, true);
    if (quale === 'evento') return rispostaEventi();
    if (quale === 'feste') return rispostaFeste();
    // Il nome di un'esperienza («vigilia», «business lunch»): quella, senza
    // passare da un altro elenco.
    if (conFeste) {
      const nominate = esperienzeNominate(testo, esperienze);
      if (nominate.length === 1) return presaLEsperienza(esperienze[nominate[0]], { senzaFeste: true });
    }
    // «Le feste», «Natale», «il cenone di Capodanno»: la voce delle feste. Non
    // «festa»: «una festa di compleanno» è un evento, o un tavolo.
    if (conFeste && /(feste|festivit|natal|capodann|vigilia|cenone|silvestro|santo stefano|pasqu)/.test(secca)) return rispostaFeste();
    // Un saluto non è una risposta e non è un equivoco: la domanda, di nuovo.
    if (eSaluto(testo) || eSalutoStorto(testo)) {
      risposte.push(testoDellaScelta('bot_t_scelta'));
      return esito;
    }
    // Qualcosa che parla già di prenotare («prenotare», «un tavolo per 4
    // sabato», «siamo in 6»): avanti come dal primo messaggio — che tiene le
    // persone e il giorno già detti — senza ripresentarsi e senza richiedere.
    if (/(prenot|tavolo|posto|posti|coperti|disponibil|riserv)/.test(t) || personeDette(testo) !== null
      || giornoDettoInsieme(testo) || servizioDetto(testo)) {
      azzeraStato(db, telefono);
      return rispondiAlMessaggio(db, telefono, testo, adesso, { ...contesto, sceltoIlTavolo: true });
    }
    // Il resto (il menu, gli orari, una domanda frequente) lo guardano i rami
    // qui sotto; quello che non capisce nessuno torna alla scelta, più giù.
  }

  // --- Una risposta pronta alle domande frequenti, se siamo a inizio conversazione ---
  // A metà prenotazione NON si guarda la FAQ: «due» dopo la domanda sulle
  // persone è un numero, non una richiesta di informazioni.
  if (stato.passo === 'inizio') {
    const faq = cercaFaq(db, testo);
    if (faq) {
      risposte.push(riempi(faq, valori));
      return esito;
    }
  }

  // Manda UN menu: col file va in `esito.allegati` (il server lo manda PRIMA
  // dei testi, con la frase come didascalia), col link va nel testo. Sotto,
  // `chiusura`: la domanda da riprendere. Lo usano l'intercetto del menu e
  // il ramo dell'esperienza («vuoi vedere il menu?»).
  // Manda UN menu: `m` è { quale, link, file, frase, esperienza } (vedi
  // `menuDellEsperienza`), oppure il nome di uno dei due della scheda Menu.
  function mandaMenu(m, chiusura) {
    if (typeof m === 'string') {
      const a = menuAttivi(cfg)[m] || {};
      m = { quale: m, link: a.link || '', file: a.file || '', frase: m === 'degustazione' ? 'bot_t_menu_degustazione' : 'bot_t_menu' };
    }
    const extra = { esperienza: m.esperienza || '' };
    const pezzi = [];
    // Col file va in `esito.allegati` (il server lo manda PRIMA dei testi,
    // con la frase come didascalia), col link va nel testo.
    if (m.file) {
      (esito.allegati = esito.allegati || []).push({
        quale: m.quale, file: m.file,
        // Il nome con cui arriva sul telefono del cliente (vedi `nomeDelFileMenu`).
        nome: nomeDelFileMenu(m),
        didascalia: riempi(senzaLaRigaDelLink(cfg[m.frase]), { ...valori, ...extra }),
        // Il collegamento, se c'è: è il ripiego del server quando il file non parte.
        link: m.link || '',
      });
    } else {
      pezzi.push(di(m.frase, { ...extra, link: m.link }));
    }
    const testoMenu = [...pezzi, chiusura].filter(Boolean).join('\n\n');
    if (testoMenu) risposte.push(testoMenu);
    annotaMenu(db, telefono, adesso, stato.passo, m.quale);
  }

  // --- Il menu, in qualunque momento della prenotazione ---
  // Deciso dal titolare: chi lo chiede a metà strada lo riceve, e la
  // prenotazione riprende da dove era — lo stato non si tocca, si ridice solo
  // la domanda. Alla domanda sulle persone vale solo se non ha scritto un
  // numero («menu per 4» è una prenotazione per 4), e una domanda frequente
  // del locale sul menu viene prima.
  {
    const attivi = menuAttivi(cfg);
    const cosa = domandaDopoIlMenu(stato.passo);
    // Dopo il menu si riprende da dove si era; a inizio, con le esperienze,
    // «da dove si era» è la domanda sull'esperienza.
    const dopo = () => {
      if (cosa) return di('bot_t_menu_riprendi', { cosa });
      if (conLocali && stato.passo === 'inizio') {
        salvaStato(db, telefono, 'locale', {});
        return diLocali('bot_t_locali');
      }
      if (conEsperienze && stato.passo === 'inizio') {
        const elenco = elencoDiSempre('bot_t_esperienze');
        salvaStato(db, telefono, 'esperienza', sceltePer(elenco));
        return elenco.testo;
      }
      return di('bot_t_menu_prenota');
    };
    // Manda UN menu: uno dei due della scheda Menu ('menu', 'degustazione')
    // o quello di un'esperienza (vedi `menuDellEsperienza`).
    const manda = (m) => mandaMenu(m, dopo());
    // Da quello che si ricorda (`rimandaMenu`) al menu da mandare.
    const menuDaQuale = (q) => (String(q).startsWith('esperienza:')
      ? menuDellEsperienza(cfg, esperienzaDi(cfg, String(q).slice('esperienza:'.length)))
      : (attivi[q] ? q : null));
    const quale = qualeMenu(testo);
    // Con le esperienze, quelle che un menu ce l'hanno.
    const conMenuE = conEsperienze ? esperienze.filter((e) => menuDellEsperienza(cfg, e)) : [];
    // Cosa mandare: un menu, { senza: esperienza } se quella un menu non ce
    // l'ha, oppure null per chiedere quale.
    // ⚠️ Con le esperienze il menu è QUELLO DELL'ESPERIENZA (16 ottobre 2026):
    // quella nominata («menu alla carta»), sennò quella già scelta; e se non
    // ne ha uno si dice, non se ne manda un altro. Era il guasto: dopo
    // «business lunch», MENU mandava la carta. Prima della scelta, fra quelle
    // che un menu ce l'hanno: una sola va dritta, di più si chiede quale.
    const scelto = () => {
      if (conEsperienze) {
        const i = esperienzaNominata(testo, esperienze);
        if (i !== null) return menuDellEsperienza(cfg, esperienze[i]) || { senza: esperienze[i] };
        if (quale === 'degustazione' && attivi.degustazione) return 'degustazione';
        const e = esperienzaDi(cfg, dati.esperienza);
        if (e) return menuDellEsperienza(cfg, e) || { senza: e };
        if (conMenuE.length === 1) return menuDellEsperienza(cfg, conMenuE[0]);
        if (conMenuE.length > 1) return null;
        // Nessuna esperienza ha un menu: vale la scheda Menu, come prima.
      } else {
        // Un'esperienza sola: il suo menu, se ce l'ha, a chi scrive «menu».
        const m = menuDellEsperienza(cfg, esperienzaScelta());
        if (m && quale === 'menu') return m;
      }
      if (quale === 'degustazione') return attivi.degustazione ? 'degustazione' : 'menu';
      if (attivi.menu && attivi.degustazione) return null;
      return attivi.menu ? 'menu' : 'degustazione';
    };
    const mandaOChiedi = (q) => {
      const chiave = typeof q === 'string' ? q : q.quale;
      // Già ricevuto oggi: si chiede prima di rimandarlo, e si ricorda la domanda.
      if (menuGiaMandatoOggi(db, telefono, adesso, chiave)) {
        salvaStato(db, telefono, stato.passo, { ...dati, rimandaMenu: chiave });
        risposte.push(di('bot_t_menu_rimando'));
        return esito;
      }
      manda(q);
      return esito;
    };
    // La risposta a «quale vuoi vedere?». Il segno si toglie comunque.
    if (cosa !== undefined && dati.sceltaMenu) {
      const fra = Array.isArray(dati.sceltaMenu) ? dati.sceltaMenu.map((n) => esperienzaDi(cfg, n)).filter(Boolean) : null;
      delete dati.sceltaMenu;
      salvaStato(db, telefono, stato.passo, dati);
      if (fra) {
        // Con le esperienze: il numero o il nome di uno dell'elenco.
        const i = interpretaEsperienza(testo, fra);
        const m = i !== null ? menuDellEsperienza(cfg, fra[i]) : null;
        if (m) return mandaOChiedi(m);
      } else {
        if (quale === 'degustazione' && attivi.degustazione) return mandaOChiedi('degustazione');
        if (quale === 'menu' && attivi.menu) return mandaOChiedi('menu');
      }
    }
    // La risposta a «vuoi che te lo rimandi?». Il segno si toglie comunque:
    // se ha scritto un'altra cosa, quella cosa si legge normalmente.
    if (cosa !== undefined && dati.rimandaMenu) {
      const rimandaMenu = dati.rimandaMenu;
      // ⚠️ Si toglie dall'oggetto in mano, non solo dall'archivio: i passi qui
      // sotto risalvano `dati` com'è, e il segno sarebbe tornato — e un «sì»
      // al riepilogo, tre messaggi dopo, avrebbe rimandato il menu invece di
      // confermare il tavolo. Visto rompendo una prova.
      delete dati.rimandaMenu;
      salvaStato(db, telefono, stato.passo, dati);
      const si = interpretaSiNo(testo);
      const daRimandare = menuDaQuale(rimandaMenu);
      if (si === true && daRimandare) { manda(daRimandare); return esito; }
      if (si === false) { risposte.push(`${dico('Va bene', 'All right')} 👍\n\n${dopo()}`); return esito; }
    }
    if (cosa !== undefined && quale && !(stato.passo === 'persone' && personeDette(testo) !== null)
        && !(stato.passo === 'esperienza' && interpretaEsperienza(testo, esperienze) !== null)
        && !(stato.passo === 'locale' && interpretaLocale(testo, localiProposti) !== null)) {
      const faq = stato.passo === 'persone' ? cercaFaq(db, testo) : null;
      if (faq) { risposte.push(riempi(faq, valori)); return esito; }
      // ⚠️ Chi ha scelto un altro locale (il bistrot) non riceve il menu del
      // locale di sempre: lo si dice, come per un'esperienza senza menu.
      if (dati.fuoriSala) {
        risposte.push(`${di('bot_t_esperienza_senza_menu', { esperienza: dati.localeScelto || '' })}\n\n${dopo()}`);
        return esito;
      }
      const q = scelto();
      // L'esperienza un menu non ce l'ha: lo si dice, non se ne manda un altro.
      if (q && q.senza) {
        risposte.push(`${di('bot_t_esperienza_senza_menu', { esperienza: q.senza.nome })}\n\n${dopo()}`);
        return esito;
      }
      // Nessun menu da mandare: lo si dice, invece di far finta di non capire.
      if (q !== null && typeof q === 'string' && !attivi[q]) {
        risposte.push(`${di('bot_t_menu_nessuno')}\n\n${dopo()}`);
        return esito;
      }
      if (!q) {
        // Più di un menu e «menu» generico: quale? Con le esperienze l'elenco
        // è quello delle esperienze che un menu ce l'hanno.
        if (conMenuE.length > 1 && !esperienzaDi(cfg, dati.esperienza)) {
          salvaStato(db, telefono, stato.passo, { ...dati, sceltaMenu: conMenuE.map((e) => e.nome) });
          risposte.push(di('bot_t_menu_quale_esperienze', { menu: elencoEsperienze(conMenuE) }));
          return esito;
        }
        salvaStato(db, telefono, stato.passo, { ...dati, sceltaMenu: true });
        risposte.push(di('bot_t_menu_quale'));
        return esito;
      }
      return mandaOChiedi(q);
    }
  }

  // --- Gli orari, in qualunque momento ---
  // «Che orari fate?» ha la risposta nelle impostazioni (le fasce): si dice
  // e si riprende da dove si era, come per il menu. A inizio, con le
  // esperienze, sotto arriva la domanda sull'esperienza.
  if (valori.orari && DOMANDA_DOPO_IL_MENU[stato.passo] !== undefined && chiedeGliOrari(testo)) {
    const cosa = domandaDopoIlMenu(stato.passo);
    // ⚠️ UN GIORNO DETTO, QUEL GIORNO (23 novembre 2026, dal titolare). A «a che
    // ora aprite sabato?» o «siete aperti il 25 dicembre?» arrivava la
    // settimana intera — e per il 25 dicembre era falsa: la festività non ci
    // stava dentro. Ora si risponde su quel giorno, con la sua festività.
    const giorno = giornoDettoInsieme(testo);
    let detto;
    if (giorno) {
      const festa = festivitaDelGiorno(cfg, giorno);
      const quale = dataItaliana(giorno);
      const data = `${quale.charAt(0).toUpperCase()}${quale.slice(1)}${festa ? ` (${festa.nome})` : ''}`;
      const suoi = orariDelGiorno(db, cfg, giorno);
      detto = suoi ? di('bot_t_orari_giorno', { data, orari: suoi }) : di('bot_t_orari_giorno_chiuso', { data });
    } else {
      // Senza un giorno: la settimana. (Una riga automatica con le feste in
      // arrivo c'è stata per un'ora, il 23 novembre 2026: il titolare la
      // scrive a mano nella frase dell'elenco, e due erano una di troppo.)
      detto = di('bot_t_orari');
    }
    if (!cosa && conLocali && stato.passo === 'inizio') return chiediLocale({}, '', detto);
    if (!cosa && conEsperienze && stato.passo === 'inizio') return chiediEsperienza({}, '', detto);
    risposte.push(`${detto}\n\n${cosa ? di('bot_t_menu_riprendi', { cosa }) : di('bot_t_menu_prenota')}`);
    return esito;
  }

  // Alla scelta fra tavolo ed evento, quello che non ha capito nessuno.
  if (stato.passo === 'scelta') return nonCapito('scelta', dati, testoDellaScelta('bot_t_scelta'));

  // ================= La macchina a stati =================

  if (stato.passo === 'inizio') {
    // Chi ha già un tavolo prenotato quasi sempre scrive per sapere QUANDO, o
    // perché non se lo ricorda. Rispondergli come a uno qualunque — o peggio,
    // fargli fare tutto il giro e prenotare due volte — è il modo più rapido
    // di riempire il locale di doppioni e di telefonate per disfarli.
    const gia = prenotazioneFutura(db, telefono, adesso, contesto.numero);
    // ⚠️ «LINK» (24 novembre 2026): chi deve pagare e l'email non la trova.
    // Il collegamento lo sa solo Stripe: qui si dice al server QUALE
    // prenotazione, e lo manda lui. Solo se un pagamento aperto c'è davvero:
    // per chi non deve niente «link» resta una parola qualunque.
    if (gia && chiedeIlCollegamento(testo)) {
      const aperta = prenotazioniFuture(db, telefono, adesso, 5, contesto.numero)
        .find((p) => p.importo_dovuto > 0 && !p.pagato_at && p.stato !== 'presentata');
      if (aperta) {
        azzeraStato(db, telefono);
        esito.rimandaIlCollegamento = { id: aperta.id };
        return esito;
      }
    }
    // Gli si ricorda il tavolo che ha già, con dentro le due parole per
    // cambiarlo o disdirlo. Serve in due casi diversi che finiscono uguale:
    // quando saluta, e quando scrive qualcosa di incomprensibile.
    // ⚠️ Ricordare il tavolo NON vuol dire mettersi in attesa di un numero.
    // Prima qui si passava al passo «persone»: da lì «ok» era «non ho capito
    // il numero», e due «ok» di fila mandavano la conversazione a una persona.
    // Ora la conversazione resta all'inizio e la strada per prenotare di nuovo
    // ha un nome: NUOVA.
    //
    // Il conto dei tentativi serve solo quando si arriva qui perché NON si è
    // capito: ripetere all'infinito lo stesso ricordino a chi continua a
    // scrivere altro è il modo di non farsi più leggere. Chi saluta, invece,
    // riparte da zero: salutare non è un errore.
    const ricordaIlTavolo = (nonHoCapito = false) => {
      const tentativi = nonHoCapito ? (dati.tentativi || 0) + 1 : 0;
      if (tentativi >= tentativiMassimi) {
        azzeraStato(db, telefono);
        esito.passaAUmano = true;
        return esito;
      }
      // `ricordato`: il messaggio dopo è una risposta al ricordino (vedi sotto).
      salvaStato(db, telefono, 'inizio', { tentativi, ricordato: true });
      const tutte = prenotazioniFuture(db, telefono, adesso, 5, contesto.numero);
      const nome = [gia.nome, gia.cognome].filter(Boolean).join(' ');
      // Con più tavoli si dicono TUTTI. Mostrarne uno solo faceva credere che
      // gli altri non ci fossero: chi ne aveva prenotati due vedeva il primo e
      // pensava che il secondo non fosse mai stato registrato.
      if (tutte.length > 1) {
        risposte.push(conElenco(di('bot_t_gia_prenotate', { nome, quante: tutte.length }), tutte));
        return esito;
      }
      risposte.push(di(gia.fuori_sala ? 'bot_t_gia_altro_locale' : 'bot_t_gia_prenotato', {
        nome, scelto: gia.locale_scelto,
        data: dataItaliana(gia.data), ora: oraDellaPrenotazione(cfg, gia), persone: gia.persone,
      }));
      return esito;
    };
    // «NUOVA» va guardata PRIMA del ricordino: chi la scrive il ricordino lo ha
    // già letto, e gli si sta rispondendo. Senza questa riga «nuova
    // prenotazione» ricadrebbe nel ricordino — la stessa frase, di nuovo.
    if (PAROLA_NUOVA.test(String(testo).trim())) {
      // Con le esperienze, anche a chi scrive NUOVA si chiede prima quale (e
      // con più locali, prima ancora dove).
      if (conLocali) return chiediLocale({}, '');
      if (conEsperienze) return chiediEsperienza({}, '');
      salvaStato(db, telefono, 'persone', nomeEsperienza({}));
      // ⚠️ Qui NON va il benvenuto. Chi scrive NUOVA ha appena letto il nostro
      // messaggio e ci sta rispondendo: ripresentarsi — «sono l'assistente
      // di…» — gli dice che non ci ricordiamo di lui, tre righe dopo che gli
      // avevamo elencato la sua prenotazione.
      risposte.push(di('bot_t_quante'));
      return esito;
    }
    // A un cenno del capo si risponde con un cenno del capo. Ripetere il
    // ricordino identico è un muro, e contarlo come equivoco porta a mettere
    // un operatore addosso a chi ha solo detto che andava bene.
    // Vale anche per chi ha appena ricevuto il collegamento degli eventi: al
    // suo «grazie» non si risponde ripresentandosi.
    // E per chi ha appena chiuso (vedi «chiudi»): lì vale anche un «grazie»,
    // un «👍», un «buona serata».
    if (((gia || giaInConversazione) && eSoloDaccordo(testo))
        || (dati.appenaChiusa && (eSoloDaccordo(testo) || nonChiedeNiente(testo)))) {
      salvaStato(db, telefono, 'inizio', { tentativi: 0, ...ancoraInConversazione(), ...(dati.appenaChiusa ? { appenaChiusa: true } : {}) });
      risposte.push(di('bot_t_daccordo'));
      return esito;
    }
    if (gia && (eSalutoStorto(testo) || /(prenotaz|tavolo|conferm|quando|ricord|ho prenotato)/.test(t))) {
      return ricordaIlTavolo();
    }
    // ⚠️ Dopo il promemoria (23 ottobre 2026, da una chat vera): «Grazie» →
    // 😊, poi «20.30». Il bot leggeva venti persone e cominciava una
    // prenotazione NUOVA («RO bistrot o REAR?»), e più tardi lo avrebbe
    // richiamato con «Sei ancora lì?». Chi ha un tavolo e scrive solo un
    // orario vuole il suo tavolo a quell'ora, quel giorno: glielo si propone,
    // e decide lui (SÌ). L'ora che ha già è un «ci siamo»: un cenno e basta.
    if (gia && soloUnOrario(testo)) {
      const tutte = prenotazioniFuture(db, telefono, adesso, 5, contesto.numero);
      if (tutte.length === 1 && !gia.fuori_sala) {
        const opzioni = { escludiId: gia.id, senzaPreavviso: true, ...perEsperienza({ esperienza: gia.esperienza }) };
        const liberi = turniDisponibili(db, cfg, gia.data, gia.persone, adesso, opzioni);
        const ora = interpretaOra(testo, liberi.includes(gia.ora) ? liberi : [...liberi, gia.ora].sort());
        if (ora === gia.ora) {
          salvaStato(db, telefono, 'inizio', { tentativi: 0 });
          risposte.push(di('bot_t_daccordo'));
          return esito;
        }
        if (ora) {
          return chiediConfermaSposta({ id: gia.id, persone: gia.persone, data: gia.data,
            ...(gia.esperienza ? { esperienza: gia.esperienza } : {}) }, ora);
        }
      }
      return ricordaIlTavolo();
    }

    const persone = personeDette(testo);
    // ⚠️ Chi ha già un tavolo e scrive un numero e basta («4», «siamo in 6»),
    // senza che gli si sia chiesto niente — dopo il promemoria, dopo un
    // «grazie» — non sta per forza prenotando un altro tavolo: può voler
    // cambiare il suo. Gli si mostra il suo, con le parole per cambiarlo. Uno
    // NUOVO si comincia se lo dice («vorrei prenotare», «un altro tavolo»,
    // NUOVA), o se il numero risponde al ricordino appena mandato: le frasi di
    // prima dicevano «se vuoi un altro tavolo, dimmi per quante persone», e chi
    // le ha ancora deve poter rispondere così.
    if (gia && persone !== null && !dati.ricordato
        && !/(prenot|tavolo|posto|coperti|disponibil|vorrei|possibile|nuov|altr)/.test(t)) {
      return ricordaIlTavolo(true);
    }
    // ⚠️ Il giorno detto già nel primo messaggio (19 ottobre 2026): «vorrei
    // prenotare per 2 domenica sera» si perdeva per strada — senza esperienze
    // il bot richiedeva «quale giorno?», e a chi la domenica sera trovava
    // chiuso nessuno lo diceva. Ora si tiene, e il passo del giorno dice
    // com'è: «a cena siamo chiusi, ma…».
    const giornoDelPrimo = giornoDettoInsieme(testo);
    const conGiorno = giornoDelPrimo ? { giornoDetto: giornoDelPrimo } : {};
    // «vorrei prenotare» senza numero, oppure un numero già nel primo messaggio
    if (persone === null) {
      // ⚠️ IL GUASTO, visto in una chat vera. «possibile» stava in questo
      // elenco, e bastava contenerlo: «È possibile parcheggiare» diventava una
      // prenotazione, e il cliente che aveva chiesto del parcheggio si sentiva
      // rispondere «per quante persone desideri prenotare?». Con la
      // prenotazione già confermata due minuti prima.
      //
      // La regola giusta non è togliere una parola — è guardare la FORMA. Se
      // dentro non c'è niente che parli di prenotare e il messaggio è una
      // domanda, quella è una domanda su altro: il parcheggio, il cane, la
      // carta di credito. Non si risponde con un modulo di prenotazione.
      const parlaDiPrenotare = /(prenot|tavolo|posto|coperti|disponibil)/.test(t);
      const domandaSuAltro = !parlaDiPrenotare
        && (String(testo).includes('?') || APERTURE_DI_DOMANDA.test(t));
      // ⚠️ Il PRIMO messaggio non si controlla: qualunque cosa sia — «we»,
      // «Eih», «cia», una domanda — parte l'introduzione. Deciso dal titolare.
      // Prima a un «we» il bot rispondeva «non sono riuscita a capire cosa
      // intendi»: al primo messaggio non c'è niente da capire, chi scrive sta
      // solo bussando, e sentirsi dire «non ho capito» suona da macchina. In
      // più quel «we» contava già come un equivoco — al secondo la
      // conversazione passava a una persona — e finiva fra le frasi non
      // capite, dove era rumore.
      //
      // Restano fuori, e restano prima: STOP (il server lo guarda prima del
      // bot), le risposte pronte (qui sopra), e chi ha GIÀ un tavolo, che
      // riceve il promemoria del suo — per lui l'introduzione è quella, e
      // senza rischia di prenotare due volte.
      //
      // Fra le non capite ci va solo una DOMANDA vera: è da lì che il
      // ristoratore scopre quali risposte pronte aggiungere.
      if (domandaSuAltro) annotaNonCapita(db, testo);
      // Chi ha già un tavolo e chiede di prenotarne un altro va avanti: è
      // «per quante persone?», qui sotto. Il promemoria è per tutto il resto.
      const sembraPrenotazione = !domandaSuAltro
        && (parlaDiPrenotare || /(vorrei|possibile)/.test(t) || eSalutoStorto(testo));
      if (gia && !sembraPrenotazione) return ricordaIlTavolo(true);
      // --- Gli eventi: la prima scelta, a chi non ha ancora detto cosa vuole ---
      // Un saluto, una domanda su altro. Chi parla di prenotare, o ha già detto
      // un giorno o «a cena», sta prenotando: nessuna domanda in più.
      const haDettoQualcosa = Object.keys({ ...conServizio({}), ...conGiorno }).length > 0;
      if ((eventiAttivi || festeNellaScelta()) && !gia && !contesto.sceltoIlTavolo && !parlaDiPrenotare && !haDettoQualcosa) {
        return chiediLaScelta();
      }
      return presentati({ ...conServizio({}), ...conGiorno }, gia || !!contesto.sceltoIlTavolo || giaInConversazione);
    }
    // Le persone già nel primo messaggio: con le esperienze si tengono da
    // parte, si chiede l'esperienza, e la domanda delle persone non si rifà.
    if (conLocali) {
      return chiediLocale({ ...conServizio({}), persone, ...conGiorno },
        gia || contesto.sceltoIlTavolo || giaInConversazione ? '' : (giaVisto ? 'bot_t_bentornato_locali' : 'bot_t_benvenuto_locali'));
    }
    if (conEsperienze) {
      return chiediEsperienza({ ...conServizio({}), persone, ...conGiorno },
        gia || contesto.sceltoIlTavolo || giaInConversazione ? '' : (giaVisto ? 'bot_t_bentornato_esperienze' : 'bot_t_benvenuto_esperienze'));
    }
    return passoPersone(persone, giornoDelPrimo, {});
  }

  // ---- L'esperienza: «business lunch», «alla carta», «degustazione» ----
  // Deciso dal titolare. La si chiede subito dopo il benvenuto, quando ce ne
  // sono almeno due: da lei discendono i giorni e gli orari possibili, e il
  // nome finisce sulla prenotazione per la cucina.
  // L'elenco da proporre: tutte, oppure — se il giorno l'ha già detto — solo
  // quelle che valgono quel giorno («sabato sera» non ha il business lunch).
  // I numeri dell'elenco ristretto si ricordano in `scelte`.
  // L'elenco senza un giorno detto: quelle di tutti i giorni e, sotto, quelle
  // delle festività che si possono ancora prenotare, coi loro giorni e i numeri
  // che continuano (dal titolare, 25 novembre 2026: le scriveva a mano nella
  // frase, e il prezzo mancava). Una festa passata, piena o oltre i giorni
  // prenotabili non c'è: il «Menu di Natale» non compare ad agosto, né dopo
  // Natale. Senza esperienze di tutti i giorni resta com'era (nessuna scelta
  // da fare a chi scrive «ciao»).
  function festeInArrivo() {
    if (festeLette) return festeLette;
    return (festeLette = esperienze.filter((e) => !diTuttiIGiorni(e))
      .map((e) => ({ e, giorni: giorniDisponibili(db, cfg, 1, adesso, 3, { esperienza: e }) }))
      .filter((x) => x.giorni.length)
      .sort((x, y) => x.giorni[0].localeCompare(y.giorni[0])));
  }
  // `senzaFeste`: chi alla prima domanda ha scelto «un tavolo» invece delle
  // feste (vedi `vociDellaScelta`): le feste le ha già viste a parte.
  function elencoDiSempre(chiave, senzaFeste = false) {
    const solite = esperienze.filter(diTuttiIGiorni);
    if (solite.length === esperienze.length) {
      return { valide: esperienze, ristrette: false,
        testo: diConElenco(chiave, elencoEsperienze(esperienze), { numeri: numeriDetti(daUnoA(esperienze.length)) }) };
    }
    // ⚠️ Se le feste il titolare le ha già scritte a mano nella frase (fuori da
    // {esperienze}), il bot non ne aggiunge un'altra copia: il 23 novembre
    // ne arrivavano due, e lui ha chiesto di togliere quella del bot.
    const scritta = normalizza(String(cfg[chiave] || '').replace('{esperienze}', ' '));
    const giaScritte = (e) => normalizza(e.nome).length > 3 && scritta.includes(normalizza(e.nome));
    const festeAMano = esperienze.some((e) => !diTuttiIGiorni(e) && giaScritte(e));
    const feste = solite.length && !senzaFeste && !festeAMano ? festeInArrivo() : [];
    const valide = [...solite, ...feste.map((x) => x.e)];
    const righe = [elencoEsperienze(solite)];
    if (feste.length) {
      righe.push(di('bot_t_esperienze_feste').trim(), conScopri(elencoEsperienze(feste.map((x) => x.e),
        { numeri: feste.map((x, i) => solite.length + i + 1), giorni: feste.map((x) => giorniCorti(x.giorni)) })));
    }
    const elenco = righe.filter(Boolean).join('\n\n');
    const numeri = numeriDetti(daUnoA(valide.length));
    // ⚠️ Dal titolare (25 novembre 2026): scelto «un tavolo», gli uscivano
    // ancora le feste — quelle che aveva scritto a mano nella frase. A chi ha
    // scelto il tavolo quella frase non si manda: si usa quella di partenza.
    if (senzaFeste && festeAMano && PREDEFINITI[chiave]) {
      return { valide, ristrette: true, testo: riempi(PREDEFINITI[chiave], { ...valori, esperienze: elenco, numeri }).trim() };
    }
    return { valide, ristrette: true, testo: diConElenco(chiave, elenco, { numeri }) };
  }
  // I nomi dell'elenco, da ricordare per i numeri (vedi il passo «esperienza»).
  function sceltePer(elenco) { return elenco.ristrette ? { scelte: elenco.valide.map((e) => e.nome) } : {}; }
  function elencoDaProporre(d) {
    // ⚠️ Senza un giorno si propongono quelle di tutti i giorni (più le feste
    // in arrivo, vedi `elencoDiSempre`).
    const tutte = elencoDiSempre('bot_t_esperienze', !!d.senzaFeste);
    // Il servizio senza il giorno («a cena»): quelle che a cena ci sono, in
    // qualche giorno (24 ottobre 2026: «A cena» non si capiva).
    if (!d.giornoDetto && d.servizio) {
      const valide = esperienze.filter((e) => (d.servizio === 'pranzo' ? e.pranzo : e.cena).length);
      if (!valide.length) return tutte;
      return { valide, ristrette: true,
        testo: diConElenco('bot_t_esperienze_giorno', elencoEsperienze(valide),
          { data: d.servizio === 'pranzo' ? 'A pranzo' : 'A cena', servizio: '', numeri: numeriDetti(daUnoA(valide.length)) }) };
    }
    if (!d.giornoDetto) return tutte;
    const valide = esperienze.filter((e) => valeIlGiorno(e, d.giornoDetto, d.servizio, cfg));
    // In una festività l'elenco è il SUO, anche vuoto: lì si prenota solo il tavolo.
    if (!valide.length) return festivitaDelGiorno(cfg, d.giornoDetto) ? { valide: [], ristrette: true, testo: '' } : tutte;
    const data = dataItaliana(d.giornoDetto);
    return { valide, ristrette: true,
      testo: diConElenco('bot_t_esperienze_giorno', elencoEsperienze(valide),
        { data: data.charAt(0).toUpperCase() + data.slice(1), servizio: d.servizio ? ` a ${d.servizio}` : '',
          numeri: numeriDetti(daUnoA(valide.length)) }) };
  }
  // Il benvenuto (senza righe coi segnaposto vuoti: la riga degli orari di un
  // locale senza orari non deve uscire mezza) e la domanda. Se il giorno già
  // detto lascia UNA esperienza sola, si prende senza chiedere.
  // ⚠️ Nel benvenuto con le esperienze gli orari del locale non ci vanno più
  // (22 ottobre 2026): arrivano dopo la scelta, quelli dell'esperienza. Chi
  // aveva personalizzato la frase con «Siamo aperti {orari}» la riceve senza
  // quella riga — {orari} vuoto la toglie intera (vedi «orariARighe»).
  function chiediEsperienza(d, benvenuto, testaInPiu = '') {
    const senzaOrari = { ...valori, orari: '' };
    const testa = [testaInPiu, benvenuto ? riempi(senzaRigheVuote(cfg[benvenuto], senzaOrari), senzaOrari).trim() : '']
      .map((x) => String(x || '').trim()).filter(Boolean).join('\n\n');
    const elenco = elencoDaProporre(d);
    // In testa alla risposta che segue: il benvenuto, o «Che bello rivederti».
    const conTesta = (fai) => {
      const prima = risposte.length;
      const r = fai();
      if (testa && risposte.length > prima) risposte[prima] = `${testa}\n\n${risposte[prima]}`;
      return r;
    };
    // Niente da scegliere (una festività senza esperienze, o solo esperienze
    // «da festa» e nessun giorno detto): si va avanti senza chiedere.
    // ⚠️ Ma non un giorno di festa che ha i SUOI menu, e nessuno prenotabile
    // (25 novembre 2026, dal titolare, con la chat: spento il Cenone della
    // Vigilia, «24 dicembre» prenotava lo stesso un tavolo alle 20:30, senza
    // menu). Quel giorno in chat non si prenota: si dice, col «Scopri di
    // più» delle feste, e si chiede un altro giorno. Una festività senza menu
    // suoi (solo orari diversi) va avanti come sempre.
    const festaSenza = elenco.ristrette && !elenco.valide.length && d.giornoDetto ? festaNonInChat(d.giornoDetto) : null;
    if (festaSenza) return conTesta(() => festaChiusaInChat(festaSenza, d));
    if (elenco.ristrette && !elenco.valide.length) return conTesta(() => dopoLEsperienza(d, ''));
    // ⚠️ Un giorno di festa con UN solo menu, che il cliente non ha nominato
    // (25 novembre 2026, dal titolare): «prenotare un tavolo», poi «24
    // dicembre», e il bot gli prendeva da sé il Cenone della Vigilia — 120 €
    // a persona, mai visti né scelti. Glielo si fa vedere, col prezzo, e si
    // chiede. Nominato da lui («il cenone»), si prende come sempre.
    if (elenco.ristrette && elenco.valide.length === 1) {
      const unica = elenco.valide[0];
      const festa = d.giornoDetto ? festivitaDelGiorno(cfg, d.giornoDetto) : null;
      // Solo un menu DELLE FESTE: il «Menù alla carta» di sempre, unico valido
      // a Santo Stefano, non è «un menu speciale 🎄» (9 dicembre 2026).
      if (festa && unica.soloFeste && !esperienzeNominate(testo, elenco.valide).length && String(cfg.bot_t_festa_unica || '').trim()) {
        return conTesta(() => proponiLaFesta(unica, festa, d));
      }
      return conTesta(() => presaLEsperienza(unica, d));
    }
    // L'ha già detta («vorrei il business lunch da 45 per 4»): si prende,
    // senza fargliela riscegliere da un elenco. Se il nome vale per più
    // d'una, si chiede fra quelle.
    const detta = esperienzeNominate(testo, elenco.valide);
    if (detta.length === 1) return conTesta(() => presaLEsperienza(elenco.valide[detta[0]], d));
    if (detta.length > 1) return conTesta(() => chiediQualeFra(elenco.valide, detta, elenco.ristrette ? { ...d, scelte: elenco.valide.map((e) => e.nome) } : d));
    // L'ha nominata, ma non è fra quelle di tutti i giorni: «vorrei il cenone
    // di capodanno» scritto senza la data. Si prende lo stesso.
    if (!d.giornoDetto && elenco.ristrette) {
      const fuori = esperienzeNominate(testo, esperienze);
      if (fuori.length === 1) return conTesta(() => presaLEsperienza(esperienze[fuori[0]], d));
    }
    salvaStato(db, telefono, 'esperienza', { ...d, ...(elenco.ristrette ? { scelte: elenco.valide.map((e) => e.nome) } : {}) });
    risposte.push([testa, elenco.testo].filter(Boolean).join('\n\n'));
    return esito;
  }
  // Scelta: se ha un menu da offrire (scheda Menu) si fa il cappello e si
  // chiede se lo vuole; sennò avanti con le persone.
  // Scelta: «perfetto», il cappello scritto dal titolare, e — se ha un menu
  // attivo da offrire — «se vuoi vederlo scrivi MENU». Niente domanda in
  // più, deciso dal titolare: si va dritti alle persone.
  // Il nome scritto vale per più d'una («business lunch»: da €35 o da €45?):
  // si chiede quale, con l'elenco di quelle sole e i numeri che il cliente ha
  // già letto. `lista` è l'elenco a cui si riferiscono i numeri: quello
  // proposto (ristretto al giorno) o tutte — e allora i numeri sono di tutte.
  function chiediQualeFra(lista, indici, d) {
    const { scelte, ...resto } = d;
    salvaStato(db, telefono, 'esperienza', { ...resto, ...(lista !== esperienze && scelte ? { scelte } : {}) });
    const sue = indici.map((i) => lista[i]);
    const numeri = indici.map((i) => i + 1);
    // «Quando vale» solo se le distingue: due business lunch dal lunedì al
    // venerdì a pranzo, scritto due volte, è rumore.
    const conQuando = new Set(sue.map((e) => quandoDetto(e))).size > 1;
    risposte.push(diConElenco('bot_t_esperienza_quale', elencoEsperienze(sue, { numeri, conQuando }), { numeri: numeriDetti(numeri) }));
    return esito;
  }
  // Il menu unico di un giorno di festa, fatto vedere prima di prenderlo:
  // SÌ lo prende, NO rimette l'elenco di tutti i giorni, un altro giorno
  // riparte da quello (vedi il passo dell'esperienza, `festaProposta`).
  function proponiLaFesta(e, festa, d) {
    const { scelte, ...resto } = d;
    salvaStato(db, telefono, 'esperienza', { ...resto, scelte: [e.nome], festaProposta: e.nome });
    risposte.push(di('bot_t_festa_unica', {
      data: dataItaliana(d.giornoDetto), festa: festa.nome || 'festa',
      esperienza: conScopri(`🎄 *${e.nome}*${e.riga ? `\n${e.riga}` : ''}`),
    }));
    return esito;
  }
  // Il giorno di festa che in chat non si prenota: si dice, e si aspetta un
  // altro giorno (il passo resta quello dell'esperienza, senza quel giorno).
  // Il giorno di festa in cui in chat non si prenota, o null: ha i suoi menu
  // ma nessuno vale (tolti dalla scheda), oppure nessun menu e la spunta «in
  // chat non si prenota» (Orari e tavoli → Festività). Senza quella spunta,
  // una festività senza menu è «solo il tavolo», come Santo Stefano.
  function festaNonInChat(iso) {
    const festa = iso ? festivitaDelGiorno(cfg, iso) : null;
    if (!festa) return null;
    if (esperienze.some((e) => valeIlGiorno(e, iso, null, cfg))) return null;
    return (festa.esperienze || []).length || festa.nonInChat ? festa : null;
  }
  // `passo`: dove si resta ad aspettare un altro giorno — l'esperienza (se
  // non è ancora scelta) o il giorno.
  function festaChiusaInChat(festa, d, iso = d.giornoDetto, passo = 'esperienza') {
    const { scelte, giornoDetto, festaProposta, data, turni, ...resto } = d;
    salvaStato(db, telefono, passo, resto);
    const parti = di('bot_t_festa_chiusa', { data: dataItaliana(iso), festa: festa.nome || 'festa' }).trim().split('\n\n');
    const scopri = scopriDiPiu();
    if (scopri) parti.splice(1, 0, scopri);
    risposte.push(parti.join('\n\n'));
    return esito;
  }
  // «No» a «Perfetto, business lunch 👍»: l'elenco di nuovo, tutte.
  function sceltaDaCapo(d) {
    const { scelte, esperienza, tentativi, ...resto } = d;
    const elenco = elencoDiSempre('bot_t_esperienza_altra', !!d.senzaFeste);
    salvaStato(db, telefono, 'esperienza', { ...resto, ...sceltePer(elenco) });
    risposte.push(elenco.testo);
    return esito;
  }
  // ⚠️ L'esperienza si corregge anche DOPO averla scelta. Visto in una chat
  // vera (19 ottobre 2026): «business lunch» → «Perfetto, Business lunch da
  // €35 👍 Per quante persone?» → «No business lunch da 45 euro» → «Per 45
  // persone preferisco farti parlare con il locale». Il cliente correggeva.
  // Ai passi delle persone e del giorno (quelli che vengono subito dopo):
  // - ne nomina un'ALTRA, una sola → si cambia, e si riparte da lì;
  // - ne nomina più d'una → si chiede quale;
  // - «no» + quella di adesso fra altre («no, business lunch») → le altre;
  // - un «no» secco, alla domanda delle persone → l'elenco di nuovo.
  // Il servizio e l'ora no: lì «pranzo» o «no» rispondono alla domanda, e una
  // parola dell'esperienza potrebbe essere proprio quella.
  function correggeLEsperienza() {
    // Il giorno e il servizio non contano: «sabato a cena» risponde alla
    // domanda del giorno anche se fra le parole della carta c'è «cena».
    const daGuardare = normalizza(testo)
      .replace(/\b(pranzo|cena|stasera|oggi|domani|dopodomani|lunedi|martedi|mercoledi|giovedi|venerdi|sabato|domenica)\b/g, ' ');
    const nominate = esperienzeNominate(daGuardare, esperienze);
    const attuale = esperienze.findIndex((e) => e.nome === dati.esperienza);
    const nega = /^(no|non|nono)\b/.test(normalizza(testo));
    let altre = [];
    if (nominate.length && !nominate.includes(attuale)) altre = nominate;
    else if (nominate.length > 1 && nega) altre = nominate.filter((i) => i !== attuale);
    const { esperienza, tentativi, scelte, ...resto } = dati;
    const persone = personeDette(testo);
    const giorno = giornoDettoInsieme(testo);
    const tenuti = { ...resto, ...(persone !== null ? { persone } : {}), ...(giorno ? { giornoDetto: giorno } : {}) };
    if (altre.length === 1) return presaLEsperienza(esperienze[altre[0]], tenuti);
    if (altre.length > 1) return chiediQualeFra(esperienze, altre, tenuti);
    if (stato.passo === 'persone' && !nominate.length && persone === null && interpretaSiNo(testo) === false) {
      return sceltaDaCapo(dati);
    }
    return null;
  }
  function presaLEsperienza(e, d) {
    const { scelte, ...resto } = d;
    const dopo = { ...resto, esperienza: e.nome };
    const conMenu = menuDellEsperienza(cfg, e);
    // Gli orari di sempre dell'esperienza non si dicono a chi sta prenotando
    // una festività: lì gli orari sono altri, e arrivano subito dopo.
    // ⚠️ E NEMMENO quelli di sempre (23 novembre 2026, dal titolare): «🍽️
    // Pranzo: 12:30–14:00, dal martedì al venerdì» sotto «Perfetto, Business
    // lunch 👍» sono gli orari del LOCALE, ma si leggevano come quelli da
    // prenotare. I giorni giusti il bot li propone subito dopo, e gli orari
    // si dicono a chi li chiede (vedi «Gli orari, in qualunque momento»).
    const testa = [di('bot_t_esperienza_presa', { esperienza: e.nome }), e.cappello,
      conMenu ? di('bot_t_esperienza_menu') : '']
      .map((x) => String(x || '').trim()).filter(Boolean).join('\n\n');
    return dopoLEsperienza(dopo, testa);
  }
  // Dopo l'esperienza: le persone, se non le ha già dette; sennò il giorno.
  // `testa` va in cima alla prima risposta («Perfetto, business lunch 👍»).
  function dopoLEsperienza(d, testa) {
    const prima = risposte.length;
    let r;
    if (d.persone) {
      const { persone, giornoDetto, ...resto } = d;
      r = passoPersone(persone, giornoDetto || null, resto);
    } else {
      salvaStato(db, telefono, 'persone', d);
      risposte.push(di('bot_t_quante'));
      r = esito;
    }
    const t = String(testa || '').trim();
    if (t && risposte.length > prima) risposte[prima] = `${t}\n\n${risposte[prima]}`;
    return r;
  }

  // ---- Il locale: «RO bistrot o REAR Restaurant?» (vedi «I locali») ----
  // La prima domanda, prima ancora dell'esperienza. `d` porta quello che il
  // cliente ha già detto (persone, giorno, servizio): vale per il locale di
  // sempre, e le persone anche per l'altro.
  // ---- La presentazione: il primo messaggio, e RICOMINCIA ----
  // Con le esperienze la prima domanda è «cosa vuoi mangiare»: il benvenuto
  // senza la domanda delle persone, e sotto l'elenco. Con più locali la prima
  // domanda è DOVE (vedi «I locali»). Sennò il benvenuto, che chiede le
  // persone.
  // Il benvenuto è il PRIMO messaggio, e vale per chi arriva davvero la prima
  // volta. Chi ha già un tavolo da noi (`gia`) ci ha già parlato: gli si fa la
  // domanda e basta. Chi ci scrisse mesi fa e oggi non ha più niente di attivo
  // non si sente ripresentare l'assistente — lo conosce già: gli si dice «che
  // bello rivederti», col nome (vedi `giaVisto`). Sotto il benvenuto, l'invito
  // a vedere il menu: solo se il collegamento c'è e la frase non è stata
  // svuotata. Non a chi ha già un tavolo.
  // `testa` va in cima a tutto («Va bene, ricominciamo da capo!»).
  function presentati(d, gia, testa = '') {
    if (conLocali) {
      return chiediLocale(d, gia ? '' : (giaVisto ? 'bot_t_bentornato_locali' : 'bot_t_benvenuto_locali'), testa);
    }
    if (conEsperienze) {
      return chiediEsperienza(d, gia ? '' : (giaVisto ? 'bot_t_bentornato_esperienze' : 'bot_t_benvenuto_esperienze'), testa);
    }
    salvaStato(db, telefono, 'persone', { ...d, ...nomeEsperienza({}) });
    const invito = !gia && Object.keys(menuAttivi(cfg)).length && String(cfg.bot_t_menu_invito || '').trim()
      ? `\n\n${di('bot_t_menu_invito')}` : '';
    risposte.push([testa, di(gia ? 'bot_t_quante' : (giaVisto ? 'bot_t_bentornato' : 'bot_t_benvenuto')) + invito].filter(Boolean).join('\n\n'));
    return esito;
  }
  function chiediLocale(d, benvenuto, testaInPiu = '') {
    const testa = [testaInPiu, benvenuto ? riempi(senzaRigheVuote(cfg[benvenuto], valori), valori).trim() : '']
      .map((x) => String(x || '').trim()).filter(Boolean).join('\n\n');
    salvaStato(db, telefono, 'locale', d);
    risposte.push([testa, diLocali('bot_t_locali')].filter(Boolean).join('\n\n'));
    return esito;
  }
  // Il locale di sempre: tutto come prima, dall'esperienza (o dalle persone)
  // in giù, con «Perfetto, REAR Restaurant 👍» in cima.
  function presoIlPrincipale(d) {
    // Senza gli orari, come dopo l'esperienza (23 novembre 2026): sono del
    // locale, non della prenotazione, e si dicono a chi li chiede.
    const testa = [di('bot_t_locale_preso', { scelto: localePrincipale.nome })]
      .map((x) => String(x || '').trim()).filter(Boolean).join('\n\n');
    if (conEsperienze) return chiediEsperienza(d, '', testa);
    return dopoLEsperienza(d, testa);
  }
  // Un altro locale: la sua presentazione, poi le persone. Il giorno e l'ora
  // sono i suoi, e non si chiedono: sono scritti nella presentazione.
  function presoAltroLocale(a, d) {
    if (postiAltroLocale(db, a) <= 0) return altroLocalePieno(a);
    const testa = riempi(a.testo || '', valori).trim();
    if (d.persone) return personeAltroLocale(a, d.persone, testa);
    salvaStato(db, telefono, 'altro_locale_persone', baseAltroLocale(a));
    risposte.push([testa, di('bot_t_quante')].filter(Boolean).join('\n\n'));
    return esito;
  }
  function baseAltroLocale(a) { return { localeScelto: a.nome, fuoriSala: true, data: a.data, ora: a.da }; }
  // Pieno: lo si dice, e si ripropone la scelta (il locale di sempre c'è ancora).
  function altroLocalePieno(a) {
    salvaStato(db, telefono, 'locale', {});
    risposte.push(`${di('bot_t_altro_locale_pieno', { scelto: a.nome, data: dataItaliana(a.data) })}\n\n${diLocali('bot_t_locali')}`);
    return esito;
  }
  function personeAltroLocale(a, persone, testa = '') {
    const conTesta = (x) => [testa, x].filter(Boolean).join('\n\n');
    const base = baseAltroLocale(a);
    // Come per la sala di sempre: i gruppi grossi li prende una persona.
    if (persone > num(cfg.bot_max_persone, 8)) {
      risposte.push(conTesta(dico(`Per ${persone} persone preferisco farti parlare con il locale: ti risponde una persona a breve.`,
        `For ${persone} people I'd rather put you in touch with the restaurant: a member of our staff will reply shortly.`)));
      esito.passaAUmano = true;
      azzeraStato(db, telefono);
      return esito;
    }
    if (persone < num(cfg.bot_min_persone, 1)) {
      salvaStato(db, telefono, 'altro_locale_persone', base);
      risposte.push(conTesta(di('bot_t_persone_no')));
      return esito;
    }
    const posti = postiAltroLocale(db, a);
    if (posti <= 0) return altroLocalePieno(a);
    // Meno posti di quelli chiesti: si dice quanti, e si richiede.
    if (persone > posti) {
      salvaStato(db, telefono, 'altro_locale_persone', base);
      risposte.push(conTesta(di('bot_t_altro_locale_restano', { scelto: a.nome, posti: posti === 1 ? dico('1 posto', '1 seat') : `${posti} ${dico('posti', 'seats')}` })));
      return esito;
    }
    const prima = risposte.length;
    const r = dopoLOra({ ...base, persone });
    if (testa && risposte.length > prima) risposte[prima] = `${testa}\n\n${risposte[prima]}`;
    return r;
  }

  if (stato.passo === 'locale') {
    // Nel frattempo la scelta è sparita (l'altro locale ha chiuso le
    // prenotazioni): si riparte come se fosse il primo messaggio.
    if (!conLocali) {
      azzeraStato(db, telefono);
      return rispondiAlMessaggio(db, telefono, testo, adesso, contesto);
    }
    const i = interpretaLocale(testo, localiProposti);
    if (i === null) {
      const faq = cercaFaq(db, testo);
      if (faq) { risposte.push(riempi(faq, valori)); return esito; }
      // «Siamo in 4», «sabato»: si tiene da parte e si richiede il locale. Non
      // è un equivoco: ha risposto a una domanda che viene dopo.
      const persone = interpretaPersone(testo, adesso);
      const giorno = giornoDettoInsieme(testo);
      if (persone !== null || giorno) {
        salvaStato(db, telefono, 'locale', { ...avanzato(dati), ...conServizio(),
          ...(persone !== null ? { persone } : {}), ...(giorno ? { giornoDetto: giorno } : {}) });
        risposte.push(diLocali('bot_t_locali'));
        return esito;
      }
      return nonCapito('locale', dati, diLocali('bot_t_locale_no'));
    }
    const scelto = localiProposti[i];
    if (localePrincipale && normalizza(scelto.nome) === normalizza(localePrincipale.nome)) return presoIlPrincipale(avanzato(dati));
    return presoAltroLocale(scelto, avanzato(dati));
  }

  if (stato.passo === 'altro_locale_persone') {
    const a = altroLocaleDi(cfg, dati.localeScelto);
    // Le prenotazioni per quel locale si sono chiuse mentre scriveva.
    if (!a || !altroLocaleAperto(cfg, a, adesso)) {
      azzeraStato(db, telefono);
      return rispondiAlMessaggio(db, telefono, testo, adesso, contesto);
    }
    const persone = interpretaPersone(testo, adesso);
    if (persone === null) return nonCapito('altro_locale_persone', dati, di('bot_t_persone_no'));
    return personeAltroLocale(a, persone);
  }

  if (stato.passo === 'esperienza' && dati.festaProposta) {
    // La risposta al menu unico di un giorno di festa (`proponiLaFesta`).
    const { festaProposta, ...senza } = dati;
    const e = esperienze.find((x) => x.nome === festaProposta);
    const si = interpretaSiNo(testo);
    if (e && si === true) return presaLEsperienza(e, { ...avanzato(senza), ...conServizio() });
    if (si === false) {
      // Non lo vuole: l'elenco di tutti i giorni, e il giorno di festa si
      // dimentica (con quello, l'elenco sarebbe di nuovo il solo menu).
      const { giornoDetto, ...resto } = avanzato(senza);
      return sceltaDaCapo(resto);
    }
    // Un altro giorno, il numero, il nome: come una risposta qualunque
    // all'elenco, senza più la proposta in sospeso.
    salvaStato(db, telefono, 'esperienza', senza);
    return rispondiAlMessaggio(db, telefono, testo, adesso, contesto);
  }
  if (stato.passo === 'esperienza') {
    // Prima fra quelle proposte (i numeri sono quelli), poi fra tutte: chi
    // di sabato scrive «business lunch» ha scelto, e il giorno glielo dice.
    // ⚠️ Nell'ORDINE delle scelte, non della scheda: le feste stanno in fondo
    // all'elenco (vedi `elencoDiSempre`) anche se nella scheda vengono prima.
    const proposte = dati.scelte ? (() => {
      const prese = new Set();
      return dati.scelte.map((n) => {
        const i = esperienze.findIndex((e, k) => e.nome === n && !prese.has(k));
        if (i >= 0) prese.add(i);
        return esperienze[i];
      }).filter(Boolean);
    })() : esperienze;
    let fra = proposte;
    let scelta = interpretaEsperienza(testo, proposte);
    if (scelta === null) {
      const ambigue = esperienzeNominate(testo, proposte);
      if (ambigue.length > 1) return chiediQualeFra(proposte, ambigue, { ...avanzato(dati), ...conServizio() });
    }
    if (scelta === null && proposte !== esperienze) {
      fra = esperienze;
      scelta = interpretaEsperienza(testo, esperienze);
      const ambigue = scelta === null ? esperienzeNominate(testo, esperienze) : [];
      if (ambigue.length > 1) return chiediQualeFra(esperienze, ambigue, { ...avanzato(dati), ...conServizio() });
    }
    if (scelta === null) {
      const faq = cercaFaq(db, testo);
      if (faq) { risposte.push(riempi(faq, valori)); return esito; }
      // «Siamo in 4», «sabato», «per questa sera a cena», «a cena»: si tiene
      // da parte e si richiede l'esperienza, solo fra quelle che valgono.
      // Non è un equivoco: ha risposto a una domanda che viene dopo.
      const persone = personeDette(testo);
      const giorno = giornoDettoInsieme(testo);
      // ⚠️ «Non lo so», «decido al tavolo»: non è una risposta che non si
      // capisce, è un «non scelgo» detto chiaro (dal titolare, 24 ottobre
      // 2026, su una chat vera: «Non lo so» si sentiva rispondere «non ho
      // capito», e l'elenco di nuovo). Si va avanti subito, tenendo quello che
      // ha detto insieme («non lo so, siamo in 4»).
      if (nonSceglieIlMenu(testo)) {
        const { scelte, ...resto } = avanzato(dati);
        return dopoLEsperienza({ ...resto, ...conServizio(), ...(persone !== null ? { persone } : {}),
          ...(giorno ? { giornoDetto: giorno } : {}), esperienza: MENU_AL_TAVOLO }, di('bot_t_esperienza_al_tavolo'));
      }
      if (persone !== null || giorno || servizioDetto(testo) || eSaluto(testo)) {
        const { scelte, ...resto } = avanzato(dati);
        return chiediEsperienza({ ...resto, ...conServizio(),
          ...(persone !== null ? { persone } : {}), ...(giorno ? { giornoDetto: giorno } : {}) }, '');
      }
      // ⚠️ Dal titolare (24 ottobre 2026), su una chat vera: due «non ho
      // capito» al menu, e il cliente ha chiesto un operatore. Alla seconda
      // risposta che non si capisce il bot non insiste: si va avanti, e il
      // menu lo sceglie al tavolo. La sala lo vede sulla prenotazione.
      if ((dati.tentativi || 0) >= 1) {
        const { scelte, ...resto } = avanzato(dati);
        return dopoLEsperienza({ ...resto, ...conServizio(), esperienza: MENU_AL_TAVOLO }, di('bot_t_esperienza_al_tavolo'));
      }
      // L'elenco di sempre, se è quello proposto: con le feste e i loro giorni.
      const diSempre = !dati.giornoDetto ? elencoDiSempre('bot_t_esperienza_no', !!dati.senzaFeste) : null;
      if (diSempre && diSempre.valide.map((e) => e.nome).join('|') === proposte.map((e) => e.nome).join('|')) {
        return nonCapito('esperienza', dati, diSempre.testo);
      }
      return nonCapito('esperienza', dati, diConElenco('bot_t_esperienza_no', elencoEsperienze(proposte),
        { numeri: numeriDetti(daUnoA(proposte.length)) }));
    }
    return presaLEsperienza(fra[scelta], { ...avanzato(dati), ...conServizio() });
  }

  if ((stato.passo === 'persone' || stato.passo === 'giorno') && conEsperienze && dati.esperienza && !dati.fuoriSala) {
    const corretta = correggeLEsperienza();
    if (corretta) return corretta;
  }

  if (stato.passo === 'persone') {
    const persone = personeDette(testo);
    if (persone === null) {
      // Dopo il benvenuto il cliente può fare tutt'altro: «avete il
      // parcheggio?». Rispondergli «non ho capito il numero di persone»
      // sarebbe da sordi, e ripeterlo all'infinito lo farebbe andare via.
      // ⚠️ Ha risposto col GIORNO invece che col numero (22 novembre 2026):
      // «Per quante persone?» → «Domenica 15 novembre». Non è un «non ho
      // capito»: il giorno si tiene — lo ritrova `passoPersone` appena arriva
      // il numero — e le persone si richiedono, senza contare un tentativo.
      // Una volta sola per giorno: chi lo ripete uguale torna al conto di
      // sempre, sennò il giro non finirebbe mai. Con un «?» è una domanda
      // («domenica siete aperti?»), e la guardano le domande frequenti.
      const giornoRisposto = String(testo || '').includes('?') ? null : giornoDettoInsieme(testo);
      if (giornoRisposto && giornoRisposto !== dati.giornoDetto) {
        salvaStato(db, telefono, 'persone', { ...avanzato(dati), giornoDetto: giornoRisposto });
        risposte.push(`${dico('Va bene', 'All right')}, ${dataItaliana(giornoRisposto)} 👍\n\n${di('bot_t_quante')}`);
        return esito;
      }
      const faq = cercaFaq(db, testo);
      if (faq) { risposte.push(riempi(faq, valori)); return esito; }
      if (eSaluto(testo)) { risposte.push(di('bot_t_persone_no')); return esito; }
      // «Vorrei prenotare» detto alla domanda delle persone (9 dicembre 2026,
      // visto nel controllo completo): non è una risposta sbagliata, è la
      // stessa cosa detta con altre parole. Si richiede il numero e basta —
      // senza «non ho capito» e senza contare un tentativo.
      if (!String(testo || '').includes('?') && /(prenot|tavolo|riserv)/.test(t)) { risposte.push(di('bot_t_quante')); return esito; }
      // Un «ok» o un «👍» alla domanda delle persone: si richiede, senza contarlo.
      if (soloUnCenno('persone', dati, di('bot_t_quante'))) return esito;
      const tentativi = (dati.tentativi || 0) + 1;
      if (tentativi >= tentativiMassimi) {
        // Basta così (tre di partenza): da qui in poi insistere peggiora
        // soltanto. Passa a una persona.
        annotaNonCapita(db, testo);
        azzeraStato(db, telefono);
        esito.passaAUmano = true;
        return esito;
      }
      salvaStato(db, telefono, 'persone', { ...dati, tentativi });
      risposte.push((tentativi >= 2 && riscrivi('persone', dati)) || di('bot_t_persone_no'));
      return esito;
    }
    // Il giorno detto adesso («4 sabato»), o quello detto prima all'esperienza
    // («giovedì a pranzo» → business lunch → «per quante persone?» → «2»).
    return passoPersone(persone, giornoDettoInsieme(testo) || dati.giornoDetto || null, dati);
  }

  // «Siamo in 3 sabato sera»: il giorno detto insieme alle persone, o null.
  // ⚠️ Solo se nel messaggio c'è un giorno a PAROLE o una data: «siamo in 2»
  // da solo non è «il 2 del mese», e interpretaData lo leggerebbe così.
  // ⚠️ Anche «il 15 ottobre»: prima qui mancava il mese a parole, e «per 4 il
  // 15 ottobre» al primo messaggio perdeva la data — il bot la richiedeva.
  function giornoDettoInsieme(t) {
    const n = dateRaddrizzate(normalizza(t));
    if (!new RegExp(`\\b(oggi|stasera|stanotte|stamattina|(?:questa|sta) (?:sera|mattina|notte)|domani|dopodomani|lunedi|martedi|mercoledi|giovedi|venerdi|sabato|domenica|\\d{1,2}\\/\\d{1,2}|\\d{1,2} (${NOMI_MESI.join('|')}))\\b`).test(n)) return null;
    return interpretaData(t, adesso);
  }

  // Il giorno scritto alla domanda dell'orario, tolta l'ora: in «22 ottobre
  // ore 20.30» il «20.30» sembrerebbe una data. Lì anche «il 10» è un giorno
  // del mese. «Giovedì alle 20:30» mentre si prenota giovedì 10 è QUEL giovedì,
  // non il primo che viene.
  function giornoDettoAllOra(x) {
    const senza = normalizza(x)
      .replace(new RegExp(`\\b${PAROLE_DELL_ORA}\\s*\\d{1,2}(?:\\s*[:.,]?\\s*\\d{2})?\\b`, 'g'), ' ')
      .replace(/\b\d{1,2}\s*[:.,]\s*\d{2}\b/g, ' ');
    const il = senza.match(/\b(?:il|giorno)\s+(\d{1,2})\b(?!\s*(?:[°º]|turno))/);
    const giorno = giornoDettoInsieme(senza) || (il ? interpretaData(il[1], adesso) : null);
    const settimana = (iso) => { const [a, m, g] = iso.split('-').map(Number); return new Date(a, m - 1, g).getDay(); };
    if (giorno && dati.data && !/\d|\b(oggi|domani|dopodomani)\b/.test(senza) && settimana(giorno) === settimana(dati.data)) return dati.data;
    return giorno;
  }
  // Le persone scritte alla domanda dell'orario: solo se dette come persone
  // («4 persone», «siamo in 3», «sabato in 4»). Un numero da solo, lì, è l'ora.
  function personeDetteAllOra(x) {
    const parole = Object.keys(NUMERI_A_PAROLE).join('|');
    const m = normalizza(x).match(new RegExp(`\\b(?:siamo\\s+|saremo\\s+)?(?:in\\s+|siamo\\s+|saremo\\s+)(\\d{1,2}|${parole})\\b(?!\\s*[:.,]\\s*\\d)`
      + `|\\b(\\d{1,2}|${parole})\\s*(?:persone|pax|coperti)\\b`));
    return m ? interpretaPersone(m[1] || m[2]) : null;
  }

  // Il servizio detto adesso, o quello detto prima nella stessa conversazione.
  // «Siamo in 4, a cena» arriva quando si chiedono le persone, e serve due
  // passi dopo, quando si propongono gli orari.
  function conServizio(d = dati) {
    const s = servizioDetto(testo) || d.servizio;
    return s ? { servizio: s } : {};
  }

  // Propone gli orari di quel giorno — solo quelli del servizio chiesto, se
  // ne ha chiesto uno. Si salvano comunque TUTTI: chi ha chiesto il pranzo e
  // poi scrive «20:00» ha cambiato idea, non sbagliato.
  function riassuntoDellaScelta(d) {
    const quanti = d.persone ? quantiDetti(d.persone) : '';
    const nome = (esperienzaScelta(d) || {}).nome || '';
    const t = nome && quanti ? `${nome} ${dico('per', 'for')} ${quanti}` : (nome || quanti);
    return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
  }
  function proponiOrari(passo, d, iso, turni, servizio) {
    let suoi = servizio ? turni.filter((o) => servizioDellOra(cfg, iso, o) === servizio) : turni;
    let prima = di('bot_t_ora', { data: dataItaliana(iso) });
    let resta = servizio;
    if (servizio && !suoi.length) {
      // Chiuso e pieno, di nuovo, sono due notizie diverse.
      const esiste = turniAmmessi(cfg, iso, esperienzaScelta(d), turniDelGiorno(cfg, iso)).some((o) => servizioDellOra(cfg, iso, o) === servizio);
      // ⚠️ Il locale a pranzo c'è, l'esperienza scelta no (la carta, il
      // martedì, solo a cena): «a pranzo siamo chiusi» era falso, e chi voleva
      // il business lunch credeva il locale chiuso. Come per i giorni.
      const e = esperienzaScelta(d);
      const soloLei = !esiste && e && turniDelGiorno(cfg, iso).some((o) => servizioDellOra(cfg, iso, o) === servizio);
      prima = soloLei
        ? di('bot_t_servizio_esperienza', { esperienza: e.nome, data: dataItaliana(iso), servizio, quando: quandoDetto(e) })
        : di(esiste ? 'bot_t_servizio_pieno' : 'bot_t_servizio_chiuso', { data: dataItaliana(iso), servizio });
      suoi = turni;
      resta = undefined;
    } else if (suoi.length === 1 && numeroDelTurno(cfg, iso, suoi[0])) {
      // ⚠️ Un turno solo: un elenco di una riga e «scrivimi l'orario» farebbero
      // ricopiare l'unica scelta possibile. Spostando, è già la domanda di
      // conferma; prenotando, si chiede se va bene.
      const ora = suoi[0];
      if (passo === 'sposta_ora') return chiediConfermaSposta({ ...avanzato(d), data: iso, turni }, ora);
      salvaStato(db, telefono, passo, { ...avanzato(d), data: iso, turni, servizio: servizioDellOra(cfg, iso, ora), unico: ora });
      risposte.push(di('bot_t_turno_unico', {
        data: dataItaliana(iso), servizio: servizioDellOra(cfg, iso, ora), fascia: fasciaDetta(cfg, iso, ora), ora,
        arrivo: arrivoDetto(cfg, iso, ora),
        // Dal titolare (25 novembre 2026): il messaggio arriva DOPO la scelta
        // delle persone e dell'esperienza, e le può riassumere. {esperienza}
        // è vuota senza un'esperienza scelta.
        persone: d.persone || '', esperienza: (esperienzaScelta(d) || {}).nome || '',
        // «Cenone della Vigilia per 4 persone», o «4 persone» senza esperienza
        // («Le parole del bot», 25 novembre 2026).
        riassunto: riassuntoDellaScelta(d),
      }));
      return esito;
    }
    // ⚠️ Chiuso a cena, e a pranzo un turno solo (19 ottobre 2026: la
    // domenica del titolare). Si chiede se va bene, come per il turno unico:
    // prima arrivava un elenco di una riga senza domanda, e il «sì» del
    // cliente finiva in «non ho capito quale orario preferisci».
    const unoSolo = !resta && servizio && passo !== 'sposta_ora' && suoi.length === 1 && numeroDelTurno(cfg, iso, suoi[0]) ? suoi[0] : undefined;
    salvaStato(db, telefono, passo, { ...avanzato(d), data: iso, turni, servizio: unoSolo ? servizioDellOra(cfg, iso, unoSolo) : resta, unico: unoSolo });
    const elenco = elencoTurni(suoi, cfg, iso);
    if (!resta && servizio) {
      // Il servizio chiesto è chiuso o pieno: la sua frase, e sotto i turni che restano.
      risposte.push([`${prima}\n${elenco}`, unoSolo ? di('bot_t_unico_va_bene') : ''].filter((x) => String(x).trim()).join('\n\n'));
    } else if (suoi.some((o) => numeroDelTurno(cfg, iso, o))) {
      // ⚠️ Se dalla pagina qualcuno ha tolto {turni}, l'elenco va in fondo:
      // un messaggio di turni senza i turni non si può rispondere.
      const testo = String(cfg.bot_t_ora_turno || '');
      risposte.push(testo.includes('{turni}')
        ? di('bot_t_ora_turno', { data: dataItaliana(iso), turni: elenco })
        : `${di('bot_t_ora_turno', { data: dataItaliana(iso) })}\n${elenco}`);
    } else if (suoi.some((o) => slotDelGiorno(cfg, iso)[servizioDellOra(cfg, iso, o)])) {
      // Gli orari scelti dal locale, come li ha voluti il titolare (27 ottobre
      // 2026): «Per sabato 31 ottobre a cena ho questi orari: 19:30 · 20:00 ·
      // 20:30 · 21:00 · 21:30. Scrivimi l'orario che preferisci.»
      const servizi = [...new Set(suoi.map((o) => servizioDellOra(cfg, iso, o)))];
      const valoriOra = { data: dataItaliana(iso), servizio: servizi.length === 1 ? ` a ${servizi[0]}` : '', orari: elenco };
      risposte.push(String(cfg.bot_t_ora_orari || '').includes('{orari}')
        ? di('bot_t_ora_orari', valoriOra) : `${di('bot_t_ora_orari', { ...valoriOra, orari: '' })}\n${elenco}`.trim());
    } else {
      risposte.push(`${prima}\n${elenco}`);
    }
    // Per chi l'orario l'ha già detto (vedi `conLOraGiaDetta`).
    if (!unoSolo) esito.domandaDellOra = risposte[risposte.length - 1];
    return esito;
  }

  // Pranzo o cena? Prima degli orari, deciso dal titolare — ma solo quando
  // serve: ogni domanda in più su WhatsApp è un'attesa, e un'occasione per
  // lasciar perdere. Non si chiede se il cliente l'ha già detto («sabato a
  // cena»), né se quel giorno c'è un servizio solo con posto: lì si va dritti
  // agli orari, e se l'altro c'è ma è pieno lo si dice.
  function chiediServizio(passi, d, iso, turni, servizio) {
    if (servizio) return proponiOrari(passi.ora, d, iso, turni, servizio);
    const liberi = [...new Set(turni.map((o) => servizioDellOra(cfg, iso, o)))];
    if (liberi.length > 1) {
      salvaStato(db, telefono, passi.servizio, { ...avanzato(d), data: iso, turni, servizio: undefined, unico: undefined });
      risposte.push(di('bot_t_servizio', { data: dataItaliana(iso) }));
      esito.domandaDellOra = risposte[risposte.length - 1];
      return esito;
    }
    const pieno = turniAmmessi(cfg, iso, esperienzaScelta(d), turniDelGiorno(cfg, iso)).map((o) => servizioDellOra(cfg, iso, o)).find((x) => x !== liberi[0]);
    // L'altro servizio c'è ma è pieno: «a pranzo non abbiamo più posto, ma…».
    return proponiOrari(passi.ora, d, iso, turni, pieno || liberi[0]);
  }

  function chiediConfermaSposta(d, ora) {
    salvaStato(db, telefono, 'sposta_conferma', { ...d, ora, unico: undefined });
    risposte.push(di('bot_t_sposta_conferma', {
      data: dataItaliana(d.data), ora: oraColTurno(cfg, d.data, ora), persone: d.persone,
    }));
    return esito;
  }

  // Di quali giorni si parla quando non c'è posto: IL giorno, se l'esperienza
  // scelta ne ha uno solo (il menu del primo dell'anno) — «per i prossimi
  // giorni» a chi ha chiesto il pranzo di Capodanno non vuol dire niente —
  // sennò «i prossimi giorni».
  function diQualiGiorni(d) {
    const e = esperienzaScelta(d || {});
    if (!e || diTuttiIGiorni(e)) return dico('i prossimi giorni', 'the next few days');
    const suoi = [];
    for (let i = 0; i <= num(cfg.bot_max_giorni, 60) && suoi.length < 2; i++) {
      const iso = comeData(piuGiorni(adesso, i));
      if (!eChiuso(db, iso) && turniAmmessi(cfg, iso, e, turniDelGiorno(cfg, iso)).length) suoi.push(iso);
    }
    return suoi.length === 1 ? dataItaliana(suoi[0]) : dico('i prossimi giorni', 'the next few days');
  }
  // Per quel numero di persone non c'è posto in nessun giorno: lo si dice —
  // «non abbiamo disponibilità per 3 persone» — e ci si ferma lì. NON si
  // propone un gruppo più piccolo (vedi `bot_t_tutto_pieno`).
  // ⚠️ E NON si passa a una persona (29 dicembre 2026, dal titolare: «non mi
  // piace che dice "Ho passato la tua richiesta a una persona del locale"»).
  // Passare la mano voleva dire aprire una richiesta in attesa per il
  // personale e far TACERE il bot in quella chat finché qualcuno non la
  // chiudeva: per un «siamo pieni», a Capodanno, decine di volte. Il bot
  // resta a disposizione: chi scrive un altro numero o un altro giorno
  // riparte, e chi vuole una persona la chiede (OPERATORE), come sempre.
  // `coda` è per chi stava SPOSTANDO: gli si dice che la sua prenotazione è
  // rimasta com'era.
  // ⚠️ NON si chiama `tuttoPieno`: quella esiste già, più su, ed è la proposta
  // della lista d'attesa per il GIORNO pieno. Due `function` con lo stesso
  // nome nello stesso blocco non danno errore: vince l'ultima, in silenzio. È
  // successo (29 dicembre 2026, versione .2, fermata dalla suite prima dei
  // clienti): chi trovava pieno l'ultimo turno non riceveva più la proposta
  // della lista, ma «non abbiamo più disponibilità». Una prova lo vieta.
  function nessunPosto(d, persone = d.persone, coda = '') {
    // («per 1 persone» non si scrive: capita solo a locale colmo, ma capita.)
    // Senza il numero (non dovrebbe capitare) la frase non dice «per persone».
    risposte.push(di('bot_t_tutto_pieno', { data: diQualiGiorni(d), persone: persone || '' })
      .replace(/\b1 persone\b/g, '1 persona').replace(/ per +persone\b/g, '')
      .replace(/\b1 people\b/g, '1 person').replace(/ for +people\b/g, '') + coda);
    azzeraStato(db, telefono);
    return esito;
  }

  // ⚠️ Non resta nessun giorno da proporre (24 novembre 2026). Succede a chi
  // dice «no» all'unico orario dell'unico giorno di un'esperienza da festa
  // («Cenone della Vigilia»): prima arrivava «Quale giorno desideri
  // prenotare?» con SOTTO NIENTE, e ogni risposta era un «non ho capito».
  // Con più esperienze lo si dice e si rimette l'elenco, con le persone già
  // dette; sennò si dice che altro da proporre non c'è.
  function nessunAltroGiorno(d) {
    const e = esperienzaScelta(d);
    if (e && esperienze.length > 1) {
      const prima = risposte.length;
      const r = sceltaDaCapo({ persone: d.persone });
      const detto = di('bot_t_esperienza_finita', { esperienza: e.nome });
      if (risposte.length > prima && detto.trim()) risposte[prima] = `${detto}\n\n${risposte[prima]}`;
      return r;
    }
    // ⚠️ Qui il posto C'ERA: è il cliente che ha detto di no all'unico
    // orario. «Non abbiamo disponibilità per 2 persone» sarebbe falso, un
    // minuto dopo averglielo offerto. E non si passa più a una persona (29
    // dicembre 2026, vedi `nessunPosto`): si dice com'è, e si resta lì.
    risposte.push(dico('Non ho altri giorni o orari da proporti 🙏', 'I have no other days or times to offer 🙏'));
    azzeraStato(db, telefono);
    return esito;
  }

  // Non vuole nessuno dei turni di quel giorno: si torna ai giorni.
  // ⚠️ L'esperienza resta (19 ottobre 2026): qui si salvavano solo persone e
  // servizio, e dopo un «no» il business lunch spariva — riepilogo senza
  // «🍽️ Business lunch», e i turni della cena proposti a chi l'aveva scelto.
  // Se aveva scelto il servizio («cena»), i giorni con posto a quello.
  function unAltroGiorno(d) {
    const rifiutati = d.rifiutati || [];
    const opzioni = { ...perEsperienza(d), tranne: rifiutati.map((r) => r.split(' ')[0]) };
    const conServ = d.servizio ? giorniDisponibili(db, cfg, d.persone, adesso, 5, { ...opzioni, servizio: d.servizio }) : [];
    const giorni = conServ.length ? conServ : giorniDisponibili(db, cfg, d.persone, adesso, 5, opzioni);
    if (!giorni.length) return nessunAltroGiorno(d);
    salvaStato(db, telefono, 'giorno', { ...nomeEsperienza(d), persone: d.persone, giorni,
      ...(conServ.length ? { servizio: d.servizio } : {}), ...(rifiutati.length ? { rifiutati } : {}) });
    risposte.push(`${di('bot_t_giorno')}\n${elencoGiorni(giorni)}`);
    return esito;
  }

  // I turni da rimettere sotto un «non ho capito»: quelli del servizio scelto,
  // se ne ha scelto uno — chi ha detto «cena» non deve rileggersi il pranzo.
  function turniDaMostrare(d) {
    const tutti = d.turni || [];
    const suoi = d.servizio ? tutti.filter((o) => servizioDellOra(cfg, d.data, o) === d.servizio) : [];
    return suoi.length ? suoi : tutti;
  }

  // ⚠️ L'orario scritto a metà, deciso dal titolare: «21» con il solo turno
  // delle 21:30 diventa le 21:30 — ma lo si DICE, in testa alla risposta
  // successiva, invece di aggiustare in silenzio e lasciare che se ne accorga
  // (forse) nel riepilogo. Se l'orario scritto coincide, nessuna riga in più.
  // Un turno scelto per numero («il primo») non è un'approssimazione.
  // La nota dice «se preferisci un altro orario, scrivimelo»: il segno
  // `notaOra` (il passo dell'orario da cui si è passati) resta nei dati per
  // UN messaggio, così un orario scritto lì non finisce nel nome.
  function conLaNotaDellOra(ora, passo, poi) {
    const letta = oraScritta(testo);
    const approssimata = letta && !ordinaleDi(testo)
      && `${String(letta.ore).padStart(2, '0')}:${String(letta.minuti).padStart(2, '0')}` !== ora;
    const prima = risposte.length;
    const r = poi();
    if (approssimata && risposte.length > prima) {
      risposte[prima] = `${di('bot_t_ora_vicina', { scritto: letta.scritto, ora: oraColTurno(cfg, dati.data, ora) })}\n\n${risposte[prima]}`;
      const dopo = statoDi(db, telefono, adesso);
      if (dopo.passo && dopo.passo !== 'inizio') salvaStato(db, telefono, dopo.passo, { ...(dopo.dati || {}), notaOra: passo });
    } else if (cambiaOra && risposte.length > prima) {
      // Ha risposto alla nota con un altro orario, preso com'è: lo si conferma
      // in una riga, sennò la domanda del nome ripetuta sembra un «non ho capito».
      risposte[prima] = `${di('bot_t_ora_cambiata', { ora: oraColTurno(cfg, dati.data, ora) })}\n\n${risposte[prima]}`;
    } else if (passo === 'ora' && risposte.length > prima && !contesto.oraGiaDetta && String(cfg.bot_t_ora_presa || '').trim()) {
      // Scelto l'orario, lo si dice prima della domanda dopo («Le parole del
      // bot», 25 novembre 2026): il cliente sa cosa abbiamo capito.
      risposte[prima] = `${di('bot_t_ora_presa', { ora })}\n\n${risposte[prima]}`;
    }
    return r;
  }
  // Ha scritto un orario, ma nessun turno gli somiglia: non è un «non ho
  // capito», e non conta come equivoco. Si dice com'è e si rimette l'elenco.
  // Se invece di turni a quell'ora ce ne sono DUE, si chiede l'orario preciso.
  function oraSenzaTurno(passo, d) {
    const letta = oraScritta(testo);
    if (!letta || ordinaleDi(testo)) return null;
    const turni = turniDaMostrare(d);
    const allOra = (h) => turni.filter((o) => o.startsWith(String(h).padStart(2, '0') + ':'));
    let stessaOra = allOra(letta.ore);
    // «alle 8» sono le 20: se alle 8 non c'è niente si guarda alle 20, come
    // fa `interpretaOra`.
    if (!stessaOra.length && letta.ore >= 1 && letta.ore <= 11 && !letta.conMinuti) stessaOra = allOra(letta.ore + 12);
    salvaStato(db, telefono, passo, { ...avanzato(d) });
    risposte.push(`${di(stessaOra.length > 1 ? 'bot_t_ora_quale' : 'bot_t_ora_niente', { scritto: letta.scritto })}\n${elencoTurni(stessaOra.length > 1 ? stessaOra : turni, cfg, d.data)}`);
    return esito;
  }

  // L'orario scelto: un turno per numero («il primo») o un orario («19:30»).
  // ⚠️ Chi sceglie un turno per numero non ricade sull'orario: «1» a cui non
  // corrisponde un turno non diventa le 13:00.
  // ⚠️ Solo coi turni NUMERATI: con gli orari di prima («12:30, 14:00») un
  // «2» è sempre stato le 14:00, e leggerlo come «secondo turno» che non
  // esiste rispondeva «non ho capito» a chi aveva scritto un orario.
  function oraScelta(d) {
    const numerati = (d.turni || []).some((o) => numeroDelTurno(cfg, d.data, o));
    if (numerati && ordinaleDi(testo)) return interpretaTurno(testo, cfg, d.data, d.turni || [], d.servizio);
    return interpretaOra(testo, d.turni || []);
  }

  function passoPersone(persone, giornoDetto = null, base = {}) {
    const max = personeMassimeBot(db, cfg);
    const min = num(cfg.bot_min_persone, 1);
    if (persone > max) {
      // I gruppi grossi non li conferma da solo: serve una persona, che è
      // l'unica che sa se quei tavoli si possono unire.
      risposte.push(dico(`Per ${persone} persone preferisco farti parlare con il locale: ti risponde una persona a breve.`,
        `For ${persone} people I'd rather put you in touch with the restaurant: a member of our staff will reply shortly.`));
      esito.passaAUmano = true;
      azzeraStato(db, telefono);
      return esito;
    }
    if (persone < min) {
      risposte.push(di('bot_t_persone_no'));
      return esito;
    }
    // L'esperienza viaggia con la prenotazione: i suoi giorni, i suoi orari.
    const conE = nomeEsperienza(base);
    const giorni = giorniDisponibili(db, cfg, persone, adesso, 5, perEsperienza(base));
    if (!giorni.length) return nessunPosto(base, persone);
    // Il giorno l'ha già detto: non si richiede. Se non è fra quelli con
    // posto, `scegliGiorno` dice perché (pieno, chiuso, o un giorno in cui
    // l'esperienza scelta non c'è) e propone le alternative — meglio di
    // richiedere il giorno come se non l'avesse mai scritto.
    // Chi ha corretto le persone dal riepilogo non deve ridire nome e note.
    const giaDetti = base.daRiepilogo ? Object.fromEntries(['nome', 'cognome', 'telefono', 'note', 'perAltri', 'nomeNostro', 'daRiepilogo']
      .filter((k) => base[k] !== undefined).map((k) => [k, base[k]])) : {};
    if (giornoDetto) {
      return scegliGiorno({ ...conE, ...giaDetti, persone, giorni, ...conServizio() }, giornoDetto);
    }
    // ⚠️ Un'esperienza che esiste in UNA festività sola («Cenone della
    // Vigilia») il giorno ce l'ha già (24 novembre 2026, dal titolare): «Quale
    // giorno desideri prenotare?» con sotto una riga sola — «giovedì 24
    // dicembre» — faceva ricopiare l'unica risposta possibile, e sembrava una
    // conferma da dare. Si va dritti agli orari, che il giorno lo dicono («Per
    // giovedì 24 dicembre a cena…»). Come per il turno unico.
    // Solo per le esperienze DA FESTA: per quelle di tutti i giorni un giorno
    // solo con posto è un caso (gli altri sono pieni), e chi ne voleva un
    // altro deve poterlo dire e sentirsi rispondere «pieno».
    if (giorni.length === 1 && esperienzaScelta(base) && !diTuttiIGiorni(esperienzaScelta(base))) {
      return scegliGiorno({ ...conE, persone, giorni, ...conServizio() }, giorni[0]);
    }
    salvaStato(db, telefono, 'giorno', { ...conE, ...giaDetti, persone, giorni, ...conServizio() });
    risposte.push(`${di('bot_t_giorno')}\n${elencoGiorni(giorni)}`);
    return esito;
  }

  // Il giorno scelto: i suoi turni, o «pieno»/«chiuso» con le alternative.
  // Lo usano il passo del giorno e chi il giorno l'ha detto insieme alle persone.
  function scegliGiorno(d, iso) {
    // Un giorno di festa in cui in chat non si prenota (vedi `festaNonInChat`):
    // anche a chi il menu l'aveva già scelto, o il giorno lo dice adesso.
    const chiusaInChat = festaNonInChat(iso);
    if (chiusaInChat) return festaChiusaInChat(chiusaInChat, d, iso, 'giorno');
    const turni = turniDisponibili(db, cfg, iso, d.persone, adesso, perEsperienza(d));
    if (!turni.length) {
      // ⚠️ Una FESTIVITÀ ha le sue esperienze. Chi ha scelto «business lunch»
      // e poi chiede Natale non deve sentirsi dire «scegli un altro giorno»:
      // quel giorno il locale c'è, è il menu che è un altro. Si lascia quella
      // scelta e si propongono quelle della festività (una sola si prende da
      // sé) — sempre che quel giorno ci sia posto.
      const festa = festivitaDelGiorno(cfg, iso);
      const scelta = esperienzaScelta(d);
      if (festa && festa.esperienze.length && scelta && !laNomina(festa, scelta)
          && turniDisponibili(db, cfg, iso, d.persone, adesso, {}).length) {
        const { esperienza, scelte, giorni, tentativi, ...resto } = d;
        return chiediEsperienza({ ...resto, giornoDetto: iso }, '', dico(`Per ${festa.nome} «${scelta.nome}» non c'è.`, `“${scelta.nome}” is not available for ${festa.nome}.`));
      }
      const alternativi = giorniDisponibili(db, cfg, d.persone, adesso, 5, perEsperienza(d));
      // Chiuso e pieno sono due cose diverse: in lista d'attesa si entra solo
      // per un giorno in cui il locale c'è e i posti no. Un giorno in cui
      // l'esperienza scelta non vale è «chiuso» per lei.
      const pieno = !(eChiuso(db, iso) || !turniAmmessi(cfg, iso, esperienzaScelta(d), turniDelGiorno(cfg, iso)).length);
      // Il locale quel giorno c'è, l'esperienza scelta no: «il business lunch
      // il sabato non c'è», non «siamo chiusi».
      const e = esperienzaScelta(d);
      const soloLei = !pieno && e && !eChiuso(db, iso) && turniDelGiorno(cfg, iso).length > 0;
      const frase = soloLei ? di('bot_t_esperienza_chiusa', { esperienza: e.nome, data: dataItaliana(iso), quando: quandoDetto(e) })
        : di(pieno ? 'bot_t_completo' : 'bot_t_chiuso', { data: dataItaliana(iso) });
      risposte.push(`${frase}\n${elencoGiorni(alternativi)}${pieno ? propostaAttesa(iso, '') : ''}`);
      salvaStato(db, telefono, 'giorno', { ...d, giorni: alternativi, ...(pieno && listaAttiva ? { attesaData: iso } : {}) });
      return esito;
    }
    return chiediServizio(PASSI_NUOVA, d, iso, turni, conServizio(d).servizio);
  }

  if (stato.passo === 'giorno') {
    // Il giorno chiesto un messaggio fa era pieno del tutto, e gli è stata
    // proposta la lista per QUEL giorno: «sì» è quello, non una data.
    if (dati.attesaData && vuoleLaAttesa()) {
      return mettiInLista({ persone: dati.persone, data: dati.attesaData, ora: '' });
    }
    // Se dell'elenco salvato non resta niente di buono, se ne rifà uno adesso:
    // meglio una lista nuova che una lista di giorni passati.
    const rimasti = giorniAncoraBuoni(dati.giorni, adesso);
    const proposti = rimasti.length ? rimasti
      : giorniDisponibili(db, cfg, dati.persone || 2, adesso, 5, perEsperienza());
    // Niente piu' scorciatoia «rispondi col numero della riga»: da quando le
    // date non sono piu' numerate, un «1» davanti a un elenco che contiene
    // «1 settembre» vuol dire quel giorno, non la prima riga.
    const iso = interpretaData(testo, adesso, { storti: true });
    // «Cena», dopo il «no» all'unico turno del pranzo: la cena di QUEL giorno,
    // che il bot gli ha offerto in fondo all'elenco dei giorni.
    if (!iso && dati.altroGiorno && servizioDetto(testo) === dati.altroGiorno.servizio) {
      const { altroGiorno, ...resto } = dati;
      const turni = turniDisponibili(db, cfg, altroGiorno.data, dati.persone, adesso, perEsperienza(dati));
      return proponiOrari('ora', { ...resto, servizio: altroGiorno.servizio }, altroGiorno.data, turni, altroGiorno.servizio);
    }
    if (!iso) {
      return nonCapito('giorno', dati, `${di('bot_t_giorno_no')}\n${elencoGiorni(proposti)}`);
    }
    // ⚠️ Una data lontanissima («10/09/2028») il bot la prendeva per buona e
    // segnava il tavolo: una riga che nessuno riguarderà mai, in un calendario
    // che si sfoglia a settimane. Oltre l'anno non si dice di no — la festa di
    // fine anno prenotata a gennaio è roba vera — ma la prende una persona,
    // che è chi può dire se il locale a quella data ci sarà ancora.
    if (oltreLOrizzonte(iso, adesso)) {
      // L'anno va detto: «domenica 10 settembre» per una data del 2028 sembra
      // il mese prossimo, e chi legge non capisce di cosa gli si stia parlando.
      risposte.push(di('bot_t_troppo_lontano', { data: `${dataItaliana(iso)} ${iso.slice(0, 4)}` }));
      esito.passaAUmano = true;
      azzeraStato(db, telefono);
      return esito;
    }
    // Ha scelto un giorno: l'offerta «scrivimi cena» valeva per quel messaggio.
    const { altroGiorno, ...senzaOfferta } = dati;
    return scegliGiorno(senzaOfferta, iso);
  }

  // La risposta a «pranzo o cena?». Chi risponde già con un orario o un turno
  // («20:00», «il secondo») ha saltato un passo, non sbagliato: lo legge il
  // passo dell'orario, qui sotto.
  if (stato.passo === 'servizio') {
    const chiesto = servizioDetto(testo);
    if (chiesto) return proponiOrari('ora', dati, dati.data, dati.turni || [], chiesto);
    if (!oraScelta(dati)) {
      return nonCapito('servizio', dati, di('bot_t_servizio_no', { data: dataItaliana(dati.data) }));
    }
    stato.passo = 'ora';
  }

  // ---------------------------------------------------------------------------
  //  Una correzione scritta DOPO aver scelto l'orario (23 dicembre 2026)
  // ---------------------------------------------------------------------------
  //  Alla domanda del nome e davanti al riepilogo il cliente ci ripensa: «siamo
  //  in 3», «alle 21:30», «meglio domenica», «anzi facciamo cena».
  //    • al NOME diventava il nome: «👤 Anzi Facciamo Cena», «👤 In Realtà
  //      Siamo In 4» — e la prenotazione restava quella sbagliata;
  //    • al RIEPILOGO era «non ho capito: scrivi SÌ o NO», e al secondo
  //      tentativo una persona del locale; «no, siamo in 3» buttava via tutto.
  //  Adesso: se quello che chiede c'è (stesso giorno e ora per più persone,
  //  un altro orario libero, un altro giorno alla stessa ora) si corregge, lo
  //  si DICE, e si torna dov'era — il nome, o il riepilogo da riconfermare.
  //  Se non c'è, si torna alla domanda dell'orario, che sa già dire perché
  //  (pieno, turno che non esiste, troppe persone) e cosa proporre.
  //  ⚠️ Al nome serve un segno in più: «Domenica» e «Sabato» sono anche nomi
  //  e cognomi. Un giorno o «cena» da soli lì restano il nome; valgono come
  //  correzione solo con una parola che corregge («anzi», «meglio»,
  //  «facciamo»…), o se c'è un orario o un numero di persone detto come tale.
  if (['nome', 'conferma', 'email'].includes(stato.passo) && dati.data && dati.ora && dati.persone && !dati.fuoriSala
      && !(stato.passo === 'email' && String(testo).includes('@'))) {
    const cambia = {};
    const personeNuove = personeDetteAllOra(testo);
    if (personeNuove && personeNuove !== Number(dati.persone)) cambia.persone = personeNuove;
    const giornoNuovo = giornoDettoAllOra(testo);
    if (giornoNuovo && giornoNuovo !== dati.data) cambia.data = giornoNuovo;
    const letta = oraScritta(testo);
    // Un'ora vera: coi minuti, o dopo «alle»/«ore». «3» da solo non lo è.
    // Letta come la legge il passo dell'orario: «alle 8», davanti ai turni
    // della sera, sono le 20:00 — e se è l'ora che ha già, non cambia niente.
    const oraDetta = letta && (letta.conMinuti || new RegExp(`\\b${PAROLE_DELL_ORA}\\s*\\d`).test(normalizza(testo)))
      ? (interpretaOra(testo, dati.turni || []) || `${String(letta.ore).padStart(2, '0')}:${String(letta.minuti || 0).padStart(2, '0')}`) : '';
    if (oraDetta && oraDetta !== dati.ora) cambia.ora = oraDetta;
    const servizioNuovo = servizioDetto(testo);
    if (!cambia.ora && servizioNuovo && servizioNuovo !== servizioDellOra(cfg, dati.data, dati.ora)) cambia.servizio = servizioNuovo;
    const corregge = /\b(?:anzi|meglio|invece|facciamo|cambi\w*|preferi\w+|spost\w+|piuttosto|ripensandoci|in realta|scusa\w*|sbagliato|volevo dire|intendevo|possiamo|potremmo|no)\b/.test(normalizza(testo));
    const vale = Object.keys(cambia).length > 0
      && (stato.passo !== 'nome' || cambia.persone || cambia.ora || corregge);
    // «A nome Bianchi», «il nome è Mario Rossi», «mi chiamo Anna»: davanti al
    // riepilogo è il nome da correggere. Si cambia quello e si rimostra tutto.
    // ⚠️ NON quando il nome l'abbiamo messo NOI (`nomeNostro`: il cliente
    // abituale, riconosciuto dal numero). Lì «a nome di Anna Bianchi» non
    // corregge un nome scritto male: dice che il tavolo è PER UN'ALTRA
    // PERSONA, e quella strada («nonSonoIoAlRiepilogo») chiede anche il suo
    // numero e segna la prenotazione come fatta per altri. Scavalcarla
    // metteva Anna sul tavolo col telefono di Marco, senza dirlo a nessuno.
    const nomeDetto = stato.passo === 'nome' || vale || dati.nomeNostro ? null
      : String(testo || '').trim().match(/^(?:(?:no|anzi|scusa|scusami|ok)[ ,.]+)*(?:(?:mettilo|mettila|metti|segna|segnalo|prenota|è|e) )?(?:a nome(?: di)?|il nome (?:è|e'|e|giusto è|corretto è)|mi chiamo|nome:)\s+(.{2,60})$/i);
    const nuovoNome = nomeDetto ? dividiNome(nomeDetto[1]) : null;
    if (nuovoNome && nuovoNome.nome) {
      const { nomeNostro, ...senza } = avanzato(dati);
      const prima = risposte.length;
      const r = vaiAlRiepilogo({ ...senza, nome: nuovoNome.nome, cognome: nuovoNome.cognome }, true);
      if (risposte.length > prima) risposte[prima] = `Va bene, ho corretto il nome 👍\n\n${risposte[prima]}`;
      return r;
    }
    if (vale) {
      const persone = cambia.persone || Number(dati.persone);
      const iso = cambia.data || dati.data;
      const ora = cambia.ora || dati.ora;
      const liberi = !cambia.servizio && persone >= num(cfg.bot_min_persone, 1) && persone <= personeMassimeBot(db, cfg)
        && !oltreLOrizzonte(iso, adesso) ? turniDisponibili(db, cfg, iso, persone, adesso, perEsperienza(dati)) : [];
      if (liberi.includes(ora)) {
        const d = { ...avanzato(dati), persone, data: iso, ora, turni: liberi, servizio: servizioDellOra(cfg, iso, ora), unico: undefined };
        const cosa = [cambia.persone ? quantiDetti(persone) : '',
          cambia.data ? dataItaliana(iso) : '', cambia.ora ? `${dico('alle', 'at')} ${oraColTurno(cfg, iso, ora)}` : ''].filter(Boolean).join(', ');
        const detto = dico(`Va bene, ho corretto: ${cosa} 👍`, `All right, I've updated it: ${cosa} 👍`);
        if (stato.passo === 'nome') {
          salvaStato(db, telefono, 'nome', d);
          risposte.push(`${detto}\n\n${di('bot_t_nome')}`);
          return esito;
        }
        const prima = risposte.length;
        const r = vaiAlRiepilogo(d, true);
        if (risposte.length > prima) risposte[prima] = `${detto}\n\n${risposte[prima]}`;
        return r;
      }
      // Non c'è così com'è: lo dice (e propone) il passo dell'orario. Chi era
      // già al riepilogo ci torna senza ridire nome e note (`daRiepilogo`).
      if (stato.passo !== 'nome') dati.daRiepilogo = true;
      delete dati.ora;
      delete dati.unico;
      stato.passo = 'ora';
    }
  }

  if (stato.passo === 'ora') {
    // Un messaggio fa gli è stato detto che il suo orario era pieno, e gli è
    // stata proposta la lista: «sì» vuol dire quello, non un orario.
    if (dati.attesaOra && vuoleLaAttesa()) return mettiInLista({ ...dati, ora: dati.attesaOra });
    // «Ti va bene il turno unico?» — sì è quello; no, un altro giorno.
    // ⚠️ IL GUASTO, visto dal titolare (19 ottobre 2026): «pranzo o cena?» →
    // «Pranzo» → «c'è un solo turno, ti va bene?» → «No» → i turni della
    // CENA, senza nemmeno dire «a cena». Il servizio l'aveva scelto lui: «no»
    // all'unico turno del pranzo vuol dire un altro pranzo, non la cena. Ora
    // si propongono i giorni con posto a quel servizio (senza quello appena
    // rifiutato), e in fondo, se quel giorno l'altro servizio ha posto, una
    // riga per chiederlo con una parola. L'esperienza resta.
    let ora = null;
    if (dati.unico) {
      const si = interpretaSiNo(testo);
      if (si === true) ora = dati.unico;
      if (si === false) {
        const suo = servizioDellOra(cfg, dati.data, dati.unico);
        const rifiutati = [...new Set([...(dati.rifiutati || []), `${dati.data} ${suo}`])];
        const altro = (dati.turni || []).find((o) => servizioDellOra(cfg, dati.data, o) !== suo);
        const altroServizio = altro ? servizioDellOra(cfg, dati.data, altro) : null;
        const offrireAltro = altroServizio && !rifiutati.includes(`${dati.data} ${altroServizio}`);
        // Il servizio scelto da lui (c'è un altro servizio nei turni solo se ha
        // scelto: sennò il turno unico era l'unico del giorno).
        const tranne = rifiutati.filter((r) => !altroServizio || r.endsWith(` ${suo}`)).map((r) => r.split(' ')[0]);
        const conServ = altroServizio
          ? giorniDisponibili(db, cfg, dati.persone, adesso, 5, { ...perEsperienza(), servizio: suo, tranne }) : [];
        const giorni = conServ.length ? conServ
          : giorniDisponibili(db, cfg, dati.persone, adesso, 5, { ...perEsperienza(), tranne: rifiutati.map((r) => r.split(' ')[0]) });
        // Nessun altro giorno, e nemmeno l'altro servizio di questo: vedi `nessunAltroGiorno`.
        if (!giorni.length && !offrireAltro) return nessunAltroGiorno(dati);
        salvaStato(db, telefono, 'giorno', { ...nomeEsperienza(), persone: dati.persone, giorni, rifiutati,
          ...(conServ.length ? { servizio: suo } : {}),
          ...(offrireAltro ? { altroGiorno: { data: dati.data, servizio: altroServizio } } : {}) });
        const testa = conServ.length ? di('bot_t_unico_no', { servizio: suo }) : di('bot_t_giorno');
        const coda = offrireAltro ? di('bot_t_unico_no_altro', { data: dataItaliana(dati.data), altro: altroServizio }) : '';
        risposte.push([`${testa}\n${elencoGiorni(giorni)}`, coda].filter((x) => String(x).trim()).join('\n\n'));
        return esito;
      }
    }
    // ⚠️ Un altro giorno o altre persone, scritti alla domanda dell'orario
    // (23 ottobre 2026): «giovedì 10 settembre», «meglio venerdì», «siamo in
    // 4». Prima ogni numero diventava un'ora («Alle 4 non abbiamo un turno»),
    // e un giorno a parole un «non ho capito». Si riparte da quel giorno, con
    // quelle persone: i suoi turni, o pieno/chiuso con le alternative. Il
    // giorno già scelto, ripetuto insieme all'ora («22 ottobre ore 20:30»),
    // non cambia niente: lì conta l'ora.
    // ⚠️ UN ORARIO SOLO nell'elenco, e il cliente risponde «sì» o «va bene»
    // (23 dicembre 2026): era «non ho capito quale orario», e al secondo «sì»
    // una persona del locale — per aver accettato l'unica proposta. Col turno
    // numerato c'era già la domanda («ti va bene?»); senza numeri l'elenco di
    // una riga restava senza risposta possibile se non ricopiarla.
    if (!ora && !dati.unico && !dati.attesaOra && interpretaSiNo(testo) === true) {
      const mostrati = turniDaMostrare(dati);
      if (mostrati.length === 1) ora = mostrati[0];
    }
    if (!ora && !ordinaleDi(testo)) {
      const giornoNuovo = giornoDettoAllOra(testo);
      const personeNuove = personeDetteAllOra(testo);
      const cambiaGiorno = !!giornoNuovo && giornoNuovo !== dati.data;
      if (cambiaGiorno || (personeNuove && personeNuove !== dati.persone)) {
        const { data, turni, unico, attesaOra, rifiutati, ...resto } = avanzato(dati);
        const iso = cambiaGiorno ? giornoNuovo : dati.data;
        if (personeNuove && personeNuove !== dati.persone) return passoPersone(personeNuove, iso, resto);
        if (oltreLOrizzonte(iso, adesso)) {
          risposte.push(di('bot_t_troppo_lontano', { data: `${dataItaliana(iso)} ${iso.slice(0, 4)}` }));
          esito.passaAUmano = true;
          azzeraStato(db, telefono);
          return esito;
        }
        // Con un orario che quel giorno c'è proprio («venerdì alle 21:15») si
        // prende, e lo si dice. Sennò i turni di quel giorno.
        const liberi = turniDisponibili(db, cfg, iso, resto.persone, adesso, perEsperienza(resto));
        const letta = oraScritta(testo);
        const esatta = letta && liberi.find((o) => o === `${String(letta.ore).padStart(2, '0')}:${String(letta.minuti).padStart(2, '0')}`);
        if (!esatta) return scegliGiorno(resto, iso);
        const prima = risposte.length;
        const r = dopoLOra({ ...resto, data: iso, turni: liberi, ora: esatta });
        const detto = di('bot_t_giorno_cambiato', { data: dataItaliana(iso), ora: oraColTurno(cfg, iso, esatta) });
        if (risposte.length > prima && detto.trim()) risposte[prima] = `${detto}\n\n${risposte[prima]}`;
        return r;
      }
    }
    if (!ora) ora = oraScelta(dati);
    if (!ora) {
      // Prima di dire «non ho capito»: forse ha capito benissimo, e quell'ora
      // semplicemente non c'è più. Non conta come equivoco — perché non lo è.
      const no = oraNonProposta(db, cfg, dati, testo);
      if (no) return rispondiOraNo(no, 'ora', dati);
      // «A pranzo?» non è un orario, ma non è nemmeno un equivoco: si
      // rispondono gli orari del pranzo.
      const chiesto = servizioDetto(testo);
      // ⚠️ «Cena» davanti agli orari della cena (dal titolare, 25 novembre
      // 2026): si rimandava lo stesso elenco, identico, come se non avesse
      // sentito. Gli orari sono già quelli: si dice di sì e si chiede quale.
      const mostrati = turniDaMostrare(dati);
      if (chiesto && mostrati.length && mostrati.every((o) => servizioDellOra(cfg, dati.data, o) === chiesto)) {
        risposte.push(`${di('bot_t_ora_gia_servizio', { servizio: chiesto })}\n${elencoTurni(mostrati, cfg, dati.data)}`.trim());
        return esito;
      }
      if (chiesto) return proponiOrari('ora', dati, dati.data, dati.turni || [], chiesto);
      const nonTrovata = oraSenzaTurno('ora', dati);
      if (nonTrovata) return nonTrovata;
      // ⚠️ «No» davanti all'elenco dei turni (19 ottobre 2026): nessuno di
      // quelli gli va. Prima era «non ho capito quale orario preferisci», e
      // contava come un equivoco. Si propone un altro giorno, senza questo.
      // Non dopo «vuoi che ti metta in lista?»: lì «no» vuol dire niente
      // lista, e i turni rimasti di quel giorno valgono ancora.
      if (!dati.attesaOra && interpretaSiNo(testo) === false) {
        return unAltroGiorno({ ...dati, rifiutati: [...new Set([...(dati.rifiutati || []), `${dati.data} ${dati.servizio || 'tutto'}`])] });
      }
      return nonCapito('ora', dati, `${di('bot_t_ora_no')}\n${elencoTurni(turniDaMostrare(dati), cfg, dati.data)}`);
    }
    // Ricontrollo: fra la proposta e la risposta può essersi riempito
    if (!ciStanno(db, cfg, dati.data, ora, dati.persone)) {
      const turni = turniDisponibili(db, cfg, dati.data, dati.persone, adesso);
      if (!turni.length) return tuttoPieno(dati, ora);
      salvaStato(db, telefono, 'ora', { ...dati, turni, ...(listaAttiva ? { attesaOra: ora } : {}) });
      risposte.push(`${dico('Quell\'orario si è appena riempito. Restano:', 'That time has just filled up. These are left:')}\n${elencoTurni(turni, cfg, dati.data)}${propostaAttesa(dati.data, ora)}`);
      return esito;
    }
    return conLaNotaDellOra(ora, 'ora', () => dopoLOra({ ...avanzato(dati), ora }));
  }

  // Da qui in poi la strada è la stessa per chi ha scelto un orario libero e
  // per chi, dalla lista d'attesa, ha detto SÌ a un posto liberato: si passa
  // dalle stesse domande (nome, telefono, note, email) e dallo stesso
  // riepilogo. Una strada sola, un modo solo di sbagliare.
  function dopoLOra(d) {
    const { attesaOra, daRiepilogo, ...avanti } = d;
    // Era già al riepilogo e ha corretto l'orario (vedi «Una correzione
    // scritta dopo aver scelto l'orario»): nome e note li ha già detti.
    if (daRiepilogo && avanti.nome) return vaiAlRiepilogo(avanti, true);
    // ⚠️ Se sappiamo già come si chiama, la domanda non si fa proprio: è il
    // punto di tutto. Si segna che il nome è stato messo da noi (`nomeNostro`),
    // perché al riepilogo va detto come correggerlo — a chi il nome l'ha
    // scritto lui quella riga non serve, ed è solo rumore.
    if (giaVisto && giaVisto.nome) {
      return dopoIlNome({ ...avanti, nome: giaVisto.nome, cognome: giaVisto.cognome, nomeNostro: true });
    }
    if (boolDi(cfg.bot_chiedi_nome)) {
      salvaStato(db, telefono, 'nome', avanti);
      risposte.push(di('bot_t_nome'));
      return esito;
    }
    return dopoIlNome(avanti);
  }

  // «Vuoi che ti avvisi se si libera un posto?» — dopo un giorno pieno del
  // tutto, quando non c'era nient'altro da proporre.
  if (stato.passo === 'attesa_offerta') {
    if (vuoleLaAttesa()) return mettiInLista(dati);
    // Una data è una risposta legittima a «vuoi scegliere un altro giorno?»:
    // si riparte dal passo del giorno con quella stessa frase.
    if (interpretaData(testo, adesso, { storti: true })) {
      salvaStato(db, telefono, 'giorno', { ...nomeEsperienza(dati), persone: dati.persone, giorni: [] });
      return elaboraMessaggio(db, telefono, testo, adesso, contesto);
    }
    if (interpretaSiNo(testo) === false) {
      risposte.push(di('bot_t_daccordo'));
      azzeraStato(db, telefono);
      return esito;
    }
    return nonCapito('attesa_offerta', dati, di('bot_t_attesa_proposta', { quando: quandoAttesa(dati.data, dati.ora) }));
  }

  // «Si è liberato un posto, lo vuoi?» — il messaggio l'ha mandato il server
  // (vedi chiDaAvvisareInAttesa), e qui arriva la risposta.
  if (stato.passo === 'attesa_libero') {
    const attesa = db.prepare('SELECT * FROM bot_attese WHERE id = ?').get(dati.attesaId);
    if (interpretaSiNo(testo) === false) {
      if (attesa) togliDallaAttesa(db, attesa.id, 'rinunciata');
      risposte.push(di('bot_t_attesa_rinuncia'));
      azzeraStato(db, telefono);
      return esito;
    }
    if (interpretaSiNo(testo) !== true) {
      return nonCapito('attesa_libero', dati, di('bot_t_attesa_libero',
        { quando: quandoAttesa(dati.data, dati.ora), persone: dati.persone, minuti: minutiAttesa }));
    }
    // ⚠️ Fra la proposta e il «sì» il posto può essere stato preso da chi ha
    // prenotato nel frattempo: si ricontrolla, e se non c'è più lo si dice —
    // e si resta in lista, in coda, senza far ricominciare da capo nessuno.
    if (!attesa || attesa.stato !== 'avvisata' || !ciStanno(db, cfg, dati.data, dati.ora, dati.persone)) {
      if (attesa) rimettiInAttesa(db, attesa.id, adesso);
      risposte.push(di('bot_t_attesa_ripieno'));
      azzeraStato(db, telefono);
      return esito;
    }
    return dopoLOra({ attesaId: attesa.id, persone: dati.persone, data: dati.data, ora: dati.ora,
      nome: dati.nome || '', cognome: dati.cognome || '' });
  }

  if (stato.passo === 'nome') {
    // ⚠️ «No» NON È UN NOME (23 dicembre 2026): a «A che nome segno il tavolo?»
    // un «no» diventava la prenotazione del signor «No», riepilogo compreso.
    // Chi lo scrive o non vuole dirlo o ci ha ripensato: gli si dice a cosa
    // serve il nome e come lasciar perdere — «lascia stare» chiude davvero
    // (vedi «vuoleRinunciare»).
    if (/^(?:no+|nope|no no|no grazie|non lo so|boh|nessuno|niente)$/.test(normalizza(testo).replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim())) {
      return nonCapito('nome', dati, dico('Per tenerti il tavolo mi serve un nome 🙂 Va bene anche solo il cognome.\nSe invece hai cambiato idea, scrivimi «lascia stare».',
        'To hold the table I need a name 🙂 Just the surname is fine too.\nIf you\'ve changed your mind, write “cancel”.'));
    }
    const { nome, cognome } = dividiNome(testo);
    if (!nome) {
      return nonCapito('nome', dati, di('bot_t_nome'));
    }
    return dopoIlNome({ ...avanzato(dati), nome, cognome });
  }

  // ⚠️ NON è il passo «nome» di sempre. Qui telefono e note ce li abbiamo già:
  // passare da `dopoIlNome` vorrebbe dire rifare tutte le domande a chi ha solo
  // corretto un nome — tre domande di castigo per aver detto «non sono io».
  // Si torna dritti al riepilogo, e le note non si richiedono.
  if (stato.passo === 'nome_nuovo') {
    const { nome, cognome } = dividiNome(testo);
    if (!nome) {
      return nonCapito('nome_nuovo', dati, di('bot_t_nome'));
    }
    return chiediNumeroAltro({ ...avanzato(dati), nome, cognome });
  }

  // «Per Anna, come l'altra volta?» — a chi da questo numero ha già prenotato
  // per qualcun altro. Un SÌ e ha finito; un nome nuovo e vale quello; un NO
  // e si chiede il nome come a chiunque.
  if (stato.passo === 'nome_altro') {
    const { proposto, ...resto } = dati;
    const scelta = interpretaSiNo(testo);
    if (scelta === true && proposto && proposto.nome) {
      const d = { ...avanzato(resto), nome: proposto.nome, cognome: proposto.cognome || '' };
      // Il numero dell'altra volta, se era davvero il suo, si tiene senza
      // richiederlo: è la seconda domanda in meno.
      if (proposto.telefono) return vaiAlRiepilogo({ ...d, telefono: proposto.telefono, perAltri: true }, true);
      return chiediNumeroAltro(d);
    }
    if (scelta === false) {
      salvaStato(db, telefono, 'nome_nuovo', resto);
      risposte.push(di('bot_t_nome'));
      return esito;
    }
    const { nome, cognome } = dividiNome(testo);
    if (!nome) {
      return nonCapito('nome_altro', dati, di('bot_t_nome'));
    }
    return chiediNumeroAltro({ ...avanzato(resto), nome, cognome });
  }

  // Il numero della persona per cui si prenota. Un SÌ, un NO, un «non ce
  // l'ho» vogliono dire la stessa cosa: lascia il mio. Non si insiste — una
  // prenotazione non si blocca per un numero che il figlio non vuole dare.
  if (stato.passo === 'telefono_altro') {
    if (interpretaSiNo(testo) !== null || nonCeLHa(testo)) return vaiAlRiepilogo(avanzato(dati), true);
    const numero = interpretaTelefono(testo);
    if (!numero) {
      return nonCapito('telefono_altro', dati, di('bot_t_telefono_no'));
    }
    return vaiAlRiepilogo({ ...avanzato(dati), telefono: numero }, true);
  }

  // «Non sono io» al riepilogo: si tiene tutto e si cambia solo la persona.
  // Tre strade, dalla più corta: il nome è già nella frase («è per Anna
  // Bianchi»); da questo numero si è già prenotato per qualcuno («per Anna,
  // come l'altra volta?»); sennò si chiede il nome. Da qui in poi la
  // prenotazione è PER UN ALTRO, e non cambia di chi è il telefono.
  function nonSonoIoAlRiepilogo(d, frase) {
    const { nomeNostro, nome, cognome, ...resto } = d;
    const detto = nomeDentro(frase);
    if (detto) return chiediNumeroAltro({ ...resto, nome: detto.nome, cognome: detto.cognome });
    const altri = altriNomiDi(db, telefono, contesto.numero);
    if (altri.length) {
      salvaStato(db, telefono, 'nome_altro', { ...resto, proposto: altri[0] });
      risposte.push(di('bot_t_nome_altro', { nome: [altri[0].nome, altri[0].cognome].filter(Boolean).join(' ') }));
      return esito;
    }
    salvaStato(db, telefono, 'nome_nuovo', resto);
    risposte.push(di('bot_t_nome'));
    return esito;
  }

  // Il numero della persona per cui si prenota resta sulla prenotazione e
  // nella scheda dei clienti: se poi è lei a scrivere, dal suo telefono, il
  // bot la riconosce col suo nome (vedi `ultimoNomeDi`).
  function chiediNumeroAltro(d) {
    salvaStato(db, telefono, 'telefono_altro', { ...d, perAltri: true });
    risposte.push(di('bot_t_telefono_altro', { nome: d.nome }));
    return esito;
  }

  if (stato.passo === 'telefono') {
    // «OK» vuol dire «richiamami su questo numero». Se non sappiamo qual è —
    // capita con certi indirizzi di WhatsApp — non si finge: si richiede.
    if (interpretaSiNo(testo) === true) {
      if (contesto.numero) return vaiAlRiepilogo({ ...avanzato(dati), telefono: contesto.numero });
      return nonCapito('telefono', dati, di('bot_t_telefono_no'));
    }
    const numero = interpretaTelefono(testo);
    if (!numero) {
      return nonCapito('telefono', dati, di('bot_t_telefono_no'));
    }
    return vaiAlRiepilogo({ ...avanzato(dati), telefono: numero });
  }

  // Dire «alle 20:00 siamo al completo» e poi rimandare la stessa lista di
  // prima sarebbe una presa in giro: la lista si rifà adesso, perché nel
  // frattempo può essere cambiata. E se non resta piu' niente, quel giorno è
  // pieno e va detto — non si tiene il cliente su una domanda senza risposte.
  function rispondiOraNo(no, passo, d, opzioni) {
    const turni = turniDisponibili(db, cfg, d.data, d.persone, adesso, opzioni);
    // La lista d'attesa si propone a chi sta PRENOTANDO e ha trovato pieno.
    // Non a chi sposta (ha già un tavolo) e non per un orario troppo vicino
    // (lì non si libera niente: è il preavviso).
    const conAttesa = passo === 'ora' && no.pieno;
    if (!turni.length) {
      if (conAttesa) return tuttoPieno(d, no.ora);
      risposte.push(di('bot_t_completo', { data: dataItaliana(d.data) }));
      azzeraStato(db, telefono);
      return esito;
    }
    // `avanzato` azzera il conto degli equivoci: qui ci si è capiti benissimo.
    // `attesaOra` ricorda quale orario era pieno: se al prossimo messaggio
    // dice «sì», è a quello che vuole essere messo in lista.
    salvaStato(db, telefono, passo, { ...avanzato(d), turni, ...(conAttesa && listaAttiva ? { attesaOra: no.ora } : {}) });
    // Gli orari che restano, del servizio scelto: chi ha detto «cena» e ha
    // trovato pieno non deve rileggersi tutto il pranzo.
    risposte.push(`${di(no.pieno ? 'bot_t_ora_piena' : 'bot_t_ora_tardi', {
      ora: no.ora, data: dataItaliana(d.data),
    })}\n${elencoTurni(turniDaMostrare({ ...d, turni }), cfg, d.data)}${conAttesa ? propostaAttesa(d.data, no.ora) : ''}`);
    return esito;
  }

  function dopoIlNome(d) {
    if (boolDi(cfg.bot_chiedi_telefono)) {
      salvaStato(db, telefono, 'telefono', d);
      risposte.push(di('bot_t_telefono'));
      return esito;
    }
    return vaiAlRiepilogo(d);
  }

  if (stato.passo === 'note') {
    // ⚠️ «Sì» da solo (dal titolare, 25 novembre 2026: nel riepilogo usciva
    // «📝 Note: sì», e l'allergia vera non la sapeva nessuno). Si chiede quale,
    // una volta; se torna un altro «sì» si va avanti, la nota dice com'è andata
    // e lo vede una persona.
    if (soloUnSi(testo)) {
      if (!dati.notaChiesta) {
        salvaStato(db, telefono, 'note', { ...dati, notaChiesta: true });
        risposte.push(di('bot_t_note_quale'));
        return esito;
      }
      esito.passaAUmano = true;
      const { notaChiesta, ...resto } = dati;
      return vaiAlRiepilogo({ ...resto, note: 'Allergia o richiesta da chiarire: ti contattiamo noi' }, true);
    }
    // ⚠️ NON «interpretaSiNo»: qui la domanda non è da sì o no. Vedi «soloUnNo».
    const note = notaDaScrivere(testo, cfg);
    if (dati.notaChiesta) delete dati.notaChiesta;
    if (note) {
      // ⚠️ La frase è la STESSA per qualunque nota, e non conferma mai niente.
      // Prima dipendeva dal riconoscere una domanda, e bastava un «ho bisogno di
      // una torta» per tornare al silenzio — cioè al «sì» implicito. Adesso il
      // bot dice sempre e solo quello che è vero: me la sono segnata, la vedono
      // loro, e se c'è da confermare qualcosa lo confermano loro. Va bene per
      // un'allergia (non c'è niente da confermare) come per una torta.
      risposte.push(di('bot_t_nota_domanda'));
      // L'avviso al personale invece SÌ che si sceglie: una notifica in più per
      // un'allergia costa poco, una richiesta che non arriva a nessuno costa un
      // cliente che aspetta una risposta che non arriverà.
      if (eUnaRichiesta(note, cfg)) esito.passaAUmano = true;
    }
    // La prenotazione va avanti comunque: è a un passo dalla fine, e fermarla
    // qui sarebbe peggio del silenzio.
    return vaiAlRiepilogo({ ...dati, note }, true);
  }

  function vaiAlRiepilogo(d, saltaNote) {
    if (boolDi(cfg.bot_chiedi_note) && !saltaNote) {
      salvaStato(db, telefono, 'note', d);
      risposte.push(di('bot_t_note'));
      return esito;
    }
    // ⚠️ Con l'email accesa, il riepilogo NON chiede più «scrivi SÌ»: chiede
    // l'email, e scriverla è la conferma. Una domanda sola invece di due —
    // ogni passo in più è gente che si ferma a metà e non torna.
    // ⚠️ Chi deve PAGARE dà l'email anche dove il locale non la chiede (24
    // novembre 2026): il collegamento per pagare gli arriva lì, col pulsante.
    // Solo se l'email di riepilogo è accesa: sennò non c'è nessuna email da
    // mandare, e il collegamento va in chat come sempre.
    const sceltaQui = (soloIlTavolo(cfg, d.data) ? '' : nomeEsperienza(d).esperienza) || '';
    const emailPerPagare = boolDi(cfg.bot_email_attiva) && serveIlPagamento(cfg, d.persone, sceltaQui);
    const conEmail = boolDi(cfg.bot_chiedi_email) || emailPerPagare;
    salvaStato(db, telefono, conEmail ? 'email' : 'conferma', d);
    // ⚠️ La NOTA va nel riepilogo. Il cliente scriveva «siamo con un bimbo» e
    // poi non la vedeva scritta da nessuna parte: l'unico modo che ha di
    // accorgersi se è stata capita male è rileggerla. La riga sparisce da sola
    // quando non c'è niente da segnalare.
    const valoriRiepilogo = {
      ...valori,
      // L'orario col suo turno e la fine: «19:30 (1° turno, fino alle 21:00)».
      data: dataItaliana(d.data), ora: oraDellaPrenotazione(cfg, d), persone: d.persone,
      quanti: quantiDetti(d.persone),
      nome: [d.nome, d.cognome].filter(Boolean).join(' ') || '—',
      cognome: d.cognome || '',
      telefono: d.telefono || '',
      note: d.note || '',
      // Con più locali, anche il locale: «RO bistrot», «REAR Restaurant · Business lunch».
      esperienza: [d.fuoriSala ? d.localeScelto : (conLocali && localePrincipale ? localePrincipale.nome : ''),
        (soloIlTavolo(cfg, d.data) ? '' : nomeEsperienza(d).esperienza) || ''].filter(Boolean).join(' · '),
    };
    // ⚠️ La riga per correggere il nome esce SOLO se il nome l'abbiamo messo
    // noi. A chi l'ha appena scritto non serve, ed è solo rumore in fondo a un
    // riepilogo che si legge di fretta.
    const coda = d.nomeNostro ? (cfg.bot_t_nome_nostro || '') : '';
    risposte.push(riempi(
      senzaRigheVuote(conEsperienza(colTelefono(conEmail ? cfg.bot_t_email : cfg.bot_t_riepilogo, d.telefono), valoriRiepilogo.esperienza), valoriRiepilogo) + coda,
      valoriRiepilogo,
    ));
    return esito;
  }

  if (stato.passo === 'email') {
    // ⚠️ Anche qui «non sono io» PRIMA di tutto. Con la domanda dell'email
    // accesa il riepilogo non si conferma con un SÌ ma scrivendo l'indirizzo:
    // senza questo ramo chi deve correggere il nome resterebbe con il solo NO,
    // che gli cancella persone, giorno e ora. Stessa via di «conferma».
    if (dati.nomeNostro && nonSonoIo(testo, cfg)) return nonSonoIoAlRiepilogo(dati, testo);
    // «NO» resta la via d'uscita: chi ha cambiato idea non dev'essere
    // costretto a dare un indirizzo per potersene andare.
    if (interpretaSiNo(testo) === false) {
      risposte.push(di('bot_t_rinuncia'));
      chiudi();
      return esito;
    }
    const scritta = String(testo || '').trim();
    // ⚠️ Chi scrive «SÌ» per abitudine non ha sbagliato: fino a ieri era quella
    // la parola. Gli si dice solo cosa manca, e NON gli si conta un equivoco —
    // se no due «sì» di fila lo mandano a parlare con una persona per aver
    // fatto la cosa che il bot gli chiedeva prima.
    if (interpretaSiNo(scritta) === true) {
      salvaStato(db, telefono, 'email', dati);
      risposte.push(di('bot_t_email_no'));
      return esito;
    }
    if (!EMAIL_SEMPLICE.test(scritta)) {
      return nonCapito('email', dati, di('bot_t_email_no'));
    }
    return scrivilaInArchivio({ ...avanzato(dati), email: scritta.slice(0, 120) });
  }

  if (stato.passo === 'conferma') {
    // ⚠️ «Non sono io» PRIMA del sì/no. Il nome l'abbiamo messo noi, e il caso
    // vero è il telefono di casa: il figlio prenota per la madre. Senza questo
    // ramo l'unica via sarebbe «NO», che butta via persone, giorno e ora e lo
    // rimanda all'inizio — cioè la comodità si rovescia in un fastidio.
    // Si tiene tutto il resto e si chiede SOLO il nome.
    if (dati.nomeNostro && nonSonoIo(testo, cfg)) return nonSonoIoAlRiepilogo(dati, testo);
    const scelta = interpretaSiNo(testo);
    if (scelta === null) {
      return nonCapito('conferma', dati, dico('Non ho capito: scrivi SÌ per confermare o NO per annullare.', 'I didn\'t understand: write YES to confirm or NO to cancel.'));
    }
    if (scelta === false) {
      risposte.push(di('bot_t_rinuncia'));
      chiudi();
      return esito;
    }
    return scrivilaInArchivio(dati);
  }

  // La prenotazione finisce in archivio da due strade — il «SÌ» di sempre e
  // l'email — e la scrittura è una sola: sdoppiarla vorrebbe dire due modi di
  // sbagliare, e uno dei due lo si scoprirebbe tardi.
  function scrivilaInArchivio(d) {
    // Ultimo controllo prima di scrivere: due clienti possono aver confermato
    // lo stesso ultimo posto mentre scrivevano.
    // Un altro locale ha i suoi coperti, non i tavoli di qui (vedi «I locali»).
    const altro = d.fuoriSala ? altroLocaleDi(cfg, d.localeScelto) : null;
    const posto = d.fuoriSala ? { ok: !!altro && postiAltroLocale(db, altro) >= d.persone }
      : postoPer(db, cfg, d.data, d.ora, d.persone);
    // Il bistrot pieno mentre scriveva: «al completo», e la domanda «dove?» —
    // non «vuoi un altro giorno?», che per lui non c'è.
    if (!posto.ok && altro && conLocali) return altroLocalePieno(altro);
    if (!posto.ok) {
      risposte.push(di('bot_t_completo', { data: dataItaliana(d.data) }));
      azzeraStato(db, telefono);
      esito.passaAUmano = true;
      return esito;
    }
    // ⚠️ Il recapito c'è anche quando non lo si è chiesto: il cliente sta
    // scrivendo da quel numero. Prima, con la spunta spenta, andava perduto e
    // in sala restava un tavolo senza telefono.
    //
    // Quello DETTATO viene prima di quello della chat, e non è un dettaglio:
    // chi prenota per un amico scrive dal proprio WhatsApp ma detta il numero
    // dell'amico — ed è quello il recapito buono per quel tavolo.
    const recapito = d.telefono || numeroDallaChat(telefono);
    // Il pagamento decide con quale stato NASCE la prenotazione. Con l'importo
    // a zero — o il pagamento spento — nasce confermata, come è sempre stato.
    // L'esperienza che finisce sulla prenotazione decide anche il conto: se ha
    // un pagamento suo vale quello, sennò la regola generale.
    const scelta = (soloIlTavolo(cfg, d.data) ? '' : nomeEsperienza(d).esperienza) || '';
    const conti = importoDaPagare(cfg, d.persone, scelta);
    // ⚠️ Due domande, non una. `daPagare` dice che c'è un importo e quindi un
    // collegamento da mandare; `blocca` dice se il tavolo resta sospeso nel
    // frattempo. Con il pagamento FACOLTATIVO la prima è vera e la seconda no:
    // il cliente riceve il collegamento, ma il tavolo è già suo.
    const daPagare = serveIlPagamento(cfg, d.persone, scelta);
    const blocca = bloccaLaPrenotazione(cfg, d.persone, scelta);
    const info = db.prepare(
      'INSERT INTO prenotazioni (telefono, nome, cognome, data, ora, persone, note, telefono_contatto, email, '
      + 'per_altri, tavolo, esperienza, locale_scelto, fuori_sala, stato, importo_dovuto, importo_totale, pagamento_scade_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(telefono, d.nome || '', d.cognome || '', d.data, d.ora, d.persone,
          d.note || '', recapito, d.email || '', d.perAltri ? 1 : 0, '', scelta,
          // Il locale: quello scelto, o — se il titolare li ha nominati — quello di sempre.
          d.fuoriSala ? d.localeScelto : (localePrincipale ? localePrincipale.nome : ''), d.fuoriSala ? 1 : 0,
          blocca ? 'attesa_pagamento' : 'confermata',
          // Gli importi si scrivono comunque: anche una caparra facoltativa è
          // un conto che il locale deve poter vedere e ritrovare.
          daPagare ? conti.adesso : 0, daPagare ? conti.totale : 0,
          // ⚠️ Senza scadenza NON scade: è questa riga, e solo questa, a tenere
          // fuori le prenotazioni facoltative da `liberaScadute`. Scriverci
          // un'ora «tanto è confermata» vorrebbe dire fidarsi di un filtro che
          // sta in un altro file.
          blocca ? scadenzaPagamento(cfg, adesso) : null);
    const nata = db.prepare('SELECT * FROM prenotazioni WHERE id = ?').get(info.lastInsertRowid);
    esito.prenotazione = nata;
    // La riga in lista d'attesa è servita — sia che il tavolo venga da un posto
    // liberato, sia che il cliente abbia prenotato per conto suo lo stesso
    // giorno per cui stava aspettando.
    esceDallaLista(db, telefono, nata.data, nata.id);
    if (daPagare) {
      // Il link non c'è ancora: lo mette chi sa parlare con Stripe (il server),
      // che è anche l'unico a sapere se ci è riuscito. Qui si prepara tutto il
      // resto, così il messaggio è già scritto e manca solo l'indirizzo.
      const valori = {
        data: dataItaliana(d.data), ora: d.ora, persone: d.persone,
        nome: d.nome || '', cognome: d.cognome || '',
        importo: euro(conti.adesso),
        resto: conti.resto > 0 ? restoDetto(euro(conti.resto)) : '',
        scadenza: oreEMinuti(nata.pagamento_scade_at),
      };
      esito.daPagare = {
        id: nata.id,
        importo: conti.adesso,
        resto: conti.resto,
        scade: nata.pagamento_scade_at,
        obbligatorio: blocca,
        testo: di(blocca ? 'bot_t_pagamento' : 'bot_t_caparra', valori),
        // Quello da mandare se l'email col pulsante parte davvero (lo decide
        // il server, dopo averla spedita). Vuoto senza indirizzo o con l'email
        // spenta: lì il collegamento va in chat.
        testoEmail: d.email && boolDi(cfg.bot_email_attiva)
          ? di(blocca ? 'bot_t_pagamento_email' : 'bot_t_caparra_email', { ...valori, email: d.email }) : '',
        // ⚠️ Il ripiego per quando Stripe non risponde, e vale SOLO col
        // pagamento facoltativo: lì il tavolo è già prenotato, e lasciare il
        // cliente con un «sto preparando il collegamento» gli farebbe credere
        // di essere ancora in sospeso per una caparra che poteva non versare.
        // Col pagamento obbligatorio il ripiego non c'è, ed è giusto: lì la
        // prenotazione È sospesa davvero.
        ripiego: blocca ? '' : di('bot_t_conferma', {
          data: dataItaliana(d.data), ora: d.ora, persone: d.persone,
          nome: d.nome || '', cognome: d.cognome || '', email: d.email || '',
        }),
      };
      azzeraStato(db, telefono);
      return esito;
    }
    risposte.push(di('bot_t_conferma', {
      data: dataItaliana(d.data), ora: d.ora, persone: d.persone,
      nome: d.nome || '', cognome: d.cognome || '', email: d.email || '',
    }));
    azzeraStato(db, telefono);
    return esito;
  }

  // Passo sconosciuto: si riparte pulito invece di restare incastrati
  azzeraStato(db, telefono);
  annotaNonCapita(db, testo);
  esito.passaAUmano = true;
  return esito;
}

// ---------------------------------------------------------------------------
//  Orari di apertura, per decidere il testo del «non ho capito»
// ---------------------------------------------------------------------------
//  Promettere «rispondiamo subito» alle 3 di notte è una bugia che il cliente
//  si ricorda.

function eOrarioAvvisi(cfg, adesso) {
  const ora = adesso.getHours() * 60 + adesso.getMinutes();
  return ora >= inMinuti(cfg.bot_avvisi_da) && ora <= inMinuti(cfg.bot_avvisi_a);
}

// ⚠️ L'orario da solo non basta: dice a che ORA si legge il telefono, non se
// oggi c'è qualcuno. Nel giorno di riposo, alle 15:00, si è dentro la finestra
// e non c'è nessuno — e il cliente si sentiva promettere «ti risponderà appena
// possibile» da una sala vuota.
function qualcunoLegge(db, cfg, adesso) {
  if (!eOrarioAvvisi(cfg, adesso)) return false;
  const oggi = comeData(adesso);
  return turniDelGiorno(cfg, oggi).length > 0 && !eChiuso(db, oggi);
}

// Quando il telefono tornerà a essere guardato, detto a parole: «oggi»,
// «domani», «lunedì». Serve a non lasciare il cliente con un'ora senza giorno:
// «dalle 09:00» scritto la domenica sera di un locale chiuso il lunedì vuol
// dire martedì, e chi legge capisce domani.
function prossimaLettura(db, cfg, adesso = new Date()) {
  const da = inMinuti(cfg.bot_avvisi_da);
  const a = inMinuti(cfg.bot_avvisi_a);
  const ora = adesso.getHours() * 60 + adesso.getMinutes();
  for (let i = 0; i < 8; i++) {
    const giorno = piuGiorni(adesso, i);
    const iso = comeData(giorno);
    if (!turniDelGiorno(cfg, iso).length || eChiuso(db, iso)) continue;
    // Oggi vale solo se la finestra deve ancora cominciare: se è già passata,
    // la prossima lettura è un altro giorno.
    if (i === 0 && ora > a) continue;
    const quando = i === 0 ? dico('oggi', 'today') : i === 1 ? dico('domani', 'tomorrow') : dico(NOMI_GIORNI[giorno.getDay()], `on ${GIORNI_INGLESI[giorno.getDay()]}`);
    return { quando, ora: cfg.bot_avvisi_da || '09:00' };
  }
  // Nessun giorno di apertura nei prossimi otto: meglio non inventare un giorno.
  return { quando: dico('alla riapertura', 'when we reopen'), ora: cfg.bot_avvisi_da || '09:00' };
}

module.exports = {
  mettiInAttesa, listaDAttesa, togliDallaAttesa, toglieDaTutteLeAttese, rimettiInAttesa, esceDallaLista,
  chiDaAvvisareInAttesa, scadenzeDellaAttesa, ATTESE_APERTE,
  preparaDatabase,
  // L'inglese (vedi il capitolo «L'inglese»)
  FRASI_INGLESI, frasiInglesi, linguaDelMessaggio, linguaDellaChat, linguaRicordata, daInglese, conLingua, nellaLinguaDi, dico, restoDetto,
  PREDEFINITI,
  TESTI_SUPERATI,
  config,
  leggi,
  scrivi,
  normalizza,
  interpretaPersone,
  interpretaData,
  interpretaOra,
  eventiAccesi, parlaDiEventi, statisticheEventi, linkDiMenu, festeColLink, parlaDiFeste,
  chiamataRicevuta, chiamataRisposta, statisticheChiamate,
  nomeDelFileMenu, orariDelGiorno,
  festivitaValide, erroriFestivita, festivitaDi, festivitaDelGiorno, soloIlTavolo,
  interpretaSiNo, soloUnNo, notaDaScrivere, eSoloUnaCortesia, eRispostaAutomatica, nonChiedeNiente, eUnaRichiesta, senzaRigheVuote, elencoParole,
  interpretaTelefono,
  colTelefono,
  nomeInSala,
  ultimoNomeDi, altriNomiDi,
  segnaBasta,
  haDettoBasta,
  dividiNome,
  comeData,
  piuGiorni,
  dataItaliana, giorniCorti,
  dataBreve,
  turniDelGiorno,
  turniValidi,
  MENU_AL_TAVOLO,
  nonSceglieIlMenu,
  fineDellaFascia,
  oraDetta,
  fasceDi, fasceValide, fasceDaiTurni, slotValidi, slotDi, slotDelGiorno, fasceDelGiorno, fineDelTavolo, passoDi, giriDelGiorno, FASCE_PER_GIORNO,
  servizioDellOra, servizioDetto, servizioPerOrario, elencoTurni, SERVIZI, turnoDellOra, numeroDaDire, rigaTurno, oraColTurno, arrivoDetto, fasciaDetta, ordinaleDi, interpretaTurno,
  tavoliDi, nomiSaleAParte, saleAParte, sedutoAParte, usaTavoli, capienzaDi, tavoliPresiNelGiorno, trovaTavolo, postoPer, ciStanno, gruppoMassimo, tavoliLiberi,
  chiTieneIlTavolo, chiaveTavolo, riepilogoDelGiorno, numeroDelTurno, tavoloCheResta, daAssegnare, tavoliPresiPer, minimoDi, adattoA, personeMassimeBot, prenotazioniSovrapposte, POSTI_MASSIMI_TAVOLO,
  importoDaPagare, regolaDelPagamento, pagamentoInUso,
  serveIlPagamento,
  pagamentoObbligatorio,
  bloccaLaPrenotazione,
  scadenzaPagamento,
  minutiPerPagare,
  inCentesimi,
  euro,
  MINIMO_ADDEBITO,
  MINUTI_MINIMI,
  MINUTI_MASSIMI,
  liberaScadute,
  segnaPagata,
  oreEMinuti,
  chiaveStripe,
  comeOrario,
  bloccoPagamento,
  fattiDelPagamento,
  consensoDetto,
  domandaDelConsenso,
  comeNome,
  chiedeIlCollegamento,
  STATI_VIVI,
  dentro,
  STATI_TOCCABILI,
  numeroDallaChat,
  oltreLOrizzonte,
  turniDisponibili,
  giorniDisponibili,
  copertiOccupati,
  postiLiberi,
  elaboraMessaggio,
  statoDi,
  azzeraStato,
  zittisci,
  eMuto, segnaPersona, personaAnnunciata, scordaPersona,
  eOrarioAvvisi, qualcunoLegge, prossimaLettura,
  eSaluto,
  eSalutoStorto,
  distanzaParole,
  salutoOra,
  cercaFaq,
  annotaNonCapita,
  riempi, chiedeIlMenu, qualeMenu, menuAttivi, senzaLaRigaDelLink, oraScritta, DOMANDA_DOPO_IL_MENU, annotaMenu, statisticheMenu,
  esperienzeValide, esperienzeDi, esperienzaDi, quandoDetto, giorniDetti, elencoEsperienze, interpretaEsperienza, ammessoPer, turniAmmessi, conEsperienza, ESPERIENZE_MASSIME,
  dateRaddrizzate, esempioPer, parolaVicina,
  tettoRisposte, risposteDiOggi,
  menuDellEsperienza, esperienzaNominata, esperienzeNominate, FILE_MENU_ESPERIENZA,
  esperienzeScritte, serviziAperti,
  localiValidi, erroriLocali, localiDi, altroLocaleDi, altroLocaleAperto, localiDaProporre, postiAltroLocale,
  oraDellaPrenotazione, nomiDeiLocali, sceltaDeiLocali, interpretaLocale, LOCALI_MASSIMI,
  orariDetti, chiedeGliOrari, valeIlGiorno,
  prenotazioneFutura,
  elencoPrenotazioni,
  elencoTutte,
  elaboraMessaggioSala,
  salaInCorso,
  num,
  boolDi,
  eSoloDaccordo, diceCheTarda, personeSenzaNumero,
  conversazioneScaduta, giorniAncoraBuoni,
  riapreConUnSaluto, daRichiamare, segnaRichiamata, daLasciareAndare, lasciaAndare,
  minutiFermi, PASSI_CHE_RIAPRONO, COSA_MANCA, eSimulatore, orariDellEsperienza, nomeConTitolo, rinominaPersona, dimenticaPersona, vuoleRinunciare,
  vuoleCambiareEsperienza, vuoleTornareIndietro,
  prenotazioniDellaPersona, schedaPersona, elencoPersone,
  reportPrenotazioni, giorniFra, NOMI_SETTIMANA,
  interpretaGiorni,
  giornoBloccato, eBloccato, eChiuso, ePieno, servizioPieno, giorniPieni, vociPiene, calendarioPieni, serviziDelGiorno, segnaPieno, togliPieno,
  inMinuti,
};
