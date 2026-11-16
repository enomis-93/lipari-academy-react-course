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
// - chapters: {} seleziona tutte le lezioni dei giorni scelti. Per limitarle, usa
//   il numero del giorno a due cifre e i numeri dei file: { "00": [1, 6], "02": [3] }.
//   I giorni non indicati in chapters mantengono tutte le lezioni.
// - sections associa ogni giorno all'ID della relativa sezione Moodle.
// - resume: true riprende una pubblicazione interrotta senza eliminare attività;
//   richiede giorni completi e pagine presenti coerenti con moodle-links.json.
// Un giorno completo sostituisce tutte le sue attività Moodle; una selezione parziale
// sostituisce solo le pagine delle lezioni selezionate, previa conferma nel terminale.
export const PUBLISH = {
  days: [0, 1],
  chapters: {},
  resume: true,
  sections: {
    "00": 1070, "01": 1072, "02": 1074, "03": 1075, "04": 1076,
    "05": 1077, "06": 1078, "07": 1079, "08": 1080, "09": 1081,
  },
};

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

async function verifyChapter(page, chapter) {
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
  if (JSON.stringify(result.sourceHeadings) !== JSON.stringify(result.savedHeadings) ||
      JSON.stringify(result.sourceCode) !== JSON.stringify(result.savedCode) ||
      result.sourceButtons !== result.savedButtons || !result.scriptPresent) {
    throw new Error(`Verifica del contenuto salvato non riuscita per "${chapter.title}": controlla la sanitizzazione Moodle.`);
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

export async function uploadCheckpointFile(picker, file) {
  const name = path.basename(file);
  const size = (await fs.stat(file)).size;
  const tab = picker.getByRole("tab", { name: /Upload a file|Carica un file/i });
  await tab.click();
  await tab.locator('xpath=self::*[@aria-selected="true"]').waitFor({ timeout: 30_000 });
  const input = picker.locator('input[name="repo_upload_file"]:visible');
  await input.setInputFiles(file);
  // Verify and submit in one browser task so a picker redraw cannot swap the form between them.
  await input.evaluate((element, expected) => {
    const pickerElement = element.closest(".moodle-dialogue.filepicker");
    const form = element.closest("form");
    const container = form?.closest(".fp-content-center");
    const button = container?.querySelector("button.fp-upload-btn");
    const selected = pickerElement?.querySelector('[role="tab"][aria-selected="true"]');
    const files = element.files;
    if (!element.isConnected || !pickerElement || !form || !button ||
        !selected || !/upload a file|carica un file/i.test(selected.textContent) ||
        !files || files.length !== 1 || files[0].name !== expected.name || files[0].size !== expected.size) {
      throw new Error(`File ${expected.name} non allegato al modulo di upload attivo; caricamento annullato.`);
    }
    button.click();
  }, { name, size });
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

async function publishChapter(page, chapter) {
  await page.locator("#id_name").fill(chapter.title);
  const html = await attachCheckpoints(page, chapter.html);
  await page.locator("#fitem_id_page").getByRole("menuitem", { name: /^(Tools|Strumenti)$/i }).click();
  await page.getByRole("menuitem", { name: /^(Source code|Codice sorgente)$/i }).click();
  const dialog = page.getByRole("dialog", { name: /^(Source code|Codice sorgente)$/i });
  await setSourceCode(dialog, html);
  await dialog.getByRole("button", { name: /^(Save|Salva)$/i }).click();
  await page.locator("#id_submitbutton").click();
  await page.waitForURL(/\/mod\/page\/view\.php/);
  await verifyChapter(page, chapter);
}

export async function selectDays(root, config) {
  const folders = (await fs.readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && /^Day_\d{2}_.+/i.test(entry.name))
    .map((entry) => ({ folder: entry.name, day: entry.name.slice(4, 6) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  if (new Set(folders.map((item) => item.day)).size !== folders.length) {
    throw new Error("Più cartelle del corso hanno lo stesso numero di giorno.");
  }
  const selected = config.days.map((day) => String(day).padStart(2, "0"));
  if (new Set(selected).size !== selected.length ||
      selected.some((day) => !folders.some((item) => item.day === day))) {
    throw new Error("Configurazione giorni non valida o duplicata.");
  }
  const days = folders.filter((item) => !selected.length || selected.includes(item.day));
  if (!days.length) throw new Error("Nessuna cartella Day trovata.");
  for (const key of Object.keys(config.chapters)) {
    if (!folders.some((item) => item.day === key)) {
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

async function saveLinkMap(map) {
  await fs.writeFile(path.join(ROOT, "moodle-links.json"), `${JSON.stringify(map, null, 2)}\n`, "utf8");
}

async function loadDay(day) {
  const chapters = await loadChapters(ROOT, day.folder);
  const selection = PUBLISH.chapters[day.day];
  if (selection && selection.some((number) => !chapters.some((chapter) => chapter.number === number))) {
    throw new Error(`Capitolo inesistente nella selezione di Day ${day.day}.`);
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
  let navigated = false;
  const onNavigation = (frame) => {
    if (frame === page.mainFrame()) navigated = true;
  };
  page.on("framenavigated", onNavigation);
  try {
    await activity.getByRole("button", { name: /^(Edit|Modifica)$/i }).click();
    const dialog = page.getByRole("dialog", { name: /Delete activity|Eliminare l'attività/i }).filter({ visible: true });
    await activity.locator('a[data-action="cmDelete"]').click({ noWaitAfter: true });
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

async function confirmReplacement(days) {
  console.log("\nAttività Moodle da eliminare prima di creare le nuove lezioni:");
  console.log("ATTENZIONE: verranno eliminati anche eventuali dati degli studenti e allegati.");
  for (const day of days) {
    console.log(`Day ${day.day}: ${day.replaced.length ? day.replaced.map((item) => `[${item.type}] ${item.title} (ID ${item.id})`).join(", ") : "(nessuna)"}`);
  }
  if (!days.some((day) => day.replaced.length)) return;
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

async function main() {
  if (!process.stdin.isTTY) {
    throw new Error("Esegui npm run publish in un terminale interattivo di VS Code per completare l'accesso e confermare la sostituzione.");
  }
  const days = await selectDays(ROOT, PUBLISH);
  const titles = dayTitles(await fs.readFile(path.join(ROOT, "COURSE_MAP.md"), "utf8"), days);
  for (const day of days) day.title = titles.get(day.day);
  for (const day of days) await convertCourse({ root: ROOT, source: day.folder });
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
    await page.goto(days[0].sectionUrl, { waitUntil: "domcontentloaded" });
    if (page.url() !== days[0].sectionUrl) {
      console.log("Accedi a Moodle nella finestra Edge con un account abilitato alla modifica, completando l'accesso Azure.");
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try {
        await prompt.question("Quando hai completato l'accesso, premi Invio per proseguire (Ctrl+C per annullare): ");
      } finally {
        prompt.close();
      }
    }

    for (const day of days) {
      await openSection(page, day.sectionUrl);
      day.existing = await activityIndex(page);
      if (PUBLISH.resume) {
        pagesToResume(day.existing, day.chapters, linkMap, day.folder);
        day.replaced = [];
      } else {
        day.replaced = activitiesToReplace(day.existing, day.chapters, linkMap, day.folder);
      }
      if (day.replaced.some((item) => item.type === "subsection")) {
        throw new Error(`Day ${day.day} contiene sottosezioni: la loro eliminazione automatica non è supportata.`);
      }
      if (day.replaced.some((item) => !item.deletable)) {
        throw new Error(`Alcune attività di Day ${day.day} non possono essere eliminate con questo account.`);
      }
      const retained = day.existing.filter((item) => item.type === "page" && !day.replaced.includes(item));
      checkChapterOrder(retained, day.chapters.all);
    }
    if (PUBLISH.resume) {
      console.log("Ripresa: le pagine già pubblicate e presenti nella mappa saranno mantenute; nessuna attività sarà eliminata.");
    } else {
      await confirmReplacement(days);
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
        await publishChapter(page, chapter);
        const currentId = new URL(page.url()).searchParams.get("id");
        if (!currentId) throw new Error(`ID Moodle mancante per "${chapter.title}".`);
        linkMap[`${day.folder}/${chapter.source}`] = `${ORIGIN}/mod/page/view.php?id=${currentId}`;
        await saveLinkMap(linkMap);
        await openSection(page, day.sectionUrl);
      }
      checkChapterOrder(await pageIndex(page), day.chapters.all);
    }

    for (const day of days) {
      await convertCourse({ root: ROOT, source: day.folder });
      const chapters = await loadDay(day);
      for (const chapter of chapters.selected) {
        const url = new URL(linkMap[`${day.folder}/${chapter.source}`]);
        await editPage(page, url.searchParams.get("id"));
        await publishChapter(page, chapter);
        console.log(`Salvato e verificato: Day ${day.day} — ${chapter.title}`);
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
