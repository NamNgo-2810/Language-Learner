const STORAGE_KEY = "lang-learner-stats-v1";
const HANVIET_PREF_KEY = "lang-learner-show-hanviet";
const CHIETU_PREF_KEY = "lang-learner-show-chietu";
const SESSION_CAP = 20;
const SENTENCE_SESSION_LENGTH = 10; // sentence builder isn't tied to the vocab list, so it's a fixed-length run

// Whether to show the Hán Việt reading on flashcards. Defaults to on, persisted
// across sessions.
function isHanVietEnabled() {
  const stored = localStorage.getItem(HANVIET_PREF_KEY);
  return stored === null ? true : stored === "1";
}

function setHanVietEnabled(enabled) {
  localStorage.setItem(HANVIET_PREF_KEY, enabled ? "1" : "0");
}

// Whether to show the chiết tự (character component) breakdown on
// flashcards. Defaults to on, persisted across sessions.
function isChietuEnabled() {
  const stored = localStorage.getItem(CHIETU_PREF_KEY);
  return stored === null ? true : stored === "1";
}

function setChietuEnabled(enabled) {
  localStorage.setItem(CHIETU_PREF_KEY, enabled ? "1" : "0");
}

const state = {
  languages: [],
  currentLanguage: null,
  entries: [],       // [{char, pinyin, sentence, sessionLabel, ...}] for the active language
  mode: null,
  queue: [],         // question objects for the current run
  index: 0,
  missed: [],        // entries missed during this run
  correctCount: 0,
};

const el = (id) => document.getElementById(id);

// ---------- AI via the local bridge ----------

// Every Claude call goes to local-bridge.js on this machine, which runs the
// Claude Code CLI, so the cloud server needs no Anthropic API key. Anything
// that has to persist (Hán Việt, chiết tự, grammar) is then saved through the
// cloud server's sheet endpoints.
const LOCAL_BRIDGE_URL = "http://localhost:8421";
const BRIDGE_UNREACHABLE =
  "can't reach the local bridge — is `node local-bridge.js` running on this machine, " +
  "and did you allow this site to access local devices?";

async function postJSON(url, payload, unreachableMessage) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error(unreachableMessage || "network error");
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    // non-JSON error page; reported below
  }
  if (!res.ok || !data.ok) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}

// POST to a bridge task, e.g. callBridge("/api/hanviet", { char }).
function callBridge(path, payload) {
  return postJSON(LOCAL_BRIDGE_URL + path, payload, BRIDGE_UNREACHABLE).catch((err) => {
    // The bridge answers unknown tasks with "not found": it was started before
    // this feature existed.
    if (err.message === "not found") throw new Error("the local bridge is an older version — stop it and run `npm run bridge` again");
    throw err;
  });
}

// POST to the cloud server (same origin).
function callServer(path, payload) {
  return postJSON(path, payload, "can't reach the server");
}

// Grammar structure names already saved for this language, so Claude reuses
// the exact name when a word shares a structure (practice stats are keyed by
// name). `excludeChar` leaves one word's own names out, e.g. when regenerating it.
function knownGrammarPatterns(excludeChar) {
  const names = new Set();
  state.entries.forEach((e) => {
    if (e.char === excludeChar) return;
    (e.grammar || []).forEach((g) => g && g.pattern && names.add(g.pattern));
  });
  return [...names];
}

const screens = {
  language: el("screen-language"),
  mode: el("screen-mode"),
  add: el("screen-add"),
  wordbase: el("screen-wordbase"),
  graph: el("screen-graph"),
  quiz: el("screen-quiz"),
  story: el("screen-story"),
  compose: el("screen-compose"),
  results: el("screen-results"),
};

// Per-language visual themes, applied to <body> once a language is chosen.
const LANGUAGE_THEMES = { mandarin: "theme-xiyouji" }; // Journey to the West (西游记)

const THEME_PREF_KEY = "lang-learner-language-theme"; // "1" = themed (default), "0" = normal

function isLanguageThemeEnabled() {
  return localStorage.getItem(THEME_PREF_KEY) !== "0";
}

let onLanguageScreen = true;

function applyLanguageTheme() {
  const themeCls = onLanguageScreen ? null : LANGUAGE_THEMES[state.currentLanguage?.id];
  const active = themeCls && isLanguageThemeEnabled() ? themeCls : null;
  Object.values(LANGUAGE_THEMES).forEach((cls) => document.body.classList.toggle(cls, cls === active));

  // The switch only shows when the current language has a theme to toggle.
  const toggle = el("theme-toggle");
  toggle.classList.toggle("hidden", !themeCls);
  toggle.textContent = active ? "◐ Normal theme" : "☁ 西游 theme";
  if (graphView) {
    nodeColor.css = null;
    graphView.refreshTheme();
  }
  toggle.title = active ? "Switch back to the normal theme" : "Switch to the Journey to the West theme";
}

function toggleLanguageTheme() {
  localStorage.setItem(THEME_PREF_KEY, isLanguageThemeEnabled() ? "0" : "1");
  applyLanguageTheme();
}

function showScreen(name) {
  Object.values(screens).forEach((s) => s.classList.add("hidden"));
  screens[name].classList.remove("hidden");
  if (name === "mode") refreshModeScreen(); // the hard-word list and progress change after every quiz
  onLanguageScreen = name === "language";
  applyLanguageTheme();
}

// ---------- stats persistence ----------

function loadStats() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
  } catch {
    return {};
  }
}

function saveStats(stats) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(stats));
}

// ---------- progress sync ----------
// The sheet holds the real history (answers, flags, lookups, grammar results,
// daily reviews and goal), so every device sees it. localStorage is a working
// copy: changes land there first and are sent a few seconds later, or when
// the page is left; what other devices did comes back with each sync. Without
// a connection the changes wait here. See progress.js for how copies merge.

const SYNC_KEY = "lang-learner-sync-v1"; // { device, langs: { mandarin: { joined, dirty: { id: 1 } } } }
const SYNC_DELAY_MS = 6000;
const SYNC_RETRY_MS = 60000;
const SYNC_REFRESH_MS = 60000; // coming back to the tab after this long fetches again

const sync = { running: null, again: false, timer: null, lastOk: 0, error: "" };

function loadSyncMeta() {
  let meta;
  try {
    meta = JSON.parse(localStorage.getItem(SYNC_KEY));
  } catch {
    meta = null;
  }
  if (!meta || !meta.device) {
    const random = [...crypto.getRandomValues(new Uint8Array(10))].map((n) => (n % 36).toString(36)).join("");
    meta = { device: random, langs: {} };
    saveSyncMeta(meta);
  }
  return meta;
}

function saveSyncMeta(meta) {
  localStorage.setItem(SYNC_KEY, JSON.stringify(meta));
}

const syncId = (kind, key) => `${kind}\t${key}`;

// Marks records of the current language as changed and schedules a sync.
function markDirty(...ids) {
  if (!state.currentLanguage) return;
  const meta = loadSyncMeta();
  const lang = (meta.langs[state.currentLanguage.id] = meta.langs[state.currentLanguage.id] || {});
  lang.dirty = lang.dirty || {};
  ids.forEach((id) => (lang.dirty[id] = 1));
  saveSyncMeta(meta);
  scheduleSync(SYNC_DELAY_MS);
}

function scheduleSync(delay) {
  clearTimeout(sync.timer);
  sync.timer = setTimeout(() => syncProgress(), delay);
}

// Stamps a record that's about to be saved. Always later than the version it
// replaces, even if another device's clock runs ahead.
function touch(rec) {
  rec.at = Math.max(Date.now(), (rec.at || 0) + 1);
}

// Everything this device knows, as Map(id -> { kind, key, data }).
function localRecords(languageId) {
  const records = new Map();
  const add = (kind, key, data) => records.set(syncId(kind, key), { kind, key, data });
  // Records from before syncing have no `at`.
  const stamped = (rec) => ({ ...rec, at: rec.at || rec.lastSeen || 1 });
  Object.entries(loadStats()[languageId] || {}).forEach(([char, rec]) => add("word", char, stamped(rec)));
  Object.entries(loadGrammarStats()[languageId] || {}).forEach(([p, rec]) => add("grammar", p, stamped(rec)));
  Object.entries(loadActivity()).forEach(([day, data]) => add("day", day, data));
  const goal = Number(localStorage.getItem(DAILY_GOAL_KEY));
  if (goal > 0) add("setting", "dailyGoal", { value: goal, at: Number(localStorage.getItem(DAILY_GOAL_AT_KEY)) || 1 });
  return records;
}

// Takes over whatever the server has that's newer. Returns the ids where this
// device is ahead, which need sending (again).
function applyRecords(languageId, incoming) {
  const local = localRecords(languageId);
  const ahead = new Set(local.keys());
  const stats = loadStats();
  const grammar = loadGrammarStats();
  const activity = loadActivity();
  const words = (stats[languageId] = stats[languageId] || {});
  const patterns = (grammar[languageId] = grammar[languageId] || {});
  const { device } = loadSyncMeta();

  incoming.forEach(({ kind, key, data }) => {
    const id = syncId(kind, key);
    const mine = local.get(id);
    if (kind === "day") {
      const parts = { ...data.parts };
      Object.entries(mine ? mine.data.parts : {}).forEach(([d, n]) => (parts[d] = Math.max(parts[d] || 0, n)));
      activity[key] = { parts, met: Boolean(data.met || (mine && mine.data.met)) };
      // Only this device's own count is ours to send.
      if ((parts[device] || 0) <= (data.parts[device] || 0) && activity[key].met === data.met) ahead.delete(id);
      return;
    }
    if (mine && mine.data.at > data.at) return;
    ahead.delete(id);
    if (kind === "word") words[key] = data;
    else if (kind === "grammar") patterns[key] = data;
    else if (kind === "setting" && key === "dailyGoal") {
      localStorage.setItem(DAILY_GOAL_KEY, String(data.value));
      localStorage.setItem(DAILY_GOAL_AT_KEY, String(data.at));
    }
  });

  // Two devices can reach the goal together without either doing so alone.
  const today = activity[localDateKey()];
  if (today && !today.met && reviewsOn(today) >= dailyGoal()) {
    today.met = true;
    ahead.add(syncId("day", localDateKey()));
  }
  saveStats(stats);
  localStorage.setItem(GRAMMAR_STATS_KEY, JSON.stringify(grammar));
  saveActivity(activity);
  return ahead;
}

// Sends what changed and takes in what other devices did. Never throws;
// failures are shown on the mode screen and retried.
function syncProgress() {
  if (!state.currentLanguage) return Promise.resolve();
  if (sync.running) {
    sync.again = true;
    return sync.running;
  }
  clearTimeout(sync.timer);
  sync.running = runSync(state.currentLanguage.id)
    .then((moreToSend) => {
      sync.error = "";
      sync.lastOk = Date.now();
      if (moreToSend || sync.again) scheduleSync(SYNC_DELAY_MS);
    })
    .catch((err) => {
      sync.error = err.message;
      scheduleSync(SYNC_RETRY_MS);
    })
    .finally(() => {
      sync.running = null;
      sync.again = false;
      renderSyncStatus();
    });
  renderSyncStatus();
  return sync.running;
}

function syncPayload(languageId) {
  const meta = loadSyncMeta();
  const lang = meta.langs[languageId] || {};
  const local = localRecords(languageId);
  // The first time, this device's whole history from before syncing goes along.
  const ids = lang.joined ? Object.keys(lang.dirty || {}) : [...local.keys()];
  return { languageId, device: meta.device, first: !lang.joined, records: ids.map((id) => local.get(id)).filter(Boolean) };
}

async function runSync(languageId) {
  const payload = syncPayload(languageId);
  const { records } = await callServer("/api/progress", payload);
  const ahead = applyRecords(languageId, records);
  const meta = loadSyncMeta();
  meta.langs[languageId] = { joined: true, dirty: Object.fromEntries([...ahead].map((id) => [id, 1])) };
  saveSyncMeta(meta);
  if (state.currentLanguage && state.currentLanguage.id === languageId) {
    renderDailyProgress();
    if (!el("screen-mode").classList.contains("hidden")) renderHardWords();
  }
  // Something the server didn't take even though it was just sent can wait.
  const sent = new Set(payload.records.map((r) => syncId(r.kind, r.key)));
  return [...ahead].some((id) => !sent.has(id));
}

// The page may be about to close: send without waiting for the answer. The
// changes stay marked as unsent, and sending them twice does no harm.
function flushProgress() {
  if (!state.currentLanguage) return;
  const payload = syncPayload(state.currentLanguage.id);
  if (payload.first || !payload.records.length) return;
  const body = JSON.stringify(payload);
  if (body.length > 20000) return; // browsers cap these; it goes out next time
  fetch("/api/progress", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {});
}

function renderSyncStatus() {
  const text = sync.error
    ? `Progress is only saved on this device for now: ${sync.error}`
    : sync.running && !sync.lastOk
      ? "Loading your progress from the sheet…"
      : sync.lastOk
        ? "Progress is saved in your sheet and shared between your devices"
        : "";
  el("sync-status").textContent = text;
  el("sync-status").classList.toggle("incorrect", Boolean(sync.error));
  el("sync-retry").classList.toggle("hidden", !sync.error);
}

function bindSyncEvents() {
  el("sync-retry").addEventListener("click", () => syncProgress());
  window.addEventListener("online", () => sync.error && syncProgress());
  window.addEventListener("pagehide", flushProgress);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushProgress();
    else if (Date.now() - sync.lastOk > SYNC_REFRESH_MS) syncProgress();
  });
}

// ---------- daily goal & streak ----------
// Every answered question (any mode, any language) counts as one review for
// today. A day keeps the streak alive once its review count reaches the daily
// goal; `met` is stored per day so changing the goal later doesn't rewrite
// past days. Stored as { "YYYY-MM-DD": { parts: { device: reviews }, met } } in
// local time: a count per device, so studying on two of them adds up.

const ACTIVITY_KEY = "lang-learner-activity-v1";
const DAILY_GOAL_KEY = "lang-learner-daily-goal";
const DAILY_GOAL_AT_KEY = "lang-learner-daily-goal-at"; // when it was last changed
const DEFAULT_DAILY_GOAL = 20;
const MIN_DAILY_GOAL = 5;
const MAX_DAILY_GOAL = 500;

function localDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// Noon on a YYYY-MM-DD key, so stepping by whole days never trips over DST.
function dateFromKey(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d, 12);
}

function loadActivity() {
  let activity;
  try {
    activity = JSON.parse(localStorage.getItem(ACTIVITY_KEY)) || {};
  } catch {
    activity = {};
  }
  // Days from before syncing are { n, met }.
  Object.keys(activity).forEach((key) => {
    const day = activity[key];
    if (!day.parts) activity[key] = { parts: { [loadSyncMeta().device]: day.n || 0 }, met: Boolean(day.met) };
  });
  return activity;
}

function reviewsOn(day) {
  return day ? Object.values(day.parts).reduce((a, b) => a + b, 0) : 0;
}

function saveActivity(activity) {
  localStorage.setItem(ACTIVITY_KEY, JSON.stringify(activity));
}

function dailyGoal() {
  const n = Number(localStorage.getItem(DAILY_GOAL_KEY));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DAILY_GOAL;
  return Math.max(MIN_DAILY_GOAL, Math.min(MAX_DAILY_GOAL, Math.round(n)));
}

function setDailyGoal(value) {
  const n = Math.max(MIN_DAILY_GOAL, Math.min(MAX_DAILY_GOAL, Math.round(Number(value) || DEFAULT_DAILY_GOAL)));
  localStorage.setItem(DAILY_GOAL_KEY, String(n));
  localStorage.setItem(DAILY_GOAL_AT_KEY, String(Date.now()));
  // Lowering the goal below today's count completes today right away.
  const activity = loadActivity();
  const today = activity[localDateKey()];
  if (today && !today.met && reviewsOn(today) >= n) {
    today.met = true;
    saveActivity(activity);
  }
  markDirty(syncId("setting", "dailyGoal"), syncId("day", localDateKey()));
  renderDailyProgress();
}

// Consecutive goal-met days ending today, or ending yesterday if today's goal
// isn't reached yet (the streak is still alive until midnight).
function currentStreak(activity = loadActivity()) {
  const day = new Date();
  day.setHours(12, 0, 0, 0);
  if (!(activity[localDateKey(day)] || {}).met) day.setDate(day.getDate() - 1);
  let streak = 0;
  while ((activity[localDateKey(day)] || {}).met) {
    streak++;
    day.setDate(day.getDate() - 1);
  }
  return streak;
}

function bestStreak(activity = loadActivity()) {
  const metDays = Object.keys(activity).filter((k) => activity[k] && activity[k].met).sort();
  let best = 0;
  let run = 0;
  let prev = null;
  metDays.forEach((key) => {
    const date = dateFromKey(key);
    run = prev && Math.round((date - prev) / 86400000) === 1 ? run + 1 : 1;
    best = Math.max(best, run);
    prev = date;
  });
  return best;
}

// Counts one review for today; celebrates the moment the goal is reached.
function logActivity() {
  const activity = loadActivity();
  const key = localDateKey();
  const day = activity[key] || { parts: {}, met: false };
  const { device } = loadSyncMeta();
  day.parts[device] = (day.parts[device] || 0) + 1;
  const justMet = !day.met && reviewsOn(day) >= dailyGoal();
  if (justMet) day.met = true;
  activity[key] = day;
  saveActivity(activity);
  markDirty(syncId("day", key));
  renderDailyProgress();
  if (justMet) showToast(`🎉 Daily goal reached! 🔥 ${currentStreak(activity)}-day streak`);
}

// Updates the header badge and the "today" card on the mode screen.
function renderDailyProgress() {
  const activity = loadActivity();
  const goal = dailyGoal();
  const day = activity[localDateKey()];
  const today = { n: reviewsOn(day), met: Boolean(day && day.met) };
  const streak = currentStreak(activity);
  const best = bestStreak(activity);

  const badge = el("stats-badge");
  badge.textContent = `🔥 ${streak} · ${today.n}/${goal} today`;
  badge.title = `Current streak: ${streak} day(s). Best: ${best}.`;
  badge.classList.remove("hidden");

  let streakText;
  if (today.met) streakText = `🔥 ${streak}-day streak`;
  else if (streak > 0) streakText = `🔥 ${streak}-day streak · reach today's goal to keep it`;
  else streakText = "Reach your daily goal to start a streak";
  el("today-streak").textContent = streakText;

  el("today-fill").style.width = `${Math.min(100, (today.n / goal) * 100)}%`;
  el("today-fill").classList.toggle("done", Boolean(today.met));
  const progress = today.met ? "✓ goal reached" : `${goal - today.n} to go`;
  el("today-label").textContent =
    `${today.n} / ${goal} reviews today · ${progress}` + (best > 0 ? ` · best streak ${best}` : "");

  const input = el("daily-goal-input");
  if (document.activeElement !== input) input.value = String(goal);
}

let toastTimer = null;

