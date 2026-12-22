'use strict';
// startup timing for the log: when Windows started the process, and when this file began to run
const T_LAUNCH = Date.now() - Math.round(process.uptime() * 1000), T_MAIN = Date.now();
const { app, BrowserWindow, ipcMain, dialog, shell, powerSaveBlocker, net, protocol, screen, Menu } = require('electron');
const { pathToFileURL } = require('url');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { lst, writeAtomic, placeNoReplace, recoverInterrupted: recoverJournal } = require('./recovery');
const B = require('./builder');
const { parseProbe, FRAME_SIDE_ARGS, needsFrameSide, applyFrameSide } = require('./probe');
const U = require('./updater');

const APP_VERSION = '1.0.0';
const MEDIA_EXT = new Set(('mp4 m4v mov mkv webm avi wmv flv ts m2ts mts mpg mpeg vob 3gp ogv mxf f4v divx asf dv ' +
  'mp3 m4a aac flac wav ogg opus wma ac3 eac3 dts mka aiff aif').split(' '));
const isWin = process.platform === 'win32';
const exe = (n) => (isWin ? n + '.exe' : n);

// ---------- portable ----------
// Everything FrameForge writes (settings, presets, log, undo list, ffmpeg upgrades, browser cache, temporary
// samples and previews) lives in a "data" folder next to FrameForge.exe, so the app never writes to
// %APPDATA%, %LOCALAPPDATA% or %TEMP%. Only if that folder cannot be written (e.g. Program Files) does it use
// the normal Windows locations. Converted files and originals still go where the user chose.
const PORTABLE = (() => {
  const root = process.env.FRAMEFORGE_DATA || (app.isPackaged ? path.join(path.dirname(process.execPath), 'data') : null);
  if (!root) return null;
  try {
    fs.mkdirSync(root, { recursive: true });
    const probe = path.join(root, '.write-test'); fs.writeFileSync(probe, ''); fs.unlinkSync(probe);
  } catch (e) {
    // an explicitly chosen data folder (tests, a second copy) must never fall back to the real settings and Undo list
    if (process.env.FRAMEFORGE_DATA) { try { process.stderr.write('FRAMEFORGE_DATA not usable: ' + e.message + '\n'); } catch {} process.exit(3); }
    return null;
  }
  // first portable start after an older version: take over its settings and undo list (read only, nothing is deleted)
  const migrated = [];
  try {
    const old = app.getPath('userData');
    if (path.resolve(old) !== path.resolve(root)) for (const n of ['settings.json', 'last-replace.json']) {
      const from = path.join(old, n), to = path.join(root, n);
      if (fs.existsSync(from) && !fs.existsSync(to)) { fs.copyFileSync(from, to); migrated.push(n); }
    }
  } catch {}
  const sub = (n) => { const d = path.join(root, n); try { fs.mkdirSync(d, { recursive: true }); } catch {} return d; };
  app.setPath('userData', root);
  app.setPath('sessionData', sub('browser'));
  app.setPath('crashDumps', sub('crashes'));
  app.setPath('logs', sub('logs'));
  const tmp = sub('temp');
  // Inside Dropbox, keep the throw-away folders (browser cache, temporary samples and previews) out of the sync.
  // Dropbox's own "ignored" marker on Windows is an NTFS stream on the folder; harmless anywhere else.
  if (process.platform === 'win32' && /[\\/]dropbox[\\/ (]/i.test(root + path.sep)) {
    for (const d of [tmp, path.join(root, 'browser')]) { try { fs.writeFileSync(d + ':com.dropbox.ignored', '1'); } catch {} }
  }
  app.setPath('temp', tmp);
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = tmp; // ffmpeg, PowerShell and Chromium helpers too
  return { root, tmp, migrated };
})();
// temporary samples, previews and ffmpeg downloads
const tempDir = () => (PORTABLE ? PORTABLE.tmp : path.join(app.getPath('userData'), 'temp'));

let win = null, T_READY = 0;
let settings = null;
let caps = { ready: false, nvenc: {}, qsv: {}, amf: {}, gpus: [], reasons: {} };
const userDir = () => app.getPath('userData');
const settingsFile = () => path.join(userDir(), 'settings.json');
const logFile = () => path.join(userDir(), 'frameforge.log');

function log(line) { try { fs.appendFileSync(logFile(), `[${new Date().toISOString()}] ${line}\n`); } catch {} }
function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

// ---------- binaries ----------
const ffDir = () => path.join(path.dirname(process.execPath), 'ffmpeg');
const userFfDir = () => path.join(userDir(), 'ffmpeg');
function findBin(name) {
  const cands = [];
  if (process.env.FRAMEFORGE_BIN) cands.push(path.join(process.env.FRAMEFORGE_BIN, exe(name)));
  try { cands.push(path.join(userFfDir(), exe(name))); } catch {} // user-writable auto-upgrade location when exe dir is read-only
  cands.push(path.join(ffDir(), exe(name)));           // the user-replaceable folder next to FrameForge.exe
  cands.push(path.join(process.resourcesPath || '', 'bin', exe(name)));
  cands.push(path.join(__dirname, '..', 'resources', 'bin', exe(name)));
  for (const c of cands) { try { if (fs.statSync(c).isFile()) return c; } catch {} }
  return exe(name); // fall back to PATH
}
let FFMPEG = 'ffmpeg', FFPROBE = 'ffprobe';

function run(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs || 30000, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), err }));
  });
}

// ---------- settings ----------
function loadSettings() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch {}
  settings = { current: Object.assign({}, B.DEFAULTS, s.current || {}), presets: Array.isArray(s.presets) ? s.presets : [], lastFfCheck: s.lastFfCheck || 0, hwCache: s.hwCache || null };
}
function saveSettings() {
  try {
    fs.mkdirSync(userDir(), { recursive: true });
    writeAtomic(settingsFile(), JSON.stringify(settings, null, 1));
  } catch (e) { log('settings save failed: ' + e.message); }
}

