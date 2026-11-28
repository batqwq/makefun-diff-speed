// solve.js — faster drop-in for makefun-diff 1.0.0. Output must be byte-identical.
//
// Speed comes from three things, none of which changes an answer:
//  - each text is parsed once into (start, end, hash) triples; lines are never materialised
//    while diffing, and equality is hash + length + code-unit compare on the rare hash hit;
//  - Myers keeps the furthest-reaching x per diagonal in an Int32Array, with the edit script
//    rebuilt from a pooled component chain held in typed arrays (no per-step objects);
//  - only the lines the patch writes are ever sliced out of the text.
const KEEP = 0, DELETE = 1, INSERT = 2;
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

// ---------------------------------------------------------------- texts -> lines

function countLines(text) {
  const n = text.length;
  let count = 0;
  for (let i = 0; i < n; i++) if (text.charCodeAt(i) === 10) count++;
  if (n > 0 && text.charCodeAt(n - 1) !== 10) count++;
  return count;
}

function hashPair(s, from, to, out) {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = from; i < to; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  out[0] = h1 >>> 0; out[1] = h2 >>> 0;
}

function parseLines(text) {
  const count = countLines(text);
  const starts = new Int32Array(count);
  const ends = new Int32Array(count);
  const lens = new Int32Array(count);
  const h1s = new Int32Array(count);
  const h2s = new Int32Array(count);
  const pair = new Uint32Array(2);
  const n = text.length;
  let li = 0, from = 0;
  for (let i = 0; i < n; i++) {
    if (text.charCodeAt(i) === 10) {
      hashPair(text, from, i + 1, pair);
      starts[li] = from; ends[li] = i + 1; lens[li] = i + 1 - from; h1s[li] = pair[0]; h2s[li] = pair[1];
      li++; from = i + 1;
    }
  }
  if (from < n) {
    hashPair(text, from, n, pair);
    starts[li] = from; ends[li] = n; lens[li] = n - from; h1s[li] = pair[0]; h2s[li] = pair[1];
    li++;
  }
  return { starts, ends, lens, h1s, h2s, count: li, text };
}

// ---------------------------------------------------------------- Myers

function editRuns(A, aLo, aHi, B, bLo, bHi) {
  const oldLen = aHi - aLo, newLen = bHi - bLo;
  const maxEdit = oldLen + newLen;
  const need = 2 * maxEdit + 3;
  const offset = maxEdit + 1;

  const NONE = -2147483648;
  const xOf = new Int32Array(need).fill(NONE);
  const cOf = new Int32Array(need).fill(-1);

  let cap = Math.max(64, Math.min(maxEdit + 2, 1 << 16));
  let pKind = new Uint8Array(cap), pCount = new Int32Array(cap), pPrev = new Int32Array(cap);
  let pSize = 0;
  const push = (kind, count, prev) => {
    if (pSize === cap) {
      const c2 = cap * 2;
      const k2 = new Uint8Array(c2); k2.set(pKind); pKind = k2;
      const n2 = new Int32Array(c2); n2.set(pCount); pCount = n2;
      const r2 = new Int32Array(c2); r2.fill(-1); r2.set(pPrev); pPrev = r2;
      cap = c2;
    }
    const i = pSize++;
    pKind[i] = kind; pCount[i] = count; pPrev[i] = prev;
    return i;
  };

  // locals for the hot loop
  const aL = A.lens, aH1 = A.h1s, aH2 = A.h2s;
  const bL = B.lens, bH1 = B.h1s, bH2 = B.h2s;

  let x = -1, y = -1, c = 0;
  while (y + 1 < newLen && x + 1 < oldLen) {
    const ai = aLo + x + 1, bi = bLo + y + 1;
    if (aH1[ai] !== bH1[bi] || aH2[ai] !== bH2[bi] || aL[ai] !== bL[bi]) break;
    y++; x++; c++;
  }
  let head = -1;
  if (c > 0) head = push(KEEP, c, -1);
  xOf[offset] = x; cOf[offset] = head;
  if (x + 1 >= oldLen && y + 1 >= newLen) return runsOf(pKind, pCount, pPrev, head);

  for (let d = 1; d <= maxEdit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const iR = offset + k - 1, iA = offset + k + 1, iK = offset + k;
      const xR = xOf[iR], xA = xOf[iA];
      const canRemove = xR !== NONE && xR + 1 < oldLen;
      const canAdd = xA !== NONE && xA - k < newLen;
      if (!canRemove && !canAdd) { xOf[iK] = NONE; continue; }

      let px, pc, kind;
      if (canRemove && (!canAdd || xR + 1 >= xA)) { px = xR; pc = cOf[iR]; kind = DELETE; }
      else { px = xA; pc = cOf[iA]; kind = INSERT; }

      let nc;
      if (pc !== -1 && pKind[pc] === kind) nc = push(kind, pCount[pc] + 1, pPrev[pc]);
      else nc = push(kind, 1, pc);

      let nx = kind === DELETE ? px + 1 : px;
      let ny = nx - k, cc = 0;
      while (ny + 1 < newLen && nx + 1 < oldLen) {
        const ai = aLo + nx + 1, bi = bLo + ny + 1;
        if (aH1[ai] !== bH1[bi] || aH2[ai] !== bH2[bi] || aL[ai] !== bL[bi]) break;
        ny++; nx++; cc++;
      }
      if (cc > 0) nc = push(KEEP, cc, nc);

      xOf[iK] = nx; cOf[iK] = nc;
      if (nx + 1 >= oldLen && ny + 1 >= newLen) return runsOf(pKind, pCount, pPrev, nc);
    }
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

function runsOf(pKind, pCount, pPrev, head) {
  const runs = [];
  for (let c = head; c !== -1; c = pPrev[c]) runs.push({ kind: pKind[c], count: pCount[c] });
  return runs.reverse();
}

// ---------------------------------------------------------------- the patch

function lineOf(P, i) { return P.text.slice(P.starts[i], P.ends[i]); }

function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const A = parseLines(input.old);
  const B = parseLines(input.new);
  const n = A.count, m = B.count;

  let prefix = 0;
  const eq = (ai, bi) => A.lens[ai] === B.lens[bi] && A.h1s[ai] === B.h1s[bi] && A.h2s[ai] === B.h2s[bi];
  while (prefix < n && prefix < m && eq(prefix, prefix)) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && eq(n - 1 - suffix, m - 1 - suffix)) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  if (n - suffix > prefix || m - suffix > prefix) runs.push(...editRuns(A, prefix, n - suffix, B, prefix, m - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  const changes = [];
  let o = 0, p = 0, deleted = 0, inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) { o += r.count; p += r.count; continue; }
    let ch = changes.at(-1);
    if (ch === undefined || ch.o + ch.dels !== o || ch.p + ch.ins !== p) { ch = { o, p, dels: 0, ins: 0 }; changes.push(ch); }
    if (r.kind === DELETE) { ch.dels += r.count; o += r.count; deleted += r.count; }
    else { ch.ins += r.count; p += r.count; inserted += r.count; }
  }

  const hunks = [];
  for (const ch of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && ch.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(ch);
    else hunks.push([ch]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0], last = h.at(-1);
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const ch of h) {
      for (; at < ch.o; at++) out.push(written('=', lineOf(A, at)));
      for (let i = 0; i < ch.dels; i++) out.push(written('-', lineOf(A, ch.o + i)));
      for (let i = 0; i < ch.ins; i++) out.push(written('+', lineOf(B, ch.p + i)));
      at = ch.o + ch.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', lineOf(A, at)));
  }
  return out.join('');
}

export function run(input) { return diffPatch(input); }