function showToast(message) {
  const toast = el("toast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 3500);
}

// How fast a "fluent" recall is (ms) vs. a "struggling" one. Answers at or
// under FAST_MS count as fully fast; at or over SLOW_MS as fully slow; linear
// in between. Tuned for typing tone-marked/numbered pinyin.
const FAST_MS = 2500;
const SLOW_MS = 12000;

// Records a quiz result. `elapsedMs` (optional) is how long a *correct* typed
// answer took; it feeds a running average (EMA) used for the remembering score
// and to resurface slow-but-correct words. `recallMs` (optional) is the same for any
// timed mode; it's compared with the learner's usual pace in that mode, so
// hesitating counts as a sign of difficulty even when the answer was right.
// Old records ({seen,wrong}) upgrade transparently.
function recordResult(languageId, char, known, elapsedMs, recallMs = elapsedMs) {
  const stats = loadStats();
  stats[languageId] = stats[languageId] || {};
  const rec = stats[languageId][char] || { seen: 0, wrong: 0 };
  const hadHistory = rec.seen > 0;
  const prevErr = recentErrorRate(rec);
  rec.seen += 1;
  if (!known) rec.wrong += 1;
  // Recent-weighted error rate: each answer moves it 40% of the way toward
  // 1 (missed) or 0 (knew it), so a few correct answers in a row cool down a
  // word you used to miss, and a fresh miss heats it right back up.
  const miss = known ? 0 : 1;
  rec.errEma = hadHistory ? prevErr * 0.6 + miss * 0.4 : miss;

  // Correct answers in a row, counting repeats within a few hours once:
  // remembering a word a day later proves more than three times in a minute.
  const streak = correctStreak(rec, prevErr, hadHistory);
  if (!known) {
    if (streak >= 2) rec.lapses = (rec.lapses || 0) + 1; // you knew it, then lost it
    rec.streak = 0;
  } else {
    const spaced = !rec.lastSeen || Date.now() - rec.lastSeen > 6 * 3600000;
    rec.streak = streak === 0 || spaced ? streak + 1 : streak;
    const slow = slowerThanUsual(state.mode, recallMs);
    if (slow !== null) rec.slow = typeof rec.slow === "number" ? rec.slow * 0.6 + slow * 0.4 : slow;
  }

  if (typeof elapsedMs === "number" && isFinite(elapsedMs) && elapsedMs > 0) {
    const clamped = Math.min(elapsedMs, 60000); // ignore afk-long outliers
    // Exponential moving average so recent speed matters more than ancient reps.
    rec.avgMs = rec.avgMs ? Math.round(rec.avgMs * 0.6 + clamped * 0.4) : Math.round(clamped);
    rec.timedReps = (rec.timedReps || 0) + 1;
  }

  rec.lastSeen = Date.now();
  stats[languageId][char] = rec;
  let boosted = [];
  if (known) {
    delete rec.boostUntil;
    delete rec.lookPending;
  } else {
    boosted = boostLookAlikes(stats[languageId], char);
  }
  touch(rec);
  saveStats(stats);
  markDirty(...[char, ...boosted].map((c) => syncId("word", c)));
  logActivity();
}

// 0 (never missed lately) .. 1 (missed every recent time). Records from before
// errEma existed fall back to their lifetime miss ratio.
function recentErrorRate(rec) {
  if (!rec || !rec.seen) return 0;
  if (typeof rec.errEma === "number") return rec.errEma;
  return rec.wrong / rec.seen;
}

// 0 (fast) .. 1 (slow) from an average response time; 0 if never timed.
function slownessFactor(rec) {
  if (!rec || !rec.avgMs) return 0;
  const t = (rec.avgMs - FAST_MS) / (SLOW_MS - FAST_MS);
  return Math.max(0, Math.min(1, t));
}

// A 0-100 "how well do I remember this" score, combining accuracy and speed.
// Returns null for words with no quiz history so the UI can show "new".
function rememberingLevel(rec) {
  if (!rec || !rec.seen) return null;
  const accuracy = (rec.seen - rec.wrong) / rec.seen; // 0..1
  const speed = 1 - slownessFactor(rec); // 1 fast .. 0 slow
  // If we have timing, weight accuracy 60% / speed 40%; otherwise accuracy only.
  const score = rec.avgMs ? accuracy * 0.6 + speed * 0.4 : accuracy;
  return Math.round(score * 100);
}

// Missing 清 usually means it's being mixed up with 请 or 情, so the closest
// words from its component families come up for review too, for a few days or
// until they're answered correctly.
const BOOST_DAYS = 3;
const BOOST_WORDS = 3;

function boostLookAlikes(langStats, char) {
  const graph = currentGraph();
  const targets = [];
  hanCharsOf(char).flatMap((ch) => siblingsOf(graph, ch).slice(0, BOOST_WORDS)).forEach((sibling) => {
    const entry =
      state.entries.find((e) => e.char === sibling) || state.entries.find((e) => e.char.includes(sibling));
    if (entry && entry.char !== char && !targets.includes(entry.char)) targets.push(entry.char);
  });
  const boosted = targets.slice(0, BOOST_WORDS);
  boosted.forEach((target) => {
    const rec = langStats[target] || { seen: 0, wrong: 0 };
    rec.boostUntil = Date.now() + BOOST_DAYS * 86400000;
    touch(rec);
    langStats[target] = rec;
  });
  return boosted;
}

function isBoosted(rec) {
  return Boolean(rec && rec.boostUntil > Date.now());
}

function statFor(char) {
  const stats = loadStats();
  return (stats[state.currentLanguage.id] && stats[state.currentLanguage.id][char]) || null;
}

// A learner-set "I don't really remember this" flag, independent of the
// auto-tracked accuracy/speed stats. Kept (and synced) with them until the
// learner unflags it.
function isFlagged(char) {
  const rec = statFor(char);
  return Boolean(rec && rec.flagged);
}

function setFlagged(char, flagged) {
  const stats = loadStats();
  stats[state.currentLanguage.id] = stats[state.currentLanguage.id] || {};
  const rec = stats[state.currentLanguage.id][char] || { seen: 0, wrong: 0 };
  rec.flagged = flagged;
  touch(rec);
  stats[state.currentLanguage.id][char] = rec;
  saveStats(stats);
  markDirty(syncId("word", char));
}

// Looking a word up means you weren't sure of it, so learned words you look up
// come back for review until you answer them correctly. Words you haven't added
// are remembered too, for the lookup screen. Checking the same word again
// within the hour is the same doubt, not a new one.
const LOOKUP_REPEAT_MS = 3600000;

function recordLookup(word) {
  const stats = loadStats();
  const langStats = (stats[state.currentLanguage.id] = stats[state.currentLanguage.id] || {});
  const rec = langStats[word] || { seen: 0, wrong: 0 };
  if (rec.lookedUpAt && Date.now() - rec.lookedUpAt < LOOKUP_REPEAT_MS) return;
  rec.lookups = (rec.lookups || 0) + 1;
  rec.lookPending = (rec.lookPending || 0) + 1;
  rec.lookedUpAt = Date.now();
  touch(rec);
  langStats[word] = rec;
  saveStats(stats);
  markDirty(syncId("word", word));
}

// Sentence Builder's questions are whole generated sentences, not vocab words
// (see launchMode), so there's nothing meaningful to flag there — hide the button.
function updateFlagButton(entry) {
  const btn = el("flag-word-btn");
  if (state.mode === "sentence" || state.mode === "dictation" || !entry || !entry.char) {
    btn.classList.add("hidden");
    return;
  }
  btn.classList.remove("hidden");
  btn.classList.toggle("active", isFlagged(entry.char));
}

function toggleCurrentFlag() {
  const entry = currentEntry();
  if (!entry || !entry.char) return;
  setFlagged(entry.char, !isFlagged(entry.char));
  updateFlagButton(entry);
}

// ---------- which words are hard ----------

// The learner's usual answer time per mode: { mode: { avg, n } }.
const PACE_KEY = "lang-learner-pace";

// 0 (usual speed or faster) .. 1 (2.5x the usual time or more), or null when
// there's no time or too little history to compare with. Updates the average.
function slowerThanUsual(mode, ms) {
  if (typeof ms !== "number" || !isFinite(ms) || ms <= 0 || ms > 60000) return null; // over a minute: they walked away
  let paces;
  try {
    paces = JSON.parse(localStorage.getItem(PACE_KEY)) || {};
  } catch {
    paces = {};
  }
  const pace = paces[mode] || { avg: ms, n: 0 };
  const slow = pace.n >= 8 ? Math.max(0, Math.min(1, (ms / pace.avg - 1) / 1.5)) : null;
  paces[mode] = { avg: pace.avg + (ms - pace.avg) / Math.min(pace.n + 1, 30), n: pace.n + 1 };
  localStorage.setItem(PACE_KEY, JSON.stringify(paces));
  return slow;
}

// How long this question took, for modes where the time says something about
// recall (not ones that wait for Claude, play audio or ask you to write).
const TIMED_MODES = new Set(["mc-pinyin", "mc-char", "context", "family"]);

function recallTime() {
  return TIMED_MODES.has(state.mode) && state.questionStart ? Date.now() - state.questionStart : undefined;
}

// Records from before streaks were kept get an estimate.
function correctStreak(rec, err = recentErrorRate(rec), answered = rec.seen > 0) {
  if (typeof rec.streak === "number") return rec.streak;
  return answered && err < 0.3 ? Math.min(3, Math.max(0, rec.seen - 1 - rec.wrong)) : 0;
}

const UNSEEN_HARDNESS = 45;
const HARD_FROM = 40;

// How hard a word is for you, 0 (solid) .. 100, only from how you've done on it:
//   misses, recent ones most   up to 60 + 10 if the last answer was wrong
//   misses over its lifetime   up to 20
//   forgotten after knowing it up to 15
//   slower than your usual     up to 15
//   likely to have faded       up to 20 (each spaced correct answer doubles how long it keeps)
// plus 15 if you just missed a look-alike. Flagged words, and ones you looked up
// and haven't answered correctly since, always count as hard.
// When a word was added plays no part.
function hardness(rec) {
  if (!rec) return UNSEEN_HARDNESS;
  let score = UNSEEN_HARDNESS;
  if (rec.seen) {
    const err = recentErrorRate(rec);
    const streak = correctStreak(rec);
    const keepsDays = 1.5 * 2 ** Math.min(streak, 6) * (1 - err / 2);
    const days = rec.lastSeen ? (Date.now() - rec.lastSeen) / 86400000 : 30;
    score =
      err * 60 +
      (rec.streak === 0 ? 10 : 0) +
      ((rec.wrong + 0.5) / (rec.seen + 2)) * 20 +
      Math.min(rec.lapses || 0, 3) * 5 +
      (rec.slow || 0) * 15 +
      (1 - 2 ** (-days / keepsDays)) * 20;
  }
  if (isBoosted(rec)) score += 15;
  if (rec.lookPending) score = Math.max(score, HARD_FROM) + Math.min(rec.lookPending, 3) * 5;
  if (rec.flagged) score = Math.max(score, 60) + 15;
  return Math.min(100, score);
}

// A word you've shown you struggle with. Words never quizzed aren't "hard",
// just unknown.
function isHard(rec) {
  return Boolean(rec) && (Boolean(rec.flagged || rec.lookPending) || (rec.seen > 0 && hardness(rec) >= HARD_FROM));
}

function uniqueWords(entries) {
  return [...new Map(entries.map((e) => [e.char, e])).values()];
}

// Hardest first. The jitter keeps near-equal words from always coming in the
// same order. Reads the stats once: this runs over the whole list.
function hardestFirst(entries, jitter = 12) {
  const stats = loadStats()[state.currentLanguage.id] || {};
  return entries
    .map((e) => ({ e, h: hardness(stats[e.char]) + Math.random() * jitter }))
    .sort((a, b) => b.h - a.h)
    .map(({ e }) => e);
}

// The words a session should cover: hard words first, up to this share of it,
// then ones never quizzed (they may be hard too, there's no telling yet), then
// the known words most likely to have faded.
const HARD_SHARE = 0.75;

function pickStudyWords(entries, count) {
  const words = uniqueWords(entries);
  if (words.length <= count) return hardestFirst(words);
  const stats = loadStats()[state.currentLanguage.id] || {};
  const hard = [];
  const unseen = [];
  const known = [];
  words.forEach((e) => {
    const rec = stats[e.char];
    if (isHard(rec) || isBoosted(rec)) hard.push(e);
    else if (!rec || !rec.seen) unseen.push(e);
    else known.push(e);
  });
  const hardRanked = hardestFirst(hard);
  const nHard = Math.min(hard.length, Math.ceil(count * HARD_SHARE));
  const picked = [...hardRanked.slice(0, nHard), ...shuffle(unseen), ...hardestFirst(known)].slice(0, count);
  // Too few others to fill the rest: go on with hard words.
  picked.push(...hardRanked.slice(nHard, nHard + count - picked.length));
  return hardestFirst(picked);
}

// A few priority words for a story or writing task, varied between calls.
function pickFocusWords(count) {
  return shuffle(pickStudyWords(state.entries, count * 2)).slice(0, count);
}

function hardReason(rec) {
  if (rec.lookPending && !rec.flagged && recentErrorRate(rec) < 0.3) return "looked up";
  if (rec.seen && rec.wrong) return `missed ${rec.wrong}/${rec.seen}`;
  if (rec.flagged) return "flagged";
  return rec.slow >= 0.4 ? "slow" : "fading";
}

const HARD_LIST_MAX = 12;

function renderHardWords() {
  const stats = loadStats()[state.currentLanguage.id] || {};
  const hard = hardestFirst(uniqueWords(state.entries).filter((e) => isHard(stats[e.char])), 0);
  el("hard-words-title").textContent = hard.length
    ? `Hardest for you right now (${hard.length})`
    : "Hardest for you right now";
  el("hard-words-list").innerHTML = hard.length
    ? hard
        .slice(0, HARD_LIST_MAX)
        .map((e) => `<button type="button" class="node-chip" data-node="${escapeAttr(entryNodeId(e))}">${escapeHtml(e.char)} <small>${hardReason(stats[e.char])}</small></button>`)
        .join("")
    : '<span class="subtle-inline">None yet. Words you miss, look up, answer slowly or start to forget will show up here and come first in every mode.</span>';
}

// groups of entries that share the same pinyin once tones are stripped
function confusableGroups(entries) {
  const byPinyin = new Map();
  entries.forEach((e) => {
    const key = normalizePinyin(e.pinyin);
    if (!byPinyin.has(key)) byPinyin.set(key, []);
    byPinyin.get(key).push(e);
  });
  return [...byPinyin.values()].filter((group) => group.length > 1);
}

function confusablesFor(entry, entries) {
  const key = normalizePinyin(entry.pinyin);
  return entries.filter((e) => e.char !== entry.char && normalizePinyin(e.pinyin) === key);
}

// ---------- init ----------

async function init() {
  try {
    const res = await fetch("/api/languages");
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "could not load languages");
    state.languages = data.languages;
  } catch (err) {
    state.languages = [];
    console.error("Failed to load languages:", err);
  }
  renderLanguageList();
  showScreen("language");
  bindStaticEvents();
  renderDailyProgress();
}

function renderLanguageList() {
  const container = el("language-list");
  container.innerHTML = "";
  state.languages.forEach((lang) => {
    const btn = document.createElement("button");
    btn.className = "lang-card";
    btn.innerHTML = `<span style="font-size:1.4rem">\u{1F5E3}️</span><span>${lang.name}</span>`;
    btn.addEventListener("click", () => selectLanguage(lang));
    container.appendChild(btn);
  });
}

// How long opening a language may wait for the progress of other devices.
const SYNC_WAIT_MS = 6000;

async function selectLanguage(lang) {
  state.currentLanguage = lang;
  const synced = Promise.race([syncProgress(), new Promise((r) => setTimeout(r, SYNC_WAIT_MS))]);
  try {
    const res = await fetch(`/api/words?languageId=${encodeURIComponent(lang.id)}`);
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "could not load words");
    state.entries = data.entries || [];
    state.shiftedRows = data.shiftedRows || 0;
  } catch (err) {
    state.entries = [];
    state.shiftedRows = 0;
    alert(`Couldn't load words for ${lang.name}: ${err.message}`);
  }
  await synced;
  entriesChanged();
  resetBulkAdd();
  showScreen("mode");
}

function refreshModeScreen() {
  refreshShiftedBanner();
  refreshGraphCard();
  renderHardWords();
  el("mode-lang-title").textContent = state.currentLanguage.name;
  const withSentence = state.entries.filter((e) => e.sentence).length;
  const confusableCount = confusableGroups(state.entries).reduce((sum, g) => sum + g.length, 0);
  el("mode-count").textContent =
    `${state.entries.length} words loaded · ${withSentence} with example sentences · ${confusableCount} in confusable pairs`;
  renderDailyProgress();
}

function bindStaticEvents() {
  bindSyncEvents();
  el("theme-toggle").addEventListener("click", toggleLanguageTheme);
  el("back-to-language").addEventListener("click", () => showScreen("language"));
  el("back-to-modes").addEventListener("click", () => showScreen("mode"));
  el("quit-quiz").addEventListener("click", () => {
    stopQuizMedia();
    showScreen("mode");
  });

  el("daily-goal-input").addEventListener("change", (e) => setDailyGoal(e.target.value));

  el("listen-play-btn").addEventListener("click", () => {
    const entry = currentEntry();
    if (entry) speakChinese(entry.char);
  });
  el("listen-slow-btn").addEventListener("click", () => {
    const entry = currentEntry();
    if (entry) speakChinese(entry.char, 0.5);
  });
  el("listen-sentence-btn").addEventListener("click", () => {
    const entry = currentEntry();
    if (entry && entry.sentence) speakChinese(entry.sentence);
  });

  el("dict-play-btn").addEventListener("click", () => {
    const entry = currentEntry();
    if (entry) speakChinese(entry.char);
  });
  el("dict-slow-btn").addEventListener("click", () => {
    const entry = currentEntry();
    if (entry) speakChinese(entry.char, 0.5);
  });
  el("dict-hint-btn").addEventListener("click", showDictationHint);
  el("dict-next-btn").addEventListener("click", advance);
  el("dict-submit").addEventListener("click", submitDictation);
  el("dict-input").addEventListener("keydown", (e) => {
    // Enter also confirms an IME candidate; only submit when not composing.
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) submitDictation();
  });

  el("strokes-hint-btn").addEventListener("click", showStrokeOutline);
  el("strokes-show-btn").addEventListener("click", showStrokeAnimation);
  el("strokes-next-btn").addEventListener("click", advance);
  document.querySelectorAll(".st-rate-btn").forEach((btn) => {
    btn.addEventListener("click", () => answerStrokesSelfRated(btn.dataset.know === "1"));
  });

  document.querySelectorAll(".mode-card").forEach((btn) => {
    btn.addEventListener("click", () => launchMode(btn.dataset.mode));
  });

  el("flag-word-btn").addEventListener("click", toggleCurrentFlag);

  el("flip-btn").addEventListener("click", flipFlashcard);
  el("regen-word-btn").addEventListener("click", regenerateCurrentWord);
  document.querySelectorAll(".fc-rate-btn").forEach((btn) => {
    btn.addEventListener("click", () => answerFlashcard(btn.dataset.know === "1"));
  });

  const hanvietToggle = el("hanviet-toggle");
  hanvietToggle.checked = isHanVietEnabled();
  hanvietToggle.addEventListener("change", () => {
    setHanVietEnabled(hanvietToggle.checked);
    const alreadyFlipped = el("flip-btn").classList.contains("hidden");
    if (!hanvietToggle.checked) {
      el("flashcard-hanviet").classList.add("hidden");
    } else if (alreadyFlipped) {
      // card is already flipped — show it right away if we have it cached,
      // otherwise fetch it now
      const entry = currentEntry();
      if (entry) {
        ensureHanViet(entry).then(() => {
          if (currentEntry() !== entry || !entry.hanViet || !isHanVietEnabled()) return;
          el("flashcard-hanviet").textContent = `Hán Việt: ${entry.hanViet}`;
          el("flashcard-hanviet").classList.remove("hidden");
        });
      }
    }
  });

  const chietuToggle = el("chietu-toggle");
  chietuToggle.checked = isChietuEnabled();
  chietuToggle.addEventListener("change", () => {
    setChietuEnabled(chietuToggle.checked);
    const alreadyFlipped = el("flip-btn").classList.contains("hidden");
    if (!chietuToggle.checked) {
      el("flashcard-chietu").classList.add("hidden");
    } else if (alreadyFlipped) {
      // card is already flipped — show it right away if we have it cached,
      // otherwise fetch it now
      const entry = currentEntry();
      if (entry) {
        ensureChietu(entry).then(() => {
          if (currentEntry() !== entry || !entry.chietu || !isChietuEnabled()) return;
          el("flashcard-chietu").textContent = `Chiết tự: ${entry.chietu}`;
          el("flashcard-chietu").classList.remove("hidden");
        });
      }
    }
  });

  el("typing-submit").addEventListener("click", submitTyping);
  el("typing-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitTyping();
  });

  el("hint-btn").addEventListener("click", showWritingHint);
  el("show-answer-btn").addEventListener("click", showWritingAnswer);
  el("writing-sentence-btn").addEventListener("click", showWritingSentenceHint);
  document.querySelectorAll(".wr-rate-btn").forEach((btn) => {
    btn.addEventListener("click", () => answerWriting(btn.dataset.know === "1"));
  });

  el("dnd-check-btn").addEventListener("click", checkSentenceOrder);
  el("dnd-reset-btn").addEventListener("click", resetSentenceBuilder);
  el("dnd-next-btn").addEventListener("click", advance);

  el("retry-missed").addEventListener("click", () => {
    const missed = state.missed.map((e) => e);
    if (state.mode === "dictation") beginDictationQueue(missed);
    else beginQuiz(state.mode, missed, { skipCap: true });
  });

  el("shifted-fix-btn").addEventListener("click", repairShiftedRows);
  el("go-to-graph").addEventListener("click", () => openGraph());
  el("back-to-modes-from-graph").addEventListener("click", () => {
    showScreen("mode");
  });
  el("graph-overview-btn").addEventListener("click", () => {
    selectGraphNode(null);
  });
  el("graph-search").addEventListener("input", (e) => {
    const id = findGraphNode(e.target.value.trim());
    if (id) selectGraphNode(id);
  });
  el("graph-build-btn").addEventListener("click", buildMissingLinks);
  // Every chip that names a node (map details, families, add results, lookup).
  document.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-node]");
    if (chip) openGraph(chip.dataset.node);
  });

  el("bulk-prepare-btn").addEventListener("click", prepareBulkAdd);
  el("bulk-go-btn").addEventListener("click", continueBulkAdd);
  el("bulk-retry-btn").addEventListener("click", annotateBulkRows);
  el("bulk-cancel-btn").addEventListener("click", resetBulkAdd);

  el("go-to-add").addEventListener("click", () => {
    el("add-lang-name").textContent = state.currentLanguage.name;
    el("add-feedback").textContent = "";
    el("add-feedback").className = "";
    el("add-recent").innerHTML = "";
    el("add-char").value = "";
    el("add-pinyin").value = "";
    el("add-sentence").value = "";
    el("add-confusable-warning").classList.add("hidden");
    el("bulk-diff").classList.add("hidden");
    showScreen("add");
  });
  el("go-to-wordbase").addEventListener("click", () => {
    el("wordbase-lang-name").textContent = state.currentLanguage.name;
    el("wordbase-search").value = "";
    renderWordbase();
    showScreen("wordbase");
    el("wordbase-search").focus();
  });
  el("back-to-modes-from-wordbase").addEventListener("click", () => {
    showScreen("mode");
  });
  el("wordbase-search").addEventListener("input", () => {
    renderWordbase();
    clearTimeout(lookupTimer);
    lookupTimer = setTimeout(noteWordbaseLookup, LOOKUP_SETTLE_MS);
  });
  el("wordbase-search").addEventListener("change", noteWordbaseLookup); // Enter, or leaving the box
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-add]");
    if (btn) quickAdd(btn.dataset.add, btn.dataset.sentence || "", btn);
  });
  el("back-to-modes-from-add").addEventListener("click", () => {
    showScreen("mode");
  });
  el("add-form").addEventListener("submit", (e) => {
    e.preventDefault();
    submitNewCharacter();
  });
  el("add-char").addEventListener("input", autoFillPinyin);
  el("generate-sentence-btn").addEventListener("click", generateSentenceForAdd);

  el("generate-story-btn").addEventListener("click", generateReviewStory);
  el("story-format").addEventListener("change", updateStoryLengthLabel);
  el("speak-story-btn").addEventListener("click", toggleSpeakStory);
  el("story-quiz-btn").addEventListener("click", openStoryQuiz);
  el("pinyin-practice-btn").addEventListener("click", togglePinyinPractice);
  el("pinyin-check-btn").addEventListener("click", checkPinyinPractice);
  el("pinyin-clear-btn").addEventListener("click", clearPinyinPractice);
  el("back-from-story-btn").addEventListener("click", () => {
    stopSpeaking();
    showScreen("mode");
  });

  el("compose-new-btn").addEventListener("click", newComposeTask);
  el("compose-check-btn").addEventListener("click", checkComposition);
  el("compose-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) checkComposition();
  });
  ["compose-kind", "compose-hsk"].forEach((id) => el(id).addEventListener("change", saveComposePrefs));
  el("back-from-compose-btn").addEventListener("click", () => showScreen("mode"));
  el("grammar-scan-btn").addEventListener("click", scanOldWordsForGrammar);

  WORD_LOOKUP_AREAS.forEach((id) => bindWordLookup(el(id)));
  bindWordPopupDismiss();
}

