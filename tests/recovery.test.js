'use strict';
// Crash-recovery matrix on real files (node tests/recovery.test.js). Each case builds the state a crash at that point
// leaves behind, runs recovery (often twice) and checks files, hashes, the in-progress record and Undo entries.
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto'), assert = require('assert');
const R = require('../src/recovery');
let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 3).join('\n      ')); } };
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-recovery-'));
let n = 0;
function world() {
  const d = path.join(ROOT, 'c' + (++n)); const media = path.join(d, 'media'), bin = path.join(d, 'bin'), data = path.join(d, 'data');
  for (const x of [media, bin, data]) fs.mkdirSync(x, { recursive: true });
  const w = { d, media, bin, data, journal: path.join(data, 'in-progress.json'), undo: { entries: [] }, saved: 0, logs: [] };
  w.ctx = { undo: w.undo, saveUndo: () => { w.saved++; }, log: (m) => w.logs.push(m),
    recycleFind: (orig) => { const f = path.join(bin, path.basename(orig)); return fs.existsSync(f) ? { data: f, info: null } : null; } };
  w.file = (name, text, ageMs) => { const f = path.join(media, name); fs.writeFileSync(f, text); if (ageMs) { const tm = new Date(Date.now() - ageMs); fs.utimesSync(f, tm, tm); } return f; };
  w.rec = (r) => fs.writeFileSync(w.journal, JSON.stringify(r));
  w.run = (extra) => R.recoverInterrupted(w.journal, Object.assign({}, w.ctx, extra || {}));
  w.left = () => fs.existsSync(w.journal) ? JSON.parse(fs.readFileSync(w.journal, 'utf8')) : null;
  return w;
}
const ORIG = 'original video bytes ......................................'; // longer than any result below
const RESULT = 'checked result';
const since = () => Date.now() - 60000;

