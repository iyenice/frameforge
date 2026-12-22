'use strict';
const fs = require('fs');
const path = require('path');
// Windows Recycle Bin: every deleted file is a pair, $I<id> (original path, size, time) and $R<id> (the file itself).
function parseRecycleInfo(buf) {
  if (buf.length < 28) return null;
  const ver = Number(buf.readBigInt64LE(0)), size = Number(buf.readBigInt64LE(8));
  const time = Number(buf.readBigInt64LE(16) / 10000n) - 11644473600000; // FILETIME -> ms since 1970
  let p;
  if (ver === 2) { const n = buf.readUInt32LE(24); p = n > 0 ? buf.slice(28, 28 + n * 2).toString('utf16le') : ''; }
  else p = buf.slice(24, 24 + 520).toString('utf16le');
  return { path: p.replace(/\0.*$/, ''), size, time };
}
// size (when known): the original's size in bytes, so a later file deleted from the same path is never taken for it.
// notSize: the converted result's size; if no entry has exactly the original's size (the Bin can record a different size,
// e.g. for cloud placeholders), a single entry that is clearly not the result is accepted.
function recycleFind(original, since, size, notSize) {
  const norm = (s) => String(s || '').replace(/^\\\\\?\\/, '').replace(/\//g, '\\').toLowerCase();
  const want = norm(original);
  const wantExt = path.extname(String(original || '')).toLowerCase();
  const roots = process.env.FRAMEFORGE_RECYCLE ? [process.env.FRAMEFORGE_RECYCLE] : [path.parse(original).root + '$Recycle.Bin'];
  let best = null; const loose = [];
  for (const root of roots) {
    let sids = []; try { sids = fs.readdirSync(root); } catch { continue; }
    for (const sid of sids) {
      let names = []; try { names = fs.readdirSync(path.join(root, sid)); } catch { continue; }
      for (const nm of names) {
        if (!nm.startsWith('$I') || path.extname(nm).toLowerCase() !== wantExt) continue; // the bin keeps the extension: skip the rest unread
        let info; try { info = parseRecycleInfo(fs.readFileSync(path.join(root, sid, nm))); } catch { continue; }
        if (!info || norm(info.path) !== want || info.time < since - 5000) continue;
        if (size >= 0 && info.size !== size) { if (notSize >= 0 && info.size !== notSize) loose.push({ info: path.join(root, sid, nm), data: path.join(root, sid, '$R' + nm.slice(2)), time: info.time }); continue; }
        const data = path.join(root, sid, '$R' + nm.slice(2));
        if (fs.existsSync(data) && (!best || info.time > best.time)) best = { info: path.join(root, sid, nm), data, time: info.time };
      }
    }
  }
  if (!best && loose.length === 1 && fs.existsSync(loose[0].data)) best = loose[0];
  return best;
}
// How much the Recycle Bin of a drive holds. Windows sends a file that does not fit to nowhere: with no dialog
// (as here) a file larger than the limit is deleted for good, and a batch larger than the limit pushes its own
// earliest originals out. Returns { max: bytes or null when unknown, nuke: true when the bin is switched off }.
function parseBinReg(text) {
  const num = (k) => { const m = new RegExp(k + '\\s+REG_DWORD\\s+0x([0-9a-f]+)', 'i').exec(text || ''); return m ? parseInt(m[1], 16) : null; };
  const mb = num('MaxCapacity'), nuke = num('NukeOnDelete');
  return { max: mb != null ? mb * 1048576 : null, nuke: nuke === 1 };
}
async function binLimits(file, run) {
  if (process.env.FRAMEFORGE_BIN_LIMITS) { try { return JSON.parse(process.env.FRAMEFORGE_BIN_LIMITS); } catch { return null; } } // tests only
  if (process.platform !== 'win32') return null;
  const root = path.parse(file).root;
  if (!/^[a-z]:\\$/i.test(root)) return null; // network shares have no Recycle Bin (the originals folder is used there)
  const mv = await run('mountvol', [root, '/L'], 5000);
  const guid = /\{[0-9a-f-]+\}/i.exec(mv.stdout || '');
  let lim = { max: null, nuke: false };
  if (guid) {
    const r = await run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\' + guid[0]], 5000);
    if (r.ok) lim = parseBinReg(r.stdout);
  }
  if (lim.max == null) { try { const st = fs.statfsSync(root); lim.max = Math.floor(st.blocks * st.bsize * 0.05); lim.guess = true; } catch {} } // Windows' default is about 5 % of the drive
  return lim;
}
// Can this original go to the Recycle Bin and stay there until Undo? used: bytes this batch already put in that bin.
// A margin of 10 % stays free, because other programs may delete files meanwhile.
function binDecision(lim, used, size) {
  if (!lim) return { bin: true };
  if (lim.nuke) return { bin: false, why: 'the Recycle Bin is switched off for this drive' };
  if (lim.max != null && (used || 0) + size > lim.max * 0.9) return { bin: false, why: size > lim.max * 0.9 ? 'the original is too large for the Recycle Bin' : 'the Recycle Bin is too small for all the originals of this batch' };
  return { bin: true };
}
// Bytes of these Undo entries' originals that are still in the Recycle Bin (one read of the bin for all of them).
// Originals the user has since removed from the bin no longer count. Where the bin cannot be read, every entry counts.
function binHeld(entries, root) {
  if (!entries.length) return 0;
  const norm = (s) => String(s || '').replace(/^\\\\\?\\/, '').replace(/\//g, '\\').toLowerCase();
  const binDir = process.env.FRAMEFORGE_RECYCLE || path.join(root, '$Recycle.Bin');
  let sids; try { sids = fs.readdirSync(binDir); } catch { return entries.reduce((a, e) => a + (Number(e.origSize) || 0), 0); }
  const want = new Map(); const exts = new Set();
  for (const e of entries) { const k = norm(e.original); if (!want.has(k)) want.set(k, []); want.get(k).push(e); exts.add(path.extname(k)); }
  let held = 0; const used = new Set();
  for (const sid of sids) {
    let names = []; try { names = fs.readdirSync(path.join(binDir, sid)); } catch { continue; }
    for (const nm of names) {
      if (!nm.startsWith('$I') || !exts.has(path.extname(nm).toLowerCase())) continue;
      let info; try { info = parseRecycleInfo(fs.readFileSync(path.join(binDir, sid, nm))); } catch { continue; }
      const list = info && want.get(norm(info.path)); if (!list) continue;
      const e = list.find((x) => !used.has(x) && Number(x.origSize) === info.size && info.time >= Number(x.at || 0) - 5000);
      if (e && fs.existsSync(path.join(binDir, sid, '$R' + nm.slice(2)))) { used.add(e); held += info.size; }
    }
  }
  return held;
}
module.exports = { parseRecycleInfo, recycleFind, parseBinReg, binLimits, binDecision, binHeld };
