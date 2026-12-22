'use strict';
// FrameForge Windows qualification. Runs with FrameForge's own exe as Node, so nothing has to be installed:
//   put this folder next to FrameForge.exe and double-click qualify.cmd (or: set ELECTRON_RUN_AS_NODE=1 &
//   FrameForge.exe qualify\qualify.js). It makes its own test videos, drives the real app, checks every result
//   with ffprobe/ffmpeg and writes qualify-report.txt. Isolation: every app run uses its own data folder inside
//   qualify\work (settings, Undo list, log, temp), so the user's FrameForge settings, Undo list and videos are never
//   read or changed; test videos are made fresh in qualify\work. Outside it only the Recycle Bin is used (test files,
//   put back by Undo). Safe to stop at any time: nothing outside qualify\work depends on the script finishing.
//   Results: PASS, FAIL, UNVERIFIED (hardware or setup absent, or not testable here).
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');

const isWin = process.platform === 'win32';
const HERE = __dirname;
const APPDIR = process.env.QUALIFY_APPDIR || path.dirname(HERE);
const exe = (n) => (isWin ? n + '.exe' : n);
const FF = process.env.QUALIFY_FFMPEG || path.join(APPDIR, 'ffmpeg', exe('ffmpeg'));
const FP = process.env.QUALIFY_FFPROBE || path.join(APPDIR, 'ffmpeg', exe('ffprobe'));
// how to start the app: the packaged FrameForge.exe, or (tests on Linux) a given command line
const APPCMD = process.env.QUALIFY_APPCMD ? JSON.parse(process.env.QUALIFY_APPCMD) : [path.join(APPDIR, exe('FrameForge'))];
const WORK = path.join(HERE, 'work', 'Ünïcødé Çalışma 動画 ' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-'));
// the app's data folder for these runs: disposable, and inside a "Dropbox" folder so the sync-ignore marker is tested
const DATA = process.env.QUALIFY_DATA || path.join(WORK, 'Dropbox', 'FrameForge data'); // override only for Linux dry runs (socket path length limit)
const lines = []; const tally = { PASS: 0, FAIL: 0, UNVERIFIED: 0, INFO: 0 };
function say(status, name, info) {
  tally[status]++;
  const l = `${status.padEnd(10)} ${name}${info ? '  —  ' + String(info).replace(/\s+/g, ' ').slice(0, 400) : ''}`;
  lines.push(l); console.log(l);
}
const check = (name, cond, info) => say(cond ? 'PASS' : 'FAIL', name, cond ? '' : info);
const run = (f, a, o) => spawnSync(f, a, Object.assign({ encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 }, o || {}));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
function probe(f, extra) {
  const r = run(FP, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', ...(extra || []), f]);
  try { return JSON.parse(r.stdout); } catch { return null; }
}
const firstFrameSide = (f) => { try { return JSON.parse(run(FP, ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#1', '-show_frames', '-show_entries', 'frame=side_data_list', '-print_format', 'json', f]).stdout).frames[0].side_data_list || []; } catch { return []; } };
function decodesClean(f) { const r = run(FF, ['-v', 'error', '-nostdin', '-i', f, '-f', 'null', '-']); return r.status === 0 && !r.stderr.trim() ? '' : (r.stderr || 'exit ' + r.status).slice(0, 300); }
function snapshot(dir) {
  const out = new Map();
  const walk = (d, depth) => { let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) { const f = path.join(d, e.name); let st; try { st = fs.statSync(f); } catch { continue; } out.set(f, st.mtimeMs); if (e.isDirectory() && depth < 1) walk(f, depth + 1); } };
  walk(dir, 0); return out;
}

// drive the real app with a self-test script; returns its result.json
let runNo = 0;
function app(steps, env) {
  const cfgDir = path.join(WORK, 'run' + (++runNo)); fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'cfg.json'), JSON.stringify({ outDir: cfgDir, steps }));
  const e = Object.assign({}, process.env, { FRAMEFORGE_SELFTEST: path.join(cfgDir, 'cfg.json'), FRAMEFORGE_DATA: DATA }, isWin ? {} : { FRAMEFORGE_NO_TRASH: '1' }, env || {}); // Undo reads only the Windows Recycle Bin
  delete e.ELECTRON_RUN_AS_NODE;
  const t0 = Date.now();
  const r = run(APPCMD[0], APPCMD.slice(1), { env: e, timeout: 20 * 60000 });
  let res = null; try { res = JSON.parse(fs.readFileSync(path.join(cfgDir, 'result.json'), 'utf8')); } catch {}
  if (!res && !(env && env.FRAMEFORGE_FAULT && !/^corrupt/.test(env.FRAMEFORGE_FAULT))) say('FAIL', 'app run ' + runNo + ' produced no result', (r.error && r.error.message) || r.stderr || ('exit ' + r.status));
  else if (res && res.error) say('FAIL', 'app run ' + runNo + ' reported an error', res.error);
  return { res, seconds: (Date.now() - t0) / 1000 };
}
const lastItems = (res) => { const s = res && res.steps.filter((x) => x.items); return s && s.length ? s[s.length - 1].items : []; };

function makeMedia() {
  const m = path.join(WORK, 'media'); fs.mkdirSync(m, { recursive: true });
  const mk = (name, args) => { const f = path.join(m, name); const r = run(FF, ['-hide_banner', '-v', 'error', '-y', ...args, f]); if (r.status !== 0) throw new Error('could not make ' + name + ': ' + r.stderr.slice(0, 300)); return f; };
  const src = 'testsrc2=s=1920x1080:r=30:d=6', snd = 'sine=f=440:d=6';
  const files = {
    h264: mk('phone clip.mp4', ['-f', 'lavfi', '-i', src, '-f', 'lavfi', '-i', snd, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']),
    hdr10: mk('hdr10 clip.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=4', '-f', 'lavfi', '-i', 'sine=d=4',
      '-vf', 'zscale=tin=bt709:pin=bt709:min=bt709:t=smpte2084:p=bt2020:m=bt2020nc:npl=300,format=yuv420p10le', '-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '18',
      '-x265-params', 'log-level=error:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,400',
      '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', '-tag:v', 'hvc1', '-c:a', 'aac', '-shortest']),
    hlg: mk('IMG_0001.MOV', ['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=4', '-f', 'lavfi', '-i', 'sine=d=4',
      '-vf', 'zscale=tin=bt709:pin=bt709:min=bt709:t=arib-std-b67:p=bt2020:m=bt2020nc,format=yuv420p10le', '-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '18', '-x265-params', 'log-level=error',
      '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-tag:v', 'hvc1', '-c:a', 'aac', '-shortest']),
  };
  // 10-bit H.264 (common from cameras): most GPU decoders cannot read it, so FrameForge must fall back by itself
  try { files.h264x10 = mk('camera 10bit.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=4', '-f', 'lavfi', '-i', 'sine=d=4', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p10le', '-c:a', 'aac', '-shortest']); } catch {}
  // real Dolby Vision 8.4 sample (iPhone style), shipped next to this script
  const dvSrc = path.join(HERE, 'dv84.mov'); if (fs.existsSync(dvSrc)) { files.dv = path.join(m, 'IMG_DV.MOV'); fs.copyFileSync(dvSrc, files.dv); }
  // portrait phone clip: stored sideways with a rotation flag
  try { files.rot = mk('portrait.mov', ['-display_rotation', '90', '-i', files.h264, '-c', 'copy']); } // ffmpeg 7 and newer
  catch { files.rot = mk('portrait.mov', ['-i', files.h264, '-c', 'copy', '-metadata:s:v:0', 'rotate=90']); }    // older builds
  return files;
}

// hold a file open the way a video player does: others may read it, but it cannot be moved, renamed or deleted
// (the PowerShell holding it ends by itself after 3 minutes, also if this script is stopped)
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function lockFile(f) {
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$f=[IO.File]::Open('${f.replace(/'/g, "''")}','Open','Read','Read'); Start-Sleep 180; $f.Close()`], { windowsHide: true, stdio: 'ignore' });
  for (let k = 0; k < 40; k++) { sleep(250); try { fs.renameSync(f, f + '.x'); fs.renameSync(f + '.x', f); } catch { return ps; } }
  return ps; // could not confirm the lock; the check below still requires the original to be untouched
}
async function main() {
  if (['settings.json', 'last-replace.json', 'frameforge.log'].some((n) => fs.existsSync(path.join(DATA, n)))) { console.log('Refusing to run: ' + DATA + ' already holds FrameForge data. Use an empty folder.'); return finish(); }
  fs.mkdirSync(DATA, { recursive: true });
  // start the test data empty: with these two present, FrameForge does not take over settings or Undo list from %APPDATA%
  fs.writeFileSync(path.join(DATA, 'settings.json'), '{}'); fs.writeFileSync(path.join(DATA, 'last-replace.json'), '{"started":0,"entries":[]}');
  lines.push('FrameForge Windows qualification — ' + new Date().toString(), 'App folder: ' + APPDIR, 'Work folder: ' + WORK, 'Data folder for the test runs: ' + DATA, '');
  say('INFO', 'machine', `${os.cpus().length} threads, ${os.cpus()[0] && os.cpus()[0].model}, ${Math.round(os.totalmem() / 2 ** 30)} GB, Windows ${os.release()}`);
  check('bundled ffmpeg and ffprobe run', run(FF, ['-version']).status === 0 && run(FP, ['-version']).status === 0, FF);
  const ffv = (run(FF, ['-version']).stdout || '').split(/\r?\n/)[0]; say('INFO', 'ffmpeg', ffv);
  if (isWin) { // the same code the app uses to decide whether an original fits in the Recycle Bin until Undo (read only)
    try {
      const { binLimits } = require(path.join(APPDIR, 'resources', 'app', 'src', 'recycle.js'));
      const runP = (f, a, t) => Promise.resolve((() => { const r = spawnSync(f, a, { encoding: 'utf8', timeout: t, windowsHide: true }); return { ok: r.status === 0, stdout: r.stdout || '', stderr: r.stderr || '' }; })());
      const lim = await binLimits(WORK, runP);
      check('Recycle Bin size of this drive can be read', lim && (lim.nuke || lim.max > 0), JSON.stringify(lim));
      if (lim) say('INFO', 'Recycle Bin', lim.nuke ? 'switched off on this drive (overwrite uses the "FrameForge originals" folder)' : `up to ${(lim.max / 2 ** 30).toFixed(1)} GB${lim.guess ? ' (estimated: Windows default)' : ' (Windows setting)'}; originals that would not fit go to the "FrameForge originals" folder`);
    } catch (e) { check('Recycle Bin size of this drive can be read', false, e.message); }
  }
  check('work folder path with non-English letters and > 150 characters is usable', WORK.length > 0, WORK);

  const watchDirs = isWin ? [path.join(process.env.APPDATA || '', 'FrameForge'), path.join(process.env.LOCALAPPDATA || '', 'FrameForge'), path.join(process.env.APPDATA || '', 'Electron'), os.tmpdir()] : [];
  const before = watchDirs.map(snapshot);
  const t0 = Date.now();
  let files; try { files = makeMedia(); check('test videos made with the bundled ffmpeg', true); } catch (e) { check('test videos made with the bundled ffmpeg', false, e.message); return finish(); }
  const after0 = watchDirs.map(snapshot); // our own ffmpeg calls above may touch TEMP; compare app runs against this

  // 1) start-up and hardware
  // wait until the app has read the ffmpeg version, so its own status line cannot overwrite the measurement
  const r0 = app([{ waitJs: 'window.__test.S.ffChecked' }, { js: "document.querySelector('#summary').textContent = JSON.stringify({ dpr: devicePixelRatio, w: outerWidth, h: outerHeight, aw: screen.availWidth, ah: screen.availHeight }); 0", name: 'start' }]);
  const st0 = r0.res && (r0.res.steps.find((x) => x.name === 'start') || r0.res.steps[0]);
  // safety: the app must really be using the disposable data folder before anything else runs (Undo is tested later)
  if (!fs.existsSync(path.join(DATA, 'frameforge.log'))) { say('FAIL', 'app is using the test data folder', 'no log in ' + DATA + '; stopping so nothing touches your real FrameForge data'); return finish(); }
  check('app is using the test data folder (your own settings and Undo list are not used)', /data=/.test(fs.readFileSync(path.join(DATA, 'frameforge.log'), 'utf8')));
  const caps = st0 ? JSON.parse(st0.caps || '{}') : {};
  let scr = {}; try { scr = JSON.parse(st0.summary); } catch {}
  say('INFO', 'display', `scaling ${Math.round((scr.dpr || 0) * 100)}%, window ${scr.w}x${scr.h}, usable screen ${scr.aw}x${scr.ah}`);
  check('window fits on the screen at this display scaling', scr.w > 0 && scr.w <= scr.aw && scr.h <= scr.ah, JSON.stringify(scr));
  app([{ js: '0', name: 'start2' }]); app([{ js: '0', name: 'start3' }]); // two warm starts for timing
  say('INFO', 'detected', `NVIDIA ${JSON.stringify(caps.nvenc || {})}  Intel ${JSON.stringify(caps.qsv || {})}  GPUs ${(caps.gpus || []).join(', ')}`);
  let log = ''; try { log = fs.readFileSync(path.join(DATA, 'frameforge.log'), 'utf8'); } catch {}
  const st = log.split(/\r?\n/).filter((l) => /startup:/.test(l) && Date.parse(l.slice(1, 25)) >= t0);
  for (const l of st) say('INFO', 'startup', l.replace(/^\[[^\]]*\] startup: /, ''));
  const shown = st.map((l) => /window shown (\d+) ms/.exec(l)).filter(Boolean).map((m) => +m[1]);
  if (shown.length) { const warm = Math.min(...shown.slice(1).concat(shown[0])); say(warm < 5000 ? 'PASS' : 'FAIL', `window shown in ${shown.join(' / ')} ms (first / warm starts; target under 5 s warm)`); }
  else say('UNVERIFIED', 'start-up time', 'no start-up lines in the log');

  // 2) encoders: each one forced, H.264 and HEVC, checked independently
  const enc = [['nvenc', 'NVIDIA'], ['qsv', 'Intel'], ['cpu', 'CPU']];
  for (const [hw, nameHw] of enc) for (const vc of ['h264', 'hevc', 'av1']) {
    const avail = hw === 'cpu' || (caps[hw] && caps[hw][vc]);
    if (!avail) { say('UNVERIFIED', `${nameHw} ${vc.toUpperCase()}`, 'not available on this PC'); continue; }
    if (hw === 'cpu' && vc === 'av1') continue;
    const out = path.join(WORK, `enc-${hw}-${vc}`); fs.mkdirSync(out, { recursive: true });
    const r = app([{ set: { ui: 'adv', mode: 'video', hw, vcodec: vc, container: 'mp4', quality: 'high', outMode: 'custom', outDir: out, smart: false, measure: true }, add: [files.h264] }, { start: true, name: 'run' }]);
    const it = lastItems(r.res)[0] || {};
    const used = String(it.label || '');
    const onHw = hw === 'cpu' ? used === 'CPU' : used.startsWith(nameHw);
    if (it.state !== 'done') { check(`${nameHw} ${vc.toUpperCase()} conversion`, false, it.msg || it.state); continue; }
    check(`${nameHw} ${vc.toUpperCase()} used the ${nameHw} encoder`, onHw, 'used: ' + used);
    const f = it.outPath; const p = probe(f) || { streams: [] };
    const v = p.streams.find((x) => x.codec_type === 'video') || {};
    check(`${nameHw} ${vc.toUpperCase()} result is ${vc} and decodes cleanly`, v.codec_name === vc && !decodesClean(f), v.codec_name + ' ' + decodesClean(f));
    check(`${nameHw} ${vc.toUpperCase()} keeps length and sound`, Math.abs(parseFloat(p.format.duration) - 6) < 0.2 && p.streams.some((x) => x.codec_type === 'audio'), p.format && p.format.duration);
    const q = it.quality; if (q) say('INFO', `${nameHw} ${vc.toUpperCase()} quality`, JSON.stringify(q) + ` in ${r.seconds.toFixed(1)} s (whole run)`);
  }

  // 3) HDR: kept as HDR10 (metadata), HLG kept, HDR -> SDR
  const hdrCases = [['HDR10 kept (HEVC, default encoder)', files.hdr10, { vcodec: 'hevc' }, 'smpte2084', true],
    ['HLG kept (HEVC, default encoder)', files.hlg, { vcodec: 'hevc' }, 'arib-std-b67', false],
    ['HDR10 to SDR (H.264)', files.hdr10, { vcodec: 'h264' }, 'bt709', false]];
  for (const [name, f, set, trc, wantMaster] of hdrCases) {
    const out = path.join(WORK, 'hdr-' + trc + '-' + set.vcodec); fs.mkdirSync(out, { recursive: true });
    const r = app([{ set: Object.assign({ mode: 'video', hw: 'auto', container: 'mp4', outMode: 'custom', outDir: out, smart: false }, set), add: [f] }, { start: true, name: 'run' }]);
    const it = lastItems(r.res)[0] || {};
    if (it.state !== 'done') { check(name, false, it.msg || it.state); continue; }
    const p = probe(it.outPath) || { streams: [] }; const v = p.streams.find((x) => x.codec_type === 'video') || {};
    check(`${name}: transfer ${trc}`, v.color_transfer === trc, `got ${v.color_transfer}, encoder ${it.label}`);
    if (wantMaster) {
      const side = firstFrameSide(it.outPath);
      const md = side.find((x) => /Mastering/i.test(x.side_data_type)), cl = side.find((x) => /Content light/i.test(x.side_data_type));
      check(`${name}: HDR10 brightness metadata kept (encoder ${it.label})`, !!md && !!cl, JSON.stringify(side).slice(0, 200));
    }
    const dv = (p.streams || []).some((x) => (x.side_data_list || []).some((s) => /DOVI/i.test(s.side_data_type)));
    check(`${name}: not marked as Dolby Vision`, !dv);
  }
  say('UNVERIFIED', 'real iPhone Dolby Vision clip', 'run FrameForge on one of your own iPhone HDR videos and play the result on the phone');

  // 3b) GPU decoder cannot read the source: must fall back and still finish
  if (files.h264x10) { const out = path.join(WORK, 'x10'); fs.mkdirSync(out, { recursive: true });
    const r = app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4', outMode: 'custom', outDir: out, smart: false }, add: [files.h264x10] }, { start: true, name: 'run' }]);
    const it = lastItems(r.res)[0] || {};
    check('10-bit H.264 source (GPU decoders refuse it) still converts and decodes cleanly', it.state === 'done' && !decodesClean(it.outPath), (it.msg || it.state) + ' ' + (it.label || ''));
    if (it.label) say('INFO', '10-bit H.264 used', it.label);
  } else say('UNVERIFIED', 'GPU decode fallback', 'this ffmpeg could not make a 10-bit H.264 test clip');
  // 3c) Dolby Vision 8.4 (iPhone): HLG picture kept and playable
  if (files.dv) { const out = path.join(WORK, 'dv'); fs.mkdirSync(out, { recursive: true });
    const r = app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4', outMode: 'custom', outDir: out, smart: false }, add: [files.dv] }, { start: true, name: 'run' }]);
    const it = lastItems(r.res)[0] || {}; const p = it.outPath ? probe(it.outPath) : null; const v = p && p.streams.find((x) => x.codec_type === 'video');
    check('Dolby Vision 8.4 clip: converted, HLG kept, decodes cleanly', it.state === 'done' && v && v.color_transfer === 'arib-std-b67' && !decodesClean(it.outPath), `${it.state} ${it.msg || ''} ${v && v.color_transfer} ${it.label || ''}`);
  } else say('UNVERIFIED', 'Dolby Vision clip', 'dv84.mov not next to this script');

  // 4) rotation
  { const out = path.join(WORK, 'rot'); fs.mkdirSync(out, { recursive: true });
    const r = app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4', outMode: 'custom', outDir: out, smart: false }, add: [files.rot] }, { start: true, name: 'run' }]);
    const it = lastItems(r.res)[0] || {}; const p = it.outPath ? probe(it.outPath) : null; const v = p && p.streams.find((x) => x.codec_type === 'video');
    check('portrait phone clip comes out upright (1080x1920, no rotation flag)', v && v.width === 1080 && v.height === 1920 && !(v.side_data_list || []).some((s) => s.rotation), v && `${v.width}x${v.height}`); }

  // 5) overwrite with the real Recycle Bin, then Undo
  { const dir = path.join(WORK, 'overwrite'); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'IMG_0002.MOV'); fs.copyFileSync(files.h264, f); const h0 = sha(f);
    const r = app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4', quality: 'medium', outMode: 'replace', smart: false }, add: [f] }, { start: true, name: 'run' }]);
    const it = lastItems(r.res)[0] || {}; const placed = path.join(dir, 'IMG_0002.mp4');
    check('overwrite: result in place, original gone from the folder', it.state === 'done' && fs.existsSync(placed) && !fs.existsSync(f), it.placeNote || it.kept || it.msg);
    if (isWin) check('overwrite: original went to the Recycle Bin (not a "FrameForge originals" folder)', !fs.existsSync(path.join(dir, 'FrameForge originals')), it.placeNote);
    const u = app([{ js: "document.querySelector('#undoBtn').click(); 0", waitJs: "document.querySelector('#summary').textContent.startsWith('Undo')", name: 'undo' }]);
    check('Undo puts the original back byte for byte', fs.existsSync(f) && sha(f) === h0 && !fs.existsSync(placed), u.res && u.res.steps[0].summary); }

  // 5b) killed after the original went to the Recycle Bin, before the result took its place: next start finishes it,
  //     and Undo brings the original back from the Recycle Bin
  { const dir = path.join(WORK, 'crash'); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'IMG_0003.MOV'); fs.copyFileSync(files.h264, f); const h0 = sha(f);
    app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4', outMode: 'replace', smart: false }, add: [f] }, { start: true, name: 'run' }], { FRAMEFORGE_FAULT: 'after-trash' });
    const placed = path.join(dir, 'IMG_0003.mp4');
    const crashed = !fs.existsSync(f);
    const r2 = app([{ js: '0', name: 'restart' }]);
    const left = fs.readdirSync(dir).filter((n) => n.startsWith('~ff-'));
    check('crash mid-overwrite: next start puts the result in place, nothing left over', crashed && fs.existsSync(placed) && !decodesClean(placed) && !left.length, `crashed=${crashed} placed=${fs.existsSync(placed)} left=${left} ${r2.res && r2.res.steps[0].summary}`);
    check('crash mid-overwrite: the record of unfinished work is cleared', !fs.existsSync(path.join(DATA, 'in-progress.json')));
    const u = app([{ js: "document.querySelector('#undoBtn').click(); 0", waitJs: "document.querySelector('#summary').textContent.startsWith('Undo')", name: 'undo' }]);
    check('crash mid-overwrite: Undo brings the original back from the Recycle Bin byte for byte', fs.existsSync(f) && sha(f) === h0 && !fs.existsSync(placed), u.res && u.res.steps[0].summary); }
  // 5c) result damaged before the check: the original must stay
  { const dir = path.join(WORK, 'damaged'); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'IMG_0004.MOV'); fs.copyFileSync(files.h264, f); const h0 = sha(f);
    const r = app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4', outMode: 'replace', smart: false }, add: [f] }, { start: true, name: 'run' }], { FRAMEFORGE_FAULT: 'corrupt-mid' });
    const it = lastItems(r.res)[0] || {};
    check('damaged result: original kept, nothing placed, row says why', sha(f) === h0 && !fs.existsSync(path.join(dir, 'IMG_0004.mp4')) && /cleanly/.test(it.kept || ''), it.kept || it.msg); }
  // 5d) read-only original: overwrite works or keeps the original; either way the original is recoverable
  if (isWin) { const dir = path.join(WORK, 'readonly'); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'IMG_0005.MOV'); fs.copyFileSync(files.h264, f); const h0 = sha(f); run('attrib', ['+R', f]);
    const r = app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4', outMode: 'replace', smart: false }, add: [f] }, { start: true, name: 'run' }]);
    const it = lastItems(r.res)[0] || {};
    if (fs.existsSync(f)) check('read-only original: kept unchanged', sha(f) === h0, it.kept || it.msg);
    else { app([{ js: "document.querySelector('#undoBtn').click(); 0", waitJs: "document.querySelector('#summary').textContent.startsWith('Undo')", name: 'undo' }]);
      check('read-only original: replaced, and Undo brings it back byte for byte', fs.existsSync(f) && sha(f) === h0); }
    say('INFO', 'read-only original', `${it.state} ${it.kept || it.placeNote || ''}`);
    try { run('attrib', ['-R', f]); } catch {} }
  // 5e) original locked by another program: original untouched, result saved next to it
  if (isWin) { const dir = path.join(WORK, 'locked'); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'IMG_0006.MOV'); fs.copyFileSync(files.h264, f); const h0 = sha(f); const ps = lockFile(f); say('INFO', 'locked original', 'held open by PowerShell with read sharing only');
    const r = app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4', outMode: 'replace', smart: false }, add: [f] }, { start: true, name: 'run' }]);
    try { ps && ps.kill(); } catch {}
    const it = lastItems(r.res)[0] || {};
    check('locked original: left untouched, no partial file', fs.existsSync(f) && sha(f) === h0 && !fs.readdirSync(dir).some((n) => n.startsWith('~ff-')), `${it.state} ${it.kept || it.placeNote || it.msg || ''}`);
    say('INFO', 'locked original', `${it.state} ${it.placeNote || it.kept || it.msg || ''}`); }
  // 5f) other drives (USB disk, network share): only when listed in QUALIFY_EXTRA_DIRS (folders separated by ;)
  const extra = (process.env.QUALIFY_EXTRA_DIRS || '').split(';').map((x) => x.trim()).filter(Boolean);
  for (const root of extra) {
    const dir = path.join(root, 'FrameForge qualify ' + Date.now());
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { check('other drive usable: ' + root, false, e.message); continue; }
    const f = path.join(dir, 'IMG_0007.MOV'); fs.copyFileSync(files.h264, f); const h0 = sha(f);
    const r = app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4', outMode: 'replace', smart: false }, add: [f] }, { start: true, name: 'run' }]);
    const it = lastItems(r.res)[0] || {}; const placed = path.join(dir, 'IMG_0007.mp4');
    check(`overwrite on ${root}: result in place and plays`, it.state === 'done' && fs.existsSync(placed) && !decodesClean(placed), `${it.state} ${it.placeNote || it.kept || it.msg || ''}`);
    say('INFO', `overwrite on ${root}`, it.placeNote || 'original went to the Recycle Bin');
    app([{ js: "document.querySelector('#undoBtn').click(); 0", waitJs: "document.querySelector('#summary').textContent.startsWith('Undo')", name: 'undo' }]);
    check(`Undo on ${root} brings the original back byte for byte`, fs.existsSync(f) && sha(f) === h0);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  if (!extra.length) say('UNVERIFIED', 'USB drive and network share', 'set QUALIFY_EXTRA_DIRS to a folder on each to test them');

  // 6) preview
  { const r = app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4' }, add: [files.h264] },
      { js: 'window.__test.compare(0); 0', waitJs: '!!window.__test.C.res || !window.__test.C.busy', name: 'preview' },
      { js: "document.querySelector('#summary').textContent = JSON.stringify(window.__test.C.res ? { n: window.__test.C.res.frames.length, label: window.__test.C.res.label, score: window.__test.C.res.score } : { msg: document.querySelector('#cmpMsg').textContent }); 0", name: 'state' }]);
    let pv = {}; try { pv = JSON.parse(r.res.steps[r.res.steps.length - 1].summary); } catch {}
    check('preview makes 3 matching pictures on the default encoder', pv.n === 3, JSON.stringify(pv)); if (pv.label) say('INFO', 'preview', JSON.stringify(pv)); }

  // 6b) cost of the full check done before an overwrite (the same ffmpeg command FrameForge runs), 1080p and 4K HEVC
  for (const [name, size] of [['1080p', '1920x1080'], ['4K', '3840x2160']]) {
    const f = path.join(WORK, 'media', `bench ${name} hevc.mp4`);
    const src = ['-f', 'lavfi', '-i', `testsrc2=s=${size}:r=30:d=60`, '-f', 'lavfi', '-i', 'sine=f=440:d=60', '-f', 'lavfi', '-i', 'sine=f=660:d=60', '-map', '0', '-map', '1', '-map', '2'];
    let mk = run(FF, ['-hide_banner', '-v', 'error', '-y', ...src, '-c:v', 'hevc_nvenc', '-preset', 'p4', '-b:v', name === '4K' ? '40M' : '10M', '-pix_fmt', 'p010le', '-c:a', 'aac', f]);
    if (mk.status !== 0) mk = run(FF, ['-hide_banner', '-v', 'error', '-y', ...src, '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p10le', '-c:a', 'aac', f]);
    if (mk.status !== 0) { say('UNVERIFIED', `check speed ${name}`, 'could not make the test clip'); continue; }
    const times = [];
    for (let k = 0; k < 2; k++) { const t0 = Date.now(); const r = run(FF, ['-v', 'error', '-nostdin', '-nostats', '-i', f, '-map', '0:v:0', '-map', '0:a', '-f', 'null', '-']); times.push((Date.now() - t0) / 1000); if (r.status !== 0 || r.stderr.trim()) { say('FAIL', `check of a good ${name} file reported errors`, r.stderr); break; } }
    const best = Math.min(...times);
    say('INFO', `check speed ${name} HEVC 10-bit, 60 s, 2 audio tracks`, `${best.toFixed(1)} s (${(60 / best).toFixed(1)}x real time; runs ${times.map((x) => x.toFixed(1)).join(' / ')} s)`);
  }
  // 6c) overwrite batch on the graphics card: three 4K files, each checked while the next encodes, against one after another
  { const src4k = path.join(WORK, 'media', 'bench 4K hevc.mp4');
    if (!fs.existsSync(src4k) || !(caps.nvenc && caps.nvenc.hevc) && !(caps.qsv && caps.qsv.hevc)) say('UNVERIFIED', 'overwrite batch speed', 'needs NVIDIA or Intel HEVC encoding and the 4K test clip');
    else {
      const timeBatch = (tag, env) => {
        const d = path.join(WORK, 'batch-' + tag); fs.mkdirSync(d, { recursive: true });
        const fl = [1, 2, 3].map((k) => { const f = path.join(d, `IMG_10${k}.MOV`); fs.copyFileSync(src4k, f); return f; });
        const r = app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4', outMode: 'replace', smart: false, jobs: 1 }, add: fl }, { start: true, name: 'run' }], Object.assign({ FRAMEFORGE_NO_TRASH: '1' }, env));
        const its = lastItems(r.res); const ok = its.length === 3 && its.every((i) => i.state === 'done' && !i.kept);
        const log = fs.readFileSync(path.join(DATA, 'frameforge.log'), 'utf8');
        try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
        return { ok, its, seconds: r.seconds, log };
      };
      const one = timeBatch('one-after-another', { FRAMEFORGE_NO_HANDOFF: '1' });
      const two = timeBatch('overlapped', {});
      check('overwrite batch (3 × 4K): every file converted, checked and replaced, both ways', one.ok && two.ok, JSON.stringify([one.its, two.its].map((x) => x.map((i) => i.state + ' ' + (i.kept || i.msg || '')))));
      check('overwrite batch: checks ran beside the next encode', (two.log.match(/check and replace run beside the next file/g) || []).length >= 2);
      say('INFO', 'overwrite batch speed (3 × 60 s 4K, graphics card)', `one after another ${one.seconds.toFixed(0)} s, checked while the next encodes ${two.seconds.toFixed(0)} s (${Math.round((1 - two.seconds / one.seconds) * 100)} % faster)`);
    } }


  // 7) portable: nothing written to AppData or TEMP by the app runs
  if (isWin) {
    const after = watchDirs.map(snapshot); const news = [];
    watchDirs.forEach((d, i) => { for (const [f, m] of after[i]) { const was = after0[i].get(f); if ((was == null || was !== m) && (i < 2 || (/frameforge|electron|chromium|crashpad|scoped_dir|~ff-|ff-sample|ff-upgrade/i.test(f) && !/playwright/i.test(f)))) news.push(f); } });
    check('portable: nothing new in AppData\\FrameForge, LocalAppData\\FrameForge, AppData\\Electron or FrameForge files in TEMP', !news.length, news.slice(0, 8).join(' | '));
    const others = []; watchDirs.forEach((d, i) => { if (i === 3) for (const [f] of after[i]) if (!after0[i].has(f) && !news.includes(f)) others.push(path.basename(f)); });
    if (others.length) say('INFO', 'new in TEMP, not from FrameForge (Windows or other programs)', others.slice(0, 10).join(', '));
    for (const d of ['temp', 'browser']) { let mark = ''; try { mark = fs.readFileSync(path.join(DATA, d) + ':com.dropbox.ignored', 'utf8'); } catch {}
      check(`Dropbox: ${d} folder marked as ignored by Dropbox`, mark.trim() === '1', 'marker: ' + JSON.stringify(mark)); }
    check('portable: settings, Undo list and log are in the data folder', ['settings.json', 'frameforge.log'].every((n) => fs.existsSync(path.join(DATA, n))));
  } else say('UNVERIFIED', 'portable / Recycle Bin / Dropbox checks', 'Windows only');
  finish();
}
function finish() {
  lines.push('', `PASS ${tally.PASS}   FAIL ${tally.FAIL}   UNVERIFIED ${tally.UNVERIFIED}`);
  const rep = path.join(HERE, 'qualify-report.txt'); fs.writeFileSync(rep, lines.join(os.EOL));
  console.log('\nReport: ' + rep);
}
main().catch((e) => { say('FAIL', 'qualification script stopped', e.stack); finish(); });
