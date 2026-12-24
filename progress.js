// Merging of study progress coming from several devices.
//
// Each device keeps a working copy in the browser and sends what changed to
// POST /api/progress, which merges it into the "<tab> progress" worksheet and
// answers with the merged whole. Four kinds of record, each { kind, key, data }:
//   word    : key = the word        data = { seen, wrong, flagged, lookups, ..., at }
//   grammar : key = the pattern     data = { seen, wrong, errEma, lastSeen, at }
//   day     : key = YYYY-MM-DD      data = { parts: { deviceId: reviews }, met }
//   setting : key = "dailyGoal"     data = { value, at }
// plus one "device" record per browser that has sent its old local history.
//
// `at` is when the record last changed; the newest one wins. Days keep one
// count per device, so two devices studying on the same day add up.

const NUMBER_FIELDS = [
  "seen", "wrong", "errEma", "avgMs", "timedReps", "lastSeen", "boostUntil",
  "streak", "lapses", "slow", "lookups", "lookPending", "lookedUpAt", "at",
];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DEVICE = /^[a-z0-9]{4,24}$/;
const MAX_KEY = { word: 30, grammar: 100 };

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function cleanStat(data) {
  const out = { seen: 0, wrong: 0, at: 1 };
  NUMBER_FIELDS.forEach((f) => finite(data[f]) && (out[f] = data[f]));
  if (typeof data.flagged === "boolean") out.flagged = data.flagged;
  return out;
}

// Returns a safe copy of a record's data, or null if it isn't usable.
function cleanRecord(kind, key, data) {
  if (typeof key !== "string" || !key || !isObject(data)) return null;
  if (kind === "word" || kind === "grammar") return key.length <= MAX_KEY[kind] ? cleanStat(data) : null;
  if (kind === "day") {
    if (!DAY.test(key) || !isObject(data.parts)) return null;
    const parts = Object.entries(data.parts).filter(([id, n]) => DEVICE.test(id) && finite(n)).slice(0, 50);
    return { parts: Object.fromEntries(parts), met: Boolean(data.met) };
  }
  if (kind === "setting") {
    return key === "dailyGoal" && finite(data.value) ? { value: data.value, at: finite(data.at) ? data.at : 1 } : null;
  }
  return kind === "device" && DEVICE.test(key) ? { at: finite(data.at) ? data.at : 1 } : null;
}

// Two versions of the same record -> the one to keep.
function mergeRecord(kind, a, b) {
  if (kind !== "day") return b.at > a.at ? b : a;
  const parts = { ...a.parts };
  Object.entries(b.parts).forEach(([id, n]) => (parts[id] = Math.max(parts[id] || 0, n)));
  return { parts, met: a.met || b.met };
}

// Adds up two separate histories of the same word or pattern. Only used once
// per device, for what it recorded before progress was kept in the sheet.
function combineHistories(a, b) {
  const [older, newer] = (a.lastSeen || 0) > (b.lastSeen || 0) ? [b, a] : [a, b];
  const out = { ...older, ...newer };
  ["seen", "wrong", "timedReps", "lapses", "lookups"].forEach((f) => {
    if (a[f] || b[f]) out[f] = (a[f] || 0) + (b[f] || 0);
  });
  ["boostUntil", "lookPending", "lookedUpAt"].forEach((f) => {
    if (a[f] || b[f]) out[f] = Math.max(a[f] || 0, b[f] || 0);
  });
  if (a.flagged || b.flagged) out.flagged = true;
  out.at = Math.max(a.at, b.at) + 1; // newer than either device's copy
  return out;
}

const idOf = (kind, key) => `${kind}\t${key}`;

// `stored` is what the worksheet holds: [{ kind, key, data, rowNumber }].
// `incoming` is [{ kind, key, data }] from one device. With `first`, that
// device's words and patterns are added to the stored ones instead of
// replacing them, unless its "device" record shows that already happened (the
// browser may repeat a request whose answer got lost).
// Returns { records: all merged records, changed: the ones to write }, where
// changed records without a rowNumber are new.
function mergeProgress(stored, incoming, { device, first = false, now = Date.now() } = {}) {
  const records = new Map();
  stored.forEach((r) => {
    const data = cleanRecord(r.kind, r.key, r.data);
    if (!data) return;
    const known = records.get(idOf(r.kind, r.key));
    // Two devices adding the same word at the same moment can leave two rows.
    if (known) known.data = mergeRecord(r.kind, known.data, data);
    else records.set(idOf(r.kind, r.key), { kind: r.kind, key: r.key, data, rowNumber: r.rowNumber });
  });

  const adding = first && !records.has(idOf("device", device));
  const changed = new Set();
  const put = (kind, key, data) => {
    const id = idOf(kind, key);
    const known = records.get(id);
    if (!known) {
      records.set(id, { kind, key, data });
      changed.add(id);
      return;
    }
    const combine = adding && (kind === "word" || kind === "grammar");
    const merged = combine ? combineHistories(known.data, data) : mergeRecord(kind, known.data, data);
    if (JSON.stringify(merged) === JSON.stringify(known.data)) return;
    known.data = merged;
    changed.add(id);
  };
  incoming.forEach((r) => {
    const data = r && r.kind !== "device" && cleanRecord(r.kind, r.key, r.data);
    if (data) put(r.kind, r.key, data);
  });
  if (first) put("device", device, { at: now });

  return { records: [...records.values()], changed: [...changed].map((id) => records.get(id)) };
}

module.exports = { mergeProgress, isDeviceId: (id) => DEVICE.test(id) };