// ---------- hardware detection ----------
async function detectHardware(force) {
  const fake = process.env.FRAMEFORGE_FAKE_CAPS; // tests only, e.g. "nvenc:hevc,qsv:h264"
  const out = { ready: true, nvenc: {}, qsv: {}, amf: {}, gpus: [], reasons: {} };
  // what this ffmpeg build contains (it may have been replaced by the user)
  const names = (txt, re) => (txt.match(re) || []).map((l) => l.trim().split(/\s+/)[1]).filter((n) => n !== '=');
  const gpuQuery = isWin && fake == null
    ? run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name)`t$($_.DriverVersion)" }) -join "|"'], 15000)
    : Promise.resolve({ ok: false, stdout: '' });
  const [encs, filts, sdHelp, gpuRes] = await Promise.all([
    run(FFMPEG, ['-hide_banner', '-encoders'], 20000),
    run(FFMPEG, ['-hide_banner', '-filters'], 20000),
    run(FFMPEG, ['-hide_banner', '-h', 'filter=sidedata'], 20000),
    gpuQuery,
  ]);
  if (process.env.FRAMEFORGE_FAKE_FILTER) (out.fakeFilter = process.env.FRAMEFORGE_FAKE_FILTER);
  if (encs.ok) out.enc = names(encs.stdout, /^ [VAS][A-Z.]{5} +\S+/gm);
  // which kinds of per-frame metadata this build can strip (used when HDR is converted to SDR)
  if (sdHelp.ok) { const t = sdHelp.stdout.match(/^\s+[A-Z][A-Z0-9_]{3,}(?=\s)/gm); if (t) out.sidedata = t.map((x) => x.trim()); }
  if (filts.ok) out.filters = names(filts.stdout, /^ [A-Z.]{2,3} +\S+ +\S+->\S+/gm);
  let gpuSig = '';
  if (gpuRes.ok && gpuRes.stdout.trim()) {
    const rows = gpuRes.stdout.trim().split('|').map((x) => x.trim()).filter(Boolean);
    out.gpus = rows.map((r) => r.split('\t')[0].trim()).filter(Boolean);
    gpuSig = rows.join('|');
  }
  if (fake != null) {
    for (const t of fake.split(',').filter(Boolean)) { const [h, c] = t.split(':'); out[h][c] = true; }
  } else {
    let cacheKey = '';
    const probeSig = ['nvenc', 'qsv', 'amf'].map((h) => B.probeArgs(h, 'hevc').join(' ')).join(';');
    try { const st = fs.statSync(FFMPEG); cacheKey = `${APP_VERSION}|${FFMPEG}|${st.size}|${Math.round(st.mtimeMs)}|${gpuSig}|${probeSig}`; } catch {}
    const c = !force && !process.env.FRAMEFORGE_FAKE_FILTER && cacheKey && (!isWin || gpuSig) && settings && settings.hwCache && settings.hwCache.key === cacheKey ? settings.hwCache : null;
    if (c) {
      out.nvenc = Object.assign({}, c.nvenc);
      out.qsv = Object.assign({}, c.qsv);
      out.amf = Object.assign({}, c.amf);
      out.reasons = Object.assign({}, c.reasons);
      log('hardware (cached): ' + JSON.stringify(out));
    } else {
      const encSet = Array.isArray(out.enc) ? new Set(out.enc) : null;
      const tasks = [];
      for (const hw of ['nvenc', 'qsv', 'amf']) {
        for (const codec of ['h264', 'hevc', 'av1']) {
          const encName = codec + '_' + hw;
          if (encSet && !encSet.has(encName)) { out[hw][codec] = false; out.reasons[hw + ':' + codec] = 'not in this ffmpeg build'; continue; }
          tasks.push(run(FFMPEG, B.probeArgs(hw, codec), 20000).then((r) => {
            out[hw][codec] = r.ok;
            if (!r.ok) out.reasons[hw + ':' + codec] = (r.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ') || String(r.err && r.err.message)).slice(0, 400);
          }));
        }
      }
      await Promise.all(tasks);
      if (cacheKey && (!isWin || gpuSig) && !process.env.FRAMEFORGE_FAKE_FILTER && settings) {
        settings.hwCache = { key: cacheKey, nvenc: out.nvenc, qsv: out.qsv, amf: out.amf, reasons: out.reasons };
        saveSettings();
      }
      log('hardware: ' + JSON.stringify(out));
    }
  }
  if (out.fakeFilter && out.filters) out.filters.push(out.fakeFilter);
  caps = out;
  send('caps', caps);
  return caps;
}

// ---------- probing ----------
// Plain-language reasons for the ffmpeg errors people actually meet; the raw text stays in the log and on hover.
function friendlyError(raw, ctx) {
  const t = String(raw || '');
  const where = ctx && ctx.out ? path.dirname(ctx.out) : '';
  if (/No space left on device|ENOSPC|disk full/i.test(t)) return 'The disk is full' + (where ? ' (' + where + ')' : '') + '. Free some space and try again.';
  if (ctx && ctx.input && /Error opening input|No such file or directory/i.test(t) && !fs.existsSync(ctx.input)) return 'The file is no longer there: it was moved, renamed or deleted after it was added.';
  if (/Permission denied|EACCES|EPERM|Read-only file system|EROFS/i.test(t)) return 'FrameForge may not write' + (where ? ' to ' + where : ' there') + ' (read-only folder or no permission). Choose another "Save to" folder.';
  if (/Invalid data found when processing input|moov atom not found|could not find codec parameters/i.test(t)) return 'The file is damaged or not a complete video, so it cannot be converted.';
  if (/Error while opening encoder|OpenEncodeSession|No capable devices|Cannot load nvcuda|Device creation failed|MFX|unsupported device/i.test(t)) return 'None of the encoders could convert this file (the graphics card refused and the fallback failed too). Details are in the log.';
  if (/Conversion failed|ffmpeg wrote no output/i.test(t)) return 'ffmpeg stopped without making a result. Details are in the log.';
  return null;
}
// while new ffmpeg files are being moved into place, ffprobe is briefly missing: wait instead of failing the file
let swapEnd = null;
const swapIdle = () => (swapping && swapEnd ? swapEnd : Promise.resolve());
async function probeFile(file) {
  await swapIdle();
  const r = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], 60000);
  if (!r.ok) {
    let size = -1; try { size = fs.statSync(file).size; } catch {}
    if (size === 0) return { error: 'This file is empty (0 bytes).' };
    const why = ((r.stderr.trim().split(/\r?\n/).pop() || '').split(': ').pop() || 'unknown format').slice(0, 120);
    return { error: /Invalid data found/i.test(why) ? 'Not a video or audio file FrameForge can read.' : 'ffmpeg cannot read this file (' + why + ')' };
  }
  let j; try { j = JSON.parse(r.stdout); } catch { return { error: 'Cannot read this file' }; }
  const p = parseProbe(j);
  if (needsFrameSide(p)) { const f = await run(FFPROBE, [...FRAME_SIDE_ARGS, file], 30000); if (f.ok) { try { applyFrameSide(p, JSON.parse(f.stdout)); } catch {} } }
  return p;
}

function expand(paths) {
  const files = [];
  const walk = (d, depth) => {
    let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const e of ents) {
      if (e.name.startsWith('.') || e.name === '@eaDir' || e.name === '#recycle') continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) { const low = e.name.toLowerCase(); if (depth < 8 && low !== 'converted' && low !== 'frameforge originals') walk(f, depth + 1); }
      else if (MEDIA_EXT.has(path.extname(e.name).slice(1).toLowerCase())) files.push(f);
    }
  };
  for (const p of paths) {
    let st; try { st = fs.statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, 0); else files.push(p);
  }
  return [...new Set(files)];
}

let nextId = 1;
const WAIT_FF = 'Waiting for ffmpeg to finish installing; this file is read as soon as it is ready.';
async function addPaths(paths) {
  const files = expand(paths || []);
  if (ffVersionPromise) await ffVersionPromise.catch(() => {});
  // without ffmpeg nothing can be read: the window keeps the files waiting and adds them again once ffmpeg is installed
  if (ffMissing) return files.map((f) => ({ id: nextId++, path: f, name: path.basename(f), dir: path.dirname(f), mtime: 0, probe: null, error: WAIT_FF, waitFf: true }));
  const items = new Array(files.length);
  let i = 0, done = 0, last = 0;
  // several files are read at once (ffprobe mostly waits on the disk); progress is shown for big batches
  const workers = Math.min(files.length, Math.max(4, Math.min(12, Math.floor(require('os').cpus().length / 2))));
  await Promise.all(Array.from({ length: workers }, async () => {
    while (i < files.length) {
      const k = i++; const f = files[k];
      const pr = await probeFile(f);
      let mt = 0; try { mt = fs.statSync(f).mtimeMs; } catch {}
      items[k] = { id: nextId++, path: f, name: path.basename(f), dir: path.dirname(f), mtime: mt, probe: pr.error ? null : pr, error: pr.error || null };
      done++;
      if (files.length >= 20 && Date.now() - last > 250) { last = Date.now(); send('adding', { done, total: files.length }); }
    }
  }));
  if (files.length >= 20) send('adding', { done, total: files.length, end: true });
  return items;
}

// ---------- output naming ----------
const reserved = new Set();
const isReplace = (s) => s.outMode === 'replace' && s.mode !== 'audio';
function outputPath(item, s, ext) {
  const srcDir = path.dirname(item.path);
  if (isReplace(s)) { // result takes the original's place (same name, new extension if the format changes)
    const srcExt = path.extname(item.path).slice(1).toLowerCase();
    // same format as the original (.MOV, or .m4v when keeping each file's format): take its exact name, extension included
    if (srcExt === ext || (s.sameFormat && srcExt === 'm4v' && ext === 'mp4')) return item.path;
    const same = path.join(srcDir, path.basename(item.path, path.extname(item.path)) + '.' + ext);
    if (same.toLowerCase() === item.path.toLowerCase() || !(reserved.has(same.toLowerCase()) || fs.existsSync(same))) return same;
  }
  const dir = isReplace(s) ? srcDir : s.outMode === 'custom' && s.outDir ? s.outDir : s.outMode === 'same' ? srcDir : path.join(srcDir, 'converted');
  // the name suffix is text, never a path: no folder separators, no NTFS stream colon or other characters Windows refuses
  const suffix = String(s.suffix || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').replace(/\.+$/, '');
  const base = path.basename(item.path, path.extname(item.path)) + suffix;
  let cand = path.join(dir, base + '.' + ext), n = 1;
  const taken = (f) => reserved.has(f.toLowerCase()) || fs.existsSync(f) || f.toLowerCase() === item.path.toLowerCase();
  while (taken(cand)) cand = path.join(dir, `${base} (${n++}).${ext}`);
  return cand;
}

// ---------- queue ----------
let watchReplaceOk = false;
let queue = [], running = new Set(), busy = false, cancelled = false, blocker = null, activeSettings = null, activeWorkers = 1, capsPromise = null;
let replaceBatchReset = false;
// originals on their way to the Recycle Bin right now (not yet in the Undo list), and each drive's Recycle Bin limits
const binInFlight = new Map(); let binLimitCache = new Map();
// bytes of this Undo batch's originals that the Recycle Bin of that drive holds now, plus those on their way there
function binUsedNow(root) {
  const R = require('./recycle');
  const mine = replaceBatchReset ? [] : undoLog.entries.filter((e) => e.where === 'bin' && path.parse(String(e.original)).root.toLowerCase() === root);
  let used = R.binHeld(mine, root);
  for (const v of binInFlight.values()) if (v.root === root) used += v.size;
  return used;
}
function binLimitsFor(file) { const root = path.parse(file).root.toLowerCase(); if (!binLimitCache.has(root)) binLimitCache.set(root, require('./recycle').binLimits(file, run).catch(() => null)); return binLimitCache.get(root); }
const tmpOutputs = new Map(); let placing = 0; // partial results next to the user's files; overwrite steps in progress

// ---------- crash safety ----------
// in-progress.json lists partial results being written and overwrites being carried out. Normally it is empty and
// removed; after a crash or power cut, the next start uses it to remove partial files and to finish or roll back
// an overwrite cut off half-way. Rules: only files this app created are ever deleted (listed here, temp name,
// plain file, written after the job started); a file is only deleted once another valid copy is known to exist;
// what cannot be settled now (drive missing, original not found) stays listed and is tried again next start.
const journalFile = () => path.join(userDir(), 'in-progress.json');
const journal = { tmp: [], replace: [] };
let leftoverTmp = []; // partial files on a drive that was missing at start-up
function saveJournal() {
  journal.tmp = [...tmpOutputs].map(([f, since]) => ({ path: f, since })).concat(leftoverTmp);
  try {
    if (!journal.tmp.length && !journal.replace.length) { fs.rmSync(journalFile(), { force: true }); return true; }
    if (FAULT === 'journal-locked' && journal.replace.length) throw new Error('test: locked'); // tests only
    writeAtomic(journalFile(), JSON.stringify(journal)); return true;
  } catch (e) { log('journal save failed: ' + e.message); return false; }
}
// test-only fault injection: ignored in the packaged app unless it runs a self-test
const FAULT = (!app.isPackaged || process.env.FRAMEFORGE_SELFTEST) ? (process.env.FRAMEFORGE_FAULT || '') : '';
function recoverInterrupted() {
  loadUndo();
  const r = recoverJournal(journalFile(), { undo: undoLog, saveUndo, recycleFind: (...a) => require('./recycle').recycleFind(...a), log });
  journal.replace = r.keep; leftoverTmp = r.leftTmp;
  return { done: r.done, open: r.open, gone: r.gone || [] };
}
let recovered = { done: [], open: [], gone: [] };
const pathStats = {}; // attempt label -> { ok, fail } for this session

function runAttempt(job, attempt, tmpOut, duration, rawArgs, silent) {
  return new Promise((resolve) => {
    if (cancelled || job.cancel) return resolve({ ok: false, err: 'Cancelled' });
    const args = rawArgs || [...attempt.args, tmpOut];
    log(`#${job.id} try "${attempt.label}": ${B.commandLine(FFMPEG, args)}`);
    const child = spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(child); job.child = child;
    let err = '', buf = '', last = 0, settled = false; const st = {};
    const finish = (res) => { if (settled) return; settled = true; running.delete(child); resolve(res); };
    child.stdout.on('data', (d) => {
      if (silent) return;
      buf += d; let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        const eq = line.indexOf('='); if (eq < 0) continue;
        st[line.slice(0, eq)] = line.slice(eq + 1);
        if (line.startsWith('progress=') && Date.now() - last > 200) {
          last = Date.now();
          const t = (parseInt(st.out_time_us || st.out_time_ms, 10) || 0) / 1e6;
          const speed = parseFloat(st.speed) || 0;
          const pct = duration ? Math.max(0, Math.min(99.9, (t / duration) * 100)) : 0;
          send('job', { id: job.id, state: 'running', pct, fps: parseFloat(st.fps) || 0, speed,
            eta: duration && speed ? Math.max(0, (duration - t) / speed) : null, label: attempt.label });
        }
      }
    });
    child.stderr.on('data', (d) => { err = (err + d).slice(-20000); });
    child.on('error', (e) => finish({ ok: false, err: 'Could not start ffmpeg: ' + e.message }));
    child.on('close', (code) => finish({ ok: code === 0, err: err.trim() }));
  });
}

