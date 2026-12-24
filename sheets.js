// Google Sheets data-access layer.
//
// Replaces the old markdown-file storage. Each language maps to one worksheet
// (tab) inside a spreadsheet, one word per row. There is no header row.
//
// Two row layouts coexist on the same tab and are both read as words:
//   - native : char=A, pinyin=B, sentence=C, session=D   (older rows from this app / migration)
//   - form   : char=D, pinyin=E, sentence=F, timestamp=G (new words added in the app, or a linked Google Form)
//
// The session value (a YYYY-MM-DD date, or the date part of a timestamp)
// replaces the old "## date" markdown headers — it's how the app figures out
// which words are newest. Rows sharing a session value are one class session.
//
// Auth: a Google service account. Set GOOGLE_SERVICE_ACCOUNT_JSON to the full
// JSON of the service-account key (or GOOGLE_SERVICE_ACCOUNT_FILE to a path).
// Share each spreadsheet with the service account's client_email (Editor).

const fs = require("fs");
const { google } = require("googleapis");

const SCOPES = ["https://www.googleapis.com/auth/spreadsheets"];

let sheetsClientPromise = null;

// Reads the service-account credentials from the environment. Prefers the
// inline JSON var (best for hosts like Render); falls back to a file path.
function loadCredentials() {
  const inline = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (inline && inline.trim()) {
    try {
      return JSON.parse(inline);
    } catch {
      throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is set but is not valid JSON");
    }
  }
  const file = process.env.GOOGLE_SERVICE_ACCOUNT_FILE;
  if (file && file.trim()) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw new Error(`could not read/parse GOOGLE_SERVICE_ACCOUNT_FILE at ${file}`);
    }
  }
  throw new Error(
    "no Google credentials found — set GOOGLE_SERVICE_ACCOUNT_JSON (inline JSON) " +
      "or GOOGLE_SERVICE_ACCOUNT_FILE (path to the key file)"
  );
}

// Lazily builds and caches an authenticated Sheets API client.
function getSheetsClient() {
  if (!sheetsClientPromise) {
    sheetsClientPromise = (async () => {
      const creds = loadCredentials();
      const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: SCOPES });
      const authClient = await auth.getClient();
      return google.sheets({ version: "v4", auth: authClient });
    })().catch((err) => {
      // Don't cache a failed attempt — let the next call retry (e.g. after the
      // user fixes their env vars) instead of getting stuck on the old error.
      sheetsClientPromise = null;
      throw err;
    });
  }
  return sheetsClientPromise;
}

// True if credentials are configured at all (used so the server can warn early
// and endpoints can return a clear message instead of a stack trace).
function isConfigured() {
  return Boolean(
    (process.env.GOOGLE_SERVICE_ACCOUNT_JSON && process.env.GOOGLE_SERVICE_ACCOUNT_JSON.trim()) ||
      (process.env.GOOGLE_SERVICE_ACCOUNT_FILE && process.env.GOOGLE_SERVICE_ACCOUNT_FILE.trim())
  );
}

// Quotes a tab name for use in an A1 range (e.g. Sheet1 -> 'Sheet1'), escaping
// any single quotes inside it per the Sheets A1 convention (' -> '').
function quoteTab(tab) {
  return `'${String(tab).replace(/'/g, "''")}'`;
}

