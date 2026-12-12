const fs = require("fs");
const path = require("path");
const {
  AlignmentType,
  Document,
  ImageRun,
  Packer,
  Paragraph,
  TextRun
} = require('./vendor/docx.cjs');
const { cleanTail, fieldValue, parseInlineFields, readInlineFields, extractPictureName } = require('../shared/obsidian/inline-fields.js');

const NMR_CONFIG = {
  HNMR: { sup: "1", label: "H", freq: "frequencyH" },
  CNMR: { sup: "13", label: "C", freq: "frequencyC" },
  FNMR: { sup: "19", label: "F", freq: "frequencyF" },
  DNMR: { sup: "2", label: "H", freq: "frequencyD" },
  PNMR: { sup: "31", label: "P", freq: "frequencyP" },
  SiNMR: { sup: "29", label: "Si", freq: "frequencySi" },
  BNMR: { sup: "11", label: "B", freq: "frequencyB" },
  "15NNMR": { sup: "15", label: "N", freq: "frequency15N" }
};

// Larmor frequencies relative to 1H (IUPAC frequency ratios Ξ / 100%,
// Harris et al., Pure Appl. Chem. 2001, 73, 1795): every heteronuclear frequency
// is Ξ × ν(1H), rounded to the nearest MHz (400 MHz: 13C 101, 19F 376, 31P 162).
const FREQUENCY_RATIOS = {
  frequencyC: 0.25145020,
  frequencyF: 0.94094011,
  frequencyD: 0.15350609,
  frequencyP: 0.40480742,
  frequencySi: 0.19867187,
  frequencyB: 0.32083974,
  frequency15N: 0.10136767
};

// "600", "600 MHz", "600.13" -> rounded MHz for each heteronucleus; unknown text -> {}.
function heteronuclearFrequencies(value) {
  const text = String(value || "").trim();
  const match = text.replace(",", ".").match(/\d+(?:\.\d+)?/);
  const proton = match ? Number(match[0]) : NaN;
  if (!Number.isFinite(proton) || proton <= 0) return {};
  const result = {};
  for (const [key, ratio] of Object.entries(FREQUENCY_RATIOS)) result[key] = String(Math.round(proton * ratio));
  return result;
}

// the 1H frequency for the NMR line: the number of frequency:: ("600 MHz" -> "600", "600.13" -> "600"), else the text
function protonFrequency(value) {
  const text = String(value || "").trim();
  const match = text.replace(",", ".").match(/\d+(?:\.\d+)?/);
  return match && Number(match[0]) > 0 ? String(Math.round(Number(match[0]))) : text;
}

// An NMR field may start with the header pasted from a paper or an SI: "1H NMR (500 MHz, C6D6) δ 7.5, …",
// "¹³C{¹H} NMR (126 MHz, CDCl3): δ …". The header is taken off (the report writes its own from frequency:: and
// solvent::) and compared with the note: the nucleus of the field, the frequency (1H: frequency::, other nuclei
// Ξ × frequency::, ±1 MHz) and the solvent. An empty frequency:: or solvent:: is taken from the header.
const NMR_NUCLEUS = { HNMR: "1H", CNMR: "13C", FNMR: "19F", DNMR: "2H", PNMR: "31P", SiNMR: "29Si", BNMR: "11B", "15NNMR": "15N" };
const NMR_HEADER = /^\s*([0-9\u2070\u00b9\u00b2\u00b3\u2074-\u2079]{1,3})\s*([A-Z][a-z]?)\s*(?:\{[^}]*\})?\s*-?\s*NMR\b\s*(?:\(([^)]*)\))?\s*[:,]?\s*(?:(?:\u03b4|delta)[A-Z]?\s*(?:\(\s*ppm\s*\))?\s*[:,=]?\s*)?/i;
const SUPERSCRIPTS = { "\u2070": "0", "\u00b9": "1", "\u00b2": "2", "\u00b3": "3", "\u2074": "4", "\u2075": "5", "\u2076": "6", "\u2077": "7", "\u2078": "8", "\u2079": "9" };
const SOLVENT_NAMES = { chloroformd: "cdcl3", chloroformd1: "cdcl3", deuterochloroform: "cdcl3", benzened6: "c6d6", dmsod6: "dmsod6", "(cd3)2so": "dmsod6", cd3socd3: "dmsod6",
  methanold4: "cd3od", cd3od: "cd3od", acetoned6: "acetoned6", "(cd3)2co": "acetoned6", acetonitriled3: "cd3cn", deuteriumoxide: "d2o",
  dichloromethaned2: "cd2cl2", methylenechlorided2: "cd2cl2", toluened8: "toluened8", thfd8: "thfd8", tetrahydrofurand8: "thfd8" };
