'use strict';
// Crash recovery for overwrites (see main.js, "crash safety"). Pure file work, so it can be tested directly.
const fs = require('fs'), path = require('path');
function writeAtomic(file, text) { const t = file + '.tmp'; fs.writeFileSync(t, text); fs.renameSync(t, file); }
const TMP_NAME = /^~ff-\d+-[\w-]+\.\w+$/;
const lst = (f) => { try { return fs.lstatSync(f); } catch { return null; } };
const isFileAt = (f) => { const st = lst(f); return !!st && st.isFile(); };
const sizeOf = (f) => { const st = lst(f); return st && st.isFile() ? st.size : -1; };
// a temp result this app wrote: listed, temp name, a plain file (not a link or folder), changed after the job began
const ownTemp = (f, since) => TMP_NAME.test(path.basename(String(f || ''))) && (() => { const st = lst(f); return !!st && st.isFile() && !st.isSymbolicLink() && st.mtimeMs >= (Number(since) || 0) - 2000; })();
const sameFile = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
function freeName(file) { const ext = path.extname(file), base = file.slice(0, -ext.length); for (let i = 1; i < 1000; i++) { const c = `${base} (${i})${ext}`; if (!lst(c)) return c; } return null; }
function undoHas(undo, r, placed) { return undo.entries.some((e) => e.at === r.at && sameFile(e.placed, placed)); }
function addUndo(ctx, r, placed, where, backup) { if (!undoHas(ctx.undo, r, placed)) ctx.undo.entries.push({ original: r.original, placed, size: r.size, at: r.at, where, ...(backup ? { backup } : {}) }); ctx.saveUndo(); }
// one interrupted overwrite; returns 'done', 'nothing' (original was never moved) or 'open' (try again later)
function settleReplace(r, ctx) {
  const { log, recycleFind } = ctx;
  if (!r || typeof r.original !== 'string' || typeof r.final !== 'string' || typeof r.tmp !== 'string' || ![r.original, r.final, r.tmp].every((x) => path.isAbsolute(x))) return 'nothing';
  if (!fs.existsSync(path.dirname(r.original))) { log('recovery: folder not reachable now, will retry: ' + path.dirname(r.original)); return 'open'; }
  const same = sameFile(r.final, r.original);
  const tmpOurs = ownTemp(r.tmp, r.tmpSince);
  const folderCopy = r.backup || path.join(path.dirname(r.original), 'FrameForge originals', path.basename(r.original));
  const where = r.where || (isFileAt(folderCopy) ? 'folder' : 'bin');
  const backup = where === 'folder' ? folderCopy : undefined;
  const origHere = isFileAt(r.original);
  // 1. the original never left: drop the unused result (the original is the valid copy)
  if (origHere && (!same || tmpOurs)) {
    if (tmpOurs) fs.unlinkSync(r.tmp);
    log('recovery: overwrite of ' + r.original + ' had not started; original kept'); return 'nothing';
  }
  // 2. the result is already in place: only Undo may be missing
  if (sizeOf(r.final) === r.size && !tmpOurs) { addUndo(ctx, r, r.final, where, backup); log('recovery: overwrite of ' + r.original + ' was complete; Undo recorded'); return 'done'; }
  // 3. the checked result still waits in its temp file: put it in place (or beside a file that appeared there)
  if (tmpOurs) {
    const dest = !lst(r.final) ? r.final : freeName(r.final);
    if (!dest) return 'open';
    fs.renameSync(r.tmp, dest); addUndo(ctx, r, dest, where, backup);
    log('recovery: finished interrupted overwrite of ' + r.original + ' -> ' + dest); return 'done';
  }
  // 4. no result anywhere: bring the original back
  if (!lst(r.original)) {
    const src = where === 'folder' ? (isFileAt(folderCopy) ? { data: folderCopy } : null) : recycleFind(r.original, r.at);
    if (src) { fs.renameSync(src.data, r.original); if (src.info) { try { fs.unlinkSync(src.info); } catch {} } log('recovery: no result found; original restored ' + r.original); return 'nothing'; }
  }
  log('recovery: could not settle overwrite of ' + r.original + ' yet (original not found); will retry'); return 'open';
}
function recoverInterrupted(file, ctx) {
  const { undo, saveUndo, recycleFind, log } = ctx;
  const journalFile = () => file;
  let text; try { text = fs.readFileSync(journalFile(), 'utf8'); } catch { return { done: [], open: [], keep: [], leftTmp: [] }; }
  let j; try { j = JSON.parse(text); if (!j || typeof j !== 'object') throw new Error('not an object'); }
  catch (e) {
    const aside = journalFile().replace(/\.json$/, `.unreadable-${Date.now()}.json`);
    try { fs.renameSync(journalFile(), aside); } catch {}
    log('recovery: in-progress record unreadable (' + e.message + '); kept as ' + aside);
    return { done: [], open: ['the record of unfinished work could not be read (kept as ' + path.basename(aside) + ')'], keep: [], leftTmp: [] };
  }
  const done = [], open = [], keep = [];
  const replaces = Array.isArray(j.replace) ? j.replace : [];
  for (let i = 0; i < replaces.length; i++) {
    const r = replaces[i]; let st;
    try { st = settleReplace(r, { undo, saveUndo, recycleFind, log }); } catch (e) { log('recovery failed for ' + (r && r.original) + ': ' + e.message); st = 'open'; }
    if (st === 'done') done.push(path.basename(r.original));
    if (st === 'open') { keep.push(r); open.push(path.basename(String(r.original))); }
    // write progress after every entry, so a crash during recovery resumes where it stopped
    try { writeAtomic(journalFile(), JSON.stringify({ tmp: j.tmp || [], replace: keep.concat(replaces.slice(i + 1)) })); } catch {}
    if (ctx.faultAfterEntry === i) throw new Error('fault: stopped during recovery'); // tests only
  }
  const keepTmp = new Set(keep.filter((r) => r && typeof r.tmp === 'string').map((r) => path.resolve(r.tmp).toLowerCase()));
  const leftTmp = [];
  for (const t of Array.isArray(j.tmp) ? j.tmp : []) {
    const f = typeof t === 'string' ? t : t && t.path, since = typeof t === 'string' ? 0 : t && t.since;
    if (typeof f !== 'string' || !path.isAbsolute(f) || keepTmp.has(path.resolve(f).toLowerCase())) continue;
    if (!fs.existsSync(path.dirname(f))) { leftTmp.push(t); continue; } // drive not there: try again later
    if (ownTemp(f, since)) { try { fs.unlinkSync(f); log('recovery: removed unfinished ' + f); } catch (e) { leftTmp.push(t); } }
  }
  try { if (keep.length || leftTmp.length) writeAtomic(journalFile(), JSON.stringify({ tmp: leftTmp, replace: keep })); else fs.rmSync(journalFile(), { force: true }); } catch {}
  return { done, open, keep, leftTmp };
}
module.exports = { TMP_NAME, lst, ownTemp, writeAtomic, settleReplace, recoverInterrupted };
