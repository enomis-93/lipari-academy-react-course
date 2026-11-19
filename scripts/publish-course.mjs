import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { chromium } from "playwright";
import { convertCourse } from "./convert-to-tinymce.mjs";
import { zipCheckpoints } from "./checkpoints.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "https://dev-academy.liparipeople.com";

// Configurazione della pubblicazione:
// - days: [] seleziona tutti i giorni; per esempio [0, 2] seleziona solo Day 0 e Day 2.
//   Usa false per non selezionare alcun giorno.
// - extras: cartelle Extra da pubblicare; [] non seleziona alcun Extra.
//   Le sezioni Extra mancanti vengono create con il titolo di COURSE_MAP.md.
// - chapters: {} seleziona tutte le lezioni dei giorni scelti. Per limitarle, usa
//   il numero del giorno a due cifre e i numeri dei file: { "00": [1, 6], "02": [3] }.
//   Per gli Extra usa il nome della cartella. I moduli non indicati mantengono tutte le lezioni.
// - sections associa ogni giorno all'ID della relativa sezione Moodle.
// - resume: true riprende una pubblicazione interrotta mantenendo le pagine già presenti;
//   richiede giorni completi e pagine coerenti con moodle-links.json.
// Ogni publish confronta tutte le sezioni Moodle con i moduli della repository e
// propone di eliminare quelle senza corrispondenza, previa conferma nel terminale.
// Con resume: false, un giorno completo sostituisce tutte le sue attività Moodle;
// una selezione parziale sostituisce solo le pagine delle lezioni selezionate.
// Le eliminazioni richiedono conferma nel terminale.
export const PUBLISH = {
  days: [8, 9],
  extras: ["Extra_JavaScript_Essentials", "Extra_Legacy_React"],
  chapters: {},
  resume: false,
  sections: {
    "00": 1070, "01": 1072, "02": 1074, "03": 1075, "04": 1076,
    "05": 1077, "06": 1078, "07": 1079, "08": 1080, "09": 1081,
  },
};
const COURSE_URL = `${ORIGIN}/course/view.php?id=120`;

export async function loadChapters(root = ROOT, folder = "Day_00_Setup") {
  const sourceDir = path.join(root, folder);
  const outputDir = path.join(root, "tinymce-html", folder);
  const sources = (await fs.readdir(sourceDir))
    .filter((name) => /^\d{2}_.+\.md$/i.test(name))
    .sort();
  if (!sources.length) throw new Error(`Nessun capitolo trovato in ${folder}.`);

  const chapters = [];
  for (const source of sources) {
    const markdown = await fs.readFile(path.join(sourceDir, source), "utf8");
    const match = markdown.match(/^>\s*\*\*Argomento:\*\*\s*(.+?)\s*$/m);
    if (!match) throw new Error(`Titolo Argomento mancante in ${source}.`);
    const file = source.replace(/\.md$/i, ".html");
    const html = await fs.readFile(path.join(outputDir, file), "utf8");
    if (!html.trim()) throw new Error(`Il file ${file} è vuoto.`);
    chapters.push({ title: match[1].trim(), file, source, number: Number(source.slice(0, 2)), html });
  }
  if (new Set(chapters.map((chapter) => chapter.title)).size !== chapters.length) {
    throw new Error(`I titoli dei capitoli in ${folder} devono essere univoci.`);
  }
  if (new Set(chapters.map((chapter) => chapter.number)).size !== chapters.length) {
    throw new Error(`I numeri dei capitoli in ${folder} devono essere univoci.`);
  }
  return chapters;
}

export function checkChapterOrder(existing, expected) {
  const expectedTitles = new Set(expected.map((chapter) => chapter.title));
  const managed = existing.filter((chapter) => expectedTitles.has(chapter.title));
  const indices = managed.map((chapter) => expected.findIndex((item) => item.title === chapter.title));
  if (indices.some((index, i) => i > 0 && index <= indices[i - 1])) {
    throw new Error(
      "Le pagine già presenti sono duplicate o fuori ordine. " +
      "Non è stata modificata alcuna lezione: controlla la sezione prima di proseguire.",
    );
  }
  return managed;
}

export function pagesToReplace(existing, chapters, linkMap, folder) {
  if (chapters.selected.length === chapters.all.length) return existing;
  const selectedTitles = new Set(chapters.selected.map((chapter) => chapter.title));
  const selectedIds = new Set(chapters.selected.map((chapter) => {
    const mapped = linkMap[`${folder}/${chapter.source}`];
    if (!mapped) return null;
    const url = new URL(mapped, ORIGIN);
    if (url.origin !== ORIGIN || url.pathname !== "/mod/page/view.php") {
      throw new Error(`Indirizzo Moodle non valido per ${chapter.source}: ${mapped}`);
    }
    const id = url.searchParams.get("id");
    const matched = existing.find((item) => item.id === id);
    if (matched && matched.title !== chapter.title) {
      throw new Error(`La mappa di ${chapter.source} punta alla pagina "${matched.title}", con titolo diverso.`);
    }
    return id;
  }).filter(Boolean));
  return existing.filter((item) => selectedTitles.has(item.title) || selectedIds.has(item.id));
}

export function activitiesToReplace(existing, chapters, linkMap, folder) {
  if (chapters.selected.length === chapters.all.length) return existing;
  return pagesToReplace(existing.filter((item) => item.type === "page"), chapters, linkMap, folder);
}

export function pagesToResume(existing, chapters, linkMap, folder) {
  if (chapters.selected.length !== chapters.all.length) {
    throw new Error(`La ripresa richiede tutti i capitoli di ${folder}.`);
  }
  checkChapterOrder(existing.filter((item) => item.type === "page"), chapters.all);
  for (const item of existing) {
    const chapter = chapters.all.find((entry) => entry.title === item.title);
    if (item.type !== "page" || !chapter) {
      throw new Error(`Ripresa impossibile: attività non riconosciuta "${item.title}" (${item.type}) in ${folder}.`);
    }
    const mapped = linkMap[`${folder}/${chapter.source}`];
    if (!mapped) throw new Error(`Ripresa impossibile: manca la mappa per "${item.title}".`);
    const url = new URL(mapped, ORIGIN);
    if (url.origin !== ORIGIN || url.pathname !== "/mod/page/view.php" ||
        url.searchParams.get("id") !== item.id) {
      throw new Error(`Ripresa impossibile: la mappa non corrisponde alla pagina "${item.title}".`);
    }
  }
  return existing;
}

