# Guida alla conversione per Moodle (TinyMCE)

I capitoli del corso si scrivono in Markdown. Uno script li converte nell'HTML da incollare nell'editor TinyMCE di Moodle, applicando la grafica descritta in questa guida. **Il Markdown è l'unica sorgente**: l'HTML si rigenera, non si modifica a mano.

## Uso rapido

Serve Node.js 22 LTS. Nella cartella principale della repository, la prima volta:

```bash
npm install
```

Per convertire tutto il corso:

```bash
npm run convert
```

Per convertire una sola cartella o un solo capitolo:

```bash
npm run convert -- --source Day_03_State_Events
```

```bash
npm run convert -- --source Day_01_React_Fundamentals/03_JSX.md
```

Il risultato è in `tinymce-html/`, con la stessa struttura delle cartelle del corso e un file `.html` per ogni `.md`. La cartella è ignorata da Git: si rigenera quando serve.

Vengono convertiti i capitoli delle cartelle `Day_*` ed `Extra_*` e la mappa del corso (`COURSE_MAP.md`). Gli altri documenti della repository non fanno parte del corso.

### Pubblicazione automatica su Moodle

Con Microsoft Edge installato:

```bash
npm run publish
```

Lo script converte sempre i Markdown selezionati prima di pubblicare, quindi non serve eseguire `convert` separatamente. Avvialo in un terminale interattivo di VS Code; accedi nella finestra Edge con un account abilitato alla modifica, completa l'eventuale accesso Azure e premi Invio nel terminale. Lo script apre la sezione dopo la conferma; la sessione non viene salvata.

Per evitare che Moodle trasformi i tag della colorazione in testo all'interno del codice, la pubblicazione automatica genera blocchi senza colorazione sintattica e racchiude il contenuto in `<span class="nolink">`, riconosciuto dai filtri standard Moodle per evitare i collegamenti automatici nel codice. Conserva codice, indentazione, pannelli, accordion e pulsante Copy. La conversione manuale con `npm run convert` continua a generare codice colorato; entrambi i comandi riscrivono i rispettivi HTML in `tinymce-html/`.

La configurazione `PUBLISH` in `scripts/publish-course.mjs` seleziona i moduli e i capitoli e associa ogni giorno all'ID della sezione Moodle. `days: []` seleziona tutti i giorni, `days: false` nessuno; `extras` elenca le cartelle Extra da pubblicare (`[]` non ne seleziona). `chapters: {}` seleziona tutti i capitoli dei moduli scelti. Ad esempio, `days: [0, 2]` e `chapters: { "00": [1, 6], "Extra_Legacy_React": [1, 2] }` limitano il Day 0 e l'Extra indicato, se selezionato. I titoli dei moduli e il loro abbinamento con le cartelle sono ricavati da `COURSE_MAP.md`.

**Attenzione:** per un giorno completo lo script elimina tutte le attività della sezione, inclusi quiz, consegne e H5P, con i relativi dati degli studenti e allegati. Con una selezione parziale sostituisce solo le pagine corrispondenti ai capitoli selezionati, lasciando intatte le altre attività. Lo script si interrompe se deve eliminare una sottosezione. Prima di procedere elenca le attività e le sezioni senza corrispondenza e richiede di digitare `SOSTITUISCI` nel terminale. Le attività e le sezioni approvate vengono eliminate **prima** di creare le nuove pagine; se l'esecuzione si interrompe, alcune lezioni potrebbero non essere disponibili fino al completamento di una nuova esecuzione. Le pagine ricreate hanno nuovi URL; collegamenti esterni alle pagine precedenti devono essere aggiornati.

