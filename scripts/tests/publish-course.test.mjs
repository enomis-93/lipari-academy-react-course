import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { activitiesToReplace, checkChapterOrder, dayTitles, deleteCourseSection, deletePage, discoverModules, loadChapters, openSection, pagesToReplace, pagesToResume, PUBLISH, renameSection, sectionsToDelete, selectDays, setSourceCode, uploadCheckpointFile, waitForCheckpointUpload } from "../publish-course.mjs";

test("sostituisce l'intero documento CodeMirror anche quando contiene già testo", async () => {
  let content = "contenuto precedente molto lungo";
  const view = {
    state: { doc: { get length() { return content.length; }, toString: () => content } },
    dispatch: ({ changes }) => {
      content = content.slice(0, changes.from) + changes.insert + content.slice(changes.to);
    },
  };
  const dialog = { getByRole: () => ({ evaluate: async (fn, value) => fn({ cmView: { view } }, value) }) };
  await setSourceCode(dialog, "<p>Nuovo contenuto</p>");
  assert.equal(content, "<p>Nuovo contenuto</p>");
});

test("segnala esplicitamente un editor sorgente non supportato", async () => {
  const dialog = { getByRole: () => ({ evaluate: async (fn, value) => fn({}, value) }) };
  await assert.rejects(setSourceCode(dialog, "test"), /CodeMirror.*non riconosciuto/);
});

test("attende il ricaricamento dopo l'attivazione della modalità modifica", async () => {
  let reloaded = false;
  let resolveNavigation;
  const navigation = new Promise((resolve) => { resolveNavigation = resolve; });
  const editing = {
    isVisible: async () => true,
    isChecked: async () => reloaded,
    check: async () => {
      setTimeout(() => { reloaded = true; resolveNavigation(); }, 20);
    },
  };
  const page = {
    goto: async () => {},
    locator: () => editing,
    waitForNavigation: () => navigation,
    waitForFunction: async (_fn, _arg, options) => {
      assert.equal(reloaded, true);
      assert.equal(options.polling, 200);
    },
  };
  await openSection(page, "https://example.test/section");
  assert.equal(reloaded, true);
});

test("non riprova e non abbandona una navigazione inattesa durante l'eliminazione", async () => {
  let handler;
  let clicks = 0;
  let opened = false;
  const frame = {};
  const deleteAction = { waitFor: async () => {}, click: async () => { clicks += 1; handler(frame); } };
  const activity = {
    getByRole: () => ({ count: async () => 1, isVisible: async () => true, click: async () => {} }),
    locator: () => deleteAction,
    hover: async () => {},
    count: async () => 1,
  };
  const page = {
    locator: () => activity,
    on: (_event, fn) => { handler = fn; },
    off: (_event, fn) => { assert.equal(handler, fn); handler = null; },
    mainFrame: () => frame,
    getByRole: () => ({ filter: () => ({ isVisible: async () => false }) }),
    waitForLoadState: async () => {},
    url: () => "https://example.test/confirmation",
    goto: async () => { opened = true; },
  };
  await assert.rejects(deletePage(page, { id: "1", title: "Test", type: "page" }, "https://example.test/section"),
    /Navigazione inattesa/);
  assert.equal(clicks, 1);
  assert.equal(opened, false);
  assert.equal(handler, null);
});

test("verifica il testo della conferma prima di eliminare un'attività", async () => {
  let deleted = false;
  let validated = false;
  const deleteAction = {
    waitFor: async () => {},
    click: async () => {},
  };
  const activity = {
    getByRole: () => ({ count: async () => 1, isVisible: async () => true, click: async () => {} }),
    locator: () => deleteAction,
    hover: async () => {},
    waitFor: async () => assert.equal(deleted, true),
    count: async () => deleted ? 0 : 1,
  };
  const dialog = {
    isVisible: async () => true,
    locator: () => ({ filter: ({ hasText }) => ({
      waitFor: async () => { assert.equal(hasText, "Test"); validated = true; },
    }) }),
    getByRole: () => ({ click: async () => { assert.equal(validated, true); deleted = true; } }),
  };
  const page = {
    locator: () => activity,
    on: () => {},
    off: () => {},
    mainFrame: () => ({}),
    getByRole: () => ({ filter: () => dialog }),
  };
  await deletePage(page, { id: "1", title: "Test", type: "quiz" });
  assert.equal(deleted, true);
});