console.log('crash points during an overwrite');
t('crash before the overwrite was recorded: partial result removed, original kept, nothing else', () => {
  const w = world(); const o = w.file('a.mov', ORIG); const tmp = w.file('~ff-1-1.mp4', 'partial');
  w.rec({ tmp: [{ path: tmp, since: since() }], replace: [] });
  const r = w.run();
  assert(!fs.existsSync(tmp)); assert.strictEqual(fs.readFileSync(o, 'utf8'), ORIG); assert.strictEqual(w.left(), null); assert.strictEqual(w.undo.entries.length, 0); assert.deepStrictEqual(r.done, []);
});
t('crash while the record was being written (half-written .tmp, previous record intact): same as above', () => {
  const w = world(); const o = w.file('a.mov', ORIG); const tmp = w.file('~ff-1-1.mp4', 'partial');
  w.rec({ tmp: [{ path: tmp, since: since() }], replace: [] }); fs.writeFileSync(w.journal + '.tmp', '{"tmp":[{"pa');
  w.run();
  assert.strictEqual(fs.readFileSync(o, 'utf8'), ORIG); assert(!fs.existsSync(tmp)); assert.strictEqual(w.left(), null);
});
t('crash after recording, before the original moved: result dropped, original kept, no Undo', () => {
  const w = world(); const o = w.file('a.mov', ORIG); const tmp = w.file('~ff-1-1.mp4', RESULT); const fin = path.join(w.media, 'a.mp4');
  w.rec({ tmp: [{ path: tmp, since: since() }], replace: [{ original: o, tmp, tmpSince: since(), final: fin, size: RESULT.length, at: Date.now() }] });
  w.run();
  assert.strictEqual(fs.readFileSync(o, 'utf8'), ORIG); assert(!fs.existsSync(tmp)); assert(!fs.existsSync(fin)); assert.strictEqual(w.undo.entries.length, 0); assert.strictEqual(w.left(), null);
});
t('same file name (MP4 to MP4), crash before the original moved: original kept', () => {
  const w = world(); const o = w.file('a.mp4', ORIG); const tmp = w.file('~ff-1-1.mp4', RESULT);
  w.rec({ tmp: [], replace: [{ original: o, tmp, tmpSince: since(), final: o, size: RESULT.length, at: Date.now() }] });
  w.run();
  assert.strictEqual(fs.readFileSync(o, 'utf8'), ORIG); assert(!fs.existsSync(tmp)); assert.strictEqual(w.undo.entries.length, 0);
});
for (const route of ['bin', 'folder']) t(`crash after the original moved (${route}): result put in place, Undo recorded; second run changes nothing`, () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); const tmp = w.file('~ff-1-1.mp4', RESULT); const fin = path.join(w.media, 'a.mp4'); const at = Date.now();
  let backup;
  if (route === 'bin') fs.writeFileSync(path.join(w.bin, 'a.mov'), ORIG);
  else { fs.mkdirSync(path.join(w.media, 'FrameForge originals')); backup = path.join(w.media, 'FrameForge originals', 'a.mov'); fs.writeFileSync(backup, ORIG); }
  w.rec({ tmp: [{ path: tmp, since: since() }], replace: [{ original: o, tmp, tmpSince: since(), final: fin, size: RESULT.length, at }] }); // where not yet recorded
  const r = w.run();
  assert.strictEqual(fs.readFileSync(fin, 'utf8'), RESULT); assert(!fs.existsSync(tmp)); assert.deepStrictEqual(r.done, ['a.mov']);
  assert.strictEqual(w.undo.entries.length, 1); assert.strictEqual(w.undo.entries[0].where, route); if (backup) assert.strictEqual(w.undo.entries[0].backup, backup);
  assert.strictEqual(w.left(), null);
  w.rec({ tmp: [{ path: tmp, since: since() }], replace: [{ original: o, tmp, tmpSince: since(), final: fin, size: RESULT.length, at }] }); // record survived (crash before it was removed)
  w.run(); w.run();
  assert.strictEqual(w.undo.entries.length, 1); assert.strictEqual(fs.readFileSync(fin, 'utf8'), RESULT);
});
t('crash after the result was placed, before Undo was written: Undo recorded once, files untouched', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); const fin = w.file('a.mp4', RESULT); const tmp = path.join(w.media, '~ff-1-1.mp4'); fs.writeFileSync(path.join(w.bin, 'a.mov'), ORIG); const at = Date.now();
  w.rec({ tmp: [], replace: [{ original: o, tmp, tmpSince: since(), final: fin, size: RESULT.length, at, where: 'bin' }] });
  w.run(); w.run();
  assert.strictEqual(w.undo.entries.length, 1); assert.strictEqual(fs.readFileSync(fin, 'utf8'), RESULT); assert.strictEqual(fs.readFileSync(path.join(w.bin, 'a.mov'), 'utf8'), ORIG);
});
t('same file name, crash after the result was placed: Undo recorded', () => {
  const w = world(); const o = w.file('a.mp4', RESULT); fs.writeFileSync(path.join(w.bin, 'a.mp4'), ORIG);
  w.rec({ tmp: [], replace: [{ original: o, tmp: path.join(w.media, '~ff-1-1.mp4'), tmpSince: since(), final: o, size: RESULT.length, at: Date.now() }] });
  w.run();
  assert.strictEqual(w.undo.entries.length, 1); assert.strictEqual(fs.readFileSync(o, 'utf8'), RESULT);
});
t('crash during recovery itself (after the first of two): next start finishes the rest, nothing twice', () => {
  const w = world(); const at = Date.now(); const recs = [];
  for (const k of [1, 2]) { fs.writeFileSync(path.join(w.bin, `v${k}.mov`), ORIG); const tmp = w.file(`~ff-1-${k}.mp4`, RESULT); recs.push({ original: path.join(w.media, `v${k}.mov`), tmp, tmpSince: since(), final: path.join(w.media, `v${k}.mp4`), size: RESULT.length, at: at + k }); }
  w.rec({ tmp: recs.map((r) => ({ path: r.tmp, since: since() })), replace: recs });
  assert.throws(() => w.run({ faultAfterEntry: 0 }));
  assert.strictEqual(w.left().replace.length, 1, 'record keeps only the unfinished one');
  w.run();
  for (const k of [1, 2]) assert.strictEqual(fs.readFileSync(path.join(w.media, `v${k}.mp4`), 'utf8'), RESULT);
  assert.strictEqual(w.undo.entries.length, 2); assert.strictEqual(w.left(), null);
});
t('unreadable record: kept aside, reported, no file touched', () => {
  const w = world(); const o = w.file('a.mov', ORIG); const tmp = w.file('~ff-1-1.mp4', RESULT);
  fs.writeFileSync(w.journal, '{"replace":[{"original":');
  const r = w.run();
  assert.strictEqual(fs.readFileSync(o, 'utf8'), ORIG); assert(fs.existsSync(tmp)); assert(!fs.existsSync(w.journal));
  assert.strictEqual(fs.readdirSync(w.data).filter((f) => /unreadable/.test(f)).length, 1); assert(r.open.length === 1);
});