function solventKey(value) {
  const t = String(value || "").toLowerCase().replace(/[\u2080-\u2089]/g, (d) => String(d.charCodeAt(0) - 0x2080)).replace(/[^a-z0-9()]/g, "");
  return SOLVENT_NAMES[t] || t;
}
function nmrHeaderOf(value) {
  const m = String(value || "").match(NMR_HEADER);
  if (!m) return null;
  const nucleus = [...m[1]].map((c) => SUPERSCRIPTS[c] || c).join("") + m[2].charAt(0).toUpperCase() + m[2].slice(1).toLowerCase();
  let mhz = null; let solvent = "";
  for (const item of String(m[3] || "").split(/[,;]/).map((x) => x.trim()).filter(Boolean)) {
    const f = item.match(/^(\d+(?:[.,]\d+)?)\s*MHz$/i);
    if (f) mhz = Number(f[1].replace(",", "."));
    else if (/^(?:-?\d+(?:\.\d+)?\s*(?:K|°\s*C|oC)|r\.?\s*t\.?|room temperature)$/i.test(item)) continue; // temperature
    else if (!solvent && /[A-Za-z]/.test(item)) solvent = item;
  }
  return { text: m[0], rest: String(value).slice(m[0].length).trim(), nucleus, mhz, solvent };
}
function checkNmrHeaders(data) {
  const found = [];
  for (const key of Object.keys(NMR_CONFIG)) {
    const h = data[key] ? nmrHeaderOf(data[key]) : null;
    if (h) { data[key] = h.rest; found.push([key, h]); }
  }
  const notes = [];
  const proton = found.find(([key]) => key === "HNMR");
  if (!String(data.frequency || "").trim()) {
    if (proton && proton[1].mhz) { data.frequency = String(proton[1].mhz); notes.push(`frequency:: empty, ${proton[1].mhz} MHz taken from the HNMR:: header`); }
  }
  if (!String(data.solvent || "").trim()) {
    const withSolvent = found.find(([, h]) => h.solvent);
    if (withSolvent) { data.solvent = withSolvent[1].solvent; notes.push(`solvent:: empty, ${withSolvent[1].solvent} taken from the ${withSolvent[0]}:: header`); }
  }
  return { found, notes };
}

function extractDataFromFile(filePath, defaults) {
  const noteText = fs.readFileSync(filePath, "utf8");
  const { fields, duplicates } = readInlineFields(noteText);
  // a field written on two lines is never resolved silently: its value becomes a visible placeholder everywhere it
  // is used ([yield: field appears twice]) and the report lists the note
  for (const name of duplicates) {
    for (const key of Object.keys(fields)) if (key.toLocaleLowerCase() === name.toLocaleLowerCase()) fields[key] = `[${name}: field appears twice]`;
  }
  const data = Object.assign({}, fields);

  data["File name"] = path.basename(filePath);
  data.Name = fieldValue(fields, "Name") || fieldValue(fields, "name");
  data.num_in_article = String(fieldValue(fields, "num_in_article")).trim();
  data.solvent = String(fieldValue(fields, "solvent")).trim();
  data.frequency = String(fieldValue(fields, "frequency")).trim();
  data.id = String(fieldValue(fields, "id"));
  data.Mass_Ionization = String(fieldValue(fields, "Mass_Ionization", "")).trim(); // no default: a gap stays visible
  data.pic = extractPictureName(fieldValue(fields, "pic"));

  for (const key of Object.keys(NMR_CONFIG)) {
    data[key] = cleanTail(fieldValue(fields, key));
  }

  data.HRMS = cleanTail(fieldValue(fields, "HRMS"));
  if (!data.HRMS) {
    let massValue = cleanTail(fieldValue(fields, "Massd"));
    if (massValue.toLocaleLowerCase().startsWith("hrms")) massValue = massValue.slice(4).trim();
    data.HRMS = massValue;
  }

  // a header pasted at the start of an NMR field is taken off; it fills an empty frequency::/solvent:: before the
  // defaults of the settings do (it is from the note itself) and is compared with the note further down
  const headers = checkNmrHeaders(data);

  // values missing in the note, shown as visible placeholders and listed in the report (see resolvePlaceholder);
  // defaults set in the settings fill a gap on purpose, and the report says where
  Object.defineProperty(data, "__missing", { value: new Set(), enumerable: false });
  Object.defineProperty(data, "__fromDefault", { value: new Set(), enumerable: false });
  Object.defineProperty(data, "__calculated", { value: { used: false }, enumerable: false });
  Object.defineProperty(data, "__duplicates", { value: duplicates, enumerable: false });
  for (const [key, value] of Object.entries(defaults || {})) {
    if (!String(fieldValue(data, key, "")).trim() && String(value ?? "").trim()) { data[key] = String(value); data.__fromDefault.add(key); }
  }

  data.Name = fieldValue(data, "Name") || fieldValue(data, "name");
  data.num_in_article = String(fieldValue(data, "num_in_article")).trim();
  data.pic = extractPictureName(fieldValue(fields, "pic"));
  data.HRMS = cleanTail(data.HRMS);
  for (const key of Object.keys(NMR_CONFIG)) data[key] = cleanTail(data[key]);

  if (/^\d+$/.test(data.solvent)) {
    [data.solvent, data.frequency] = [data.frequency, data.solvent];
  }

  Object.assign(data, heteronuclearFrequencies(data.frequency));
  data.frequencyH = protonFrequency(data.frequency);
  const nmrNotes = [...headers.notes];
  for (const [key, h] of headers.found) {
    const issues = [];
    if (h.nucleus !== NMR_NUCLEUS[key]) issues.push(`a ${h.nucleus} NMR header in ${key}::`);
    const expected = Number(data[NMR_CONFIG[key].freq]);
    if (h.mhz && Number.isFinite(expected) && expected > 0 && h.nucleus === NMR_NUCLEUS[key] && Math.abs(h.mhz - expected) > 1) {
      issues.push(key === "HNMR" ? `${h.mhz} MHz in the header, frequency:: ${data.frequency}` : `${h.mhz} MHz in the header, ${expected} MHz from frequency:: ${data.frequency}`);
    }
    if (h.solvent && String(data.solvent || "").trim() && solventKey(h.solvent) !== solventKey(data.solvent)) {
      issues.push(`${h.solvent} in the header, solvent:: ${data.solvent}`);
    }
    if (issues.length) nmrNotes.push(`${key}:: header "${h.text.trim()}" does not match the note (${issues.join("; ")})`);
  }
  Object.defineProperty(data, "__nmrHeaders", { value: nmrNotes, enumerable: false });
  const idMatch = String(data.id || "").match(/\d+/);
  data.id = idMatch ? idMatch[0] : "";
  return data;
}