function escapeAttr(str) {
  return String(str).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

// ---------- mode launch (filters the pool per mode, then starts the quiz) ----------

function launchMode(mode) {
  if (!state.entries.length) {
    alert("No words yet — add some words first.");
    return;
  }
  if ((mode === "listening" || mode === "dictation") && !speechSupported) {
    alert("This browser can't play speech (no speechSynthesis). Try Chrome or Edge.");
    return;
  }
  if (mode === "strokes" && typeof window.HanziWriter === "undefined") {
    alert("The stroke-order library didn't load (it comes from cdn.jsdelivr.net). Check your connection and reload.");
    return;
  }
  if (mode === "dictation") {
    startDictation();
  } else if (mode === "story") {
    startReviewStory();
  } else if (mode === "compose") {
    startCompose();
  } else if (mode === "grammar") {
    startGrammar();
  } else if (mode === "confusables") {
    const pool = confusableGroups(state.entries).flat();
    if (!pool.length) {
      alert("No confusable pairs yet. Add characters that share a pinyin.");
      return;
    }
    beginQuiz(mode, pool);
  } else if (mode === "family") {
    const pool = state.entries.filter((e) => familyQuestionKinds(e).length);
    if (!pool.length) {
      alert("None of your words share a component yet. Open the Character Map and link your characters first.");
      return;
    }
    beginQuiz(mode, pool);
  } else if (mode === "context") {
    const pool = state.entries.filter((e) => usableContexts(e).length);
    if (!pool.length) {
      alert("None of your words have a sentence yet. Add some with a lesson text on the add screen.");
      return;
    }
    beginQuiz(mode, pool);
  } else if (mode === "sentence") {
    // Each question is a freshly generated sentence built around 1-2 of the
    // learner's words: one cycled through the priority words (so each gets its
    // turn instead of the same one repeating), sometimes plus any other word.
    const priority = pickStudyWords(state.entries, SENTENCE_SESSION_LENGTH);
    const anyCycle = shuffle(state.entries);
    const placeholders = Array.from({ length: SENTENCE_SESSION_LENGTH }, (_, i) => {
      const words = [priority[i % priority.length]];
      const extra = anyCycle[i % anyCycle.length];
      if (extra.char !== words[0].char && Math.random() < 0.6) words.push(extra);
      return { id: i, words: words.map((w) => ({ char: w.char, pinyin: w.pinyin })) };
    });
    beginQuiz(mode, placeholders, { skipCap: true });
  } else {
    beginQuiz(mode, state.entries);
  }
}

// ---------- quiz setup ----------

function beginQuiz(mode, entries, { skipCap = false } = {}) {
  if (!entries.length) return;
  const studyAll = skipCap || el("study-all-toggle").checked;
  const queue = mode === "sentence" ? entries : studyAll ? hardestFirst(uniqueWords(entries)) : pickStudyWords(entries, SESSION_CAP);

  state.mode = mode;
  state.queue = queue;
  state.index = 0;
  state.requeued = new Set();
  state.missed = [];
  state.correctCount = 0;
  showScreen("quiz");
  renderQuestion();
}

function currentEntry() {
  return state.queue[state.index];
}

function updateProgress() {
  const pct = (state.index / state.queue.length) * 100;
  el("progress-fill").style.width = `${pct}%`;
  el("progress-label").textContent = `${state.index + 1} / ${state.queue.length}`;
}

function sentenceBlankHTML(entry) {
  const blanked = entry.sentence.split(entry.char).join('<span class="blank">___</span>');
  return blanked;
}

function sentenceHighlightHTML(entry) {
  return entry.sentence.split(entry.char).join(`<span class="target">${entry.char}</span>`);
}

function setSubprompt(html) {
  const sub = el("quiz-subprompt");
  if (!html) {
    sub.classList.add("hidden");
    sub.innerHTML = "";
  } else {
    sub.classList.remove("hidden");
    sub.innerHTML = html;
  }
}

function renderQuestion() {
  updateProgress();
  const entry = currentEntry();

  el("flashcard-area").classList.add("hidden");
  el("mc-area").classList.add("hidden");
  el("typing-area").classList.add("hidden");
  el("writing-area").classList.add("hidden");
  el("dragdrop-area").classList.add("hidden");
  el("listening-area").classList.add("hidden");
  el("dictation-area").classList.add("hidden");
  el("strokes-area").classList.add("hidden");
  stopQuizMedia();
  setSubprompt(null);

  // Timestamp used to measure how long the learner takes to answer (used by the
  // typing mode's timing-based remembering score).
  state.questionStart = Date.now();

  updateFlagButton(entry);

  if (state.mode === "flashcard") {
    el("quiz-prompt").className = "prompt";
    el("quiz-prompt").textContent = entry.char;
    el("flashcard-area").classList.remove("hidden");
    el("flashcard-answer").textContent = "";
    el("flashcard-hanviet").classList.add("hidden");
    el("flashcard-hanviet").textContent = "";
    el("flashcard-chietu").classList.add("hidden");
    el("flashcard-chietu").textContent = "";
    el("flashcard-sentence").classList.add("hidden");
    el("flashcard-sentence").innerHTML = "";
    el("flashcard-grammar").classList.add("hidden");
    el("flashcard-grammar").innerHTML = "";
    el("regen-word-btn").classList.add("hidden");
    el("flip-btn").classList.remove("hidden");
    el("flashcard-rate").classList.add("hidden");
    if (isHanVietEnabled()) ensureHanViet(entry);
    if (isChietuEnabled()) ensureChietu(entry);
  } else if (state.mode === "mc-pinyin") {
    el("quiz-prompt").className = "prompt";
    el("quiz-prompt").textContent = entry.char;
    renderMultipleChoice(entry, "pinyin");
  } else if (state.mode === "mc-char") {
    el("quiz-prompt").className = "prompt pinyin-prompt";
    el("quiz-prompt").textContent = entry.pinyin;
    renderMultipleChoice(entry, "char");
  } else if (state.mode === "typing") {
    el("quiz-prompt").className = "prompt";
    el("quiz-prompt").textContent = entry.char;
    el("typing-area").classList.remove("hidden");
    el("typing-input").value = "";
    el("typing-feedback").textContent = "";
    el("typing-feedback").className = "";
    el("typing-input").focus();
  } else if (state.mode === "writing") {
    el("quiz-prompt").className = "prompt pinyin-prompt";
    el("quiz-prompt").textContent = entry.pinyin;
    el("writing-area").classList.remove("hidden");
    el("writing-hint").textContent = entry.char;
    el("writing-hint").classList.add("hidden");
    el("writing-answer").textContent = "";
    el("writing-answer").classList.add("hidden");
    el("writing-sentence").classList.add("hidden");
    el("writing-sentence").innerHTML = "";
    el("writing-sentence-btn").classList.toggle("hidden", !entry.sentence);
    el("writing-controls").classList.remove("hidden");
    el("hint-btn").disabled = false;
    el("writing-rate").classList.add("hidden");
  } else if (state.mode === "confusables") {
    renderConfusableContext(entry);
  } else if (state.mode === "family") {
    renderFamilyQuestion(entry);
  } else if (state.mode === "context") {
    renderContextQuestion(entry);
  } else if (state.mode === "sentence") {
    renderSentenceBuilder(entry);
  } else if (state.mode === "listening") {
    renderListening(entry);
  } else if (state.mode === "dictation") {
    renderDictation(entry);
  } else if (state.mode === "strokes") {
    renderStrokes(entry);
  }
}

function normalizePinyin(str) {
  return str
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // strip tone mark diacritics
    .replace(/[0-9]/g, "") // strip tone numbers like ni3
    .replace(/\s+/g, "")
    .trim();
}

// Tone-aware comparison used for grading typed pinyin answers, so "wu3"/"w\u01d4"
// count as correct but a toneless "wu" does not. Converts each syllable to a
// base + tone-number form (e.g. "w\u01d4" -> "wu3", untoned "de" -> "de5" for the
// neutral tone) so diacritic and numbered input compare equal.
const TONE_MARK_TO_NUMBER = {
  "\u0304": "1", // macron
  "\u0301": "2", // acute
  "\u030c": "3", // caron
  "\u0300": "4", // grave
};

function toneNumberedSyllable(syllable) {
  let base = "";
  let tone = "";
  for (const ch of syllable.normalize("NFD")) {
    if (TONE_MARK_TO_NUMBER[ch]) tone = TONE_MARK_TO_NUMBER[ch];
    else if (/[0-9]/.test(ch)) tone = ch; // already numbered, e.g. "wu3"
    else base += ch;
  }
  return base + (tone || "5"); // no mark/number found -> neutral tone
}

function normalizePinyinStrict(str) {
  return str
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map(toneNumberedSyllable)
    .join(" ");
}

// Typed answers for multi-syllable words often come without spaces. Numbered
// input ("yin1yue4") is split after each tone number; unspaced tone-mark input
// ("yīnyuè") is checked as same letters + same tones in the same order.
function tonesOf(str) {
  let tones = "";
  for (const ch of str.normalize("NFD")) {
    if (TONE_MARK_TO_NUMBER[ch]) tones += TONE_MARK_TO_NUMBER[ch];
    else if (/[1-4]/.test(ch)) tones += ch;
  }
  return tones;
}

function pinyinAnswerMatches(input, expected) {
  const spaced = input.trim().replace(/([1-5])(?=[a-zü])/gi, "$1 ");
  if (normalizePinyinStrict(spaced) === normalizePinyinStrict(expected)) return true;
  if (/\s/.test(input.trim())) return false;
  return normalizePinyin(input) === normalizePinyin(expected) && tonesOf(input) === tonesOf(expected);
}

// ---------- flashcard ----------

function flipFlashcard() {
  const entry = currentEntry();
  state.flipMs = Date.now() - state.questionStart; // time spent trying to remember
  el("flashcard-answer").textContent = entry.pinyin;
  if (entry.sentence) {
    el("flashcard-sentence").innerHTML = sentenceHighlightHTML(entry);
    el("flashcard-sentence").classList.remove("hidden");
  }
  el("flip-btn").classList.add("hidden");
  el("flashcard-rate").classList.remove("hidden");
  renderFlashcardGrammar(entry);
  const regen = el("regen-word-btn");
  regen.disabled = false;
  regen.textContent = "🔄 Regenerate Hán Việt, chiết tự & grammar";
  regen.classList.remove("hidden");
  if (isHanVietEnabled()) {
    ensureHanViet(entry).then(() => {
      if (currentEntry() !== entry || !entry.hanViet || !isHanVietEnabled()) return;
      const box = el("flashcard-hanviet");
      box.textContent = `Hán Việt: ${entry.hanViet}`;
      box.classList.remove("hidden");
    });
  }
  if (isChietuEnabled()) {
    ensureChietu(entry).then(() => {
      if (currentEntry() !== entry || !entry.chietu || !isChietuEnabled()) return;
      const box = el("flashcard-chietu");
      box.textContent = `Chiết tự: ${entry.chietu}`;
      box.classList.remove("hidden");
    });
  }
}

// Fetches (and caches, per entry) the Hán Việt reading, so it's already in
// hand by the time the learner flips the card instead of making them wait.
// Called as soon as a flashcard question is shown. Dedupes concurrent calls
// for the same entry via a cached in-flight promise.
function ensureHanViet(entry) {
  return ensureCachedWordField(entry, "hanViet", "/api/hanviet");
}

// Shared by Hán Việt and chiết tự: values already in the sheet arrive with
// the word list, so this only runs for words that don't have one yet. It asks
// the bridge, then saves the answer to the sheet so it's never asked again.
// Dedupes concurrent calls for the same entry via a cached in-flight promise.
// Failures are ignored: both are nice-to-haves, not critical to the flashcard.
function ensureCachedWordField(entry, field, bridgePath) {
  if (entry[field]) return Promise.resolve();
  const key = `_${field}Promise`;
  if (entry[key]) return entry[key];
  const languageId = state.currentLanguage.id;
  entry[key] = callBridge(bridgePath, { char: entry.char })
    .then((data) => {
      const value = data[field];
      if (!value) return;
      state.entries.filter((e) => e.char === entry.char).concat(entry).forEach((e) => (e[field] = value));
      callServer("/api/save-word-info", { languageId, char: entry.char, [field]: value }).catch(() => {
        // not saved — it'll just be generated again next session
      });
    })
    .catch(() => {})
    .finally(() => {
      entry[key] = null;
    });
  return entry[key];
}

// Fetches (and caches, per entry) the chiết tự (character component)
// breakdown, so it's already in hand by the time the learner flips the card.
// Called as soon as a flashcard question is shown. Dedupes concurrent calls
// for the same entry via a cached in-flight promise.
function ensureChietu(entry) {
  return ensureCachedWordField(entry, "chietu", "/api/chietu");
}

function renderFlashcardGrammar(entry) {
  const box = el("flashcard-grammar");
  const list = entry.grammar || [];
  box.innerHTML = list.length
    ? "Ngữ pháp:<ul>" +
      list
        .map(
          (g) =>
            `<li><b>${escapeHtml(g.pattern)}</b> — ${escapeHtml(g.meaning || "")}` +
            (g.example ? ` <span class="grammar-example">(${escapeHtml(g.example)})</span>` : "") +
            "</li>"
        )
        .join("") +
      "</ul>"
    : "";
  box.classList.toggle("hidden", !list.length);
}

// Re-asks Claude (via the bridge) for the flipped card's Hán Việt, chiết tự and
// grammar, overwrites the sheet, and updates the card in place.
async function regenerateCurrentWord() {
  const entry = currentEntry();
  if (!entry) return;
  const btn = el("regen-word-btn");
  btn.disabled = true;
  btn.textContent = "Regenerating…";
  try {
    const data = await callBridge("/api/word-info", {
      char: entry.char,
      pinyin: entry.pinyin,
      // Leave this word's own old names out so they don't anchor the new answer.
      knownPatterns: knownGrammarPatterns(entry.char),
    });
    await callServer("/api/save-word-info", {
      languageId: state.currentLanguage.id,
      char: entry.char,
      hanViet: data.hanViet,
      chietu: data.chietu,
      grammar: data.grammar,
    });
    // Every copy of the word in this session shares the new values.
    state.entries
      .filter((e) => e.char === entry.char)
      .concat(entry)
      .forEach((e) => {
        e.hanViet = data.hanViet || null;
        e.chietu = data.chietu || null;
        e.grammar = data.grammar || null;
      });
    if (currentEntry() !== entry) return;
    if (isHanVietEnabled() && entry.hanViet) {
      el("flashcard-hanviet").textContent = `Hán Việt: ${entry.hanViet}`;
      el("flashcard-hanviet").classList.remove("hidden");
    }
    if (isChietuEnabled() && entry.chietu) {
      el("flashcard-chietu").textContent = `Chiết tự: ${entry.chietu}`;
      el("flashcard-chietu").classList.remove("hidden");
    }
    renderFlashcardGrammar(entry);
    btn.textContent = "✅ Regenerated and saved";
  } catch (err) {
    btn.textContent = `Couldn't regenerate: ${err.message} — try again`;
    btn.disabled = false;
  }
}

// How many cards later a missed flashcard comes back within the same run.
const RELEARN_GAP = 4;

function answerFlashcard(known) {
  const entry = currentEntry();
  recordResult(state.currentLanguage.id, entry.char, known, null, state.flipMs);
  if (known) {
    state.correctCount++;
  } else {
    if (!state.missed.includes(entry)) state.missed.push(entry);
    // Show a missed card once more a few cards later, while it's still fresh.
    if (!state.requeued.has(entry)) {
      state.requeued.add(entry);
      const at = Math.min(state.index + 1 + RELEARN_GAP, state.queue.length);
      state.queue.splice(at, 0, entry);
    }
  }
  advance();
}

// ---------- writing practice ----------

function showWritingHint() {
  el("writing-hint").classList.remove("hidden");
  el("hint-btn").disabled = true;
}

function showWritingSentenceHint() {
  const entry = currentEntry();
  el("writing-sentence").innerHTML = sentenceBlankHTML(entry);
  el("writing-sentence").classList.remove("hidden");
  el("writing-sentence-btn").classList.add("hidden");
}

function showWritingAnswer() {
  const entry = currentEntry();
  el("writing-answer").textContent = entry.char;
  el("writing-answer").classList.remove("hidden");
  if (entry.sentence) {
    el("writing-sentence").innerHTML = sentenceHighlightHTML(entry);
    el("writing-sentence").classList.remove("hidden");
  }
  el("writing-sentence-btn").classList.add("hidden");
  el("writing-controls").classList.add("hidden");
  el("writing-rate").classList.remove("hidden");
}

function answerWriting(known) {
  const entry = currentEntry();
  recordResult(state.currentLanguage.id, entry.char, known);
  if (known) state.correctCount++;
  else state.missed.push(entry);
  advance();
}

// ---------- word base lookup ----------

function wordbaseStatus(entry) {
  const rec = statFor(entry.char);
  if (rec && rec.flagged) return "⚑ flagged as hard";
  if (!rec || !rec.seen) return "not practiced yet";
  return isHard(rec) ? `hard for you (${hardReason(rec)})` : `remembered (${rec.seen - rec.wrong}/${rec.seen} right)`;
}

// A search counts as a lookup once you stop typing. Only a single word: pasted
// sentences say nothing about any one word, and pinyin can mean several (there,
// opening a result counts).
const LOOKUP_SETTLE_MS = 1500;
const LOOKUP_MAX_CHARS = 6;
let lookupTimer = null;

function noteWordbaseLookup() {
  clearTimeout(lookupTimer);
  const word = el("wordbase-search").value.trim();
  if (/^\p{Script=Han}+$/u.test(word) && charLength(word) <= LOOKUP_MAX_CHARS) recordLookup(word);
}

const inWordBase = (word) => state.entries.some((e) => e.char === word);

const RECENT_LOOKUPS_MAX = 30;

function addButtonHTML(word, sentence = "") {
  return `<button type="button" class="quick-add" data-add="${escapeAttr(word)}" data-sentence="${escapeAttr(sentence)}">+ Add ${escapeHtml(word)}</button>`;
}

// Shown while the search box is empty.
function renderRecentLookups(list) {
  const stats = loadStats()[state.currentLanguage.id] || {};
  const recent = Object.keys(stats)
    .filter((word) => stats[word].lookedUpAt)
    .sort((a, b) => stats[b].lookedUpAt - stats[a].lookedUpAt)
    .slice(0, RECENT_LOOKUPS_MAX);
  if (!recent.length) return;
  list.innerHTML =
    '<h3 class="graph-heading">Words you looked up</h3>' +
    recent
      .map((word) => {
        const entry = state.entries.find((e) => e.char === word);
        const times = `${stats[word].lookups}×`;
        return entry
          ? `<button type="button" class="added-row wordbase-row" data-node="${escapeAttr(entryNodeId(entry))}"><span>${escapeHtml(word)}</span><span class="added-pinyin">${escapeHtml([entry.pinyin, times, wordbaseStatus(entry)].join(" · "))}</span></button>`
          : `<div class="added-row wordbase-row"><span>${escapeHtml(word)}</span><span class="added-pinyin">${times} · not in your word base ${addButtonHTML(word)}</span></div>`;
      })
      .join("");
}

function renderWordbase() {
  const raw = el("wordbase-search").value.trim();
  const summary = el("wordbase-summary");
  const list = el("wordbase-results");
  list.innerHTML = "";
  summary.innerHTML = "";
  if (!raw) {
    summary.textContent = `${state.entries.length} entries in your word base.`;
    renderRecentLookups(list);
    return;
  }

  const q = raw.toLowerCase();
  const qPinyin = normalizePinyin(raw);
  const hanziChars = [...new Set([...raw].filter((c) => /\p{Script=Han}/u.test(c)))];

  // Typing a component (青, 氵) also finds the characters built from it.
  const graph = currentGraph();
  const family = hanziChars.length === 1 ? familyOf(graph, hanziChars[0]) : [];

  const matches = [];
  for (const e of state.entries) {
    let rank = 0;
    if (e.char === raw) rank = 0;
    else if (hanziChars.length && e.char.includes(raw)) rank = 1;
    else if (hanziChars.length && hanziChars.some((c) => e.char.includes(c))) rank = 2;
    else if (family.some((c) => e.char.includes(c))) rank = 3;
    else if (!hanziChars.length) {
      if (qPinyin && normalizePinyin(e.pinyin || "") === qPinyin) rank = 3;
      else if (qPinyin && normalizePinyin(e.pinyin || "").includes(qPinyin)) rank = 4;
      else if ((e.hanViet || "").toLowerCase().includes(q)) rank = 4;
      else if ((e.sentence || "").toLowerCase().includes(q)) rank = 5;
      else rank = -1;
    } else rank = -1;
    if (rank >= 0) matches.push({ e, rank });
  }
  matches.sort((a, b) => a.rank - b.rank);

  // Per-character verdict for pasted Chinese text.
  if (hanziChars.length) {
    const known = (c) => state.entries.some((e) => e.char === c);
    const inWord = (c) => state.entries.some((e) => e.char !== c && e.char.includes(c));
    summary.innerHTML = hanziChars
      .map((c) => {
        const uses = familyOf(graph, c).length;
        const mark =
          (known(c) ? "✅ learned" : inWord(c) ? "🟡 only inside other words" : uses ? "🧩 not learned on its own" : "❌ not in word base") +
          (uses ? ` · component of ${uses}` : "");
        const text = `${escapeHtml(c)} <small>${mark}</small>`;
        return known(c) || inWord(c) || uses
          ? `<button type="button" class="wordbase-chip" data-node="c:${c}">${text}</button>`
          : `<span class="wordbase-chip">${text}</span>`;
      })
      .join(" ");
  } else {
    summary.textContent = matches.length ? `${matches.length} match(es).` : "No match.";
  }

  if (/^\p{Script=Han}+$/u.test(raw) && charLength(raw) <= LOOKUP_MAX_CHARS && !inWordBase(raw)) {
    summary.insertAdjacentHTML("beforeend", addButtonHTML(raw));
  }

  if (!matches.length) {
    list.innerHTML = `<div class="subtle">Nothing in your word base matches "${escapeHtml(raw)}".</div>`;
    return;
  }
  for (const { e } of matches.slice(0, 100)) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "added-row wordbase-row";
    row.dataset.node = entryNodeId(e);
    row.addEventListener("click", () => recordLookup(e.char));
    const detail = [e.pinyin, e.hanViet, e.sentence, e.sessionLabel ? `added ${e.sessionLabel}` : "", wordbaseStatus(e)]
      .filter(Boolean)
      .join(" · ");
    row.innerHTML = `<span>${escapeHtml(e.char)}</span><span class="added-pinyin">${escapeHtml(detail)}</span>`;
    list.appendChild(row);
  }
}

// ---------- review story ----------

function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Holds the plain text of the current story so TTS can read it and so the
// speak-along highlighter can map spoken character offsets back to the DOM.
let currentStoryText = "";

// Each story gets a few of the words you find hardest (the model is told to use
// all of them) plus a random mix of the rest. Longer stories get more.
const STORY_FOCUS_MAX = 6;

function pickStoryWords(length) {
  const toWord = (e, focus) => ({ char: e.char, pinyin: e.pinyin, focus });
  const words = uniqueWords(state.entries);
  if (el("study-all-toggle").checked) return words.map((e) => toWord(e, isHard(statFor(e.char))));
  const target = Math.min(words.length, Math.max(6, Math.min(18, length + 4)));
  const focus = pickFocusWords(Math.min(STORY_FOCUS_MAX, Math.ceil(target / 2)));
  const others = shuffle(words.filter((e) => !focus.some((f) => f.char === e.char))).slice(0, target - focus.length);
  return [...focus.map((e) => toWord(e, true)), ...others.map((e) => toWord(e, false))];
}

