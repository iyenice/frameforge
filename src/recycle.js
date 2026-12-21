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
  const roots = process.env.FRAMEFORGE_RECYCLE ? [process.env.FRAMEFORGE_RECYCLE] : [path.parse(original).root + '$Recycle.Bin'];
  let best = null; const loose = [];
  for (const root of roots) {
    let sids = []; try { sids = fs.readdirSync(root); } catch { continue; }
    for (const sid of sids) {
      let names = []; try { names = fs.readdirSync(path.join(root, sid)); } catch { continue; }
      for (const nm of names) {
        if (!nm.startsWith('$I')) continue;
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
module.exports = { parseRecycleInfo, recycleFind };