function isTableSeparator(line) {
  const stripped = String(line).trim();
  if (!stripped.includes("|")) return false;
  const cells = stripped
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map(cell => cell.trim())
    .filter(Boolean);
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
}

function cleanWikilinkTarget(target) {
  let value = String(target).replace(/\\\|/g, "|").split("|", 1)[0].split("#", 1)[0].trim();
  if (value.toLocaleLowerCase().endsWith(".md")) value = value.slice(0, -3);
  return value;
}

function getNoteTargetsFromReport(reportPath) {
  const lines = fs.readFileSync(reportPath, "utf8").split(/\r?\n/);
  let tableStart = -1;

  for (let index = 0; index < lines.length - 1; index += 1) {
    if (lines[index].includes("|") && isTableSeparator(lines[index + 1])) {
      tableStart = index + 2;
      break;
    }
  }

  if (tableStart < 0) throw new Error("No serialized Markdown table was found in the report-table note.");

  const targets = [];
  const seen = new Set();
  for (const line of lines.slice(tableStart)) {
    const stripped = line.trim();
    if (!stripped || !stripped.includes("|")) break;
    // Dataview Serializer emits leading/trailing pipes. Restrict lookup to the
    // first table column, matching the Python implementation.
    const columns = line.split("|");
    const firstColumn = columns.length > 2 ? columns[1] : columns[0];
    const match = String(firstColumn || "").match(/\[\[([^\]]+)\]\]/);
    if (!match) continue;
    const target = cleanWikilinkTarget(match[1]);
    const key = target.toLocaleLowerCase();
    if (target && !seen.has(key)) {
      targets.push(target);
      seen.add(key);
    }
  }

  if (!targets.length) throw new Error("The serialized table contains no note links in its first column.");
  return targets;
}

function walkFiles(root, predicate) {
  const results = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(fullPath);
      else if (entry.isFile() && predicate(fullPath)) results.push(fullPath);
    }
  }
  return results.sort((a, b) => a.localeCompare(b));
}

class NoteResolver {
  constructor(folderPath, vaultRoot) {
    this.folderPath = path.resolve(folderPath);
    this.vaultRoot = path.resolve(vaultRoot);
    this.byBasename = new Map();
    this.byRelative = new Map();

    for (const note of walkFiles(this.folderPath, file => path.extname(file).toLocaleLowerCase() === ".md")) {
      const stem = path.basename(note, path.extname(note)).toLocaleLowerCase();
      if (!this.byBasename.has(stem)) this.byBasename.set(stem, []);
      this.byBasename.get(stem).push(note);

      const folderRelative = this.withoutMd(path.relative(this.folderPath, note));
      this.byRelative.set(this.normalizeKey(folderRelative), note);

      const vaultRelative = path.relative(this.vaultRoot, note);
      if (!vaultRelative.startsWith("..") && !path.isAbsolute(vaultRelative)) {
        this.byRelative.set(this.normalizeKey(this.withoutMd(vaultRelative)), note);
      }
    }
  }

  withoutMd(value) {
    return String(value).toLocaleLowerCase().endsWith(".md") ? String(value).slice(0, -3) : String(value);
  }

  normalizeKey(value) {
    return String(value).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLocaleLowerCase();
  }

