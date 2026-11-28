// solve.js — makefun-diff 1.0.0's answer, computed with a layered Myers frontier.
//
// The search is the reference's rule, unchanged: the common prefix of lines, then the common
// suffix of what is left; between them Myers's greedy d-loop from the first lines, on each
// diagonal the path furthest into the old text, a deletion and an insertion reaching the same
// point resolved to the deletion, no pruning of edge diagonals, every run of equal lines
// followed as far as it goes, and the first path to reach both ends is the script. Only how the
// frontier is remembered and how the script is rebuilt differ:
//
//   * each text's lines are found with indexOf('\n') and hashed in a tight pass; every distinct
//     line gets one integer id from a shared table that keeps a canonical line per id, so a
//     hash hit is settled by an exact code-unit compare. Equality in the hot loop is one
//     Int32Array compare, and equal ids always mean equal lines.
//   * the frontier of every d is kept: layer d holds its d+1 x values (diagonals -d, -d+2, ...,
//     d) in one Int32Array, layer d at 1 + d(d+3)/2, with a sentinel slot after each layer.
//     A step writes a single Int32Array slot: no path objects, no component pool, no per-step
//     allocation, and no branch to test whether a neighbour exists.
//   * when the first path reaches both ends, the script is walked back from (D, k): layer d-1
//     still holds both candidate x values, so the reference's tie-break is replayed exactly,
//     then the equal run before the edit is walked back. The runs come out in order.
//
// Only the lines the patch writes are ever sliced out of the text.

const KEEP = 0, DELETE = 1, INSERT = 2;
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

// A frontier cell that no path reached. It is a large positive value, above every real x, so
// "x + 1 < oldLen" and "x - k < newLen" reject it without a separate validity test.
const NONE = 0x3fffffff;
// The layered frontier costs about D^2/2 ints. Past this many cells the quadratic layout would
// not fit, so the search restarts on a two-row frontier with a component chain (same rule,
// linear memory). Real cases stay far below it.
const MAX_CELLS = 64 * 1024 * 1024;

// ---------------------------------------------------------------- texts -> lines and ids

function countLines(text) {
  const n = text.length;
  let count = 0;
  for (let p = text.indexOf('\n'); p !== -1; p = text.indexOf('\n', p + 1)) count++;
  if (n > 0 && text.charCodeAt(n - 1) !== 10) count++;
  return count;
}

/** True when both [start, start+len) stretches have the same code units. */
function sameUnits(t1, s1, t2, s2, len) {
  for (let i = 0; i < len; i++) if (t1.charCodeAt(s1 + i) !== t2.charCodeAt(s2 + i)) return false;
  return true;
}