test("salta senza errore un'attività già eliminata dalla sezione", async () => {
  const page = { locator: () => ({ count: async () => 0 }) };
  await deletePage(page, { id: "1", title: "Già eliminata", type: "page" });
});

test("carica titoli e HTML convertiti nell'ordine dei file", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "day00-publish-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "Day_00_Setup");
  const output = path.join(root, "tinymce-html", "Day_00_Setup");
  await fs.mkdir(source, { recursive: true });
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(path.join(source, "02_Secondo.md"), "> **Argomento:** Secondo\n");
  await fs.writeFile(path.join(source, "01_Primo.md"), "> **Argomento:** Primo\n");
  await fs.writeFile(path.join(output, "01_Primo.html"), "<h1>Primo</h1>");
  await fs.writeFile(path.join(output, "02_Secondo.html"), "<h1>Secondo</h1>");
  const chapters = await loadChapters(root);
  assert.deepEqual(chapters.map(({ title, file }) => ({ title, file })), [
    { title: "Primo", file: "01_Primo.html" },
    { title: "Secondo", file: "02_Secondo.html" },
  ]);
  assert.equal(chapters[0].html, "<h1>Primo</h1>");
  await fs.unlink(path.join(output, "02_Secondo.html"));
  await assert.rejects(loadChapters(root), /ENOENT/);
});

test("riusa pagine ordinate anche non contigue e blocca duplicati o inversioni", () => {
  const expected = [{ title: "Primo" }, { title: "Secondo" }, { title: "Terzo" }];
  const existing = [{ title: "Altro" }, { title: "Primo", id: "1" }];
  assert.deepEqual(checkChapterOrder(existing, expected), [{ title: "Primo", id: "1" }]);
  assert.deepEqual(checkChapterOrder([{ title: "Secondo" }], expected), [{ title: "Secondo" }]);
  assert.throws(() => checkChapterOrder([{ title: "Secondo" }, { title: "Primo" }], expected), /fuori ordine/);
  assert.throws(() => checkChapterOrder([{ title: "Primo" }, { title: "Primo" }], expected), /duplicate/);
});

test("seleziona tutti i giorni o solo quelli configurati e valida gli ID", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "day-select-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "Day_00_Setup"));
  await fs.mkdir(path.join(root, "Day_01_React"));
  const config = { days: [], chapters: {}, sections: { "00": 1070, "01": 1072 } };
  assert.deepEqual((await selectDays(root, config)).map((item) => item.day), ["00", "01"]);
  config.days = [1];
  assert.deepEqual((await selectDays(root, config)).map((item) => item.day), ["01"]);
  config.sections["01"] = null;
  await assert.rejects(selectDays(root, config), /ID sezione/);
});

test("sostituzione completa elimina tutte le pagine e selezione parziale solo quelle scelte", () => {
  const all = [
    { title: "Primo", source: "01_Primo.md" },
    { title: "Secondo", source: "02_Secondo.md" },
  ];
  const existing = [{ title: "Vecchia pagina", id: "4" }, { title: "Secondo", id: "5" }];
  assert.deepEqual(pagesToReplace(existing, { all, selected: all }, {}, "Day_00_Setup"), existing);
  assert.deepEqual(pagesToReplace(existing, { all, selected: [all[1]] }, {}, "Day_00_Setup"), [existing[1]]);
  assert.deepEqual(pagesToReplace(existing, { all, selected: [all[0]] }, {}, "Day_00_Setup"), []);
});

test("una mappa parziale non può indirizzare una pagina con titolo diverso", () => {
  const all = [{ title: "Primo", source: "01_Primo.md" }, { title: "Secondo", source: "02_Secondo.md" }];
  const map = { "Day_00_Setup/01_Primo.md": "https://dev-academy.liparipeople.com/mod/page/view.php?id=5" };
  assert.throws(() => pagesToReplace([{ title: "Altro", id: "5" }], { all, selected: [all[0]] }, map, "Day_00_Setup"), /titolo diverso/);
});

