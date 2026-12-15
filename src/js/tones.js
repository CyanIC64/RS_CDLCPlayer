// Tone extraction -- port of tones.py (definitions from the manifest JSON,
// in-song switches from the arrangement XML, or from the compiled chart's own
// tone list when the package ships no XML).
import { find, findAll, getAttr, textOf, parseArchiveXml } from "./xml.js";
import { readSng } from "./sng.js";

const NON_TONE = new Set(["vocals", "showlights", "jvocals"]);
const tokens = (s) => new Set((s || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
const stemOf = (n) => {
  const b = n.slice(n.lastIndexOf("/") + 1);
  const i = b.lastIndexOf(".");
  return (i < 0 ? b : b.slice(0, i)).toLowerCase();
};
const decodeText = (b) => new TextDecoder("utf-8", { fatal: false }).decode(b);

function manifestToneData(jsonNames, files, arrName) {
  const target = (arrName || "").trim().toLowerCase();
  for (const name of jsonNames) {
    let data;
    try { data = JSON.parse(decodeText(files.get(name))); } catch { continue; }
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    const entries = data.Entries;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
    for (const entry of Object.values(entries)) {
      if (!entry || typeof entry !== "object") continue;
      const attrs = entry.Attributes;
      if (!attrs || typeof attrs !== "object") continue;
      const raw = attrs.ArrangementName;
      const name2 = typeof raw === "string" ? raw.trim() : "";
      if (!name2 || name2.toLowerCase() !== target) continue;

      const definitions = [];
      const seen = new Set();
      const rawTones = Array.isArray(attrs.Tones) ? attrs.Tones : [];
      for (const tone of rawTones) {
        if (!tone || typeof tone !== "object") continue;
        const key = tone.Key;
        if (typeof key === "string" && key) {
          if (seen.has(key)) continue;
          seen.add(key);
        }
        definitions.push(tone);
      }
      const idName = new Map();
      ["Tone_A", "Tone_B", "Tone_C", "Tone_D"].forEach((k, i) => {
        const v = attrs[k];
        if (typeof v === "string" && v) idName.set(i, v);
      });
      // the arrangement starts on Tone_Base, which is not always Tone_A
      const baseName = typeof attrs.Tone_Base === "string" ? attrs.Tone_Base.trim() : "";
      return { definitions, idName, jsonStem: stemOf(name), baseName };
    }
  }
  return { definitions: [], idName: new Map(), jsonStem: null, baseName: "" };
}

/* Tone switches from the compiled chart itself.
   Custom CDLC ships the chart only as an encrypted .sng, with no arrangement
   XML for xmlToneChanges() to read - so a custom song showed no switches at
   all. The chart carries them in its own `Tones` list: {Time, ToneId}, where
   ToneId indexes Tone_A..Tone_D (the same ids the XML path resolves). */
async function sngToneChanges(files, arrName, idName) {
  const target = tokens(arrName);
  if (!target.size) return [];
  const pick = [...files.keys()]
    .filter((n) => /\.sng$/i.test(n) && !/vocals/i.test(n))
    .sort()
    .find((n) => [...target].every((t) => tokens(stemOf(n)).has(t)));
  if (!pick) return [];
  let sng;
  try {
    sng = await readSng(files.get(pick), /macos|\/mac\//i.test(pick) ? "mac" : "pc");
  } catch {
    return [];
  }
  const changes = [];
  for (const c of sng?.Tones || []) {
    const tv = Number(c?.Time), id = Number(c?.ToneId);
    const name = idName.get(id);
    if (!name || !Number.isFinite(tv)) continue;
    changes.push({ t: Math.round(tv * 1000) / 1000, name });
  }
  return changes;
}

function xmlToneChanges(files, name, idName) {
  let root;
  try { root = parseArchiveXml(files, name); } catch { return { base: "", changes: [] }; }
  if (root.tag !== "song") return { base: "", changes: [] };
  let base = "";
  const tb = find(root, "tonebase");
  if (tb && textOf(tb)) base = textOf(tb);
  const changes = [];
  const tonesEl = find(root, "tones");
  if (tonesEl) {
    for (const t of findAll(tonesEl, "tone")) {
      const time = getAttr(t, "time");
      let name = getAttr(t, "name", "");
      const id = getAttr(t, "id", "");
      if ((!name || name === "N/A") && id) {
        const n = parseInt(id, 10);
        if (!Number.isNaN(n)) name = idName.get(n) ?? `Tone ${id}`;
      }
      if (time && name) {
        const tv = parseFloat(time);
        if (!Number.isFinite(tv)) continue;
        changes.push({ t: Math.round(tv * 1000) / 1000, name });
      }
    }
  }
  return { base, changes };
}

async function extractOne(arrName, jsonNames, xmlNames, files) {
  if (NON_TONE.has((arrName || "").trim().toLowerCase())) return null;
  const { definitions, idName, jsonStem, baseName } = manifestToneData(jsonNames, files, arrName);
  let xmlName = null;
  if (jsonStem) xmlName = xmlNames.find((n) => stemOf(n) === jsonStem) || null;
  if (!xmlName) {
    const target = tokens(arrName);
    if (target.size) {
      const candidates = [];
      for (const n of xmlNames) {
        const st = tokens(stemOf(n));
        const subset = [...target].every((t) => st.has(t));
        if (!subset) continue;
        let extra = 0;
        for (const t of st) if (!target.has(t)) extra++;
        candidates.push([extra, n]);
      }
      if (candidates.length) {
        const best = Math.min(...candidates.map((c) => c[0]));
        const tied = candidates.filter((c) => c[0] === best).map((c) => c[1]);
        if (tied.length === 1) xmlName = tied[0];
      }
    }
  }
  let base = "", changes = [];
  if (xmlName) ({ base, changes } = xmlToneChanges(files, xmlName, idName));
  if (!changes.length) changes = await sngToneChanges(files, arrName, idName);
  if (!base && baseName) base = baseName;
  if (!base && idName.has(0)) base = idName.get(0);
  if (!base && !changes.length && !definitions.length) return null;
  const result = {};
  if (base) result.base = base;
  if (changes.length) result.changes = changes.sort((a, b) => a.t - b.t);
  if (definitions.length) result.definitions = definitions;
  return result;
}

export async function extractTonesForSong(files, arrNames) {
  const names = [...files.keys()].sort();
  const jsonNames = names.filter((n) => n.toLowerCase().endsWith(".json"));
  const xmlNames = names.filter((n) => n.toLowerCase().endsWith(".xml"));
  const out = new Map();
  for (const name of arrNames) {
    const block = await extractOne(name, jsonNames, xmlNames, files);
    if (block) out.set(name, block);
  }
  return out;
}
