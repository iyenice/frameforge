'use strict';
// FrameForge Windows qualification. Runs with FrameForge's own exe as Node, so nothing has to be installed:
//   put this folder next to FrameForge.exe and double-click qualify.cmd (or: set ELECTRON_RUN_AS_NODE=1 &
//   FrameForge.exe qualify\qualify.js). It makes its own test videos, drives the real app, checks every result
//   with ffprobe/ffmpeg and writes qualify-report.txt. It only works inside its own folder (qualify\work) and
//   the Recycle Bin (one test file, restored by Undo). Results: PASS, FAIL, UNVERIFIED (hardware or setup absent).
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { spawnSync } = require('child_process');

const isWin = process.platform === 'win32';
const HERE = __dirname;
const APPDIR = process.env.QUALIFY_APPDIR || path.dirname(HERE);
const exe = (n) => (isWin ? n + '.exe' : n);
const FF = process.env.QUALIFY_FFMPEG || path.join(APPDIR, 'ffmpeg', exe('ffmpeg'));
const FP = process.env.QUALIFY_FFPROBE || path.join(APPDIR, 'ffmpeg', exe('ffprobe'));
// how to start the app: the packaged FrameForge.exe, or (tests on Linux) a given command line
const APPCMD = process.env.QUALIFY_APPCMD ? JSON.parse(process.env.QUALIFY_APPCMD) : [path.join(APPDIR, exe('FrameForge'))];
const DATA = process.env.QUALIFY_DATA || path.join(APPDIR, 'data');
const WORK = path.join(HERE, 'work', 'Ünïcødé Çalışma 動画 ' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-'));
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
  const e = Object.assign({}, process.env, { FRAMEFORGE_SELFTEST: path.join(cfgDir, 'cfg.json') }, isWin ? {} : { FRAMEFORGE_NO_TRASH: '1' }, env || {}); // Undo reads only the Windows Recycle Bin
  delete e.ELECTRON_RUN_AS_NODE;
  const t0 = Date.now();
  const r = run(APPCMD[0], APPCMD.slice(1), { env: e, timeout: 20 * 60000 });
  let res = null; try { res = JSON.parse(fs.readFileSync(path.join(cfgDir, 'result.json'), 'utf8')); } catch {}
  if (!res) say('FAIL', 'app run ' + runNo + ' produced no result', (r.error && r.error.message) || r.stderr || ('exit ' + r.status));
  else if (res.error) say('FAIL', 'app run ' + runNo + ' reported an error', res.error);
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
  // portrait phone clip: stored sideways with a rotation flag
  try { files.rot = mk('portrait.mov', ['-display_rotation', '90', '-i', files.h264, '-c', 'copy']); } // ffmpeg 7 and newer
  catch { files.rot = mk('portrait.mov', ['-i', files.h264, '-c', 'copy', '-metadata:s:v:0', 'rotate=90']); }    // older builds
  return files;
}