// ---------- target quality score: find the CQ/CRF that reaches the wanted score on short samples ----------
// The result can start one or two frames before or after the source (seeking, encoder delay). Find the
// offset that lines them up, on a small copy of the first second, in a single ffmpeg pass before scoring.
async function alignOffset(job, outFile, srcFile, plan) {
  if (cancelled || job.cancel) return { d: 0, r: 0 };
  const single = await runAttempt(job, { label: 'align', args: [] }, null, 0, B.alignAllArgs(outFile, srcFile, plan), true);
  let best = single.ok ? B.parseAlignAll(single.err) : null;
  if (!best) {
    best = { d: 0, r: 0 }; let top = -1;
    for (const off of B.ALIGN_OFFSETS) {
      if (cancelled || job.cancel) break;
      const r = await runAttempt(job, { label: 'align', args: [] }, null, 0, B.measureArgs(outFile, srcFile, plan, 'align', 2, off), true);
      const q = r.ok ? B.parseMeasure(r.err) : null;
      if (q && q.psnr > top + 0.3) { top = q.psnr; best = off; }
      if (off.d === 0 && off.r === 0 && q && q.psnr >= 38) break;
    }
  }
  if (best.d || best.r) log(`#${job.id} frames lined up by skipping ${best.d} in the result, ${best.r} in the source`);
  return best;
}
function vmafThreads() { return Math.max(2, Math.floor(os.cpus().length / Math.max(1, activeWorkers))); }
async function measureFile(job, outFile, srcFile, plan, metric, off) {
  const r = await runAttempt(job, { label: 'measure', args: [] }, null, 0, B.measureArgs(outFile, srcFile, plan, metric, vmafThreads(), off), true);
  const q = r.ok ? B.parseMeasure(r.err) : null;
  if (!q) log(`#${job.id} ${metric} sample measurement failed: ${r.err.split(/\r?\n/).slice(-2).join(' | ')}`);
  return q ? (q.vmaf != null ? q.vmaf : q.ssim) : null;
}
async function findQuality(job, item, s, lane) {
  const full = B.buildPlan(item, Object.assign({}, s, { rateMode: 'quality', quality: 'high' }), caps, lane);
  if (full.error || !full.comparable || !full.duration) return null;
  const dur = full.duration, n = dur >= 20 ? 3 : dur >= 8 ? 2 : 1, len = Math.min(4, dur / n);
  const starts = Array.from({ length: n }, (_x, i) => Math.max(0, full.trim.start + (dur * (i + 0.5)) / n - len / 2));
  let metric = (caps.filters || []).includes('libvmaf') ? 'vmaf' : 'ssim';
  const want = s.rateMode === 'vmaf' ? Math.max(70, Math.min(99, Number(s.targetVmaf) || 93)) : B.SMART_VMAF[s.quality] || 94;
  const initTier = s.rateMode === 'vmaf' ? (want >= 95 ? 'veryhigh' : want >= 93 ? 'high' : want >= 89 ? 'medium' : 'small') : (B.SMART_VMAF[s.quality] ? s.quality : 'high');
  const firstHw = full.attempts[0] && full.attempts[0].hw;
  const initQ = s.rateMode === 'vmaf' && firstHw && !(firstHw === 'amf' && full.codec === 'av1')
    ? B.initialSearchQ(firstHw, full.codec, Object.assign({}, s, { targetVmaf: want })) : null;
  const goal = () => (metric === 'vmaf' ? want : 1 - (100 - want) * 0.004), slope = () => (metric === 'vmaf' ? 1.5 : 0.003), tol = () => (metric === 'vmaf' ? 0.7 : 0.002);
  const canSkip = B.canSmartSkip(s, item, full);
  const srcVideoBytes = full.srcKbps ? full.srcKbps * 125 * dur : 0;
  let hw = null, label = null, q = null, range = null, prevQ = null, prevScore = null, pendingScore = null;
  const tried = new Map(), sizes = new Map(), offs = [];
  const tmp = path.join(tempDir(), `ff-sample-${process.pid}-${job.id}`);
  const scoreSample = async (k, out, plan, allowFallback) => {
    try {
      if (cancelled || job.cancel) return null;
      if (!offs[k]) {
        const off = await alignOffset(job, out, item.path, plan);
        if (cancelled || job.cancel) return null;
        offs[k] = off;
      }
      let sc = await measureFile(job, out, item.path, plan, metric, offs[k]);
      if (cancelled || job.cancel) return null;
      if (sc == null && allowFallback && metric === 'vmaf') { metric = 'ssim'; tried.clear(); prevQ = null; prevScore = null; sc = await measureFile(job, out, item.path, plan, metric, offs[k]); }
      return sc;
    } finally { try { fs.unlinkSync(out); } catch {} }
  };
  try {
    for (let probe = 0; probe < 4; probe++) {
      let bytes = 0, failed = false, worst = Infinity;
      pendingScore = null;
      for (let k = 0; k < starts.length; k++) {
        if (cancelled || job.cancel) return null;
        send('job', { id: job.id, state: 'running', pct: ((probe * starts.length + k) / (4 * starts.length)) * 100, label: `Finding quality (try ${probe + 1} of up to 4)` });
        const sItem = Object.assign({}, item, { trim: { start: starts[k].toFixed(3), end: Math.max(0, starts[k] + len).toFixed(3) } });
        const sSet = Object.assign({}, s, { _sample: true, rateMode: 'quality', quality: q != null || initQ != null ? 'custom' : initTier, customQ: q != null ? q : initQ, audioMode: 'none', subsMode: 'none', smart: false, extraArgs: s.extraArgs });
        if (hw) sSet.hw = hw;
        const plan = B.buildPlan(sItem, sSet, caps, lane);
        if (plan.error) return null;
        const out = `${tmp}-${probe}-${k}.${plan.ext}`;
        const ordered = label ? [...plan.attempts.filter((x) => x.label === label), ...plan.attempts.filter((x) => x.label !== label)] : plan.attempts;
        let ok = false;
        for (const a of ordered) {
          if (cancelled || job.cancel) break;
          const ps = pathStats[a.label] || (pathStats[a.label] = { ok: 0, fail: 0 });
          if (a !== ordered[ordered.length - 1] && !ps.ok && ps.fail >= 2) continue;
          const r = await runAttempt(job, a, out, 0, null, true);
          if (cancelled || job.cancel) { try { fs.unlinkSync(out); } catch {} break; }
          if (r.ok) { ps.ok++; ok = true; label = a.label; hw = a.hw; break; }
          ps.fail++;
          try { fs.unlinkSync(out); } catch {}
        }
        if (!ok) return null;
        try { bytes += fs.statSync(out).size; } catch {}
        if (pendingScore) {
          const prevSc = await pendingScore;
          pendingScore = null;
          if (prevSc == null) { try { fs.unlinkSync(out); } catch {} failed = true; break; }
          worst = Math.min(worst, prevSc);
        }
        // On the very first sample, score synchronously to confirm libvmaf/ssim metric before pipelining.
        if (probe === 0 && k === 0) {
          const sc0 = await scoreSample(k, out, plan, true);
          if (sc0 == null) { failed = true; break; }
          worst = Math.min(worst, sc0);
        } else {
          pendingScore = scoreSample(k, out, plan, false);
        }
      }
      if (pendingScore) {
        const lastSc = await pendingScore;
        pendingScore = null;
        if (lastSc == null) failed = true; else worst = Math.min(worst, lastSc);
      }
      if (failed || cancelled || job.cancel) return null;
      if (q == null) {
        q = initQ != null ? B.qualityValue(hw, full.codec, { quality: 'custom', customQ: initQ }) : B.qualityValue(hw, full.codec, { quality: initTier });
        range = B.qualityRange(hw, full.codec);
      }
      const score = worst; // the hardest sample decides: an easy part must not hide a hard one
      const estBytes = (bytes / (starts.length * len)) * dur;
      tried.set(q, score); sizes.set(q, estBytes);
      log(`#${job.id} quality search: Q ${q} -> ${metric} ${score.toFixed(4)} (goal ${goal()}) est=${Math.round(estBytes)}B`);
      if (Math.abs(score - goal()) <= tol()) break;
      // Early stop: if even at this below-goal quality the video is already >=92% of source video, lowering Q will only make it bigger.
      if (canSkip && srcVideoBytes > 0 && score < goal() - tol() && estBytes >= srcVideoBytes * 0.92) {
        log(`#${job.id} quality search stopped early: already ${Math.round((estBytes / srcVideoBytes) * 100)}% of source video below goal`);
        break;
      }
      let curSlope = slope();
      if (prevQ != null && q !== prevQ) {
        const ds = prevScore - score, dq = q - prevQ;
        const minDs = metric === 'vmaf' ? 0.15 : 0.0005;
        if (ds * dq > 0 && Math.abs(ds) >= minDs) {
          const lo = metric === 'vmaf' ? 0.35 : 0.0008, hi = metric === 'vmaf' ? 4.0 : 0.01;
          curSlope = Math.max(lo, Math.min(hi, ds / dq));
        }
      }
      prevQ = q; prevScore = score;
      let step = Math.round((score - goal()) / curSlope);
      if (!step) step = score > goal() ? 1 : -1;
      let next = Math.max(range[0], Math.min(range[1], q + step));
      while (tried.has(next) && next !== q) next += step > 0 ? -1 : 1; // walk back toward q to an untried value
      if (next === q || tried.has(next)) break;
      q = next;
    }
  } finally {
    if (pendingScore) { try { await pendingScore; } catch {} pendingScore = null; }
    for (let p = 0; p < 4; p++) for (let k = 0; k < starts.length; k++) for (const e of ['mp4', 'mkv', 'mov', 'webm']) { try { fs.unlinkSync(`${tmp}-${p}-${k}.${e}`); } catch {} }
  }
  if (!tried.size) return null;
  const okQ = [...tried].filter(([, sc]) => sc >= goal() - tol()).map(([k]) => k);
  const eps = metric === 'vmaf' ? 0.05 : 0.0002;
  const best = okQ.length ? Math.max(...okQ)
    : [...tried].reduce((a, b) => (b[1] > a[1] + eps || (Math.abs(b[1] - a[1]) <= eps && b[0] < a[0])) ? b : a)[0];
  const reached = okQ.length > 0 || tried.get(best) >= goal() - 4 * tol();
  return { reached, q: best, hw, label, score: tried.get(best), metric, want, estBytes: Math.round(sizes.get(best) || 0) };
}

// Quality score of the result against its source. Never fails the job.
async function measure(job, item, plan, outFile) {
  const tries = (caps.filters || []).includes('libvmaf') ? ['vmaf', 'ssim'] : ['ssim'];
  send('job', { id: job.id, state: 'running', pct: 0, label: 'Measuring quality' });
  const off = await alignOffset(job, outFile, item.path, plan);
  for (const metric of tries) {
    if (cancelled || job.cancel) return null;
    const label = 'Measuring quality (' + metric.toUpperCase() + ')';
    send('job', { id: job.id, state: 'running', pct: 0, label });
    const r = await runAttempt(job, { label, args: [] }, null, plan.duration, B.measureArgs(outFile, item.path, plan, metric, vmafThreads(), off));
    const q = r.ok ? B.parseMeasure(r.err) : null;
    if (q) return q;
    log(`#${job.id} ${metric} measurement failed: ${r.err.split(/\r?\n/).slice(-3).join(' | ')}`);
  }
  return null;
}

// Resilient move: retries brief Windows AV/Explorer locks and handles cross-volume (EXDEV) moves.
async function moveFile(src, dst) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(src, dst); return; }
    catch (e) {
      if (e && e.code === 'EXDEV') { fs.copyFileSync(src, dst); fs.unlinkSync(src); return; }
      if (!e || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i >= 4) throw e;
      await new Promise((r) => setTimeout(r, 60 * (i + 1)));
    }
  }
}