// The sheet has accumulated two row layouts over time (no header row):
//   - "native"  : char=A, pinyin=B, sentence=C, session=D  (written by this app)
//   - "form"    : char=D, pinyin=E, sentence=(none), timestamp=G
//                 (e.g. words added via a linked Google Form)
// Column H is shared by both layouts and holds the cached chiết tự (character
// component breakdown) explanation, generated once and reused instead of
// asking Claude on every flashcard view. Column I caches the Hán Việt
// reading the same way, and column J the grammar structures that come with the
// word, as a JSON array of { pattern, meaning, example } ("[]" = checked, none
// worth listing; empty = not checked yet).
// Column K holds the structured version of the chiết tự that the character
// graph is built from: a JSON object mapping each character of the word to its
// direct components, { "清": [{ part, role, meaning }] } ([] = can't be split;
// empty cell = not analysed yet). Column L holds the contexts a word was met
// in, as a JSON array of { sentence, source } (source = lesson name or "").
// normalizeRow figures out which layout a given row is and returns a common
// { char, pinyin, sentence, session, chietu, hanViet, grammar } shape, or null if
// the row has no word.
//
// A1-notation date-like timestamps (e.g. a full "2026-09-08 14:03:22") are
// trimmed to just the YYYY-MM-DD part so both layouts group into sessions the
// same way.
function sessionFromCell(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  // Pull a leading YYYY-MM-DD if present (handles both bare dates and full
  // timestamps like "2026-09-08 14:03:22" or "2026-09-08T14:03:22Z").
  const match = raw.match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : raw;
}

// Column J -> array of grammar structures, or null if the word hasn't been
// checked yet (or the cell isn't valid JSON, so it gets re-checked).
function grammarFromCell(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((g) => g && g.pattern) : null;
  } catch {
    return null;
  }
}

// Column K -> { char: [parts] }, or null if missing/invalid.
function componentsFromCell(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  try {
    const map = JSON.parse(raw);
    if (!map || typeof map !== "object" || Array.isArray(map)) return null;
    const out = {};
    Object.keys(map).forEach((char) => {
      if (Array.isArray(map[char])) out[char] = map[char].filter((p) => p && p.part);
    });
    return out;
  } catch {
    return null;
  }
}

// Column L -> array of { sentence, source }.
function contextsFromCell(value) {
  const raw = String(value || "").trim();
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((c) => c && c.sentence) : [];
  } catch {
    return [];
  }
}

// Earlier versions added words with values.append, where Google guesses which
// column the "table" starts in, so some rows were written several columns too
// far right. Returns the 0-based column such a row starts at, or -1 if the row
// is fine. A shifted row has nothing in A or D, and its first filled cells are
// a Chinese word, its pinyin and, two cells later, a date.
function shiftedStart(row) {
  const col = (i) => String((row && row[i]) || "").trim();
  if (col(0) || col(3)) return -1;
  const start = (row || []).findIndex((v) => String(v || "").trim());
  if (start <= 3) return -1;
  const looksLikeWord =
    /\p{Script=Han}/u.test(col(start)) &&
    /\p{Script=Latin}/u.test(col(start + 1)) &&
    /^\d{4}-\d{2}-\d{2}/.test(col(start + 3));
  return looksLikeWord ? start : -1;
}

function normalizeRow(row) {
  const col = (i) => String((row && row[i]) || "").trim();
  const chietu = col(7) || null; // column H, shared by both layouts
  const hanViet = col(8) || null; // column I, shared by both layouts
  const grammar = grammarFromCell(col(9)); // column J, shared by both layouts
  const components = componentsFromCell(col(10)); // column K, shared by both layouts
  const contexts = contextsFromCell(col(11)); // column L, shared by both layouts

  // Native layout: char in column A.
  if (col(0)) {
    const char = col(0);
    const pinyin = col(1);
    if (!char || !pinyin) return null;
    return {
      char,
      pinyin,
      sentence: col(2) || null,
      session: sessionFromCell(col(3)),
      chietu,
      hanViet,
      grammar,
      components,
      contexts,
    };
  }

  // Form layout: char in column D, pinyin in E, timestamp in G.
  if (col(3)) {
    const char = col(3);
    const pinyin = col(4);
    if (!char || !pinyin) return null;
    return {
      char,
      pinyin,
      sentence: col(5) || null, // tolerate an optional sentence in column F
      session: sessionFromCell(col(6)),
      chietu,
      hanViet,
      grammar,
      components,
      contexts,
    };
  }

  return null;
}

