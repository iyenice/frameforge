'use strict';
// Crash recovery for overwrites (see main.js, "crash safety"). Pure file work, so it can be tested directly.
const fs = require('fs'), path = require('path');
// Write a small file in one step: write a temp copy, then rename it over the old one. Sync tools (Dropbox,
// OneDrive) and scanners can hold the file for a moment, so a locked write or rename is retried for up to about
// 3 seconds before it gives up; the previous file stays intact meanwhile.
const pauseMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const LOCKED = ['EPERM', 'EBUSY', 'EACCES'];
function writeAtomic(file, text) {
  const t = file + '.tmp';
  for (let i = 0; ; i++) {
    try { const fd = fs.openSync(t, 'w'); try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } fs.renameSync(t, file); return; }
    catch (e) { if (!LOCKED.includes(e.code) || i >= 10) { try { fs.unlinkSync(t); } catch {} throw e; } pauseMs(Math.min(500, 50 * (i + 1))); }
  }
}
const TMP_NAME = /^~ff-\d+-[\w-]+\.\w+$/;
const lst = (f) => { try { return fs.lstatSync(f); } catch { return null; } };
const isFileAt = (f) => { const st = lst(f); return !!st && st.isFile(); };
const sizeOf = (f) => { const st = lst(f); return st && st.isFile() ? st.size : -1; };
// a temp result this app wrote: listed, temp name, a plain file (not a link or folder), changed after the job began
// (10 minutes of leeway for a file server whose clock is behind)
const ownTemp = (f, since) => TMP_NAME.test(path.basename(String(f || ''))) && (() => { const st = lst(f); return !!st && st.isFile() && !st.isSymbolicLink() && st.mtimeMs >= (Number(since) || 0) - 600000; })();
const sameFile = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
function freeName(file) { const ext = path.extname(file), base = file.slice(0, -ext.length); for (let i = 1; i < 1000; i++) { const c = `${base} (${i})${ext}`; if (!lst(c)) return c; } return null; }
// Put a finished file in place without ever replacing a file that is already there, even one another program
// creates at the last moment: a hard link fails if the name exists (atomic on NTFS and most shares), then the temp
// name is removed. Where links are not supported (FAT/exFAT drives, some shares) it falls back to check-then-rename,
// which leaves a window of a few milliseconds. Returns the name actually used.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// opts.exact: never use another name, fail instead (restoring an original); opts.onName(name): called before each try,
// so the caller can record the name before the file appears there.
function placeNoReplace(src, dst, log, opts) {
  const o = opts || {};
  const taken = () => { if (o.exact) throw Object.assign(new Error('a file already exists at ' + dst), { code: 'EEXIST' }); const f = freeName(dst); if (!f) throw new Error('no free name for ' + dst); if (log) log('destination taken, saving as ' + f); dst = f; };
  for (let tries = 0; tries < 1000; tries++) {
    if (lst(dst)) { taken(); continue; }
    if (o.onName) o.onName(dst);
    try { fs.linkSync(src, dst); }
    catch (e) {
      if (e.code === 'EEXIST') { taken(); continue; }
      // no hard links here: last-moment check, then rename (retrying while a scanner holds the file)
      for (let i = 0; ; i++) {
        if (lst(dst)) { taken(); break; }
        try { fs.renameSync(src, dst); return dst; }
        catch (e2) {
          if (e2.code === 'EXDEV') { fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL); fs.unlinkSync(src); return dst; }
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(e2.code) || i >= 6) throw e2;
          pause(80 * (i + 1));
        }
      }
      continue;
    }
    for (let i = 0; ; i++) { try { fs.unlinkSync(src); break; } catch (e) { if (i >= 6) { if (log) log('placed, but the temp name could not be removed: ' + src); break; } pause(80 * (i + 1)); } }
    return dst;
  }
  throw new Error('no free name for ' + dst);
}
function undoHas(undo, r, placed) { return undo.entries.some((e) => e.at === r.at && sameFile(e.placed, placed)); }
function addUndo(ctx, r, placed, where, backup) { if (!undoHas(ctx.undo, r, placed)) ctx.undo.entries.push({ original: r.original, placed, size: r.size, at: r.at, where, ...(r.origSize >= 0 ? { origSize: r.origSize } : {}), ...(backup ? { backup } : {}) }); return ctx.saveUndo() !== false; }
// one interrupted overwrite; returns 'done', 'nothing' (original was never moved) or 'open' (try again later)
function settleReplace(r, ctx) {
  const { log, recycleFind } = ctx;
  if (!r || typeof r.original !== 'string' || typeof r.final !== 'string' || typeof r.tmp !== 'string' || ![r.original, r.final, r.tmp].every((x) => path.isAbsolute(x))) return 'nothing';
  // a drive that stays away for a month (or a record that cannot be settled after a few starts) is given up on,
  // so the same notice does not come back at every start; the log keeps the details
  const MONTH = 30 * 86400000;
  if (!fs.existsSync(path.dirname(r.original))) {
    if (Number(r.at) && Date.now() - Number(r.at) > MONTH) { log('recovery: folder still not reachable after 30 days, record dropped: ' + path.dirname(r.original)); return 'gone'; }
    log('recovery: folder not reachable now, will retry: ' + path.dirname(r.original)); return 'open';
  }
  const same = sameFile(r.final, r.original);
  // the checked result: our temp name and timing, or our temp name and exactly the size that was checked
  const tmpOurs = ownTemp(r.tmp, r.tmpSince) || (TMP_NAME.test(path.basename(r.tmp)) && (() => { const st = lst(r.tmp); return !!st && st.isFile() && st.size === r.size; })());
  // where the original went is recorded before it is moved; older records without it fall back to a guess
  const folderCopy = r.backup || path.join(path.dirname(r.original), 'FrameForge originals', path.basename(r.original));
  const where = r.where || (isFileAt(folderCopy) ? 'folder' : 'bin');
  const backup = where === 'folder' ? folderCopy : undefined;
  const backupOk = () => isFileAt(folderCopy) && (r.origSize == null || r.origSize < 0 || sizeOf(folderCopy) === r.origSize);
  const origHere = isFileAt(r.original);
  // the file at the original's place is the original itself (same size and time as when the overwrite began)
  const isOriginal = origHere && r.origSize >= 0 && (() => { const st = lst(r.original); return st.size === r.origSize && Math.abs(st.mtimeMs - r.origMtime) < 2; })();
  if (isOriginal) {
    if (tmpOurs) fs.unlinkSync(r.tmp);
    log('recovery: original of ' + r.original + ' is in place; nothing to finish'); return 'nothing';
  }
  // 1. the original never left: drop the unused result (the original is the valid copy). With the same name, a file
  //    there may also be the placed result or someone else's new file: only the size+time fingerprint (above) can tell
  //    it is the original; records without a fingerprint (older versions) keep the old rule
  if (origHere && (!same || (tmpOurs && !(r.origSize >= 0)))) {
    if (tmpOurs) fs.unlinkSync(r.tmp);
    log('recovery: overwrite of ' + r.original + ' had not started; original kept'); return 'nothing';
  }
  // 2a. crash between linking the result to its name and removing the temp name: both are the same file
  if (tmpOurs) { const a = lst(r.tmp), b = lst(r.final); if (a && b && b.isFile() && a.ino && a.ino === b.ino && a.dev === b.dev) { fs.unlinkSync(r.tmp); if (!addUndo(ctx, r, r.final, where, backup)) { log('recovery: Undo could not be saved yet; will retry'); return 'open'; } log('recovery: overwrite of ' + r.original + ' was complete; temp name removed'); return 'done'; } }
  // 2. the result is already in place: only Undo may be missing
  if (sizeOf(r.final) === r.size && !tmpOurs) { if (!addUndo(ctx, r, r.final, where, backup)) { log('recovery: Undo could not be saved yet; will retry'); return 'open'; } log('recovery: overwrite of ' + r.original + ' was complete; Undo recorded'); return 'done'; }
  // 3. the checked result still waits in its temp file: put it in place (or beside a file that appeared there)
  if (tmpOurs) {
    const dest = placeNoReplace(r.tmp, r.final, log); r.final = dest; r.where = where; if (backup) r.backup = backup;
    if (!addUndo(ctx, r, dest, where, backup)) { log('recovery: result placed, Undo could not be saved yet; will retry'); return 'open'; }
    log('recovery: finished interrupted overwrite of ' + r.original + ' -> ' + dest); return 'done';
  }
  // 4. no result anywhere: bring the original back
  if (!lst(r.original)) {
    const src = where === 'folder' ? (backupOk() ? { data: folderCopy } : null) : recycleFind(r.original, r.at, r.origSize == null ? -1 : r.origSize, r.size);
    if (src) { placeNoReplace(src.data, r.original, log, { exact: true }); if (src.info) { try { fs.unlinkSync(src.info); } catch {} } log('recovery: no result found; original restored ' + r.original); return 'nothing'; }
  }
  r.tries = (Number(r.tries) || 0) + 1;
  if (r.tries >= 3) { log('recovery: nothing left to finish or restore for ' + r.original + ' after ' + r.tries + ' starts (the Recycle Bin may have been emptied); record dropped'); return 'gone'; }
  log('recovery: could not settle overwrite of ' + r.original + ' yet (original not found); will retry'); return 'open';
}
function recoverInterrupted(file, ctx) {
  const { undo, saveUndo, recycleFind, log } = ctx;
  const journalFile = () => file;
  let text; try { text = fs.readFileSync(journalFile(), 'utf8'); } catch { return { done: [], open: [], keep: [], leftTmp: [], gone: [] }; }
  let j; try { j = JSON.parse(text); if (!j || typeof j !== 'object') throw new Error('not an object'); }
  catch (e) {
    const aside = journalFile().replace(/\.json$/, `.unreadable-${Date.now()}.json`);
    try { fs.renameSync(journalFile(), aside); } catch {}
    log('recovery: in-progress record unreadable (' + e.message + '); kept as ' + aside);
    return { done: [], open: ['the record of unfinished work could not be read (kept as ' + path.basename(aside) + ')'], keep: [], leftTmp: [], gone: [] };
  }
  const done = [], open = [], keep = [], gone = [];
  const replaces = Array.isArray(j.replace) ? j.replace : [];
  for (let i = 0; i < replaces.length; i++) {
    const r = replaces[i]; let st;
    try { st = settleReplace(r, { undo, saveUndo, recycleFind, log }); } catch (e) { log('recovery failed for ' + (r && r.original) + ': ' + e.message); st = 'open'; }
    if (st === 'done') done.push(path.basename(r.original));
    if (st === 'open') { keep.push(r); open.push(path.basename(String(r.original))); }
    if (st === 'gone') gone.push(path.basename(String(r.original)));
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
  return { done, open, keep, leftTmp, gone };
}
module.exports = { TMP_NAME, lst, ownTemp, writeAtomic, freeName, placeNoReplace, settleReplace, recoverInterrupted };