  resolve(target) {
    const normalized = String(target).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const relativeMatch = this.byRelative.get(this.normalizeKey(normalized));
    if (relativeMatch) return relativeMatch;

    if (path.isAbsolute(target) && fs.existsSync(target) && fs.statSync(target).isFile()) return target;

    const candidates = [
      path.join(this.vaultRoot, `${normalized}.md`),
      path.join(this.folderPath, `${normalized}.md`)
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }

    const basename = path.basename(normalized).toLocaleLowerCase();
    return this.byBasename.get(basename)?.[0] || null;
  }
}

class ImageResolver {
  constructor(imageFolder, vaultRoot) {
    this.imageFolder = path.resolve(imageFolder);
    this.vaultRoot = path.resolve(vaultRoot);
    this.byBasename = new Map();

    if (fs.existsSync(this.imageFolder)) {
      for (const image of walkFiles(this.imageFolder, () => true)) {
        const key = path.basename(image).toLocaleLowerCase();
        if (!this.byBasename.has(key)) this.byBasename.set(key, image);
      }
    }
  }

  resolve(imageName) {
    if (!imageName) return null;
    const normalized = String(imageName).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const candidates = [];
    if (path.isAbsolute(imageName)) candidates.push(imageName);
    candidates.push(path.join(this.vaultRoot, normalized), path.join(this.imageFolder, normalized));
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return this.byBasename.get(path.basename(normalized).toLocaleLowerCase()) || null;
  }
}

// Isolated mass for the experimental section: below 10 mg one decimal (6.46 -> "6.5"), otherwise whole mg; a
// half is rounded up (142.5 -> 143, 6.45 -> 6.5), as chemists round. The tiny offset keeps a value such as
// 6.45, stored as 6.4499999…, from rounding down.
function formatMassMg(mg) {
  const roundHalfUp = (x, digits) => { const f = 10 ** digits; return Math.round(x * f + 1e-9 * Math.max(1, Math.abs(x * f))) / f; };
  if (Math.abs(mg) < 10) {
    const r = roundHalfUp(mg, 1);
    if (Math.abs(r) < 10) return r.toFixed(1);
  }
  return String(roundHalfUp(mg, 0));
}

/** Measured mass from mass:: ("71.0 mg", "1.2 g", "71") in mg, or null; text typed by hand -> { text } */
function measuredMassMg(value) {
  const t = String(value || "").trim();
  if (!t) return null;
  const m = t.replace(",", ".").match(/^(\d+(?:\.\d+)?|\.\d+)\s*(mg|g|µg|μg|ug)?\.?$/i);
  if (!m) return { text: t };
  const n = Number(m[1]); const unit = (m[2] || "mg").toLowerCase();
  return { mg: unit === "g" ? n * 1000 : unit === "mg" ? n : n / 1000 };
}

const missing = (data, key, text) => { if (data && data.__missing) data.__missing.add(key); return text; };

// Placeholders whose gaps must stay visible (no silent default)
const VISIBLE_GAPS = { scale: "[scale]", procedure: "[procedure]", Mass_Ionization: "[ionization]" };

function resolvePlaceholder(key, data) {
  if (key === "mass") {
    // the isolated mass as weighed: the note's mass:: field (written by CDX Scheme Image from the reagent table)
    const m = measuredMassMg(fieldValue(data, "mass"));
    if (!m) return missing(data, "mass", "[mass not recorded]");
    return m.text != null ? m.text : formatMassMg(m.mg);
  }
  if (key === "calcmass") {
    // calculated, not weighed: mass (mg) = MW (g/mol) x scale (mmol) x yield (%) / 100
    for (const k of ["MW", "scale", "yield"]) {
      const v = String(fieldValue(data, k)).trim();
      if (/^\[[^\]]*field appears twice\]$/.test(v)) return v;
    }
    const mwText = String(fieldValue(data, "MW")).trim();
    const scaleText = String(fieldValue(data, "scale")).trim();
    const yieldText = String(fieldValue(data, "yield")).trim().replace(/\s*%$/, "").replace(",", ".");
    const numberPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
    if (!numberPattern.test(mwText) || !numberPattern.test(scaleText) || !numberPattern.test(yieldText)) return missing(data, "calcmass", "[calculated mass: MW, scale or yield missing]");
    const product = Number(mwText) * Number(scaleText) * Number(yieldText) / 100;
    if (!Number.isFinite(product)) return missing(data, "calcmass", "[calculated mass: MW, scale or yield missing]");
    if (data.__calculated) data.__calculated.used = true;
    return formatMassMg(product);
  }
  const value = String(fieldValue(data, key)).trim();
  if (!value && VISIBLE_GAPS[key]) return missing(data, key, VISIBLE_GAPS[key]);
  return String(fieldValue(data, key));
}

function makeRun(text, options = {}) {
  return new TextRun(Object.assign({ text: String(text) }, options));
}

const PYTHON_PARAGRAPH_SPACING = {
  after: 200,
  line: 276,
  lineRule: "auto"
};