console.log('missing or changed files');
t('temp result missing and nothing placed: original brought back from the bin', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); fs.writeFileSync(path.join(w.bin, 'a.mov'), ORIG);
  w.rec({ tmp: [], replace: [{ original: o, tmp: path.join(w.media, '~ff-1-1.mp4'), tmpSince: since(), final: path.join(w.media, 'a.mp4'), size: RESULT.length, at: Date.now() }] });
  w.run();
  assert.strictEqual(fs.readFileSync(o, 'utf8'), ORIG); assert.strictEqual(w.undo.entries.length, 0); assert.strictEqual(w.left(), null);
});
t('original nowhere, no result (Recycle Bin emptied / failed): kept open, nothing deleted, retried next start', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); const other = w.file('keep me.txt', 'user');
  const rec = { original: o, tmp: path.join(w.media, '~ff-1-1.mp4'), tmpSince: since(), final: path.join(w.media, 'a.mp4'), size: RESULT.length, at: Date.now() };
  w.rec({ tmp: [], replace: [rec] });
  const r1 = w.run(); const r2 = w.run();
  assert.deepStrictEqual(r1.open, ['a.mov']); assert.deepStrictEqual(r2.open, ['a.mov']); assert.strictEqual(w.left().replace.length, 1); assert(fs.existsSync(other));
});
t('destination taken by another file meanwhile, result still in temp, original gone for good: result kept under a free name (never deleted)', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); const fin = w.file('a.mp4', 'somebody else'); const tmp = w.file('~ff-1-1.mp4', RESULT); const h = sha(tmp);
  w.rec({ tmp: [{ path: tmp, since: since() }], replace: [{ original: o, tmp, tmpSince: since(), final: fin, size: RESULT.length, at: Date.now() }] });
  w.run();
  assert.strictEqual(fs.readFileSync(fin, 'utf8'), 'somebody else'); const alt = path.join(w.media, 'a (1).mp4');
  assert(fs.existsSync(alt) && sha(alt) === h, 'the only copy survives'); assert.strictEqual(w.undo.entries[0].placed, alt);
});
t('destination changed by the user, temp gone: their file is left alone and the original comes back beside it', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); const fin = w.file('a.mp4', 'edited by user, different size'); fs.writeFileSync(path.join(w.bin, 'a.mov'), ORIG);
  w.rec({ tmp: [], replace: [{ original: o, tmp: path.join(w.media, '~ff-1-1.mp4'), tmpSince: since(), final: fin, size: RESULT.length, at: Date.now() }] });
  w.run();
  assert.strictEqual(fs.readFileSync(fin, 'utf8'), 'edited by user, different size'); assert.strictEqual(fs.readFileSync(o, 'utf8'), ORIG);
});
t('drive not connected: record and partial files kept for later; nothing else happens', () => {
  const w = world(); const gone = path.join(w.d, 'E-drive', 'Videos');
  const rec = { original: path.join(gone, 'a.mov'), tmp: path.join(gone, '~ff-1-1.mp4'), tmpSince: since(), final: path.join(gone, 'a.mp4'), size: 9, at: Date.now() };
  w.rec({ tmp: [{ path: path.join(gone, '~ff-1-2.mp4'), since: since() }], replace: [rec] });
  const r = w.run();
  assert.deepStrictEqual(r.open, ['a.mov']); const left = w.left(); assert.strictEqual(left.replace.length, 1); assert.strictEqual(left.tmp.length, 1); assert.strictEqual(r.leftTmp.length, 1);
  fs.mkdirSync(gone, { recursive: true }); fs.writeFileSync(path.join(w.bin, 'a.mov'), ORIG); // drive back, original was in the bin, no result
  const r2 = w.run();
  assert.strictEqual(fs.readFileSync(rec.original, 'utf8'), ORIG); assert.deepStrictEqual(r2.open, []); assert.strictEqual(w.left(), null);
});

