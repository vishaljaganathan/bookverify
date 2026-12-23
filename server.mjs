import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const IS_VERCEL = Boolean(process.env.VERCEL);
const DATA_FILE = path.join(__dirname, 'n-server.chapters.json');
const CORRECTIONS_FILE = IS_VERCEL
  ? path.join(os.tmpdir(), 'bookverify-corrections.json')
  : path.join(__dirname, 'corrections.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const ENV_FILE = path.join(__dirname, '.env');
const PORT = Number(process.env.PORT || 3456);

// ---------------------------------------------------------------------------
// Load optional .env (without external dependencies)
// ---------------------------------------------------------------------------
function loadEnv() {
  if (!fs.existsSync(ENV_FILE)) return;
  try {
    const raw = fs.readFileSync(ENV_FILE, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
  } catch (err) {
    console.warn('Warning: failed to read .env:', err.message);
  }
}
loadEnv();

// ---------------------------------------------------------------------------
// Rich Content Segment Parser (#@# and #*#)
// ---------------------------------------------------------------------------
function parseSegments(rawValue) {
  if (!rawValue || typeof rawValue !== 'string') return [];
  const parts = rawValue.split('#@#');
  const segments = [];
  for (const part of parts) {
    if (!part) continue;
    const sepIdx = part.indexOf('#*#');
    if (sepIdx === -1) {
      const cleaned = part.trim();
      if (cleaned) segments.push({ type: 'txt', content: cleaned });
      continue;
    }
    const type = part.slice(0, sepIdx).trim();
    const content = part.slice(sepIdx + 3);
    if (type === 'table') {
      try {
        const parsed = JSON.parse(content);
        const headers = Array.isArray(parsed.th) ? parsed.th.map(h => parseSegments(String(h || ''))) : [];
        const rows = Array.isArray(parsed.tr)
          ? parsed.tr.map(row => (Array.isArray(row) ? row.map(cell => parseSegments(String(cell || ''))) : []))
          : [];
        segments.push({ type: 'table', headers, rows, raw: content });
      } catch {
        segments.push({ type: 'txt', content });
      }
    } else if (type === 'img') {
      const url = content.trim();
      if (url) segments.push({ type: 'img', content: url });
    } else if (type === 'eq') {
      const latex = content.trim();
      if (latex) segments.push({ type: 'eq', content: latex });
    } else {
      const txt = content.trim();
      if (txt) segments.push({ type: 'txt', content: txt });
    }
  }
  return segments;
}

function latexToPlain(latex) {
  return String(latex || '')
    .replace(/\\begin\{[^}]+\}|\\end\{[^}]+\}/g, ' ')
    .replace(/\\(?:mathrm|text|textbf|textit|mathbf|mathit|operatorname)\{([^}]*)\}/g, '$1')
    .replace(/\\frac\{([^}]*)\}\{([^}]*)\}/g, '$1/$2')
    .replace(/\\sqrt\{([^}]*)\}/g, 'sqrt $1')
    .replace(/\\(?:longrightarrow|rightarrow|to)/g, ' ')
    .replace(/\\(?:left|right|quad|qquad|hline)/g, ' ')
    .replace(/\\[a-zA-Z]+/g, ' ')
    .replace(/[{}&\\^_~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function segmentsToPlainText(segments) {
  const out = [];
  for (const seg of segments) {
    if (seg.type === 'txt') {
      out.push(seg.content);
    } else if (seg.type === 'eq') {
      out.push(latexToPlain(seg.content));
    } else if (seg.type === 'table') {
      if (seg.headers?.length) {
        out.push(seg.headers.map(h => segmentsToPlainText(h)).join(' '));
      }
      if (seg.rows?.length) {
        for (const r of seg.rows) {
          out.push(r.map(c => segmentsToPlainText(c)).join(' '));
        }
      }
    } else if (seg.type === 'img') {
      out.push('[image]');
    }
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Text Normalization, Tokenization, Similarity, Diff & Spelling Helpers
// ---------------------------------------------------------------------------
const STOP_WORDS = new Set([
  'the', 'is', 'in', 'of', 'to', 'and', 'a', 'an', 'for', 'on', 'with', 'as', 'by', 'at', 'from',
  'be', 'are', 'was', 'were', 'it', 'that', 'this', 'which', 'what', 'who', 'when', 'where',
  'or', 'not', 'but', 'if', 'into', 'than', 'then', 'has', 'have', 'had', 'do', 'does', 'did',
  'can', 'will', 'would', 'should', 'could', 'may', 'might', 'its', 'their', 'they', 'them',
  'one', 'two', 'given', 'below', 'following', 'select', 'correct', 'option', 'choose', 'answer',
  'statement', 'statements', 'question', 'image', 'column', 'match', 'list'
]);

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\[image\]/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeAll(str) {
  const norm = normalizeText(str);
  return norm ? norm.split(' ').filter(Boolean) : [];
}

function tokenizeIndex(str) {
  return tokenizeAll(str).filter(t => t.length >= 2 && !STOP_WORDS.has(t));
}

function tokenizeDisplayWords(str) {
  return String(str || '')
    .replace(/\[image\]/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

function cleanWordForCompare(w) {
  return String(w || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  if (Math.abs(m - n) > 4) return Math.abs(m - n);
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      // Damerau transposition check
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        curr[j] = Math.min(curr[j], prev[j - 2] + cost);
      }
    }
    const tmp = prev; prev = curr; curr = tmp;
  }
  return prev[n];
}

function tokenOverlapScore(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const dice = (2 * inter) / (setA.size + setB.size);
  const recallA = inter / setA.size;
  return 0.65 * dice + 0.35 * recallA;
}

function bigramScore(strA, strB) {
  const a = normalizeText(strA).replace(/\s+/g, '');
  const b = normalizeText(strB).replace(/\s+/g, '');
  if (a.length < 3 || b.length < 3) return a === b ? 1 : 0;
  const mapA = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    mapA.set(bg, (mapA.get(bg) || 0) + 1);
  }
  let inter = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const c = mapA.get(bg) || 0;
    if (c > 0) {
      inter++;
      mapA.set(bg, c - 1);
    }
  }
  return (2 * inter) / ((a.length - 1) + (b.length - 1));
}

function textSimilarity(strA, strB) {
  const nA = normalizeText(strA);
  const nB = normalizeText(strB);
  if (!nA && !nB) return 1;
  if (!nA || !nB) return 0;
  if (nA === nB) return 1;
  const tA = tokenizeAll(nA);
  const tB = tokenizeAll(nB);
  const tok = tokenOverlapScore(tA, tB);
  const bg = bigramScore(nA, nB);
  return 0.55 * tok + 0.45 * bg;
}

// Word-level diff (LCS for reasonable lengths, token-aware)
function computeWordDiff(bookText, jsonText) {
  const a = tokenizeDisplayWords(bookText);
  const b = tokenizeDisplayWords(jsonText);
  const ca = a.map(cleanWordForCompare);
  const cb = b.map(cleanWordForCompare);

  if (a.length === 0 && b.length === 0) {
    return { ops: [], hasDiff: false, spellingDiffs: [], wordingDiffCount: 0, exactNormalized: true };
  }

  if (ca.join(' ') === cb.join(' ')) {
    const hasPunct = a.join(' ') !== b.join(' ');
    return {
      ops: a.map(w => ({ type: 'equal', text: w })),
      hasDiff: false,
      hasPunctDiff: hasPunct,
      spellingDiffs: [],
      wordingDiffCount: 0,
      exactNormalized: true
    };
  }

  // Fallback for very long passages (>160 words) to avoid O(m*n) memory spikes
  const maxLen = 160;
  const ops = [];
  if (a.length <= maxLen && b.length <= maxLen) {
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (ca[i] === cb[j] && ca[i] !== '') {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (ca[i] === cb[j] && ca[i] !== '') {
        ops.push({ type: 'equal', text: b[j], book: a[i], json: b[j] });
        i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'book_only', text: a[i], clean: ca[i] });
        i++;
      } else {
        ops.push({ type: 'json_only', text: b[j], clean: cb[j] });
        j++;
      }
    }
    while (i < m) { ops.push({ type: 'book_only', text: a[i], clean: ca[i] }); i++; }
    while (j < n) { ops.push({ type: 'json_only', text: b[j], clean: cb[j] }); j++; }
  } else {
    const setB = new Set(cb.filter(Boolean));
    const setA = new Set(ca.filter(Boolean));
    for (let i = 0; i < a.length; i++) {
      ops.push({ type: setB.has(ca[i]) ? 'equal' : 'book_only', text: a[i], clean: ca[i] });
    }
    for (let j = 0; j < b.length; j++) {
      if (!setA.has(cb[j])) ops.push({ type: 'json_only', text: b[j], clean: cb[j] });
    }
  }

  // Merge adjacent book_only + json_only pairs to detect likely spelling/typo mismatches
  const merged = [];
  const spellingDiffs = [];
  let wordingDiffCount = 0;
  for (let k = 0; k < ops.length; k++) {
    const cur = ops[k];
    if (cur.type === 'book_only' && k + 1 < ops.length && ops[k + 1].type === 'json_only') {
      const nxt = ops[k + 1];
      const dist = (cur.clean && nxt.clean) ? levenshtein(cur.clean, nxt.clean) : 99;
      const maxWordLen = Math.max(cur.clean?.length || 0, nxt.clean?.length || 0);
      const isSpelling = maxWordLen >= 3 && dist > 0 && dist <= (maxWordLen >= 8 ? 3 : 2);
      merged.push({
        type: isSpelling ? 'typo_pair' : 'replace',
        book: cur.text,
        json: nxt.text,
        distance: dist
      });
      if (isSpelling) {
        spellingDiffs.push({ book: cur.text, json: nxt.text, distance: dist });
      }
      wordingDiffCount++;
      k++;
    } else if (cur.type === 'json_only' && k + 1 < ops.length && ops[k + 1].type === 'book_only') {
      const nxt = ops[k + 1];
      const dist = (cur.clean && nxt.clean) ? levenshtein(cur.clean, nxt.clean) : 99;
      const maxWordLen = Math.max(cur.clean?.length || 0, nxt.clean?.length || 0);
      const isSpelling = maxWordLen >= 3 && dist > 0 && dist <= (maxWordLen >= 8 ? 3 : 2);
      merged.push({
        type: isSpelling ? 'typo_pair' : 'replace',
        book: nxt.text,
        json: cur.text,
        distance: dist
      });
      if (isSpelling) {
        spellingDiffs.push({ book: nxt.text, json: cur.text, distance: dist });
      }
      wordingDiffCount++;
      k++;
    } else {
      merged.push(cur);
      if (cur.type !== 'equal') wordingDiffCount++;
    }
  }

  return {
    ops: merged,
    hasDiff: wordingDiffCount > 0,
    spellingDiffs,
    wordingDiffCount,
    exactNormalized: false
  };
}

// ---------------------------------------------------------------------------
// Load Dataset & Build In-Memory Inverted Index + Corpus Frequency Table
// ---------------------------------------------------------------------------
console.log('Loading n-server.chapters.json...');
const t0 = Date.now();
const rawChapters = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));

const chapters = [];
const questions = [];
const mcqIndex = new Map();
const tokenIndex = new Map();
const corpusWordFreq = new Map(); // Used to suggest likely typos inside JSON itself!