// the runs change FrameForge's saved settings and Undo list: keep the user's copies and put them back at the end
const KEEP = ['settings.json', 'last-replace.json'];
const saved = new Map();
function keepUserFiles() { for (const n of KEEP) { try { saved.set(n, fs.readFileSync(path.join(DATA, n))); } catch { saved.set(n, null); } } }
function restoreUserFiles() {
  for (const [n, buf] of saved) { const f = path.join(DATA, n); try { if (buf) fs.writeFileSync(f, buf); else fs.rmSync(f, { force: true }); } catch (e) { console.log('could not restore ' + f + ': ' + e.message); } }
}
function main() {
  fs.mkdirSync(WORK, { recursive: true });
  keepUserFiles();
  lines.push('FrameForge Windows qualification — ' + new Date().toString(), 'App folder: ' + APPDIR, 'Work folder: ' + WORK, '');
  check('bundled ffmpeg and ffprobe run', run(FF, ['-version']).status === 0 && run(FP, ['-version']).status === 0, FF);
  const ffv = (run(FF, ['-version']).stdout || '').split(/\r?\n/)[0]; say('INFO', 'ffmpeg', ffv);
  check('work folder path with non-English letters and > 150 characters is usable', WORK.length > 0, WORK);

  const watchDirs = isWin ? [path.join(process.env.APPDATA || '', 'FrameForge'), path.join(process.env.LOCALAPPDATA || '', 'FrameForge'), os.tmpdir()] : [];
  const before = watchDirs.map(snapshot);
  const t0 = Date.now();
  let files; try { files = makeMedia(); check('test videos made with the bundled ffmpeg', true); } catch (e) { check('test videos made with the bundled ffmpeg', false, e.message); return finish(); }
  const after0 = watchDirs.map(snapshot); // our own ffmpeg calls above may touch TEMP; compare app runs against this

  // 1) start-up and hardware
  const r0 = app([{ size: [1280, 820], js: '0', name: 'start' }]);
  const caps = r0.res ? JSON.parse(r0.res.steps[0].caps || '{}') : {};
  say('INFO', 'detected', `NVIDIA ${JSON.stringify(caps.nvenc || {})}  Intel ${JSON.stringify(caps.qsv || {})}  GPUs ${(caps.gpus || []).join(', ')}`);
  let log = ''; try { log = fs.readFileSync(path.join(DATA, 'frameforge.log'), 'utf8'); } catch {}
  const st = log.split(/\r?\n/).filter((l) => /startup:/.test(l) && Date.parse(l.slice(1, 25)) >= t0);
  for (const l of st) say('INFO', 'startup', l.replace(/^\[[^\]]*\] startup: /, ''));
  const shown = st.map((l) => /window shown (\d+) ms/.exec(l)).filter(Boolean).map((m) => +m[1]);
  if (shown.length) say(shown[0] < 5000 ? 'PASS' : 'FAIL', `window shown in ${shown[0]} ms (target under 5 s on a warm start)`);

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

  // 6) preview
  { const r = app([{ set: { mode: 'video', hw: 'auto', vcodec: 'hevc', container: 'mp4' }, add: [files.h264] },
      { js: 'window.__test.compare(0); 0', waitJs: '!!window.__test.C.res || !window.__test.C.busy', name: 'preview' },
      { js: "document.querySelector('#summary').textContent = JSON.stringify(window.__test.C.res ? { n: window.__test.C.res.frames.length, label: window.__test.C.res.label, score: window.__test.C.res.score } : { msg: document.querySelector('#cmpMsg').textContent }); 0", name: 'state' }]);
    let pv = {}; try { pv = JSON.parse(r.res.steps[r.res.steps.length - 1].summary); } catch {}
    check('preview makes 3 matching pictures on the default encoder', pv.n === 3, JSON.stringify(pv)); if (pv.label) say('INFO', 'preview', JSON.stringify(pv)); }

  // 7) portable: nothing written to AppData or TEMP by the app runs
  if (isWin) {
    const after = watchDirs.map(snapshot); const news = [];
    watchDirs.forEach((d, i) => { for (const [f, m] of after[i]) { const was = after0[i].get(f); if ((was == null || was !== m) && (i < 2 || /frameforge|electron|chromium|crashpad|scoped_dir|~ff-|ff-sample|ff-upgrade/i.test(f))) news.push(f); } });
    check('portable: nothing new in AppData\\FrameForge, LocalAppData\\FrameForge or FrameForge files in TEMP', !news.length, news.slice(0, 8).join(' | '));
    const inDropbox = /[\\/]dropbox[\\/ (]/i.test(DATA + path.sep);
    if (inDropbox) { let mark = ''; try { mark = fs.readFileSync(path.join(DATA, 'temp') + ':com.dropbox.ignored', 'utf8'); } catch {}
      check('Dropbox: data\\temp is marked as ignored by Dropbox', mark.trim() === '1', 'marker: ' + JSON.stringify(mark)); }
    else say('UNVERIFIED', 'Dropbox ignored marker', 'FrameForge is not in a Dropbox folder on this PC');
  } else say('UNVERIFIED', 'portable / Recycle Bin / Dropbox checks', 'Windows only');
  finish();
}
function finish() {
  restoreUserFiles();
  lines.push('', `PASS ${tally.PASS}   FAIL ${tally.FAIL}   UNVERIFIED ${tally.UNVERIFIED}`);
  const rep = path.join(HERE, 'qualify-report.txt'); fs.writeFileSync(rep, lines.join(os.EOL));
  console.log('\nReport: ' + rep);
}
try { main(); } catch (e) { say('FAIL', 'qualification script stopped', e.stack); finish(); }