// Reads every word row for a language's tab and returns entries in the same
// shape the client already expects from the old markdown parser:
//   { char, pinyin, sentence, sessionIndex, sessionLabel, chietu, hanViet, grammar,
//     components, contexts, rowNumber }
// Handles both the native (A-D) and form (D/E/G) row layouts on the same tab.
// sessionIndex is assigned in the order sessions (dates) first appear.
// rowNumber is the 1-based sheet row, used to write the cached columns back to
// the right row later without a second lookup.
async function readEntries(spreadsheetId, tab) {
  return parseRows(await readRows(spreadsheetId, tab));
}

// Every filled cell of the tab. The whole tab rather than A:L, so it works on
// tabs with fewer columns and also sees rows that were shifted to the right.
async function readRows(spreadsheetId, tab) {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range: quoteTab(tab) });
  return res.data.values || [];
}

function parseRows(rows) {
  const sessionOrder = new Map(); // sessionLabel -> sessionIndex
  const entries = [];

  for (let i = 0; i < rows.length; i++) {
    const norm = normalizeRow(rows[i]);
    if (!norm) continue; // blank row, header-ish row, or incomplete word

    const sessionLabel = norm.session;
    let sessionIndex = -1;
    if (sessionLabel !== null) {
      if (!sessionOrder.has(sessionLabel)) sessionOrder.set(sessionLabel, sessionOrder.size);
      sessionIndex = sessionOrder.get(sessionLabel);
    }

    entries.push({
      char: norm.char,
      pinyin: norm.pinyin,
      sentence: norm.sentence,
      sessionIndex,
      sessionLabel,
      chietu: norm.chietu,
      hanViet: norm.hanViet,
      grammar: norm.grammar,
      components: norm.components,
      contexts: norm.contexts,
      rowNumber: i + 1,
    });
  }

  return entries;
}

// Returns the session label (date) of the most recently added row, or null if
// the sheet has no words yet. Uses the same dual-layout normalization as
// readEntries so it's correct whichever format the last row is in.
async function lastSessionLabel(spreadsheetId, tab) {
  const entries = await readEntries(spreadsheetId, tab);
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].sessionLabel) return entries[i].sessionLabel;
  }
  return null;
}

// ---------- writing rows ----------

const LAST_COLUMN = 12; // L

// The tab's numeric id and size, needed for the row/column requests below.
async function getTabProperties(spreadsheetId, tab) {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties(sheetId,title,gridProperties(rowCount,columnCount))",
  });
  const found = (res.data.sheets || []).find((s) => s.properties.title === tab);
  if (!found) throw new Error(`no tab named "${tab}" in the spreadsheet`);
  return found.properties;
}

// A request that widens the tab to column L if it's narrower, or nothing.
function widenRequests(props) {
  const missing = LAST_COLUMN - props.gridProperties.columnCount;
  if (missing <= 0) return [];
  return [{ appendDimension: { sheetId: props.sheetId, dimension: "COLUMNS", length: missing } }];
}

// Appends rows (arrays of strings, index 0 = column A) after the last row with
// data. Uses appendCells, not values.append: values.append guesses where the
// existing "table" starts and shifted new rows to the right, while appendCells
// always starts at column A. It's also atomic, so two adds can't collide.
async function appendRows(spreadsheetId, tab, rows) {
  if (!rows.length) return;
  const sheets = await getSheetsClient();
  const props = await getTabProperties(spreadsheetId, tab);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [
        ...widenRequests(props),
        {
          appendCells: {
            sheetId: props.sheetId,
            fields: "userEnteredValue",
            rows: rows.map((row) => ({
              values: row.map((v) => (v ? { userEnteredValue: { stringValue: String(v) } } : {})),
            })),
          },
        },
      ],
    },
  });
}

const jsonCell = (value) => (value ? JSON.stringify(value) : "");
const contextsCell = (list) => (list && list.length ? JSON.stringify(list) : "");