// Overwriting must not silently lose subtitle tracks the chosen format cannot hold (picture subtitles into MP4).
function lostSubs(item, s, plan) {
  const planned = ((plan.attempts[0] && plan.attempts[0].args) || []).filter((a) => /^0:s:\d+$/.test(a)).length;
  const had = item.probe && (s.mode === 'remux' || s.subsMode !== 'none') ? item.probe.subs.length : 0;
  return { planned, lost: Math.max(0, had - planned) };
}
// Replace mode: check the result, move the original out of the way (Recycle Bin, or a
// "FrameForge originals" folder where there is no bin, e.g. a NAS share), then take its place.
// Before an original is replaced, the result must stand on its own: every planned track present with the source's
// language and forced flag, each sound track running as long as the picture, and every video and audio frame
// decoding without a single error. Only a full decode finds damage in the middle of a file (MP4 has no checksums);
// it costs roughly the time of playing the file at high speed and is done only for overwrites.
async function checkResult(item, plan, tmpOut, pr, job) {
  const fault = FAULT;
  if (/^corrupt-(begin|mid|end)$/.test(fault)) { // tests only: damage the result before it is checked
    const n = fs.statSync(tmpOut).size, at = { begin: 0.02, mid: 0.5, end: 0.97 }[fault.slice(8)];
    const fd = fs.openSync(tmpOut, 'r+'); fs.writeSync(fd, require('crypto').randomBytes(65536), 0, 65536, Math.floor(n * at)); fs.closeSync(fd);
  }
  if (fault === 'corrupt-audio') { // tests only: damage one audio packet in the middle, nothing else
    const r = await run(FFPROBE, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=pos,size', '-of', 'csv=p=0', tmpOut], 60000);
    const pk = r.stdout.trim().split(/\r?\n/).map((l) => l.split(',').map(Number)).filter((x) => x[0] > 0); const [sz, pos] = pk[Math.floor(pk.length / 2)].sort((a, b) => a - b);
    const fd = fs.openSync(tmpOut, 'r+'); fs.writeSync(fd, Buffer.alloc(sz, 0xff), 0, sz, pos); fs.closeSync(fd);
  }
  if (fault === 'strip-lang') { const t2 = tmpOut + '.x' + path.extname(tmpOut); await run(FFMPEG, ['-v', 'error', '-i', tmpOut, '-map', '0', '-c', 'copy', '-metadata:s:a', 'language=und', '-disposition:s', '0', t2], 60000); fs.renameSync(t2, tmpOut); pr = await probeFile(tmpOut); } // tests only
  const args = (plan.attempts[0] && plan.attempts[0].args) || [];
  const mapped = (kind) => args.filter((a) => new RegExp('^0:' + kind + ':\\d+$').test(a)).map((a) => Number(a.split(':')[2]));
  const same = (src, out, what) => {
    for (let k = 0; k < src.length && k < out.length; k++) {
      const a = src[k], b = out[k]; if (!a || !b) continue;
      if (a.lang && a.lang !== 'und' && b.lang !== a.lang) return `${what} ${k + 1} lost its language (${a.lang})`;
      if (a.forced && !b.forced) return `${what} ${k + 1} lost its forced flag`;
    }
    return '';
  };
  const aSrc = mapped('a').map((i) => item.probe.audio[i]), sSrc = mapped('s').map((i) => item.probe.subs[i]);
  const m = same(aSrc, pr.audio, 'sound track') || same(sSrc, pr.subs, 'subtitle track');
  if (m) return 'the result is different: ' + m;
  if (pr.video && pr.duration) for (const a of pr.audio) {
    if (a.dur && Math.abs(a.start + a.dur - pr.duration) > Math.max(0.5, pr.duration * 0.01)) return 'a sound track in the result does not run to the end of the picture';
  }
  const label = 'Checking every frame before replacing the original';
  if (job) send('job', { id: job.id, state: 'running', pct: 0, label, fps: 0, speed: 0, eta: null });
  // stoppable like a conversion: Stop or closing the app ends the check and keeps the original
  const tc0 = Date.now();
  const t = await new Promise((resolve) => {
    const child = spawn(FFMPEG, ['-v', 'level+warning', '-nostdin', '-nostats', '-progress', 'pipe:1', '-i', tmpOut, ...(pr.video ? ['-map', '0:v:0'] : []), ...(pr.audio.length ? ['-map', '0:a'] : []), '-f', 'null', '-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(child); let err = '', last = 0;
    if (fault === 'cancel-in-check') { fs.writeFileSync(tmpOut + '.checkpid', String(child.pid)); setTimeout(() => cancelAll(), 150); } // tests only: Stop pressed during the check
    child.stdout.on('data', (d) => {
      const m = /out_time_us=(\d+)\s*$/m.exec(String(d).split('progress=')[0]) || /out_time_us=(\d+)/.exec(String(d));
      if (!m || !job || !pr.duration) return;
      const pct = Math.min(99, (Number(m[1]) / 1e6 / pr.duration) * 100);
      if (Date.now() - last > 400) { last = Date.now(); send('job', { id: job.id, state: 'running', pct, label, fps: 0, speed: 0, eta: null }); }
    });
    child.stderr.on('data', (d) => { if (err.length < 65536) err += d; });
    const done = (ok) => { running.delete(child); resolve({ ok, stderr: err }); };
    child.on('error', () => done(false)); child.on('close', (code) => done(code === 0));
  });
  if (cancelled || (job && job.cancel)) return 'the conversion was stopped before the original was replaced';
  // every error, and every warning except known harmless notices, rejects the result (keeping the original is the safe side)
  const HARMLESS = /Guessed Channel Layout/;
  const bad = t.stderr.split(/\r?\n/).filter((l) => l.trim() && !(/\[warning\]/.test(l) && HARMLESS.test(l)));
  t.stderr = bad.join('\n');
  if (!t.ok || t.stderr.trim()) { log('result check failed for ' + tmpOut + ': ' + t.stderr.trim().split(/\r?\n/).slice(0, 3).join(' | ')); return 'the result did not play back cleanly from start to end'; }
  log(`result checked in ${((Date.now() - tc0) / 1000).toFixed(1)} s: every frame decodes (${path.basename(tmpOut)})`);
  return '';
}
async function replaceOriginal(item, s, plan, tmpOut, finalOut, size, job) {
  const drop = (why) => { try { fs.unlinkSync(tmpOut); } catch {} return { kept: why }; };
  if (s.mode === 'video' && item.probe.size && size >= item.probe.size) return drop('the result was not smaller');
  const pr = await probeFile(tmpOut);
  if (pr.error) return drop('the result could not be read back');
  if (plan.duration && pr.duration && Math.abs(pr.duration - plan.duration) > Math.max(1, plan.duration * 0.02)) return drop('the result has a different length');
  if (item.probe.video && !pr.video) return drop('the result has no video');
  if (plan.badColours) return drop('the result would show wrong colours (see the note on this file); use Remux, or keep 10-bit with HEVC/AV1');
  const subs = lostSubs(item, s, plan);
  if (subs.lost) return drop(`the result would lose ${subs.lost} subtitle track${subs.lost === 1 ? '' : 's'} that ${plan.ext.toUpperCase()} cannot hold; choose MKV to keep ${subs.lost === 1 ? 'it' : 'them'}`);
  if (pr.subs.length < subs.planned) return drop('the result is missing subtitle tracks');
  const wantAudio = ((plan.attempts[0] && plan.attempts[0].args) || []).filter((a) => /^0:a:\d+$/.test(a)).length;
  if (pr.audio.length < wantAudio) return drop(`the result is missing sound (${pr.audio.length} of ${wantAudio} audio tracks)`);
  const bad = await checkResult(item, plan, tmpOut, pr, job);
  if (bad) return drop(bad);
  // tracks the settings leave out (only the first audio track, no subtitles…) are gone once Undo is cleared: say so
  const lostA = item.probe.audio.length - pr.audio.length, lostS = item.probe.subs.length - pr.subs.length;
  const lostTxt = [lostA > 0 && `${lostA} audio track${lostA === 1 ? '' : 's'}`, lostS > 0 && `${lostS} subtitle track${lostS === 1 ? '' : 's'}`].filter(Boolean).join(' and ');
  let note = null; const rec = { original: item.path, placed: finalOut, size, at: Date.now(), where: 'bin' };
  const ost = lst(item.path);
  // the checks above compared the result with the file as it was when it was added: it must still be that file
  if (!ost || !ost.isFile() || (item.probe.size && ost.size !== item.probe.size) || (item.mtime && Math.abs(ost.mtimeMs - item.mtime) > 1)) return drop('the original changed on disk after it was added (add it again to convert the new version)');
  rec.origSize = ost.size;
  const jr = { original: item.path, tmp: tmpOut, tmpSince: tmpOutputs.get(tmpOut) || 0, final: finalOut, size, at: rec.at, where: 'bin', origSize: ost ? ost.size : -1, origMtime: ost ? ost.mtimeMs : 0 };
  const settle = () => { const i = journal.replace.indexOf(jr); if (i >= 0) journal.replace.splice(i, 1); saveJournal(); };
  // nothing is moved unless the record of this overwrite is safely on disk
  const unrecorded = () => { settle(); const used = placeNoReplace(tmpOut, finalOut.toLowerCase() !== item.path.toLowerCase() ? finalOut : outputPath(item, Object.assign({}, s, { outMode: 'same' }), plan.ext), log);
    return { out: used, note: 'The original was left in place because FrameForge could not save its record of the overwrite (is the data folder locked or full?); the result was saved next to it.' }; };
  // the Recycle Bin must be able to keep the original until Undo; otherwise Windows deletes it for good
  const binRoot = path.parse(item.path).root.toLowerCase();
  const binDec = require('./recycle').binDecision(await binLimitsFor(item.path), binUsedNow(binRoot), ost.size);
  if (binDec.bin) binInFlight.set(item.path, { root: binRoot, size: ost.size }); else log(`original kept out of the Recycle Bin: ${binDec.why} (${item.path})`);
  journal.replace.push(jr); if (!saveJournal()) return unrecorded();
  const fault = (at) => { if (FAULT === at) process.kill(process.pid, 'SIGKILL'); }; // tests only: simulate a hard crash here
  fault('before-trash');
  try {
    if (process.env.FRAMEFORGE_NO_TRASH || !binDec.bin) throw new Error(binDec.why || 'test');
    await shell.trashItem(item.path);
    // Windows may delete instead of recycling without saying so; tell the user rather than promise an Undo
    if (isWin && !recycleFind(item.path, rec.at, ost.size, size)) { note = 'Windows did not keep the original in the Recycle Bin, so Undo cannot bring this one back.'; log('original not found in the Recycle Bin after moving it there: ' + item.path); }
  }
  catch {
    try {
      const keep = path.join(path.dirname(item.path), 'FrameForge originals');
      var madeKeep = !fs.existsSync(keep);
      fs.mkdirSync(keep, { recursive: true });
      let dst = path.join(keep, path.basename(item.path)), n = 1;
      while (fs.existsSync(dst)) dst = path.join(keep, `${path.basename(item.path, path.extname(item.path))} (${n++})${path.extname(item.path)}`);
      jr.where = 'folder'; jr.backup = dst; if (!saveJournal()) { if (madeKeep) { try { fs.rmdirSync(keep); } catch {} } return unrecorded(); } // recorded before the move: recovery never has to guess
      await moveFile(item.path, dst); rec.where = 'folder'; rec.backup = dst;
      note = binDec.bin ? 'No Recycle Bin here: the original was moved to the "FrameForge originals" folder.'
        : `The original was moved to the "FrameForge originals" folder, because ${binDec.why}. Undo works from there; delete that folder when you no longer need the originals.`;
    } catch (e) {
      if (madeKeep) { try { fs.rmdirSync(path.join(path.dirname(item.path), 'FrameForge originals')); } catch {} }
      settle();
      const alt = outputPath(item, Object.assign({}, s, { outMode: 'same' }), plan.ext);
      const altUsed = placeNoReplace(tmpOut, alt, log);
      return { out: altUsed, note: 'The original could not be moved (' + e.code + '), so the result was saved next to it.' };
    }
  }
  fault('after-trash');
  try {
    if (/^fail-place/.test(FAULT || '')) throw Object.assign(new Error('test: busy'), { code: 'EBUSY' }); // tests only
    if (FAULT === 'taken-at-place') fs.writeFileSync(finalOut, 'another program'); // tests only: appears at the last moment
    const wanted = finalOut;
    const used = placeNoReplace(tmpOut, finalOut, log, { onName: (n) => { if (n !== jr.final) { jr.final = n; saveJournal(); } } });
    if (used !== finalOut) { finalOut = used; rec.placed = used; note = (note ? note + ' ' : '') + `A file named ${path.basename(wanted)} appeared meanwhile, so the result is saved as ${path.basename(used)}.`; }
  } catch (e) {
    // Original was already moved out of the way; try to restore it before reporting the error.
    let restoredOrig = false;
    try {
      if (FAULT === 'fail-place-norestore') throw new Error('test'); // tests only
      const back = rec.where === 'folder' ? (fs.existsSync(rec.backup) ? { data: rec.backup } : null) : recycleFind(rec.original, rec.at, rec.origSize, rec.size);
      if (back) { placeNoReplace(back.data, rec.original, log, { exact: true }); if (back.info) { try { fs.unlinkSync(back.info); } catch {} } restoredOrig = true; }
    } catch {}
    if (!restoredOrig) {
      // the original is only in the Recycle Bin or the originals folder now, and the checked result may be the only
      // working copy: keep both the result and the record, so the next start finishes putting the result in place
      log('result kept for the next start: ' + tmpOut + ' (' + e.message + ')');
      const err = new Error(`The result could not be put in place (${e.code || e.message}); it is kept as ${path.basename(tmpOut)} and FrameForge finishes this at next start. The original is in the ${rec.where === 'folder' ? '"FrameForge originals" folder' : 'Recycle Bin'}.`);
      err.keepResult = true; throw err;
    }
    settle();
    throw e;
  }
  // the result keeps the original's dates, so photo and video libraries still sort it where the original was
  // (not when the sizes match exactly: size and time together are how recovery tells the original from the result)
  if (size !== ost.size) { try { fs.utimesSync(finalOut, ost.atime, ost.mtime); } catch {} }
  fault('after-place');
  if (replaceBatchReset) { undoLog = { started: Date.now(), entries: [] }; replaceBatchReset = false; }
  undoLog.entries.push(rec);
  // the record stays until Undo is safely saved: if it is not, the next start records Undo again from it
  if (saveUndo()) settle(); else jr.undoPending = true, note = (note ? note + ' ' : '') + 'Undo could not be saved yet; FrameForge records it again at next start.';
  if (lostTxt) note = (note ? note + ' ' : '') + `The result leaves out ${lostTxt} of the original, as the Audio and Subtitles settings ask; Undo brings the original back with ${Math.max(0, lostA) + Math.max(0, lostS) > 1 ? 'them' : 'it'}.`;
  return { out: finalOut, note };
}

// ---------- undo for Replace originals (last batch) ----------
let undoLog = { started: 0, entries: [] };
const undoFile = () => path.join(userDir(), 'last-replace.json');
function saveUndo() {
  try {
    fs.mkdirSync(userDir(), { recursive: true });
    if (FAULT === 'undo-locked') throw new Error('test: locked'); // tests only
    writeAtomic(undoFile(), JSON.stringify(undoLog)); send('undo', undoLog.entries.length);
    // overwrites that were only waiting for Undo to be saved are complete now
    if (journal.replace.some((r) => r.undoPending)) { journal.replace = journal.replace.filter((r) => !r.undoPending); saveJournal(); }
    return true;
  } catch (e) { log('undo save failed: ' + e.message); send('undo', undoLog.entries.length); return false; }
}
function loadUndo() { try { const j = JSON.parse(fs.readFileSync(undoFile(), 'utf8')); if (Array.isArray(j.entries)) undoLog = j; } catch {} }
const { recycleFind } = require('./recycle');
let undoing = false;
async function undoReplace() {
  if (busy || running.size || undoing) return { restored: 0, failed: ['Wait until the current conversion finishes.'], restoredPaths: [] };
  undoing = true;
  try { return await undoAll(); } finally { undoing = false; }
}
async function undoAll() {
  const failed = [], restoredPaths = []; let restored = 0;
  for (const e of [...undoLog.entries].reverse()) {
    try {
      const src = e.where === 'folder' ? (fs.existsSync(e.backup) ? { data: e.backup } : null) : recycleFind(e.original, e.at, e.origSize == null ? -1 : e.origSize, e.size);
      if (!src) throw new Error('the original is no longer in the ' + (e.where === 'folder' ? '"FrameForge originals" folder' : 'Recycle Bin'));
      if (e.original.toLowerCase() !== e.placed.toLowerCase() && fs.existsSync(e.original)) throw new Error('a file already exists at the original path');
      let aside = null;
      if (fs.existsSync(e.placed)) {
        if (fs.statSync(e.placed).size !== e.size) throw new Error('the converted file was changed since');
        aside = e.placed + '.ff-undo'; await moveFile(e.placed, aside);
      }
      try { placeNoReplace(src.data, e.original, log, { exact: true }); }
      catch (err) { if (aside) { try { await moveFile(aside, e.placed); } catch {} } throw err; }
      if (src.info) { try { fs.unlinkSync(src.info); } catch {} }
      if (aside) { try { await shell.trashItem(aside); } catch { try { fs.unlinkSync(aside); } catch {} } }
      if (e.backup) { try { fs.rmdirSync(path.dirname(e.backup)); } catch {} } // only goes if it is empty
      restored++;
      restoredPaths.push(e.original.toLowerCase());
      // a watched folder must not take the restored original as a new file and convert it again
      try { const st = fs.statSync(e.original); watchDone.set(e.original.toLowerCase(), { size: st.size, mtime: st.mtimeMs }); } catch {}
    } catch (err) { failed.push(Object.assign({}, e, { error: err.message })); log('undo failed for ' + e.original + ': ' + err.message); }
  }
  undoLog.entries = failed.reverse().map(({ error, ...rest }) => rest); saveUndo();
  return { restored, failed: failed.map((f) => path.basename(f.original) + ': ' + f.error), restoredPaths };
}

// ---------- newer ffmpeg available & automatic upgrade ----------
const FF_PAGE = 'https://www.gyan.dev/ffmpeg/builds/';
let ffVersionLine = '', ffVersionPromise = null, ffChecked = false, ffMissing = false;
let swapDone = () => {};
// a new ffmpeg is in place: use it, and tell the window (files added while it was missing are read now)
function ffReady(ffmpegPath, ffprobePath, line) {
  FFMPEG = ffmpegPath; FFPROBE = ffprobePath; ffVersionLine = line || ffVersionLine;
  ffChecked = true; ffMissing = false;
  swapping = false; swapDone();
  ffVersionPromise = Promise.resolve();
  send('ff-version', { line: ffVersionLine.replace(/ Copyright.*/, ''), ok: true, missing: false, path: FFMPEG });
}
let upgrading = false, swapping = false, upgradeAbort = null, deferredUpgrade = null, lastFfUpgrade = null;
const failedAutoVersions = new Set();

function ffFetch(url, opts) { return net.fetch(url, opts); }
function sendUpgrade(p) { lastFfUpgrade = p; send('ff-upgrade', p); }

// 'full' (default) has every encoder; 'essentials' is the smaller build.
const ffVariant = () => (settings && settings.current.ffVariant === 'essentials' ? 'essentials' : 'full');
// an essentials build is installed but the full one is wanted: offer the switch even at the same version
const wantsSwitch = () => ffVariant() === 'full' && U.buildVariant(ffVersionLine) === 'essentials';

async function checkFfmpegUpdate(autoTrigger) {
  if (ffVersionPromise) await ffVersionPromise;
  const cur = U.parseVersion(ffVersionLine);
  if (ffMissing) return { current: null, missing: true, note: 'ffmpeg is not installed yet.' };
  if (!cur) return { current: null, note: 'This ffmpeg is a development build; its version cannot be compared.' };
  try {
    const rel = await U.fetchLatestRelease({ fetchFn: ffFetch, env: process.env, variant: ffVariant() });
    const isNewer = U.newer(rel.latest, cur), sw = wantsSwitch() && !U.newer(cur, rel.latest);
    const out = { current: cur, latest: rel.latest, newer: isNewer || sw, switchToFull: sw && !isNewer, variant: ffVariant(), source: rel.source };
    log('ffmpeg update check: ' + JSON.stringify(out)); send('ff-update', out);
    if (out.newer && autoTrigger && isWin && settings && settings.current.ffAutoUpdate === true && !process.env.FRAMEFORGE_SELFTEST && !failedAutoVersions.has(rel.latest)) {
      if (busy || running.size) {
        deferredUpgrade = rel;
        log('ffmpeg auto-upgrade deferred until queue finishes: ' + rel.latest);
      } else if (!upgrading) {
        runFfmpegUpgrade(rel, true);
      }
    }
    return out;
  } catch (e) { log('ffmpeg update check failed: ' + e.message); return { current: cur, error: 'Could not check for a newer ffmpeg: ' + e.message }; }
}

async function runFfmpegUpgrade(releaseInfo, isAuto, opts) {
  const isInstall = !!(ffMissing || (opts && opts.install));
  const mode = isInstall ? 'install' : 'upgrade';
  if (!isWin && !process.env.FRAMEFORGE_FF_URL) {
    return { ok: false, error: 'Automatic ffmpeg download is supported on Windows builds only.' };
  }
  if (upgrading) return { ok: false, error: 'An ffmpeg download is already in progress.' };
  if (busy || running.size) {
    if (isAuto && releaseInfo) deferredUpgrade = releaseInfo;
    return { ok: false, error: 'Wait until the current conversion finishes before upgrading ffmpeg.' };
  }
  if (ffVersionPromise && !isInstall) await ffVersionPromise;
  const cur = U.parseVersion(ffVersionLine);
  upgrading = true;
  upgradeAbort = new AbortController();
  const signal = upgradeAbort.signal;
  let targetVersion = releaseInfo && releaseInfo.latest ? releaseInfo.latest : null;
  try {
    if (!isInstall && !cur && isAuto && ffVersionLine) {
      return { ok: false, error: 'Development ffmpeg build skipped by auto-update.' };
    }
    const rel = releaseInfo || await U.fetchLatestRelease({ fetchFn: ffFetch, env: process.env, signal, variant: ffVariant() });
    targetVersion = rel.latest;
    if (!isInstall && cur && !U.newer(rel.latest, cur) && !(wantsSwitch() && !U.newer(cur, rel.latest))) {
      const up = { current: cur, latest: rel.latest, newer: false };
      send('ff-update', up);
      return { ok: true, upToDate: true, current: cur, latest: rel.latest };
    }
    const hasUserFf = !process.env.FRAMEFORGE_BIN && fs.existsSync(path.join(userFfDir(), exe('ffmpeg')));
    const targetDir = hasUserFf
      ? U.pickTargetDir({ envBin: userFfDir(), exeFfDir: ffDir(), userFfDir: userFfDir() })
      : U.pickTargetDir({ envBin: process.env.FRAMEFORGE_BIN, exeFfDir: ffDir(), userFfDir: userFfDir() });
    if (!targetDir) throw new Error('No writable folder available to install ffmpeg.');
    log(`ffmpeg ${mode} start (${isAuto ? 'auto' : 'manual'}): ${cur || (isInstall ? 'missing' : 'unknown')} -> ${rel.latest} into ${targetDir}`);
    const res = await U.upgradeFfmpeg({
      tmpRoot: tempDir(),
      release: rel,
      targetDir,
      fetchFn: ffFetch,
      runFn: run,
      moveFile,
      signal,
      env: process.env,
      onProgress: (p) => sendUpgrade(Object.assign({ mode }, p)),
      // a conversion that started during the download keeps the old ffmpeg; the checked new one waits until it ends
      beforeInstall: async () => {
        if (busy || running.size) { sendUpgrade({ stage: 'waiting', mode, version: rel.latest }); log('ffmpeg ' + mode + ' ready; waiting for the conversions to finish'); }
        while (busy || running.size) { if (signal.aborted) return false; await new Promise((r) => setTimeout(r, 1000)); }
        swapping = true; swapEnd = new Promise((r) => { swapDone = r; }); return true;
      },
    });
    if (res.deferred) {
      if (isAuto) deferredUpgrade = rel;
      sendUpgrade({ stage: 'deferred', mode, version: rel.latest });
      log('ffmpeg upgrade swap deferred because a conversion started during download');
      return { ok: false, deferred: true, error: 'Conversion started during download; upgrade will retry when idle.' };
    }
    ffReady(res.ffmpegPath, res.ffprobePath, res.ffmpegLine);
    send('ff-update', { current: res.version, latest: res.version, newer: false });
    for (const k of Object.keys(pathStats)) delete pathStats[k];
    capsPromise = detectHardware(true);
    await capsPromise;
    sendUpgrade({ stage: 'done', mode, version: res.version, path: FFMPEG });
    log(`ffmpeg ${mode} complete: ${res.version} at ${FFMPEG}`);
    return { ok: true, mode, version: res.version, path: FFMPEG };
  } catch (e) {
    if (isAuto) failedAutoVersions.add(targetVersion || '__missing__');
    const msg = e && e.name === 'AbortError' ? 'Download timed out or was cancelled.' : (e && e.message) || 'Download failed.';
    log(`ffmpeg ${mode} failed: ` + msg);
    sendUpgrade({ stage: 'error', mode, version: targetVersion, error: msg });
    return { ok: false, error: msg };
  } finally {
    swapping = false; swapDone();
    upgrading = false;
    upgradeAbort = null;
  }
}

// ---------- watch folder (while the app is open) ----------
let watcher = null, watchDir = '', watchSeen = new Map(), watchDone = new Map(); const produced = new Map();
function stopWatch() {
  if (watcher) { try { watcher.close(); } catch {} }
  for (const st of watchSeen.values()) if (st.tick) clearInterval(st.tick);
  watcher = null; watchDir = ''; watchReplaceOk = false; watchSeen.clear(); watchDone.clear(); produced.clear(); send('watch', { dir: '' });
}
function startWatch(dir) {
  stopWatch();
  try { watcher = fs.watch(dir, { recursive: true }, (_ev, name) => { if (name) watchTouch(path.join(dir, String(name))); }); }
  catch (e) { log('watch failed: ' + e.message); return send('watch', { dir: '', error: 'Cannot watch this folder: ' + e.message }); }
  watcher.on('error', (e) => { log('watch error: ' + e.message); stopWatch(); });
  watchDir = dir; log('watching ' + dir); send('watch', { dir });
}
function watchTouch(f) {
  if (!watcher || !watchDir) return;
  const base = path.basename(f), parts = path.relative(watchDir, f).split(path.sep);
  if (!MEDIA_EXT.has(path.extname(base).slice(1).toLowerCase()) || base.startsWith('~ff-') || base.startsWith('.') || base.endsWith('.ff-undo')) return;
  if (parts.slice(0, -1).some((d) => { const low = d.toLowerCase(); return d.startsWith('.') || low === 'converted' || low === 'frameforge originals' || low === '@eadir' || low === '#recycle'; })) return;
  const key = f.toLowerCase();
  if (reserved.has(key)) return;
  if (watchSeen.has(key)) return;
  const dirSnap = watchDir;
  const entry = { size: -1, mtime: -1, same: 0, tick: null };
  watchSeen.set(key, entry);
  entry.tick = setInterval(async () => {
    const st = watchSeen.get(key); if (!watcher || st !== entry) return clearInterval(entry.tick);
    let stat; try { stat = fs.statSync(f); } catch { clearInterval(entry.tick); watchSeen.delete(key); return; }
    if (!stat.isFile()) { clearInterval(entry.tick); watchSeen.delete(key); return; }
    if (stat.size > 0 && stat.size === st.size && stat.mtimeMs === st.mtime) st.same++; else { st.same = 0; st.size = stat.size; st.mtime = stat.mtimeMs; }
    if (st.same >= 2) { // unchanged for ~4 s: the copy is finished
      clearInterval(entry.tick);
      watchSeen.delete(key);
      if (reserved.has(key)) return;
      const prod = produced.get(key);
      if (prod && prod.size === stat.size && prod.mtime === stat.mtimeMs) return;
      const prev = watchDone.get(key);
      if (prev && prev.size === stat.size && prev.mtime === stat.mtimeMs) return;
      const items = await addPaths([f]);
      if (!watcher || watchDir !== dirSnap) return;
      if (items.length && items[0].probe) { watchDone.set(key, { size: stat.size, mtime: stat.mtimeMs }); send('watch-add', items); }
    }
  }, 2000);
}

// handOff: when given, an overwrite made on the graphics card hands its check-and-replace step to it, so the
// next file can start encoding while the CPU checks this one (see the worker loop in startQueue)
async function runJob(job, lane, handOff) {
  const item = job.item; let s = activeSettings, auto = null;
  // Skip already-converted files before running any sample quality search (saves 30-90s on 4K re-runs).
  if (item.probe && item.probe.ffTag) {
    const pre = B.buildPlan(item, s, caps, lane);
    if (!pre.error && B.alreadyConverted(activeSettings, item, pre)) {
      log(`#${job.id} already converted by FrameForge; left as it is`);
      return send('job', { id: job.id, state: 'done', pct: 100, label: '–', outPath: item.path, outSize: item.probe.size, seconds: 0, notes: pre.notes, fellBack: [], kept: 'already converted by FrameForge' });
    }
  }
  const byScore = s.mode === 'video' && (s.rateMode === 'vmaf' || (s.rateMode === 'quality' && s.scoreSearch && s.quality !== 'custom'));
  if (byScore) {
    auto = await findQuality(job, item, s, lane);
    if (cancelled || job.cancel) return send('job', { id: job.id, state: 'cancelled' });
    s = Object.assign({}, s, { rateMode: 'quality' }, auto ? { quality: 'custom', customQ: auto.q, hw: auto.hw } : s.rateMode === 'vmaf' ? { quality: 'high' } : {});
  }
  let plan = B.buildPlan(item, s, caps, lane);
  if (plan.error) return send('job', { id: job.id, state: 'error', msg: plan.error });
  if (B.alreadyConverted(activeSettings, item, plan)) {
    log(`#${job.id} already converted by FrameForge; left as it is`);
    return send('job', { id: job.id, state: 'done', pct: 100, label: '–', outPath: item.path, outSize: item.probe.size, seconds: 0, notes: plan.notes, fellBack: [], kept: 'already converted by FrameForge' });
  }
  const smartSkip = B.canSmartSkip(activeSettings, item, plan);
  // Smart size: the samples already show the video would not get smaller at this quality, so skip the full encode
  const srcVideoBytes = plan.srcKbps ? plan.srcKbps * 125 * plan.duration : 0;
  const sampleGoal = auto && (auto.metric === 'vmaf' ? auto.want - 0.7 : 1 - (100 - auto.want) * 0.004 - 0.002);
  if (smartSkip && auto && auto.estBytes && srcVideoBytes > 0 && (auto.estBytes > srcVideoBytes || (auto.score < sampleGoal && auto.estBytes >= srcVideoBytes * 0.92))) {
    log(`#${job.id} already efficient by samples: about ${auto.estBytes} video bytes at Q ${auto.q} vs ${Math.round(srcVideoBytes)} in the source`);
    return send('job', { id: job.id, state: 'done', pct: 100, label: 'Samples only', outPath: item.path, outSize: item.probe.size, seconds: 0,
      notes: plan.notes, fellBack: [], kept: 'already efficient, a smaller file would lose visible quality', auto });
  }
  // The goal is out of reach even at the best setting tried: do not produce a file that is known to be poor
  // when shrinking in place or explicitly targeting a VMAF score (still convert compatibility/resize/trim jobs at the best Q found).
  if ((smartSkip || activeSettings.rateMode === 'vmaf') && auto && !auto.reached) {
    log(`#${job.id} quality goal out of reach: best ${auto.metric} ${auto.score} at Q ${auto.q}; file left as it is`);
    return send('job', { id: job.id, state: 'done', pct: 100, label: 'Samples only', outPath: item.path, outSize: item.probe.size, seconds: 0,
      notes: plan.notes, fellBack: [], kept: `cannot reach the quality goal (best ${auto.metric === 'vmaf' ? 'VMAF ' + auto.score.toFixed(1) : 'SSIM ' + auto.score.toFixed(3)} on samples)`, auto });
  }
  if (auto && !auto.reached) {
    plan.notes.push(`Could not reach the quality goal on samples (best ${auto.metric === 'vmaf' ? 'VMAF ' + auto.score.toFixed(1) : 'SSIM ' + auto.score.toFixed(3)} at Q ${auto.q}); converted using that best setting.`);
  }
  if (byScore && !auto) plan.notes.push('The quality score could not be measured for this file; used the fixed quality setting instead.');
  if (isReplace(s)) {
    if (plan.badColours) {
      log(`#${job.id} not overwritten: the colours would come out wrong`);
      return send('job', { id: job.id, state: 'done', pct: 100, label: '–', outPath: item.path, outSize: item.probe.size, seconds: 0, notes: plan.notes, fellBack: [],
        kept: 'the result would show wrong colours (see the note on this file); use Remux, or keep 10-bit with HEVC/AV1', auto });
    }
    const sub = lostSubs(item, s, plan);
    if (sub.lost) {
      log(`#${job.id} not overwritten: ${sub.lost} subtitle track(s) cannot go into ${plan.ext}`);
      return send('job', { id: job.id, state: 'done', pct: 100, label: '–', outPath: item.path, outSize: item.probe.size, seconds: 0, notes: plan.notes, fellBack: [],
        kept: `overwriting would lose ${sub.lost} subtitle track${sub.lost === 1 ? '' : 's'} that ${plan.ext.toUpperCase()} cannot hold; choose MKV to keep ${sub.lost === 1 ? 'it' : 'them'}`, auto });
    }
  }
  const finalOut = outputPath(item, s, plan.ext);
  reserved.add(finalOut.toLowerCase());
  // a name nobody uses yet: never let ffmpeg write over an existing file
  let tmpOut = path.join(path.dirname(finalOut), `~ff-${process.pid}-${job.id}.${plan.ext}`);
  for (let k = 1; lst(tmpOut) && k < 100; k++) tmpOut = path.join(path.dirname(finalOut), `~ff-${process.pid}-${job.id}-${k}.${plan.ext}`);
  tmpOutputs.set(tmpOut, Date.now()); saveJournal();
  const t0 = Date.now(); let lastErr = '', fellBack = [], handedOff = false;
  const cleanup = () => { reserved.delete(finalOut.toLowerCase()); tmpOutputs.delete(tmpOut); binInFlight.delete(item.path); saveJournal(); };
  const attempts = auto && auto.label
    ? [...plan.attempts.filter((a) => a.label === auto.label), ...plan.attempts.filter((a) => a.label !== auto.label)]
    : plan.attempts;
  try {
    fs.mkdirSync(path.dirname(finalOut), { recursive: true });
    for (const attempt of attempts) {
      if (cancelled || job.cancel) break;
      const ps = pathStats[attempt.label] || (pathStats[attempt.label] = { ok: 0, fail: 0 });
      if (attempt !== attempts[attempts.length - 1] && !ps.ok && ps.fail >= 2) { fellBack.push(attempt.label); continue; } // failed twice, never worked: stop retrying it
      send('job', { id: job.id, state: 'running', pct: 0, label: attempt.label });
      const r = await runAttempt(job, attempt, tmpOut, plan.duration);
      if (cancelled || job.cancel) break;
      let size = 0; try { size = fs.statSync(tmpOut).size; } catch {}
      if (r.ok && size > 0) {
        ps.ok++;
        const seconds = (Date.now() - t0) / 1000;
        let quality = null, placed = finalOut, kept = null, placeNote = null;
        // Smart size: a result that saves less than 10% is not worth a generation of quality loss
        if (smartSkip && item.probe.size && size > item.probe.size * 0.9) {
          try { fs.unlinkSync(tmpOut); } catch {}
          log(`#${job.id} already efficient: ${size} vs ${item.probe.size}; original left as it is`);
          return send('job', { id: job.id, state: 'done', pct: 100, label: attempt.label, outPath: item.path, outSize: item.probe.size, seconds,
            notes: plan.notes, fellBack, kept: 'already efficient, a smaller file would lose visible quality', auto });
        }
        if (s.measure && s.mode === 'video' && plan.comparable) quality = await measure(job, item, plan, tmpOut);
        if (cancelled || job.cancel) break;
        const finish = async () => {
          placing++;
          try {
            if (isReplace(s)) {
              const res = await replaceOriginal(item, s, plan, tmpOut, finalOut, size, job);
              if (res.kept) { kept = res.kept; placed = item.path; } else placed = res.out;
              if (res.note) placeNote = res.note;
            } else { if (FAULT === 'taken-at-place') fs.writeFileSync(finalOut, 'another program'); placed = placeNoReplace(tmpOut, finalOut, log); }
          } finally { placing--; }
          try { const pst = fs.statSync(placed); produced.set(placed.toLowerCase(), { size: pst.size, mtime: pst.mtimeMs }); } catch {}
          log(`#${job.id} done with "${attempt.label}" in ${seconds.toFixed(1)}s -> ${placed}${kept ? ' (original kept: ' + kept + ')' : ''}${quality ? ' ' + JSON.stringify(quality) : ''}`);
          send('job', { id: job.id, state: 'done', pct: 100, label: attempt.label, outPath: placed, outSize: kept ? item.probe.size : size,
            seconds, notes: plan.notes, fellBack, quality, kept, placeNote, auto });
        };
        // the check decodes on the CPU: worth running beside the next encode only when this one ran on the graphics card
        if (handOff && isReplace(s) && (attempt.hw !== 'cpu' || (process.env.FRAMEFORGE_SELFTEST && process.env.FRAMEFORGE_HANDOFF_CPU)) && queue.length && !(process.env.FRAMEFORGE_SELFTEST && process.env.FRAMEFORGE_NO_HANDOFF)) { // tests: CPU too / off for timing
          handedOff = true;
          send('job', { id: job.id, state: 'running', pct: 100, label: 'Encoded; waiting for the check' });
          log(`#${job.id} encoded with "${attempt.label}" in ${seconds.toFixed(1)}s; check and replace run beside the next file`);
          return handOff(async () => {
            try {
              if (cancelled || job.cancel) { try { fs.unlinkSync(tmpOut); } catch {} return send('job', { id: job.id, state: 'cancelled' }); }
              await finish();
            } catch (e) {
              if (!e.keepResult) { try { fs.unlinkSync(tmpOut); } catch {} }
              log(`#${job.id} error: ${e.message}`);
              send('job', { id: job.id, state: 'error', msg: friendlyError(e.message, { input: item.path, out: finalOut }) || e.message, detail: e.message });
            } finally { cleanup(); }
          });
        }
        return await finish();
      }
      ps.fail++;
      lastErr = r.err || 'ffmpeg wrote no output';
      fellBack.push(attempt.label);
      log(`#${job.id} "${attempt.label}" failed: ${lastErr.split(/\r?\n/).slice(-4).join(' | ')}`);
      try { fs.unlinkSync(tmpOut); } catch {}
    }
    try { fs.unlinkSync(tmpOut); } catch {}
    if (cancelled || job.cancel) return send('job', { id: job.id, state: 'cancelled' });
    const rawErr = lastErr.split(/\r?\n/).filter(Boolean).slice(-3).join('\n') || 'Conversion failed';
    send('job', { id: job.id, state: 'error', msg: friendlyError(rawErr, { input: item.path, out: finalOut }) || rawErr, detail: rawErr });
  } catch (e) {
    if (!e.keepResult) { try { fs.unlinkSync(tmpOut); } catch {} }
    log(`#${job.id} error: ${e.message}`);
    send('job', { id: job.id, state: 'error', msg: friendlyError(e.message, { input: item.path, out: finalOut }) || e.message, detail: e.message });
  } finally { if (!handedOff) cleanup(); }
}

async function startQueue(items, s, auto) {
  if (busy || queue.length || running.size || ffMissing || swapping || undoing) return false; // Undo moves the same files
  busy = true;
  activeSettings = Object.assign({}, B.DEFAULTS, s);
  cancelled = false;
  replaceBatchReset = activeSettings.outMode === 'replace' && activeSettings.mode !== 'audio' && !auto;
  binLimitCache = new Map();
  try {
    if (capsPromise) await capsPromise;
    queue = items.map((item) => ({ id: item.id, item }));
    for (const j of queue) send('job', { id: j.id, state: 'queued' });
    if (blocker == null) blocker = powerSaveBlocker.start('prevent-app-suspension');
    const workers = Math.max(1, Math.min(4, Number(activeSettings.jobs) || 1));
    activeWorkers = workers;
    const t0 = Date.now();
    // each lane keeps at most one finished overwrite waiting for its check: file 1 is checked while file 2 encodes
    await Promise.all(Array.from({ length: workers }, async (_x, lane) => {
      let checking = null;
      while (queue.length && !cancelled) {
        const job = queue.shift(); let next = null;
        await runJob(job, lane, (fn) => { next = fn; });
        if (checking) await checking;
        checking = next ? next() : null;
      }
      if (checking) await checking;
    }));
    for (const j of queue) send('job', { id: j.id, state: 'cancelled' });
    queue = [];
    if (blocker != null) { powerSaveBlocker.stop(blocker); blocker = null; }
    send('queue-done', { seconds: (Date.now() - t0) / 1000, cancelled });
    return true;
  } finally {
    busy = false;
    activeWorkers = 1;
    if (blocker != null) { powerSaveBlocker.stop(blocker); blocker = null; }
    if (deferredUpgrade && !cancelled && !upgrading) {
      const rel = deferredUpgrade;
      deferredUpgrade = null;
      setTimeout(() => runFfmpegUpgrade(rel, true), 500);
    }
  }
}
function cancelAll() {
  cancelled = true;
  for (const child of running) { try { child.kill(); } catch {} }
}

// ---------- IPC ----------
// ---------- before / after preview ----------
// Encodes a few seconds with the current settings and returns matching still frames of source and result.
const cmpDir = () => path.join(tempDir(), 'frameforge-preview-' + process.pid);
let cmpJob = null, cmpSeq = 0;
function cancelCompare() { if (cmpJob) { cmpJob.cancel = true; try { if (cmpJob.child) cmpJob.child.kill(); } catch {} for (const k of cmpJob.kids || []) { try { k.kill(); } catch {} } cmpJob = null; } }
// like run(), but the process stops when the preview is closed or replaced
function runKillable(job, file, args, timeoutMs) {
  return new Promise((resolve) => {
    if (job.cancel) return resolve({ ok: false, stdout: '', stderr: 'cancelled' });
    const child = execFile(file, args, { timeout: timeoutMs || 30000, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => { job.kids.delete(child); resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), err }); });
    job.kids.add(child);
  });
}
function clearCompare() { cancelCompare(); try { fs.rmSync(cmpDir(), { recursive: true, force: true }); } catch {} }
async function comparePreview(item, s0, opts) {
  if (busy || undoing) return { error: 'Wait until the running conversions have finished.' };
  if (upgrading || swapping) return { error: 'Wait until the ffmpeg download has finished.' };
  if (!item || !item.probe) return { error: 'This file cannot be read.' };
  const s = Object.assign({}, B.DEFAULTS, s0);
  if (s.mode !== 'video') return { error: 'Preview is for Convert. Remux and Audio only do not change the picture.' };
  const full = B.buildPlan(item, s, caps);
  if (full.error) return { error: full.error };
  const dur = full.duration, v = item.probe.video;
  if (!dur) return { error: 'This file does not report its length, so a sample cannot be cut from it.' };
  cancelCompare(); cancelled = false;
  const job = { id: 'preview-' + (++cmpSeq), cancel: false, kids: new Set() }; cmpJob = job;
  const dir = cmpDir();
  try { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); } catch (e) { return { error: 'Cannot write to the temporary folder: ' + e.message }; }
  const len = Math.min(4, dur), pos = Math.max(0, Math.min(1, Number(opts && opts.pos) >= 0 ? Number(opts.pos) : 0.5));
  const start = full.trim.start + (dur - len) * pos;
  const notes = [];
  const sSet = Object.assign({}, s, { _sample: true, audioMode: 'none', subsMode: 'none', smart: false });
  if (full.kbps) Object.assign(sSet, { rateMode: 'bitrate', bitrateK: full.kbps });
  else if (s.rateMode === 'vmaf' || (s.rateMode === 'quality' && s.scoreSearch && s.quality !== 'custom')) {
    const want = Number(s.targetVmaf) || 93;
    Object.assign(sSet, { rateMode: 'quality', quality: s.rateMode === 'vmaf' ? (want >= 95 ? 'veryhigh' : want >= 93 ? 'high' : want >= 89 ? 'medium' : 'small') : s.quality });
    notes.push('Shown at the fixed quality setting; the real run tests samples and may pick a different one.');
  }
  const plan = B.buildPlan(Object.assign({}, item, { trim: { start: start.toFixed(3), end: (start + len).toFixed(3) } }), sSet, caps);
  if (plan.error) return { error: plan.error };
  const out = path.join(dir, 'sample.' + plan.ext);
  let used = null, lastErr = '';
  for (const a of plan.attempts) {
    const r = await runAttempt(job, a, out, 0, null, true);
    if (job.cancel) return { cancelled: true };
    if (r.ok && fs.existsSync(out) && fs.statSync(out).size > 0) { used = a; break; }
    lastErr = (r.err || '').split(/\r?\n/).filter(Boolean).pop() || 'unknown error';
    log(`${job.id} "${a.label}" failed: ${lastErr}`);
  }
  if (!used) return { error: 'The sample could not be encoded: ' + lastErr.slice(0, 200) };
  const off = plan.comparable ? await alignOffset(job, out, item.path, plan) : { d: 0, r: 0 };
  if (job.cancel) return { cancelled: true };
  // three stills: early, middle, late in the sample
  const cap = 3840, sw = v.dispW || v.width, sh = v.dispH || v.height, k = Math.min(1, cap / Math.max(sw, sh));
  const size = { w: Math.max(2, Math.round(sw * k)), h: Math.max(2, Math.round(sh * k)) };
  const canTm = (caps.filters || []).includes('zscale') && (caps.filters || []).includes('tonemap');
  const srcTm = v.hdr && canTm ? B.tonemapChain(v) : null, outTm = plan.hdrOut && canTm ? B.tonemapChain(v) : null;
  const nFrames = Math.max(1, Math.floor(len * (v.fps || 25)) - 4);
  const picks = [0.15, 0.5, 0.85].map((f) => Math.round(f * (nFrames - 1))).filter((n, i, a) => a.indexOf(n) === i);
  const times = [0.15, 0.5, 0.85].map((f) => f * len);
  const srcPick = plan.comparable ? { frames: picks.map((n) => n + off.r) } : { times };
  const outPick = plan.comparable ? { frames: picks.map((n) => n + off.d) } : { times };
  const [g1, g2] = await Promise.all([
    runKillable(job, FFMPEG, B.grabArgs(item.path, Object.assign({ seek: start, dur: len, tonemap: srcTm, size: k < 1 ? size : null, pattern: path.join(dir, 'src-%d.png') }, srcPick)), 180000),
    runKillable(job, FFMPEG, B.grabArgs(out, Object.assign({ tonemap: outTm, size, pattern: path.join(dir, 'out-%d.png') }, outPick)), 180000),
  ]);
  if (job.cancel) return { cancelled: true };
  const frames = [];
  for (let i = 0; i < 3; i++) if (fs.existsSync(path.join(dir, `src-${i}.png`)) && fs.existsSync(path.join(dir, `out-${i}.png`))) frames.push({ src: `ffprev://p/${job.id}/src-${i}.png`, out: `ffprev://p/${job.id}/out-${i}.png` });
  if (!frames.length) return { error: 'The preview pictures could not be made: ' + ((g1.stderr || g2.stderr || '').trim().split(/\r?\n/).pop() || 'unknown error').slice(0, 200) };
  let score = null;
  if (plan.comparable) {
    const metric = (caps.filters || []).includes('libvmaf') ? 'vmaf' : 'ssim';
    const sc = await measureFile(job, out, item.path, plan, metric, off);
    if (job.cancel) return { cancelled: true };
    if (sc != null) score = { [metric]: sc };
  }
  const sampleBytes = fs.statSync(out).size;
  const est = Math.round((sampleBytes / len) * dur + (full.audioKbps || 0) * 125 * dur);
  if (v.hdr && (srcTm || outTm)) notes.push('HDR is shown tone mapped here, so it fits this screen.');
  if (v.hdr && !canTm) notes.push('HDR pictures look pale here: this ffmpeg build has no zscale filter to show them properly.');
  if (cmpJob === job) cmpJob = null;
  return { frames, w: size.w, h: size.h, label: used.label, start, len, sampleBytes, est, srcBytes: item.probe.size, score, notes, toSdr: !!plan.toSdr };
}