/** One 32-bit hash of the line at [from, to), two code units per multiply. */
function hashRange(text, from, to) {
  let h = 0x811c9dc5, i = from;
  for (; i + 1 < to; i += 2) {
    h = Math.imul(h ^ (text.charCodeAt(i) | (text.charCodeAt(i + 1) << 16)), 0x01000193);
  }
  if (i < to) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * Both texts' lines (start, end, length) and one id per distinct line. The id table keeps the
 * canonical line of each id, so a hash hit is resolved by an exact compare: ids are exact.
 */
function tokenizePair(oldText, newText) {
  const nA = countLines(oldText), nB = countLines(newText);
  const total = nA + nB;
  const A = {
    text: oldText, count: nA,
    starts: new Int32Array(nA), ends: new Int32Array(nA),
    ids: new Int32Array(nA),
  };
  const B = {
    text: newText, count: nB,
    starts: new Int32Array(nB), ends: new Int32Array(nB),
    ids: new Int32Array(nB),
  };
  if (total === 0) return { A, B };

  let size = 1;
  while (size < total * 2) size <<= 1;
  const mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  const idHash = new Uint32Array(total);
  const idLen = new Int32Array(total);
  const idStart = new Int32Array(total);
  const idText = new Array(total);
  let next = 0;

  const scan = (t, P) => {
    const n = t.length;
    let li = 0, from = 0, p = 0;
    for (;;) {
      const q = t.indexOf('\n', p);
      const to = q === -1 ? n : q + 1;
      if (q === -1 && from >= n) break;
      const h = hashRange(t, from, to);
      const len = to - from;
      P.starts[li] = from; P.ends[li] = to;
      let slot = h & mask;
      for (;;) {
        const id = table[slot];
        if (id === -1) {
          const nid = next++;
          table[slot] = nid;
          idHash[nid] = h; idLen[nid] = len; idStart[nid] = from; idText[nid] = t;
          P.ids[li] = nid;
          break;
        }
        if (idHash[id] === h && idLen[id] === len &&
            ((idText[id] === t && idStart[id] === from) || sameUnits(t, from, idText[id], idStart[id], len))) {
          P.ids[li] = id;
          break;
        }
        slot = (slot + 1) & mask;
      }
      li++;
      if (q === -1) break;
      from = q + 1; p = from;
    }
  };
  scan(oldText, A);
  scan(newText, B);
  return { A, B };
}

// ---------------------------------------------------------------- Myers

/**
 * The runs of the script from A[aLo..aHi) to B[bLo..bHi), as parallel kind/count arrays.
 * Layer d of the frontier is d+1 cells at 1 + d(d+3)/2; cell j is diagonal k = 2j - d.
 */
function editRuns(idA, aLo, aHi, idB, bLo, bHi) {
  const oldLen = aHi - aLo, newLen = bHi - bLo;
  if (oldLen === 0) return newLen === 0 ? [[], []] : [[INSERT], [newLen]];
  if (newLen === 0) return [[DELETE], [oldLen]];
  const maxEdit = oldLen + newLen;
  const oldLast = oldLen - 1, newLast = newLen - 1;

  const rKind = [], rCount = [];
  const pushRun = (kind, count) => {
    const n = rKind.length;
    if (n !== 0 && rKind[n - 1] === kind) rCount[n - 1] += count;
    else { rKind.push(kind); rCount.push(count); }
  };

  let x = -1, y = -1;
  while (y < newLast && x < oldLast && idA[aLo + x + 1] === idB[bLo + y + 1]) { x++; y++; }
  if (x >= oldLast && y >= newLast) {
    if (x + 1 > 0) pushRun(KEEP, x + 1);
    return [rKind, rCount];
  }

  let cap = maxEdit > 8192 ? 1 << 21 : 1 << 12;
  let V = new Int32Array(cap);
  V[0] = NONE;   // pad before layer 0, so layer d reads layer d-1's sentinel out of range-free
  V[1] = x;      // layer 0, its only cell
  V[2] = NONE;   // layer 0's sentinel
  let D = -1, kF = -1, xF = -1;

  const ia = idA, ib = idB;

  outer:
  for (let d = 1; d <= maxEdit; d++) {
    const o = 1 + ((d * (d + 3)) >> 1);
    const need = o + d + 2;
    if (need > cap) {
      if (need > MAX_CELLS) return editRunsChain(ia, aLo, aHi, ib, bLo, bHi, oldLen, newLen);
      let nc = cap;
      while (nc < need) nc <<= 1;
      const nv = new Int32Array(nc);
      nv.set(V);
      V = nv; cap = nc;
    }
    const vv = V;
    const po = o - d - 1; // previous layer's offset
    let k = -d;
    let xR = vv[po - 1]; // previous layer's sentinel: no deletion candidate at k = -d
    let xA = vv[po];
    let idx = o;

    // Two cells per turn; each carries the one previous-layer value the next cell needs.
    for (let j = 0; j <= d; j += 2, k += 4, idx += 2) {
      {
        const canRemove = xR < oldLast;
        const canAdd = xA - k < newLen;
        if (canRemove || canAdd) {
          let nx;
          // make.fun's tie-break: the candidate further into the old text, deletion on a tie.
          if (canRemove && (!canAdd || xR + 1 >= xA)) nx = xR + 1;
          else nx = xA;
          let ny = nx - k;
          let ai = aLo + nx, bi = bLo + ny;
          while (ny < newLast && nx < oldLast && ia[ai + 1] === ib[bi + 1]) {
            nx++; ny++; ai++; bi++;
          }
          vv[idx] = nx;
          if (nx >= oldLast && ny >= newLast) { D = d; kF = k; xF = nx; break outer; }
        } else vv[idx] = NONE;
        xR = xA; xA = vv[po + j + 1];
      }
      if (j === d) break;
      {
        const k2 = k + 2;
        const canRemove = xR < oldLast;
        const canAdd = xA - k2 < newLen;
        if (canRemove || canAdd) {
          let nx;
          if (canRemove && (!canAdd || xR + 1 >= xA)) nx = xR + 1;
          else nx = xA;
          let ny = nx - k2;
          let ai = aLo + nx, bi = bLo + ny;
          while (ny < newLast && nx < oldLast && ia[ai + 1] === ib[bi + 1]) {
            nx++; ny++; ai++; bi++;
          }
          vv[idx + 1] = nx;
          if (nx >= oldLast && ny >= newLast) { D = d; kF = k2; xF = nx; break outer; }
        } else vv[idx + 1] = NONE;
        xR = xA; xA = vv[po + j + 2];
      }
    }
    vv[o + d + 1] = NONE; // this layer's sentinel, read by the next layer's first cell
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the winning path back: layer d-1's two candidate x values decide the last edit, the
  // equal run before it is walked back, and the runs come out reversed.
  let d = D, k = kF;
  x = xF;
  while (d > 0) {
    const po = 1 + (((d - 1) * (d + 2)) >> 1);
    const j = (k + d) >> 1;
    const xR = V[po + j - 1];
    const xA = V[po + j];
    const canRemove = xR < oldLast;
    const canAdd = xA - k < newLen;
    let px, prevX, kind;
    if (canRemove && (!canAdd || xR + 1 >= xA)) { px = xR + 1; prevX = xR; kind = DELETE; }
    else { px = xA; prevX = xA; kind = INSERT; }
    const keep = x - px;
    if (keep > 0) pushRun(KEEP, keep);
    pushRun(kind, 1);
    x = prevX;
    k += kind === DELETE ? -1 : 1;
    d--;
  }
  if (x + 1 > 0) pushRun(KEEP, x + 1);

  const nRuns = rKind.length;
  const kindOut = new Array(nRuns);
  const countOut = new Array(nRuns);
  for (let i = 0; i < nRuns; i++) { kindOut[i] = rKind[nRuns - 1 - i]; countOut[i] = rCount[nRuns - 1 - i]; }
  return [kindOut, countOut];
}

/**
 * Same search, two-row frontier and a pooled component chain: what runs when the layered
 * frontier would be too large. Same rule, same tie-break, linear memory.
 */
function editRunsChain(ia, aLo, aHi, ib, bLo, bHi, oldLen, newLen) {
  const maxEdit = oldLen + newLen;
  const need = 2 * maxEdit + 3;
  const offset = maxEdit + 1;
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
  const runsOf = (head) => {
    const ks = [], cs = [];
    for (let c = head; c !== -1; c = pPrev[c]) { ks.push(pKind[c]); cs.push(pCount[c]); }
    ks.reverse(); cs.reverse();
    return [ks, cs];
  };

  let x = -1, y = -1, c = 0;
  while (y + 1 < newLen && x + 1 < oldLen && ia[aLo + x + 1] === ib[bLo + y + 1]) { x++; y++; c++; }
  let head = -1;
  if (c > 0) head = push(KEEP, c, -1);
  xOf[offset] = x; cOf[offset] = head;
  if (x + 1 >= oldLen && y + 1 >= newLen) return runsOf(head);

  for (let d = 1; d <= maxEdit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const iR = offset + k - 1, iA = offset + k + 1, iK = offset + k;
      const xR = xOf[iR], xA = xOf[iA];
      const canRemove = xR < oldLen - 1;
      const canAdd = xA - k < newLen;
      if (!canRemove && !canAdd) { xOf[iK] = NONE; continue; }

      let px, pc, kind;
      if (canRemove && (!canAdd || xR + 1 >= xA)) { px = xR; pc = cOf[iR]; kind = DELETE; }
      else { px = xA; pc = cOf[iA]; kind = INSERT; }

      let nc;
      if (pc !== -1 && pKind[pc] === kind) nc = push(kind, pCount[pc] + 1, pPrev[pc]);
      else nc = push(kind, 1, pc);

      let nx = kind === DELETE ? px + 1 : px;
      let ny = nx - k, cc = 0;
      while (ny + 1 < newLen && nx + 1 < oldLen && ia[aLo + nx + 1] === ib[bLo + ny + 1]) {
        ny++; nx++; cc++;
      }
      if (cc > 0) nc = push(KEEP, cc, nc);

      xOf[iK] = nx; cOf[iK] = nc;
      if (nx + 1 >= oldLen && ny + 1 >= newLen) return runsOf(nc);
    }
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

// ---------------------------------------------------------------- the patch

function written(op, text, start, end) {
  return text.charCodeAt(end - 1) === 10
    ? op + text.slice(start, end)
    : op + text.slice(start, end) + '\n%\n';
}

export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const { A, B } = tokenizePair(input.old, input.new);
  const idA = A.ids, idB = B.ids;
  const n = A.count, m = B.count;

  let prefix = 0;
  while (prefix < n && prefix < m && idA[prefix] === idB[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && idA[n - 1 - suffix] === idB[m - 1 - suffix]) suffix++;

  let rKind, rCount;
  if (n - suffix > prefix || m - suffix > prefix) {
    [rKind, rCount] = editRuns(idA, prefix, n - suffix, idB, prefix, m - suffix);
  } else {
    rKind = []; rCount = [];
  }
  const nRuns = rKind.length;

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  let o = 0, p = 0, deleted = 0, inserted = 0;
  const chO = [], chP = [], chDel = [], chIns = [];
  if (prefix > 0) { o += prefix; p += prefix; }
  for (let i = 0; i < nRuns; i++) {
    const kind = rKind[i], count = rCount[i];
    if (kind === KEEP) { o += count; p += count; continue; }
    const ci = chO.length - 1;
    let at = ci;
    if (ci < 0 || chO[ci] + chDel[ci] !== o || chP[ci] + chIns[ci] !== p) {
      chO.push(o); chP.push(p); chDel.push(0); chIns.push(0);
      at = chO.length - 1;
    }
    if (kind === DELETE) { chDel[at] += count; o += count; deleted += count; }
    else { chIns[at] += count; p += count; inserted += count; }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hStart = [], hEnd = [];
  for (let i = 0; i < chO.length; i++) {
    const h = hStart.length - 1;
    if (h >= 0 && chO[i] - (chO[hEnd[h]] + chDel[hEnd[h]]) <= 2 * CONTEXT) { hEnd[h] = i; continue; }
    hStart.push(i); hEnd.push(i);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hStart.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hStart.length; hi++) {
    const first = hStart[hi], last = hEnd[hi];
    const oldStart = Math.max(0, chO[first] - CONTEXT);
    const newStart = chP[first] - (chO[first] - oldStart);
    const after = Math.min(CONTEXT, n - (chO[last] + chDel[last]));
    const oldEnd = chO[last] + chDel[last] + after;
    const newEnd = chP[last] + chIns[last] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = first; ci <= last; ci++) {
      for (; at < chO[ci]; at++) out.push(written('=', A.text, A.starts[at], A.ends[at]));
      for (let i = 0; i < chDel[ci]; i++) {
        const j = chO[ci] + i;
        out.push(written('-', A.text, A.starts[j], A.ends[j]));
      }
      for (let i = 0; i < chIns[ci]; i++) {
        const j = chP[ci] + i;
        out.push(written('+', B.text, B.starts[j], B.ends[j]));
      }
      at = chO[ci] + chDel[ci];
    }
    for (; at < oldEnd; at++) out.push(written('=', A.text, A.starts[at], A.ends[at]));
  }
  return out.join('');
}

export function run(input) { return diffPatch(input); }