console.log('only FrameForge temp files are ever removed');
t('a user file with a temp-like name that is not in the record is never touched', () => {
  const w = world(); const u = w.file('~ff-1234-1.mp4', 'user file'); w.rec({ tmp: [], replace: [] });
  w.run(); assert(fs.existsSync(u));
});
t('a listed temp path that already held an older user file is not deleted', () => {
  const w = world(); const u = w.file('~ff-1-1.mp4', 'user file', 3600e3);
  w.rec({ tmp: [{ path: u, since: Date.now() - 1000 }], replace: [] }); w.run(); assert(fs.existsSync(u));
});
t('a listed temp path that is a symbolic link: neither link nor target is removed', () => {
  const w = world(); const target = w.file('precious.mp4', 'precious'); const link = path.join(w.media, '~ff-1-1.mp4'); fs.symlinkSync(target, link);
  w.rec({ tmp: [{ path: link, since: since() }], replace: [] }); w.run();
  assert(fs.lstatSync(link).isSymbolicLink()); assert.strictEqual(fs.readFileSync(target, 'utf8'), 'precious');
});
t('a listed temp path that is a folder is left alone', () => {
  const w = world(); const dir = path.join(w.media, '~ff-1-1.mp4'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'x'), 'y');
  w.rec({ tmp: [{ path: dir, since: since() }], replace: [] }); w.run(); assert(fs.existsSync(path.join(dir, 'x')));
});
t('a listed path without the temp name is never deleted', () => {
  const w = world(); const u = w.file('holiday.mp4', 'user'); w.rec({ tmp: [{ path: u, since: since() }], replace: [] }); w.run(); assert(fs.existsSync(u));
});
t('the temp file of an overwrite that is still open is kept (it may be the only copy)', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); const fin = path.join(w.media, 'a.mp4'); const tmp = w.file('~ff-1-1.mp4', RESULT);
  // result is only in temp; final missing; but rename fails because the folder is read-only? simulate "open" by a destination dir problem:
  const rec = { original: o, tmp, tmpSince: since(), final: fin, size: RESULT.length, at: Date.now() };
  w.rec({ tmp: [{ path: tmp, since: since() }], replace: [rec] });
  const realRename = fs.renameSync, realLink = fs.linkSync, busy = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  fs.renameSync = (a, b) => (a === tmp ? busy() : realRename(a, b)); fs.linkSync = (a, b) => (a === tmp ? busy() : realLink(a, b));
  try { w.run(); } finally { fs.renameSync = realRename; fs.linkSync = realLink; }
  assert(fs.existsSync(tmp), 'temp kept'); assert.strictEqual(w.left().replace.length, 1);
});
t('odd records (wrong types, missing fields) are ignored without harm', () => {
  const w = world(); const u = w.file('a.mov', ORIG);
  w.rec({ tmp: [42, null, { path: 7 }, 'relative/~ff-1-1.mp4'], replace: [null, 5, { original: 3 }, { original: u }] });
  w.run(); assert.strictEqual(fs.readFileSync(u, 'utf8'), ORIG);
});
console.log('review findings (regressions)');
t('an older file of the same name in "FrameForge originals" is never mistaken for this original', () => {
  const w = world(); const o = path.join(w.media, 'IMG_0001.MOV'); const keep = path.join(w.media, 'FrameForge originals'); fs.mkdirSync(keep);
  const stale = path.join(keep, 'IMG_0001.MOV'); fs.writeFileSync(stale, 'an older, different video'); const hs = sha(stale);
  fs.writeFileSync(path.join(w.bin, 'IMG_0001.MOV'), ORIG);
  w.rec({ tmp: [], replace: [{ original: o, tmp: path.join(w.media, '~ff-1-1.mp4'), tmpSince: since(), final: path.join(w.media, 'IMG_0001.mp4'), size: RESULT.length, at: Date.now(), where: 'bin', origSize: ORIG.length, origMtime: 1 }] });
  w.run();
  assert.strictEqual(fs.readFileSync(o, 'utf8'), ORIG, 'the real original came back from the bin'); assert.strictEqual(sha(stale), hs, 'the older file is untouched');
  const w2 = world(); const o2 = path.join(w2.media, 'IMG_0001.MOV'); fs.mkdirSync(path.join(w2.media, 'FrameForge originals')); fs.writeFileSync(path.join(w2.media, 'FrameForge originals', 'IMG_0001.MOV'), 'older');
  const tmp = w2.file('~ff-1-1.mp4', RESULT);
  w2.rec({ tmp: [], replace: [{ original: o2, tmp, tmpSince: since(), final: path.join(w2.media, 'IMG_0001.mp4'), size: RESULT.length, at: Date.now(), where: 'bin', origSize: ORIG.length, origMtime: 1 }] });
  w2.run();
  assert.strictEqual(w2.undo.entries[0].where, 'bin'); assert(!w2.undo.entries[0].backup, 'Undo does not point at the older file');
});
t('recorded "originals folder" copy with the wrong size is not moved back as the original', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); fs.mkdirSync(path.join(w.media, 'FrameForge originals')); const b = path.join(w.media, 'FrameForge originals', 'a.mov'); fs.writeFileSync(b, 'not it');
  w.rec({ tmp: [], replace: [{ original: o, tmp: path.join(w.media, '~ff-1-1.mp4'), tmpSince: since(), final: path.join(w.media, 'a.mp4'), size: 5, at: Date.now(), where: 'folder', backup: b, origSize: ORIG.length, origMtime: 1 }] });
  const r = w.run(); assert(fs.existsSync(b) && !fs.existsSync(o)); assert.deepStrictEqual(r.open, ['a.mov']);
});
t('same file name, original already moved back (crash right after a restore): settled, no false Undo', () => {
  const w = world(); const o = w.file('a.mp4', ORIG); const st = fs.statSync(o);
  w.rec({ tmp: [], replace: [{ original: o, tmp: path.join(w.media, '~ff-1-1.mp4'), tmpSince: since(), final: o, size: ORIG.length, at: Date.now(), where: 'bin', origSize: st.size, origMtime: st.mtimeMs }] });
  const r = w.run(); assert.strictEqual(w.undo.entries.length, 0); assert.deepStrictEqual(r.open, []); assert.strictEqual(w.left(), null); assert.strictEqual(fs.readFileSync(o, 'utf8'), ORIG);
});
t('file server clock behind: the checked result is still recognised by its size and put in place', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); fs.writeFileSync(path.join(w.bin, 'a.mov'), ORIG);
  const tmp = w.file('~ff-1-1.mp4', RESULT, 30 * 60e3); // half an hour "older" than the job
  w.rec({ tmp: [], replace: [{ original: o, tmp, tmpSince: Date.now(), final: path.join(w.media, 'a.mp4'), size: RESULT.length, at: Date.now(), where: 'bin' }] });
  w.run(); assert.strictEqual(fs.readFileSync(path.join(w.media, 'a.mp4'), 'utf8'), RESULT); assert.strictEqual(w.undo.entries.length, 1);
});
console.log('final placement never replaces a file');
for (const links of [true, false]) t(`file already at the destination is kept, result gets a free name (${links ? 'hard links' : 'no hard links: FAT/exFAT'})`, () => {
  const w = world(); const dst = w.file('a.mp4', 'someone else'); const tmp = w.file('~ff-1-1.mp4', RESULT);
  const real = fs.linkSync; if (!links) fs.linkSync = () => { throw Object.assign(new Error('not supported'), { code: 'EPERM' }); };
  let used; try { used = R.placeNoReplace(tmp, dst); } finally { fs.linkSync = real; }
  assert.strictEqual(fs.readFileSync(dst, 'utf8'), 'someone else'); assert.strictEqual(used, path.join(w.media, 'a (1).mp4'));
  assert.strictEqual(fs.readFileSync(used, 'utf8'), RESULT); assert(!fs.existsSync(tmp));
});
t('file created by another program between the check and the move (race) is kept', () => {
  const w = world(); const dst = path.join(w.media, 'a.mp4'); const tmp = w.file('~ff-1-1.mp4', RESULT);
  const realL = fs.lstatSync; let first = true;
  fs.lstatSync = (f, ...a) => { if (f === dst && first) { first = false; fs.writeFileSync(dst, 'raced in'); throw Object.assign(new Error('x'), { code: 'ENOENT' }); } return realL(f, ...a); }; // the check sees nothing, then the file appears
  let used; try { used = R.placeNoReplace(tmp, dst); } finally { fs.lstatSync = realL; }
  assert.strictEqual(fs.readFileSync(dst, 'utf8'), 'raced in'); assert.notStrictEqual(used, dst); assert.strictEqual(fs.readFileSync(used, 'utf8'), RESULT);
});
t('recovery placing a result also never replaces a file that appeared (hard link path)', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); const fin = w.file('a.mp4', 'user'); const tmp = w.file('~ff-1-1.mp4', RESULT);
  w.rec({ tmp: [], replace: [{ original: o, tmp, tmpSince: since(), final: fin, size: RESULT.length, at: Date.now(), where: 'bin' }] });
  w.run(); assert.strictEqual(fs.readFileSync(fin, 'utf8'), 'user'); assert.strictEqual(fs.readFileSync(path.join(w.media, 'a (1).mp4'), 'utf8'), RESULT);
});
t('crash after the result was linked into place but before the temp name was removed: no duplicate, one Undo', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); const tmp = w.file('~ff-1-1.mp4', RESULT); const fin = path.join(w.media, 'a.mp4'); fs.linkSync(tmp, fin); fs.writeFileSync(path.join(w.bin, 'a.mov'), ORIG);
  w.rec({ tmp: [], replace: [{ original: o, tmp, tmpSince: since(), final: fin, size: RESULT.length, at: Date.now(), where: 'bin' }] });
  w.run(); assert.deepStrictEqual(fs.readdirSync(w.media).sort(), ['a.mp4']); assert.strictEqual(w.undo.entries.length, 1);
});
t('restoring an original never replaces a file now at its name (exact placement fails instead)', () => {
  const w = world(); const src = w.file('orig-copy.mov', ORIG); const dst = w.file('a.mov', 'new file');
  assert.throws(() => R.placeNoReplace(src, dst, null, { exact: true })); assert.strictEqual(fs.readFileSync(dst, 'utf8'), 'new file'); assert(fs.existsSync(src));
});
console.log('saves while a sync tool holds the file');
t('settings, Undo and record saves retry while the file is briefly locked (Dropbox), then succeed', () => {
  const w = world(); const f = path.join(w.data, 'last-replace.json'); fs.writeFileSync(f, 'old');
  const real = fs.renameSync; let n = 0;
  fs.renameSync = (a, b) => { if (b === f && n++ < 4) throw Object.assign(new Error('locked'), { code: 'EPERM' }); return real(a, b); };
  try { R.writeAtomic(f, 'new'); } finally { fs.renameSync = real; }
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'new'); assert(!fs.existsSync(f + '.tmp')); assert.strictEqual(n, 5);
});
t('a file locked for good: the save fails after retrying and the previous file stays intact', () => {
  const w = world(); const f = path.join(w.data, 'settings.json'); fs.writeFileSync(f, 'old');
  const real = fs.renameSync; fs.renameSync = () => { throw Object.assign(new Error('locked'), { code: 'EPERM' }); };
  try { assert.throws(() => R.writeAtomic(f, 'new')); } finally { fs.renameSync = real; }
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'old'); assert(!fs.existsSync(f + '.tmp'));
});
t('Undo cannot be saved during recovery: the record is kept and the next start records Undo once', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); const tmp = w.file('~ff-1-1.mp4', RESULT); fs.writeFileSync(path.join(w.bin, 'a.mov'), ORIG);
  w.rec({ tmp: [], replace: [{ original: o, tmp, tmpSince: since(), final: path.join(w.media, 'a.mp4'), size: RESULT.length, at: Date.now(), where: 'bin' }] });
  const r1 = w.run({ saveUndo: () => false });
  assert.deepStrictEqual(r1.open, ['a.mov']); assert.strictEqual(w.left().replace.length, 1); assert(fs.existsSync(path.join(w.media, 'a.mp4')));
  w.undo.entries.length = 0; const r2 = w.run();
  assert.deepStrictEqual(r2.done, ['a.mov']); assert.strictEqual(w.undo.entries.length, 1); assert.strictEqual(w.left(), null);
});
console.log('mutation-found gaps');
t('same file name: a result that happens to have the original size is not mistaken for the original (time differs)', () => {
  const w = world(); const o = w.file('a.mp4', 'R'.repeat(ORIG.length), 0); fs.writeFileSync(path.join(w.bin, 'a.mp4'), ORIG); // the placed result: same size as the original, newer time
  w.rec({ tmp: [], replace: [{ original: o, tmp: path.join(w.media, '~ff-1-1.mp4'), tmpSince: since(), final: o, size: ORIG.length, at: Date.now(), where: 'bin', origSize: ORIG.length, origMtime: Date.now() - 3600e3 }] });
  const r = w.run(); assert.deepStrictEqual(r.done, ['a.mp4'], 'treated as a finished overwrite'); assert.strictEqual(w.undo.entries.length, 1, 'Undo recorded');
});
t('a new file now sits at the original name, no result anywhere: it is not replaced by the original from the bin', () => {
  const w = world(); const o = w.file('a.mov', 'a new file the user made', 0); fs.writeFileSync(path.join(w.bin, 'a.mov'), ORIG);
  w.rec({ tmp: [], replace: [{ original: o, tmp: path.join(w.media, '~ff-1-1.mp4'), tmpSince: since(), final: path.join(w.media, 'a.mp4'), size: RESULT.length, at: Date.now(), where: 'bin', origSize: ORIG.length, origMtime: 1 }] });
  w.run(); assert.strictEqual(fs.readFileSync(o, 'utf8'), 'a new file the user made'); assert(fs.existsSync(path.join(w.bin, 'a.mov')), 'original stays safe in the bin');
});
t('a file created at the original name at the very moment of restore (race) is not replaced', () => {
  const w = world(); const o = path.join(w.media, 'a.mov'); fs.writeFileSync(path.join(w.bin, 'a.mov'), ORIG);
  w.rec({ tmp: [], replace: [{ original: o, tmp: path.join(w.media, '~ff-1-1.mp4'), tmpSince: since(), final: path.join(w.media, 'a.mp4'), size: RESULT.length, at: Date.now(), where: 'bin', origSize: ORIG.length, origMtime: 1 }] });
  const realL = fs.linkSync, realR = fs.renameSync; let raced = false;
  const race = () => { if (!raced) { raced = true; fs.writeFileSync(o, 'raced in'); } };
  fs.linkSync = (a, b) => { if (b === o) race(); return realL(a, b); }; fs.renameSync = (a, b) => { if (b === o) race(); return realR(a, b); };
  try { w.run(); } finally { fs.linkSync = realL; fs.renameSync = realR; }
  assert.strictEqual(fs.readFileSync(o, 'utf8'), 'raced in'); assert(fs.existsSync(path.join(w.bin, 'a.mov')), 'original still safe in the bin');
});
console.log('second independent audit');
t('same name: crash after the result was linked into place, temp name still there: finished, Undo recorded, result kept', () => {
  const w = world(); const o = path.join(w.media, 'a.mp4'); const tmp = w.file('~ff-1-1.mp4', RESULT); fs.linkSync(tmp, o); fs.writeFileSync(path.join(w.bin, 'a.mp4'), ORIG);
  w.rec({ tmp: [], replace: [{ original: o, tmp, tmpSince: since(), final: o, size: RESULT.length, at: Date.now(), where: 'bin', origSize: ORIG.length, origMtime: 1 }] });
  const r = w.run(); assert.deepStrictEqual(r.done, ['a.mp4']); assert.strictEqual(w.undo.entries.length, 1); assert.strictEqual(fs.readFileSync(o, 'utf8'), RESULT); assert(!fs.existsSync(tmp));
});
t('same name: another program made a file at the name after the original was trashed: the checked result is kept, not deleted', () => {
  const w = world(); const o = w.file('a.mp4', 'another program', 0); const tmp = w.file('~ff-1-1.mp4', RESULT); fs.writeFileSync(path.join(w.bin, 'a.mp4'), ORIG);
  w.rec({ tmp: [], replace: [{ original: o, tmp, tmpSince: since(), final: o, size: RESULT.length, at: Date.now(), where: 'bin', origSize: ORIG.length, origMtime: 1 }] });
  w.run(); assert.strictEqual(fs.readFileSync(o, 'utf8'), 'another program'); assert.strictEqual(fs.readFileSync(path.join(w.media, 'a (1).mp4'), 'utf8'), RESULT, 'result saved beside it'); assert.strictEqual(w.undo.entries.length, 1);
});
t('Recycle Bin lookup takes the original by its size, not a later file deleted from the same path', () => {
  const { recycleFind } = require('../src/recycle');
  const bin = fs.mkdtempSync(path.join(ROOT, 'bin-')); const sid = path.join(bin, 'S-1'); fs.mkdirSync(sid);
  const orig = 'C:\\Videos\\clip.mp4';
  const info = (p, size, t) => { const pb = Buffer.from(p + '\0', 'utf16le'); const b = Buffer.alloc(28 + pb.length); b.writeBigInt64LE(2n, 0); b.writeBigInt64LE(BigInt(size), 8); b.writeBigInt64LE(BigInt(t + 11644473600000) * 10000n, 16); b.writeUInt32LE(pb.length / 2, 24); pb.copy(b, 28); return b; };
  const t0 = Date.now();
  fs.writeFileSync(path.join(sid, '$IAAA.mp4'), info(orig, 1000, t0 + 1000)); fs.writeFileSync(path.join(sid, '$RAAA.mp4'), Buffer.alloc(1000, 1)); // the original
  fs.writeFileSync(path.join(sid, '$IBBB.mp4'), info(orig, 400, t0 + 9000)); fs.writeFileSync(path.join(sid, '$RBBB.mp4'), Buffer.alloc(400, 2)); // the result, deleted later
  process.env.FRAMEFORGE_RECYCLE = bin;
  try { const hit = recycleFind(orig, t0, 1000); assert(hit && hit.data.endsWith('$RAAA.mp4'), 'found the original, not the newer result'); assert.strictEqual(recycleFind(orig, t0, 999), null, 'nothing when no size matches'); }
  finally { delete process.env.FRAMEFORGE_RECYCLE; }
});
t('Recycle Bin: when no entry has the exact size, a single entry that is not the result is accepted; the result never is', () => {
  const { recycleFind } = require('../src/recycle');
  const bin = fs.mkdtempSync(path.join(ROOT, 'bin2-')); const sid = path.join(bin, 'S-1'); fs.mkdirSync(sid);
  const orig = 'C:\\Videos\\clip.mp4';
  const info = (p, size, t) => { const pb = Buffer.from(p + '\0', 'utf16le'); const b = Buffer.alloc(28 + pb.length); b.writeBigInt64LE(2n, 0); b.writeBigInt64LE(BigInt(size), 8); b.writeBigInt64LE(BigInt(t + 11644473600000) * 10000n, 16); b.writeUInt32LE(pb.length / 2, 24); pb.copy(b, 28); return b; };
  const t0 = Date.now(); process.env.FRAMEFORGE_RECYCLE = bin;
  try {
    fs.writeFileSync(path.join(sid, '$IAAA.mp4'), info(orig, 1004, t0 + 1000)); fs.writeFileSync(path.join(sid, '$RAAA.mp4'), Buffer.alloc(1000));
    assert(recycleFind(orig, t0, 1000, 400), 'size recorded slightly differently: still found');
    fs.writeFileSync(path.join(sid, '$IBBB.mp4'), info(orig, 400, t0 + 9000)); fs.writeFileSync(path.join(sid, '$RBBB.mp4'), Buffer.alloc(400));
    const h = recycleFind(orig, t0, 1000, 400); assert(h && h.data.endsWith('$RAAA.mp4'), 'never the result (400 bytes)');
    fs.rmSync(path.join(sid, '$IAAA.mp4')); fs.rmSync(path.join(sid, '$RAAA.mp4'));
    assert.strictEqual(recycleFind(orig, t0, 1000, 400), null, 'only the result left: nothing is restored');
  } finally { delete process.env.FRAMEFORGE_RECYCLE; }
});