async function activityIndex(page) {
  const items = await page.locator('li[data-for="cmitem"]').evaluateAll((elements) =>
    elements.map((element) => ({
      id: element.getAttribute("data-id"),
      title: element.querySelector('[data-itemtype="activityname"]')?.getAttribute("data-value"),
      type: [...element.classList].find((name) => name.startsWith("modtype_"))?.slice(8),
      deletable: Boolean(element.querySelector('a[data-action="cmDelete"]')),
    })),
  );
  if (items.some((item) => !item.id || !item.title || !item.type) ||
      new Set(items.map((item) => item.id)).size !== items.length) {
    throw new Error("Impossibile identificare univocamente tutte le attività della sezione.");
  }
  return items;
}

async function pageIndex(page) {
  return (await activityIndex(page)).filter((item) => item.type === "page");
}

export async function openSection(page, sectionUrl) {
  await page.goto(sectionUrl, { waitUntil: "load" });
  const editing = page.locator('input[name="setmode"]');
  if (!(await editing.isVisible())) {
    throw new Error("La sezione non è accessibile o l'account non può attivare la modifica.");
  }
  if (!(await editing.isChecked())) {
    await Promise.all([
      page.waitForNavigation({ waitUntil: "load" }),
      editing.check(),
    ]);
    if (!(await page.locator('input[name="setmode"]').isChecked())) {
      throw new Error("Impossibile attivare la modalità di modifica della sezione.");
    }
  }
  await page.waitForFunction(() =>
    Array.isArray(window.M?.util?.pending_js) && window.M.util.pending_js.length === 0,
  null, { timeout: 60_000, polling: 200 });
}