// Remembered story settings. The level is also used by Sentence Builder and
// dictation, which have no level control of their own.
const STORY_PREFS_KEY = "lang-learner-story-prefs";
const STORY_PREF_FIELDS = ["story-format", "story-word-source", "story-hsk", "story-length"];

function loadStoryPrefs() {
  try {
    return JSON.parse(localStorage.getItem(STORY_PREFS_KEY)) || {};
  } catch {
    return {};
  }
}

function saveStoryPrefs() {
  localStorage.setItem(STORY_PREFS_KEY, JSON.stringify(Object.fromEntries(STORY_PREF_FIELDS.map((id) => [id, el(id).value]))));
}

function studyLevel() {
  return Number(loadStoryPrefs()["story-hsk"]) || 3;
}

// "genre: premise" of the latest stories, sent along so the next one differs.
const STORY_HISTORY_KEY = "lang-learner-story-history";
const STORY_HISTORY_MAX = 12;

function loadStoryHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(STORY_HISTORY_KEY));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function startReviewStory() {
  stopSpeaking();
  currentStoryText = "";
  el("speak-story-btn").disabled = true;
  el("pinyin-practice-btn").disabled = true;
  resetPinyinPractice();
  resetStoryQuiz();
  const prefs = loadStoryPrefs();
  STORY_PREF_FIELDS.forEach((id) => prefs[id] && (el(id).value = prefs[id]));
  updateStoryLengthLabel();
  el("story-title").classList.add("hidden");
  el("story-text").textContent = "Press Generate for a surprise, or say what you'd like to read about.";
  const n = uniqueWords(state.entries).length;
  el("story-word-count").textContent = el("study-all-toggle").checked
    ? `Each story tries to use all ${n} words`
    : "Each story is built around words you find hard, plus a random mix of the rest";
  showScreen("story");
}

// Keeps the length control's label in sync with the chosen format.
function updateStoryLengthLabel() {
  const format = el("story-format").value;
  el("story-length-label").textContent =
    format === "conversation" ? "Length (lines)" : "Length (sentences)";
}

async function generateReviewStory() {
  stopSpeaking();
  const btn = el("generate-story-btn");
  const textEl = el("story-text");

  const freestyle = el("story-word-source").value === "freestyle";

  if (!freestyle && !state.entries.length) {
    textEl.textContent = "No words to build a story from yet — add some characters first, or switch Words to Freestyle.";
    return;
  }

  const hskLevel = Number(el("story-hsk").value) || 3;
  const length = Number(el("story-length").value) || 8;
  const words = freestyle ? [] : pickStoryWords(length);
  const format = el("story-format").value === "conversation" ? "conversation" : "story";
  const wordSource = freestyle ? "freestyle" : "vocab";
  const history = loadStoryHistory();
  saveStoryPrefs();
  el("story-title").classList.add("hidden");

  textEl.textContent = format === "conversation" ? "Generating your conversation..." : "Generating your story...";
  el("speak-story-btn").disabled = true;
  resetStoryQuiz();
  btn.disabled = true;

  try {
    const data = await callBridge("/api/generate-review-story", {
      words, hskLevel, length, format, wordSource, wish: el("story-wish").value.trim(), avoid: history,
    });
    renderReviewStory(data.story);
    prepareStoryQuiz({ story: data.story, title: data.title || "", hskLevel, format });
    if (data.title) {
      el("story-title").innerHTML = `<b>${escapeHtml(data.title)}</b><span>${escapeHtml(data.genre || "")}</span>`;
      el("story-title").classList.remove("hidden");
    }
    if (data.premise) {
      const latest = [...history, `${data.genre}: ${data.premise}`.slice(0, 200)].slice(-STORY_HISTORY_MAX);
      localStorage.setItem(STORY_HISTORY_KEY, JSON.stringify(latest));
    }
    if (freestyle) {
      // Count distinct learned words that happen to show up in the text.
      const known = new Set(state.entries.map((e) => e.char).filter((c) => c && data.story.includes(c)));
      el("story-word-count").textContent = `Freestyle · ${known.size} of your learned words appear (in blue)`;
    } else {
      const used = words.filter((w) => data.story.includes(w.char));
      const skippedFocus = words.filter((w) => w.focus && !data.story.includes(w.char));
      el("story-word-count").textContent =
        `Used ${used.length} of ${words.length} picked words` +
        (skippedFocus.length ? ` · hard words it skipped: ${skippedFocus.map((w) => w.char).join(" ")}` : "");
    }
  } catch (err) {
    textEl.textContent = `Couldn't generate a story: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

// Renders the story one character per <span> so we can (a) highlight words the
// learner has in their vocabulary, and (b) support right-click pinyin lookup
// and speak-along highlighting on any character, learned or not.
function renderReviewStory(story) {
  currentStoryText = story;
  const container = el("story-text");
  container.innerHTML = "";

  const chars = [...story];
  chars.forEach((ch, i) => {
    const span = document.createElement("span");
    span.className = "story-char";
    span.dataset.index = String(i);
    span.textContent = ch;
    container.appendChild(span);
  });
  markLearnedInStory();

  el("speak-story-btn").disabled = !story;
  el("pinyin-practice-btn").disabled = !story;
  // A freshly generated story resets any open practice panel.
  resetPinyinPractice();
}

// Highlights learned words in the story on screen. Runs again after a word is
// added from it.
function markLearnedInStory() {
  const container = el("story-text");
  const story = currentStoryText;
  if (!story) return;
  const learned = new Set(state.entries.map((e) => e.char).filter((c) => c && c.length === 1));
  const learnedMulti = state.entries.map((e) => e.char).filter((c) => c && c.length > 1);
  container.querySelectorAll(".story-char").forEach((span) => {
    if (learned.has(span.textContent)) span.classList.add("target");
  });

  // Mark characters that are part of a learned multi-character word.
  learnedMulti.forEach((word) => {
    let from = 0;
    let idx;
    while ((idx = story.indexOf(word, from)) !== -1) {
      for (let k = 0; k < [...word].length; k++) {
        const span = container.querySelector(`.story-char[data-index="${idx + k}"]`);
        if (span) span.classList.add("target");
      }
      from = idx + word.length;
    }
  });
}

// ---------- story quiz (reading comprehension) ----------

// Questions are requested as soon as a story appears, so they're usually ready
// by the time it's been read. { request, status: "loading" | "ready" | "error",
// questions, error, answered, right }
let storyQuiz = null;

function resetStoryQuiz() {
  storyQuiz = null;
  el("story-quiz").classList.add("hidden");
  el("story-quiz-list").innerHTML = "";
  el("story-quiz-score").textContent = "";
  updateStoryQuizButton();
}

function updateStoryQuizButton() {
  const btn = el("story-quiz-btn");
  const status = storyQuiz && storyQuiz.status;
  btn.disabled = !storyQuiz || status === "loading";
  btn.textContent =
    status === "loading" ? "🧠 Writing questions…" : status === "error" ? "🧠 Try the quiz again" : "🧠 Quiz me on it";
}

async function prepareStoryQuiz(request) {
  const quiz = (storyQuiz = { request, status: "loading", questions: [], answered: 0, right: 0 });
  updateStoryQuizButton();
  try {
    quiz.questions = (await callBridge("/api/story-quiz", request)).questions;
    quiz.status = "ready";
  } catch (err) {
    quiz.status = "error";
    quiz.error = err.message;
  }
  if (storyQuiz !== quiz) return; // another story was generated meanwhile
  updateStoryQuizButton();
  if (quiz.status === "error") el("story-quiz-score").textContent = "";
}

async function openStoryQuiz() {
  if (!storyQuiz) return;
  if (storyQuiz.status === "error") {
    const { request, error } = storyQuiz;
    showToast(`The questions failed: ${error}. Trying again…`);
    await prepareStoryQuiz(request);
    if (!storyQuiz || storyQuiz.request !== request) return;
    if (storyQuiz.status !== "ready") return showToast(`Couldn't write the questions: ${storyQuiz.error}`);
  }
  stopSpeaking();
  if (el("story-quiz").classList.contains("hidden")) renderStoryQuiz(storyQuiz);
  el("story-quiz").classList.remove("hidden");
  el("story-quiz").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderStoryQuiz(quiz) {
  const list = el("story-quiz-list");
  list.innerHTML = "";
  quiz.questions.forEach((q, i) => {
    const card = document.createElement("div");
    card.className = "sq-card";
    card.innerHTML =
      `<div class="sq-question">${i + 1}. ${escapeHtml(q.question)}</div>` +
      `<div class="sq-options">${q.options.map((o) => `<button type="button" class="option-btn">${escapeHtml(o)}</button>`).join("")}</div>` +
      '<div class="sq-why hidden"></div>';
    card.querySelectorAll(".option-btn").forEach((btn, k) => {
      btn.addEventListener("click", () => answerStoryQuestion(quiz, q, card, btn, q.options[k]));
    });
    list.appendChild(card);
  });
  updateStoryQuizScore(quiz);
}

function answerStoryQuestion(quiz, q, card, chosenBtn, chosen) {
  const right = chosen === q.correct;
  card.querySelectorAll(".option-btn").forEach((btn, k) => {
    btn.disabled = true;
    if (q.options[k] === q.correct) btn.classList.add("correct");
    else if (btn === chosenBtn) btn.classList.add("incorrect");
  });
  const why = card.querySelector(".sq-why");
  why.innerHTML =
    `<div>${right ? "✅" : "❌"} ${escapeHtml(q.explanation)}</div>` +
    (q.evidence ? `<div class="sq-evidence" lang="zh-CN">${escapeHtml(q.evidence)}</div>` : "");
  why.classList.remove("hidden");

  quiz.answered++;
  if (right) quiz.right++;
  // A question about one of your words also counts for that word.
  if (q.word && inWordBase(q.word)) recordResult(state.currentLanguage.id, q.word, right);
  else logActivity();
  updateStoryQuizScore(quiz);
}

function updateStoryQuizScore(quiz) {
  const total = quiz.questions.length;
  el("story-quiz-score").textContent =
    quiz.answered < total
      ? `${quiz.answered} of ${total} answered`
      : `${quiz.right} / ${total} correct` + (quiz.right === total ? " 🎉 You understood the whole story." : ". Reread the quoted sentences for the ones you missed.");
}

// ---------- story pinyin practice ----------

// Splits the story into practice lines: real newlines first (conversation
// format), otherwise sentence-by-sentence on Chinese/ASCII sentence punctuation
// so each line is a bite-sized chunk to type.
function splitStoryLines(story) {
  const byNewline = story.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (byNewline.length > 1) return byNewline;
  // Single block: split after sentence-ending punctuation, keeping the mark.
  return story
    .split(/(?<=[。！？!?…])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function resetPinyinPractice() {
  el("pinyin-practice").classList.add("hidden");
  el("pinyin-practice-lines").innerHTML = "";
  el("pinyin-practice-summary").textContent = "";
  el("pinyin-practice-btn").textContent = "⌨️ Practice pinyin";
  expectedPinyinCache.clear();
}

function togglePinyinPractice() {
  const panel = el("pinyin-practice");
  if (!panel.classList.contains("hidden")) {
    resetPinyinPractice();
    return;
  }
  if (!currentStoryText) return;
  buildPinyinPractice(currentStoryText);
  panel.classList.remove("hidden");
  el("pinyin-practice-btn").textContent = "⌨️ Hide practice";
  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// Builds one row per line: the Chinese text, an input for the pinyin, and an
// (initially empty) diff area.
function buildPinyinPractice(story) {
  const container = el("pinyin-practice-lines");
  container.innerHTML = "";
  el("pinyin-practice-summary").textContent = "";

  const lines = splitStoryLines(story);
  lines.forEach((line, i) => {
    const row = document.createElement("div");
    row.className = "pinyin-practice-line";
    row.dataset.line = line;
    row.innerHTML =
      `<div class="ppl-chinese">${escapeHtml(line)}</div>` +
      `<input type="text" class="ppl-input" data-index="${i}" autocomplete="off" ` +
      `autocapitalize="off" spellcheck="false" placeholder="type the pinyin for this line">` +
      `<div class="ppl-diff"></div>` +
      `<div class="ppl-line-status"></div>`;
    container.appendChild(row);
  });

  // Enter in a line input moves to the next one.
  const inputs = [...container.querySelectorAll(".ppl-input")];
  inputs.forEach((input, i) => {
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      if (i + 1 < inputs.length) inputs[i + 1].focus();
      else checkPinyinPractice();
    });
  });
}

function clearPinyinPractice() {
  el("pinyin-practice-lines").querySelectorAll(".ppl-input").forEach((inp) => {
    inp.value = "";
    inp.classList.remove("line-correct", "line-wrong");
  });
  el("pinyin-practice-lines").querySelectorAll(".ppl-diff").forEach((d) => {
    d.classList.remove("show");
    d.innerHTML = "";
  });
  el("pinyin-practice-lines").querySelectorAll(".ppl-line-status").forEach((s) => (s.textContent = ""));
  el("pinyin-practice-summary").textContent = "";
}

// Converts a line's characters to the expected pinyin, then diffs the typed
// answer against it syllable by syllable (tone-aware). Expected pinyin comes
// from the server's /api/pinyin (same engine used everywhere else).
async function checkPinyinPractice() {
  const rows = [...el("pinyin-practice-lines").querySelectorAll(".pinyin-practice-line")];
  if (!rows.length) return;

  const checkBtn = el("pinyin-check-btn");
  checkBtn.disabled = true;
  checkBtn.textContent = "Checking…";

  let totalSyl = 0;
  let correctSyl = 0;
  let perfectLines = 0;

  try {
    for (const row of rows) {
      const input = row.querySelector(".ppl-input");
      const diffEl = row.querySelector(".ppl-diff");
      const statusEl = row.querySelector(".ppl-line-status");

      const expected = await expectedPinyinFor(row.dataset.line);
      const expectedSyls = splitPinyinSyllables(expected);
      const yourSyls = splitPinyinSyllables(input.value);

      const diff = diffPinyin(yourSyls, expectedSyls);
      diffEl.innerHTML = diff.html;
      diffEl.classList.add("show");

      totalSyl += diff.total;
      correctSyl += diff.correct;
      const linePerfect = diff.correct === diff.total && diff.total > 0 && yourSyls.length === expectedSyls.length;
      if (linePerfect) perfectLines++;

      input.classList.toggle("line-correct", linePerfect);
      input.classList.toggle("line-wrong", !linePerfect);
      statusEl.textContent = diff.total
        ? `${diff.correct} / ${diff.total} syllables correct`
        : "";
    }

    const pct = totalSyl ? Math.round((correctSyl / totalSyl) * 100) : 0;
    el("pinyin-practice-summary").innerHTML =
      `<strong>${correctSyl} / ${totalSyl}</strong> syllables correct across all lines ` +
      `(${pct}%) · ${perfectLines} / ${rows.length} lines perfect`;
  } finally {
    checkBtn.disabled = false;
    checkBtn.textContent = "✓ Check pinyin";
  }
}

// Caches expected pinyin per line so re-checking doesn't re-hit the server.
const expectedPinyinCache = new Map();

async function expectedPinyinFor(line) {
  if (expectedPinyinCache.has(line)) return expectedPinyinCache.get(line);
  try {
    const res = await fetch("/api/pinyin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ char: line }),
    });
    const data = await res.json();
    const pinyin = res.ok && data.ok ? data.pinyin || "" : "";
    expectedPinyinCache.set(line, pinyin);
    return pinyin;
  } catch {
    return "";
  }
}

// Normalizes a pinyin string into comparable syllables. Drops anything that
// isn't a pinyin syllable (punctuation, stray marks) so only real syllables are
// compared. Each syllable is kept in both display form and a tone-numbered key.
function splitPinyinSyllables(str) {
  if (!str) return [];
  return str
    .toLowerCase()
    .normalize("NFD") // decompose so tone marks become combining chars first
    .replace(/[^a-zü\u0300-\u036f0-9\s]/g, " ") // drop punctuation, keep letters/marks/digits
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((syl) => ({ display: syl.normalize("NFC"), key: toneNumberedSyllable(syl) }));
}

// Longest-common-subsequence diff over tone-numbered syllable keys, so a single
// missing or extra syllable doesn't knock everything after it out of alignment.
function diffPinyin(yours, expected) {
  const n = yours.length;
  const m = expected.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = yours[i].key === expected[j].key
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const parts = [];
  let correct = 0;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (yours[i].key === expected[j].key) {
      parts.push(`<span class="diff-syl ok">${escapeHtml(expected[j].display)}</span>`);
      correct++;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      // extra syllable the learner typed
      parts.push(`<span class="diff-syl extra">${escapeHtml(yours[i].display)}</span>`);
      i++;
    } else {
      // syllable the learner missed
      parts.push(`<span class="diff-syl missing">${escapeHtml(expected[j].display)}</span>`);
      j++;
    }
  }
  while (i < n) parts.push(`<span class="diff-syl extra">${escapeHtml(yours[i++].display)}</span>`);
  while (j < m) parts.push(`<span class="diff-syl missing">${escapeHtml(expected[j++].display)}</span>`);

  return { html: parts.join(""), correct, total: m };
}

// ---------- story text-to-speech ----------

const speechSupported = typeof window !== "undefined" && "speechSynthesis" in window;

// Picks the best available Mandarin voice, if the browser has one.
function pickChineseVoice() {
  if (!speechSupported) return null;
  const voices = window.speechSynthesis.getVoices();
  return (
    voices.find((v) => /^zh(-|_)?(cn|hans)?/i.test(v.lang)) ||
    voices.find((v) => /^zh/i.test(v.lang)) ||
    null
  );
}

function clearSpeakingHighlight() {
  document.querySelectorAll(".story-char.speaking").forEach((s) => s.classList.remove("speaking"));
}

function stopSpeaking() {
  if (speechSupported) window.speechSynthesis.cancel();
  clearSpeakingHighlight();
  const btn = el("speak-story-btn");
  if (btn) btn.textContent = "🔊 Speak";
}

function toggleSpeakStory() {
  if (!speechSupported) {
    alert("Your browser doesn't support speech synthesis.");
    return;
  }
  // If already speaking, treat the button as Stop.
  if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
    stopSpeaking();
    return;
  }
  if (!currentStoryText) return;

  // Chrome silently stops a single long utterance after ~15 seconds, cutting
  // the story off mid-sentence, so queue one utterance per sentence instead.
  const voice = pickChineseVoice();
  const chunks = splitForSpeech(currentStoryText);
  chunks.forEach(({ text, offset }, i) => {
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "zh-CN";
    if (voice) utter.voice = voice;
    utter.rate = 0.9;

    // Highlight the character currently being spoken (where the browser reports
    // boundary events — support varies, so this is a best-effort nicety).
    // Indexes are per-utterance, so shift them back into the full story.
    utter.onboundary = (e) => {
      if (typeof e.charIndex !== "number") return;
      clearSpeakingHighlight();
      const idx = [...text.slice(0, e.charIndex)].length + offset;
      const span = el("story-text").querySelector(`.story-char[data-index="${idx}"]`);
      if (span) span.classList.add("speaking");
    };
    if (i === chunks.length - 1) utter.onend = stopSpeaking;
    utter.onerror = (e) => {
      // cancel() fires "interrupted"/"canceled" on every queued utterance
      if (e.error !== "interrupted" && e.error !== "canceled") stopSpeaking();
    };
    window.speechSynthesis.speak(utter);
  });

  el("speak-story-btn").textContent = "⏹ Stop";
}

// Splits text into sentence-sized pieces (keeping the end punctuation), each
// with its offset in code points so highlights line up with the story spans.
function splitForSpeech(text) {
  const pieces = text.match(/[^。！？!?；;\n]+[。！？!?；;\n]*|[。！？!?；;\n]+/g) || [text];
  const chunks = [];
  let offset = 0;
  for (const piece of pieces) {
    if (piece.trim()) chunks.push({ text: piece, offset });
    offset += [...piece].length;
  }
  return chunks.length ? chunks : [{ text, offset: 0 }];
}

// Some browsers load voices asynchronously; nudge the list to populate.
if (speechSupported) {
  window.speechSynthesis.onvoiceschanged = () => {};
}

// ---------- write in Chinese ----------

const COMPOSE_PREFS_KEY = "lang-learner-compose-prefs";
const GRAMMAR_STATS_KEY = "lang-learner-grammar-stats-v1";

// The task on screen, and whether its result was already recorded — checking
// an edited answer again shouldn't count the same task twice in the stats.
let composeTask = null;
let composeRecorded = false;

function loadComposePrefs() {
  try {
    return JSON.parse(localStorage.getItem(COMPOSE_PREFS_KEY)) || {};
  } catch {
    return {};
  }
}

function saveComposePrefs() {
  localStorage.setItem(
    COMPOSE_PREFS_KEY,
    JSON.stringify({
      kind: el("compose-kind").value,
      hsk: el("compose-hsk").value,
    })
  );
}

// Per-language grammar pattern stats, kept separately from word stats but with
// the same recent-weighted error rate, so a pattern you keep getting wrong is
// picked for more tasks until you get it right a few times.
function loadGrammarStats() {
  try {
    return JSON.parse(localStorage.getItem(GRAMMAR_STATS_KEY)) || {};
  } catch {
    return {};
  }
}

function recordPatternResult(pattern, ok) {
  if (!pattern) return;
  const stats = loadGrammarStats();
  const langStats = (stats[state.currentLanguage.id] = stats[state.currentLanguage.id] || {});
  const rec = langStats[pattern] || { seen: 0, wrong: 0 };
  const miss = ok ? 0 : 1;
  rec.errEma = rec.seen ? rec.errEma * 0.6 + miss * 0.4 : miss;
  rec.seen += 1;
  if (!ok) rec.wrong += 1;
  rec.lastSeen = Date.now();
  touch(rec);
  langStats[pattern] = rec;
  localStorage.setItem(GRAMMAR_STATS_KEY, JSON.stringify(stats));
  markDirty(syncId("grammar", pattern));
}

function weakPatterns() {
  const langStats = loadGrammarStats()[state.currentLanguage.id] || {};
  return Object.keys(langStats).filter((p) => langStats[p].errEma >= 0.3);
}

// 2-3 of the words you find hardest — few enough that a short paragraph can use
// them all naturally.
function pickComposeWords() {
  return pickFocusWords(Math.random() < 0.5 ? 2 : 3).map((e) => ({ char: e.char, pinyin: e.pinyin }));
}

// Grammar Practice reuses the writing screen: same grader and pattern stats,
// but each task targets one structure saved with the learner's own words.
let composeGrammarMode = false;
let lastGrammarPattern = null;