console.log('Recycle Bin limits');
t('registry values read: limit in MB, bin switched off', () => {
  const { parseBinReg } = require('../src/recycle');
  const a = parseBinReg('\r\nHKEY_CURRENT_USER\\...\\{abc}\r\n    MaxCapacity    REG_DWORD    0x1f40\r\n    NukeOnDelete    REG_DWORD    0x0\r\n');
  assert.deepStrictEqual(a, { max: 8000 * 1048576, nuke: false });
  assert.strictEqual(parseBinReg('    NukeOnDelete    REG_DWORD    0x1').nuke, true);
  assert.strictEqual(parseBinReg('').max, null);
});
t('an original that cannot stay in the bin until Undo is not put there', () => {
  const { binDecision } = require('../src/recycle');
  const GB = 1073741824, lim = { max: 10 * GB, nuke: false };
  assert.strictEqual(binDecision(lim, 0, 2 * GB).bin, true, 'fits');
  assert.match(binDecision(lim, 0, 9.5 * GB).why, /too large/, 'one file bigger than the bin');
  assert.match(binDecision(lim, 8 * GB, 1.5 * GB).why, /all the originals/, 'the batch would push its own originals out');
  assert.match(binDecision({ max: 10 * GB, nuke: true }, 0, 1).why, /switched off/);
  assert.strictEqual(binDecision(null, 0, 100 * GB).bin, true, 'unknown limits: bin (and the result is checked afterwards)');
});