function makeParagraph(options = {}) {
  // Put the values directly into w:pPr. Word for macOS does not reliably show
  // spacing inherited only from w:docDefaults in its Layout controls.
  return new Paragraph(Object.assign({}, options, {
    spacing: Object.assign({}, PYTHON_PARAGRAPH_SPACING, options.spacing || {})
  }));
}

function formatNmrRuns(text) {
  // a hyphen between two numbers is a range (en dash); a hyphen before a number at the start or after a space,
  // bracket, comma or semicolon is a minus sign (ACS: δ −60.60)
  const normalized = String(text).replace(/(?<=\d)-(?=\d)/g, "–").replace(/(^|[\s([,;=])-(?=\.?\d)/g, "$1\u2212");
  return normalized.split(/(\bJ\b)/).filter(Boolean).map(part => makeRun(part, { italics: part === "J" }));
}

function nmrRuns(data, key) {
  if (!data[key]) return [];
  const config = NMR_CONFIG[key];
  const runs = [
    makeRun(config.sup, { superScript: true }),
    makeRun(`${config.label} NMR (${data[config.freq] || ""} MHz, `)
  ];

  // deuterated solvents as ACS writes them: DMSO-d6, acetone-d6, methanol-d4 with an italic d and the digits as
  // subscripts; CDCl3, C6D6, D2O keep an upright D
  const solvent = String(data.solvent || "");
  [...solvent].forEach((char, index) => {
    const italicD = char === "d" && solvent[index - 1] === "-" && /\d/.test(solvent[index + 1] || "");
    runs.push(makeRun(char, italicD ? { italics: true } : { subScript: /\d/.test(char) }));
  });
  runs.push(makeRun("): δ "));
  runs.push(...formatNmrRuns(data[key]));
  return runs;
}

function hrmsRuns(data) {
  if (!data.HRMS) return [];
  const runs = [makeRun(`${data.Mass_Ionization || missing(data, "Mass_Ionization", "[ionization]")} `)];
  const match = String(data.HRMS).match(/(.*?calcd for )(.*?)([+-][^+-]*)$/);
  if (!match) return [...runs, makeRun(data.HRMS)];

  const [, part1, formula, part3] = match;
  let insideBracket = false;
  for (const char of part1) {
    if (char === "[") insideBracket = true;
    else if (char === "]") insideBracket = false;
    runs.push(makeRun(char, {
      subScript: /\d/.test(char) && insideBracket,
      superScript: /[+-]/.test(char) && !insideBracket
    }));
  }

  // The Python generator keeps only element symbols and digit groups here.
  const elements = formula.match(/[A-Z][a-z]?|\d+/g) || [];
  for (let index = 0; index < elements.length; index += 1) {
    const element = elements[index];
    if (!/^\d+$/.test(element)) {
      runs.push(makeRun(element));
      continue;
    }

    const nextElement = elements[index + 1] || "";
    let isotopeMatch = null;
    if (nextElement === "Cl") isotopeMatch = element.match(/^(.*?)(35|37)$/);
    else if (nextElement === "Br") isotopeMatch = element.match(/^(.*?)(79|81)$/);

    if (isotopeMatch) {
      if (isotopeMatch[1]) runs.push(makeRun(isotopeMatch[1], { subScript: true }));
      runs.push(makeRun(isotopeMatch[2], { superScript: true }));
    } else {
      runs.push(makeRun(element, { subScript: true }));
    }
  }

  insideBracket = false;
  for (const char of part3) {
    if (char === "[") insideBracket = true;
    else if (char === "]") insideBracket = false;
    runs.push(makeRun(char, { superScript: /[+-]/.test(char) && !insideBracket }));
  }
  return runs;
}

function dynamicRuns(key, data, style = {}) {
  if (Object.prototype.hasOwnProperty.call(NMR_CONFIG, key)) return nmrRuns(data, key);
  if (key === "HRMS") return hrmsRuns(data);
  return [makeRun(resolvePlaceholder(key, data), style)];
}

function styledContentRuns(content, data, style = {}) {
  const parts = String(content).split(/(\[\[[^[\]]+\]\])/);
  const runs = [];
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("[[") && part.endsWith("]]")) {
      runs.push(...dynamicRuns(part.slice(2, -2).trim(), data, style));
    } else {
      runs.push(makeRun(part, style));
    }
  }
  return runs;
}