function setComposeMode(grammar) {
  composeGrammarMode = grammar;
  composeTask = null;
  el("compose-title").textContent = grammar ? "Grammar Practice" : "Write in Chinese";
  el("compose-intro").textContent = grammar
    ? "Each task practices one grammar structure that came with your words, in a short passage to translate. Structures you get wrong come back more often."
    : "Each task uses a few of your words and one grammar pattern. Patterns you get wrong come back more often.";
  el("compose-kind-control").classList.toggle("hidden", grammar);
  el("grammar-scan").classList.toggle("hidden", !grammar);
  el("compose-task-text").textContent = grammar
    ? "Pick a difficulty, then press New task."
    : "Pick a task type and difficulty, then press New task.";
  el("compose-source").classList.add("hidden");
  el("compose-targets").classList.add("hidden");
  el("compose-feedback").classList.add("hidden");
  el("compose-input").value = "";
  el("compose-input").disabled = true;
  el("compose-check-btn").disabled = true;
}

function startCompose() {
  const prefs = loadComposePrefs();
  if (prefs.kind) el("compose-kind").value = prefs.kind;
  if (prefs.hsk) el("compose-hsk").value = prefs.hsk;
  setComposeMode(false);
  showScreen("compose");
}

function startGrammar() {
  startCompose();
  setComposeMode(true);
  updateGrammarScanStatus();
}

// Every saved structure, merged across the words that share it:
// [{ pattern, meaning, example, entries: [entry, ...] }].
function grammarItems() {
  const byPattern = new Map();
  state.entries.forEach((e) => {
    (e.grammar || []).forEach((g) => {
      if (!byPattern.has(g.pattern)) byPattern.set(g.pattern, { ...g, entries: [] });
      byPattern.get(g.pattern).entries.push(e);
    });
  });
  return [...byPattern.values()];
}

// Favors structures you keep getting wrong, ones you haven't practiced yet,
// and ones that came with words you find hard; never the same one twice in a row.
function pickGrammarItem() {
  let items = grammarItems();
  if (items.length > 1) items = items.filter((it) => it.pattern !== lastGrammarPattern);
  if (!items.length) return null;
  const langStats = loadGrammarStats()[state.currentLanguage.id] || {};
  const hardestOf = (it) => Math.max(...it.entries.map((e) => hardness(statFor(e.char))));
  const weigh = (it) => {
    const rec = langStats[it.pattern];
    let w = 1;
    if (!rec) w += 3;
    else w += rec.errEma * 6;
    w += hardestOf(it) / 25;
    return w;
  };
  // Weighted draw.
  const weights = items.map(weigh);
  let r = Math.random() * weights.reduce((a, b) => a + b, 0);
  const item = items.find((_, i) => (r -= weights[i]) <= 0) || items[items.length - 1];
  lastGrammarPattern = item.pattern;
  return item;
}

function updateGrammarScanStatus() {
  const unchecked = state.entries.filter((e) => e.grammar == null).length;
  const structures = grammarItems().length;
  el("grammar-scan-status").textContent =
    `${structures} structure${structures === 1 ? "" : "s"} from your words` +
    (unchecked ? ` · ${unchecked} word${unchecked === 1 ? "" : "s"} not scanned yet` : " · all words scanned");
  el("grammar-scan-btn").disabled = !unchecked;
}

// Words per bridge call. Each batch is saved before the next starts, so a long
// list keeps its progress if a later batch fails.
const GRAMMAR_SCAN_BATCH = 80;

// Sends every not-yet-scanned word to Claude (via the bridge) in batches, saves
// each batch to the sheet, and updates the session in place. Words that come
// back with no structures are saved as an empty list ("scanned, none").
async function scanOldWordsForGrammar() {
  const btn = el("grammar-scan-btn");
  const status = el("grammar-scan-status");
  const languageId = state.currentLanguage.id;
  // Duplicate rows of the same word are scanned once; the server updates them all.
  const pending = [
    ...new Map(state.entries.filter((e) => e.grammar == null).map((e) => [e.char, e])).values(),
  ].map((e) => ({ char: e.char, pinyin: e.pinyin }));
  if (!pending.length) return;

  btn.disabled = true;
  let scanned = 0;
  let found = 0;
  try {
    for (let i = 0; i < pending.length; i += GRAMMAR_SCAN_BATCH) {
      const batch = pending.slice(i, i + GRAMMAR_SCAN_BATCH);
      status.textContent =
        `Scanning your words for grammar structures… ${scanned} of ${pending.length} done (each batch can take a few minutes)`;
      const data = await callBridge("/api/grammar-batch", { words: batch, knownPatterns: knownGrammarPatterns() });
      const byChar = new Map(data.words.map((w) => [w.char, w.grammar]));
      const results = batch.map((w) => ({ char: w.char, grammar: byChar.get(w.char) || [] }));
      await callServer("/api/save-grammar", { languageId, words: results });
      results.forEach(({ char, grammar }) => {
        state.entries.forEach((e) => {
          if (e.char === char && e.grammar == null) e.grammar = grammar;
        });
      });
      scanned += batch.length;
      found += byChar.size;
    }
    updateGrammarScanStatus();
    status.textContent = `Scanned ${scanned} word${scanned === 1 ? "" : "s"}, ${found} with grammar structures · ` + status.textContent;
  } catch (err) {
    updateGrammarScanStatus();
    status.textContent = `Couldn't scan${scanned ? ` past ${scanned} words (those are saved)` : ""}: ${err.message}`;
    btn.disabled = false;
  }
}

async function newComposeTask() {
  saveComposePrefs();
  const kind = composeGrammarMode ? "translate" : el("compose-kind").value;
  const btn = el("compose-new-btn");
  let words;
  let grammarItem = null;
  if (composeGrammarMode) {
    grammarItem = pickGrammarItem();
    if (!grammarItem) {
      el("compose-task-text").textContent =
        "No grammar structures saved yet — press “Scan old words for grammar”, or add new words (they're scanned automatically).";
      return;
    }
    // The word the structure came from — the hardest one if several share it.
    const source = hardestFirst(grammarItem.entries)[0];
    words = [{ char: source.char, pinyin: source.pinyin }];
  } else {
    words = pickComposeWords();
  }
  if (kind === "translate" && !words.length) {
    el("compose-task-text").textContent = "Add some words first — translation tasks are built from your vocabulary.";
    return;
  }

  btn.disabled = true;
  el("compose-check-btn").disabled = true;
  el("compose-task-text").textContent = kind === "translate" ? "Writing a passage for you to translate…" : "Picking a topic…";
  el("compose-source").classList.add("hidden");
  el("compose-targets").classList.add("hidden");
  el("compose-feedback").classList.add("hidden");

  try {
    const data = await callBridge("/api/compose-task", {
      kind,
      words,
      hskLevel: Number(el("compose-hsk").value),
      lang: "vi",
      weakPatterns: weakPatterns(),
      pattern: grammarItem ? grammarItem.pattern : undefined,
    });
    composeTask = { ...data, grammar: grammarItem };
    composeRecorded = false;
    renderComposeTask(data);
  } catch (err) {
    el("compose-task-text").textContent = `Couldn't create a task: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

function renderComposeTask(task) {
  el("compose-task-text").textContent = task.task;
  const source = el("compose-source");
  source.textContent = task.source || "";
  source.classList.toggle("hidden", !task.source);

  const words = task.words
    .map((w) => `<span class="compose-word">${escapeHtml(w.char)} <small>${escapeHtml(w.pinyin)}</small></span>`)
    .join("");
  const targets = el("compose-targets");
  const g = task.grammar;
  targets.innerHTML =
    (words ? `<div><span class="compose-label">Use</span>${words}</div>` : "") +
    `<div><span class="compose-label">Grammar</span>${escapeHtml(task.pattern)}</div>` +
    (g && g.meaning ? `<div><span class="compose-label">Means</span>${escapeHtml(g.meaning)}</div>` : "") +
    (g && g.example
      ? `<div><span class="compose-label">e.g.</span><span class="grammar-example">${escapeHtml(g.example)}</span></div>`
      : "");
  targets.classList.remove("hidden");

  const input = el("compose-input");
  input.value = "";
  input.disabled = false;
  input.focus();
  el("compose-check-btn").disabled = false;
}

async function checkComposition() {
  const text = el("compose-input").value.trim();
  if (!composeTask || !text) return;
  const btn = el("compose-check-btn");
  const feedbackEl = el("compose-feedback");
  btn.disabled = true;
  feedbackEl.classList.remove("hidden");
  feedbackEl.innerHTML = `<p class="subtle">Checking your writing…</p>`;

  try {
    const data = await callBridge("/api/compose-feedback", {
      kind: composeTask.kind,
      task: composeTask.task,
      source: composeTask.source,
      text,
      words: composeTask.words,
      pattern: composeTask.pattern,
      hskLevel: Number(el("compose-hsk").value),
      lang: "vi",
    });
    renderComposeFeedback(data, text);
    if (!composeRecorded) {
      recordComposeResults(data);
      composeRecorded = true;
    }
  } catch (err) {
    feedbackEl.innerHTML = `<p class="compose-error">Couldn't check it: ${escapeHtml(err.message)}</p>`;
  } finally {
    btn.disabled = false;
  }
}

// Target words used correctly count as a correct answer, misused ones as a
// miss (so they surface as weak words in other modes). Words left out aren't
// recorded, since skipping a word isn't evidence you don't know it. The
// pattern counts as a miss if it was wrong or avoided.
function recordComposeResults(feedback) {
  const targets = new Set(composeTask.words.map((w) => w.char));
  (feedback.words || []).forEach((w) => {
    if (!targets.has(w.char) || w.status === "missing") return;
    recordResult(state.currentLanguage.id, w.char, w.status === "correct");
  });
  if (feedback.pattern) recordPatternResult(composeTask.pattern, feedback.pattern.status === "correct");
}

// Character-level diff (LCS) between the learner's text and the corrected
// version: [{ type: "same" | "del" | "ins", text }], adjacent runs merged.
function diffChars(before, after) {
  const a = [...before];
  const b = [...after];
  const n = a.length;
  const m = b.length;
  // lcs[i][j] = LCS length of a[i..] and b[j..]
  const lcs = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const ops = [];
  const push = (type, ch) => {
    const last = ops[ops.length - 1];
    if (last && last.type === type) last.text += ch;
    else ops.push({ type, text: ch });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push("same", a[i]);
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      push("del", a[i++]);
    } else {
      push("ins", b[j++]);
    }
  }
  while (i < n) push("del", a[i++]);
  while (j < m) push("ins", b[j++]);
  return ops;
}

// One span per character so right-click pinyin lookup works on feedback text.
function charSpansHTML(text) {
  return [...text].map((ch) => `<span class="story-char">${escapeHtml(ch)}</span>`).join("");
}

function renderComposeFeedback(fb, original) {
  const parts = [];
  if (fb.summary) parts.push(`<p class="compose-summary">${escapeHtml(fb.summary)}</p>`);

  if (fb.corrected.trim() === original) {
    parts.push(`<h3>Your text</h3><div class="compose-text">${charSpansHTML(original)}</div>`);
    parts.push(`<p class="compose-perfect">No corrections needed 🎉</p>`);
  } else {
    const diff = diffChars(original, fb.corrected.trim())
      .map((op) => {
        const html = charSpansHTML(op.text);
        if (op.type === "del") return `<del class="diff-del">${html}</del>`;
        if (op.type === "ins") return `<ins class="diff-ins">${html}</ins>`;
        return html;
      })
      .join("");
    parts.push(`<h3>Corrections</h3><div class="compose-text">${diff}</div>`);
  }

  if (fb.issues && fb.issues.length) {
    const items = fb.issues
      .map(
        (iss) => `<li class="compose-issue">
          <span class="issue-cat">${escapeHtml(iss.category)}</span>
          <span class="diff-del">${escapeHtml(iss.original)}</span> → <span class="diff-ins">${escapeHtml(iss.correction)}</span>
          <div class="issue-why">${escapeHtml(iss.explanation)}</div>
        </li>`
      )
      .join("");
    parts.push(`<h3>Mistakes</h3><ul class="compose-issues">${items}</ul>`);
  }

  const checks = [];
  if (fb.pattern) {
    const icon = { correct: "✅", incorrect: "❌", missing: "➖" }[fb.pattern.status] || "";
    checks.push(
      `<li>${icon} <b>${escapeHtml(composeTask.pattern)}</b>${fb.pattern.note ? ` — ${escapeHtml(fb.pattern.note)}` : ""}</li>`
    );
  }
  (fb.words || []).forEach((w) => {
    const icon = { correct: "✅", misused: "❌", missing: "➖" }[w.status] || "";
    checks.push(`<li>${icon} <b>${escapeHtml(w.char)}</b>${w.note ? ` — ${escapeHtml(w.note)}` : ""}</li>`);
  });
  if (checks.length) parts.push(`<h3>Targets</h3><ul class="compose-checks">${checks.join("")}</ul>`);

  if (fb.natural && fb.natural.trim() !== fb.corrected.trim()) {
    parts.push(`<h3>How a native speaker might write it</h3><div class="compose-text">${charSpansHTML(fb.natural)}</div>`);
  }
  if (composeTask.reference) {
    parts.push(`<h3>Model translation</h3><div class="compose-text">${charSpansHTML(composeTask.reference)}</div>`);
  }
  parts.push(`<p class="subtle story-hint-text">Edit your text above and check again, or start a new task. Right-click (or long-press) a word for its pinyin or to add it.</p>`);

  el("compose-feedback").innerHTML = parts.join("");
}

// ---------- right-click word lookup ----------

// Right-clicking (or long-pressing) Chinese text in these places shows the
// pinyin and whether you've learned the word, with a button to add it if not.
const WORD_LOOKUP_AREAS = [
  "story-text", "story-title", "story-quiz", "compose-feedback", "compose-targets", "dragdrop-area",
  "quiz-subprompt", "flashcard-sentence", "flashcard-grammar", "writing-sentence", "dict-feedback", "results-missed",
];
// The element whose text counts as one passage around the clicked character.
const LOOKUP_BLOCK = ".dnd-chip, .option-btn, .sq-evidence, .sq-question, .compose-text, .story-text, p, li, div";

const HAN_RE = /\p{Script=Han}/u;
const segmenter = window.Intl && Intl.Segmenter ? new Intl.Segmenter("zh", { granularity: "word" }) : null;

let wordPopupTimer = null;
let wordPopupToken = 0;

function hideWordPopup() {
  clearTimeout(wordPopupTimer);
  wordPopupToken++;
  const popup = el("pinyin-popup");
  popup.classList.add("hidden");
  popup.innerHTML = "";
}

// The Chinese character drawn at a point: { text, index } with `text` the
// passage it's in, or null if there's none there.
function hanCharAt(target, x, y) {
  const block = target.closest && target.closest(LOOKUP_BLOCK);
  if (!block) return null;
  const inDeleted = Boolean(target.closest("del")); // corrected text is read without its deleted parts
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let text = "";
  let index = -1;
  let part = null;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (Boolean(node.parentElement.closest("del")) !== inDeleted) continue;
    // Neighbouring options or paragraphs aren't one text.
    const inner = node.parentElement.closest(LOOKUP_BLOCK);
    if (part && inner !== part) text += "\n";
    part = inner;
    for (let i = 0; index < 0 && i < node.length; i++) {
      if (!HAN_RE.test(node.data[i])) continue;
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const hit = [...range.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
      if (hit) index = text.length + i;
    }
    text += node.data;
  }
  return index < 0 ? null : { text, index };
}

// The words a click on text[index] may mean, most likely first: the longest
// learned word there, the word a segmenter sees there, the character itself.
function wordsAt(text, index) {
  const found = [];
  state.entries.forEach(({ char }) => {
    if (char.length < 2) return;
    const from = Math.max(0, index - char.length + 1);
    const at = text.indexOf(char, from);
    if (at !== -1 && at <= index) found.push(char);
  });
  found.sort((a, b) => b.length - a.length);
  const words = found.slice(0, 1);
  if (segmenter) {
    const segment = segmenter.segment(text).containing(index);
    if (segment && /^\p{Script=Han}{2,6}$/u.test(segment.segment)) words.push(segment.segment);
  }
  words.push(text[index]);
  return [...new Set(words)];
}

// The sentence around text[index], without a speaker label.
function sentenceAt(text, index) {
  const start = Math.max(...["。", "！", "？", "!", "?", "\n"].map((mark) => text.lastIndexOf(mark, index - 1))) + 1;
  const rest = text.slice(index).search(/[。！？!?\n]/);
  const end = rest === -1 ? text.length : index + rest + 1;
  return text.slice(start, end).trim().replace(/^[A-Z][：:]\s*/, "").replace(/^[”"』」]+/, "");
}

const MAX_SAVED_SENTENCE = 80;

async function showWordPopup(words, sentence, x, y) {
  hideWordPopup();
  const token = wordPopupToken;
  // Only learned words: the segmenter's guess at an unknown one can be wrong.
  const learned = words.find(inWordBase);
  if (learned) recordLookup(learned);

  const popup = el("pinyin-popup");
  const entryOf = (word) => state.entries.find((e) => e.char === word);
  const draw = (pinyins) => {
    popup.innerHTML = words
      .map((word, i) => {
        const entry = entryOf(word);
        const reading = [entry ? entry.pinyin : pinyins[i], entry && entry.hanViet].filter(Boolean).join(" · ");
        return (
          `<div class="popup-row"><span class="popup-char" lang="zh-CN">${escapeHtml(word)}</span><span class="popup-pinyin">${escapeHtml(reading)}</span>` +
          (entry ? '<span class="popup-known">✓ in your words</span>' : addButtonHTML(word, sentence.includes(word) ? sentence : "")) +
          "</div>"
        );
      })
      .join("");
    placeWordPopup(x, y);
  };
  popup.classList.remove("hidden");
  draw(words.map(() => "…"));
  // Stays open while there's something to add; click elsewhere to close it.
  if (words.every(entryOf)) wordPopupTimer = setTimeout(hideWordPopup, 3500);

  const missing = words.filter((w) => !entryOf(w));
  if (!missing.length) return;
  const pinyins = await callServer("/api/pinyin", { chars: words }).then((d) => d.pinyins, () => words.map(() => "?"));
  // Only the text: redrawing would undo an Add pressed in the meantime.
  if (token !== wordPopupToken) return;
  popup.querySelectorAll(".popup-pinyin").forEach((span, i) => {
    if (span.textContent === "…") span.textContent = pinyins[i] || "";
  });
  placeWordPopup(x, y);
}

// Above the point, or below it when there's no room, and inside the window.
function placeWordPopup(x, y) {
  const popup = el("pinyin-popup");
  const { width, height } = popup.getBoundingClientRect();
  popup.style.left = `${Math.max(8, Math.min(x - width / 2, window.innerWidth - width - 8))}px`;
  popup.style.top = `${y - height - 10 >= 8 ? y - height - 10 : y + 22}px`;
}

// Returns false if there's no Chinese at that point.
function lookUpAt(target, x, y) {
  const at = hanCharAt(target, x, y);
  if (!at) return false;
  // A selection under the pointer says exactly which word is meant.
  const selection = window.getSelection();
  const selected = String(selection).trim();
  const onSelection =
    selected && selection.rangeCount &&
    [...selection.getRangeAt(0).getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
  const words = onSelection && /^\p{Script=Han}{1,12}$/u.test(selected) ? [selected] : wordsAt(at.text, at.index);
  const sentence = sentenceAt(at.text, at.index);
  const usable = sentence.length <= MAX_SAVED_SENTENCE && !words.includes(sentence) && /[。！？!?]/.test(sentence) && !/\p{Script=Latin}/u.test(sentence);
  showWordPopup(words, usable ? sentence : "", x, y);
  return true;
}

function bindWordLookup(container) {
  container.addEventListener("contextmenu", (e) => {
    if (lookUpAt(e.target, e.clientX, e.clientY)) e.preventDefault(); // otherwise the normal menu shows
  });

  // Long-press support for touch devices that don't send contextmenu.
  let touchTimer = null;
  container.addEventListener(
    "touchstart",
    (e) => {
      const { clientX, clientY } = e.touches[0];
      touchTimer = setTimeout(() => lookUpAt(e.target, clientX, clientY), 450);
    },
    { passive: true }
  );
  const cancelTouch = () => clearTimeout(touchTimer);
  ["touchend", "touchmove", "touchcancel"].forEach((type) => container.addEventListener(type, cancelTouch, { passive: true }));
}

function bindWordPopupDismiss() {
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#pinyin-popup")) hideWordPopup();
  });
  document.addEventListener("scroll", hideWordPopup, true);
  document.addEventListener("keydown", (e) => e.key === "Escape" && hideWordPopup());
}

// ---------- adding one word from where you met it ----------

const quickAdding = new Set();

// Saves the word right away, with its sentence, then fills in Hán Việt, chiết
// tự, grammar and components in the background.
async function quickAdd(word, sentence, btn) {
  if (quickAdding.has(word) || inWordBase(word)) return;
  quickAdding.add(word);
  btn.disabled = true;
  btn.textContent = "Adding…";
  const languageId = state.currentLanguage.id;
  try {
    const { added } = await saveWords([{ char: word, sentence, contexts: sentence ? [{ sentence, source: "" }] : [] }]);
    btn.textContent = "✓ Added";
    markLearnedInStory();
    showToast(`Added ${word}${added[0] ? ` ${added[0].pinyin}` : ""}. Claude is filling in the details…`);
    annotateQuickAdded(languageId, word, added[0], sentence);
  } catch (err) {
    btn.disabled = false;
    btn.textContent = `+ Add ${word}`;
    showToast(`Couldn't add ${word}: ${err.message}`);
  } finally {
    quickAdding.delete(word);
  }
}

async function annotateQuickAdded(languageId, word, entry, sentence) {
  if (!entry) return;
  const { info, error } = await annotateWords([{ char: word, pinyin: entry.pinyin, sentence }]);
  const found = info.get(word);
  if (!found) {
    showToast(`${word} is saved, but without Hán Việt and chiết tự yet: ${error || "no answer from Claude"}`);
    return;
  }
  const { hanViet, chietu, grammar, components } = found;
  Object.assign(entry, { hanViet: hanViet || null, chietu: chietu || null, grammar, components });
  if (state.currentLanguage.id === languageId) entriesChanged();
  try {
    await callServer("/api/save-word-info", { languageId, char: word, hanViet, chietu, grammar });
    await callServer("/api/save-components", { languageId, components });
    // No sentence where it was met: keep the one Claude wrote as its context.
    if (!sentence && found.sentence && state.currentLanguage.id === languageId) await saveWords([{ char: word, sentence: found.sentence }]);
    showToast(`${word} is complete: ${[entry.pinyin, hanViet].filter(Boolean).join(" · ")}`);
  } catch (err) {
    showToast(`Couldn't save the details of ${word}: ${err.message}`);
  }
}

// ---------- add new characters ----------

// Auto-generates pinyin from the character field via the server (pinyin-pro).
// Debounced so we're not firing a request on every keystroke. The pinyin
// field is read-only in the UI — this is the only thing that fills it.
let pinyinDebounce = null;
function autoFillPinyin() {
  const char = el("add-char").value.trim();
  const pinyinField = el("add-pinyin");

  if (pinyinDebounce) clearTimeout(pinyinDebounce);

  if (!char) {
    pinyinField.value = "";
    updateConfusableWarning();
    return;
  }

  pinyinField.value = "…";
  pinyinDebounce = setTimeout(async () => {
    try {
      const res = await fetch("/api/pinyin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ char }),
      });
      const data = await res.json();
      // Ignore if the character field changed while we were waiting.
      if (el("add-char").value.trim() !== char) return;
      if (res.ok && data.ok) {
        pinyinField.value = data.pinyin || "";
      } else {
        pinyinField.value = "";
      }
    } catch {
      if (el("add-char").value.trim() === char) pinyinField.value = "";
    }
    updateConfusableWarning();
  }, 250);
}