console.log('records that cannot be settled');
t('an overwrite whose original and result are both gone is given up after 3 starts, not reported forever', () => {
  const w = world(); const orig = path.join(w.media, 'gone.mov');
  w.rec({ tmp: [], replace: [{ original: orig, final: path.join(w.media, 'gone.mp4'), tmp: path.join(w.media, '~ff-9-9.mp4'), size: 10, at: Date.now() - 60000, where: 'bin', origSize: 50, origMtime: 1 }] });
  assert.strictEqual(w.run().open.length, 1); assert.strictEqual(w.run().open.length, 1);
  const r3 = w.run(); assert.strictEqual(r3.open.length, 0); assert.deepStrictEqual(r3.gone, ['gone.mov']);
  assert.strictEqual(w.left(), null, 'record removed');
  assert.strictEqual(w.run().gone.length, 0, 'and not reported again');
});
t('a drive that is away keeps its record for 30 days, then it is dropped', () => {
  const w = world(); const orig = path.join(w.d, 'unplugged', 'x.mov');
  const rec = (age) => w.rec({ tmp: [], replace: [{ original: orig, final: orig.replace('.mov', '.mp4'), tmp: path.join(w.d, 'unplugged', '~ff-1-1.mp4'), size: 1, at: Date.now() - age, where: 'bin' }] });
  rec(5 * 86400000); assert.strictEqual(w.run().open.length, 1, 'recent: kept for when the drive is back');
  rec(31 * 86400000); const r = w.run(); assert.deepStrictEqual(r.gone, ['x.mov']); assert.strictEqual(w.left(), null);
});