function previewFor(item, s) {
  if (!item || !item.probe) return { error: 'Add a file to see the command.' };
  const plan = B.buildPlan(item, Object.assign({}, B.DEFAULTS, s), caps);
  if (plan.error) return plan;
  const out = outputPath(item, Object.assign({}, B.DEFAULTS, s), plan.ext);
  return { out, notes: plan.notes, duration: plan.duration,
    attempts: plan.attempts.map((a) => ({ label: a.label, cmd: B.commandLine('ffmpeg', [...a.args.filter((x, i, arr) => !(['-progress', '-stats_period'].includes(x) || ['-progress', '-stats_period'].includes(arr[i - 1]) || x === '-nostats')), out]) })) };
}

function wireIpc() {
  // Only this app's own window may call in, and arguments must have the expected shape.
  const handle = (ch, fn) => ipcMain.handle(ch, (e, ...a) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || e.senderFrame !== win.webContents.mainFrame) throw new Error('blocked');
    return fn(e, ...a);
  });
  const str = (x) => typeof x === 'string' && x.length > 0 && x.length < 32768;
  const itemOk = (i) => !!i && str(i.path) && !!i.probe && typeof i.probe === 'object';
  let initLogged = false;
  handle('init', async () => {
    if (!initLogged) { initLogged = true; log(`startup: interface ready ${Date.now() - T_LAUNCH} ms after launch`); }
    // never make the window wait for ffmpeg: on a fresh unzip the virus scanner can hold ffmpeg.exe for many seconds
    if (!ffVersionPromise) {
      ffVersionPromise = Promise.all([
        run(FFMPEG, ['-hide_banner', '-version'], 60000),
        run(FFPROBE, ['-hide_banner', '-version'], 30000),
      ]).then(([v, p]) => {
        const bothOk = !!(v.ok && p.ok);
        ffVersionLine = v.ok ? v.stdout.split(/\r?\n/)[0] || '' : '';
        ffChecked = true;
        ffMissing = !bothOk;
        send('ff-version', { line: ffVersionLine.replace(/ Copyright.*/, ''), ok: bothOk, missing: ffMissing, path: FFMPEG });
        if (ffMissing) {
          // ffmpeg is not shipped with FrameForge: on first start it is installed automatically from Gyan's releases
          // (updates to a newer version still follow the "automatic updates" setting)
          if ((isWin || process.env.FRAMEFORGE_FF_URL) && (!process.env.FRAMEFORGE_SELFTEST || process.env.FRAMEFORGE_FF_URL) && !failedAutoVersions.has('__missing__')) {
            log('ffmpeg/ffprobe missing at startup; starting automatic in-app download');
            runFfmpegUpgrade(null, true, { install: true });
          }
        } else if (settings.current.ffCheck !== false && !process.env.FRAMEFORGE_SELFTEST && Date.now() - (settings.lastFfCheck || 0) > 20 * 3600 * 1000) {
          settings.lastFfCheck = Date.now(); saveSettings(); setTimeout(() => checkFfmpegUpdate(true), 3000);
        }
      });
    }
    loadUndo();
    return { recovered, undo: undoLog.entries.length, settings, caps, version: APP_VERSION, ffmpeg: ffVersionLine ? ffVersionLine.replace(/ Copyright.*/, '') : null, ffChecked, ffMissing, ffUpgrade: lastFfUpgrade, defaults: B.DEFAULTS, ffmpegPath: FFMPEG };
  });
  handle('add-paths', (_e, paths) => addPaths(Array.isArray(paths) ? paths.filter(str).slice(0, 100000) : []));
  handle('pick-files', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Video and audio', extensions: [...MEDIA_EXT] }, { name: 'All files', extensions: ['*'] }] });
    return r.canceled ? [] : addPaths(r.filePaths);
  });
  handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? [] : addPaths(r.filePaths);
  });
  handle('pick-outdir', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('preview', (_e, item, s) => previewFor(itemOk(item) ? item : null, s));
  handle('compare', (_e, item, s, opts) => comparePreview(itemOk(item) ? item : null, s, opts));
  handle('compare-close', () => clearCompare());
  handle('compare-play', () => { try { const f = fs.readdirSync(cmpDir()).find((n) => /^sample\./.test(n)); if (f) shell.openPath(path.join(cmpDir(), f)); } catch {} });
  handle('undo', () => undoReplace());
  handle('ff-check', async () => { const r = await checkFfmpegUpdate(false); return r; });
  handle('ff-upgrade', async () => runFfmpegUpgrade(null, false));
  handle('ff-page', () => { shell.openExternal(FF_PAGE); const d = path.dirname(FFMPEG); shell.openPath(d && fs.existsSync(d) ? d : ffDir()); });
  handle('watch', async (_e, on, s) => {
    if (!on) { stopWatch(); return { dir: '' }; }
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Folder to watch', defaultPath: (s && s.watchDir) || undefined });
    if (r.canceled) return { dir: watchDir };
    const replaceMode = !!(s && s.outMode === 'replace' && s.mode !== 'audio');
    if (replaceMode) {
      const c = dialog.showMessageBoxSync(win, { type: 'warning', buttons: ['Cancel', 'Watch and overwrite'], defaultId: 0, cancelId: 0,
        message: 'Watch this folder and overwrite originals?', detail: 'Every new video in ' + r.filePaths[0] + ' will be converted and overwritten without asking again while "Save to" stays on Overwrite originals.' });
      if (c !== 1) return { dir: watchDir };
    }
    startWatch(r.filePaths[0]); watchReplaceOk = replaceMode; return { dir: watchDir };
  });
  handle('start', (_e, items, s, auto) => {
    if (!Array.isArray(items) || !items.every(itemOk) || !s || typeof s !== 'object') return false;
    cancelCompare();
    if (busy || queue.length || running.size || ffMissing || swapping) return false;
    // an automatic start may only carry files from the watched folder; anything else needs the user's own Start
    const inWatch = (f) => !!watchDir && !path.relative(watchDir, f).startsWith('..') && !path.isAbsolute(path.relative(watchDir, f));
    if (auto && !(watcher && items.every((i) => inWatch(i.path)))) { log('automatic start refused: files outside the watched folder'); return false; }
    if (s && s.outMode === 'replace' && s.mode !== 'audio' && !process.env.FRAMEFORGE_SELFTEST && !(auto && watchReplaceOk && watcher)) {
      const trimmed = items.filter((i) => i.trim && (String(i.trim.start || '').trim() || String(i.trim.end || '').trim())).length;
      const c = dialog.showMessageBoxSync(win, { type: 'warning', buttons: ['Cancel', 'Overwrite originals'], defaultId: 0, cancelId: 0,
        message: `Overwrite ${items.length} original file${items.length === 1 ? '' : 's'}?`,
        detail: 'Each result takes the place of its original. Originals go to the Recycle Bin (or a "FrameForge originals" folder on drives without one). An original is kept when the result is not smaller or fails the check.'
          + (trimmed ? `\n\n${trimmed} of them ${trimmed === 1 ? 'is' : 'are'} trimmed: the new file keeps only the part you chose.` : '') });
      if (c !== 1) return false;
      if (auto && watcher) watchReplaceOk = true;
    }
    startQueue(items, s, auto === true).catch(async (e) => {
      // a lane threw outside its own error handling: stop the others, wait for them, then report (finished files keep
      // their result; only those not finished are marked as failed in the window)
      log('queue failed: ' + (e && e.stack || e));
      busy = true; cancelAll();
      for (let t = Date.now(); (running.size || placing) && Date.now() - t < 15000;) await new Promise((r) => setTimeout(r, 100));
      busy = false; cancelled = false; send('queue-done', { failed: true });
    });
    return true;
  });
  handle('cancel', () => cancelAll());
  handle('save-settings', (_e, s) => { if (!s || typeof s !== 'object') return; settings = Object.assign({ lastFfCheck: settings.lastFfCheck, hwCache: settings.hwCache }, s); saveSettings(); });
  // not while converting: test encodes would compete with the running jobs for the graphics card and could be
  // cached as "not available"
  handle('detect', () => { if (busy || running.size) return { busy: true }; for (const k of Object.keys(pathStats)) delete pathStats[k]; capsPromise = detectHardware(true); return capsPromise; });
  handle('reveal', (_e, p) => { if (str(p) && fs.existsSync(p)) shell.showItemInFolder(p); });
  handle('open-log', () => shell.openPath(logFile()));
  handle('about', () => ({
    version: APP_VERSION, year: new Date().getFullYear(),
    ffmpeg: ffVersionLine ? ffVersionLine.replace(/ Copyright.*/, '').replace(/^ffmpeg version /, '') : null, ffmpegPath: FFMPEG,
    data: app.getPath('userData'), portable: !!PORTABLE,
  }));
  handle('open-data', () => shell.openPath(app.getPath('userData')));
  // only these fixed addresses can be opened from the About box
  handle('open-url', (_e, key) => { const u = { repo: 'https://github.com/iyenice/frameforge' }[key]; if (u) shell.openExternal(u); });
  handle('open-ffdir', () => { const d = path.dirname(FFMPEG); shell.openPath(d && fs.existsSync(d) ? d : ffDir()); });
}