test("un giorno completo sostituisce ogni tipo di attività, una selezione parziale solo le pagine selezionate", () => {
  assert.equal(PUBLISH.resume, false);
  const all = [{ title: "Primo", source: "01_Primo.md" }, { title: "Secondo", source: "02_Secondo.md" }];
  const existing = [
    { title: "Primo", id: "1", type: "page" },
    { title: "🎯 FOCUS DEL GIORNO", id: "6", type: "page" },
    { title: "Primo", id: "2", type: "quiz" },
    { title: "Consegna", id: "3", type: "assign" },
    { title: "H5P", id: "4", type: "h5pactivity" },
    { title: "Secondo", id: "5", type: "page" },
  ];
  assert.deepEqual(activitiesToReplace(existing, { all, selected: all }, {}, "Day_00_Setup"), existing);
  assert.deepEqual(activitiesToReplace(existing, { all, selected: [all[0]] }, {}, "Day_00_Setup"), [existing[0]]);
});

test("ricava titoli canonici dei giorni e rifiuta titoli mancanti o duplicati", () => {
  const days = [{ day: "00" }, { day: "01" }];
  const map = "## Day 0 — Setup\n\n## Day 1 — React Fundamentals\n";
  assert.deepEqual([...dayTitles(map, days)], [["00", "Day 0 — Setup"], ["01", "Day 1 — React Fundamentals"]]);
  assert.throws(() => dayTitles(map, [...days, { day: "02" }]), /Titolo mancante/);
  assert.throws(() => dayTitles(`${map}\n## Day 1 — Duplicato`, days), /Titolo duplicato/);
});

test("associa intestazioni COURSE_MAP alle cartelle Day ed Extra", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "course-modules-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "Day_00_Setup"));
  await fs.mkdir(path.join(root, "Extra_JavaScript"));
  const map = [
    "## Day 0 — Setup",
    "- [Lezione](./Day_00_Setup/01_Lezione.md)",
    "",
    "## Extra — JavaScript",
    "- [Lezione](./Extra_JavaScript/01_Lezione.md)",
  ].join("\n");
  assert.deepEqual(await discoverModules(root, map), [
    { folder: "Day_00_Setup", title: "Day 0 — Setup", day: "00" },
    { folder: "Extra_JavaScript", title: "Extra — JavaScript", day: null },
  ]);
  await assert.rejects(discoverModules(root, map.replace("./Extra_JavaScript/", "./Missing_Extra/")), /Cartella del modulo non trovata/);
});

test("seleziona per eliminazione le sezioni Moodle senza corrispondenza in alcun modulo locale", () => {
  const modules = [
    { folder: "Day_00_Setup", title: "Day 0 — Setup", day: "00" },
    { folder: "Extra_JavaScript", title: "Extra — JavaScript", day: null },
  ];
  const existing = [
    { id: "1070", title: "Titolo Moodle vecchio" },
    { id: "2200", title: "Extra — JavaScript" },
    { id: "1071", title: "Competenze da Valorizzare" },
    { id: "2201", title: "Modulo non presente" },
  ];
  assert.deepEqual(sectionsToDelete(existing, modules, { "00": 1070 }), existing.slice(2));
  assert.throws(() => sectionsToDelete(existing, [
    ...modules, { folder: "Day_01_React", title: "Day 1 — React", day: "01" },
  ], { "00": 1070, "01": 1070 }), /duplicato/);
  assert.throws(() => sectionsToDelete([...existing, { id: "2202", title: "Extra — JavaScript" }], modules, { "00": 1070 }), /duplicato/);
});

test("usa il titolo canonico come fallback solo se l'ID del modulo Day non esiste", () => {
  const modules = [{ folder: "Day_00_Setup", title: "Day 0 — Setup", day: "00" }];
  const actual = [{ id: "1070", title: "Titolo vecchio" }];
  assert.deepEqual(sectionsToDelete([...actual, { id: "1079", title: "Day 0 — Setup" }], modules, { "00": 1070 }),
    [{ id: "1079", title: "Day 0 — Setup" }]);
  assert.deepEqual(sectionsToDelete([{ id: "1079", title: "Day 0 — Setup" }], modules, { "00": 1070 }), []);
});