t('Recycle Bin space counts only originals the bin still holds (emptying the bin frees it again)', () => {
  const { binHeld } = require('../src/recycle');
  const bin = fs.mkdtempSync(path.join(ROOT, 'held-')); const sid = path.join(bin, 'S-1'); fs.mkdirSync(sid);
  const info = (p, size, t) => { const pb = Buffer.from(p + '\0', 'utf16le'); const b = Buffer.alloc(28 + pb.length); b.writeBigInt64LE(2n, 0); b.writeBigInt64LE(BigInt(size), 8); b.writeBigInt64LE(BigInt(t + 11644473600000) * 10000n, 16); b.writeUInt32LE(pb.length / 2, 24); pb.copy(b, 28); return b; };
  const t0 = Date.now();
  const put = (id, p, size) => { fs.writeFileSync(path.join(sid, '$I' + id + '.mov'), info(p, size, t0 + 1000)); fs.writeFileSync(path.join(sid, '$R' + id + '.mov'), 'x'); };
  put('A', 'C:\\V\\a.mov', 3000); put('B', 'C:\\V\\b.mov', 5000);
  const e = [{ original: 'C:\\V\\a.mov', origSize: 3000, at: t0 }, { original: 'C:\\V\\b.mov', origSize: 5000, at: t0 }, { original: 'C:\\V\\c.mov', origSize: 7000, at: t0 }];
  process.env.FRAMEFORGE_RECYCLE = bin;
  try {
    assert.strictEqual(binHeld(e, 'C:\\'), 8000, 'c.mov is no longer in the bin');
    fs.rmSync(path.join(sid, '$RA.mov')); fs.rmSync(path.join(sid, '$IA.mov'));
    assert.strictEqual(binHeld(e, 'C:\\'), 5000, 'emptied item no longer counts');
    assert.strictEqual(binHeld([], 'C:\\'), 0);
  } finally { delete process.env.FRAMEFORGE_RECYCLE; }
  assert.strictEqual(binHeld(e, path.join(ROOT, 'no-such-drive')), 15000, 'bin unreadable: every entry counts (safe side)');
});
console.log(`${pass} passed, ${fail} failed`); fs.rmSync(ROOT, { recursive: true, force: true }); process.exit(fail ? 1 : 0);