Ad ogni pubblicazione lo script confronta tutte le sezioni Moodle con tutti i moduli Day/Extra presenti in `COURSE_MAP.md` e nella repository, non solo con i moduli selezionati. Le sezioni senza corrispondenza vengono elencate nella conferma e, se approvate, eliminate con le relative attività e i dati studenti. I Day locali sono riconosciuti tramite gli ID configurati in `PUBLISH.sections`, così una sezione Day non viene considerata estranea solo perché conserva un vecchio titolo. Per gli Extra selezionati lo script usa una sezione esistente con il titolo esatto di `COURSE_MAP.md` oppure crea e rinomina una nuova sezione dopo l'eventuale conferma delle eliminazioni e prima di eliminarle. Se il titolo è duplicato o coincide con una sezione Day, la pubblicazione si interrompe. Se la creazione o la rinomina non può essere verificata, controlla il corso e l'eventuale ID segnalato prima di riprovare, per evitare duplicati. Anche per gli Extra la sostituzione completa elimina tutte le attività e i relativi dati; la selezione parziale sostituisce solo le pagine selezionate.

Lo script attende l'inizializzazione JavaScript di Moodle prima di eliminare le attività. Se Moodle naviga a una pagina inattesa o non conferma l'eliminazione, la pubblicazione si interrompe senza ripetere automaticamente l'operazione; controlla la pagina Moodle prima di riprovare. Dopo un'interruzione, rieseguire la pubblicazione ricrea anche le lezioni già eliminate, previa nuova conferma dell'elenco aggiornato.

La configurazione attiva usa `resume: false`: per ogni giorno completo selezionato, tutte le attività della sezione vengono elencate e, dopo la conferma, eliminate prima di ricreare solo i capitoli presenti nella repository. Questo include eventuali pagine obsolete o non mappate, quiz, consegne e H5P, con i relativi dati studenti e allegati.

Per riprendere intenzionalmente una pubblicazione interrotta senza eliminare le pagine già ricreate, impostare temporaneamente `resume: true` in `PUBLISH` e pubblicare moduli completi. La ripresa conserva le pagine presenti solo se sono capitoli locali in ordine e i loro ID corrispondono a `moodle-links.json`; si interrompe se incontra attività non riconosciute. Crea le pagine mancanti e aggiorna tutte le lezioni selezionate. Riportare `resume: false` per la normale sostituzione. L'ID di una pagina appena salvata viene scritto nella mappa prima della verifica; se la verifica o la scrittura della mappa fallisce, controllare manualmente la pagina e la mappa prima di scegliere la modalità di ripresa.

I checkpoint vengono ricreati dalle cartelle `repositories/` e caricati come file allegati alla pagina dei checkpoint. Prima dell'invio lo script verifica che il file corretto sia allegato al modulo attivo; gli errori del file picker vengono riportati con il nome dell'archivio. I riferimenti `@@PLUGINFILE@@` negli HTML generati richiedono il caricamento dei file su Moodle: non sono link utilizzabili aprendo l'HTML direttamente sul computer.

Lo script controlla titoli, blocchi di codice, pulsanti e script Copy dopo il salvataggio. Se la verifica fallisce, riporta il tipo di differenza, il primo elemento diverso e i conteggi: non ignora contenuti alterati dalla sanitizzazione Moodle. I link non presenti in `moodle-links.json` restano testo: controlla il report di conversione e completa le mappature prima di rigenerare e ripubblicare.

Per diagnosticare una pagina già salvata senza crearla, modificarla o eliminarla, usa il file Markdown associato alla sua voce in `moodle-links.json`, ad esempio:

```powershell
npm run publish -- --verify-saved "Day_08_Advanced_Hooks_Architecture\03_Service_Layer_e_Error_Boundary.md"
```

Il comando accede alla pagina mappata e confronta l'HTML locale già generato, senza rigenerarlo o modificare la mappa. Per confrontare esattamente l'ultimo tentativo non eseguire un'altra conversione nel frattempo. In caso di differenza segnala la posizione e il testo circostante; l'accesso a Moodle è comunque necessario.

## Pubblicare un capitolo su Moodle