// A data section (an NMR line or HRMS) with no value in the note is left out together with its separator, so that
// "[[CNMR]]; [[FNMR]]. [[HRMS]]." without 19F gives "…56.2. APCI…", not "…56.2; . APCI…". Of the two separators
// that meet, the stronger one stays (. before ; before ,).
const SEPARATOR_RANK = { ",": 1, ";": 2, ".": 3 };
function dropEmptySections(line, data) {
  const empty = (key) => (Object.prototype.hasOwnProperty.call(NMR_CONFIG, key) || key === "HRMS") && !data[key];
  // an empty section is marked with a private-use character (U+E000), which never occurs in notes
  let text = String(line).replace(/\[\[([^[\]]+)\]\]/g, (m, key) => (empty(key.trim()) ? "\uE000" : m));
  if (!text.includes("\uE000")) return String(line);
  // empty sections next to each other are one gap: of all the separators around and between them the strongest stays
  text = text.replace(/(\s*[;,.])?[ \t]*\uE000(?:[ \t]*[;,.]?[ \t]*\uE000)*([ \t]*[;,.])?/g, (m, before, after) => {
    const a = before ? before.trim() : ""; const b = after ? after.trim() : "";
    if (!a || !b) return "";
    const inner = m.slice(before ? before.length : 0, m.length - (after ? after.length : 0)).match(/[;,.]/g) || [];
    return [a, ...inner, b].reduce((x, y) => (SEPARATOR_RANK[x] >= SEPARATOR_RANK[y] ? x : y));
  });
  return text.replace(/^[ \t]*[;,.]?[ \t]*/, "").replace(/[ \t]{2,}/g, " ");
}

// "[[mass]] mg" without a mass: the placeholder "[mass not recorded]" stands without the unit; a mass typed as text
// ("not isolated") too. A mass of 1 g or more is written in g, two decimals at most and without trailing zeros, as the
// note shows it (mass:: "2.06 g" or "2057.0 mg" -> "2.06 g", "1.2 g" -> "1.2 g"); below 1 g it stays in mg.
function unitOfMissingMass(line, data) {
  return String(line).replace(/\[\[\s*(mass|calcmass)\s*\]\]([ \t]*)mg\b/g, (m, key, space) => {
    const v = resolvePlaceholder(key, { ...data }); // a copy: nothing is recorded in the report here
    if (!/^\d/.test(v)) return `[[${key}]]`;
    const measured = key === "mass" ? measuredMassMg(fieldValue(data, "mass")) : null;
    const mg = measured && measured.mg != null ? measured.mg : Number(v);
    if (!(mg >= 999.5)) return m;
    const roundHalfUp = (x, digits) => { const f = 10 ** digits; return Math.round(x * f + 1e-9 * Math.max(1, Math.abs(x * f))) / f; };
    return `${roundHalfUp(mg / 1000, 2).toFixed(2).replace(/\.?0+$/, "")}${space}g`;
  });
}

function renderFormulaLine(line, data) {
  line = unitOfMissingMass(line, data);
  const stripped = String(line).trim();
  const special = stripped.match(/^\[\[([^[\]]+)\]\]([.;,]?)$/);
  if (special) {
    const key = special[1].trim();
    if (Object.prototype.hasOwnProperty.call(NMR_CONFIG, key) || key === "HRMS") {
      if (!data[key]) return null; // an empty section on a line of its own leaves no paragraph (not a lone ".")
      return makeParagraph({ alignment: AlignmentType.JUSTIFIED, children: [...dynamicRuns(key, data), ...(special[2] ? [makeRun(special[2])] : [])] });
    }
  }

  const tokens = dropEmptySections(line, data).split(/(\*\*.*?\*\*|(?<!\*)\*[^*\n]+?\*(?!\*)|\[\[[^[\]]+\]\])/);
  const runs = [];
  for (const token of tokens) {
    if (!token) continue;
    if (token.startsWith("**") && token.endsWith("**")) {
      runs.push(...styledContentRuns(token.slice(2, -2), data, { bold: true }));
    } else if (token.startsWith("*") && token.endsWith("*")) {
      runs.push(...styledContentRuns(token.slice(1, -1), data, { italics: true }));
    } else if (token.startsWith("[[") && token.endsWith("]]")) {
      runs.push(...dynamicRuns(token.slice(2, -2).trim(), data));
    } else {
      runs.push(makeRun(token));
    }
  }
  return makeParagraph({ alignment: AlignmentType.JUSTIFIED, children: runs });
}

function lettersToInt(value) {
  let result = 0;
  for (const char of String(value).toLocaleLowerCase()) {
    if (char >= "a" && char <= "z") result = result * 26 + char.charCodeAt(0) - 96;
  }
  return result;
}

function parseArticleNumber(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const [core, ...suffixParts] = text.split("-");
  const suffix = suffixParts.join("-").trim();
  const result = [];
  for (const part of core.split(".")) {
    const match = part.match(/^(\d+)([A-Za-z]*)$/);
    if (!match) return null;
    result.push(Number.parseInt(match[1], 10));
    if (match[2]) result.push(lettersToInt(match[2]));
  }
  if (suffix) result.push(lettersToInt(suffix));
  return result;
}

function compareNumberArrays(left, right) {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? -1) - (right[index] ?? -1);
    if (difference) return difference;
  }
  return 0;
}