// Small list of common scientific/exam typos seen in Indian textbooks
const KNOWN_TYPOS = new Map([
  ['symniotic', 'symbiotic'],
  ['chain rose', 'china rose'],
  ['chian rose', 'china rose'],
  ['spleing', 'spelling'],
  ['fungi', null],
  ['bactria', 'bacteria'],
  ['bactera', 'bacteria'],
  ['mitocondria', 'mitochondria'],
  ['chlorophyl', 'chlorophyll'],
  ['photosyntesis', 'photosynthesis'],
  ['photosynthesys', 'photosynthesis'],
  ['chromosone', 'chromosome'],
  ['chromosomes', null],
  ['nucelus', 'nucleus'],
  ['nuclues', 'nucleus'],
  ['celulose', 'cellulose'],
  ['protiens', 'proteins'],
  ['protien', 'protein'],
  ['carbohydartes', 'carbohydrates'],
  ['vitamines', 'vitamins'],
  ['enzime', 'enzyme'],
  ['enzimes', 'enzymes'],
  ['equilibirium', 'equilibrium'],
  ['velcoity', 'velocity'],
  ['accleration', 'acceleration'],
  ['accelaration', 'acceleration'],
  ['potenital', 'potential'],
  ['eletron', 'electron'],
  ['protron', 'proton'],
  ['nuetron', 'neutron'],
  ['molecle', 'molecule'],
  ['atommic', 'atomic'],
  ['chemcial', 'chemical'],
  ['reaciton', 'reaction'],
  ['soluton', 'solution'],
  ['tempertaure', 'temperature'],
  ['presure', 'pressure'],
  ['frequncy', 'frequency'],
  ['wavelegth', 'wavelength'],
  ['ampere', null],
  ['respiration', null],
  ['organims', 'organisms'],
  ['organims', 'organisms'],
  ['statment', 'statement'],
  ['stament', 'statement'],
  ['asertion', 'assertion'],
  ['reasion', 'reason'],
  ['incorret', 'incorrect'],
  ['incorect', 'incorrect'],
  ['corect', 'correct'],
  ['optin', 'option'],
  ['opiton', 'option'],
  ['differnce', 'difference'],
  ['folowing', 'following'],
  ['follwing', 'following'],
  ['specie', 'species'],
  ['charater', 'character'],
  ['charcter', 'character'],
  ['enviroment', 'environment'],
  ['enviornment', 'environment'],
  ['phenomena', null],
  ['phenomenon', null],
  ['develpment', 'development'],
  ['structre', 'structure'],
  ['functon', 'function'],
  ['seperated', 'separated'],
  ['seperate', 'separate'],
  ['occured', 'occurred'],
  ['occuring', 'occurring'],
  ['recieve', 'receive'],
  ['definately', 'definitely'],
  ['neccessary', 'necessary'],
  ['explanaton', 'explanation'],
  ['identiy', 'identify'],
  ['idnetify', 'identify'],
  ['betwen', 'between'],
  ['becuase', 'because'],
  ['wich', 'which'],
  ['whcih', 'which'],
  ['thier', 'their'],
  ['teh', 'the'],
  ['formual', 'formula'],
  ['fomula', 'formula'],
  ['biolgical', 'biological'],
  ['taxanomy', 'taxonomy'],
  ['nomenclatue', 'nomenclature'],
  ['phylogentic', 'phylogenetic'],
  ['morpholgy', 'morphology'],
  ['anotomy', 'anatomy'],
  ['excertion', 'excretion'],
  ['cirulation', 'circulation'],
  ['reprodution', 'reproduction'],
  ['genetcs', 'genetics'],
  ['heredtiy', 'heredity'],
  ['evoltion', 'evolution'],
  ['immunty', 'immunity'],
  ['pathogan', 'pathogen'],
  ['hormon', 'hormone'],
  ['glands', null],
  ['tisse', 'tissue'],
  ['epiderms', 'epidermis'],
  ['symetry', 'symmetry'],
  ['coelm', 'coelom'],
  ['amphiba', 'amphibia'],
  ['mamalia', 'mammalia']
]);

function addToIndex(token, idx) {
  let list = tokenIndex.get(token);
  if (!list) {
    list = [];
    tokenIndex.set(token, list);
  }
  if (list[list.length - 1] !== idx) {
    list.push(idx);
  }
}

for (const ch of rawChapters) {
  const chMeta = {
    id: ch._id?.$oid || '',
    className: ch.className || '',
    subject: ch.subject || '',
    chapterNumber: ch.chapterNumber ?? null,
    topicName: ch.topicName || '',
    questionCount: Array.isArray(ch.questions) ? ch.questions.length : 0
  };
  chapters.push(chMeta);

  for (const q of (ch.questions || [])) {
    const qSegs = parseSegments(q.question?.value || '');
    const qPlain = segmentsToPlainText(qSegs);

    const options = {};
    const optionsPlain = {};
    const optHasImg = {};
    for (const k of ['1', '2', '3', '4']) {
      const segs = parseSegments(q[k]?.value || '');
      options[k] = segs;
      optionsPlain[k] = segmentsToPlainText(segs);
      optHasImg[k] = segs.some(s => s.type === 'img');
    }

    const expSegs = parseSegments(q.explanation?.value || '');
    const expPlain = segmentsToPlainText(expSegs);
    const noteSegs = parseSegments(q.note?.value || '');
    const notePlain = segmentsToPlainText(noteSegs);

    const countSegType = (segs, type) => {
      let total = 0;
      for (const s of (segs || [])) {
        if (s.type === type) total++;
        if (s.type === 'table') {
          for (const h of (s.headers || [])) total += countSegType(h, type);
          for (const r of (s.rows || [])) {
            for (const c of r) total += countSegType(c, type);
          }
        }
      }
      return total;
    };
    const allSegGroups = [qSegs, options['1'], options['2'], options['3'], options['4'], expSegs, noteSegs];
    const eqCount = allSegGroups.reduce((acc, sg) => acc + countSegType(sg, 'eq'), 0);
    const tableCount = allSegGroups.reduce((acc, sg) => acc + countSegType(sg, 'table'), 0);
    const imgCount = allSegGroups.reduce((acc, sg) => acc + countSegType(sg, 'img'), 0);

    const yearTags = [];
    if (Array.isArray(q.yearOfQues)) {
      for (const y of q.yearOfQues) {
        if (y?.paper?.length) yearTags.push(...y.paper);
        if (y?.year) yearTags.push(String(y.year));
      }
    }

    const rec = {
      idx: questions.length,
      chapterIdx: chapters.length - 1,
      id: q._id?.$oid || '',
      mcqId: q.mcqId || '',
      subject: q.subject || chMeta.subject,
      className: q.standard || chMeta.className,
      chapterNumber: q.chapterNumber ?? chMeta.chapterNumber,
      topicName: chMeta.topicName,
      questionNumber: q.questionNumber ?? null,
      edition: q.edition || '',
      level: q.level || '',
      answer: String(q.answer || '').trim(),
      approved: Boolean(q.approved),
      isArchived: Boolean(q.isArchived),
      isDelete: Boolean(q.isDelete),
      visibility: q.visibility !== false,
      yearTags: [...new Set(yearTags)],
      questionSegments: qSegs,
      questionPlain: qPlain,
      questionNorm: normalizeText(qPlain),
      hasQuestionImage: qSegs.some(s => s.type === 'img'),
      hasQuestionTable: qSegs.some(s => s.type === 'table'),
      hasQuestionEq: qSegs.some(s => s.type === 'eq'),
      eqCount,
      tableCount,
      imgCount,
      hasAnyEq: eqCount > 0,
      hasAnyTable: tableCount > 0,
      hasAnyImg: imgCount > 0,
      hasNote: noteSegs.length > 0,
      options,
      optionsPlain,
      optHasImg,
      explanationSegments: expSegs,
      explanationPlain: expPlain,
      noteSegments: noteSegs,
      notePlain,
      qTokens: tokenizeIndex(qPlain),
      allTokens: null,
      updatedAt: q.updatedAt?.$date || ''
    };

    const allText = `${qPlain} ${optionsPlain['1']} ${optionsPlain['2']} ${optionsPlain['3']} ${optionsPlain['4']}`;
    const allToks = [...new Set(tokenizeIndex(allText))];
    rec.allTokens = allToks;

    // Count corpus words for typo heuristic (only active approved non-deleted records give cleaner signal)
    if (!rec.isDelete) {
      for (const w of tokenizeAll(allText)) {
        if (w.length >= 4 && /^[a-z]+$/.test(w)) {
          corpusWordFreq.set(w, (corpusWordFreq.get(w) || 0) + 1);
        }
      }
    }

    questions.push(rec);

    if (rec.mcqId) {
      const key = rec.mcqId.toUpperCase();
      if (!mcqIndex.has(key)) mcqIndex.set(key, []);
      mcqIndex.get(key).push(rec.idx);
    }
    for (const t of allToks) {
      addToIndex(t, rec.idx);
    }
  }
}

// Build fast lookup buckets of frequent words by first letter + length for typo suggestions
const frequentWordsByBucket = new Map();
for (const [word, freq] of corpusWordFreq.entries()) {
  if (freq >= 15 && word.length >= 5) {
    const key = `${word[0]}:${word.length}`;
    if (!frequentWordsByBucket.has(key)) frequentWordsByBucket.set(key, []);
    frequentWordsByBucket.get(key).push([word, freq]);
  }
}