1. Apri `tinymce-html/<cartella>/<capitolo>.html` in un editor di testo e copia tutto il contenuto.
2. Su Moodle apri la risorsa in modifica. Nell'editor scegli **Strumenti → Codice sorgente** (*Tools → Source code*).
3. Sostituisci il contenuto esistente con quello copiato e conferma.
4. Salva, poi apri la pagina come la vede uno studente.

Che cosa controllare dopo il primo salvataggio:

| Controllo | Esito atteso |
|---|---|
| Blocchi di codice | Pannello scuro, codice colorato, indentazione intatta |
| Pulsante **Copy** | Copia il codice e mostra "✓ Copiato" per un momento |
| Blocchi lunghi | Sono richiudibili con un clic sulla barra |
| Soluzioni | Sono chiuse e si aprono con un clic |
| Tabelle | Scorrono in orizzontale su schermi stretti, senza allargare la pagina |
| Link agli altri capitoli | Aprono la pagina giusta (vedi "Link tra i capitoli") |

Se il pulsante Copy o gli accordion non funzionano dopo il salvataggio, vedi "Limiti noti".

## Che cosa produce lo script

### Pagina

Ogni pagina è un solo contenitore con stili **inline**. TinyMCE su Moodle non conserva i fogli di stile né le classi usate per l'aspetto, quindi non ci sono tag `<style>` e ogni elemento porta il proprio stile.

| Elemento del Markdown | Risultato |
|---|---|
| Titolo `#` e riquadro dei metadati che lo segue | Un pannello di intestazione azzurro |
| Titoli `##`, `###`, `####` | Titoli blu, il `##` con una linea sotto |
| Tabelle | Intestazione scura, righe alternate, scorrimento orizzontale |
| Citazione `> 💡 **Remember**` | Riquadro azzurro |
| Citazione `> ⚠️ ...` | Riquadro arancione |
| Citazione `> ✅ ...` | Riquadro verde |
| Altre citazioni | Riquadro grigio |
| Elenco di righe `☐` | Riquadro della checklist |
| Sezione `### ➡️ Next` | Pannello scuro di chiusura |
| Codice `inline` | Sfondo grigio chiaro, carattere a larghezza fissa |

### Blocchi di codice