test("riconosce una conferma di eliminazione con ampersand HTML-encoded nel titolo", async () => {
  const section = { id: "1082", title: "🚀 GIORNO 10 — Architettura Impresa, Micro-Frontend &amp; Design System" };
  let url = "";
  let deleted = false;
  const page = {
    goto: async (target) => { url = target; },
    url: () => url,
    waitForLoadState: async () => {},
    waitForFunction: async () => {},
    locator: (selector) => {
      if (selector.startsWith('li[data-for="section"]')) {
        return {
          count: async () => deleted ? 0 : 1,
          locator: () => ({ getAttribute: async () =>
            `https://dev-academy.liparipeople.com/course/format/update.php?courseid=120&sesskey=test&action=section_delete&id=${section.id}&returnurl=%2Fcourse%2Fview.php%3Fid%3D120` }),
        };
      }
      if (selector === "body") {
        return { innerText: async () => "Are you sure you want to delete section \"🚀 GIORNO 10 — Architettura Impresa, Micro-Frontend & Design System\"?" };
      }
      return {
        evaluateAll: async () => [{ index: 0, text: "Yes" }],
        nth: () => ({ click: async () => { deleted = true; } }),
      };
    },
  };
  await deleteCourseSection(page, section, "https://dev-academy.liparipeople.com/course/view.php?id=120");
  assert.equal(deleted, true);
});

test("rinomina la sezione e attende la conferma del titolo salvato", async () => {
  const calls = [];
  const input = {
    fill: async (value) => calls.push(["fill", value]),
    press: async (key) => calls.push(["press", key]),
  };
  const editor = {
    count: async () => 1,
    getAttribute: async () => "Titolo precedente",
    locator: (selector) => selector.startsWith("a")
      ? { click: async () => calls.push(["click"]) }
      : input,
  };
  const page = {
    locator: () => editor,
    waitForFunction: async (_fn, title) => calls.push(["verified", title]),
  };
  await renameSection(page, "Day 1 — React Fundamentals");
  assert.deepEqual(calls, [
    ["click"], ["fill", "Day 1 — React Fundamentals"], ["press", "Enter"],
    ["verified", "Day 1 — React Fundamentals"],
  ]);
});

test("riprende solo pagine ordinate e associate alla mappa e rifiuta attività sconosciute", () => {
  const all = [{ title: "Primo", source: "01_Primo.md" }, { title: "Secondo", source: "02_Secondo.md" }];
  const chapters = { all, selected: all };
  const existing = [{ title: "Primo", id: "1", type: "page" }];
  const map = { "Day_00_Setup/01_Primo.md": "https://dev-academy.liparipeople.com/mod/page/view.php?id=1" };
  assert.deepEqual(pagesToResume(existing, chapters, map, "Day_00_Setup"), existing);
  assert.throws(() => pagesToResume(existing, { all, selected: [all[0]] }, map, "Day_00_Setup"), /tutti i capitoli/);
  assert.throws(() => pagesToResume([...existing, { title: "Quiz", id: "2", type: "quiz" }], chapters, map, "Day_00_Setup"), /attività non riconosciuta/);
  assert.throws(() => pagesToResume(existing, chapters, {}, "Day_00_Setup"), /manca la mappa/);
  assert.throws(() => pagesToResume([{ ...existing[0], id: "2" }], chapters, map, "Day_00_Setup"), /mappa non corrisponde/);
});

test("attende il nuovo link dopo la sovrascrittura anche con parametri nell'URL", async () => {
  let overwritten = false;
  let polls = 0;
  const duplicate = {
    isVisible: async () => !overwritten,
    getByRole: () => ({ click: async () => { overwritten = true; } }),
  };
  const page = {
    getByRole: (_role, options) => options.name.test("File exists") ? duplicate : { isVisible: async () => false },
    locator: () => ({ filter: () => ({ allTextContents: async () => [] }), allTextContents: async () => [] }),
    waitForTimeout: async () => { polls += 1; },
  };
  const picker = { isVisible: async () => false };
  const editor = { locator: () => ({ evaluateAll: async () =>
    polls < 2 ? ["old"] : ["old", "https://example.test/draftfile.php/1/liparibank-day-00.zip?time=1"] }) };
  assert.equal(await waitForCheckpointUpload(page, picker, editor, "liparibank-day-00.zip", ["old"], 1000),
    "https://example.test/draftfile.php/1/liparibank-day-00.zip?time=1");
  assert.equal(overwritten, true);
});

test("segnala il nome e l'errore del file picker senza attendere un dialogo inesistente", async () => {
  const page = {
    getByRole: () => ({ isVisible: async () => false }),
    locator: (selector) => ({
      filter: () => ({ allTextContents: async () => [] }),
      allTextContents: async () => selector.includes("fp-dlg-text") ? ["File troppo grande"] : [],
    }),
    waitForTimeout: async () => {},
  };
  await assert.rejects(waitForCheckpointUpload(page, { isVisible: async () => true }, {}, "liparibank-day-00.zip", [], 1000),
    /liparibank-day-00\.zip.*File troppo grande/);
});