export async function createPage(page, beforeId) {
  if (beforeId) {
    await page.locator(`#module-${beforeId} .divider`).first().hover();
  }
  const insert = beforeId
    ? page.locator(`#module-${beforeId} button[aria-label^="Insert content before"]`)
    : page.getByRole("button", { name: /Insert content in section|Inserisci contenuto nella sezione/i }).last();
  await insert.click();
  const add = beforeId
    ? page.locator(`#module-${beforeId} button[aria-label^="Insert an activity or resource before"]`)
    : page.getByRole("button", { name: /^(Activity or resource|Attività o risorsa)$/i }).last();
  await add.click();
  const chooser = page.getByRole("dialog", { name: /Add an activity or resource|Aggiungi un'attività o una risorsa/i });
  await chooser.locator('a[href*="add=page"]').first().click();
  await chooser.getByRole("button", { name: /^(Add|Aggiungi)$/i }).click();
  await page.locator("#id_name").waitFor();
}

export async function verifyChapter(page, chapter) {
  const result = await page.evaluate((html) => {
    const source = new DOMParser().parseFromString(html, "text/html");
    const content = [...document.querySelectorAll(".no-overflow")]
      .find((element) => element.querySelector("h1"));
    if (!content) throw new Error("Contenuto del capitolo non trovato nella pagina salvata.");
    const extract = (root, selector) => [...root.querySelectorAll(selector)]
      .map((element) => element.textContent.replace(/\s+/g, " ").trim());
    const scripts = [...source.querySelectorAll("script")].filter((script) => script.textContent.includes("navigator.clipboard"));
    return {
      sourceHeadings: extract(source, "h1,h2,h3,h4,h5,h6"),
      savedHeadings: extract(content, "h1,h2,h3,h4,h5,h6"),
      sourceCode: extract(source, "pre"),
      savedCode: extract(content, "pre"),
      sourceButtons: source.querySelectorAll(".copy-code-btn").length,
      savedButtons: content.querySelectorAll(".copy-code-btn").length,
      scriptPresent: !scripts.length || [...document.querySelectorAll("script")]
        .some((script) => script.textContent.includes("navigator.clipboard")),
    };
  }, chapter.html);
  const differences = [];
  for (const [label, expected, actual] of [
    ["titoli", result.sourceHeadings, result.savedHeadings],
    ["blocchi di codice", result.sourceCode, result.savedCode],
  ]) {
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      const index = Array.from({ length: Math.max(expected.length, actual.length) }, (_, i) => i)
        .find((i) => expected[i] !== actual[i]);
      const source = expected[index];
      const saved = actual[index];
      let offset = 0;
      if (source !== undefined && saved !== undefined) {
        while (offset < source.length && offset < saved.length && source[offset] === saved[offset]) offset += 1;
      }
      const start = Math.max(0, offset - 60);
      const snippet = (text) => text === undefined ? "<assente>" : text.slice(start, offset + 80);
      differences.push(`${label}: attesi ${expected.length}, trovati ${actual.length}, prima differenza #${index + 1} ` +
        `(posizione ${offset + 1}; atteso ${JSON.stringify(snippet(source))}, salvato ${JSON.stringify(snippet(saved))})`);
    }
  }
  if (result.sourceButtons !== result.savedButtons) {
    differences.push(`pulsanti Copy: attesi ${result.sourceButtons}, trovati ${result.savedButtons}`);
  }
  if (!result.scriptPresent) differences.push("script Copy assente");
  if (differences.length) {
    throw new Error(`Verifica del contenuto salvato non riuscita per "${chapter.title}": ${differences.join("; ")}. Controlla la sanitizzazione Moodle.`);
  }
  const files = [...new Set([...chapter.html.matchAll(/@@PLUGINFILE@@\/(liparibank-[\w-]+\.zip)/g)]
    .map((match) => match[1]))];
  if (files.length) {
    const downloads = await page.evaluate(async (names) => {
      const links = [...document.querySelectorAll('a[href*="pluginfile.php"]')];
      return Promise.all(names.map(async (name) => {
        const link = links.find((item) => new URL(item.href).pathname.endsWith(`/${name}`));
        if (!link) return { name, ok: false };
        const response = await fetch(link.href);
        const bytes = new Uint8Array(await response.arrayBuffer());
        return { name, ok: response.ok && bytes[0] === 0x50 && bytes[1] === 0x4b };
      }));
    }, files);
    const failed = downloads.filter((item) => !item.ok).map((item) => item.name);
    if (failed.length) throw new Error(`Checkpoint non scaricabili: ${failed.join(", ")}`);
  }
}

export async function attachCheckpoints(page, html) {
  const names = [...new Set([...html.matchAll(/@@PLUGINFILE@@\/(liparibank-[\w-]+\.zip)/g)].map((match) => match[1]))];
  if (!names.length) return html;
  const editor = page.frameLocator("#id_page_ifr");
  const urls = new Map();
  for (const name of names) {
    console.log(`Caricamento checkpoint: ${name}`);
    const file = path.join(ROOT, "checkpoints-zip", name);
    await fs.access(file);
    const previousLinks = await checkpointDraftLinks(editor, name);
    await editor.locator("body").focus();
    await page.locator("#fitem_id_page").getByRole("menuitem", { name: /^(Insert|Inserisci)$/i }).click();
    await page.getByRole("menuitem", { name: /^(Link|Collegamento)$/i, exact: true }).click();
    await page.getByRole("button", { name: /Browse repositories|Sfoglia i repository/i }).click();
    const picker = page.locator(".moodle-dialogue.filepicker:visible");
    await picker.waitFor();
    await uploadCheckpointFile(picker, file);
    urls.set(name, await waitForCheckpointUpload(page, picker, editor, name, previousLinks));
  }
  return html.replace(/@@PLUGINFILE@@\/(liparibank-[\w-]+\.zip)/g, (_, name) => urls.get(name));
}

export async function uploadCheckpointFile(picker, file, timeout = 10_000) {
  const name = path.basename(file);
  const size = (await fs.stat(file)).size;
  const tab = picker.getByRole("tab", { name: /Upload a file|Carica un file/i });
  await tab.click();
  await tab.locator('xpath=self::*[@aria-selected="true"]').waitFor({ timeout: 30_000 });
  const fileInput = picker.locator('input[name="repo_upload_file"]:visible');
  await fileInput.setInputFiles(file);
  const deadline = Date.now() + timeout;
  const maxSelections = 3;
  let selections = 1;
  let lastSelection = Date.now();
  let lastState;
  while (Date.now() < deadline) {
    lastState = await picker.evaluate((root, expected) => {
      const selected = root.querySelector('[role="tab"][aria-selected="true"]');
      const inputs = [...root.querySelectorAll('input[name="repo_upload_file"]')]
        .filter((element) => element.getClientRects().length > 0);
      const input = inputs.find((element) => element.files?.length === 1 &&
        element.files[0].name === expected.name && element.files[0].size === expected.size);
      if (!input) {
        return {
          selectedTab: selected?.textContent.trim() ?? "(nessuna)",
          visibleInputs: inputs.length,
          files: inputs.map((element) => [...(element.files ?? [])].map((item) => item.name)),
        };
      }
      if (!selected || !/upload a file|carica un file/i.test(selected.textContent)) {
        throw new Error(`Il file ${expected.name} è selezionato ma il tab Upload a file non è attivo.`);
      }
      const button = root.querySelector(".fp-content-center button.fp-upload-btn, button.fp-upload-btn");
      if (!button || button.disabled || button.getClientRects().length === 0) {
        throw new Error(`Il pulsante Upload this file non è disponibile per ${expected.name}.`);
      }
      button.click();
      return { submitted: true };
    }, { name, size });
    if (lastState.submitted) return;
    if (selections < maxSelections && Date.now() - lastSelection >= 300) {
      await fileInput.setInputFiles(file);
      selections += 1;
      lastSelection = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `File ${name} non risulta allegato al modulo di upload attivo; caricamento non inviato. ` +
    `Selezioni tentate: ${selections}. Stato del file picker: ${JSON.stringify(lastState)}.`,
  );
}

async function checkpointDraftLinks(editor, name) {
  return editor.locator('a[href*="draftfile.php"]').evaluateAll((anchors, filename) =>
    anchors.map((anchor) => anchor.getAttribute("href")).filter((href) => {
      if (!href) return false;
      return new URL(href, document.baseURI).pathname.endsWith(`/${filename}`);
    }), name);
}

export async function waitForCheckpointUpload(page, picker, editor, name, previousLinks = [], timeout = 120_000) {
  const duplicate = page.getByRole("dialog", { name: /File exists|Il file esiste/i });
  const errorDialog = page.getByRole("dialog", { name: /^(Error|Errore)$/i });
  const yuiErrors = page.locator('.moodle-dialogue:visible:not(.filepicker)').filter({
    has: page.locator(".moodle-dialogue-hd").filter({ hasText: /^\s*(Error|Errore)\b/i }),
  });
  const deadline = Date.now() + timeout;
  let overwrite = false;
  while (Date.now() < deadline) {
    if (await errorDialog.isVisible()) {
      const message = (await errorDialog.innerText()).replace(/\s+/g, " ").trim();
      throw new Error(`Caricamento ${name} non riuscito: ${message}`);
    }
    const yuiMessages = (await yuiErrors.allTextContents()).map((text) => text.replace(/\s+/g, " ").trim()).filter(Boolean);
    if (yuiMessages.length) throw new Error(`Caricamento ${name} non riuscito: ${yuiMessages.join(" ")}`);
    if (await duplicate.isVisible()) {
      if (overwrite) throw new Error(`Moodle continua a segnalare un duplicato per ${name}.`);
      overwrite = true;
      await duplicate.getByRole("button", { name: /^(Overwrite|Sovrascrivi)$/i }).click();
    } else if (!(await picker.isVisible())) {
      const links = await checkpointDraftLinks(editor, name);
      const previousCounts = new Map();
      for (const link of previousLinks) previousCounts.set(link, (previousCounts.get(link) ?? 0) + 1);
      for (const link of links) {
        const count = previousCounts.get(link) ?? 0;
        if (!count) return link;
        previousCounts.set(link, count - 1);
      }
    }
    const errors = page.locator('.moodle-dialogue:visible .fp-dlg-text, .moodle-dialogue.filepicker:visible .alert-danger');
    const message = (await errors.allTextContents()).map((text) => text.trim()).filter(Boolean).join(" ");
    if (message && !(await duplicate.isVisible())) {
      throw new Error(`Caricamento ${name} non riuscito: ${message}`);
    }
    await page.waitForTimeout(200);
  }
  throw new Error(`Caricamento ${name} non completato entro ${Math.round(timeout / 1000)} secondi: controlla il file picker e la connessione Moodle.`);
}

export async function setSourceCode(dialog, html) {
  const editor = dialog.getByRole("textbox");
  await editor.evaluate((element, source) => {
    const view = element.cmView?.view;
    if (!view?.state?.doc || typeof view.dispatch !== "function") {
      throw new Error("Editor CodeMirror del codice sorgente non riconosciuto.");
    }
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: source } });
    if (view.state.doc.toString() !== source) {
      throw new Error("Il codice sorgente non è stato sostituito completamente.");
    }
  }, html);
}