Ogni blocco diventa un pannello scuro con una barra in alto: a sinistra il nome del file (se indicato) e il linguaggio, a destra il pulsante **Copy**. Il codice è colorato con [Shiki](https://shiki.style/) e i colori sono scritti inline, uno `<span>` per ogni elemento.

Sulla riga di apertura del blocco si possono aggiungere due indicazioni:

````markdown
```jsx title="src/components/Header.jsx"
```

```javascript title="src/data/mockData.js" collapse
```
````

| Indicazione | Effetto |
|---|---|
| `title="percorso/del/file"` | Il percorso compare nella barra del blocco |
| `collapse` | Il blocco è richiudibile e parte **chiuso** |

Un blocco con più di 20 righe diventa richiudibile da solo: parte aperto, tranne il CSS, che parte chiuso. `collapse` serve per i blocchi che lo studente deve copiare ma non leggere riga per riga, come i dati di prova.

I linguaggi riconosciuti sono `jsx`, `javascript`, `bash`, `powershell`, `css`, `json`, `html`, `markdown`, `diff` e `text`. Un linguaggio diverso finisce tra gli avvisi del report.

### Soluzioni

Tutto ciò che sta sotto un titolo che comincia con **Soluzione** (per esempio `### Soluzione di riferimento`) viene racchiuso in un accordion chiaro, chiuso: lo studente lo apre dopo aver provato. L'accordion finisce al titolo successivo dello stesso livello o di livello superiore, oppure alla prima riga di separazione `---`.

### Il pulsante Copy

TinyMCE elimina gli attributi `onclick`. Per questo il pulsante si riconosce dalla classe `copy-code-btn` e in fondo a ogni pagina c'è un piccolo `<script>` che gestisce il clic per tutta la pagina. Lo script si installa una volta sola, anche se la pagina contiene più contenuti convertiti.

## Link tra i capitoli

Nei file Markdown i link sono relativi (`../Day_02_Components_Props/02_Props.md`) e funzionano su GitHub e nell'anteprima dell'editor. Su Moodle ogni capitolo è una pagina con un proprio indirizzo, che lo script non può conoscere.

Gli indirizzi si scrivono in `moodle-links.json`, una riga per capitolo: a sinistra il percorso del file nella repository, a destra l'indirizzo della pagina su Moodle.

```json
{
  "Day_01_React_Fundamentals/03_JSX.md": "https://dev-academy.liparipeople.com/mod/page/view.php?id=0000",
  "COURSE_MAP.md": "https://dev-academy.liparipeople.com/course/view.php?id=120"
}
```

- Un link che ha una voce nel file diventa un link alla pagina Moodle.
- Un link **senza** voce diventa testo in grassetto, non un link rotto, ed è elencato nel report.
- I link esterni (`https://...`) restano invariati.

Il file si può compilare un po' alla volta: man mano che crei le pagine su Moodle aggiungi la riga e rilanci la conversione.

## Il report

Ogni conversione scrive `tinymce-html/conversion-report.md` con:

- i link ancora da collegare, capitolo per capitolo;
- gli altri avvisi, per esempio un blocco di codice con un linguaggio non riconosciuto;
- l'elenco dei capitoli convertiti.

Lo script non corregge e non riassume: testo e codice passano invariati. Un problema del contenuto si corregge nel Markdown.

## Prima di convertire

```bash
npm run check
```

Il controllo legge tutti i capitoli e segnala: sezioni del template mancanti o fuori ordine, link relativi rotti, segnaposto dimenticati, blocchi di codice senza linguaggio, soluzioni senza un titolo "Soluzione", file citati che non esistono in nessun checkpoint. Deve terminare con "Nessun problema".

## Checkpoint

I progetti di fine giornata sono in `repositories/`. Gli studenti li ricevono come archivi allegati alle giornate su Moodle.

```bash
npm run checkpoints:verify
```

Copia ogni checkpoint in una cartella temporanea, installa le dipendenze ed esegue lint e build. Richiede qualche minuto e la connessione di rete.

```bash
npm run checkpoints:zip
```

Crea in `checkpoints-zip/` un archivio per checkpoint (`liparibank-day-01.zip` ... `liparibank-day-09.zip`, `liparibank-extra-legacy.zip`), senza `node_modules` e `dist`. Ogni archivio contiene una sola cartella con lo stesso nome dell'archivio.

## Cambiare la grafica

| Che cosa | Dove |
|---|---|
| Colori, margini, caratteri, soglia delle 20 righe | `scripts/lib/theme.mjs` |
| Pannello del codice e accordion | `scripts/lib/fence.mjs` |
| Regole di conversione degli elementi | `scripts/lib/render.mjs` |
| Colorazione del codice | `scripts/lib/highlight.mjs` |
| Comportamento del pulsante Copy | `scripts/lib/copy-script.mjs` |

Dopo una modifica:

```bash
npm test
```

## Limiti noti

- **Il filtro di Moodle può essere più severo dell'editor.** L'editor accetta `<details>`, `<summary>`, gli attributi `data-*` e il tag `<script>`. Che il **salvataggio** li conservi dipende dalla configurazione del sito e dai permessi di chi pubblica. Va verificato una volta, salvando un capitolo e riaprendolo: se gli accordion spariscono o il pulsante Copy non risponde, il contenuto resta comunque leggibile e copiabile a mano, e il problema va segnalato a chi amministra la piattaforma.
- **Il pulsante Copy usa gli appunti del browser**, disponibili solo sulle pagine servite in HTTPS.
- **Le immagini** conservano il percorso scritto nel Markdown: vanno caricate su Moodle e collegate a mano.
- **Le ancore interne** (`#titolo`) non vengono generate: i link a una sezione della stessa pagina diventano testo.