// Appends word rows in the "form" layout, starting at column D: char=D,
// pinyin=E, sentence=F, session=G (columns A-C are left empty), then the
// cached columns: chietu=H, hanViet=I, grammar=J, components=K, contexts=L.
// `session` is the YYYY-MM-DD label the row belongs to. Anything Claude
// couldn't generate stays empty and is filled in later.
async function appendWords(spreadsheetId, tab, words) {
  await appendRows(
    spreadsheetId,
    tab,
    words.map((w) => [
      "", "", "",
      w.char, w.pinyin, w.sentence || "", w.session || "",
      w.chietu || "", w.hanViet || "",
      jsonCell(w.grammar), jsonCell(w.components), contextsCell(w.contexts),
    ])
  );
}

// Writes the components (column K) and/or contexts (column L) of many rows in
// one request. `updates` is an array of { rowNumber, components?, contexts? }.
async function updateGraphColumns(spreadsheetId, tab, updates) {
  const data = [];
  updates.forEach((u) => {
    if (u.components) data.push({ range: `${quoteTab(tab)}!K${u.rowNumber}`, values: [[jsonCell(u.components)]] });
    if (u.contexts) data.push({ range: `${quoteTab(tab)}!L${u.rowNumber}`, values: [[contextsCell(u.contexts)]] });
  });
  if (!data.length) return;
  const sheets = await getSheetsClient();
  const widen = widenRequests(await getTabProperties(spreadsheetId, tab));
  if (widen.length) await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: widen } });
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId, requestBody: { valueInputOption: "RAW", data } });
}

// Reads the tab once and returns { entries, shiftedRows } (see shiftedStart).
async function readEntriesWithShifted(spreadsheetId, tab) {
  const rows = await readRows(spreadsheetId, tab);
  return { entries: parseRows(rows), shiftedRows: rows.filter((r) => shiftedStart(r) !== -1).length };
}

// Moves rows that were written too far right back to column D, in place.
// Only the cells of those rows are touched. Returns how many were moved.
async function repairShiftedRows(spreadsheetId, tab) {
  const rows = await readRows(spreadsheetId, tab);
  const data = [];
  rows.forEach((row, i) => {
    const start = shiftedStart(row);
    if (start === -1) return;
    // Pad with "" so the cells the row used to occupy are cleared.
    const values = row.slice(start);
    while (values.length < row.length - 3) values.push("");
    data.push({ range: `${quoteTab(tab)}!D${i + 1}`, values: [values] });
  });
  if (data.length) {
    const sheets = await getSheetsClient();
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId, requestBody: { valueInputOption: "RAW", data } });
  }
  return data.length;
}

// Writes (or overwrites) the cached chiết tự breakdown for one existing row,
// identified by its 1-based sheet row number (as returned by readEntries).
async function updateChietu(spreadsheetId, tab, rowNumber, chietu) {
  const sheets = await getSheetsClient();
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${quoteTab(tab)}!H${rowNumber}`,
    valueInputOption: "RAW",
    requestBody: { values: [[chietu]] },
  });
}

// Writes (or overwrites) the cached Hán Việt reading for one existing row.
async function updateHanViet(spreadsheetId, tab, rowNumber, hanViet) {
  const sheets = await getSheetsClient();
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${quoteTab(tab)}!I${rowNumber}`,
    valueInputOption: "RAW",
    requestBody: { values: [[hanViet]] },
  });
}