async function publishChapter(page, chapter, onSaved) {
  await page.locator("#id_name").fill(chapter.title);
  const html = await attachCheckpoints(page, chapter.html);
  await page.locator("#fitem_id_page").getByRole("menuitem", { name: /^(Tools|Strumenti)$/i }).click();
  await page.getByRole("menuitem", { name: /^(Source code|Codice sorgente)$/i }).click();
  const dialog = page.getByRole("dialog", { name: /^(Source code|Codice sorgente)$/i });
  await setSourceCode(dialog, html);
  await dialog.getByRole("button", { name: /^(Save|Salva)$/i }).click();
  await page.locator("#id_submitbutton").click();
  await page.waitForURL(/\/mod\/page\/view\.php/);
  if (onSaved) await onSaved(page.url());
  await verifyChapter(page, chapter);
}

export async function selectDays(root, config) {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const folders = entries
    .filter((entry) => entry.isDirectory() && /^Day_\d{2}_.+/i.test(entry.name))
    .map((entry) => ({ folder: entry.name, day: entry.name.slice(4, 6) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  if (new Set(folders.map((item) => item.day)).size !== folders.length) {
    throw new Error("Più cartelle del corso hanno lo stesso numero di giorno.");
  }
  if (config.days !== false && !Array.isArray(config.days)) throw new Error("Configurazione giorni non valida.");
  const selected = (config.days || []).map((day) => String(day).padStart(2, "0"));
  if (new Set(selected).size !== selected.length ||
      selected.some((day) => !folders.some((item) => item.day === day))) {
    throw new Error("Configurazione giorni non valida o duplicata.");
  }
  const days = config.days === false ? [] : folders.filter((item) => !selected.length || selected.includes(item.day));
  if (config.days !== false && !days.length) throw new Error("Nessuna cartella Day trovata.");
  for (const key of Object.keys(config.chapters)) {
    const isExtra = entries.some((entry) => entry.isDirectory() && /^Extra_.+/i.test(entry.name) && entry.name === key);
    if (!folders.some((item) => item.day === key) && !isExtra) {
      throw new Error(`Giorno non valido nella selezione dei capitoli: ${key}.`);
    }
  }
  for (const day of days) {
    if (!Number.isInteger(config.sections[day.day]) || config.sections[day.day] <= 0) {
      throw new Error(`ID sezione Moodle mancante o non valido per Day ${day.day}.`);
    }
    const selection = config.chapters[day.day];
    if (selection !== undefined && (!Array.isArray(selection) || !selection.length ||
        new Set(selection).size !== selection.length ||
        selection.some((number) => !Number.isInteger(number) || number < 1))) {
      throw new Error(`Selezione capitoli non valida per Day ${day.day}.`);
    }
    day.sectionUrl = `${ORIGIN}/course/section.php?id=${config.sections[day.day]}`;
  }
  if (new Set(days.map((day) => day.sectionUrl)).size !== days.length) {
    throw new Error("Più giorni selezionati puntano alla stessa sezione Moodle.");
  }
  return days;
}

export function selectExtras(modules, config) {
  if (!Array.isArray(config.extras) || new Set(config.extras).size !== config.extras.length) {
    throw new Error("Configurazione Extra non valida o duplicata.");
  }
  return config.extras.map((folder) => {
    const module = modules.find((item) => item.day === null && item.folder === folder);
    if (!module) throw new Error(`Modulo Extra non trovato: ${folder}.`);
    return { ...module };
  });
}

export function resolveExtraSections(extras, sections, reservedIds) {
  const used = new Set(reservedIds.map(String));
  const missing = [];
  for (const extra of extras) {
    const matches = sections.filter((section) => section.title.normalize("NFC") === extra.title.normalize("NFC"));
    if (matches.length > 1) throw new Error(`La sezione Moodle "${extra.title}" è duplicata; pubblicazione non avviata.`);
    if (!matches.length) {
      delete extra.sectionUrl;
      missing.push(extra);
      continue;
    }
    if (used.has(String(matches[0].id))) {
      throw new Error(`La sezione Moodle "${extra.title}" è già associata a un altro modulo.`);
    }
    used.add(String(matches[0].id));
    extra.sectionUrl = `${ORIGIN}/course/section.php?id=${matches[0].id}`;
  }
  return missing;
}

export function dayTitles(courseMap, days) {
  const titles = new Map();
  for (const match of courseMap.matchAll(/^## (Day (\d+) — .+)$/gm)) {
    const day = match[2].padStart(2, "0");
    if (titles.has(day)) throw new Error(`Titolo duplicato per Day ${day} in COURSE_MAP.md.`);
    titles.set(day, match[1].trim());
  }
  for (const day of days) {
    if (!titles.has(day.day)) throw new Error(`Titolo mancante per Day ${day.day} in COURSE_MAP.md.`);
  }
  return titles;
}

export async function discoverModules(root, courseMap) {
  const folders = (await fs.readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && /^(Day_\d{2}_.+|Extra_.+)$/i.test(entry.name))
    .map((entry) => entry.name);
  const modules = [];
  const headingPattern = /^## ((?:Day \d+|Extra) — .+)$/gm;
  for (const heading of courseMap.matchAll(headingPattern)) {
    const end = courseMap.indexOf("\n## ", heading.index + heading[0].length);
    const sectionText = courseMap.slice(heading.index, end < 0 ? undefined : end);
    const folder = sectionText.match(/\]\(\.\/([^/]+)\/[^)]*\.md\)/)?.[1];
    if (!folder || !folders.includes(folder)) {
      throw new Error(`Cartella del modulo non trovata per "${heading[1]}" in COURSE_MAP.md.`);
    }
    const day = folder.match(/^Day_(\d{2})_/i)?.[1] ?? null;
    if (day && Number(heading[1].match(/^Day (\d+)/)?.[1]) !== Number(day)) {
      throw new Error(`Titolo del modulo non coerente con la cartella ${folder}.`);
    }
    modules.push({ folder, title: heading[1].trim(), day });
  }
  if (!modules.length || new Set(modules.map((module) => module.folder)).size !== modules.length ||
      new Set(modules.map((module) => module.title.normalize("NFC"))).size !== modules.length ||
      folders.some((folder) => !modules.some((module) => module.folder === folder))) {
    throw new Error("I moduli in COURSE_MAP.md non corrispondono alle cartelle Day/Extra della repository.");
  }
  return modules;
}

export function sectionsToDelete(existing, modules, sectionIds) {
  const knownIds = new Set();
  for (const module of modules.filter((item) => item.day)) {
    const id = sectionIds[module.day];
    if (!Number.isInteger(id) || id <= 0 || knownIds.has(String(id))) {
      throw new Error(`ID sezione Moodle mancante, non valido o duplicato per Day ${module.day}.`);
    }
    knownIds.add(String(id));
  }
  const keepById = new Set(existing.filter((section) => knownIds.has(String(section.id))).map((section) => String(section.id)));
  const remaining = existing.filter((section) => !keepById.has(String(section.id)));
  for (const module of modules) {
    if (module.day && existing.some((section) => String(section.id) === String(sectionIds[module.day]))) continue;
    const matches = remaining.filter((section) => section.title.normalize("NFC") === module.title.normalize("NFC"));
    if (matches.length > 1) {
      throw new Error(`Più sezioni Moodle corrispondono al modulo "${module.title}"; risolvi il duplicato prima della sincronizzazione.`);
    }
    if (matches.length === 1) keepById.add(String(matches[0].id));
  }
  return existing.filter((section) => !keepById.has(String(section.id)));
}

function normalizeMoodleText(value) {
  const entities = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    quot: "\"",
  };
  let text = value.normalize("NFC");
  for (let pass = 0; pass < 3; pass += 1) {
    const decoded = text.replace(/&(#x[\da-f]+|#\d+|amp|apos|gt|lt|quot);/gi, (entity, code) => {
      if (code[0] === "#") {
        const numeric = code[1].toLowerCase() === "x"
          ? Number.parseInt(code.slice(2), 16)
          : Number.parseInt(code.slice(1), 10);
        return Number.isInteger(numeric) && numeric >= 0 && numeric <= 0x10ffff
          ? String.fromCodePoint(numeric)
          : entity;
      }
      return entities[code.toLowerCase()] ?? entity;
    });
    if (decoded === text) break;
    text = decoded;
  }
  return text.replace(/\s+/g, " ").trim();
}

async function sectionIndex(page) {
  const sections = await page.locator('li[data-for="section"]').evaluateAll((elements) =>
    elements.map((element) => ({
      id: element.getAttribute("data-id"),
      title: element.getAttribute("data-sectionname")?.trim() ||
        element.querySelector('[data-inplaceeditable][data-itemtype="sectionnamenl"]')?.getAttribute("data-value")?.trim() ||
        `Section ${Number(element.getAttribute("data-number")) + 1}`,
      deletable: Boolean(element.querySelector('a[data-action="deleteSection"]')),
    })),
  );
  if (sections.some((section) => !section.id || !section.title) ||
      new Set(sections.map((section) => section.id)).size !== sections.length) {
    throw new Error("Impossibile identificare univocamente tutte le sezioni Moodle del corso.");
  }
  return sections;
}

export async function renameSection(page, title) {
  const editor = page.locator('[data-inplaceeditable][data-itemtype="sectionnamenl"]');
  if (await editor.count() !== 1) throw new Error("Editor del titolo della sezione non identificabile.");
  if (await editor.getAttribute("data-value") === title) return;
  await editor.locator('a[data-inplaceeditablelink]').click();
  const input = editor.locator('input[type="text"]');
  await input.fill(title);
  await input.press("Enter");
  await page.waitForFunction((expected) => {
    const elements = document.querySelectorAll('[data-inplaceeditable][data-itemtype="sectionnamenl"]');
    return elements.length === 1 && elements[0].getAttribute("data-value") === expected;
  }, title, { timeout: 30_000 });
}

export async function createExtraSection(page, extra, reservedIds, courseUrl = COURSE_URL) {
  await openSection(page, courseUrl);
  const before = await sectionIndex(page);
  if (!resolveExtraSections([extra], before, reservedIds).length) {
    throw new Error(`La sezione "${extra.title}" è comparsa dopo il controllo iniziale; ripeti la pubblicazione per verificarne le attività.`);
  }
  const add = page.locator('#course-addsection [data-action="addSection"]');
  if (await add.count() !== 1 || !(await add.isVisible())) {
    throw new Error(`Pulsante Moodle per aggiungere la sezione "${extra.title}" non disponibile o non univoco.`);
  }
  const ids = before.map((section) => section.id);
  await add.click();
  try {
    await page.waitForFunction((previous) => {
      const ids = new Set(previous);
      return [...document.querySelectorAll('li[data-for="section"][data-id]')]
        .some((element) => !ids.has(element.getAttribute("data-id")));
    }, ids, { timeout: 30_000 });
  } catch (error) {
    throw new Error(`Moodle non ha confermato la creazione di "${extra.title}": ${error.message}. Controlla il corso prima di riprovare.`);
  }
  const after = await sectionIndex(page);
  const created = after.filter((section) => !ids.includes(section.id));
  if (created.length !== 1 || before.some((section) => !after.some((item) => item.id === section.id))) {
    throw new Error(`Impossibile identificare univocamente la nuova sezione "${extra.title}"; controlla il corso prima di riprovare.`);
  }
  const id = created[0].id;
  const sectionUrl = `${ORIGIN}/course/section.php?id=${id}`;
  try {
    await openSection(page, sectionUrl);
    await renameSection(page, extra.title);
    await openSection(page, courseUrl);
    const sections = await sectionIndex(page);
    if (resolveExtraSections([extra], sections, reservedIds).length || extra.sectionUrl !== sectionUrl) {
      throw new Error("il titolo o l'ID della sezione non corrispondono");
    }
  } catch (error) {
    throw new Error(`Sezione creata con ID ${id}, ma non verificata come "${extra.title}": ${error.message}. Controlla e rinomina la sezione prima di riprovare.`);
  }
  console.log(`Creata sezione Moodle: ${extra.title} (ID ${id})`);
}

async function saveLinkMap(map) {
  await fs.writeFile(path.join(ROOT, "moodle-links.json"), `${JSON.stringify(map, null, 2)}\n`, "utf8");
}

async function loadDay(day) {
  const chapters = await loadChapters(ROOT, day.folder);
  const selection = PUBLISH.chapters[day.day ?? day.folder];
  if (selection !== undefined && (!Array.isArray(selection) || !selection.length ||
      new Set(selection).size !== selection.length ||
      selection.some((number) => !Number.isInteger(number) || number < 1))) {
    throw new Error(`Selezione capitoli non valida per ${day.folder}.`);
  }
  if (selection && selection.some((number) => !chapters.some((chapter) => chapter.number === number))) {
    throw new Error(`Capitolo inesistente nella selezione di ${day.folder}.`);
  }
  return { all: chapters, selected: chapters.filter((chapter) => !selection || selection.includes(chapter.number)) };
}

async function editPage(page, id) {
  const editUrl = new URL("/course/modedit.php", ORIGIN);
  editUrl.searchParams.set("update", id);
  editUrl.searchParams.set("return", "1");
  await page.goto(editUrl.href, { waitUntil: "domcontentloaded" });
}

export async function deletePage(page, item, sectionUrl) {
  const activity = page.locator(`#module-${item.id}`);
  if (await activity.count() === 0) {
    console.log(`Attività già assente, salto eliminazione: ${item.type} ${item.title} (ID ${item.id})`);
    return;
  }
  const editButton = activity.getByRole("button", { name: /^(Edit|Modifica)$/i });
  const deleteAction = activity.locator('a[data-action="cmDelete"]');
  if (await editButton.count()) {
    if (!(await editButton.isVisible())) {
      await activity.hover();
      await editButton.waitFor({ state: "visible", timeout: 10_000 });
    }
    await editButton.click({ timeout: 10_000 });
  } else {
    await activity.hover();
  }
  await deleteAction.waitFor({ state: "visible", timeout: 10_000 });
  let navigated = false;
  const onNavigation = (frame) => {
    if (frame === page.mainFrame()) navigated = true;
  };
  page.on("framenavigated", onNavigation);
  try {
    const dialog = page.getByRole("dialog", { name: /Delete activity|Eliminare l'attività/i }).filter({ visible: true });
    await deleteAction.click({ noWaitAfter: true });
    const deadline = Date.now() + 30_000;
    while (!navigated && !(await dialog.isVisible()) && Date.now() < deadline) {
      await page.waitForTimeout(200);
    }
    if (navigated) {
      await page.waitForLoadState("load");
      if (page.url() !== sectionUrl || await activity.count() !== 0) {
        throw new Error(`Navigazione inattesa durante l'eliminazione di "${item.title}" (ID ${item.id}): ${page.url()}. Controlla Moodle prima di riprovare.`);
      }
    } else if (await dialog.isVisible()) {
      await dialog.locator(".modal-body").filter({ hasText: item.title }).waitFor({ timeout: 30_000 });
      await dialog.getByRole("button", { name: /^(Delete|Elimina)$/i }).click();
      await activity.waitFor({ state: "detached", timeout: 30_000 });
    } else {
      throw new Error(`Moodle non ha mostrato la conferma di eliminazione per "${item.title}" (ID ${item.id}).`);
    }
    if (sectionUrl) await openSection(page, sectionUrl);
    if (await activity.count() !== 0) {
      throw new Error(`Moodle mostra ancora "${item.title}" (ID ${item.id}) dopo l'eliminazione.`);
    }
    console.log(`Eliminata attività ${item.type}: ${item.title}`);
  } finally {
    page.off("framenavigated", onNavigation);
  }
}

export async function deleteCourseSection(page, section, courseUrl = COURSE_URL) {
  await page.goto(courseUrl, { waitUntil: "load" });
  const sectionElement = page.locator(`li[data-for="section"][data-id="${section.id}"]`);
  if (await sectionElement.count() !== 1) {
    throw new Error(`La sezione "${section.title}" (ID ${section.id}) non è più presente o non è univoca.`);
  }
  const href = await sectionElement.locator('a[data-action="deleteSection"]').getAttribute("href");
  if (!href) throw new Error(`Azione di eliminazione non disponibile per la sezione "${section.title}".`);
  const actionUrl = new URL(href, courseUrl);
  if (actionUrl.origin !== ORIGIN || actionUrl.pathname !== "/course/format/update.php" ||
      actionUrl.searchParams.get("action") !== "section_delete" ||
      actionUrl.searchParams.get("id") !== String(section.id) ||
      actionUrl.searchParams.get("courseid") !== new URL(courseUrl).searchParams.get("id")) {
    throw new Error(`URL di eliminazione Moodle inatteso per la sezione "${section.title}".`);
  }
  await page.goto(actionUrl.href, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("load");
  if (new URL(page.url()).pathname === "/course/view.php") {
    const remaining = await page.locator(`li[data-for="section"][data-id="${section.id}"]`).count();
    if (remaining === 0) {
      console.log(`Eliminata sezione Moodle: ${section.title} (ID ${section.id})`);
      return;
    }
  } else {
    const body = await page.locator("body").innerText();
    const confirmsTarget = normalizeMoodleText(body).includes(normalizeMoodleText(section.title)) &&
      /delete|delet|elimin|rimuov/i.test(body) &&
      /section|sezione/i.test(body);
    if (!confirmsTarget) {
      throw new Error(`Moodle non ha mostrato una conferma riconoscibile per la sezione "${section.title}" (ID ${section.id}); nessun altro pulsante è stato premuto.`);
    }
    const buttons = await page.locator('form button[type="submit"], form input[type="submit"]').evaluateAll((elements) =>
      elements.map((element, index) => ({
        index,
        text: (element.innerText || element.value || "").trim(),
      })),
    );
    const confirmLabels = buttons.filter((button) => /^(yes|delete|elimina|sì|si)$/i.test(button.text));
    if (confirmLabels.length !== 1) {
      throw new Error(`Pulsante di conferma non univoco nella schermata di eliminazione di "${section.title}".`);
    }
    await page.locator('form button[type="submit"], form input[type="submit"]')
      .nth(confirmLabels[0].index).click();
    await page.waitForLoadState("load");
  }
  await page.goto(courseUrl, { waitUntil: "load" });
  await page.waitForFunction(() =>
    Array.isArray(window.M?.util?.pending_js) && window.M.util.pending_js.length === 0,
  null, { timeout: 60_000, polling: 200 });
  if (await page.locator(`li[data-for="section"][data-id="${section.id}"]`).count() !== 0) {
    throw new Error(`La sezione "${section.title}" (ID ${section.id}) risulta ancora presente dopo l'eliminazione.`);
  }
  console.log(`Eliminata sezione Moodle: ${section.title} (ID ${section.id})`);
}

async function confirmReplacement(days, sections) {
  console.log("\nContenuti Moodle da eliminare prima della pubblicazione:");
  console.log("ATTENZIONE: verranno eliminati anche eventuali dati degli studenti e allegati.");
  for (const day of days) {
    const description = day.sectionUrl ? "(nessuna)" : "(nuova sezione da creare)";
    console.log(`${day.title}: ${day.replaced.length ? day.replaced.map((item) => `[${item.type}] ${item.title} (ID ${item.id})`).join(", ") : description}`);
  }
  console.log(`Sezioni senza corrispondenza nella repository: ${sections.length
    ? sections.map((section) => `${section.title} (ID ${section.id})`).join(", ")
    : "(nessuna)"}`);
  if (!days.some((day) => day.replaced.length) && !sections.length) return;
  if (!process.stdin.isTTY) throw new Error("Serve un terminale interattivo per confermare l'eliminazione.");
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if ((await prompt.question("Digita SOSTITUISCI per confermare: ")).trim() !== "SOSTITUISCI") {
      throw new Error("Pubblicazione annullata: nessuna pagina è stata modificata.");
    }
  } finally {
    prompt.close();
  }
}

export async function savedChapter(root, source, linkMap, modules) {
  const parts = source.replaceAll("\\", "/").split("/");
  if (parts.length !== 2 || !modules.some((item) => item.folder === parts[0]) ||
      !/^\d{2}_.+\.md$/i.test(parts[1])) {
    throw new Error("Indica un file Markdown di un modulo Day/Extra del corso.");
  }
  const key = parts.join("/");
  const mapped = linkMap[key];
  if (!mapped) throw new Error(`Nessun URL Moodle nella mappa per ${key}.`);
  const url = new URL(mapped, ORIGIN);
  if (url.origin !== ORIGIN || url.pathname !== "/mod/page/view.php" ||
      !/^\d+$/.test(url.searchParams.get("id") || "")) {
    throw new Error(`Indirizzo Moodle non valido per ${key}: ${mapped}`);
  }
  const markdown = await fs.readFile(path.join(root, ...parts), "utf8");
  const match = markdown.match(/^>\s*\*\*Argomento:\*\*\s*(.+?)\s*$/m);
  if (!match) throw new Error(`Titolo Argomento mancante in ${key}.`);
  const html = await fs.readFile(path.join(root, "tinymce-html", parts[0], parts[1].replace(/\.md$/i, ".html")), "utf8");
  if (!html.trim()) throw new Error(`HTML generato vuoto per ${key}.`);
  return { title: match[1].trim(), html, url: url.href };
}

async function login(page) {
  await page.goto(COURSE_URL, { waitUntil: "domcontentloaded" });
  if (new URL(page.url()).pathname !== "/course/view.php") {
    console.log("Accedi a Moodle nella finestra Edge con un account abilitato alla modifica, completando l'accesso Azure.");
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      await prompt.question("Quando hai completato l'accesso, premi Invio per proseguire (Ctrl+C per annullare): ");
    } finally {
      prompt.close();
    }
  }
}

async function verifySaved(source) {
  const courseMap = await fs.readFile(path.join(ROOT, "COURSE_MAP.md"), "utf8");
  const modules = await discoverModules(ROOT, courseMap);
  const linkMap = JSON.parse(await fs.readFile(path.join(ROOT, "moodle-links.json"), "utf8"));
  const chapter = await savedChapter(ROOT, source, linkMap, modules);
  const browser = await chromium.launch({ channel: "msedge", headless: false });
  try {
    const page = await browser.newPage();
    await login(page);
    await page.goto(chapter.url, { waitUntil: "load" });
    if (new URL(page.url()).origin !== ORIGIN || new URL(page.url()).pathname !== "/mod/page/view.php" ||
        new URL(page.url()).searchParams.get("id") !== new URL(chapter.url).searchParams.get("id")) {
      throw new Error(`Pagina Moodle non accessibile: ${chapter.url}. Controlla l'accesso e la mappa.`);
    }
    await verifyChapter(page, chapter);
    console.log(`Pagina salvata verificata: ${chapter.title}`);
  } finally {
    await browser.close();
  }
}

async function main(args = process.argv.slice(2)) {
  if (!process.stdin.isTTY) {
    throw new Error("Esegui npm run publish in un terminale interattivo di VS Code per completare l'accesso e confermare la sostituzione.");
  }
  if (args.length) {
    if (args.length !== 2 || args[0] !== "--verify-saved") {
      throw new Error("Uso: npm run publish -- [--verify-saved <cartella\\capitolo.md>]");
    }
    await verifySaved(args[1]);
    return;
  }
  const days = await selectDays(ROOT, PUBLISH);
  const courseMap = await fs.readFile(path.join(ROOT, "COURSE_MAP.md"), "utf8");
  const modules = await discoverModules(ROOT, courseMap);
  const extras = selectExtras(modules, PUBLISH);
  const titles = dayTitles(courseMap, days);
  for (const day of days) day.title = titles.get(day.day);
  days.push(...extras);
  if (!days.length) throw new Error("Nessun modulo selezionato.");
  for (const day of days) await convertCourse({ root: ROOT, source: day.folder, highlightCode: false });
  for (const day of days) day.chapters = await loadDay(day);
  if (days.some((day) => day.chapters.selected.some((chapter) => chapter.html.includes("@@PLUGINFILE@@/")))) {
    zipCheckpoints({ root: ROOT });
    for (const day of days) {
      for (const chapter of day.chapters.selected) {
        for (const match of chapter.html.matchAll(/@@PLUGINFILE@@\/(liparibank-[\w-]+\.zip)/g)) {
          await fs.access(path.join(ROOT, "checkpoints-zip", match[1]));
        }
      }
    }
  }
  const linkMap = JSON.parse(await fs.readFile(path.join(ROOT, "moodle-links.json"), "utf8"));
  const browser = await chromium.launch({ channel: "msedge", headless: false });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await login(page);

    await openSection(page, COURSE_URL);
    const courseSections = await sectionIndex(page);
    const missingExtras = resolveExtraSections(extras, courseSections, Object.values(PUBLISH.sections));

    for (const day of days) {
      if (missingExtras.includes(day)) {
        day.existing = [];
        day.replaced = [];
        continue;
      }
      await openSection(page, day.sectionUrl);
      day.existing = await activityIndex(page);
      if (PUBLISH.resume) {
        pagesToResume(day.existing, day.chapters, linkMap, day.folder);
        day.replaced = [];
      } else {
        day.replaced = activitiesToReplace(day.existing, day.chapters, linkMap, day.folder);
      }
      if (day.replaced.some((item) => item.type === "subsection")) {
        throw new Error(`${day.title} contiene sottosezioni: la loro eliminazione automatica non è supportata.`);
      }
      if (day.replaced.some((item) => !item.deletable)) {
        throw new Error(`Alcune attività di ${day.title} non possono essere eliminate con questo account.`);
      }
      const retained = day.existing.filter((item) => item.type === "page" && !day.replaced.includes(item));
      checkChapterOrder(retained, day.chapters.all);
    }
    await page.goto(COURSE_URL, { waitUntil: "load" });
    const sectionsToRemove = sectionsToDelete(courseSections, modules, PUBLISH.sections);
    if (sectionsToRemove.some((section) => !section.deletable)) {
      throw new Error("Alcune sezioni senza corrispondenza non sono eliminabili con questo account.");
    }
    if (PUBLISH.resume) {
      console.log("Ripresa: le pagine già pubblicate nei moduli locali saranno mantenute; verranno eliminate solo le sezioni estranee esplicitamente confermate.");
    }
    await confirmReplacement(days, sectionsToRemove);

    for (const extra of missingExtras) {
      await createExtraSection(page, extra, Object.values(PUBLISH.sections));
    }

    for (const section of sectionsToRemove) {
      await deleteCourseSection(page, section, COURSE_URL);
    }

    for (const day of days) {
      await openSection(page, day.sectionUrl);
      await renameSection(page, day.title);
      for (const item of day.replaced) {
        await deletePage(page, item, day.sectionUrl);
        for (const [source, url] of Object.entries(linkMap)) {
          const target = new URL(url, ORIGIN);
          if (target.origin === ORIGIN && target.pathname === "/mod/page/view.php" && target.searchParams.get("id") === item.id) {
            delete linkMap[source];
          }
        }
        await saveLinkMap(linkMap);
      }
      for (const chapter of day.chapters.selected) {
        if (!PUBLISH.resume || !day.existing.some((item) => item.title === chapter.title)) {
          delete linkMap[`${day.folder}/${chapter.source}`];
        }
      }
      await saveLinkMap(linkMap);
    }

    for (const day of days) {
      await openSection(page, day.sectionUrl);
      const retained = await pageIndex(page);
      checkChapterOrder(retained, day.chapters.all);
      for (const chapter of day.chapters.selected) {
        if (PUBLISH.resume && retained.some((item) => item.title === chapter.title)) {
          console.log(`Pagina già pubblicata, mantenuta: ${chapter.title}`);
          continue;
        }
        const next = day.chapters.all.slice(day.chapters.all.indexOf(chapter) + 1)
          .map((item) => retained.find((entry) => entry.title === item.title)).find(Boolean);
        await createPage(page, next?.id);
        await publishChapter(page, chapter, async (url) => {
          const currentId = new URL(url).searchParams.get("id");
          if (!currentId) throw new Error(`ID Moodle mancante per "${chapter.title}".`);
          linkMap[`${day.folder}/${chapter.source}`] = `${ORIGIN}/mod/page/view.php?id=${currentId}`;
          await saveLinkMap(linkMap);
        });
        await openSection(page, day.sectionUrl);
      }
      checkChapterOrder(await pageIndex(page), day.chapters.all);
    }

    for (const day of days) {
      await convertCourse({ root: ROOT, source: day.folder, highlightCode: false });
      const chapters = await loadDay(day);
      for (const chapter of chapters.selected) {
        const url = new URL(linkMap[`${day.folder}/${chapter.source}`]);
        await editPage(page, url.searchParams.get("id"));
        await publishChapter(page, chapter);
        console.log(`Salvato e verificato: ${day.title} — ${chapter.title}`);
      }
    }
    console.log("Pubblicazione completata.");
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Pubblicazione non riuscita: ${error.message}`);
    process.exitCode = 1;
  });
}