test("segnala immediatamente l'errore Moodle No files attached", async () => {
  const page = {
    getByRole: (_role, options) => options.name.test("Error")
      ? { isVisible: async () => true, innerText: async () => "Error\nNo files attached\nOK" }
      : { isVisible: async () => false },
    locator: () => ({ filter: () => ({ allTextContents: async () => [] }) }),
  };
  await assert.rejects(waitForCheckpointUpload(page, {}, {}, "liparibank-day-04.zip", [], 1000),
    /liparibank-day-04\.zip.*No files attached/);
});

test("riconosce l'errore del file picker Moodle senza nome accessibile", async () => {
  const page = {
    getByRole: () => ({ isVisible: async () => false }),
    locator: (selector) => ({
      filter: () => ({
        allTextContents: async () => selector.includes(":not(.filepicker)") ? ["Error\nNo files attached\nOK"] : [],
      }),
    }),
  };
  await assert.rejects(waitForCheckpointUpload(page, {}, {}, "liparibank-day-04.zip", [], 1000),
    /liparibank-day-04\.zip.*No files attached/);
});

test("invia il file esatto anche se Moodle rimpiazza l'input file dopo la selezione", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "upload-checkpoint-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "checkpoint.zip");
  await fs.writeFile(file, "zip");
  let clicked = 0;
  let selected = true;
  let attached = false;
  let shouldAttach = true;
  let setFileCalls = 0;
  let inputGeneration = 0;
  const button = { click: () => { clicked += 1; }, getClientRects: () => [1], disabled: false };
  const input = {
    getClientRects: () => [1],
    get files() { return attached ? [{ name: "checkpoint.zip", size: 3 }] : []; },
  };
  const selectedTab = { textContent: "Upload a file" };
  const pickerElement = {
    querySelector: (selector) => selector === '[role="tab"][aria-selected="true"]' && selected
      ? selectedTab
      : selector.includes(".fp-upload-btn") ? button : null,
    querySelectorAll: () => [input],
  };
  const picker = {
    getByRole: () => ({
      click: async () => {},
      locator: () => ({ waitFor: async () => {} }),
    }),
    locator: () => ({
      setInputFiles: async (target) => {
        assert.equal(target, file);
        setFileCalls += 1;
        attached = shouldAttach && setFileCalls > 1;
      },
    }),
    evaluate: async (fn, value) => {
      inputGeneration += 1;
      return fn(pickerElement, value);
    },
  };
  await uploadCheckpointFile(picker, file);
  assert.equal(clicked, 1);
  assert.equal(setFileCalls, 2);
  shouldAttach = false;
  await assert.rejects(uploadCheckpointFile(picker, file, 5), /non risulta allegato/);
  shouldAttach = true;
  selected = false;
  attached = true;
  await assert.rejects(uploadCheckpointFile(picker, file, 5), /tab Upload a file non è attivo/);
  assert.equal(clicked, 1);
  assert.ok(inputGeneration > 1);
});

test("se l'upload non termina segnala il file e non un errore sul dialogo duplicati", async () => {
  const page = {
    getByRole: () => ({ isVisible: async () => false }),
    locator: () => ({ filter: () => ({ allTextContents: async () => [] }), allTextContents: async () => [] }),
    waitForTimeout: async () => new Promise((resolve) => setTimeout(resolve, 5)),
  };
  await assert.rejects(waitForCheckpointUpload(page, { isVisible: async () => true }, {}, "liparibank-day-01.zip", [], 10),
    /Caricamento liparibank-day-01\.zip non completato/);
});

test("riconosce un link sostituito dopo overwrite anche se il numero di link non cambia", async () => {
  const page = {
    getByRole: () => ({ isVisible: async () => false }),
    locator: () => ({ filter: () => ({ allTextContents: async () => [] }), allTextContents: async () => [] }),
    waitForTimeout: async () => {},
  };
  const picker = { isVisible: async () => false };
  const editor = { locator: () => ({ evaluateAll: async () => ["https://example.test/draftfile.php/1/checkpoint.zip?time=2"] }) };
  const result = await waitForCheckpointUpload(page, picker, editor, "checkpoint.zip", ["https://example.test/draftfile.php/1/checkpoint.zip?time=1"], 1000);
  assert.equal(result, "https://example.test/draftfile.php/1/checkpoint.zip?time=2");
});