function compareArticleData(left, right) {
  const leftParsed = parseArticleNumber(left.num_in_article);
  const rightParsed = parseArticleNumber(right.num_in_article);
  if (leftParsed && rightParsed) return compareNumberArrays(leftParsed, rightParsed);
  if (leftParsed) return -1;
  if (rightParsed) return 1;
  const leftId = Number.parseInt(left.id || "", 10);
  const rightId = Number.parseInt(right.id || "", 10);
  return (Number.isFinite(leftId) ? leftId : 1e9) - (Number.isFinite(rightId) ? rightId : 1e9);
}

function nextOutputPath(outputFolder) {
  let candidate = path.join(outputFolder, "NMR_Report.docx");
  let index = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(outputFolder, `NMR_Report_${index}.docx`);
    index += 1;
  }
  return candidate;
}

function imageType(imagePath) {
  const extension = path.extname(imagePath).slice(1).toLocaleLowerCase();
  if (extension === "jpeg") return "jpg";
  if (extension === "tif") return "tiff";
  return ["png", "jpg", "gif", "bmp", "tiff"].includes(extension) ? extension : null;
}

function readImageDimensions(buffer, type) {
  try {
    if (type === "png" && buffer.length >= 24) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (type === "gif" && buffer.length >= 10) {
      return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }
    if (type === "bmp" && buffer.length >= 26) {
      return { width: Math.abs(buffer.readInt32LE(18)), height: Math.abs(buffer.readInt32LE(22)) };
    }
    if (type === "tiff" && buffer.length >= 8) {
      const littleEndian = buffer.toString("ascii", 0, 2) === "II";
      const bigEndian = buffer.toString("ascii", 0, 2) === "MM";
      if (!littleEndian && !bigEndian) throw new Error("Invalid TIFF byte order");
      const read16 = offset => littleEndian ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
      const read32 = offset => littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
      if (read16(2) !== 42) throw new Error("Invalid TIFF header");
      const ifdOffset = read32(4);
      const count = read16(ifdOffset);
      let width = null;
      let height = null;
      for (let index = 0; index < count; index += 1) {
        const offset = ifdOffset + 2 + index * 12;
        const tag = read16(offset);
        if (tag !== 256 && tag !== 257) continue;
        const fieldType = read16(offset + 2);
        const itemCount = read32(offset + 4);
        if (itemCount !== 1) continue;
        const value = fieldType === 3 ? read16(offset + 8) : fieldType === 4 ? read32(offset + 8) : null;
        if (tag === 256) width = value;
        if (tag === 257) height = value;
      }
      if (width && height) return { width, height };
    }
    if (type === "jpg") {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buffer[offset + 1];
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
          return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
        }
        if (marker === 0xd8 || marker === 0xd9) {
          offset += 2;
        } else {
          offset += 2 + buffer.readUInt16BE(offset + 2);
        }
      }
    }
  } catch (_) {
    // Use a safe fallback size below.
  }
  return { width: 400, height: 300 };
}

function imageParagraph(imagePath, options = {}) {
  const type = imageType(imagePath);
  if (!type) throw new Error(`Unsupported image format: ${path.extname(imagePath) || "unknown"}`);
  const data = fs.readFileSync(imagePath);
  let dimensions = null;
  if (typeof options.getImageSize === "function") {
    try {
      dimensions = options.getImageSize(imagePath);
    } catch (_) {
      dimensions = null;
    }
  }
  if (!dimensions?.width || !dimensions?.height) dimensions = readImageDimensions(data, type);
  const width = 144;
  const height = Math.max(1, Math.round(width * dimensions.height / dimensions.width));
  return makeParagraph({
    children: [new ImageRun({ type, data, transformation: { width, height } })]
  });
}

async function createWordReport(dataList, outputFolder, imageResolver, textFormula, options = {}) {
  fs.mkdirSync(outputFolder, { recursive: true });
  const outputPath = nextOutputPath(outputFolder);
  const children = [];
  const missingImages = [];

  for (const data of dataList) {
    children.push(makeParagraph({
      children: [
        makeRun(data.Name || ""),
        makeRun(" ("),
        makeRun(data.num_in_article || "", { bold: true }),
        makeRun(")")
      ]
    }));

    if (data.pic) {
      const imagePath = imageResolver.resolve(data.pic);
      if (imagePath) {
        try {
          children.push(imageParagraph(imagePath, options));
        } catch (_) {
          missingImages.push(data.pic);
        }
      } else {
        missingImages.push(data.pic);
      }
    }

    for (const line of String(textFormula).split(/\r?\n/)) {
      const paragraph = line.trim() ? renderFormulaLine(line, data) : makeParagraph({});
      if (paragraph) children.push(paragraph);
    }
  }

  const document = new Document({
    styles: {
      default: {
        document: {
          run: { font: "Arial", size: 24 },
          paragraph: {
            spacing: { after: 200, line: 276, lineRule: "auto" }
          }
        }
      }
    },
    sections: [{
      properties: {
        page: {
          size: { width: 12240, height: 15840 },
          margin: {
            top: 1440,
            right: 1800,
            bottom: 1440,
            left: 1800,
            header: 720,
            footer: 720,
            gutter: 0
          }
        }
      },
      children
    }]
  });
  const buffer = await Packer.toBuffer(document);
  await fs.promises.writeFile(outputPath, buffer);
  return { outputPath, missingImages };
}