function findCorpusTypoSuggestions(text) {
  const issues = [];
  const seen = new Set();
  const lower = String(text || '').toLowerCase();

  // Check multi-word known typos (like "chain rose")
  for (const [bad, good] of KNOWN_TYPOS.entries()) {
    if (!good || !bad.includes(' ')) continue;
    const re = new RegExp(`\\b${bad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (re.test(lower) && !seen.has(bad)) {
      seen.add(bad);
      issues.push({ word: bad, suggestion: good, source: 'known-typo', confidence: 'high' });
    }
  }

  const words = String(text || '')
    .replace(/[^A-Za-z\s'-]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 4);

  for (const rawWord of words) {
    // Skip ALL-CAPS acronyms (DNA, ATP, NCERT, IUPAC) or hyphenated codes
    if (rawWord === rawWord.toUpperCase() && rawWord.length <= 6) continue;
    const w = rawWord.toLowerCase().replace(/^['-]+|['-]+$/g, '');
    if (w.length < 4 || !/^[a-z]+$/.test(w) || seen.has(w)) continue;
    if (STOP_WORDS.has(w)) continue;

    // 1. Known typo table
    const known = KNOWN_TYPOS.get(w);
    if (known) {
      seen.add(w);
      issues.push({ word: rawWord, suggestion: known, source: 'known-typo', confidence: 'high' });
      continue;
    }
    if (KNOWN_TYPOS.has(w) && known === null) continue;

    // 2. Rare-word-in-corpus check (freq <= 2) vs very frequent word at edit distance 1!
    const freq = corpusWordFreq.get(w) || 0;
    if (freq <= 2 && w.length >= 6) {
      let best = null;
      let bestFreq = 0;
      for (const lenDelta of [-1, 0, 1]) {
        const bucket = frequentWordsByBucket.get(`${w[0]}:${w.length + lenDelta}`);
        if (!bucket) continue;
        for (const [cand, cFreq] of bucket) {
          if (cand === w) continue;
          const d = levenshtein(w, cand);
          if (d === 1 && cFreq > bestFreq && cFreq >= 20) {
            best = cand;
            bestFreq = cFreq;
          }
        }
      }
      if (best) {
        seen.add(w);
        issues.push({ word: rawWord, suggestion: best, source: 'corpus-anomaly', confidence: 'medium', freq });
        continue;
      }
    }

    // 3. Triple repeated letters (like "celll")
    if (/(.)\1\1/.test(w)) {
      seen.add(w);
      issues.push({ word: rawWord, suggestion: w.replace(/(.)\1\1+/g, '$1$1'), source: 'repeated-char', confidence: 'high' });
    }
  }
  return issues;
}

const subjects = [...new Set(chapters.map(c => c.subject).filter(Boolean))].sort();

// Precompute subject & topic statistics for the Collection Visualizer
const topicStatsByChapterIdx = chapters.map(() => ({
  total: 0,
  active: 0,
  archived: 0,
  deleted: 0,
  approved: 0,
  withEq: 0,
  withTable: 0,
  withImg: 0,
  withNote: 0,
  totalEqSegs: 0,
  totalTableSegs: 0,
  totalImgSegs: 0,
  answerDist: { '1': 0, '2': 0, '3': 0, '4': 0 }
}));

for (const rec of questions) {
  const st = topicStatsByChapterIdx[rec.chapterIdx];
  if (!st) continue;
  st.total++;
  if (rec.isDelete) st.deleted++;
  else if (rec.isArchived) st.archived++;
  else st.active++;
  if (rec.approved) st.approved++;
  if (rec.hasAnyEq) st.withEq++;
  if (rec.hasAnyTable) st.withTable++;
  if (rec.hasAnyImg) st.withImg++;
  if (rec.hasNote) st.withNote++;
  st.totalEqSegs += rec.eqCount;
  st.totalTableSegs += rec.tableCount;
  st.totalImgSegs += rec.imgCount;
  if (st.answerDist[rec.answer] !== undefined) st.answerDist[rec.answer]++;
}

chapters.forEach((ch, i) => {
  ch.stats = topicStatsByChapterIdx[i];
});

function buildOverviewPayload() {
  const totals = {
    subjectsCount: subjects.length,
    topicsCount: chapters.length,
    questionsCount: questions.length,
    active: 0,
    archived: 0,
    deleted: 0,
    withEq: 0,
    withTable: 0,
    withImg: 0,
    withNote: 0,
    totalEqSegs: 0,
    totalTableSegs: 0,
    totalImgSegs: 0,
    answerDist: { '1': 0, '2': 0, '3': 0, '4': 0 }
  };

  const subjectMap = new Map();
  for (const s of subjects) {
    subjectMap.set(s, {
      subject: s,
      topicsCount: 0,
      total: 0,
      active: 0,
      archived: 0,
      deleted: 0,
      withEq: 0,
      withTable: 0,
      withImg: 0,
      withNote: 0,
      totalEqSegs: 0,
      totalTableSegs: 0,
      totalImgSegs: 0,
      classes: [],
      topics: []
    });
  }

  for (const ch of chapters) {
    const st = ch.stats;
    const sub = subjectMap.get(ch.subject);
    if (sub) {
      sub.topicsCount++;
      sub.total += st.total;
      sub.active += st.active;
      sub.archived += st.archived;
      sub.deleted += st.deleted;
      sub.withEq += st.withEq;
      sub.withTable += st.withTable;
      sub.withImg += st.withImg;
      sub.withNote += st.withNote;
      sub.totalEqSegs += st.totalEqSegs;
      sub.totalTableSegs += st.totalTableSegs;
      sub.totalImgSegs += st.totalImgSegs;
      if (ch.className && !sub.classes.includes(ch.className)) sub.classes.push(ch.className);
      sub.topics.push({
        id: ch.id,
        subject: ch.subject,
        className: ch.className,
        chapterNumber: ch.chapterNumber,
        topicName: ch.topicName,
        stats: st
      });
    }
    totals.active += st.active;
    totals.archived += st.archived;
    totals.deleted += st.deleted;
    totals.withEq += st.withEq;
    totals.withTable += st.withTable;
    totals.withImg += st.withImg;
    totals.withNote += st.withNote;
    totals.totalEqSegs += st.totalEqSegs;
    totals.totalTableSegs += st.totalTableSegs;
    totals.totalImgSegs += st.totalImgSegs;
    for (const k of ['1', '2', '3', '4']) totals.answerDist[k] += st.answerDist[k];
  }

  const bySubject = [...subjectMap.values()].map(sub => {
    sub.classes.sort();
    sub.topics.sort((a, b) => a.className.localeCompare(b.className) || (a.chapterNumber - b.chapterNumber));
    return sub;
  });

  return { totals, subjects: bySubject };
}

console.log(`Indexed ${questions.length} questions across ${chapters.length} chapters in ${Date.now() - t0}ms`);

// Serialize a question record cleanly for API responses
function serializeQuestion(rec, includeExplanation = true) {
  return {
    id: rec.id,
    mcqId: rec.mcqId,
    subject: rec.subject,
    className: rec.className,
    chapterNumber: rec.chapterNumber,
    topicName: rec.topicName,
    questionNumber: rec.questionNumber,
    edition: rec.edition,
    level: rec.level,
    answer: rec.answer,
    approved: rec.approved,
    isArchived: rec.isArchived,
    isDelete: rec.isDelete,
    visibility: rec.visibility,
    yearTags: rec.yearTags,
    questionSegments: rec.questionSegments,
    questionPlain: rec.questionPlain,
    hasQuestionImage: rec.hasQuestionImage,
    hasQuestionTable: rec.hasQuestionTable,
    hasQuestionEq: rec.hasQuestionEq,
    eqCount: rec.eqCount,
    tableCount: rec.tableCount,
    imgCount: rec.imgCount,
    hasAnyEq: rec.hasAnyEq,
    hasAnyTable: rec.hasAnyTable,
    hasAnyImg: rec.hasAnyImg,
    hasNote: rec.hasNote,
    options: rec.options,
    optionsPlain: rec.optionsPlain,
    optHasImg: rec.optHasImg,
    explanationSegments: includeExplanation ? rec.explanationSegments : undefined,
    explanationPlain: includeExplanation ? rec.explanationPlain : undefined,
    noteSegments: includeExplanation ? rec.noteSegments : undefined,
    notePlain: includeExplanation ? rec.notePlain : undefined,
    updatedAt: rec.updatedAt
  };
}

// ---------------------------------------------------------------------------
// Optimal Option Alignment (4! = 24 permutations -> finds exact best mapping)
// ---------------------------------------------------------------------------
const PERMS_4 = (() => {
  const res = [];
  const arr = [1, 2, 3, 4];
  function permute(a, l) {
    if (l === a.length) { res.push([...a]); return; }
    for (let i = l; i < a.length; i++) {
      [a[l], a[i]] = [a[i], a[l]];
      permute(a, l + 1);
      [a[l], a[i]] = [a[i], a[l]];
    }
  }
  permute(arr, 0);
  return res;
})();

function alignOptions(bookOptions, jsonOptionsPlain) {
  const hasAnyBookOpt = ['1', '2', '3', '4'].some(k => String(bookOptions?.[k] || '').trim().length > 0);
  if (!hasAnyBookOpt) {
    return { mapping: { 1: '1', 2: '2', 3: '3', 4: '4' }, isReordered: false, avgSim: 0, perOption: {} };
  }

  // Pairwise similarity matrix sim[bookKey][jsonKey]
  const sim = {};
  for (let b = 1; b <= 4; b++) {
    sim[b] = {};
    const bTxt = String(bookOptions?.[String(b)] || '').trim();
    for (let j = 1; j <= 4; j++) {
      const jTxt = String(jsonOptionsPlain?.[String(j)] || '').trim();
      sim[b][j] = bTxt && jTxt ? textSimilarity(bTxt, jTxt) : 0;
    }
  }

  // Score identity mapping first
  const idScore = sim[1][1] + sim[2][2] + sim[3][3] + sim[4][4];
  let bestPerm = [1, 2, 3, 4];
  let bestScore = idScore;
  for (const p of PERMS_4) {
    const sc = sim[1][p[0]] + sim[2][p[1]] + sim[3][p[2]] + sim[4][p[3]];
    // Small tie-breaker bonus for keeping identity order!
    if (sc > bestScore + 0.08) {
      bestScore = sc;
      bestPerm = p;
    }
  }

  const filledCount = ['1', '2', '3', '4'].filter(k => String(bookOptions?.[k] || '').trim().length > 0).length || 1;
  const mapping = {
    1: String(bestPerm[0]),
    2: String(bestPerm[1]),
    3: String(bestPerm[2]),
    4: String(bestPerm[3])
  };
  const isReordered = [1, 2, 3, 4].some(i => bestPerm[i - 1] !== i && String(bookOptions?.[String(i)] || '').trim().length > 0);
  const perOption = {};
  for (let b = 1; b <= 4; b++) {
    const jk = mapping[b];
    const bTxt = String(bookOptions?.[String(b)] || '').trim();
    const jTxt = String(jsonOptionsPlain?.[jk] || '').trim();
    const s = sim[b][Number(jk)];
    const diff = bTxt ? computeWordDiff(bTxt, jTxt) : null;
    perOption[String(b)] = {
      bookKey: String(b),
      jsonKey: jk,
      reordered: jk !== String(b) && Boolean(bTxt),
      bookText: bTxt,
      jsonText: jTxt,
      similarity: Number(s.toFixed(3)),
      diff
    };
  }
  return {
    mapping,
    isReordered,
    avgSim: bestScore / filledCount,
    perOption
  };
}

// ---------------------------------------------------------------------------
// Matching Algorithm
// ---------------------------------------------------------------------------
function matchSingleItem(item, filters = {}) {
  const { subject = '', chapterNumber = '', includeArchived = true, includeDeleted = false } = filters;
  const qText = String(item.questionText || item.rawText || '').trim();
  const bookOpts = item.options || {};
  const detectedAnswer = normalizeAnswerKey(item.detectedAnswer);
  const bookQNum = item.questionNumber ? Number(item.questionNumber) : null;

  // Detect any explicit mcqId inside the text (e.g., B000007, P001234, C000456, Z000789)
  const mcqMatch = (item.mcqId || `${qText} ${item.rawText || ''}`).match(/\b([BCPZ]\d{5,7})\b/i);
  const explicitMcqId = mcqMatch ? mcqMatch[1].toUpperCase() : null;

  const optsCombined = ['1', '2', '3', '4'].map(k => bookOpts[k] || '').join(' ');
  const queryTokens = [...new Set(tokenizeIndex(`${qText} ${optsCombined}`))];

  const candidateScores = new Map();

  if (explicitMcqId && mcqIndex.has(explicitMcqId)) {
    for (const idx of mcqIndex.get(explicitMcqId)) {
      candidateScores.set(idx, 100);
    }
  }

  for (const tok of queryTokens) {
    const posting = tokenIndex.get(tok);
    if (!posting) continue;
    // Rare tokens carry much higher IDF weight!
    const idf = Math.log(1 + questions.length / (1 + posting.length));
    // Skip super-noisy tokens that appear in > 35% of questions if we already have other tokens
    if (posting.length > questions.length * 0.35 && queryTokens.length > 4) continue;
    for (const idx of posting) {
      candidateScores.set(idx, (candidateScores.get(idx) || 0) + idf);
    }
  }

  // Filter & take top 60 candidates by IDF score
  const rankedPool = [];
  for (const [idx, rawScore] of candidateScores.entries()) {
    const rec = questions[idx];
    if (!includeDeleted && rec.isDelete) continue;
    if (!includeArchived && rec.isArchived) continue;
    if (subject && rec.subject.toLowerCase() !== subject.toLowerCase()) continue;
    if (chapterNumber !== '' && chapterNumber !== null && chapterNumber !== undefined) {
      if (Number(rec.chapterNumber) !== Number(chapterNumber)) continue;
    }
    rankedPool.push({ rec, rawScore });
  }
  rankedPool.sort((a, b) => b.rawScore - a.rawScore);
  const topPool = rankedPool.slice(0, 60);

  // Also fallback: if chapterNumber + bookQNum match and pool was small, inject it
  if (chapterNumber !== '' && bookQNum) {
    for (const rec of questions) {
      if (!includeDeleted && rec.isDelete) continue;
      if (!includeArchived && rec.isArchived) continue;
      if (subject && rec.subject.toLowerCase() !== subject.toLowerCase()) continue;
      if (Number(rec.chapterNumber) === Number(chapterNumber) && Number(rec.questionNumber) === bookQNum) {
        if (!topPool.some(x => x.rec.idx === rec.idx)) {
          topPool.push({ rec, rawScore: 1 });
        }
      }
    }
  }

  // Fine-grained reranking
  const qNorm = normalizeText(qText);
  const scored = topPool.map(({ rec }) => {
    const exactMcq = explicitMcqId && rec.mcqId.toUpperCase() === explicitMcqId;
    const qSim = qText ? textSimilarity(qText, rec.questionPlain) : 0;
    const optAlign = alignOptions(bookOpts, rec.optionsPlain);
    const hasOpts = ['1', '2', '3', '4'].some(k => String(bookOpts[k] || '').trim().length > 0);

    let score = hasOpts ? (0.68 * qSim + 0.32 * optAlign.avgSim) : qSim;
    // Exact substring boost (great for short questions or OCR with extra header noise)
    if (qNorm.length >= 16 && (rec.questionNorm.includes(qNorm) || qNorm.includes(rec.questionNorm))) {
      score = Math.min(1, score + 0.12);
    }
    // Slight bonus if exact questionNumber matches when scoped to a chapter
    if (chapterNumber !== '' && bookQNum && Number(rec.questionNumber) === bookQNum) {
      score = Math.min(1, score + 0.08);
    }
    // Active/non-archived preference tie-breaker
    if (rec.approved && !rec.isArchived && !rec.isDelete) {
      score = Math.min(1, score + 0.005);
    }
    if (exactMcq) score = 1;

    return { rec, score, qSim, optAlign, exactMcq };
  });

  scored.sort((a, b) => b.score - a.score);
  const topCandidates = scored.slice(0, 5);

  // Use explicit override candidate if user clicked "Swap Candidate"
  let chosen = null;
  if (item.forceMcqId) {
    const forceList = mcqIndex.get(String(item.forceMcqId).toUpperCase()) || [];
    const found = forceList.map(i => questions[i]).find(r => !r.isDelete || includeDeleted);
    if (found) {
      const qSim = qText ? textSimilarity(qText, found.questionPlain) : 0;
      const optAlign = alignOptions(bookOpts, found.optionsPlain);
      chosen = { rec: found, score: 0.68 * qSim + 0.32 * optAlign.avgSim, qSim, optAlign, exactMcq: true };
    }
  }
  if (!chosen && topCandidates.length > 0 && topCandidates[0].score >= 0.28) {
    chosen = topCandidates[0];
  }

  // Build detailed comparison report for the chosen match
  let comparison = null;
  let status = 'not_found';
  const issueTags = [];

  if (chosen) {
    const { rec, score, qSim, optAlign } = chosen;
    const questionDiff = computeWordDiff(qText, rec.questionPlain);

    // Answer check: compare book's detected answer to JSON answer accounting for option order!
    let answerCheck = {
      status: 'unknown', // 'match' | 'match_reordered' | 'mismatch' | 'unknown'
      bookAnswer: detectedAnswer || null,
      bookAnswerMappedToJson: null,
      jsonAnswer: rec.answer || null,
      note: 'No printed answer detected in the uploaded image. Select the book answer to verify.'
    };

    if (detectedAnswer && ['1', '2', '3', '4'].includes(detectedAnswer)) {
      const mappedJsonKey = optAlign.mapping[Number(detectedAnswer)];
      answerCheck.bookAnswerMappedToJson = mappedJsonKey;
      if (detectedAnswer === rec.answer && (!optAlign.isReordered || mappedJsonKey === rec.answer)) {
        answerCheck.status = 'match';
        answerCheck.note = `Matches JSON option ${rec.answer} (${numToLetter(rec.answer)}).`;
      } else if (mappedJsonKey === rec.answer) {
        answerCheck.status = 'match_reordered';
        answerCheck.note = `Same correct answer text, but option position shifted! Book option ${numToLetter(detectedAnswer)} (${detectedAnswer}) corresponds to JSON option ${numToLetter(rec.answer)} (${rec.answer}).`;
        issueTags.push('Reordered Options');
      } else {
        answerCheck.status = 'mismatch';
        answerCheck.note = `Answer mismatch! Book marks ${numToLetter(detectedAnswer)} (${detectedAnswer}), JSON has ${numToLetter(rec.answer)} (${rec.answer}).`;
        issueTags.push('Wrong Answer');
      }
    }

    // Option differences
    const optDiffs = Object.values(optAlign.perOption).filter(o => o.bookText && o.diff && o.diff.hasDiff);
    const optSpellingDiffs = [];
    for (const o of optDiffs) {
      for (const sd of (o.diff.spellingDiffs || [])) {
        optSpellingDiffs.push({ location: `Option ${numToLetter(o.bookKey)} ↔ JSON ${o.jsonKey}`, ...sd });
      }
    }
    const qSpellingDiffs = (questionDiff.spellingDiffs || []).map(sd => ({ location: 'Question', ...sd }));
    const allSpellingDiffs = [...qSpellingDiffs, ...optSpellingDiffs];

    // Heuristic spellcheck on BOTH JSON and Book texts
    const jsonTypoAlerts = [];
    for (const t of findCorpusTypoSuggestions(rec.questionPlain)) {
      jsonTypoAlerts.push({ location: 'JSON Question', ...t });
    }
    for (const k of ['1', '2', '3', '4']) {
      for (const t of findCorpusTypoSuggestions(rec.optionsPlain[k])) {
        jsonTypoAlerts.push({ location: `JSON Option ${k}`, ...t });
      }
    }

    const bookTypoAlerts = [];
    for (const t of findCorpusTypoSuggestions(qText)) {
      bookTypoAlerts.push({ location: 'Book Question', ...t });
    }
    for (const k of ['1', '2', '3', '4']) {
      if (!bookOpts[k]) continue;
      for (const t of findCorpusTypoSuggestions(bookOpts[k])) {
        bookTypoAlerts.push({ location: `Book Option ${numToLetter(k)}`, ...t });
      }
    }

    if (allSpellingDiffs.length > 0 || jsonTypoAlerts.length > 0 || bookTypoAlerts.length > 0) {
      issueTags.push('Spelling / Typo');
    }
    if (optDiffs.length > 0 && optDiffs.some(o => o.similarity < 0.78)) {
      issueTags.push('Option Mismatch');
    }
    if (optAlign.isReordered && !issueTags.includes('Reordered Options')) {
      issueTags.push('Reordered Options');
    }
    if (questionDiff.hasDiff && qSim < 0.92 && !issueTags.includes('Wording Diff')) {
      issueTags.push('Wording Diff');
    }
    if (rec.isArchived) issueTags.push('Archived in JSON');
    if (rec.isDelete) issueTags.push('Deleted in JSON');

    // Determine overall status
    const hasCritical =
      answerCheck.status === 'mismatch' ||
      optDiffs.some(o => o.similarity < 0.78) ||
      qSim < 0.85 ||
      allSpellingDiffs.length > 0 ||
      jsonTypoAlerts.length > 0;

    const hasWarning =
      optAlign.isReordered ||
      questionDiff.hasDiff ||
      optDiffs.length > 0 ||
      bookTypoAlerts.length > 0 ||
      rec.isArchived ||
      rec.isDelete;

    if (hasCritical) status = 'mismatch';
    else if (hasWarning) status = 'review';
    else status = 'exact';

    comparison = {
      confidence: Math.round(score * 100),
      questionSimilarity: Math.round(qSim * 100),
      optionsSimilarity: Math.round(optAlign.avgSim * 100),
      questionDiff,
      optionsAlignment: optAlign,
      answerCheck,
      spellingDiffs: allSpellingDiffs,
      jsonTypoAlerts,
      bookTypoAlerts,
      issueTags: [...new Set(issueTags)]
    };
  }

  return {
    itemId: item.id || crypto.randomUUID(),
    input: {
      questionNumber: item.questionNumber || '',
      questionText: qText,
      options: {
        '1': String(bookOpts['1'] || '').trim(),
        '2': String(bookOpts['2'] || '').trim(),
        '3': String(bookOpts['3'] || '').trim(),
        '4': String(bookOpts['4'] || '').trim()
      },
      detectedAnswer: detectedAnswer || '',
      rawText: item.rawText || '',
      sourceLabel: item.sourceLabel || '',
      pageIndex: item.pageIndex ?? null
    },
    status,
    match: chosen ? serializeQuestion(chosen.rec, true) : null,
    comparison,
    candidates: topCandidates.map(c => ({
      mcqId: c.rec.mcqId,
      subject: c.rec.subject,
      className: c.rec.className,
      chapterNumber: c.rec.chapterNumber,
      topicName: c.rec.topicName,
      questionNumber: c.rec.questionNumber,
      answer: c.rec.answer,
      isArchived: c.rec.isArchived,
      isDelete: c.rec.isDelete,
      confidence: Math.round(c.score * 100),
      preview: c.rec.questionPlain.slice(0, 140)
    }))
  };
}

function numToLetter(n) {
  const map = { '1': 'A', '2': 'B', '3': 'C', '4': 'D' };
  return map[String(n)] || String(n || '');
}

function normalizeAnswerKey(val) {
  if (val === null || val === undefined) return '';
  const s = String(val).trim().toLowerCase().replace(/[().:\[\]\s]/g, '');
  if (['1', 'a', 'i'].includes(s)) return '1';
  if (['2', 'b', 'ii'].includes(s)) return '2';
  if (['3', 'c', 'iii'].includes(s)) return '3';
  if (['4', 'd', 'iv'].includes(s)) return '4';
  return '';
}

// ---------------------------------------------------------------------------
// Robust Raw OCR / Textbook MCQ Parser
// ---------------------------------------------------------------------------
function parseRawTextToQuestions(rawText, sourceLabel = '', pageIndex = null) {
  if (!rawText || !rawText.trim()) return [];
  const text = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[•·●]/g, ' ');

  // Extract trailing Answer Key block if present (e.g. "Answer Key: 1.(b) 2.(c) 3.(a)")
  const answerKeyMap = new Map();
  let bodyText = text;
  const keySectionMatch = text.match(/\n\s*(?:answer\s*key|answers?\s*:|hints?\s*&\s*solutions?)\s*[:\-]?\s*\n?([\s\S]+)$/i);
  if (keySectionMatch && keySectionMatch[1].length < 1500) {
    const keyBlock = keySectionMatch[1];
    const pairRegex = /(?:^|[\s,;])(\d{1,3})\s*[.\-):]?\s*\(?([a-dA-D1-4])\)?(?=\s|$|[,;])/g;
    let m;
    let hits = 0;
    while ((m = pairRegex.exec(keyBlock)) !== null) {
      answerKeyMap.set(m[1], normalizeAnswerKey(m[2]));
      hits++;
    }
    if (hits >= 2) {
      bodyText = text.slice(0, keySectionMatch.index);
    }
  }

  // Split into question blocks using common numbering patterns: "1.", "Q1.", "Q. 1", "1)", "(1)"
  const lines = bodyText.split('\n');
  const blocks = [];
  let current = null;

  const qStartRegex = /^\s*(?:Q\.?\s*)?(\d{1,3})\s*[.)]\s+(.+)/i;
  const qStartAltRegex = /^\s*Q\.?\s*(\d{1,3})\s*[:\-]\s*(.+)/i;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // Don't mistake an option line like "1) foo" or "(1) foo" inside an existing question for a new question!
    const looksLikeOption1to4 = /^\s*\(?([1-4])\)?\s*[.)]?\s+/.test(line);
    const m = line.match(qStartRegex) || line.match(qStartAltRegex);

    if (m) {
      const num = Number(m[1]);
      const isContinuationOpt =
        current &&
        looksLikeOption1to4 &&
        num >= 1 &&
        num <= 4 &&
        !current.hasQuestionStartConflict &&
        current.lines.length > 0 &&
        (num === current.expectedOptNum);

      if (!isContinuationOpt) {
        // Check if we're starting a fresh question or resetting numbering
        const startsNew =
          !current ||
          num > 4 ||
          current.hasOptions ||
          (current.num && num === current.num + 1);

        if (startsNew) {
          if (current) blocks.push(current);
          current = {
            num,
            questionNumber: String(num),
            lines: [m[2].trim()],
            hasOptions: false,
            expectedOptNum: 1
          };
          continue;
        }
      }
      if (isContinuationOpt) {
        current.expectedOptNum = num + 1;
        current.hasOptions = true;
      }
    }

    if (!current) {
      current = { num: null, questionNumber: '', lines: [line], hasOptions: false, expectedOptNum: 1 };
    } else {
      current.lines.push(line);
      if (/^\s*\(?[a-dA-D]\)?[.)]\s+/.test(line)) current.hasOptions = true;
    }
  }
  if (current) blocks.push(current);

  // If no numbered questions were found, treat the whole blob as 1 question
  const results = [];
  for (const blk of blocks) {
    const joined = blk.lines.join('\n').trim();
    if (!joined || joined.length < 6) continue;

    // Extract inline answer if present: "Ans: (b)" / "Answer: 2" / "Correct option: C"
    let detectedAnswer = '';
    let working = joined;
    const ansInline = working.match(/(?:\n|\s)(?:ans(?:wer)?|correct\s*(?:opt(?:ion)?|ans(?:wer)?))\s*[:.\-]\s*\(?([a-dA-D1-4])\)?(?:\s|$|\.)/i);
    if (ansInline) {
      detectedAnswer = normalizeAnswerKey(ansInline[1]);
      working = working.slice(0, ansInline.index).trim();
    } else if (blk.questionNumber && answerKeyMap.has(blk.questionNumber)) {
      detectedAnswer = answerKeyMap.get(blk.questionNumber);
    }

    // Parse options (supports (a)/(b)/(c)/(d), A./B./C./D., (1)/(2)/(3)/(4), 1)/2)/3)/4))
    const parsed = splitQuestionAndOptions(working);
    if (!parsed.questionText && !Object.values(parsed.options).some(Boolean)) continue;

    results.push({
      id: crypto.randomUUID(),
      questionNumber: blk.questionNumber,
      questionText: parsed.questionText,
      options: parsed.options,
      detectedAnswer,
      rawText: joined,
      sourceLabel,
      pageIndex
    });
  }

  return results;
}

function splitQuestionAndOptions(blockText) {
  const flat = blockText.replace(/\n+/g, '\n');

  // Pattern set 1: letter options (a)/(A)/a./A.
  const letterPatterns = [
    /(?:^|[\n\s])\(([a-dA-D])\)\s+/g,
    /(?:^|\n)\s*([a-dA-D])[.)]\s+/g,
    /(?:^|\s{2,})([a-dA-D])[.)]\s+/g
  ];

  for (const rx of letterPatterns) {
    const res = extractByOptionRegex(flat, rx, ch => ({ a: '1', b: '2', c: '3', d: '4' }[ch.toLowerCase()]));
    if (res) return res;
  }

  // Pattern set 2: numeric options (1)/(2)/(3)/(4) or 1)/2)/3)/4)
  const numPatterns = [
    /(?:^|[\n\s])\(([1-4])\)\s+/g,
    /(?:^|\n)\s*([1-4])[.)]\s+/g
  ];
  for (const rx of numPatterns) {
    const res = extractByOptionRegex(flat, rx, ch => ch);
    if (res) return res;
  }

  return {
    questionText: flat.replace(/\s+/g, ' ').trim(),
    options: { '1': '', '2': '', '3': '', '4': '' }
  };
}

function extractByOptionRegex(text, regex, mapFn) {
  const matches = [];
  let m;
  while ((m = regex.exec(text)) !== null) {
    const key = mapFn(m[1]);
    if (!key) continue;
    matches.push({ key, start: m.index, contentStart: m.index + m[0].length });
  }
  if (matches.length < 2) return null;

  // Find last ascending subsequence containing 1 -> 2 -> (3) -> (4)
  const pos1 = matches.map((x, i) => (x.key === '1' ? i : -1)).filter(i => i >= 0);
  if (!pos1.length) return null;

  for (let p = pos1.length - 1; p >= 0; p--) {
    const seq = [matches[pos1[p]]];
    let expect = 2;
    for (let j = pos1[p] + 1; j < matches.length && expect <= 4; j++) {
      if (Number(matches[j].key) === expect) {
        seq.push(matches[j]);
        expect++;
      }
    }
    if (seq.length >= 2) {
      const qText = text.slice(0, seq[0].start).replace(/\s+/g, ' ').trim();
      const options = { '1': '', '2': '', '3': '', '4': '' };
      for (let i = 0; i < seq.length; i++) {
        const end = i + 1 < seq.length ? seq[i + 1].start : text.length;
        options[seq[i].key] = text.slice(seq[i].contentStart, end).replace(/\s+/g, ' ').trim();
      }
      if (qText.length >= 4) {
        return { questionText: qText, options };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Corrections Store (persists to corrections.json, never edits source JSON!)
// ---------------------------------------------------------------------------
function loadCorrections() {
  if (!fs.existsSync(CORRECTIONS_FILE)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(CORRECTIONS_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveCorrections(list) {
  fs.writeFileSync(CORRECTIONS_FILE, JSON.stringify(list, null, 2), 'utf8');
}

function exactSegmentSignature(segs) {
  if (!Array.isArray(segs) || !segs.length) return '';
  return segs.map(s => {
    if (s.type === 'txt') return `txt:${String(s.content || '').replace(/\s+/g, ' ').trim()}`;
    if (s.type === 'eq') return `eq:${String(s.content || '').replace(/\s+/g, ' ').trim()}`;
    if (s.type === 'img') return `img:${String(s.content || '').trim()}`;
    if (s.type === 'table') return `tbl:${String(s.raw || '').replace(/\s+/g, '').trim()}`;
    return String(s.content || '').trim();
  }).filter(Boolean).join('|');
}

function runFullCollectionAudit({ subjectFilter = '', includeArchived = true } = {}) {
  const issues = [];
  const counts = {
    totalScanned: 0,
    expAnswerConflict: 0,
    expOptionMismatch: 0,
    expUnrelated: 0,
    missingExplanation: 0,
    duplicateOptions: 0,
    spellingTypo: 0,
    latexIssue: 0,
    imageUrlIssue: 0,
    duplicateMcqId: 0,
    invalidAnswer: 0
  };

  // Precompute duplicate mcqId map
  const mcqMap = new Map();
  for (const r of questions) {
    if (!mcqMap.has(r.mcqId)) mcqMap.set(r.mcqId, []);
    mcqMap.get(r.mcqId).push(r);
  }
  const reportedDupMcq = new Set();

  // Build strict rare-word corpus buckets (freq >= 40, len >= 6) for low-noise typo detection
  const strictBuckets = new Map();
  for (const [w, freq] of corpusWordFreq.entries()) {
    if (freq >= 40 && w.length >= 6) {
      const k = `${w[0]}:${w.length}`;
      if (!strictBuckets.has(k)) strictBuckets.set(k, []);
      strictBuckets.get(k).push([w, freq]);
    }
  }

  for (const rec of questions) {
    if (rec.isDelete) continue;
    if (!includeArchived && rec.isArchived) continue;
    if (subjectFilter && rec.subject.toLowerCase() !== subjectFilter) continue;
    counts.totalScanned++;

    const base = {
      mcqId: rec.mcqId,
      subject: rec.subject,
      className: rec.className,
      chapterNumber: rec.chapterNumber,
      questionNumber: rec.questionNumber,
      topicName: rec.topicName,
      jsonAnswer: rec.answer,
      isArchived: rec.isArchived,
      preview: rec.questionPlain.slice(0, 140)
    };

    // 1. Invalid answer key
    if (!['1', '2', '3', '4'].includes(rec.answer)) {
      counts.invalidAnswer++;
      issues.push({
        ...base,
        category: 'invalid_answer',
        severity: 'critical',
        label: 'Invalid Answer',
        field: 'Answer',
        detail: `Answer value "${rec.answer}" is not 1, 2, 3, or 4.`,
        suggestion: 'Set answer to 1, 2, 3, or 4.'
      });
    }

    // 2. Duplicate mcqId
    const sameId = mcqMap.get(rec.mcqId) || [];
    if (sameId.length > 1 && !reportedDupMcq.has(rec.mcqId)) {
      reportedDupMcq.add(rec.mcqId);
      counts.duplicateMcqId++;
      issues.push({
        ...base,
        category: 'duplicate_mcq',
        severity: 'warning',
        label: 'Duplicate MCQ ID',
        field: 'mcqId',
        detail: `${rec.mcqId} appears ${sameId.length} times (${sameId.map(x => `${x.subject} Ch.${x.chapterNumber} Q.${x.questionNumber}${x.isDelete ? ' [deleted]' : ''}`).join(', ')}).`,
        suggestion: 'Assign unique mcqId or remove duplicate record.'
      });
    }

    // 3. Exact duplicate options (preserves case, Unicode subscripts/superscripts, LaTeX, and images!)
    const seenOpt = new Map();
    for (const k of ['1', '2', '3', '4']) {
      const sig = exactSegmentSignature(rec.options[k]);
      if (!sig) continue;
      if (seenOpt.has(sig)) {
        const prevK = seenOpt.get(sig);
        counts.duplicateOptions++;
        issues.push({
          ...base,
          category: 'duplicate_options',
          severity: 'critical',
          label: 'Duplicate Options',
          field: `Option ${prevK} & Option ${k}`,
          detail: `Options ${prevK} (${numToLetter(prevK)}) and ${k} (${numToLetter(k)}) are identical: "${(rec.optionsPlain[k] || sig).slice(0, 90)}"`,
          suggestion: 'Replace the duplicated option with the distinct original option.'
        });
      } else {
        seenOpt.set(sig, k);
      }
    }

    // 4. Explanation checks: missing, answer-letter conflict, option-text mismatch, and unrelated explanation
    const expTxt = rec.explanationPlain || '';
    const hasExpSegs = Array.isArray(rec.explanationSegments) && rec.explanationSegments.some(s =>
      (s.type === 'img' && s.content) || (s.type === 'table' && s.raw) || String(s.content || '').trim().length > 0
    );
    if (!hasExpSegs && !expTxt.trim()) {
      counts.missingExplanation++;
      issues.push({
        ...base,
        category: 'missing_explanation',
        severity: 'info',
        label: 'Missing Explanation',
        field: 'Explanation',
        detail: 'No explanation is provided in JSON for this question.',
        suggestion: 'Add an explanation verifying the marked option.'
      });
    } else if (expTxt) {
      const patterns = [
        /(?:correct\s+(?:answer|option)|hence(?:\s*,)?\s+(?:the\s+)?(?:correct\s+)?(?:option|answer))\s+(?:is|:|=)\s*(?:option\s*)?\(?([a-dA-D1-4])\)?(?![\s]*[×xX*^\d⁰¹²³⁴⁵⁶⁷⁸⁹])(?=[\s.,;]|$)/gi,
        /\boption\s*\(?([a-dA-D1-4])\)?\s+is\s+(?:the\s+)?correct\b/gi
      ];
      let lastHit = null;
      for (const rx of patterns) {
        let m;
        while ((m = rx.exec(expTxt)) !== null) {
          lastHit = m;
        }
      }
      let flaggedExpConflict = false;
      if (lastHit) {
        const mapped = normalizeAnswerKey(lastHit[1]);
        if (mapped && mapped !== rec.answer) {
          flaggedExpConflict = true;
          counts.expAnswerConflict++;
          issues.push({
            ...base,
            category: 'exp_answer_conflict',
            severity: 'critical',
            label: 'Answer ↔ Exp Conflict',
            field: 'Answer / Explanation',
            suggestedAnswer: mapped,
            detail: `JSON answer is Option ${rec.answer} (${numToLetter(rec.answer)}), but explanation says: "${lastHit[0].trim()}" (Option ${mapped} / ${numToLetter(mapped)}).`,
            suggestion: `Verify scientifically and fix either JSON answer or explanation option number.`
          });
        }
      }

      // 4b. Option-text vs Explanation tail check (catches explanations that conclude with a different option's text)
      if (!flaggedExpConflict) {
        const tail = expTxt.slice(-180).toLowerCase().replace(/\s+/g, ' ');
        const ansOptNorm = (rec.optionsPlain[rec.answer] || '').toLowerCase().replace(/\s+/g, ' ').trim();
        const optHits = [];
        for (const k of ['1', '2', '3', '4']) {
          const ot = (rec.optionsPlain[k] || '').toLowerCase().replace(/\s+/g, ' ').trim();
          if (ot.length >= 6 && !/^\d+$/.test(ot) && tail.includes(ot)) {
            optHits.push(k);
          }
        }
        if (optHits.length === 1 && optHits[0] !== rec.answer && (!ansOptNorm || !tail.includes(ansOptNorm))) {
          const hitK = optHits[0];
          counts.expOptionMismatch++;
          issues.push({
            ...base,
            category: 'exp_option_mismatch',
            severity: 'warning',
            label: 'Exp ↔ Option Mismatch',
            field: 'Answer / Explanation',
            suggestedAnswer: hitK,
            detail: `JSON answer is Option ${rec.answer} (${numToLetter(rec.answer)}), but explanation conclusion matches Option ${hitK} (${numToLetter(hitK)}): "${(rec.optionsPlain[hitK] || '').slice(0, 70)}".`,
            suggestion: `Check whether the explanation supports Option ${hitK} or if the wrong option is marked.`
          });
        }
      }

      // 4c. Unrelated explanation check (0 content-word overlap when both Q+options and explanation are substantial)
      const expStop = new Set(['that', 'this', 'with', 'from', 'which', 'correct', 'option', 'answer', 'hence', 'therefore', 'thus', 'given', 'following', 'statement', 'statements', 'both', 'true', 'false', 'none', 'above', 'these', 'they', 'them', 'their', 'have', 'been', 'will', 'would', 'into', 'about', 'more', 'than', 'when', 'where', 'what', 'also', 'only', 'such', 'some', 'each', 'between', 'because', 'since', 'while', 'during', 'under', 'after', 'before', 'other', 'reason', 'assertion', 'explanation', 'question']);
      const getWords = s => (String(s || '').toLowerCase().match(/[a-z]{4,}/g) || []).filter(w => !expStop.has(w));
      const qOptWords = new Set(getWords(`${rec.questionPlain} ${rec.optionsPlain['1']} ${rec.optionsPlain['2']} ${rec.optionsPlain['3']} ${rec.optionsPlain['4']}`));
      const eWords = getWords(expTxt);
      if (qOptWords.size >= 8 && eWords.length >= 10) {
        const overlap = eWords.filter(w => qOptWords.has(w)).length;
        if (overlap === 0) {
          counts.expUnrelated++;
          issues.push({
            ...base,
            category: 'exp_unrelated',
            severity: 'warning',
            label: 'Unrelated Explanation',
            field: 'Explanation',
            detail: 'Explanation shares no key terms with the question or options (may belong to a different question).',
            suggestion: 'Inspect question and explanation to verify they match.'
          });
        }
      }
    }

    // 5. LaTeX unbalanced braces & image URL issues
    const fieldGroups = [
      ['Question', rec.questionSegments],
      ['Option 1', rec.options['1']],
      ['Option 2', rec.options['2']],
      ['Option 3', rec.options['3']],
      ['Option 4', rec.options['4']],
      ['Explanation', rec.explanationSegments],
      ['Note', rec.noteSegments]
    ];

    const checkRichSegs = (segs, fname) => {
      for (const s of (segs || [])) {
        if (s.type === 'eq') {
          const stripped = String(s.content || '').replace(/\\\{|\\}/g, '');
          const open = (stripped.match(/\{/g) || []).length;
          const close = (stripped.match(/\}/g) || []).length;
          if (open !== close) {
            counts.latexIssue++;
            issues.push({
              ...base,
              category: 'latex_issue',
              severity: 'warning',
              label: 'Broken LaTeX Braces',
              field: fname,
              detail: `Unbalanced braces ({ = ${open}, } = ${close}): ${String(s.content).slice(0, 110)}`,
              suggestion: 'Balance curly braces in LaTeX equation.'
            });
          }
        } else if (s.type === 'img') {
          const u = String(s.content || '').trim();
          if (u.includes('//explanation') || /\/\/[1-4]\//.test(u) || u.includes(' ')) {
            counts.imageUrlIssue++;
            issues.push({
              ...base,
              category: 'image_url_issue',
              severity: 'info',
              label: 'Malformed Image URL',
              field: fname,
              detail: u.includes(' ') ? `URL contains spaces: ${u}` : `URL contains double slash ("//"): ${u}`,
              suggestion: 'Normalize S3 image URL path.'
            });
          }
        } else if (s.type === 'table') {
          for (const h of (s.headers || [])) checkRichSegs(h, fname);
          for (const r of (s.rows || [])) for (const c of r) checkRichSegs(c, fname);
        }
      }
    };
    for (const [fn, sg] of fieldGroups) checkRichSegs(sg, fn);

    // 6. Spelling / typo check across Question, Options, and Explanation
    const textFields = [
      ['Question', rec.questionPlain],
      ['Option 1', rec.optionsPlain['1']],
      ['Option 2', rec.optionsPlain['2']],
      ['Option 3', rec.optionsPlain['3']],
      ['Option 4', rec.optionsPlain['4']],
      ['Explanation', rec.explanationPlain]
    ];
    const foundWords = new Set();
    for (const [fn, txt] of textFields) {
      if (!txt) continue;
      // Known typos & repeated chars
      for (const kt of findCorpusTypoSuggestions(txt)) {
        const key = `${fn}:${kt.word.toLowerCase()}`;
        if (foundWords.has(key)) continue;
        // Skip very noisy Roman numerals like IIIrd
        if (/^ii+rd$/i.test(kt.word)) continue;
        foundWords.add(key);
        counts.spellingTypo++;
        issues.push({
          ...base,
          category: 'spelling_typo',
          severity: kt.confidence === 'high' ? 'critical' : 'warning',
          label: 'Spelling / Typo',
          field: fn,
          detail: `"${kt.word}" → did you mean "${kt.suggestion}"?`,
          suggestion: `Replace "${kt.word}" with "${kt.suggestion}".`
        });
      }
      // Strict corpus-unique words (freq === 1, len >= 7) vs high-freq (>= 40) Damerau-Levenshtein 1
      for (const rawW of String(txt).match(/\b[a-zA-Z]{7,}\b/g) || []) {
        if (rawW === rawW.toUpperCase()) continue;
        const w = rawW.toLowerCase();
        const key = `${fn}:${w}`;
        if (foundWords.has(key)) continue;
        if ((corpusWordFreq.get(w) || 0) !== 1) continue;
        let best = null;
        let bestFreq = 0;
        for (const dl of [-1, 0, 1]) {
          const bkt = strictBuckets.get(`${w[0]}:${w.length + dl}`);
          if (!bkt) continue;
          for (const [cand, cFreq] of bkt) {
            if (cand === w) continue;
            if (levenshtein(w, cand) === 1 && cFreq > bestFreq) {
              best = cand;
              bestFreq = cFreq;
            }
          }
        }
        if (best) {
          foundWords.add(key);
          counts.spellingTypo++;
          issues.push({
            ...base,
            category: 'spelling_typo',
            severity: 'warning',
            label: 'Possible Typo',
            field: fn,
            detail: `"${rawW}" (appears once) → likely "${best}" (appears ${bestFreq}×).`,
            suggestion: `Check spelling: "${rawW}" → "${best}".`
          });
        }
      }
    }
  }

  // Sort critical first
  const sevRank = { critical: 0, warning: 1, info: 2 };
  issues.sort((a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9) || a.subject.localeCompare(b.subject) || (a.chapterNumber - b.chapterNumber) || ((a.questionNumber ?? 0) - (b.questionNumber ?? 0)));

  return { counts, totalIssues: issues.length, issues };
}

// ---------------------------------------------------------------------------
// Optional Gemini Vision AI Helpers
// ---------------------------------------------------------------------------
function getGeminiKey(req) {
  const headerKey = req.headers['x-gemini-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) return headerKey.trim();
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
}

async function callGemini({ apiKey, model = 'gemini-3.5-flash-lite', parts, responseMimeType = 'application/json' }) {
  const safeModel = /^gemini-2\./.test(model) ? 'gemini-3.5-flash-lite' : (model || 'gemini-3.5-flash-lite');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType
    }
  };
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!resp.ok) {
    const errTxt = await resp.text();
    throw new Error(`Gemini API ${resp.status}: ${errTxt.slice(0, 300)}`);
  }
  const data = await resp.json();
  const txt = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
  return txt;
}

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const imgProxyCache = new Map();

function detectImageMime(buf, url = '') {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 4 && buf.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  const head = buf.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || head.startsWith('<?xml')) return 'image/svg+xml';
  const ext = url.split('?')[0].split('.').pop()?.toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'svg') return 'image/svg+xml';
  return 'image/png';
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.normalize(path.join(PUBLIC_DIR, safePath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    res.writeHead(404);
    return res.end('Not found');
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache'
  });
  fs.createReadStream(resolved).pipe(res);
}

// ---------------------------------------------------------------------------
// Server Router
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsedUrl.pathname;

  try {
    // 0. S3 Image Proxy (fixes S3 wrong Content-Type: application/x-www-form-urlencoded)
    if (req.method === 'GET' && pathname === '/api/img') {
      const targetRaw = parsedUrl.searchParams.get('url') || '';
      const ALLOWED_PREFIX = 'https://sai-gyrus.s3.ap-south-1.amazonaws.com/';
      if (!targetRaw.startsWith(ALLOWED_PREFIX)) {
        return sendJson(res, 403, { error: 'Forbidden image host' });
      }
      const cacheKey = targetRaw;
      let cached = imgProxyCache.get(cacheKey);
      if (cached) {
        res.writeHead(200, {
          'Content-Type': cached.contentType,
          'Content-Length': cached.buf.length,
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff'
        });
        return res.end(cached.buf);
      }
      const fetchUrl = targetRaw.includes(' ') ? encodeURI(targetRaw) : targetRaw;
      const upstream = await fetch(fetchUrl);
      if (!upstream.ok) {
        res.writeHead(upstream.status, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(`Upstream image error: ${upstream.status}`);
      }
      const arrBuf = await upstream.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      const contentType = detectImageMime(buf, targetRaw);
      if (imgProxyCache.size >= 200) {
        const firstKey = imgProxyCache.keys().next().value;
        imgProxyCache.delete(firstKey);
      }
      imgProxyCache.set(cacheKey, { buf, contentType });
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(buf);
    }

    // 1. Stats
    if (req.method === 'GET' && pathname === '/api/stats') {
      const archivedCount = questions.filter(q => q.isArchived).length;
      const deletedCount = questions.filter(q => q.isDelete).length;
      const activeCount = questions.filter(q => !q.isArchived && !q.isDelete).length;
      return sendJson(res, 200, {
        chaptersCount: chapters.length,
        questionsCount: questions.length,
        activeCount,
        archivedCount,
        deletedCount,
        subjects,
        ephemeralStorage: IS_VERCEL,
        aiEnvConfigured: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
      });
    }

    // 2. Chapters list
    if (req.method === 'GET' && pathname === '/api/chapters') {
      const subj = parsedUrl.searchParams.get('subject') || '';
      const list = subj
        ? chapters.filter(c => c.subject.toLowerCase() === subj.toLowerCase())
        : chapters;
      return sendJson(res, 200, { chapters: list });
    }

    // 2b. Subject & Topic Overview for Collection Visualizer
    if (req.method === 'GET' && pathname === '/api/overview') {
      return sendJson(res, 200, buildOverviewPayload());
    }

    // 2c. Paginated Topic/Subject Visualizer Browser (with rich content filters)
    if (req.method === 'GET' && pathname === '/api/browse') {
      const subject = (parsedUrl.searchParams.get('subject') || '').trim();
      const className = (parsedUrl.searchParams.get('className') || '').trim();
      const chapter = parsedUrl.searchParams.get('chapter') || '';
      const topic = (parsedUrl.searchParams.get('topic') || '').trim();
      const contentType = (parsedUrl.searchParams.get('contentType') || 'all').trim(); // all|eq|table|img|note
      const status = (parsedUrl.searchParams.get('status') || 'all').trim(); // all|active|archived|deleted
      const sort = (parsedUrl.searchParams.get('sort') || 'qnum_asc').trim(); // qnum_asc|qnum_desc|mcq_asc
      const q = (parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
      const page = Math.max(1, Number(parsedUrl.searchParams.get('page') || 1));
      const limit = Math.min(50, Math.max(5, Number(parsedUrl.searchParams.get('limit') || 20)));

      let pool = questions.filter(rec => {
        if (subject && rec.subject.toLowerCase() !== subject.toLowerCase()) return false;
        if (className && rec.className.toLowerCase() !== className.toLowerCase()) return false;
        if (chapter !== '' && Number(rec.chapterNumber) !== Number(chapter)) return false;
        if (topic && rec.topicName.toLowerCase() !== topic.toLowerCase()) return false;
        if (status === 'active' && (rec.isArchived || rec.isDelete)) return false;
        if (status === 'archived' && !rec.isArchived) return false;
        if (status === 'deleted' && !rec.isDelete) return false;
        if (contentType === 'eq' && !rec.hasAnyEq) return false;
        if (contentType === 'table' && !rec.hasAnyTable) return false;
        if (contentType === 'img' && !rec.hasAnyImg) return false;
        if (contentType === 'note' && !rec.hasNote) return false;
        if (q) {
          const hay = `${rec.mcqId} ${rec.questionPlain} ${rec.optionsPlain['1']} ${rec.optionsPlain['2']} ${rec.optionsPlain['3']} ${rec.optionsPlain['4']} ${rec.explanationPlain}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      if (sort === 'qnum_desc') {
        pool.sort((a, b) => (b.chapterNumber - a.chapterNumber) || ((b.questionNumber ?? 0) - (a.questionNumber ?? 0)));
      } else if (sort === 'mcq_asc') {
        pool.sort((a, b) => a.mcqId.localeCompare(b.mcqId));
      } else {
        pool.sort((a, b) => a.subject.localeCompare(b.subject) || a.className.localeCompare(b.className) || (a.chapterNumber - b.chapterNumber) || ((a.questionNumber ?? 0) - (b.questionNumber ?? 0)));
      }

      const total = pool.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const safePage = Math.min(page, totalPages);
      const slice = pool.slice((safePage - 1) * limit, safePage * limit);

      const facets = {
        total,
        withEq: pool.filter(r => r.hasAnyEq).length,
        withTable: pool.filter(r => r.hasAnyTable).length,
        withImg: pool.filter(r => r.hasAnyImg).length,
        withNote: pool.filter(r => r.hasNote).length,
        active: pool.filter(r => !r.isArchived && !r.isDelete).length,
        archived: pool.filter(r => r.isArchived).length,
        deleted: pool.filter(r => r.isDelete).length
      };

      return sendJson(res, 200, {
        page: safePage,
        limit,
        total,
        totalPages,
        facets,
        items: slice.map(r => serializeQuestion(r, true))
      });
    }

    // 3. Search collection
    if (req.method === 'GET' && pathname === '/api/search') {
      const q = (parsedUrl.searchParams.get('q') || '').trim();
      const subject = (parsedUrl.searchParams.get('subject') || '').trim();
      const chapter = parsedUrl.searchParams.get('chapter') || '';
      const includeArchived = parsedUrl.searchParams.get('includeArchived') !== 'false';
      const includeDeleted = parsedUrl.searchParams.get('includeDeleted') === 'true';
      const limit = Math.min(Number(parsedUrl.searchParams.get('limit') || 30), 100);

      let matches = [];
      if (q) {
        const up = q.toUpperCase();
        if (mcqIndex.has(up)) {
          matches = mcqIndex.get(up).map(i => ({ rec: questions[i], score: 100 }));
        } else {
          // Check "q:8" or bare integer when chapter is selected
          const qNumMatch = q.match(/^(?:q\s*#?\s*:?\s*)?(\d{1,4})$/i);
          if (qNumMatch && chapter !== '') {
            const targetQ = Number(qNumMatch[1]);
            matches = questions
              .filter(r => Number(r.chapterNumber) === Number(chapter) && Number(r.questionNumber) === targetQ)
              .map(r => ({ rec: r, score: 100 }));
          } else {
            const toks = [...new Set(tokenizeIndex(q))];
            const scoreMap = new Map();
            for (const tok of toks) {
              const posting = tokenIndex.get(tok);
              if (!posting) continue;
              const idf = Math.log(1 + questions.length / (1 + posting.length));
              for (const idx of posting) {
                scoreMap.set(idx, (scoreMap.get(idx) || 0) + idf);
              }
            }
            const qLow = normalizeText(q);
            matches = [...scoreMap.entries()].map(([idx, s]) => {
              const rec = questions[idx];
              const bonus = rec.questionNorm.includes(qLow) ? 5 : 0;
              return { rec, score: s + bonus };
            });
            matches.sort((a, b) => b.score - a.score);
          }
        }
      } else {
        matches = questions.map(rec => ({ rec, score: 0 }));
      }

      const filtered = matches
        .filter(({ rec }) => {
          if (!includeDeleted && rec.isDelete) return false;
          if (!includeArchived && rec.isArchived) return false;
          if (subject && rec.subject.toLowerCase() !== subject.toLowerCase()) return false;
          if (chapter !== '' && Number(rec.chapterNumber) !== Number(chapter)) return false;
          return true;
        })
        .slice(0, limit)
        .map(({ rec }) => serializeQuestion(rec, true));

      return sendJson(res, 200, { results: filtered, totalMatched: matches.length });
    }

    // 4. Single question by mcqId
    if (req.method === 'GET' && pathname.startsWith('/api/question/')) {
      const id = decodeURIComponent(pathname.slice('/api/question/'.length)).toUpperCase();
      const idxs = mcqIndex.get(id) || [];
      if (!idxs.length) return sendJson(res, 404, { error: 'Question not found' });
      const recs = idxs.map(i => serializeQuestion(questions[i], true));
      return sendJson(res, 200, { question: recs[0], duplicates: recs.slice(1) });
    }

    // 5. Chapter quick spell-audit
    if (req.method === 'GET' && pathname === '/api/spell-audit') {
      const subject = parsedUrl.searchParams.get('subject') || '';
      const chapter = parsedUrl.searchParams.get('chapter') || '';
      const includeArchived = parsedUrl.searchParams.get('includeArchived') === 'true';
      const subset = questions.filter(r => {
        if (r.isDelete) return false;
        if (!includeArchived && r.isArchived) return false;
        if (subject && r.subject.toLowerCase() !== subject.toLowerCase()) return false;
        if (chapter !== '' && Number(r.chapterNumber) !== Number(chapter)) return false;
        return true;
      });
      const flagged = [];
      for (const rec of subset.slice(0, 600)) {
        const alerts = [];
        for (const t of findCorpusTypoSuggestions(rec.questionPlain)) alerts.push({ location: 'Question', ...t });
        for (const k of ['1', '2', '3', '4']) {
          for (const t of findCorpusTypoSuggestions(rec.optionsPlain[k])) alerts.push({ location: `Option ${k}`, ...t });
        }
        if (alerts.length) {
          flagged.push({
            mcqId: rec.mcqId,
            subject: rec.subject,
            chapterNumber: rec.chapterNumber,
            questionNumber: rec.questionNumber,
            topicName: rec.topicName,
            preview: rec.questionPlain.slice(0, 140),
            alerts
          });
        }
      }
      return sendJson(res, 200, { scanned: Math.min(subset.length, 600), flagged });
    }

    // 5b. Full Collection Automated Audit (fast, low-false-positive scan of all 7,681 questions)
    if (req.method === 'GET' && pathname === '/api/full-audit') {
      const subjectFilter = (parsedUrl.searchParams.get('subject') || '').trim().toLowerCase();
      const includeArchived = parsedUrl.searchParams.get('includeArchived') !== 'false';
      return sendJson(res, 200, runFullCollectionAudit({ subjectFilter, includeArchived }));
    }

    // 5c. Batch AI Scientific Proofread (optional Gemini key, 1-10 questions per call)
    if (req.method === 'POST' && pathname === '/api/ai-batch-audit') {
      const apiKey = getGeminiKey(req);
      if (!apiKey) {
        return sendJson(res, 400, { error: 'No Gemini API key configured. Add it in AI Settings or set GEMINI_API_KEY in .env.' });
      }
      const body = await readBody(req);
      const mcqIds = Array.isArray(body.mcqIds) ? body.mcqIds.slice(0, 10) : [];
      const model = body.model || 'gemini-3.5-flash-lite';
      const batch = [];
      for (const id of mcqIds) {
        const idxs = mcqIndex.get(String(id).toUpperCase()) || [];
        const rec = idxs.map(i => questions[i]).find(r => !r.isDelete);
        if (rec) {
          batch.push({
            mcqId: rec.mcqId,
            subject: rec.subject,
            chapterNumber: rec.chapterNumber,
            questionNumber: rec.questionNumber,
            question: rec.questionPlain,
            options: rec.optionsPlain,
            markedAnswer: rec.answer,
            explanation: rec.explanationPlain.slice(0, 1200)
          });
        }
      }
      if (!batch.length) return sendJson(res, 400, { error: 'No valid questions found for batch.' });

      const prompt = `You are a senior NEET/JEE academic editor proofreading a JSON question bank.
Inspect EVERY question below for:
1. Wrong answer key (scientifically incorrect markedAnswer, or markedAnswer contradicts the question/explanation)
2. Wrong, duplicate, ambiguous, or missing options
3. Spelling mistakes, typos (e.g. "Inman" -> "Human", "Symniotic" -> "Symbiotic"), or grammar errors in Question, Options, or Explanation
4. Wrong formula, unit, or scientific fact
5. Explanation mismatch: verify whether the explanation actually answers THIS exact question AND scientifically proves/justifies the markedAnswer (flag if it explains a different question, is missing/incomplete, or proves a different option)

Questions:
${JSON.stringify(batch, null, 2)}

Return STRICT JSON array only (one entry per question that HAS an issue; omit completely clean questions, or return [] if all are clean):
[
  {
    "mcqId": "string",
    "severity": "critical" | "warning" | "info",
    "category": "Wrong Answer" | "Wrong Option" | "Spelling Mistake" | "Explanation Error" | "Explanation Mismatch" | "Formula / Fact",
    "field": "Question | Option 1 | Option 2 | Option 3 | Option 4 | Answer | Explanation",
    "suggestedAnswer": "" | "1" | "2" | "3" | "4",
    "problem": "concise exact description",
    "suggestion": "exact fix"
  }
]`;
      const rawOut = await callGemini({ apiKey, model, parts: [{ text: prompt }] });
      const cleaned = rawOut.trim().replace(/^```json\s*/i, '').replace(/```$/, '').trim();
      let issues = [];
      try {
        issues = JSON.parse(cleaned);
        if (!Array.isArray(issues)) issues = [];
      } catch {
        return sendJson(res, 502, { error: 'AI returned invalid JSON', raw: rawOut.slice(0, 500) });
      }
      return sendJson(res, 200, { checked: batch.length, issues });
    }

    // 6. Parse raw OCR/pasted text into structured questions
    if (req.method === 'POST' && pathname === '/api/parse-text') {
      const body = await readBody(req);
      const items = parseRawTextToQuestions(body.text || '', body.sourceLabel || '', body.pageIndex ?? null);
      return sendJson(res, 200, { items });
    }

    // 7. Match array of extracted items against collection
    if (req.method === 'POST' && pathname === '/api/match') {
      const body = await readBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      const filters = body.filters || {};
      const results = items.map(item => matchSingleItem(item, filters));
      const summary = {
        total: results.length,
        exact: results.filter(r => r.status === 'exact').length,
        review: results.filter(r => r.status === 'review').length,
        mismatch: results.filter(r => r.status === 'mismatch').length,
        notFound: results.filter(r => r.status === 'not_found').length,
        answerMismatch: results.filter(r => r.comparison?.answerCheck?.status === 'mismatch').length,
        reorderedOptions: results.filter(r => r.comparison?.optionsAlignment?.isReordered).length,
        spellingAlerts: results.filter(r => (r.comparison?.spellingDiffs?.length || 0) + (r.comparison?.jsonTypoAlerts?.length || 0) + (r.comparison?.bookTypoAlerts?.length || 0) > 0).length
      };
      return sendJson(res, 200, { summary, results });
    }

    // 8. Optional Gemini Vision extraction for an uploaded image/PDF page
    if (req.method === 'POST' && pathname === '/api/extract-ai') {
      const apiKey = getGeminiKey(req);
      if (!apiKey) {
        return sendJson(res, 400, {
          error: 'No Gemini API key configured. Add it in AI Settings (top bar) or set GEMINI_API_KEY in .env.'
        });
      }
      const body = await readBody(req, 20 * 1024 * 1024);
      const { imageBase64, mimeType = 'image/png', model = 'gemini-3.5-flash-lite' } = body;
      if (!imageBase64) return sendJson(res, 400, { error: 'Missing imageBase64' });

      const cleanBase64 = imageBase64.includes(',') ? imageBase64.split(',')[1] : imageBase64;
      const prompt = `You are a high-precision OCR extractor for printed academic MCQ exam books (NEET/JEE Botany, Zoology, Physics, Chemistry).
Extract EVERY multiple-choice question visible on this page in reading order.
Preserve spelling EXACTLY as printed (do NOT silently auto-correct typos — we need to detect spelling mistakes!).
Convert math/chemical formulas cleanly into readable text or LaTeX.
For Match-the-Column questions, keep the column items neatly in questionText.
If a printed answer, tick mark, circle, highlight, or answer key is shown for a question, return detectedAnswer as "1", "2", "3", or "4" (mapping A->1, B->2, C->3, D->4). Otherwise return "".
Return STRICT JSON array only (no markdown fences):
[
  {
    "questionNumber": "string",
    "questionText": "string",
    "options": { "1": "string", "2": "string", "3": "string", "4": "string" },
    "detectedAnswer": ""
  }
]`;
      const rawOut = await callGemini({
        apiKey,
        model,
        parts: [
          { text: prompt },
          { inlineData: { mimeType, data: cleanBase64 } }
        ]
      });
      let parsed = [];
      try {
        const cleaned = rawOut.trim().replace(/^```json\s*/i, '').replace(/```$/, '').trim();
        parsed = JSON.parse(cleaned);
        if (!Array.isArray(parsed)) parsed = [];
      } catch (e) {
        return sendJson(res, 502, { error: 'AI returned invalid JSON', raw: rawOut.slice(0, 600) });
      }
      const items = parsed.map(x => ({
        id: crypto.randomUUID(),
        questionNumber: String(x.questionNumber || ''),
        questionText: String(x.questionText || '').trim(),
        options: {
          '1': String(x.options?.['1'] ?? x.options?.a ?? x.options?.A ?? '').trim(),
          '2': String(x.options?.['2'] ?? x.options?.b ?? x.options?.B ?? '').trim(),
          '3': String(x.options?.['3'] ?? x.options?.c ?? x.options?.C ?? '').trim(),
          '4': String(x.options?.['4'] ?? x.options?.d ?? x.options?.D ?? '').trim()
        },
        detectedAnswer: normalizeAnswerKey(x.detectedAnswer),
        rawText: `${x.questionNumber ? x.questionNumber + '. ' : ''}${x.questionText || ''}`,
        sourceLabel: body.sourceLabel || '',
        pageIndex: body.pageIndex ?? null
      }));
      return sendJson(res, 200, { items });
    }

    // 9. Optional Gemini AI deep proofread of a matched pair
    if (req.method === 'POST' && pathname === '/api/ai-review') {
      const apiKey = getGeminiKey(req);
      if (!apiKey) {
        return sendJson(res, 400, { error: 'No Gemini API key configured. Add it in AI Settings or .env.' });
      }
      const body = await readBody(req);
      const { bookQuestion, jsonQuestion, model = 'gemini-3.5-flash-lite' } = body;
      const prompt = `You are a strict NEET/JEE textbook editor verifying a JSON database question against the printed book question.
Check carefully for:
1. Spelling mistakes, typos, grammar issues (in BOTH JSON and Book!).
2. Correct scientific answer verification (is JSON's answer key actually correct scientifically, and does it match the book?).
3. Option mismatches, missing words, wrong units/formulas, or swapped options.

Book Question:
${JSON.stringify(bookQuestion, null, 2)}

JSON Database Question:
${JSON.stringify(jsonQuestion, null, 2)}

Return STRICT JSON only:
{
  "verdict": "ok" | "needs_correction",
  "summary": "short 1-2 sentence verdict",
  "likelyCorrectAnswer": "1" | "2" | "3" | "4" | "uncertain",
  "answerMatchesScience": true | false,
  "issues": [
    {
      "severity": "critical" | "warning" | "info",
      "field": "Question | Option 1 | Option 2 | Option 3 | Option 4 | Answer | Explanation",
      "source": "JSON | Book | Both",
      "problem": "what is wrong",
      "suggestion": "exact fix"
    }
  ]
}`;
      const rawOut = await callGemini({
        apiKey,
        model,
        parts: [{ text: prompt }]
      });
      const cleaned = rawOut.trim().replace(/^```json\s*/i, '').replace(/```$/, '').trim();
      return sendJson(res, 200, { review: JSON.parse(cleaned) });
    }

    // 10. Corrections CRUD & Export
    if (req.method === 'GET' && pathname === '/api/corrections') {
      return sendJson(res, 200, { corrections: loadCorrections() });
    }

    if (req.method === 'POST' && pathname === '/api/corrections') {
      const body = await readBody(req);
      const list = loadCorrections();
      const entry = {
        id: body.id || crypto.randomUUID(),
        createdAt: new Date().toISOString(),
        mcqId: body.mcqId || '',
        subject: body.subject || '',
        chapterNumber: body.chapterNumber ?? '',
        questionNumber: body.questionNumber ?? '',
        topicName: body.topicName || '',
        status: body.status || 'flagged', // 'ok' | 'flagged'
        issueTypes: Array.isArray(body.issueTypes) ? body.issueTypes : [],
        jsonAnswer: body.jsonAnswer || '',
        suggestedAnswer: body.suggestedAnswer || '',
        note: body.note || '',
        bookSnippet: body.bookSnippet || '',
        jsonSnippet: body.jsonSnippet || '',
        sourceLabel: body.sourceLabel || ''
      };
      const existingIdx = list.findIndex(x => x.id === entry.id || (entry.mcqId && x.mcqId === entry.mcqId && x.sourceLabel === entry.sourceLabel));
      if (existingIdx >= 0) list[existingIdx] = entry;
      else list.unshift(entry);
      saveCorrections(list);
      return sendJson(res, 200, { entry, total: list.length });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/corrections/')) {
      const id = decodeURIComponent(pathname.slice('/api/corrections/'.length));
      const list = loadCorrections().filter(x => x.id !== id);
      saveCorrections(list);
      return sendJson(res, 200, { total: list.length });
    }

    if (req.method === 'GET' && pathname === '/api/export-corrections') {
      const format = (parsedUrl.searchParams.get('format') || 'csv').toLowerCase();
      const list = loadCorrections();
      if (format === 'json') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="bookverify-corrections.json"'
        });
        return res.end(JSON.stringify(list, null, 2));
      }
      // CSV export
      const headers = ['mcqId', 'subject', 'chapterNumber', 'questionNumber', 'status', 'issueTypes', 'jsonAnswer', 'suggestedAnswer', 'note', 'sourceLabel', 'createdAt'];
      const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const rows = [headers.join(',')];
      for (const item of list) {
        rows.push(headers.map(h => esc(h === 'issueTypes' ? (item[h] || []).join('; ') : item[h])).join(','));
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="bookverify-corrections.csv"'
      });
      return res.end(rows.join('\r\n'));
    }

    // Static assets
    if (req.method === 'GET') {
      return serveStatic(req, res, pathname);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('Server error:', err);
    return sendJson(res, 500, { error: err.message || 'Internal server error' });
  }
});

server.listen(PORT, () => {
  console.log(`BookVerify running at http://localhost:${PORT}`);
});