// Overwrites all three cached columns (H chiết tự, I Hán Việt, J grammar) of
// one row, e.g. after the learner asks for them to be regenerated.
async function updateWordInfo(spreadsheetId, tab, rowNumber, { chietu, hanViet, grammar }) {
  const sheets = await getSheetsClient();
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${quoteTab(tab)}!H${rowNumber}:J${rowNumber}`,
    valueInputOption: "RAW",
    requestBody: { values: [[chietu || "", hanViet || "", grammar ? JSON.stringify(grammar) : ""]] },
  });
}

// Writes the grammar structures for many rows in one request.
// `updates` is an array of { rowNumber, grammar } with grammar an array.
async function updateGrammarBatch(spreadsheetId, tab, updates) {
  if (!updates.length) return;
  const sheets = await getSheetsClient();
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      valueInputOption: "RAW",
      data: updates.map((u) => ({
        range: `${quoteTab(tab)}!J${u.rowNumber}`,
        values: [[JSON.stringify(u.grammar)]],
      })),
    },
  });
}

// ---------- study progress ----------

// Progress lives in its own worksheet next to the words, "<tab> progress",
// created on first use. Column H is what the app reads; C-G repeat the
// interesting parts of it so the sheet makes sense to a person.
const PROGRESS_HEADER = ["type", "word", "flagged", "seen", "missed", "looked up", "last practiced", "data (used by the app)"];

const progressTab = (tab) => `${tab} progress`;

const isMissingTab = (err) => /unable to parse range|no tab named/i.test((err && err.message) || "");

function progressRow({ kind, key, data }) {
  const count = (n) => (n ? String(n) : "");
  const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : "");
  const seen = kind === "day" ? Object.values(data.parts).reduce((a, b) => a + b, 0) : data.seen;
  return [
    kind, key, data.flagged ? "yes" : "", count(seen), count(data.wrong), count(data.lookups), day(data.lastSeen),
    JSON.stringify(data),
  ];
}

// -> [{ kind, key, data, rowNumber }], or null if the worksheet doesn't exist.
async function readProgress(spreadsheetId, tab) {
  let rows;
  try {
    rows = await readRows(spreadsheetId, progressTab(tab));
  } catch (err) {
    if (isMissingTab(err)) return null;
    throw err;
  }
  const records = [];
  rows.forEach((row, i) => {
    try {
      const data = JSON.parse(row[7]);
      records.push({ kind: String(row[0]), key: String(row[1]), data, rowNumber: i + 1 });
    } catch {
      // the header, or a row someone edited by hand
    }
  });
  return records;
}

async function createProgressTab(spreadsheetId, tab) {
  const sheets = await getSheetsClient();
  try {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            addSheet: {
              properties: {
                title: progressTab(tab),
                gridProperties: { rowCount: 1000, columnCount: LAST_COLUMN, frozenRowCount: 1 },
              },
            },
          },
        ],
      },
    });
  } catch (err) {
    if (/already exists/i.test(err.message || "")) return; // another device was faster
    throw err;
  }
  await appendRows(spreadsheetId, progressTab(tab), [PROGRESS_HEADER]);
}

// Writes records (see progress.js): in place if they have a rowNumber,
// otherwise as new rows.
async function writeProgress(spreadsheetId, tab, records) {
  const existing = records.filter((r) => r.rowNumber);
  if (existing.length) {
    const sheets = await getSheetsClient();
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: "RAW",
        data: existing.map((r) => ({
          range: `${quoteTab(progressTab(tab))}!A${r.rowNumber}`,
          values: [progressRow(r)],
        })),
      },
    });
  }
  await appendRows(spreadsheetId, progressTab(tab), records.filter((r) => !r.rowNumber).map(progressRow));
}

// Appends many word rows in a single request. `rows` is an array of
// { char, pinyin, sentence, session }. Used by the migration script.
async function appendEntries(spreadsheetId, tab, rows) {
  await appendRows(
    spreadsheetId,
    tab,
    rows.map((r) => [r.char, r.pinyin, r.sentence || "", r.session || ""])
  );
}

// Returns the number of existing word rows (either layout). Used by the
// migration script to avoid double-importing into a sheet that already has data.
async function countDataRows(spreadsheetId, tab) {
  const entries = await readEntries(spreadsheetId, tab);
  return entries.length;
}

module.exports = {
  isConfigured,
  readEntries,
  lastSessionLabel,
  readEntriesWithShifted,
  repairShiftedRows,
  appendWords,
  updateGraphColumns,
  appendEntries,
  updateChietu,
  updateHanViet,
  updateGrammarBatch,
  updateWordInfo,
  countDataRows,
  readProgress,
  createProgressTab,
  writeProgress,
};