function updateConfusableWarning() {
  const pinyin = el("add-pinyin").value.trim();
  const warning = el("add-confusable-warning");
  if (!pinyin) {
    warning.classList.add("hidden");
    return;
  }
  const key = normalizePinyin(pinyin);
  const matches = state.entries.filter((e) => normalizePinyin(e.pinyin) === key);
  if (!matches.length) {
    warning.classList.add("hidden");
    return;
  }
  const list = matches.map((e) => `${e.char} ${e.pinyin}`).join(", ");
  warning.textContent = `⚠️ Similar pinyin already in your list: ${list} — consider adding an example sentence to tell them apart.`;
  warning.classList.remove("hidden");
}

async function generateSentenceForAdd() {
  const char = el("add-char").value.trim();
  const pinyin = el("add-pinyin").value.trim();
  const feedback = el("add-feedback");

  if (!char || !pinyin) {
    feedback.textContent = "Enter the character and pinyin first, then generate.";
    feedback.className = "incorrect";
    return;
  }

  const btn = el("generate-sentence-btn");
  btn.disabled = true;
  btn.textContent = "Generating...";

  try {
    const data = await callBridge("/api/generate-sentence", { char, pinyin });
    el("add-sentence").value = data.sentence;
    feedback.textContent = "Sentence generated — feel free to edit it before adding.";
    feedback.className = "correct";
  } catch (err) {
    feedback.textContent = `Couldn't generate a sentence: ${err.message}`;
    feedback.className = "incorrect";
  } finally {
    btn.disabled = false;
    btn.textContent = "✨ Generate";
  }
}

async function submitNewCharacter() {
  const charInput = el("add-char");
  const pinyinInput = el("add-pinyin");
  const sentenceInput = el("add-sentence");
  const feedback = el("add-feedback");
  const char = charInput.value.trim();
  const sentence = sentenceInput.value.trim();

  if (!char) {
    feedback.textContent = "Enter a character.";
    feedback.className = "incorrect";
    return;
  }

  feedback.className = "";

  const pinyin = pinyinInput.value.trim() || (await expectedPinyinFor(char).catch(() => ""));
  const word = { char, pinyin, sentence };
  const existing = state.entries.some((e) => e.char === char);
  if (existing && !sentence) {
    feedback.textContent = `${char} is already in your word base. Add a sentence to save it as a new context.`;
    feedback.className = "incorrect";
    return;
  }

  // Best-effort: if the bridge isn't running the word is still added and the
  // rest gets filled in later (flashcards, grammar scan, character map).
  let info = null;
  let infoError = "";
  if (!existing) {
    feedback.textContent = "Annotating with Claude (Hán Việt, chiết tự, grammar, components)… this can take up to a minute";
    const result = await annotateWords([word]);
    info = result.info.get(char);
    infoError = result.error;
  }

  feedback.textContent = "Saving...";
  try {
    const diff = await saveWords([{ ...word, ...info, sentence: sentence || (info && info.sentence) || "" }]);
    feedback.textContent = existing
      ? `${char} was already there, so the sentence was added to it.`
      : `Added ${char} ${pinyin}` + (infoError ? ` (without Hán Việt / chiết tự / grammar: ${infoError})` : "");
    feedback.className = "correct";

    const row = document.createElement("div");
    row.className = "added-row wordbase-row";
    const links = diff.joined.map((j) => `${j.part}: ${j.existing.join(" ")}`).join(", ");
    row.innerHTML = `<span>${escapeHtml(char)}</span><span class="added-pinyin">${escapeHtml(
      [pinyin, sentence, links && `linked to ${links}`].filter(Boolean).join(" · ")
    )}</span>`;
    el("add-recent").prepend(row);

    charInput.value = "";
    pinyinInput.value = "";
    sentenceInput.value = "";
    el("add-confusable-warning").classList.add("hidden");
    charInput.focus();
  } catch (err) {
    feedback.textContent = `Couldn't save: ${err.message}`;
    feedback.className = "incorrect";
  }
}

// ---------- adding a word list ----------

// Words per bridge call, and how many calls run side by side.
const ANNOTATE_BATCH = 5;
const ANNOTATE_PARALLEL = 2;

// Pulls the words out of a pasted list. A line that's only Chinese and
// separators holds several words; a line with pinyin or a meaning next to the
// word (清楚 qīngchu rõ ràng) holds one, the first Chinese run on it.
function parseWordList(text) {
  const words = new Set();
  text.split(/\r?\n/).forEach((line) => {
    const runs = line.match(/\p{Script=Han}+/gu) || [];
    if (!runs.length) return;
    const pieces = line.split(/[,，、;；|/\t]/).filter((p) => p.trim());
    if (!/\p{Script=Latin}/u.test(line)) runs.forEach((r) => words.add(r));
    // "学习 xuéxí, 清楚 qīngchu": a word in every piece, not one with an example.
    else if (pieces.length > 1 && pieces.every((p) => /^\s*(\d+[.)]\s*)?\p{Script=Han}{1,6}(?!\p{Script=Han})/u.test(p)))
      pieces.forEach((p) => words.add(p.match(/\p{Script=Han}+/u)[0]));
    else words.add(runs[0]);
  });
  return [...words].filter((w) => [...w].length <= 30);
}