function createWindow() {
  // Fit the usable screen: on a 1366x768 laptop at 125% or a 1080p laptop at 150% the usual size would put the
  // Start button below the taskbar. The frame adds about 40 px around the page.
  let wa = { width: 1920, height: 1080 };
  try { wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workAreaSize; } catch {}
  const minW = Math.min(1000, wa.width), minH = Math.min(560, wa.height - 40);
  win = new BrowserWindow({ width: Math.max(minW, Math.min(1280, wa.width - 40)), height: Math.max(minH, Math.min(820, wa.height - 40)), minWidth: minW, minHeight: minH, center: true, backgroundColor: '#14161a', show: false,
    autoHideMenuBar: true, title: 'FrameForge', icon: path.join(__dirname, 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    const now = Date.now();
    log(`startup: window shown ${now - T_LAUNCH} ms after launch (Electron and Windows ${T_MAIN - T_LAUNCH} ms, until ready ${T_READY - T_MAIN} ms, window ${now - T_READY} ms)`);
  });
  win.on('close', (e) => {
    if (!busy && !running.size) return;
    const c = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Keep converting', 'Stop and close'], defaultId: 0, cancelId: 0,
      message: 'A conversion is still running.' });
    if (c === 0) e.preventDefault(); else cancelAll();
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // the window never needs camera, microphone, notifications, location and the like: refuse every such request
  win.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  // leftovers from a crash: cleaned only once this copy owns the data folder (a second copy must not empty the
  // temp folder of the one already running); Chromium's own scoped_dir folders hold its single-instance socket
  if (PORTABLE) { try { for (const n of fs.readdirSync(PORTABLE.tmp)) if (process.platform !== 'linux' || !n.startsWith('scoped_dir')) fs.rmSync(path.join(PORTABLE.tmp, n), { recursive: true, force: true }); } catch {} }
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    T_READY = Date.now();
    for (const d of [process.env.FRAMEFORGE_BIN, (() => { try { return userFfDir(); } catch { return null; } })(), ffDir()]) for (const m of U.repairSwap(d)) log('ffmpeg folder: ' + m);
    FFMPEG = findBin('ffmpeg'); FFPROBE = findBin('ffprobe');
    // preview pictures: only src-N.png / out-N.png from this run's own temporary folder
    protocol.handle('ffprev', (req) => {
      const name = path.basename(decodeURIComponent(new URL(req.url).pathname));
      if (!/^(src|out)-\d\.png$/.test(name)) return new Response('', { status: 404 });
      return net.fetch(pathToFileURL(path.join(cmpDir(), name)).toString());
    });
    // no default Electron menu: its hidden shortcuts (Ctrl+R reload, Ctrl+Shift+I developer tools) would reset the
    // window in the middle of a conversion
    Menu.setApplicationMenu(null);
    loadSettings(); recovered = recoverInterrupted(); wireIpc(); createWindow();
    log(`start ${APP_VERSION} ffmpeg=${FFMPEG} data=${app.getPath('userData')}${PORTABLE ? ' (portable)' : ' (not portable: the folder next to FrameForge.exe cannot be written)'}${PORTABLE && PORTABLE.migrated.length ? ' took over ' + PORTABLE.migrated.join(', ') + ' from the old settings folder' : ''}`);
    try { fs.mkdirSync(tempDir(), { recursive: true }); } catch {}
    capsPromise = detectHardware().then((c) => { log(`startup: hardware check done ${Date.now() - T_LAUNCH} ms after launch`); return c; });
    if (process.env.FRAMEFORGE_WATCH) setTimeout(() => startWatch(process.env.FRAMEFORGE_WATCH), 1500); // tests only
    if (process.env.FRAMEFORGE_SELFTEST) require('./selftest')(win, app, { fakeInstall: (a, b) => ffReady(a, b, 'ffmpeg version test') });
  });
  // Closing while converting: stop ffmpeg, let an overwrite that is already moving files finish (so no original is
  // left in the Recycle Bin without its replacement and undo entry), then remove partial results before quitting.
  app.on('window-all-closed', async () => {
    if (upgradeAbort) { try { upgradeAbort.abort(); } catch {} }
    cancelAll(); stopWatch(); clearCompare();
    const t0 = Date.now();
    while ((running.size || placing) && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 100));
    // a result whose original was already moved away may be the only copy: leave it for recovery at next start
    const inPlace = new Set(journal.replace.map((r) => r.tmp));
    for (const f of tmpOutputs.keys()) { if (inPlace.has(f)) { log('left for recovery: ' + f); continue; } try { fs.unlinkSync(f); log('removed unfinished ' + f); } catch {} }
    if (placing) log('closing while an overwrite step is still running; it is finished or rolled back at next start');
    try { fs.rmSync(tempDir(), { recursive: true, force: true }); } catch {}
    app.quit();
  });
}