// options.notes: [{ path, target }] - the notes selected in Obsidian (path absolute, or null when
// Obsidian could not resolve the link: then the target is looked up by name in folderPath).
// options.reportTable: path of a note with a Markdown table of links (older way, still supported).
async function generateChemistryReport(options) {
  const reportTable = options.notes ? null : path.resolve(options.reportTable);
  const folderPath = path.resolve(options.folderPath);
  const outputFolder = path.resolve(options.outputFolder);
  const imageFolder = path.resolve(options.imageFolder);
  const vaultRoot = path.resolve(options.vaultRoot);
  const textFormula = String(options.textFormula || "").trim();

  if (reportTable && (!fs.existsSync(reportTable) || !fs.statSync(reportTable).isFile())) {
    throw new Error(`Report table not found: ${reportTable}`);
  }
  if (!fs.existsSync(folderPath) || !fs.statSync(folderPath).isDirectory()) {
    throw new Error(`Reaction notes folder not found: ${folderPath}`);
  }
  if (!fs.existsSync(imageFolder) || !fs.statSync(imageFolder).isDirectory()) {
    throw new Error(`Images folder not found: ${imageFolder}`);
  }
  if (!textFormula) throw new Error("Text formula is empty.");

  const selected = options.notes
    ? options.notes.map(note => ({ path: note.path ? path.resolve(note.path) : null, target: String(note.target || note.path || "") }))
    : getNoteTargetsFromReport(reportTable).map(target => ({ path: null, target }));
  if (!selected.length) throw new Error("No notes were selected for the report.");
  let resolver = null;
  const missingNotes = [...(options.missingNotes || [])];
  const skippedWithoutNum = [];
  const dataList = [];

  for (const { path: exact, target } of selected) {
    let notePath = exact && fs.existsSync(exact) ? exact : null;
    if (!notePath) {
      resolver = resolver || new NoteResolver(folderPath, vaultRoot);
      notePath = resolver.resolve(target);
    }
    if (!notePath) {
      missingNotes.push(target);
      continue;
    }
    const data = extractDataFromFile(notePath, options.defaults || {});
    if (String(data.num_in_article || "").trim()) dataList.push(data);
    else skippedWithoutNum.push(path.basename(notePath));
  }

  if (!dataList.length) throw new Error("No reportable notes with a non-empty num_in_article field were found.");
  dataList.sort(compareArticleData);

  const { outputPath, missingImages } = await createWordReport(
    dataList,
    outputFolder,
    new ImageResolver(imageFolder, vaultRoot),
    textFormula,
    options
  );

  // gaps and choices the reader of the report must know about
  const listOf = (pred) => dataList.filter(pred).map((d) => d["File name"].replace(/\.md$/, ""));
  const gaps = {};
  for (const key of ["mass", "calcmass", "scale", "procedure", "Mass_Ionization"]) {
    const notes = listOf((d) => d.__missing && d.__missing.has(key));
    if (notes.length) gaps[key === "Mass_Ionization" ? "ionization" : key] = notes;
  }
  const twice = dataList.filter((d) => d.__duplicates && d.__duplicates.length).map((d) => `${d["File name"].replace(/\.md$/, "")} (${d.__duplicates.join(", ")})`);
  if (twice.length) gaps.duplicate = twice;
  const fromDefaults = {};
  for (const d of dataList) for (const key of d.__fromDefault || []) (fromDefaults[key] = fromDefaults[key] || []).push(d["File name"].replace(/\.md$/, ""));

  return {
    output_path: outputPath,
    notes_reported: dataList.length,
    missing_values: gaps,
    calculated_mass: listOf((d) => d.__calculated && d.__calculated.used),
    from_defaults: fromDefaults,
    missing_notes: missingNotes,
    missing_images: [...new Set(missingImages)].sort(),
    skipped_without_num_in_article: skippedWithoutNum,
    nmr_headers: dataList.flatMap((d) => (d.__nmrHeaders || []).map((n) => `${d["File name"].replace(/\.md$/, "")}: ${n}`))
  };
}

module.exports = {
  generateChemistryReport,
  _test: {
    cleanWikilinkTarget,
    compareArticleData,
    extractDataFromFile,
    getNoteTargetsFromReport,
    heteronuclearFrequencies,
    protonFrequency,
    nmrHeaderOf,
    solventKey,
    formatMassMg,
    measuredMassMg,
    unitOfMissingMass,
    dropEmptySections,
    nmrRuns,
    formatNmrRuns,
    parseInlineFields,
    readImageDimensions,
    renderFormulaLine,
    resolvePlaceholder
  }
};