// The sentences of the lesson text that contain the word, up to three.
function sentencesWith(word, passage) {
  const sentences = passage.match(/[^。！？!?\n]+[。！？!?]*[”"』」]*/g) || [];
  return sentences.map((s) => s.trim()).filter((s) => s.includes(word) && s !== word).slice(0, 3);
}

// Gets Hán Việt, chiết tự, grammar, components and (if missing) a sentence for
// each word. Failed batches don't stop the others. Returns { info: Map(char ->
// annotation), error }, with `error` the last failure, or "".
async function annotateWords(words, onProgress = () => {}) {
  const info = new Map();
  let error = "";
  const batches = [];
  for (let i = 0; i < words.length; i += ANNOTATE_BATCH) batches.push(words.slice(i, i + ANNOTATE_BATCH));
  const worker = async () => {
    while (batches.length) {
      const batch = batches.shift();
      try {
        const data = await callBridge("/api/annotate-batch", {
          words: batch.map(({ char, pinyin, sentence }) => ({ char, pinyin, sentence })),
          knownPatterns: knownGrammarPatterns(),
        });
        data.words.forEach((w) => info.set(w.char, w));
        onProgress(info);
      } catch (err) {
        error = err.message;
        if (err.message === BRIDGE_UNREACHABLE) batches.length = 0; // no point trying the rest
      }
    }
  };
  await Promise.all(Array.from({ length: ANNOTATE_PARALLEL }, worker));
  return { info, error };
}

// Saves words to the sheet, updates this session, and returns what changed on
// the character map (see graphDiff).
async function saveWords(words) {
  const before = currentGraph();
  const data = await callServer("/api/add-words", { languageId: state.currentLanguage.id, words });
  state.entries.push(...data.added);
  data.updated.forEach(({ char, contexts }) =>
    state.entries.filter((e) => e.char === char).forEach((e) => (e.contexts = contexts))
  );
  entriesChanged();
  return { ...graphDiff(before, currentGraph()), added: data.added, updated: data.updated };
}

// The list being prepared: [{ char, pinyin, sentence, more, existing, include,
// info }]. Survives leaving the add screen, until it's saved or started over.
const bulk = { rows: [], source: "", busy: false, tried: false };

function setBulkStatus(text, cls = "") {
  el("bulk-status").textContent = text;
  el("bulk-status").className = `bulk-status ${cls}`;
}

function resetBulkAdd() {
  bulk.rows = [];
  bulk.tried = false;
  bulk.busy = false;
  bulk.run = (bulk.run || 0) + 1; // results of a run still in progress are dropped
  el("bulk-prepare-btn").disabled = false;
  el("bulk-input").classList.remove("hidden");
  el("bulk-preview").classList.add("hidden");
  setBulkStatus("");
}

async function prepareBulkAdd() {
  const list = el("bulk-list").value;
  const passage = el("bulk-passage").value.trim();
  resetBulkAdd();
  const run = bulk.run;
  el("bulk-diff").classList.add("hidden");
  bulk.source = el("bulk-source").value.trim();
  const btn = el("bulk-prepare-btn");
  btn.disabled = true;
  try {
    const known = new Set(state.entries.map((e) => e.char));
    let words = parseWordList(list);
    const fromText = !words.length && Boolean(passage);
    if (fromText) {
      setBulkStatus("Picking the vocabulary out of your text…");
      words = (await callBridge("/api/extract-words", { text: passage })).words;
    }
    if (!words.length) throw new Error("no Chinese words found. Paste a word list or a lesson text");
    const { pinyins } = await callServer("/api/pinyin", { chars: words });
    if (run !== bulk.run) return;
    bulk.rows = words.map((char, i) => {
      const [sentence = "", ...more] = sentencesWith(char, passage);
      const existing = known.has(char);
      return {
        char,
        pinyin: pinyins[i] || "",
        sentence,
        more,
        existing,
        // A known word is only worth saving again for a new context.
        include: !existing || (!fromText && Boolean(sentence)),
        info: null,
      };
    });
    el("bulk-input").classList.add("hidden");
    el("bulk-preview").classList.remove("hidden");
    renderBulkRows();
    // Words picked from a text are Claude's guess, so let the learner choose first.
    if (fromText) setBulkStatus("Untick the words you don't need, then continue.");
    else await annotateBulkRows();
  } catch (err) {
    if (run === bulk.run) setBulkStatus(`Couldn't prepare the list: ${err.message}.`, "incorrect");
  } finally {
    if (run === bulk.run) btn.disabled = false;
  }
}

function bulkToAnnotate() {
  return bulk.rows.filter((r) => r.include && !r.existing && !r.info);
}

async function annotateBulkRows() {
  const run = bulk.run;
  const todo = bulkToAnnotate();
  bulk.tried = true;
  if (!todo.length) {
    setBulkStatus("Ready to save.");
    return updateBulkButtons();
  }
  bulk.busy = true;
  updateBulkButtons();
  const progress = (n) => setBulkStatus(`Claude is working on your words… ${n} of ${todo.length} done. A long list takes a few minutes.`);
  progress(0);
  const { error } = await annotateWords(todo, (info) => {
    if (run !== bulk.run) return;
    todo.forEach((row) => {
      const got = info.get(row.char);
      if (!got || row.info) return;
      row.info = got;
      if (!row.sentence) row.sentence = got.sentence;
      renderBulkRow(row);
    });
    progress(info.size);
  });
  if (run !== bulk.run) return;
  bulk.busy = false;
  const missing = bulkToAnnotate().length;
  setBulkStatus(
    missing
      ? `${missing} word${missing === 1 ? "" : "s"} couldn't be annotated${error ? `: ${error}` : ""}. You can save anyway and fill them in later.`
      : "Check the details, edit anything that's off, then save.",
    missing ? "incorrect" : ""
  );
  updateBulkButtons();
}

function continueBulkAdd() {
  if (!bulk.tried && bulkToAnnotate().length) return annotateBulkRows();
  return saveBulkAdd();
}

function updateBulkButtons() {
  const n = bulk.rows.filter((r) => r.include).length;
  const todo = bulkToAnnotate().length;
  const go = el("bulk-go-btn");
  go.disabled = bulk.busy || !n;
  const words = `${n} word${n === 1 ? "" : "s"}`;
  go.textContent = bulk.busy ? "Working…" : !bulk.tried && todo ? `Continue with ${words}` : `Save ${words}`;
  el("bulk-retry-btn").classList.toggle("hidden", bulk.busy || !bulk.tried || !todo);
}

function renderBulkRows() {
  el("bulk-rows").innerHTML = "";
  bulk.rows.forEach((row) => {
    row.box = document.createElement("div");
    row.box.className = "bulk-row";
    el("bulk-rows").appendChild(row.box);
    renderBulkRow(row);
  });
  updateBulkButtons();
}

function renderBulkRow(row) {
  const { info } = row;
  // Don't redraw a row while the learner is typing in it.
  if (row.box.contains(document.activeElement)) {
    const redraw = () => setTimeout(() => !row.box.contains(document.activeElement) && renderBulkRow(row), 0);
    row.box.addEventListener("focusout", redraw, { once: true });
    return;
  }
  const field = (name, label, value) =>
    `<label class="bulk-field"><span>${label}</span><input type="text" data-field="${name}" value="${escapeAttr(value || "")}"></label>`;
  const parts = info
    ? Object.entries(info.components || {})
        .filter(([, list]) => list.length)
        .map(([ch, list]) => `${ch} = ${list.map((p) => p.part).join(" + ")}`)
        .join(" · ")
    : "";
  row.box.classList.toggle("off", !row.include);
  row.box.innerHTML =
    `<label class="bulk-head"><input type="checkbox" ${row.include ? "checked" : ""}>` +
    `<span class="bulk-char">${escapeHtml(row.char)}</span>` +
    `<span class="added-pinyin">${escapeHtml(row.existing ? "already in your word base" + (row.sentence ? ", adds a new context" : "") : parts)}</span></label>` +
    (row.existing ? "" : field("pinyin", "Pinyin", row.pinyin)) +
    field("sentence", "Sentence", row.sentence) +
    (info ? field("hanViet", "Hán Việt", info.hanViet) + field("chietu", "Chiết tự", info.chietu) : "");
  row.box.querySelector("input[type=checkbox]").addEventListener("change", (e) => {
    row.include = e.target.checked;
    row.box.classList.toggle("off", !row.include);
    updateBulkButtons();
  });
  row.box.querySelectorAll("[data-field]").forEach((input) =>
    input.addEventListener("input", () => {
      const name = input.dataset.field;
      if (name === "hanViet" || name === "chietu") row.info[name] = input.value;
      else row[name] = input.value;
    })
  );
}

async function saveBulkAdd() {
  const { source, run } = bulk;
  const words = bulk.rows
    .filter((r) => r.include)
    .map((r) => {
      const sentence = r.sentence.trim();
      // The main sentence is only repeated as a context to record its lesson.
      const contexts = [...(sentence && source ? [sentence] : []), ...r.more].map((s) => ({ sentence: s, source }));
      const { hanViet, chietu, grammar, components } = r.info || {};
      return { char: r.char, pinyin: r.pinyin.trim(), sentence, contexts, hanViet, chietu, grammar, components };
    });
  bulk.busy = true;
  updateBulkButtons();
  setBulkStatus("Saving…");
  try {
    const diff = await saveWords(words);
    if (run !== bulk.run) return;
    resetBulkAdd();
    el("bulk-list").value = "";
    el("bulk-passage").value = "";
    renderBulkDiff(diff);
  } catch (err) {
    if (run !== bulk.run) return;
    bulk.busy = false;
    updateBulkButtons();
    setBulkStatus(`Couldn't save: ${err.message}`, "incorrect");
  }
}

function charChip(ch, cls = "") {
  return `<button type="button" class="node-chip ${cls}" data-node="c:${ch}">${escapeHtml(ch)}</button>`;
}

function partChip(part) {
  const n = currentGraph().nodes.get(`c:${part}`);
  return `<button type="button" class="node-chip part" data-node="c:${part}">${escapeHtml(nodeLabel(n))}</button>`;
}

function renderBulkDiff({ added, updated, joined, started, newChars }) {
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const linked = joined.filter((j) => j.existing.length);
  const fresh = joined.filter((j) => !j.existing.length);
  const line = (j) =>
    `<div class="diff-line">${partChip(j.part)}<span class="chip-row">${j.added.map((c) => charChip(c, "added")).join("")}` +
    `${j.existing.slice(0, 12).map((c) => charChip(c)).join("")}${j.existing.length > 12 ? `<span class="subtle-inline">+${j.existing.length - 12}</span>` : ""}</span></div>`;
  el("bulk-diff").innerHTML =
    `<h3 class="graph-heading">Saved ${plural(added.length, "new word")}${updated.length ? `, new context for ${plural(updated.length, "known word")}` : ""}</h3>` +
    (linked.length ? `<p class="subtle">These joined characters you already know (new ones highlighted):</p>${linked.map(line).join("")}` : "") +
    (fresh.length ? `<p class="subtle">New families, all from this list:</p>${fresh.map(line).join("")}` : "") +
    (started.length ? `<p class="subtle">First character with this component:</p><div class="chip-row">${started.map(partChip).join("")}</div>` : "") +
    (newChars.length || !added.length ? "" : `<p class="subtle">No new links yet. Open the Character Map to link characters that Claude hasn't analysed.</p>`);
  el("bulk-diff").classList.remove("hidden");
}

// Rows an earlier version wrote into the wrong columns (see sheets.js). They're
// hidden from the app until moved, so offer to move them.
function refreshShiftedBanner() {
  const n = state.shiftedRows || 0;
  el("shifted-banner").classList.toggle("hidden", !n);
  el("shifted-fix-btn").disabled = false;
  el("shifted-text").textContent =
    `${n} word${n === 1 ? " was" : "s were"} saved in the wrong sheet columns, so the app can't see ${n === 1 ? "it" : "them"}.`;
}

async function repairShiftedRows() {
  el("shifted-fix-btn").disabled = true;
  el("shifted-text").textContent = "Moving the rows back to column D…";
  try {
    const { rows } = await callServer("/api/repair-rows", { languageId: state.currentLanguage.id });
    await selectLanguage(state.currentLanguage);
    showToast(`Recovered ${rows} word${rows === 1 ? "" : "s"}`);
  } catch (err) {
    refreshShiftedBanner();
    el("shifted-text").textContent = `Couldn't move the rows: ${err.message}`;
  }
}

// ---------- character map ----------

// Rebuilt on demand after the word list changes (see graph.js).
let graphCache = null;
let graphView = null;
let graphSelected = null;

function currentGraph() {
  if (!graphCache) graphCache = buildGraph(state.entries);
  return graphCache;
}

function entriesChanged() {
  graphCache = null;
}

// Characters in the word list whose components aren't known yet.
function unlinkedChars() {
  const chars = new Set();
  state.entries.forEach((e) => hanCharsOf(e.char).forEach((c) => !(e.components && e.components[c]) && chars.add(c)));
  return [...chars];
}

function refreshGraphCard() {
  const n = families(currentGraph()).length;
  el("graph-card-desc").textContent = n
    ? `${n} families of characters that share a component`
    : "See which of your characters share a component";
}

function nodeEntries(n) {
  return n.kind === "char" ? state.entries.filter((e) => e.char.includes(n.label)) : n.entry ? [n.entry] : [];
}

function nodeColor(n) {
  const css = nodeColor.css || (nodeColor.css = getComputedStyle(document.body));
  const color = (name) => css.getPropertyValue(name).trim();
  if (n.kind === "source") return color("--border");
  // A character seen only inside words takes the best of those words.
  const recs = (n.entry ? [n.entry] : nodeEntries(n)).map((e) => statFor(e.char)).filter((r) => r && (r.seen || r.flagged));
  if (!recs.length) return color("--subtle");
  return color(recs.every(isHard) ? "--bad" : "--good");
}

function openGraph(id) {
  showScreen("graph");
  if (!graphView) graphView = new GraphView(el("graph-canvas"), { colorOf: nodeColor, onSelect: selectGraphNode });
  renderGraphLists();
  selectGraphNode(id || null);
  window.scrollTo({ top: 0 });
}

function renderGraphLists() {
  const graph = currentGraph();
  const list = families(graph);
  const missing = unlinkedChars();
  const chars = [...graph.nodes.values()].filter((n) => n.kind === "char" && n.inBase).length;
  el("graph-summary").textContent = `${chars} characters, ${list.length} families. Click a character to see what it's linked to.`;
  el("graph-missing").classList.toggle("hidden", !missing.length);
  el("graph-missing-text").textContent = `${missing.length} character${missing.length === 1 ? " isn't" : "s aren't"} linked yet.`;
  el("graph-families-heading").classList.toggle("hidden", !list.length);
  el("graph-families").innerHTML = list
    .slice(0, 40)
    .map((f) => `<button type="button" class="node-chip" data-node="${f.node.id}">${escapeHtml(nodeLabel(f.node))} <small>${f.members.length}</small></button>`)
    .join("");
}

// Exact word or character first, then any part form (氵 -> 水).
function findGraphNode(text) {
  const { nodes } = currentGraph();
  return [`c:${text}`, `w:${text}`, `c:${canonicalPart(text)}`].find((id) => nodes.has(id)) || null;
}

function selectGraphNode(id) {
  const graph = currentGraph();
  if (id && !graph.nodes.has(id)) id = null;
  graphSelected = id;
  // Keep the search box in step, but never rewrite it under the learner's cursor.
  if (document.activeElement !== el("graph-search")) el("graph-search").value = id ? graph.nodes.get(id).label : "";
  graphView.show(id ? neighbourhood(graph, id) : overview(graph), id);
  renderGraphDetail();
}

const ROLE_LABELS = { sound: "âm", meaning: "nghĩa", both: "âm + nghĩa", form: "" };

function renderGraphDetail() {
  const box = el("graph-detail");
  const graph = currentGraph();
  const n = graph.nodes.get(graphSelected);
  box.classList.toggle("hidden", !n);
  if (!n) return;
  const chips = (ids) =>
    ids
      .map((id) => graph.nodes.get(id))
      .map((o) => `<button type="button" class="node-chip" data-node="${escapeAttr(o.id)}">${escapeHtml(nodeLabel(o))}</button>`)
      .join("");
  const section = (title, html) => (html ? `<h4>${title}</h4><div class="chip-row">${html}</div>` : "");
  const facts = n.entry
    ? [n.entry.pinyin, n.entry.hanViet, wordbaseStatus(n.entry)]
    : [n.kind === "source" ? "lesson" : n.inBase ? "you know it from other words" : "component"];
  if (n.meaning) facts.push(`as a component: ${n.meaning}`);

  const parts = n.kind === "char" ? graph.chars.get(n.label) || [] : [];
  const partChips = parts
    .map((p) => {
      const note = [p.meaning, ROLE_LABELS[p.role]].filter(Boolean).join(", ");
      return `<button type="button" class="node-chip" data-node="c:${canonicalPart(p.part)}">${escapeHtml(p.part)} <small>${escapeHtml(note)}</small></button>`;
    })
    .join("");
  const siblings = n.kind === "char" ? siblingsOf(graph, n.label).slice(0, 24).map((c) => `c:${c}`) : [];
  const members = n.kind === "char" ? familyOf(graph, n.label).map((c) => `c:${c}`) : [];
  const words = linkedIds(graph, n.id, "word");
  const contexts = n.entry ? contextsOf(n.entry) : [];
  const practice = familyPracticeEntries(n);

  box.innerHTML =
    `<div class="graph-title"><span class="graph-glyph">${escapeHtml(nodeLabel(n))}</span><span class="subtle-inline">${escapeHtml(facts.filter(Boolean).join(" · "))}</span></div>` +
    (n.entry && n.entry.chietu ? `<p>${escapeHtml(n.entry.chietu)}</p>` : "") +
    section("Components", partChips) +
    section(`Characters built with ${escapeHtml(nodeLabel(n))}`, chips(members)) +
    section("Shares a component with", chips(siblings)) +
    section("Characters", chips(linkedIds(graph, n.id, "char"))) +
    section(n.kind === "source" ? "Words from this lesson" : "Words", chips(words)) +
    (contexts.length
      ? `<h4>Contexts</h4><ul class="context-list">${contexts
          .map((c) => `<li>${highlightHTML(c.sentence, n.entry.char)}${c.source ? ` <button type="button" class="node-chip" data-node="${escapeAttr(`s:${c.source}`)}">${escapeHtml(c.source)}</button>` : ""}</li>`)
          .join("")}</ul>`
      : "") +
    (practice.length > 1 ? `<button type="button" class="primary-btn" id="graph-practice-btn">Practice this family (${practice.length})</button>` : "");
  if (practice.length > 1) {
    el("graph-practice-btn").addEventListener("click", () => {
      beginQuiz("family", practice.slice(0, SESSION_CAP), { skipCap: true });
    });
  }
}

// The words to drill for a node: those containing it, its family or siblings.
function familyPracticeEntries(n) {
  if (n.kind === "source") return linkedIds(currentGraph(), n.id, "word").map((id) => currentGraph().nodes.get(id).entry).filter((e) => familyQuestionKinds(e).length);
  if (n.kind !== "char") return [];
  const graph = currentGraph();
  const chars = [n.label, ...familyOf(graph, n.label), ...siblingsOf(graph, n.label).slice(0, 12)];
  const picked = new Map();
  chars.forEach((ch) => {
    const e = state.entries.find((x) => x.char === ch) || state.entries.find((x) => x.char.includes(ch));
    if (e && familyQuestionKinds(e).length) picked.set(e.char, e);
  });
  return [...picked.values()];
}

const COMPONENT_BATCH = 40;

// Asks Claude for the components of characters saved before the map existed.
// Each batch is saved before the next, so stopping halfway keeps the progress.
async function buildMissingLinks() {
  const btn = el("graph-build-btn");
  const text = el("graph-missing-text");
  const languageId = state.currentLanguage.id;
  const pending = unlinkedChars();
  btn.disabled = true;
  let done = 0;
  try {
    for (let i = 0; i < pending.length; i += COMPONENT_BATCH) {
      text.textContent = `Claude is linking your characters… ${done} of ${pending.length} done`;
      const { components } = await callBridge("/api/components-batch", { chars: pending.slice(i, i + COMPONENT_BATCH) });
      await callServer("/api/save-components", { languageId, components });
      if (state.currentLanguage.id !== languageId) return;
      state.entries.forEach((e) => {
        const found = hanCharsOf(e.char).filter((c) => components[c]);
        if (found.length) e.components = { ...Object.fromEntries(found.map((c) => [c, components[c]])), ...e.components };
      });
      entriesChanged();
      done += Object.keys(components).length;
      if (!el("screen-graph").classList.contains("hidden")) {
        renderGraphLists();
        selectGraphNode(graphSelected);
      }
    }
    renderGraphLists();
  } catch (err) {
    renderGraphLists();
    text.textContent = `Stopped after ${done} of ${pending.length}: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

// ---------- family and context quizzes ----------

function highlightHTML(sentence, word) {
  return sentence.split(word).map(escapeHtml).join(`<span class="target">${escapeHtml(word)}</span>`);
}

function usableContexts(entry) {
  return contextsOf(entry).filter((c) => c.sentence.includes(entry.char) && c.sentence !== entry.char);
}

// Shows one of the word's sentences with the word blanked out. Picks at random
// so a word met in several lessons is seen in all of them.
function showBlankedContext(entry) {
  const sentence = shuffle(usableContexts(entry))[0].sentence;
  el("quiz-prompt").className = "prompt pinyin-context";
  el("quiz-prompt").innerHTML = sentence.split(entry.char).map(escapeHtml).join('<span class="blank">___</span>');
}

function renderContextQuestion(entry) {
  showBlankedContext(entry);
  setSubprompt("Which word is missing?");
  // Look-alikes first (they're the real trap), then words of the same length.
  const length = charLength(entry.char);
  const alike = hanCharsOf(entry.char).flatMap((c) => siblingsOf(currentGraph(), c).slice(0, 6));
  const candidates = state.entries.filter(
    (e) => charLength(e.char) === length && normalizePinyinStrict(e.pinyin) !== normalizePinyinStrict(entry.pinyin)
  );
  const near = shuffle(candidates.filter((e) => alike.some((c) => e.char.includes(c)))).slice(0, 2);
  const options = [...new Set([entry.char, ...[...near, ...shuffle(candidates), ...shuffle(state.entries)].map((e) => e.char)])];
  renderOptionButtons(shuffle(options.slice(0, 4)), entry.char, entry);
}

// 他/她/它 fit the same blanks, so they can't be told apart by context.
const INTERCHANGEABLE = "他她它";

// The question types a word can support, from what's known about its components:
//   "alike"  which look-alike completes the sentence / matches the pinyin
//   "member" which character contains this component
//   "part"   which component is in this character
function familyQuestionKinds(entry) {
  const graph = currentGraph();
  const chars = hanCharsOf(entry.char);
  const kinds = [];
  if (chars.some((c) => lookAlikes(entry, c).length)) kinds.push("alike");
  if (chars.some((c) => (graph.chars.get(c) || []).length) && families(graph).length >= 4) kinds.push("member", "part");
  return kinds;
}

function lookAlikes(entry, ch) {
  const single = (c) => state.entries.find((e) => e.char === c);
  return siblingsOf(currentGraph(), ch).filter((c) => {
    if (INTERCHANGEABLE.includes(ch) && INTERCHANGEABLE.includes(c)) return false;
    // Without a sentence only the pinyin is shown, so same-sounding ones are unfair.
    if (!usableContexts(entry).length && single(c) && single(c).pinyin === entry.pinyin) return false;
    // Swapping it in mustn't produce another real word from the list with the same sound.
    const swapped = single(entry.char.split(ch).join(c));
    return !(swapped && charLength(entry.char) > 1 && swapped.pinyin === entry.pinyin);
  });
}

function renderFamilyQuestion(entry) {
  const graph = currentGraph();
  const kinds = familyQuestionKinds(entry);
  // Telling look-alikes apart is the point; the other two teach the components.
  const kind = kinds.includes("alike") && Math.random() < 0.6 ? "alike" : shuffle(kinds)[0];
  const withParts = shuffle(hanCharsOf(entry.char).filter((c) => (graph.chars.get(c) || []).length));

  if (kind === "alike") {
    const ch = shuffle(hanCharsOf(entry.char).filter((c) => lookAlikes(entry, c).length))[0];
    const swap = (c) => entry.char.split(ch).join(c);
    const others = shuffle([...graph.nodes.values()].filter((n) => n.kind === "char" && n.inBase && n.label !== ch).map((n) => n.label));
    const options = [...new Set([...shuffle(lookAlikes(entry, ch).slice(0, 6)).slice(0, 3), ...others])].slice(0, 3).map(swap);
    if (usableContexts(entry).length) showBlankedContext(entry);
    else {
      el("quiz-prompt").className = "prompt pinyin-prompt";
      el("quiz-prompt").textContent = entry.pinyin;
    }
    setSubprompt(`${escapeHtml(usableContexts(entry).length ? entry.pinyin : "Which one is it?")}${entry.hanViet && isHanVietEnabled() ? ` · ${escapeHtml(entry.hanViet)}` : ""}`);
    return renderOptionButtons(shuffle([entry.char, ...options]), entry.char, entry);
  }

  const ch = withParts[0];
  const parts = graph.chars.get(ch);
  const part = shuffle(parts)[0];
  const ownParts = new Set(parts.map((p) => canonicalPart(p.part)));
  if (kind === "member") {
    el("quiz-prompt").className = "prompt";
    el("quiz-prompt").textContent = part.part;
    setSubprompt(`${part.meaning ? `${escapeHtml(part.meaning)}. ` : ""}Which character contains it?`);
    const family = new Set(familyOf(graph, part.part));
    const others = shuffle([...graph.chars.keys()].filter((c) => !family.has(c) && c !== canonicalPart(part.part) && graph.chars.get(c).length));
    return renderOptionButtons(shuffle([ch, ...others.slice(0, 3)]), ch, entry);
  }
  el("quiz-prompt").className = "prompt";
  el("quiz-prompt").textContent = ch;
  setSubprompt("Which component is in this character?");
  const otherParts = shuffle(families(graph).map((f) => f.part).filter((p) => !ownParts.has(p) && p !== ch));
  renderOptionButtons(shuffle([part.part, ...otherParts.slice(0, 3)]), part.part, entry);
}

// "清楚 qīng chu · thanh sở" and "清 = 氵 nước + 青 xanh (âm)" after an answer.
function answerExplanationHTML(entry) {
  const graph = currentGraph();
  const lines = hanCharsOf(entry.char)
    .filter((c) => (graph.chars.get(c) || []).length)
    .map((c) => {
      const parts = graph.chars.get(c).map((p) => `${p.part}${p.meaning ? ` ${p.meaning}` : ""}${ROLE_LABELS[p.role] ? ` (${ROLE_LABELS[p.role]})` : ""}`);
      return `<div class="parts-line">${escapeHtml(`${c} = ${parts.join(" + ")}`)}</div>`;
    });
  const head = [entry.char, entry.pinyin, entry.hanViet].filter(Boolean).join(" · ");
  return `<b>${escapeHtml(head)}</b>${lines.join("")}`;
}

// ---------- multiple choice ----------

function charLength(word) {
  return [...String(word || "")].length;
}

// Fake words of the same length as `entry`, made by swapping one of its
// characters for a single character from the list. With `homophonesOnly`,
// only swaps that sound the same (ignoring tone) — 音乐 yīn yuè -> 因乐 —
// which make the sharpest "which one is it?" distractors.
function swappedWords(entry, homophonesOnly) {
  const chars = [...entry.char];
  const syllables = entry.pinyin.trim().split(/\s+/);
  if (chars.length < 2 || syllables.length !== chars.length) return [];
  const singles = state.entries.filter((e) => charLength(e.char) === 1);
  const result = [];
  chars.forEach((ch, i) => {
    singles.forEach((s) => {
      if (s.char === ch) return;
      if (homophonesOnly && normalizePinyin(s.pinyin) !== normalizePinyin(syllables[i])) return;
      const swappedChars = chars.slice();
      const swappedSyllables = syllables.slice();
      swappedChars[i] = s.char;
      swappedSyllables[i] = s.pinyin;
      result.push({ char: swappedChars.join(""), pinyin: swappedSyllables.join(" ") });
    });
  });
  return result;
}

// Options always have the same shape as the answer — a two-character word only
// competes with two-character options — so a compound like 音乐 never stands
// out among single characters. Sources, best first: the caller's preferred
// pool (confusables), targeted traps (other readings of a polyphonic character
// for pinyin, same-sounding swaps for characters), real same-length words,
// then made-up same-length swaps. Any-length words are a last resort.
function buildOptions(entry, field, preferredPool) {
  const len = charLength(entry.char);
  const keyOf = (value) => (field === "pinyin" ? normalizePinyinStrict(value) : value);
  const seen = new Set([keyOf(entry[field])]);
  const distractors = [];
  const add = (value) => {
    if (distractors.length >= 3 || !value || seen.has(keyOf(value))) return;
    seen.add(keyOf(value));
    distractors.push(value);
  };
  const sameLength = (e) => charLength(e.char) === len;

  shuffle((preferredPool || []).filter(sameLength)).forEach((e) => add(e[field]));
  if (field === "pinyin") {
    shuffle(entry.pinyinVariants || []).slice(0, 2).forEach(add);
  } else {
    shuffle(swappedWords(entry, true)).slice(0, 2).forEach((w) => add(w.char));
  }
  shuffle(state.entries.filter(sameLength)).forEach((e) => add(e[field]));
  shuffle(swappedWords(entry, false)).forEach((w) => add(w[field]));
  shuffle(state.entries).forEach((e) => add(e[field]));

  return shuffle([entry[field], ...distractors]);
}

// `presetOptions` (optional) skips buildOptions, for modes with their own
// distractor rules (listening).
function renderMultipleChoice(entry, field, preferredPool, presetOptions) {
  const options = presetOptions || buildOptions(entry, field, preferredPool);

  renderOptionButtons(options, entry[field], entry);
}

function renderOptionButtons(options, correct, entry) {
  const container = el("mc-area");
  container.classList.remove("hidden");
  container.innerHTML = "";
  options.forEach((opt) => {
    const btn = document.createElement("button");
    btn.className = "option-btn";
    btn.textContent = opt;
    btn.addEventListener("click", () => choose(btn, opt, correct, entry));
    container.appendChild(btn);
  });
}

function choose(btn, chosen, correct, entry) {
  const known = chosen === correct;
  document.querySelectorAll(".option-btn").forEach((b) => {
    b.disabled = true;
    if (b.textContent === correct) b.classList.add("correct");
    else if (b === btn) b.classList.add("incorrect");
  });
  recordResult(state.currentLanguage.id, entry.char, known, null, recallTime());
  if (known) state.correctCount++;
  else state.missed.push(entry);
  if (state.mode === "listening") {
    // Show what was said so a miss teaches the sound, and leave a bit longer to read it.
    setSubprompt(`${escapeHtml(entry.char)} · ${escapeHtml(entry.pinyin)}`);
    setTimeout(advance, 1400);
    return;
  }
  if (state.mode === "family" || state.mode === "context") {
    setSubprompt(answerExplanationHTML(entry));
    // Longer after a miss, to read why. Skip if the learner quit meanwhile.
    const { queue, index } = state;
    setTimeout(() => {
      const stillHere = state.queue === queue && state.index === index && !el("screen-quiz").classList.contains("hidden");
      if (stillHere) advance();
    }, known ? 1500 : 3500);
    return;
  }
  setTimeout(advance, 700);
}

// ---------- confusables (pick the right character for the pinyin context) ----------

// Fetches an AI sentence whose pinyin is shown with the target word blanked out,
// then asks the learner to pick the character that fits — choices are the
// same-pinyin confusables. Falls back to the plain pinyin prompt if the AI call
// fails, so the mode still works offline / without an API key.
async function renderConfusableContext(entry) {
  const token = ++currentQuestionToken;
  el("quiz-prompt").className = "prompt pinyin-prompt";
  el("quiz-prompt").textContent = "…";
  setSubprompt("Loading a sentence…");
  el("mc-area").classList.add("hidden");

  let pinyinContext = null;
  try {
    const data = await callBridge("/api/generate-confusable-context", { char: entry.char, pinyin: entry.pinyin });
    pinyinContext = data.pinyinContext;
  } catch {
    // ignore — fall back below
  }

  // A newer question started while we were waiting; abandon this render.
  if (token !== currentQuestionToken) return;

  if (pinyinContext) {
    el("quiz-prompt").className = "prompt pinyin-context";
    el("quiz-prompt").textContent = pinyinContext;
    setSubprompt("Which character fills the blank (＿)?");
  } else {
    // Fallback: no context sentence available.
    el("quiz-prompt").className = "prompt pinyin-prompt";
    el("quiz-prompt").textContent = entry.pinyin;
    setSubprompt("Pick the matching character");
  }
  renderMultipleChoice(entry, "char", confusablesFor(entry, state.entries));
}

// ---------- sentence builder (drag the shuffled words into order) ----------

// Per-question token so a slow AI response for a previous question doesn't
// overwrite the current one after the learner advances.
let currentQuestionToken = 0;

// Holds the correct chunk order(s) (and pinyin) for the current sentence-builder
// question. dndValidOrders holds every grammatically valid ordering of the
// same chunks — the learner's arrangement is correct if it matches any of them.
let dndCorrect = [];
let dndValidOrders = [];
let dndCorrectPinyin = "";

// The last few generated sentences, kept across visits and sent back to the
// server so the model avoids repeating them.
const SENTENCE_HISTORY_KEY = "lang-learner-sentence-history";
const SENTENCE_HISTORY_MAX = 30;

function loadSentenceHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(SENTENCE_HISTORY_KEY));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function rememberSentence(sentence) {
  const list = loadSentenceHistory();
  list.push(sentence);
  try {
    localStorage.setItem(SENTENCE_HISTORY_KEY, JSON.stringify(list.slice(-SENTENCE_HISTORY_MAX)));
  } catch {
    // ignore — this only helps variety
  }
}

async function renderSentenceBuilder(entry) {
  const token = ++currentQuestionToken;
  el("dragdrop-area").classList.remove("hidden");
  el("quiz-prompt").className = "prompt";
  el("quiz-prompt").textContent = "Sentence Builder";

  el("dnd-status").textContent = "Generating a sentence…";
  el("dnd-slots").innerHTML = "";
  el("dnd-bank").innerHTML = "";
  el("dnd-feedback").textContent = "";
  el("dnd-feedback").className = "";
  el("dnd-answer").classList.add("hidden");
  el("dnd-answer").innerHTML = "";
  el("dnd-next-btn").classList.add("hidden");
  el("dnd-check-btn").classList.remove("hidden");
  el("dnd-reset-btn").classList.remove("hidden");
  el("dnd-check-btn").disabled = true;

  let sentence = null;
  let chunks = null;
  let sentencePinyin = "";
  let validOrders = [];
  let generationError = "";
  try {
    const data = await callBridge("/api/generate-practice-sentence", {
      words: entry.words || [],
      avoid: loadSentenceHistory().slice(-15),
      hskLevel: studyLevel(),
    });
    sentence = data.sentence;
    chunks = data.chunks;
    validOrders = Array.isArray(data.validOrders) && data.validOrders.length ? data.validOrders : [chunks];
    // The bridge has no pinyin engine; the cloud server converts it.
    sentencePinyin = await expectedPinyinFor(sentence);
  } catch (err) {
    generationError = err.message;
  }

  if (token !== currentQuestionToken) return;

  if (!sentence || !Array.isArray(chunks) || chunks.length < 2) {
    el("dnd-status").textContent = `Couldn't generate a sentence${generationError ? ` (${generationError})` : ""} — skipping.`;
    el("dnd-check-btn").classList.add("hidden");
    el("dnd-reset-btn").classList.add("hidden");
    el("dnd-next-btn").classList.remove("hidden");
    return;
  }

  rememberSentence(sentence);
  dndCorrect = chunks.slice();
  dndValidOrders = validOrders;
  dndCorrectPinyin = sentencePinyin;
  // Stash the answer on the placeholder entry so results/missed chips can show it.
  entry.char = sentence;
  entry.pinyin = sentencePinyin;
  el("dnd-status").textContent = "Arrange the words into a grammatically correct sentence:";
  buildDndUI(chunks);
}

// Builds the drop-slots (one per chunk) and the shuffled word bank.
function buildDndUI(chunks) {
  const slots = el("dnd-slots");
  const bank = el("dnd-bank");
  slots.innerHTML = "";
  bank.innerHTML = "";

  // One empty slot per chunk.
  chunks.forEach((_, i) => {
    const slot = document.createElement("div");
    slot.className = "dnd-slot";
    slot.dataset.slot = String(i);
    bindSlotDrop(slot);
    slots.appendChild(slot);
  });

  // Shuffled chips in the bank. Keep shuffling until it isn't already correct
  // (unless there's no other arrangement).
  let order = shuffle(chunks.map((_, i) => i));
  let guard = 0;
  while (order.every((v, i) => v === i) && chunks.length > 1 && guard++ < 10) {
    order = shuffle(chunks.map((_, i) => i));
  }
  order.forEach((idx) => {
    bank.appendChild(makeChip(chunks[idx], idx));
  });

  bindBankDrop(bank);
  updateDndCheckState();
}

function makeChip(text, idx) {
  const chip = document.createElement("div");
  chip.className = "dnd-chip";
  chip.textContent = text;
  chip.draggable = true;
  chip.dataset.idx = String(idx);
  chip.dataset.text = text;

  chip.addEventListener("dragstart", (e) => {
    chip.classList.add("dragging");
    e.dataTransfer.setData("text/plain", chip.dataset.idx);
    e.dataTransfer.effectAllowed = "move";
  });
  chip.addEventListener("dragend", () => chip.classList.remove("dragging"));

  // Touch support: tap a chip to place it in the first empty slot; tap a placed
  // chip to send it back to the bank.
  chip.addEventListener("click", () => onChipTap(chip));

  return chip;
}

function onChipTap(chip) {
  const inSlot = chip.parentElement && chip.parentElement.classList.contains("dnd-slot");
  if (inSlot) {
    el("dnd-bank").appendChild(chip);
  } else {
    const emptySlot = [...el("dnd-slots").children].find((s) => !s.querySelector(".dnd-chip"));
    if (emptySlot) emptySlot.appendChild(chip);
  }
  updateDndCheckState();
}

function bindSlotDrop(slot) {
  slot.addEventListener("dragover", (e) => {
    e.preventDefault();
    slot.classList.add("drop-hover");
  });
  slot.addEventListener("dragleave", () => slot.classList.remove("drop-hover"));
  slot.addEventListener("drop", (e) => {
    e.preventDefault();
    slot.classList.remove("drop-hover");
    const idx = e.dataTransfer.getData("text/plain");
    const chip = el("dragdrop-area").querySelector(`.dnd-chip[data-idx="${idx}"]`);
    if (!chip) return;
    // If the slot already holds a chip, swap it back to the bank.
    const existing = slot.querySelector(".dnd-chip");
    if (existing && existing !== chip) el("dnd-bank").appendChild(existing);
    slot.appendChild(chip);
    updateDndCheckState();
  });
}

function bindBankDrop(bank) {
  bank.addEventListener("dragover", (e) => {
    e.preventDefault();
    bank.classList.add("drop-hover");
  });
  bank.addEventListener("dragleave", () => bank.classList.remove("drop-hover"));
  bank.addEventListener("drop", (e) => {
    e.preventDefault();
    bank.classList.remove("drop-hover");
    const idx = e.dataTransfer.getData("text/plain");
    const chip = el("dragdrop-area").querySelector(`.dnd-chip[data-idx="${idx}"]`);
    if (chip) bank.appendChild(chip);
    updateDndCheckState();
  });
}

// The check button is enabled only once every slot is filled.
function updateDndCheckState() {
  const slots = [...el("dnd-slots").children];
  const allFilled = slots.every((s) => s.querySelector(".dnd-chip"));
  el("dnd-check-btn").disabled = !allFilled;
}

function resetSentenceBuilder() {
  const bank = el("dnd-bank");
  el("dragdrop-area").querySelectorAll(".dnd-slot .dnd-chip").forEach((chip) => bank.appendChild(chip));
  el("dnd-feedback").textContent = "";
  el("dnd-feedback").className = "";
  updateDndCheckState();
}

function checkSentenceOrder() {
  const slots = [...el("dnd-slots").children];
  const assembled = slots.map((s) => {
    const chip = s.querySelector(".dnd-chip");
    return chip ? chip.dataset.text : "";
  });
  const assembledText = assembled.join("");
  const matchedOrder = dndValidOrders.find((order) => order.join("") === assembledText);
  const known = Boolean(matchedOrder);
  const entry = currentEntry();
  // Highlight against whichever valid order the learner actually matched (or
  // the canonical one, if none matched) so a correct-but-reordered answer
  // doesn't get marked wrong chip-by-chip.
  const referenceOrder = matchedOrder || dndCorrect;

  slots.forEach((s, i) => {
    const chip = s.querySelector(".dnd-chip");
    if (!chip) return;
    chip.classList.toggle("correct", chip.dataset.text === referenceOrder[i]);
    chip.classList.toggle("incorrect", chip.dataset.text !== referenceOrder[i]);
  });

  const feedback = el("dnd-feedback");
  feedback.textContent = known ? "Correct!" : "Not quite — see the answer below.";
  feedback.className = known ? "correct" : "incorrect";

  const pinyinLine = dndCorrectPinyin
    ? `<div class="dnd-answer-pinyin">${escapeHtml(dndCorrectPinyin)}</div>`
    : "";
  // If the sentence allows more than one valid word order, list them all —
  // the learner may have matched an order other than the canonical one.
  const altOrders = dndValidOrders.filter((o) => o !== matchedOrder && o.join("") !== dndCorrect.join(""));
  const altLine = altOrders.length
    ? `<div class="dnd-answer-alt">Also correct: ${altOrders.map((o) => escapeHtml(o.join(""))).join(" · ")}</div>`
    : "";
  el("dnd-answer").innerHTML =
    `<span class="dnd-answer-label">Answer:</span> ${escapeHtml(dndCorrect.join(""))}${pinyinLine}${altLine}`;
  el("dnd-answer").classList.remove("hidden");

  el("dnd-check-btn").classList.add("hidden");
  el("dnd-reset-btn").classList.add("hidden");
  el("dnd-next-btn").classList.remove("hidden");
  el("dragdrop-area").querySelectorAll(".dnd-chip").forEach((c) => (c.draggable = false));

  // Not tied to the vocab list, so there's no per-character stat to update —
  // just track this run's score like the other AI-generated-content modes.
  if (known) state.correctCount++;
  else state.missed.push(entry);
  logActivity();
}

// ---------- listening ----------

// Speaks one word or sentence with the browser's Mandarin voice, cutting off
// anything still playing.
function speakChinese(text, rate = 0.85) {
  if (!speechSupported || !text) return;
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = "zh-CN";
  const voice = pickChineseVoice();
  if (voice) utter.voice = voice;
  utter.rate = rate;
  window.speechSynthesis.speak(utter);
}

// Stops audio and any stroke quiz when a question changes or the quiz is quit.
function stopQuizMedia() {
  if (speechSupported) window.speechSynthesis.cancel();
  if (strokeWriter) {
    try {
      strokeWriter.cancelQuiz();
    } catch {
      // writer may not have finished loading; nothing to cancel
    }
  }
  strokeWriter = null;
  strokeRun = null;
}

// Choices for the listening quiz. A distractor must never sound exactly like
// the answer (是/事 are both shì, so audio alone can't tell them apart), but
// words with the same syllables and a different tone make the best traps.
function buildListeningOptions(entry) {
  const len = charLength(entry.char);
  const sound = normalizePinyinStrict(entry.pinyin);
  const toneless = normalizePinyin(entry.pinyin);
  const used = new Set([entry.char]);
  const distractors = [];
  const add = (cand) => {
    if (distractors.length >= 3 || !cand || !cand.char || !cand.pinyin) return;
    if (used.has(cand.char) || normalizePinyinStrict(cand.pinyin) === sound) return;
    used.add(cand.char);
    distractors.push(cand.char);
  };
  const sameLength = state.entries.filter((e) => charLength(e.char) === len);

  shuffle(sameLength.filter((e) => normalizePinyin(e.pinyin) === toneless)).forEach(add); // tone traps
  shuffle(swappedWords(entry, true)).forEach(add); // multi-char: one syllable differs only by tone
  shuffle(sameLength).forEach(add);
  shuffle(swappedWords(entry, false)).forEach(add);
  shuffle(state.entries).forEach(add);

  return shuffle([entry.char, ...distractors]);
}

function renderListening(entry) {
  el("quiz-prompt").className = "prompt listening-prompt";
  el("quiz-prompt").textContent = "🎧";
  el("listening-area").classList.remove("hidden");
  el("listen-sentence-btn").classList.toggle("hidden", !entry.sentence);
  // Voices load asynchronously, so only warn once the list is known and has no Chinese voice.
  const voices = window.speechSynthesis.getVoices();
  if (voices.length && !pickChineseVoice()) {
    setSubprompt("No Chinese voice is installed in this browser, so playback may sound wrong.");
  }
  renderMultipleChoice(entry, "char", null, buildListeningOptions(entry));
  speakChinese(entry.char);
}

// ---------- dictation (Chép chính tả) ----------

// Hear the word, type the characters. Whitespace and punctuation are ignored
// when comparing.
function stripForDictation(str) {
  return String(str || "").replace(/[\s\p{P}\p{S}]/gu, "").normalize("NFC");
}

const DICTATION_SENTENCES = 6;

// Generates one paragraph from the learner's own vocab (via the local bridge),
// splits it into sentences, and runs them as the quiz queue, in order.
async function startDictation() {
  if (!state.entries.length) {
    alert("No words to build a paragraph from yet. Add some characters first.");
    return;
  }
  const token = ++currentQuestionToken;
  state.mode = "dictation";
  showScreen("quiz");
  ["flashcard", "mc", "typing", "writing", "dragdrop", "listening", "dictation", "strokes"].forEach((p) =>
    el(`${p}-area`).classList.add("hidden")
  );
  stopQuizMedia();
  el("progress-fill").style.width = "0%";
  el("progress-label").textContent = "";
  el("flag-word-btn").classList.add("hidden");
  el("quiz-prompt").className = "prompt listening-prompt";
  el("quiz-prompt").textContent = "🎙️";
  setSubprompt("Writing a paragraph from your vocab…");

  const pool = uniqueWords(state.entries);
  const focusSet = new Set(pickFocusWords(STORY_FOCUS_MAX));
  const words = pool.map((e) => ({ char: e.char, pinyin: e.pinyin, focus: focusSet.has(e) }));
  try {
    const data = await callBridge("/api/generate-review-story", {
      words,
      hskLevel: studyLevel(),
      length: DICTATION_SENTENCES,
      format: "story",
      wordSource: "vocab",
      vocabOnly: true,
    });
    if (token !== currentQuestionToken || el("screen-quiz").classList.contains("hidden")) return;
    const paragraph = String(data.story || "").replace(/\s+/g, "");
    const lines = splitStoryLines(paragraph).filter((s) => stripForDictation(s));
    if (!lines.length) throw new Error("empty paragraph");
    state.dictationText = paragraph;
    const chunks = lines.map((text, id) => ({
      id,
      char: text,
      pinyin: "",
      words: pool.filter((e) => e.char && text.includes(e.char)).map((e) => e.char),
    }));
    beginDictationQueue(chunks);
  } catch (err) {
    if (token !== currentQuestionToken) return;
    setSubprompt(`Couldn't generate a paragraph: ${escapeHtml(err.message)}`);
  }
}

function beginDictationQueue(chunks) {
  state.mode = "dictation";
  state.queue = chunks;
  state.index = 0;
  state.requeued = new Set();
  state.missed = [];
  state.correctCount = 0;
  showScreen("quiz");
  renderQuestion();
}

async function showDictationHint() {
  const entry = currentEntry();
  if (!entry) return;
  if (!entry.pinyin) entry.pinyin = await expectedPinyinFor(entry.char);
  if (entry === currentEntry() && entry.pinyin) setSubprompt(escapeHtml(entry.pinyin));
}

function renderDictation(entry) {
  el("quiz-prompt").className = "prompt listening-prompt";
  el("quiz-prompt").textContent = "🎙️";
  el("dictation-area").classList.remove("hidden");
  el("dict-next-btn").classList.add("hidden");
  el("dict-input").value = "";
  el("dict-input").disabled = false;
  el("dict-submit").disabled = false;
  el("dict-feedback").textContent = "";
  el("dict-feedback").className = "";
  const voices = window.speechSynthesis.getVoices();
  if (voices.length && !pickChineseVoice()) {
    setSubprompt("No Chinese voice is installed in this browser, so playback may sound wrong.");
  }
  el("dict-input").focus();
  speakChinese(entry.char);
}

function submitDictation() {
  const input = el("dict-input");
  if (input.disabled) return;
  const entry = currentEntry();
  const typed = stripForDictation(input.value);
  if (!typed) return;
  const known = typed === stripForDictation(entry.char);
  const feedback = el("dict-feedback");
  feedback.className = known ? "correct" : "incorrect";
  if (known) {
    feedback.textContent = "Correct!";
  } else {
    feedback.innerHTML = `Answer: ${escapeHtml(entry.char)}<br>You wrote: ${escapeHtml(input.value.trim())}`;
  }
  input.disabled = true;
  el("dict-submit").disabled = true;
  // Each vocab word in the sentence counts on its own: right if it appears in what was typed.
  entry.words.forEach((w) => recordResult(state.currentLanguage.id, w, typed.includes(stripForDictation(w))));
  if (known) state.correctCount++;
  else state.missed.push(entry);
  if (known) {
    setTimeout(advance, 900);
  } else {
    const next = el("dict-next-btn");
    next.classList.remove("hidden");
    next.focus();
  }
}

// ---------- stroke order (Hanzi Writer) ----------

// A character still counts as "known" with up to this many wrong strokes.
const STROKE_MISTAKES_ALLOWED = 2;

let strokeWriter = null; // the HanziWriter instance for the current question
let strokeRun = null; // { entry, chars, idx, mistakes, hintUsed, shown, fallback }

function renderStrokes(entry) {
  el("quiz-prompt").className = "prompt pinyin-prompt";
  el("quiz-prompt").textContent = entry.pinyin;
  el("strokes-area").classList.remove("hidden");
  renderStrokesContext(entry);
  el("strokes-done").textContent = "";
  setStrokeStatus("");
  el("strokes-controls").classList.remove("hidden");
  el("strokes-hint-btn").classList.remove("hidden");
  el("strokes-hint-btn").disabled = false;
  el("strokes-show-btn").disabled = false;
  el("strokes-show-btn").textContent = "▶ Show me";
  el("strokes-rate").classList.add("hidden");
  el("strokes-next-btn").classList.add("hidden");

  // Swap in a fresh element so no pointer listeners from the last writer linger.
  const old = el("strokes-target");
  const target = old.cloneNode(false);
  old.replaceWith(target);

  const chars = [...entry.char].filter((c) => /\p{Script=Han}/u.test(c));
  if (typeof window.HanziWriter === "undefined" || !chars.length) {
    startStrokesFallback(entry, "Stroke checking isn't available for this word. Write it on paper instead.");
    return;
  }

  const run = { entry, chars, idx: 0, mistakes: 0, hintUsed: false, shown: false, fallback: false };
  strokeRun = run;
  const size = Math.max(180, Math.min(280, el("quiz-card").clientWidth - 48));
  target.style.width = `${size}px`;
  target.style.height = `${size}px`;
  // Colours come from CSS custom properties so a language theme can restyle the canvas.
  const cs = getComputedStyle(target);
  const cssColor = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  strokeWriter = window.HanziWriter.create(target, chars[0], {
    width: size,
    height: size,
    padding: 12,
    showCharacter: false,
    showOutline: false,
    strokeColor: cssColor("--hw-stroke", "#f1f3f9"),
    outlineColor: cssColor("--hw-outline", "#3a4170"),
    drawingColor: cssColor("--hw-drawing", "#6c8cff"),
    highlightColor: cssColor("--hw-highlight", "#3ecf8e"),
    drawingWidth: 6,
    showHintAfterMisses: 3,
    onLoadCharDataError: () => {
      if (strokeRun !== run) return;
      target.innerHTML = "";
      startStrokesFallback(entry, "No stroke data for this character (or you're offline). Write it on paper instead.");
    },
  });
  startStrokeQuiz(run);
}

// The same pinyin fits many characters (shì: 是 事 市 室…), so the prompt also
// shows a sentence with the word blanked out and, if enabled, the Hán Việt
// reading. The sentence is the word's own example sentence; words without one
// get a generated sentence from the local bridge (cached on the entry).
function renderStrokesContext(entry) {
  const token = ++currentQuestionToken;
  // Hán Việt comes only from the sheet (column I); nothing is generated here.
  const hanViet = el("strokes-hanviet");
  const showHanViet = Boolean(entry.hanViet) && isHanVietEnabled();
  hanViet.textContent = showHanViet ? `Hán Việt: ${entry.hanViet}` : "";
  hanViet.classList.toggle("hidden", !showHanViet);

  if (entry.sentence && entry.sentence.includes(entry.char)) {
    setSubprompt(blankedContextHTML(entry.sentence, entry.char));
    return;
  }
  if (entry.strokeContext) {
    setSubprompt(entry.strokeContext);
    return;
  }
  setSubprompt('<span class="subtle-inline">Loading a sentence for context…</span>');
  callBridge("/api/generate-confusable-context", { char: entry.char, pinyin: entry.pinyin })
    .then((data) => {
      const sentence = String(data.sentence || "");
      let html = null;
      if (sentence.includes(entry.char)) {
        html = blankedContextHTML(sentence, entry.char);
      } else if (data.pinyinContext) {
        html = escapeHtml(String(data.pinyinContext)).replace(/＿/g, '<span class="blank">___</span>');
      }
      if (html) entry.strokeContext = html;
      if (token === currentQuestionToken) setSubprompt(html);
    })
    .catch(() => {
      if (token === currentQuestionToken) {
        setSubprompt('<span class="subtle-inline">No context sentence (local bridge not running). Add an example sentence to this word for context.</span>');
      }
    });
}

// A sentence with `word` blanked out, where every other Chinese character is
// its own span so right-click / long-press shows its pinyin.
function blankedContextHTML(sentence, word) {
  const spans = (text) =>
    [...text]
      .map((ch) => (/\p{Script=Han}/u.test(ch) ? `<span class="story-char">${escapeHtml(ch)}</span>` : escapeHtml(ch)))
      .join("");
  return sentence.split(word).map(spans).join('<span class="blank">___</span>');
}

function setStrokeStatus(text, tone) {
  const status = el("strokes-status");
  status.textContent = text;
  status.className = "strokes-status" + (tone ? ` ${tone}` : "");
}

function updateStrokeProgress(run) {
  const part = run.chars.length > 1 ? `Character ${run.idx + 1} of ${run.chars.length} · ` : "";
  setStrokeStatus(`${part}${run.mistakes} wrong stroke${run.mistakes === 1 ? "" : "s"}`);
}

function startStrokeQuiz(run) {
  updateStrokeProgress(run);
  strokeWriter.quiz({
    onMistake: () => {
      if (strokeRun !== run) return;
      run.mistakes++;
      updateStrokeProgress(run);
    },
    onComplete: () => {
      if (strokeRun === run) finishStrokeChar(run);
    },
  });
}

function finishStrokeChar(run) {
  el("strokes-done").textContent += run.chars[run.idx];
  run.idx++;
  if (run.idx < run.chars.length) {
    // Short pause so the finished character is visible before the next one.
    setTimeout(() => {
      if (strokeRun !== run || !strokeWriter) return;
      strokeWriter.hideOutline();
      strokeWriter.setCharacter(run.chars[run.idx]);
      el("strokes-hint-btn").disabled = false;
      startStrokeQuiz(run);
    }, 600);
    return;
  }

  const allowed = STROKE_MISTAKES_ALLOWED * run.chars.length;
  const known = !run.hintUsed && !run.shown && run.mistakes <= allowed;
  let message;
  if (known) message = run.mistakes ? `Correct, with ${run.mistakes} wrong stroke${run.mistakes === 1 ? "" : "s"}.` : "Perfect!";
  else if (run.shown) message = "Counted as a miss because you watched the animation.";
  else if (run.hintUsed) message = "Counted as a miss because you used the outline.";
  else message = `Counted as a miss: ${run.mistakes} wrong strokes.`;
  setStrokeStatus(message, known ? "correct" : "incorrect");
  el("strokes-controls").classList.add("hidden");
  el("strokes-next-btn").classList.remove("hidden");

  recordResult(state.currentLanguage.id, run.entry.char, known);
  if (known) state.correctCount++;
  else state.missed.push(run.entry);
}

function showStrokeOutline() {
  const run = strokeRun;
  if (!run || run.fallback || !strokeWriter) return;
  run.hintUsed = true;
  strokeWriter.showOutline();
  el("strokes-hint-btn").disabled = true;
}

// "Show me": plays the stroke-order animation, then lets you write it again.
// In fallback mode (no stroke data) the same button reveals the answer.
function showStrokeAnimation() {
  const run = strokeRun;
  if (!run) return;
  if (run.fallback) {
    el("strokes-done").textContent = run.entry.char;
    el("strokes-controls").classList.add("hidden");
    el("strokes-rate").classList.remove("hidden");
    return;
  }
  if (!strokeWriter) return;
  run.shown = true;
  el("strokes-show-btn").disabled = true;
  strokeWriter.cancelQuiz();
  strokeWriter.animateCharacter({
    onComplete: () => {
      if (strokeRun !== run || !strokeWriter) return;
      el("strokes-show-btn").disabled = false;
      strokeWriter.hideCharacter();
      startStrokeQuiz(run);
    },
  });
}

// Without stroke data: write it on paper, reveal, then self-rate (like Writing Practice).
function startStrokesFallback(entry, message) {
  strokeWriter = null;
  strokeRun = { entry, fallback: true };
  setStrokeStatus(message);
  el("strokes-hint-btn").classList.add("hidden");
  el("strokes-show-btn").disabled = false;
  el("strokes-show-btn").textContent = "Show answer";
  el("strokes-controls").classList.remove("hidden");
}

function answerStrokesSelfRated(known) {
  const entry = currentEntry();
  recordResult(state.currentLanguage.id, entry.char, known);
  if (known) state.correctCount++;
  else state.missed.push(entry);
  advance();
}

// ---------- typing ----------

function submitTyping() {
  const entry = currentEntry();
  const input = el("typing-input").value;
  const known = pinyinAnswerMatches(input, entry.pinyin);
  // How long this answer took, from when the question was shown.
  const elapsedMs = state.questionStart ? Date.now() - state.questionStart : null;
  const feedback = el("typing-feedback");
  if (known) {
    const secs = elapsedMs != null ? (elapsedMs / 1000).toFixed(1) : null;
    feedback.textContent = secs != null ? `Correct! (${secs}s)` : "Correct!";
  } else {
    feedback.textContent = `Answer: ${entry.pinyin}`;
  }
  feedback.className = known ? "correct" : "incorrect";
  el("typing-input").disabled = true;
  el("typing-submit").disabled = true;
  // Only feed timing into the score on correct answers — a wrong answer's time
  // is meaningless for "how fast do I recall this".
  recordResult(state.currentLanguage.id, entry.char, known, known ? elapsedMs : null);
  if (known) state.correctCount++;
  else state.missed.push(entry);
  setTimeout(() => {
    el("typing-input").disabled = false;
    el("typing-submit").disabled = false;
    advance();
  }, 900);
}

// ---------- flow ----------

function advance() {
  state.index++;
  if (state.index >= state.queue.length) {
    showResults();
  } else {
    renderQuestion();
  }
}

function showResults() {
  showScreen("results");
  const total = state.index; // questions actually answered this run
  el("results-summary").textContent = `${state.correctCount} / ${total} correct`;
  const missedContainer = el("results-missed");
  missedContainer.innerHTML = "";
  if (state.missed.length === 0) {
    missedContainer.textContent = "Nice, you missed nothing!";
    el("retry-missed").classList.add("hidden");
  } else {
    el("retry-missed").classList.remove("hidden");
    state.missed.forEach((e) => {
      const chip = document.createElement("span");
      chip.className = "missed-chip";
      chip.textContent = `${isFlagged(e.char) ? "🚩 " : ""}${e.char} ${e.pinyin}`;
      missedContainer.appendChild(chip);
    });
  }

  renderRememberingLevels();

  if (state.mode === "dictation" && state.dictationText) {
    const full = document.createElement("p");
    full.className = "sentence-hint";
    full.textContent = state.dictationText;
    el("results-remembering").prepend(full);
  }
}

// Shows a "how well you remember these" bar for each word answered this run,
// weakest first, using the accuracy+speed remembering score.
function renderRememberingLevels() {
  const container = el("results-remembering");
  container.innerHTML = "";

  // Unique entries answered this run (the queue up to where we stopped).
  const seen = new Map();
  state.queue.slice(0, state.index).forEach((e) => seen.set(e.char, e));
  const rows = [...seen.values()]
    .map((e) => ({ e, level: rememberingLevel(statFor(e.char)) }))
    .filter((r) => r.level !== null)
    .sort((a, b) => a.level - b.level);

  if (!rows.length) return;

  const heading = document.createElement("h3");
  heading.className = "remembering-heading";
  heading.textContent = "Remembering level";
  container.appendChild(heading);

  rows.forEach(({ e, level }) => {
    const row = document.createElement("div");
    row.className = "remembering-row";
    const tier = level >= 75 ? "strong" : level >= 45 ? "medium" : "weak";
    row.innerHTML =
      `<span class="rem-word">${isFlagged(e.char) ? "🚩 " : ""}${escapeHtml(e.char)} <span class="rem-pinyin">${escapeHtml(e.pinyin)}</span></span>` +
      `<span class="rem-bar"><span class="rem-fill ${tier}" style="width:${level}%"></span></span>` +
      `<span class="rem-pct">${level}%</span>`;
    container.appendChild(row);
  });
}

// ---------- utils ----------

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

init();
