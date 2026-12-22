'use strict';
// Builder tests: unit checks + real conversions with the local ffmpeg (CPU paths),
// and a check that every option the app emits exists in the bundled Windows ffmpeg.
const assert = require('assert');
const fs = require('fs'), path = require('path'), os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const B = require('../src/builder');
const { parseProbe, FRAME_SIDE_ARGS, needsFrameSide, applyFrameSide } = require('../src/probe');
const SAMPLES = process.env.SAMPLES || require('path').join(__dirname, 'samples');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'fftest-'));
let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + String(e.message).split('\n').slice(0, 6).join('\n      ')); } };
const probe = (f) => { const p = parseProbe(JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', f]))); return needsFrameSide(p) ? applyFrameSide(p, JSON.parse(execFileSync('ffprobe', [...FRAME_SIDE_ARGS, f]))) : p; };
const item = (name, trim) => { const f = path.join(SAMPLES, name); return { path: f, probe: probe(f), trim: trim || { start: '', end: '' } }; };
const ALL = { ready: true, nvenc: { h264: 1, hevc: 1, av1: 1 }, qsv: { h264: 1, hevc: 1, av1: 1 }, amf: {} };
const NONE = { ready: true, nvenc: {}, qsv: {}, amf: {} };
let n = 0;
function convert(it, s, caps) {
  const plan = B.buildPlan(it, s, caps || NONE);
  assert(!plan.error, plan.error);
  const a = plan.attempts[plan.attempts.length - 1];
  const out = path.join(OUT, `o${n++}.${plan.ext}`);
  const r = spawnSync('ffmpeg', [...a.args, out], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, 'ffmpeg failed: ' + r.stderr.slice(-500) + '\n' + a.args.join(' '));
  verifyOutput(it, plan, out);
  return { plan, out, p: probe(out) };
}
// A clean exit is not proof: decode the whole result, compare its length with what was asked, and check that sound
// and picture end together.
function verifyOutput(it, plan, out) {
  const d = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', out, '-f', 'null', '-'], { encoding: 'utf8' });
  assert(d.status === 0 && !d.stderr.trim(), 'result does not decode cleanly: ' + d.stderr.slice(0, 300));
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', out]));
  const dur = parseFloat(j.format.duration), keyCut = /Copy/.test(plan.attempts[0].label) && (plan.trim || {}).start;
  if (plan.duration && !keyCut) assert(Math.abs(dur - plan.duration) <= Math.max(0.25, plan.duration * 0.02), `length ${dur} s, asked for ${plan.duration} s`);
  const v = j.streams.find((x) => x.codec_type === 'video'), auds = j.streams.filter((x) => x.codec_type === 'audio');
  const wantAudio = plan.attempts[0].args.filter((x) => /^0:a:\d+$/.test(x)).length;
  assert(auds.length >= wantAudio, `${auds.length} audio tracks in the result, ${wantAudio} expected`);
  if (v && auds.length && !keyCut) for (const au of auds) {
    const vd = parseFloat(v.duration || dur), ad = parseFloat(au.duration || dur);
    if (isFinite(vd) && isFinite(ad)) assert(Math.abs(vd - ad) <= 0.15, `sound and picture end ${Math.abs(vd - ad).toFixed(3)} s apart`);
  }
}
const has = (args, ...seq) => { const s = ' ' + args.join(' ') + ' '; return s.includes(' ' + seq.join(' ') + ' '); };

console.log('probe');
const h264 = item('h264_1080.mp4'), hevc = item('hevc10.mkv'), inter = item('inter.ts'), rot = item('rot.mov'), song = item('song.flac'), vp9 = item('vp9 clip (60fps).webm');
t('h264 sample', () => { assert.strictEqual(h264.probe.video.codec, 'h264'); assert.strictEqual(h264.probe.video.bitDepth, 8); assert(Math.abs(h264.probe.duration - 4) < 0.2); });
t('hevc 10-bit HDR, 2 audio, 1 sub', () => { const p = hevc.probe; assert.strictEqual(p.video.bitDepth, 10); assert(p.video.hdr); assert.strictEqual(p.audio.length, 2); assert.strictEqual(p.subs.length, 1); });
t('interlaced flagged', () => assert(inter.probe.video.interlaced));
t('rotation swaps display size', () => { const v = rot.probe.video; assert([90, 270].includes(v.rotation)); assert.strictEqual(v.dispW, 1080); assert.strictEqual(v.dispH, 1920); });
t('audio-only file', () => { assert.strictEqual(song.probe.video, null); assert.strictEqual(song.probe.audio.length, 1); });

console.log('plan');
t('auto order: NVIDIA GPU, NVIDIA mixed, Intel GPU, Intel mixed, CPU', () => {
  const pl = B.buildPlan(h264, { vcodec: 'hevc' }, ALL);
  assert.deepStrictEqual(pl.attempts.map((a) => a.hw), ['nvenc', 'nvenc', 'qsv', 'qsv', 'cpu']);
  assert(has(pl.attempts[0].args, '-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'));
  assert(!pl.attempts[0].args.includes('-vf'), 'no filters needed on the full GPU path');
  assert(has(pl.attempts[2].args, '-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv', '-c:v', 'h264_qsv'));
  assert(has(pl.attempts[0].args, '-tag:v', 'hvc1'));
});
t('GPU scaling uses scale_cuda / vpp_qsv', () => {
  const pl = B.buildPlan(h264, { vcodec: 'h264', resolution: '720' }, ALL);
  assert(has(pl.attempts[0].args, '-vf', 'scale_cuda=1280:720:interp_algo=lanczos'));
  assert(has(pl.attempts[2].args, '-vf', 'vpp_qsv=w=1280:h=720'));
  assert(has(pl.attempts[1].args, '-vf', 'scale=1280:720:flags=lanczos,format=nv12'));
});
t('rotated phone video skips the full GPU path, scales on display size', () => {
  const pl = B.buildPlan(rot, { vcodec: 'hevc', resolution: '720' }, ALL);
  assert.deepStrictEqual(pl.attempts.map((a) => a.label), ['NVIDIA · encode on GPU', 'Intel · encode on GPU', 'CPU']);
  assert.deepStrictEqual(pl.dims, { w: 720, h: 1280 });
});
t('10-bit to H.264 is 8-bit and skips full GPU; to HEVC keeps p010', () => {
  const a = B.buildPlan(hevc, { vcodec: 'h264' }, ALL);
  assert(!a.attempts.some((x) => x.args.includes('-hwaccel_output_format')));
  assert(a.attempts[0].args.join(' ').includes('format=nv12'));
  const b = B.buildPlan(hevc, { vcodec: 'hevc', resolution: '480' }, ALL);
  assert(b.attempts[0].args.includes('-hwaccel_output_format'));
  assert(b.attempts[1].args.join(' ').includes('format=p010le'));
  assert(b.attempts[b.attempts.length - 1].args.join(' ').includes('format=yuv420p10le'));
});
t('never upscales', () => assert.strictEqual(B.buildPlan(h264, { resolution: '2160' }, NONE).dims, null));
t('odd sizes are made even', () => assert.deepStrictEqual(B.targetDims({ dispW: 853, dispH: 479 }, 'source'), { w: 852, h: 478 }));
t('explicit NVIDIA without NVIDIA falls back to CPU with a note', () => {
  const pl = B.buildPlan(h264, { hw: 'nvenc' }, NONE); assert.strictEqual(pl.attempts.length, 1); assert(pl.notes.some((x) => /NVIDIA cannot encode/.test(x)));
});
t('CPU only never touches the GPU', () => assert.deepStrictEqual(B.buildPlan(h264, { hw: 'cpu' }, ALL).attempts.map((a) => a.hw), ['cpu']));
t('fps only ever lowered', () => {
  assert(!B.buildPlan(h264, { fps: '60' }, NONE).attempts[0].args.includes('-r'));
  assert(has(B.buildPlan(vp9, { fps: '30' }, NONE).attempts[0].args, '-r', '30'));
});
t('target size computes a video bitrate', () => {
  const pl = B.buildPlan(h264, { rateMode: 'size', targetMB: 2, audioMode: 'aac', audioBitrate: 128 }, ALL);
  const want = Math.round(2 * 8192 / pl.duration * 0.97 - 64); assert.strictEqual(pl.kbps, want); // mono source: 128k setting -> 64k
  assert(has(pl.attempts[0].args, '-b:v', want + 'k'));
});
t('trim: -ss before input, -t after', () => {
  const pl = B.buildPlan(item('h264_1080.mp4', { start: '1', end: '0:03' }), {}, NONE); const a = pl.attempts[0].args;
  assert(a.indexOf('-ss') < a.indexOf('-i') && a.indexOf('-t') > a.indexOf('-i')); assert.strictEqual(pl.duration, 2);
});
t('time parsing', () => { assert.strictEqual(B.parseTime('1:02:03.5'), 3723.5); assert.strictEqual(B.parseTime('90'), 90); assert.strictEqual(B.parseTime('abc'), null); assert.strictEqual(B.parseTime(''), null); });
t('extra args with quotes', () => assert.deepStrictEqual(B.splitArgs('-metadata title="My Trip" -x 1'), ['-metadata', 'title=My Trip', '-x', '1']));
t('video preset on audio-only file gives a clear error', () => assert(/no video/.test(B.buildPlan(song, {}, NONE).error)));
t('command line quoting', () => assert.strictEqual(B.commandLine('ffmpeg', ['-i', 'C:\\My Videos\\a.mp4']), 'ffmpeg -i "C:\\My Videos\\a.mp4"'));

t('two files at once: all workers stay on the primary GPU (do not combine GPUs)', () => {
  assert.strictEqual(B.buildPlan(h264, { vcodec: 'hevc' }, ALL, 0).attempts[0].hw, 'nvenc');
  assert.strictEqual(B.buildPlan(h264, { vcodec: 'hevc' }, ALL, 1).attempts[0].hw, 'nvenc');
  assert.strictEqual(B.buildPlan(h264, { vcodec: 'hevc' }, ALL, 2).attempts[0].hw, 'nvenc');
  assert.strictEqual(B.buildPlan(h264, { vcodec: 'hevc', hw: 'qsv' }, ALL, 1).attempts[0].hw, 'qsv');
});
t('NVENC CQ mode sets -maxrate 200M to avoid FFmpeg default bitrate ceiling', () => {
  const pl = B.buildPlan(h264, { vcodec: 'hevc', rateMode: 'quality', quality: 'high' }, ALL);
  assert(has(pl.attempts[0].args, '-cq', '25', '-b:v', '0', '-maxrate', '200M'));
  const br = B.buildPlan(h264, { vcodec: 'hevc', rateMode: 'bitrate', bitrateK: 6000 }, ALL);
  assert(has(br.attempts[0].args, '-b:v', '6000k', '-maxrate', '9000k'));
});
t('canSmartSkip: skips only true shrink-in-place Smart quality video jobs', () => {
  const check = (it, s) => B.canSmartSkip(s, it, B.buildPlan(it, s, NONE));
  assert.strictEqual(check(h264, { vcodec: 'hevc', rateMode: 'quality', quality: 'high', smart: true }), true, 'H.264 -> HEVC skippable');
  assert.strictEqual(check(hevc, { vcodec: 'hevc', rateMode: 'quality', quality: 'high', smart: true }), true, 'HEVC -> HEVC skippable');
  assert.strictEqual(check(hevc, { vcodec: 'h264', rateMode: 'quality', quality: 'high', smart: true }), false, 'HEVC -> H.264 Plays everywhere NOT skipped');
  assert.strictEqual(check(h264, { vcodec: 'hevc', rateMode: 'size', targetMB: 5, smart: true }), false, 'rateMode size NOT skipped');
  assert.strictEqual(check(h264, { vcodec: 'hevc', rateMode: 'bitrate', bitrateK: 2000, smart: true }), false, 'rateMode bitrate NOT skipped');
  assert.strictEqual(check(h264, { vcodec: 'hevc', rateMode: 'vmaf', targetVmaf: 93, smart: true }), false, 'rateMode vmaf NOT skipped');
  assert.strictEqual(check(h264, { vcodec: 'hevc', rateMode: 'quality', quality: 'custom', customQ: 24, smart: true }), false, 'customQ NOT skipped');
  assert.strictEqual(check(h264, { vcodec: 'hevc', rateMode: 'quality', quality: 'high', smart: false }), false, 'smart=false NOT skipped');
  assert.strictEqual(check(h264, { vcodec: 'hevc', resolution: '720', smart: true }), false, 'resize NOT skipped');
  assert.strictEqual(check(item('h264_1080.mp4', { start: '1', end: '3' }), { vcodec: 'hevc', smart: true }), false, 'trim NOT skipped');
  assert.strictEqual(check(vp9, { vcodec: 'hevc', fps: '30', smart: true }), false, 'fps change NOT skipped');
  assert.strictEqual(check(inter, { vcodec: 'hevc', smart: true }), false, 'deinterlace NOT skipped');
  assert.strictEqual(check(hevc, { vcodec: 'hevc', tenBit: '8bit', smart: true }), false, '10-bit -> 8-bit NOT skipped');
});
t('custom quality 0 is kept on the CPU (lossless) and becomes 1 on GPUs, where 0 means "automatic"', () => {
  const q = (hw, v) => B.qualityValue(hw, 'hevc', { quality: 'custom', customQ: v });
  assert.strictEqual(q('cpu', 0), 0); assert.strictEqual(q('nvenc', 0), 1); assert.strictEqual(q('qsv', 0), 1);
  assert.strictEqual(q('cpu', ''), 24, 'empty field: default'); assert.strictEqual(q('cpu', 18), 18); assert.strictEqual(q('cpu', 99), 51);
});
t('initialSearchQ interpolates targetVmaf and maps quality tiers', () => {
  assert.strictEqual(B.initialSearchQ('nvenc', 'hevc', { rateMode: 'quality', quality: 'high' }), 25);
  assert.strictEqual(B.initialSearchQ('nvenc', 'hevc', { rateMode: 'vmaf', targetVmaf: 96 }), 21);
  assert.strictEqual(B.initialSearchQ('nvenc', 'hevc', { rateMode: 'vmaf', targetVmaf: 95 }), 23);
  assert.strictEqual(B.initialSearchQ('nvenc', 'hevc', { rateMode: 'vmaf', targetVmaf: 94 }), 25);
  assert.strictEqual(B.initialSearchQ('nvenc', 'hevc', { rateMode: 'vmaf', targetVmaf: 87 }), 33);
  assert.strictEqual(B.initialSearchQ('nvenc', 'hevc', { rateMode: 'vmaf', targetVmaf: 99 }), 21);
  assert.strictEqual(B.initialSearchQ('nvenc', 'hevc', { rateMode: 'vmaf', targetVmaf: 80 }), 33);
});
t('alignAllArgs and parseAlignAll handle 5 offsets and +0.3 dB tie-break', () => {
  const pl = B.buildPlan(h264, { vcodec: 'hevc' }, NONE);
  const args = B.alignAllArgs('o.mp4', 's.mp4', pl);
  const lavfi = args[args.indexOf('-lavfi') + 1];
  for (let i = 0; i < B.ALIGN_OFFSETS.length; i++) {
    assert(lavfi.includes(`psnr@o${i}[o${i}]`), 'has psnr@o' + i);
    assert(has(args, '-map', `[o${i}]`), 'maps [o' + i + ']');
  }
  const tie = '[psnr@o0 @ 0x1] PSNR y:35.0 average:35.00 min:30 max:40\n[psnr@o1 @ 0x2] PSNR y:35.2 average:35.20 min:30 max:40\n';
  assert.deepStrictEqual(B.parseAlignAll(tie), { d: 0, r: 0 });
  const shifted = '[psnr@o0 @ 0x1] PSNR y:28.0 average:28.00\n[psnr@o2 @ 0x3] PSNR y:42.5 average:42.50\n';
  assert.deepStrictEqual(B.parseAlignAll(shifted), B.ALIGN_OFFSETS[2]);
  const inf = '[psnr@o0 @ 0x1] PSNR y:35.0 average:35.00\n[psnr@o1 @ 0x2] PSNR y:inf average:inf\n';
  assert.deepStrictEqual(B.parseAlignAll(inf), B.ALIGN_OFFSETS[1]);
  assert.strictEqual(B.parseAlignAll('no psnr here'), null);
});
t('Opus >2ch audio-only emits -mapping_family 1', () => {
  const pl = B.buildPlan(hevc, { mode: 'audio', audioFormat: 'opus' }, NONE);
  assert(has(pl.attempts[0].args, '-c:a', 'libopus', '-b:a', '576k', '-mapping_family', '1'));
  const st = B.buildPlan(song, { mode: 'audio', audioFormat: 'opus' }, NONE);
  assert(!st.attempts[0].args.includes('-mapping_family'));
});
t('Windows vpp_qsv adds dxva2 init only when scaling/deinterlacing', () => {
  const plScaled = B.buildPlan(h264, { vcodec: 'hevc', resolution: '720', hw: 'qsv' }, ALL);
  const plPlain = B.buildPlan(h264, { vcodec: 'hevc', hw: 'qsv' }, ALL);
  if (process.platform === 'win32') {
    assert(has(plScaled.attempts[0].args, '-init_hw_device', 'qsv=hw:hw,child_device_type=dxva2'));
  }
  assert(!plPlain.attempts[0].args.includes('-init_hw_device'));
});
t('commandLine quotes semicolons and _sample omits faststart/metadata', () => {
  assert.strictEqual(B.commandLine('ffmpeg', ['-lavfi', 'a;b']), 'ffmpeg -lavfi "a;b"');
  const sp = B.buildPlan(h264, { vcodec: 'hevc', _sample: true }, NONE);
  assert(!sp.attempts[0].args.includes('-movflags') && !sp.attempts[0].args.includes('-map_metadata'));
});
t('replaced ffmpeg: uses libsvtav1 when the build has it, libaom when not', () => {
  assert(has(B.buildPlan(h264, { vcodec: 'av1' }, Object.assign({}, NONE, { enc: ['libsvtav1', 'libaom-av1'] })).attempts[0].args, '-c:v', 'libsvtav1'));
  assert(has(B.buildPlan(h264, { vcodec: 'av1' }, Object.assign({}, NONE, { enc: ['libaom-av1'] })).attempts[0].args, '-c:v', 'libaom-av1'));
});
t('replaced ffmpeg without scale_cuda: GPU scaling path is skipped, not broken', () => {
  const pl = B.buildPlan(h264, { vcodec: 'hevc', resolution: '720' }, Object.assign({}, ALL, { filters: ['scale', 'bwdif', 'vpp_qsv'], enc: ['libx265'] }));
  assert.deepStrictEqual(pl.attempts.map((a) => a.label), ['NVIDIA · encode on GPU', 'Intel · decode + encode on GPU', 'Intel · encode on GPU', 'CPU']);
});
t('replaced ffmpeg without libx265 and no GPU: clear error', () => assert(/cannot encode HEVC/.test(B.buildPlan(h264, { vcodec: 'hevc' }, Object.assign({}, NONE, { enc: ['libx264'] })).error)));
console.log('options exist in the bundled Windows ffmpeg');
const STR = process.env.FF_STRINGS || '/tmp/ffstr.txt';
if (fs.existsSync(STR)) {
  const words = new Set(fs.readFileSync(STR, 'utf8').split('\n'));
  const names = new Set(), vals = new Set();
  for (const it of [h264, hevc, inter, rot, vp9]) for (const vc of ['h264', 'hevc', 'av1']) for (const rm of ['quality', 'bitrate']) for (const c of ['mp4', 'mkv', 'webm'])
    for (const a of B.buildPlan(it, { vcodec: vc, rateMode: rm, container: c, resolution: '480', hw: 'auto' }, { ready: true, nvenc: { h264: 1, hevc: 1, av1: 1 }, qsv: { h264: 1, hevc: 1, av1: 1 }, amf: { h264: 1, hevc: 1, av1: 1 } }).attempts) {
      a.args.forEach((x, i) => {
        if (/^-[a-z]/i.test(x) && !/^-\d/.test(x)) names.add(x.slice(1).split(':')[0]);
        if (['-c:v', '-hwaccel', '-hwaccel_output_format'].includes(a.args[i - 1]) || /^-c:a:\d$/.test(a.args[i - 1] || '')) vals.add(x);
        if (a.args[i - 1] === '-vf') x.split(',').forEach((f) => { vals.add(f.split('=')[0]); (f.match(/[a-z_]+(?==)/g) || []).slice(1).forEach((o) => vals.add(o)); });
      });
    }
  const scan = (args) => args.forEach((x, i) => {
    if (/^-[a-z]/i.test(x) && !/^-\d/.test(x)) names.add(x.slice(1).split(':')[0]);
    if (args[i - 1] === '-vf') x.split(',').forEach((f) => { if (/^[a-z_]+=/.test(f)) vals.add(f.split('=')[0]); });
  });
  if (fs.existsSync(path.join(SAMPLES, 'hdr_pq.mp4'))) {
    const pq = item('hdr_pq.mp4');
    for (const vc of ['hevc', 'av1', 'h264']) for (const a of B.buildPlan(pq, { vcodec: vc }, { ready: true, nvenc: { hevc: 1 }, qsv: {}, amf: {}, enc: ['libx264', 'libx265', 'libsvtav1'] }).attempts) scan(a.args);
    scan(B.grabArgs('x', { frames: [1], tonemap: B.tonemapChain(pq.probe.video), size: { w: 2, h: 2 }, pattern: 'p' }));
    ['desat', 'prev_selected_t'].forEach((x) => vals.add(x));
  }
  const skip = new Set(['nostdin', 'nostats', 'y', 'i', 'v', 'c', 't', 'r', 'ss', 'rc', 'cq', 'b', 'w', 'h', 'crf', 'map', 'tune', 'copy']);
  const missing = [...names, ...vals].filter((x) => x.length >= 4 && !skip.has(x) && !words.has(x));
  t(`${names.size} option names and ${vals.size} encoder/filter names found in ffmpeg.exe`, () => assert.deepStrictEqual(missing, []));
} else console.log('  (skipped: no strings dump)');

console.log('HDR and Dolby Vision');
const hasHdr = fs.existsSync(path.join(SAMPLES, 'hdr_hlg.mov')) && fs.existsSync(path.join(SAMPLES, 'hdr_pq.mp4'));
if (hasHdr) {
  const hlg = item('hdr_hlg.mov'), pq = item('hdr_pq.mp4');
  const FULLF = Object.assign({}, NONE, { filters: ['zscale', 'tonemap', 'scale'], enc: ['libx264', 'libx265', 'libsvtav1'] });
  const vfOf = (a) => a.args[a.args.indexOf('-vf') + 1] || '';
  const firstFrameSide = (f) => JSON.parse(execFileSync('ffprobe', [...FRAME_SIDE_ARGS, f])).frames[0].side_data_list || [];
  const yavg = (f) => { const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-i', f, '-vf', 'format=yuv420p,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-frames:v', '20', '-f', 'null', '-'], { encoding: 'utf8' }); const v = [...r.stdout.matchAll(/YAVG=([\d.]+)/g)].map((m) => +m[1]); return v.reduce((a, b) => a + b, 0) / v.length; };
  t('probe: HLG and PQ recognised; HDR10 mastering metadata read from the first frame', () => {
    assert.strictEqual(B.hdrKind(hlg.probe.video), 'hlg'); assert.strictEqual(B.hdrKind(pq.probe.video), 'pq'); assert.strictEqual(B.hdrKind(h264.probe.video), null);
    assert.strictEqual(hlg.probe.video.primaries, 'bt2020'); assert.strictEqual(hlg.probe.video.space, 'bt2020nc');
    const m = pq.probe.video.master; assert(m, 'master'); assert(Math.abs(m.rx - 0.68) < 1e-6 && Math.abs(m.max - 1000) < 1e-6 && Math.abs(m.min - 0.005) < 1e-9);
    assert.deepStrictEqual(pq.probe.video.cll, { max: 1000, avg: 400 });
  });
  t('HLG -> HEVC keeps HDR: 10-bit, same colour tags, no tone mapping, still scored', () => {
    const r = convert(hlg, { vcodec: 'hevc' }, FULLF);
    assert(r.plan.hdrOut && !r.plan.toSdr && r.plan.comparable); assert(!/tonemap/.test(vfOf(r.plan.attempts[0])));
    assert(has(r.plan.attempts[0].args, '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc'));
    assert.strictEqual(r.p.video.bitDepth, 10); assert.strictEqual(r.p.video.transfer, 'arib-std-b67'); assert.strictEqual(r.p.video.primaries, 'bt2020'); assert.strictEqual(r.p.video.space, 'bt2020nc');
  });
  t('HDR10 -> HEVC on the CPU: mastering display and light level survive in the result', () => {
    const r = convert(pq, { vcodec: 'hevc' }, FULLF);
    assert(has(r.plan.attempts[0].args, '-x265-params', 'master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,400'));
    const side = firstFrameSide(r.out), md = side.find((x) => /Mastering/.test(x.side_data_type)), cl = side.find((x) => /Content light/.test(x.side_data_type));
    assert(md && md.red_x === '34000/50000' && md.max_luminance === '10000000/10000', JSON.stringify(side)); assert(cl && cl.max_content === 1000 && cl.max_average === 400);
    assert.strictEqual(r.p.video.transfer, 'smpte2084');
  });
  t('HDR10 -> AV1 (SVT) gets the metadata in SVT syntax', () => {
    const a = B.buildPlan(pq, { vcodec: 'av1' }, FULLF).attempts[0].args;
    assert(has(a, '-svtav1-params', 'mastering-display=G(0.2650,0.6900)B(0.1500,0.0600)R(0.6800,0.3200)WP(0.3127,0.3290)L(1000.0000,0.0050):content-light=1000,400'), a.join(' '));
  });
  t('HLG -> H.264 is tone mapped to SDR: 8-bit BT.709, not washed out, no score', () => {
    const r = convert(hlg, { vcodec: 'h264' }, FULLF);
    assert(r.plan.toSdr && !r.plan.hdrOut && !r.plan.comparable); assert(/zscale=tin=arib-std-b67.*tonemap=tonemap=mobius:param=0.3:peak=10,/.test(vfOf(r.plan.attempts[0])));
    assert(r.plan.notes.some((x) => /converted to SDR/.test(x)), r.plan.notes.join('|'));
    assert.strictEqual(r.p.video.bitDepth, 8); assert.strictEqual(r.p.video.transfer, 'bt709'); assert.strictEqual(r.p.video.primaries, 'bt709'); assert(!r.p.video.hdr);
    const ref = path.join(OUT, 'sdrref.mp4'); spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=1', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-crf', '12', ref]);
    const a = yavg(r.out), b = yavg(ref); assert(Math.abs(a - b) < 30, `brightness ${a.toFixed(1)} vs SDR reference ${b.toFixed(1)}`);
  });
  t('HDR10 -> HEVC with "Convert to SDR": 8-bit BT.709 HEVC', () => {
    const r = convert(pq, { vcodec: 'hevc', hdr: 'sdr' }, FULLF);
    assert(r.plan.toSdr && !r.plan.out10); assert(/zscale=tin=smpte2084.*peak=10,/.test(vfOf(r.plan.attempts[0]))); assert(/peak=40,/.test(B.tonemapChain({ hdr: true, transfer: 'smpte2084', master: { max: 4000 } }))); assert(!r.plan.attempts[0].args.includes('-x265-params'));
    assert.strictEqual(r.p.video.bitDepth, 8); assert.strictEqual(r.p.video.transfer, 'bt709'); assert.strictEqual(r.p.video.codec, 'hevc');
  });
  t('tone mapping never takes the all-GPU path; the graphics card still encodes', () => {
    const p = B.buildPlan(hlg, { vcodec: 'h264', hw: 'auto' }, Object.assign({}, ALL, { filters: ['zscale', 'tonemap', 'scale_cuda', 'vpp_qsv'] }));
    assert(p.attempts.length >= 3); for (const a of p.attempts) { assert(!a.args.includes('-hwaccel_output_format'), a.label); assert(/tonemap/.test(vfOf(a)), a.label); }
    assert.strictEqual(p.attempts[0].hw, 'nvenc');
    const keep = B.buildPlan(hlg, { vcodec: 'hevc', hw: 'auto' }, Object.assign({}, ALL, { filters: ['zscale', 'tonemap', 'scale_cuda', 'vpp_qsv'] }));
    assert(keep.attempts[0].args.includes('-hwaccel_output_format') && has(keep.attempts[0].args, '-color_trc', 'arib-std-b67'), 'HDR kept on the GPU path with tags');
  });
  t('ffmpeg build without zscale: no tone mapping, clear warning', () => {
    const p = B.buildPlan(hlg, { vcodec: 'h264' }, Object.assign({}, NONE, { filters: ['scale', 'tonemap'], enc: ['libx264'] }));
    assert(!p.toSdr && !/tonemap/.test(vfOf(p.attempts[0]))); assert(p.notes.some((x) => /washed out.*no zscale/.test(x)));
  });
  t('Dolby Vision: profile 8 keeps the HLG picture with a note; profile 5 is not converted blindly', () => {
    const dv8 = { path: hlg.path, trim: hlg.trim, probe: Object.assign({}, hlg.probe, { video: Object.assign({}, hlg.probe.video, { dovi: { profile: 8, compat: 4 } }) }) };
    const p8 = B.buildPlan(dv8, { vcodec: 'hevc' }, FULLF); assert(p8.hdrOut); assert(p8.notes.some((x) => /Dolby Vision source: the HLG HDR picture is kept/.test(x)), p8.notes.join('|'));
    const dv5 = { path: pq.path, trim: pq.trim, probe: Object.assign({}, pq.probe, { video: Object.assign({}, pq.probe.video, { dovi: { profile: 5, compat: 0 } }) }) };
    for (const vc of ['hevc', 'h264']) { const p5 = B.buildPlan(dv5, { vcodec: vc }, FULLF); assert(!p5.toSdr && !p5.hdrOut); assert(p5.notes.some((x) => /profile 5.*Use Remux/.test(x))); assert(!/tonemap/.test(vfOf(p5.attempts[0]))); assert(!p5.attempts[0].args.includes('-color_trc')); }
    const pp = parseProbe({ format: { duration: '1' }, streams: [{ index: 0, codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080, pix_fmt: 'yuv420p10le', color_transfer: 'arib-std-b67', side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: 8, dv_bl_signal_compatibility_id: 4 }] }] });
    assert.deepStrictEqual(pp.video.dovi, { profile: 8, compat: 4 }); assert(pp.video.hdr);
  });
  t('overwrite never replaces an original when the colours are known to come out wrong (Dolby Vision 5)', () => {
    const dv5 = { path: pq.path, trim: pq.trim, probe: Object.assign({}, pq.probe, { video: Object.assign({}, pq.probe.video, { dovi: { profile: 5, compat: 0 } }) }) };
    assert.strictEqual(B.buildPlan(dv5, { vcodec: 'hevc' }, FULLF).badColours, true);
    assert.strictEqual(B.buildPlan(hlg, { vcodec: 'hevc' }, FULLF).badColours, false, 'HLG kept as HDR is fine');
    assert.strictEqual(B.buildPlan(hlg, { vcodec: 'h264' }, FULLF).badColours, false, 'tone mapped to SDR is fine');
    const noZ = Object.assign({}, FULLF, { filters: FULLF.filters.filter((f) => f !== 'zscale') });
    assert.strictEqual(B.buildPlan(hlg, { vcodec: 'h264' }, noZ).badColours, true, 'HDR to 8-bit with no way to tone map');
  });
  t('preview stills work in a folder with % in its name', () => {
    const d = path.join(OUT, '100% Projects'); fs.mkdirSync(d, { recursive: true });
    const r = spawnSync('ffmpeg', B.grabArgs(hlg.path, { seek: 0.5, dur: 2, frames: [3, 20], size: { w: 320, h: 180 }, pattern: path.join(d, 'src-%d.png') }), { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr.slice(-300)); assert.deepStrictEqual(fs.readdirSync(d).sort(), ['src-0.png', 'src-1.png']);
  });
  t('preview stills: by frame number and by time, HDR tone mapped, right size', () => {
    const d = fs.mkdtempSync(path.join(OUT, 'grab'));
    let r = spawnSync('ffmpeg', B.grabArgs(hlg.path, { seek: 0.5, dur: 2, frames: [3, 20, 40], tonemap: B.tonemapChain(hlg.probe.video), size: { w: 640, h: 360 }, pattern: path.join(d, 'a-%d.png') }), { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr); assert.deepStrictEqual(fs.readdirSync(d).sort(), ['a-0.png', 'a-1.png', 'a-2.png']);
    const dim = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height,pix_fmt', '-of', 'csv=p=0', path.join(d, 'a-1.png')], { encoding: 'utf8' }).trim(); assert.strictEqual(dim, '640,360,rgb24');
    r = spawnSync('ffmpeg', B.grabArgs(h264.path, { times: [0.6, 2, 3.4], pattern: path.join(d, 'b-%d.png') }), { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr); assert.strictEqual(fs.readdirSync(d).filter((x) => x[0] === 'b').length, 3);
  });
  t('an SDR result is stripped of HDR metadata, and leftover HDR10 metadata on an SDR-tagged file is not HDR', () => {
    const p = B.buildPlan(pq, { vcodec: 'h264' }, Object.assign({}, FULLF, { filters: ['zscale', 'tonemap', 'sidedata'], sidedata: ['MASTERING_DISPLAY_METADATA', 'CONTENT_LIGHT_LEVEL', 'DYNAMIC_HDR_PLUS', 'DOVI_RPU_BUFFER', 'DOVI_METADATA'] }));
    for (const k of ['MASTERING_DISPLAY_METADATA', 'CONTENT_LIGHT_LEVEL', 'DYNAMIC_HDR_PLUS', 'DOVI_RPU_BUFFER', 'DOVI_METADATA']) assert(vfOf(p.attempts[0]).includes('sidedata=mode=delete:type=' + k), k);
    assert.deepStrictEqual(B.stripHdrSide({ filters: ['sidedata'] }).length, 3, 'unknown build: only the kinds every build has');
    assert.deepStrictEqual(B.stripHdrSide({ filters: ['scale'] }), []);
    assert(!vfOf(B.buildPlan(pq, { vcodec: 'hevc' }, FULLF).attempts[0]).includes('sidedata'), 'kept HDR keeps its metadata');
    const r = convert(pq, { vcodec: 'h264' }, Object.assign({}, FULLF, { filters: ['zscale', 'tonemap', 'sidedata'], sidedata: ['MASTERING_DISPLAY_METADATA', 'CONTENT_LIGHT_LEVEL', 'DYNAMIC_HDR_PLUS'] }));
    assert(!r.p.video.hdr && !firstFrameSide(r.out).some((x) => /Mastering|Content light/.test(x.side_data_type)), 'no HDR10 metadata in the SDR result');
    const st = (tr, side) => parseProbe({ format: { duration: '1' }, streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 16, height: 16, pix_fmt: 'yuv420p', color_transfer: tr, side_data_list: side }] }).video.hdr;
    const md = [{ side_data_type: 'Mastering display metadata' }];
    assert.strictEqual(st('bt709', md), false); assert.strictEqual(st(undefined, md), true); assert.strictEqual(st('smpte2084', []), true);
  });
  t('settings: HDR default is keep', () => assert.strictEqual(B.DEFAULTS.hdr, 'keep'));
} else console.log('  (skipped: run tests/make-samples.sh for the HDR samples)');

// Real HDR10 and Dolby Vision clips from FFmpeg's own test suite (tests/get-real-hdr.sh downloads them; not kept in this repository).
const REAL = process.env.REAL_HDR || path.join(SAMPLES, 'real');
if (fs.existsSync(path.join(REAL, 'dv84.mov'))) {
  console.log('real HDR and Dolby Vision clips');
  const real = (n) => { const f = path.join(REAL, n); return { path: f, probe: probe(f), trim: { start: '', end: '' } }; };
  const RC = Object.assign({}, NONE, { filters: ['zscale', 'tonemap', 'sidedata'], sidedata: ['MASTERING_DISPLAY_METADATA', 'CONTENT_LIGHT_LEVEL', 'DYNAMIC_HDR_PLUS'], enc: ['libx264', 'libx265', 'libsvtav1'] });
  const dv84 = real('dv84.mov');
  t('iPhone Dolby Vision 8.4 clip: read as HLG + Dolby Vision profile 8, portrait', () => {
    const v = dv84.probe.video; assert.strictEqual(B.hdrKind(v), 'hlg'); assert.deepStrictEqual(v.dovi, { profile: 8, compat: 4 }); assert.strictEqual(v.dispW, 1080); assert.strictEqual(v.dispH, 1920);
  });
  t('iPhone Dolby Vision 8.4 -> HEVC: HLG kept, upright, no Dolby Vision record left behind', () => {
    const r = convert(dv84, { vcodec: 'hevc' }, RC); const v = r.p.video;
    assert(r.plan.notes.some((x) => /Dolby Vision source: the HLG HDR picture is kept/.test(x)));
    assert.strictEqual(v.transfer, 'arib-std-b67'); assert.strictEqual(v.primaries, 'bt2020'); assert.strictEqual(v.bitDepth, 10); assert.strictEqual(v.dovi, null); assert.strictEqual(v.dispW, 1080); assert.strictEqual(v.dispH, 1920);
  });
  t('iPhone Dolby Vision 8.4 -> H.264: tone mapped SDR, not HDR any more', () => {
    const r = convert(dv84, { vcodec: 'h264' }, RC); const v = r.p.video;
    assert(r.plan.toSdr); assert.strictEqual(v.transfer, 'bt709'); assert.strictEqual(v.bitDepth, 8); assert(!v.hdr); assert.strictEqual(v.dovi, null);
  });
  if (fs.existsSync(path.join(REAL, 'dovi-p81.mp4'))) t('Dolby Vision 8.1 (HDR10 underneath) -> HEVC keeps PQ and its mastering metadata', () => {
    const it = real('dovi-p81.mp4'); assert.deepStrictEqual(it.probe.video.dovi, { profile: 8, compat: 1 }); assert(it.probe.video.master, 'metadata found on the first frame');
    const r = convert(it, { vcodec: 'hevc' }, RC); assert.strictEqual(r.p.video.transfer, 'smpte2084'); assert(r.p.video.master); assert.deepStrictEqual(r.p.video.cll, { max: 1000, avg: 400 });
  });
  if (fs.existsSync(path.join(REAL, 'dovi-p5.mp4'))) t('Dolby Vision profile 5: flagged, not tagged or tone mapped as if it were HDR10', () => {
    const it = real('dovi-p5.mp4'); assert.strictEqual(it.probe.video.dovi.profile, 5);
    for (const vc of ['hevc', 'h264']) { const p = B.buildPlan(it, { vcodec: vc }, RC); assert(p.notes.some((x) => /profile 5.*Use Remux/.test(x))); assert(!p.toSdr && !p.hdrOut); }
  });
  if (fs.existsSync(path.join(REAL, 'hdr10tags-both.mkv'))) t('HDR10 MKV with metadata in the container: kept for HEVC; the H.264 result is SDR for FrameForge', () => {
    const it = real('hdr10tags-both.mkv'); assert(it.probe.video.master && it.probe.video.cll.max === 1000);
    const k = convert(it, { vcodec: 'hevc' }, RC); assert(k.p.video.hdr && k.p.video.master);
    const s = convert(it, { vcodec: 'h264' }, RC); assert.strictEqual(s.p.video.transfer, 'bt709'); assert(!s.p.video.hdr, 'not seen as HDR again');
  });
} else console.log('  (real HDR clips skipped: run tests/get-real-hdr.sh)');

console.log('real conversions (CPU path, local ffmpeg)');
t('AV1 into MOV (ffmpeg cannot): the result becomes MP4; a .mov kept in its own format gets HEVC instead', () => {
  const p1 = B.buildPlan(h264, { vcodec: 'av1', container: 'mov' }, NONE); assert.strictEqual(p1.ext, 'mp4'); assert(p1.notes.some((x) => /MOV cannot hold AV1/.test(x)));
  const movItem = { path: rot.path, probe: rot.probe, trim: rot.trim };
  const p2 = B.buildPlan(movItem, { vcodec: 'av1', container: 'mp4', outMode: 'replace', sameFormat: true }, NONE); assert.strictEqual(p2.ext, 'mov');
  assert(p2.attempts.every((a) => !a.args.some((x) => /av1|aom/.test(x))), 'no AV1 encoder for a .mov');
  const p3 = B.buildPlan(movItem, { vcodec: 'av1', container: 'mov', outMode: 'replace', sameFormat: true }, NONE); assert.strictEqual(p3.ext, 'mov', 'chosen MOV + keep format: still a .mov');
  assert(p3.attempts.every((a) => !a.args.some((x) => /av1|aom/.test(x))));
});
t('title, dates and other file tags are carried into the result', () => {
  const src = path.join(OUT, 'tagged.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', h264.path, '-c', 'copy', '-metadata', 'title=Holiday 2026', '-metadata', 'creation_time=2026-07-01T10:00:00Z', src]);
  const it = { path: src, probe: probe(src), trim: { start: '', end: '' } };
  for (const s of [{ vcodec: 'h264', container: 'mp4' }, { mode: 'remux', container: 'mkv' }]) {
    const r = convert(it, s); const tags = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', r.out])).format.tags || {};
    const low = Object.fromEntries(Object.entries(tags).map(([k, v]) => [k.toLowerCase(), v]));
    assert.strictEqual(low.title, 'Holiday 2026', JSON.stringify(tags)); assert(/^2026-07-01/.test(low.creation_time || ''), 'creation time kept: ' + JSON.stringify(tags));
  }
});
t('H.264 MP4, keep audio', () => { const r = convert(h264, { vcodec: 'h264' }); assert.strictEqual(r.p.video.codec, 'h264'); assert.strictEqual(r.p.audio[0].codec, 'aac'); assert(Math.abs(r.p.duration - 4) < 0.2); });
t('HEVC MP4 720p from 1080p', () => { const r = convert(h264, { vcodec: 'hevc', resolution: '720' }); assert.strictEqual(r.p.video.codec, 'hevc'); assert.strictEqual(r.p.video.height, 720); assert.strictEqual(r.p.video.width, 1280); });
t('10-bit HDR MKV -> HEVC MP4: stays 10-bit, DTS converted, AC3 kept, sub as mov_text', () => {
  const r = convert(hevc, { vcodec: 'hevc', container: 'mp4' });
  assert.strictEqual(r.p.video.bitDepth, 10); assert(r.p.video.hdr, 'HDR transfer kept');
  assert.deepStrictEqual(r.p.audio.map((a) => a.codec), ['aac', 'ac3']); assert.strictEqual(r.p.audio[0].channels, 6);
  assert.deepStrictEqual(r.p.subs.map((s) => s.codec), ['mov_text']);
});
t('10-bit -> H.264 is 8-bit', () => { const r = convert(hevc, { vcodec: 'h264', audioTracks: 'first', subsMode: 'none' }); assert.strictEqual(r.p.video.bitDepth, 8); assert.strictEqual(r.p.audio.length, 1); assert.strictEqual(r.p.subs.length, 0); });
t('MKV -> MKV keeps DTS, AC3 and SRT untouched', () => { const r = convert(hevc, { vcodec: 'hevc', container: 'mkv' }); assert.deepStrictEqual(r.p.audio.map((a) => a.codec), ['dts', 'ac3']); assert.deepStrictEqual(r.p.subs.map((s) => s.codec), ['subrip']); });
t('interlaced MPEG-2 TS -> progressive H.264, same frame rate', () => { const r = convert(inter, { vcodec: 'h264' }); assert(!r.p.video.interlaced); assert(Math.abs(r.p.video.fps - inter.probe.video.fps) < 0.1, r.p.video.fps + ' vs ' + inter.probe.video.fps); assert.strictEqual(r.p.audio[0].codec, 'aac'); });
t('rotated video comes out upright at 720x1280', () => { const r = convert(rot, { vcodec: 'h264', resolution: '720' }); assert.strictEqual(r.p.video.dispW, 720); assert.strictEqual(r.p.video.dispH, 1280); assert.strictEqual(r.p.video.rotation, 0); });
t('60 fps VP9 WebM -> 30 fps MP4, Opus kept', () => { const r = convert(vp9, { vcodec: 'h264', fps: '30' }); assert(Math.abs(r.p.video.fps - 30) < 0.1); assert.strictEqual(r.p.audio[0].codec, 'opus'); });
const localEncs = String(spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout || '');
if (localEncs.includes('libsvtav1')) {
  t('AV1 with libsvtav1 (as a replaced build would have)', () => { const r = convert(vp9, { vcodec: 'av1', container: 'mkv' }, Object.assign({}, NONE, { enc: ['libsvtav1'] })); assert.strictEqual(r.p.video.codec, 'av1'); });
} else {
  console.log('  (skipped: local ffmpeg build does not include libsvtav1)');
}
t('WebM output: AV1 + Opus', () => { const r = convert(vp9, { container: 'webm', vcodec: 'h264', speed: 'fast' }); assert.strictEqual(r.p.video.codec, 'av1'); assert.strictEqual(r.p.audio[0].codec, 'opus'); });
t('target size 1 MB lands near 1 MB', () => { const r = convert(h264, { vcodec: 'h264', rateMode: 'size', targetMB: 1, audioMode: 'aac', audioBitrate: 96 }); const mb = r.p.size / 1048576; assert(mb > 0.6 && mb < 1.25, mb + ' MB'); });
t('trim 1s..3s gives 2 s', () => { const r = convert(item('h264_1080.mp4', { start: '1', end: '3' }), { vcodec: 'h264' }); assert(Math.abs(r.p.duration - 2) < 0.15, String(r.p.duration)); });
t('remux MKV -> MP4: video copied, DTS converted', () => { const r = convert(hevc, { mode: 'remux', remuxContainer: 'mp4' }); assert.strictEqual(r.p.video.codec, 'hevc'); assert.deepStrictEqual(r.p.audio.map((a) => a.codec), ['aac', 'ac3']); assert.strictEqual(r.plan.attempts[0].label, 'Copy (no re-encode)'); });
t('remux MP4 -> MKV', () => { const r = convert(h264, { mode: 'remux', remuxContainer: 'mkv' }); assert.strictEqual(r.p.video.codec, 'h264'); assert.strictEqual(r.p.audio[0].codec, 'aac'); });
t('audio: video -> MP3', () => { const r = convert(h264, { mode: 'audio', audioFormat: 'mp3' }); assert.strictEqual(r.p.video, null); assert.strictEqual(r.p.audio[0].codec, 'mp3'); });
t('audio: AAC video -> M4A is a copy', () => { const r = convert(h264, { mode: 'audio', audioFormat: 'm4a' }); assert.strictEqual(r.p.audio[0].codec, 'aac'); assert(has(r.plan.attempts[0].args, '-c:a', 'copy')); });
t('audio: FLAC -> Opus, 5.1 -> Opus, FLAC -> WAV, original copy', () => {
  assert.strictEqual(convert(song, { mode: 'audio', audioFormat: 'opus' }).p.audio[0].codec, 'opus');
  const op6 = convert(hevc, { mode: 'audio', audioFormat: 'opus' });
  assert.strictEqual(op6.p.audio[0].codec, 'opus'); assert.strictEqual(op6.p.audio[0].channels, 6);
  assert.strictEqual(convert(song, { mode: 'audio', audioFormat: 'wav' }).p.audio[0].codec, 'pcm_s16le');
  const c = convert(hevc, { mode: 'audio', audioFormat: 'copy' }); assert.strictEqual(c.plan.ext, 'dts');
});
t('extra arguments reach the file', () => { const r = convert(h264, { vcodec: 'h264', extraArgs: '-metadata title="My Trip"' }); const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', r.out])); assert.strictEqual(j.format.tags.title, 'My Trip'); });

t('quality score: SSIM of a real conversion is high, and lower for a small-file encode', () => {
  const q = (s) => { const r = convert(h264, s); const m = spawnSync('ffmpeg', B.measureArgs(r.out, h264.path, r.plan, 'ssim', 2), { encoding: 'utf8' }); assert.strictEqual(m.status, 0, m.stderr.slice(-300)); return B.parseMeasure(m.stderr).ssim; };
  const hi = q({ vcodec: 'h264', quality: 'veryhigh' }), lo = q({ vcodec: 'h264', quality: 'small', resolution: '480' });
  assert(hi > 0.97, 'high ' + hi); assert(lo < hi, lo + ' < ' + hi);
});
t('quality score parsing', () => { assert.deepStrictEqual(B.parseMeasure('[Parsed_libvmaf_4 @ 0x1] VMAF score: 93.412345\n'), { vmaf: 93.412345 }); assert.strictEqual(B.parseMeasure('nothing'), null); });
t('frame-rate change or deinterlace is not scored', () => { assert(!B.buildPlan(vp9, { fps: '30' }, NONE).comparable); assert(!B.buildPlan(inter, {}, NONE).comparable); assert(B.buildPlan(h264, {}, NONE).comparable); });
t('overwrite with "keep each file\'s format" on: .mov stays MOV, .mkv stays MKV, others take the chosen format', () => {
  assert.strictEqual(B.buildPlan(rot, { outMode: 'replace', vcodec: 'hevc', container: 'mp4' }, NONE).ext, 'mp4', 'default: everything becomes the chosen format');
  const R = { outMode: 'replace', vcodec: 'hevc', container: 'mp4', sameFormat: true };
  const a = B.buildPlan(rot, R, NONE); assert.strictEqual(a.ext, 'mov'); assert(a.keptFormat); assert(has(a.attempts[0].args, '-tag:v', 'hvc1'));
  assert.strictEqual(B.buildPlan(hevc, R, NONE).ext, 'mkv'); assert.strictEqual(B.buildPlan(h264, R, NONE).ext, 'mp4');
  assert.strictEqual(B.buildPlan(inter, R, NONE).ext, 'mp4', '.ts has no kept format'); assert.strictEqual(B.buildPlan(rot, Object.assign({}, R, { sameFormat: false }), NONE).ext, 'mp4');
  assert.strictEqual(B.buildPlan(rot, { vcodec: 'hevc', container: 'mp4' }, NONE).ext, 'mp4', 'only when overwriting');
  assert.strictEqual(B.buildPlan(Object.assign({}, h264, { path: 'mov' }), R, NONE).ext, 'mp4', 'extensionless name "mov" is not treated as .mov');
});
t('overwrite into MOV really produces a MOV with the original audio', () => { const r = convert(rot, { outMode: 'replace', vcodec: 'hevc', container: 'mp4', sameFormat: true }); assert.strictEqual(r.plan.ext, 'mov'); assert.strictEqual(r.p.video.codec, 'hevc'); assert.strictEqual(r.p.audio[0].codec, 'aac'); });
t('phone tags (place, camera) survive into MP4 and MOV', () => {
  const src = path.join(OUT, 'tagged.mov');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', h264.path, '-t', '1', '-c', 'copy', '-movflags', 'use_metadata_tags', '-metadata', 'com.apple.quicktime.location.ISO6709=+41.0705+029.0279+141.301/', '-metadata', 'com.apple.quicktime.model=iPhone 17', src]);
  const it = { path: src, probe: probe(src), trim: { start: '', end: '' } };
  for (const c of ['mp4', 'mov']) {
    const r = convert(it, { vcodec: 'h264', container: c, speed: 'fast' });
    const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', r.out])).format.tags;
    assert.strictEqual(j['com.apple.quicktime.location.ISO6709'], '+41.0705+029.0279+141.301/', c); assert.strictEqual(j['com.apple.quicktime.model'], 'iPhone 17', c);
    assert.strictEqual(j.major_brand, c === 'mov' ? 'qt  ' : 'isom', c + ' brand');
  }
});
t('sample testing is opt-in: one fast pass by default, skip-non-shrinking stays on', () => {
  assert.strictEqual(B.DEFAULTS.scoreSearch, false);
  assert.strictEqual(B.DEFAULTS.smart, true);
  assert.strictEqual(B.canSmartSkip({ vcodec: 'hevc', scoreSearch: false, smart: true }, h264, B.buildPlan(h264, { vcodec: 'hevc' }, NONE)), true);
  assert.strictEqual(B.canSmartSkip({ vcodec: 'h264', scoreSearch: false, smart: true }, hevc, B.buildPlan(hevc, { vcodec: 'h264' }, NONE)), false);
});
t('a converted file is marked, and a marked file is not converted again with the same codec', () => {
  const r = convert(h264, { vcodec: 'hevc', container: 'mp4', speed: 'fast' }); assert(r.p.ffTag, 'mp4 carries the mark');
  const k = convert(h264, { vcodec: 'hevc', container: 'mkv', speed: 'fast' }); assert(k.p.ffTag, 'mkv carries the mark');
  const m = convert(h264, { vcodec: 'hevc', container: 'mov', speed: 'fast' }); assert(m.p.ffTag, 'mov carries the mark');
  assert(!h264.probe.ffTag);
  const it = { path: r.out, probe: r.p, trim: { start: '', end: '' } };
  const same = { vcodec: 'hevc', container: 'mp4' };
  assert.strictEqual(B.alreadyConverted(same, it, B.buildPlan(it, same, NONE)), true);
  assert.strictEqual(B.alreadyConverted({ vcodec: 'h264' }, it, B.buildPlan(it, { vcodec: 'h264' }, NONE)), false, 'another codec is a real request');
  assert.strictEqual(B.alreadyConverted(Object.assign({ resolution: '480' }, same), it, B.buildPlan(it, Object.assign({ resolution: '480' }, same), NONE)), false, 'so is a resize');
  assert.strictEqual(B.alreadyConverted(Object.assign({ smart: false }, same), it, B.buildPlan(it, Object.assign({ smart: false }, same), NONE)), false, 'and switching the skip off');
  assert.strictEqual(B.alreadyConverted(Object.assign({ fps: '24' }, same), it, B.buildPlan(it, Object.assign({ fps: '24' }, same), NONE)), false, 'and lowering frame rate');
  assert.strictEqual(B.alreadyConverted(Object.assign({ rateMode: 'size', targetMB: 1 }, same), it, B.buildPlan(it, Object.assign({ rateMode: 'size', targetMB: 1 }, same), NONE)), false, 'and target file size');
  assert.strictEqual(B.alreadyConverted(Object.assign({ rateMode: 'bitrate', bitrateK: 1000 }, same), it, B.buildPlan(it, Object.assign({ rateMode: 'bitrate', bitrateK: 1000 }, same), NONE)), false, 'and fixed bitrate');
  assert.strictEqual(B.alreadyConverted(Object.assign({ rateMode: 'vmaf', targetVmaf: 90 }, same), it, B.buildPlan(it, Object.assign({ rateMode: 'vmaf', targetVmaf: 90 }, same), NONE)), false, 'and target VMAF');
  assert.strictEqual(B.alreadyConverted(Object.assign({ quality: 'custom', customQ: 30 }, same), it, B.buildPlan(it, Object.assign({ quality: 'custom', customQ: 30 }, same), NONE)), false, 'and custom CQ');
  assert.strictEqual(B.alreadyConverted(same, Object.assign({}, it, { trim: { start: '1', end: '3' } }), B.buildPlan(Object.assign({}, it, { trim: { start: '1', end: '3' } }), same, NONE)), false, 'and trim');
  assert.strictEqual(B.alreadyConverted(same, h264, B.buildPlan(h264, same, NONE)), false);
});
t('package.json version matches main.js APP_VERSION', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const m = /const APP_VERSION = '([^']+)'/.exec(mainSrc);
  assert(m && m[1] === pkg.version, `${m && m[1]} !== ${pkg.version}`);
});
t('quality levels are plain CQ/CRF in the plan; the score search lives in the runner', () => { const a = B.buildPlan(hevc, { vcodec: 'hevc' }, NONE); assert(a.attempts[0].args.includes('-crf')); assert.deepStrictEqual(B.SMART_VMAF, { veryhigh: 96, high: 94, medium: 91, small: 87 }); });
t('quality score pairs frames by order (uneven phone frame times)', () => assert(B.measureArgs('o.mp4', 's.mov', B.buildPlan(h264, {}, NONE), 'vmaf', 4).join(' ').includes('setpts=N*40000')));
t('quality search range stays inside what the encoder accepts', () => { assert.deepStrictEqual(B.qualityRange('nvenc', 'hevc'), [15, 41]); assert.deepStrictEqual(B.qualityRange('cpu', 'av1'), [18, 48]); assert(B.qualityRange('amf', 'av1')[1] <= 255); });
t('Recycle Bin: finds the original by path and time in a simulated bin ($I version 2)', () => {
  const R = require('../src/recycle'); const bin = path.join(OUT, 'bin', 'S-1-5-21-1'); fs.mkdirSync(bin, { recursive: true });
  const mk = (id, orig, when) => { const pth = Buffer.from(orig + '\0', 'utf16le'); const b = Buffer.alloc(28 + pth.length); b.writeBigInt64LE(2n, 0); b.writeBigInt64LE(123n, 8); b.writeBigInt64LE(BigInt(when + 11644473600000) * 10000n, 16); b.writeUInt32LE(pth.length / 2, 24); pth.copy(b, 28); fs.writeFileSync(path.join(bin, '$I' + id), b); fs.writeFileSync(path.join(bin, '$R' + id), 'data' + id); };
  const now = Date.now(); mk('AAA111.mov', 'D:\\Clips\\Trip.mov', now - 3600000); mk('BBB222.mov', 'D:\\Clips\\Trip.mov', now); mk('CCC333.mov', 'D:\\Clips\\Other.mov', now);
  const info = R.parseRecycleInfo(fs.readFileSync(path.join(bin, '$IBBB222.mov'))); assert.strictEqual(info.path, 'D:\\Clips\\Trip.mov'); assert(Math.abs(info.time - now) < 2);
  process.env.FRAMEFORGE_RECYCLE = path.join(OUT, 'bin');
  const f = R.recycleFind('d:\\clips\\trip.mov', now - 1000); assert(f && f.data.endsWith('$RBBB222.mov'), JSON.stringify(f));
  assert.strictEqual(R.recycleFind('D:\\Clips\\Trip.mov', now + 60000), null); assert.strictEqual(R.recycleFind('D:\\Clips\\Missing.mov', 0), null);
  delete process.env.FRAMEFORGE_RECYCLE;
});
console.log('GPU command lines parse (succeeds on real GPU or stops only at missing GPU/codec)');
for (const [it, s] of [[h264, { vcodec: 'hevc', resolution: '720' }], [inter, { vcodec: 'h264' }], [hevc, { vcodec: 'av1', container: 'mkv' }]]) {
  for (const a of B.buildPlan(it, s, ALL).attempts.filter((x) => x.hw !== 'cpu')) {
    const r = spawnSync('ffmpeg', [...a.args, path.join(OUT, 'gpu.' + (s.container || 'mp4'))], { encoding: 'utf8' });
    const err = r.stderr.trim().split('\n').filter((l) => !/^\s*$/.test(l));
    const bad = err.filter((l) => /Unrecognized option|Option not found|No such filter|Error (parsing|applying) option|Invalid argument.*option|Unable to parse|not found for filter|Unknown (encoder|decoder)|Undefined constant/i.test(l));
    const note = r.status === 0 ? 'encoded on real GPU' : (err.find((l) => /cuda|nvenc|nvidia|MFX|qsv|libva|device|Cannot load|hwaccel|unsupported|not supported/i.test(l)) || err[0] || 'stopped').replace(/^\[[^\]]+\]\s*/, '').slice(0, 70);
    t(`${a.label} [${s.vcodec}]: ${note}`, () => { assert.deepStrictEqual(bad, []); });
  }
}
const ta = async (name, fn) => { try { await fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + String(e.message).split('\n').slice(0, 6).join('\n      ')); } };
(async () => {
  const U = require('../src/updater');
  const http = require('http');
  const crypto = require('crypto');
  console.log('ffmpeg updater');
  t('ffmpeg build variant: full by default, read from the version line', () => {
    assert.strictEqual(B.DEFAULTS.ffVariant, 'full');
    assert.strictEqual(U.buildVariant('ffmpeg version 9.1-full_build-www.gyan.dev Copyright'), 'full');
    assert.strictEqual(U.buildVariant('ffmpeg version 9.0.2-essentials_build-www.gyan.dev'), 'essentials');
    assert.strictEqual(U.buildVariant('ffmpeg version n8.0-12-gabc BtbN'), null);
  });
  await ta('full variant resolves the static full_build.zip on GitHub with its digest, never the shared or essentials one', async () => {
    const seen = [];
    const assets = ['ffmpeg-9.1-essentials_build.7z', 'ffmpeg-9.1-essentials_build.zip', 'ffmpeg-9.1-full_build-shared.7z', 'ffmpeg-9.1-full_build-shared.zip', 'ffmpeg-9.1-full_build.7z', 'ffmpeg-9.1-full_build.zip']
      .map((n) => ({ name: n, size: 1000, browser_download_url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/' + n, digest: 'sha256:' + (n.endsWith('full_build.zip') ? 'ab' : 'cd').repeat(32) }));
    const fetchFn = async (url) => { seen.push(url); return { ok: true, status: 200, json: async () => ({ tag_name: '9.1', assets }), text: async () => '' }; };
    const rel = await U.fetchLatestRelease({ fetchFn, env: {}, variant: 'full' });
    assert.strictEqual(rel.latest, '9.1'); assert(rel.zipUrl.endsWith('/ffmpeg-9.1-full_build.zip'), rel.zipUrl);
    assert.strictEqual(rel.sha256, 'ab'.repeat(32)); assert.strictEqual(rel.variant, 'full'); assert.strictEqual(rel.source, 'github');
    assert(seen.every((u) => u.startsWith('https://api.github.com/')), 'full variant asks GitHub only: ' + seen.join(','));
  });
  await ta('full variant fails with a clear message when GitHub is down or has no full zip (no silent switch to essentials)', async () => {
    await assert.rejects(U.fetchLatestRelease({ fetchFn: async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' }), env: {}, variant: 'full' }), /GitHub.*503/);
    await assert.rejects(U.fetchLatestRelease({ fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ tag_name: '9.1', assets: [{ name: 'ffmpeg-9.1-essentials_build.zip', browser_download_url: 'x' }] }), text: async () => '' }), env: {}, variant: 'full' }), /no full_build\.zip/);
  });
  t('updater helpers: parseVersion, newer, parseSha256, DEFAULTS.ffAutoUpdate', () => {
    assert.strictEqual(B.DEFAULTS.ffAutoUpdate, false, 'auto-update is opt-in (off by default)');
    assert.strictEqual(U.parseVersion('ffmpeg version 9.0.2-essentials_build-www.gyan.dev'), '9.0.2');
    assert.strictEqual(U.parseVersion('ffmpeg version n9.1 Copyright (c)'), '9.1');
    assert.strictEqual(U.parseVersion('ffmpeg version git-2026-01-01'), null);
    assert.strictEqual(U.newer('9.1', '9.0.2'), true);
    assert.strictEqual(U.newer('9.0.2', '9.1'), false);
    assert.strictEqual(U.newer('9.1.0', '9.1'), false);
    assert.strictEqual(U.newer('10.0', '9.9.9'), true);
    const hex = 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd';
    assert.strictEqual(U.parseSha256(hex), hex);
    assert.strictEqual(U.parseSha256('sha256:' + hex.toUpperCase()), hex);
    assert.strictEqual(U.parseSha256(hex + '  ffmpeg-9.1-essentials_build.zip\n'), hex);
    assert.strictEqual(U.parseSha256('not-a-hash'), null);
  });

  // Build a realistic nested zip fixture (ffmpeg-9.1/bin/ffmpeg(.exe), ffprobe(.exe), doc/readme.txt)
  const ext = process.platform === 'win32' ? '.exe' : '';
  const zipSrc = path.join(OUT, 'zip-src');
  const zipBin = path.join(zipSrc, 'ffmpeg-9.1', 'bin');
  const zipDoc = path.join(zipSrc, 'ffmpeg-9.1', 'doc');
  fs.mkdirSync(zipBin, { recursive: true });
  fs.mkdirSync(zipDoc, { recursive: true });
  const newFf = Buffer.from('NEW-FFMPEG-9.1-BINARY-DATA');
  const newFp = Buffer.from('NEW-FFPROBE-9.1-BINARY-DATA');
  fs.writeFileSync(path.join(zipBin, 'ffmpeg' + ext), newFf);
  fs.writeFileSync(path.join(zipBin, 'ffprobe' + ext), newFp);
  fs.writeFileSync(path.join(zipDoc, 'readme.txt'), 'ignore me');
  const zipFile = path.join(OUT, 'ffmpeg-9.1.zip');
  if (process.platform === 'win32') {
    const ps = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:ZSRC, $env:ZDST)`;
    const zr = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { env: Object.assign({}, process.env, { ZSRC: zipSrc, ZDST: zipFile }), encoding: 'utf8' });
    assert.strictEqual(zr.status, 0, 'failed creating test zip: ' + zr.stderr);
  } else {
    const py = 'import os,sys,zipfile\nwith zipfile.ZipFile(sys.argv[2],"w") as z:\n for r,_,fs in os.walk(sys.argv[1]):\n  for f in fs:\n   p=os.path.join(r,f); z.write(p,os.path.relpath(p,sys.argv[1]))\n';
    const zr = spawnSync('python3', ['-c', py, zipSrc, zipFile], { encoding: 'utf8' });
    assert.strictEqual(zr.status, 0, 'failed creating test zip: ' + zr.stderr);
  }
  const zipBuf = fs.readFileSync(zipFile);
  const goodSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
  let serveSha = goodSha, serveShaStatus = 200;
  const srv = http.createServer((req, res) => {
    if (req.url === '/ver') { res.writeHead(200); res.end('9.1\n'); }
    else if (req.url === '/sha') { res.writeHead(serveShaStatus); res.end(serveShaStatus === 200 ? serveSha + '  ffmpeg-9.1.zip\n' : 'error'); }
    else if (req.url === '/zip') { res.writeHead(200, { 'Content-Length': String(zipBuf.length) }); res.end(zipBuf); }
    else { res.writeHead(404); res.end('not found'); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const customEnv = { FRAMEFORGE_FF_VER_URL: baseUrl + '/ver', FRAMEFORGE_FF_URL: baseUrl + '/zip', FRAMEFORGE_FF_SHA_URL: baseUrl + '/sha' };
  const okRun = async (bin) => {
    const isProbe = /ffprobe/i.test(path.basename(bin));
    return { ok: true, code: 0, stdout: `${isProbe ? 'ffprobe' : 'ffmpeg'} version 9.1-essentials_build\n`, stderr: '' };
  };

  try {
    await ta('updater fresh install into empty dir (missing ffmpeg first-run path)', async () => {
      const targetDir = path.join(OUT, 'upg-fresh');
      const r = await U.upgradeFfmpeg({ targetDir, env: customEnv, runFn: okRun });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.version, '9.1');
      assert.ok(fs.readFileSync(path.join(targetDir, 'ffmpeg' + ext)).equals(newFf), 'ffmpeg installed fresh');
      assert.ok(fs.readFileSync(path.join(targetDir, 'ffprobe' + ext)).equals(newFp), 'ffprobe installed fresh');
      assert.strictEqual(fs.existsSync(path.join(targetDir, 'ffmpeg' + ext + '.old')), false, 'no .old on fresh install');
    });

    await ta('updater end-to-end: download, SHA-256 verify, extract only ffmpeg/ffprobe, self-test, swap', async () => {
      const targetDir = path.join(OUT, 'upg-ok');
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'ffmpeg' + ext), 'OLD-FF');
      fs.writeFileSync(path.join(targetDir, 'ffprobe' + ext), 'OLD-FP');
      const stages = [];
      const r = await U.upgradeFfmpeg({ targetDir, env: customEnv, runFn: okRun, onProgress: (p) => stages.push(p.stage) });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.version, '9.1');
      assert.ok(fs.readFileSync(path.join(targetDir, 'ffmpeg' + ext)).equals(newFf), 'ffmpeg replaced');
      assert.ok(fs.readFileSync(path.join(targetDir, 'ffprobe' + ext)).equals(newFp), 'ffprobe replaced');
      assert.strictEqual(fs.existsSync(path.join(targetDir, 'readme.txt')), false, 'docs not extracted');
      assert.strictEqual(fs.existsSync(path.join(targetDir, 'ffmpeg' + ext + '.old')), false, '.old cleaned up');
      for (const st of ['downloading', 'verifying', 'extracting', 'testing', 'installing']) assert(stages.includes(st), 'stage ' + st);
    });

    await ta('updater rejects SHA-256 mismatch and leaves old binaries untouched', async () => {
      const targetDir = path.join(OUT, 'upg-badsha');
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'ffmpeg' + ext), 'OLD-KEEP');
      serveSha = '0'.repeat(64);
      let err = null;
      try { await U.upgradeFfmpeg({ targetDir, env: customEnv, runFn: okRun }); } catch (e) { err = e; }
      serveSha = goodSha;
      assert(err && /SHA-256 checksum mismatch/.test(err.message), String(err));
      assert.strictEqual(fs.readFileSync(path.join(targetDir, 'ffmpeg' + ext), 'utf8'), 'OLD-KEEP');
    });

    await ta('updater refuses install when SHA-256 checksum is missing, HTTP 404/500, or invalid', async () => {
      const targetDir = path.join(OUT, 'upg-nosha');
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'ffmpeg' + ext), 'OLD-VERIFY');
      // 1) HTTP 404 on .sha256 endpoint
      serveShaStatus = 404;
      let err1 = null;
      try { await U.upgradeFfmpeg({ targetDir, env: customEnv, runFn: okRun }); } catch (e) { err1 = e; }
      serveShaStatus = 200;
      assert(err1 && /Could not verify download checksum \(HTTP 404\)/.test(err1.message), String(err1));
      assert.strictEqual(fs.readFileSync(path.join(targetDir, 'ffmpeg' + ext), 'utf8'), 'OLD-VERIFY');
      // 2) Invalid/corrupt .sha256 text
      serveSha = 'not-a-valid-hash';
      let err2 = null;
      try { await U.upgradeFfmpeg({ targetDir, env: customEnv, runFn: okRun }); } catch (e) { err2 = e; }
      serveSha = goodSha;
      assert(err2 && /missing or invalid SHA-256/.test(err2.message), String(err2));
      assert.strictEqual(fs.readFileSync(path.join(targetDir, 'ffmpeg' + ext), 'utf8'), 'OLD-VERIFY');
      // 3) Release with neither sha256 nor shaUrl
      let err3 = null;
      try { await U.upgradeFfmpeg({ targetDir, release: { latest: '9.1', zipUrl: baseUrl + '/zip', shaUrl: '', sha256: null, source: 'github' }, runFn: okRun }); } catch (e) { err3 = e; }
      assert(err3 && /missing or invalid SHA-256/.test(err3.message), String(err3));
      assert.strictEqual(fs.readFileSync(path.join(targetDir, 'ffmpeg' + ext), 'utf8'), 'OLD-VERIFY');
    });

    await ta('updater rejects binary failing self-test and leaves old binaries untouched', async () => {
      const targetDir = path.join(OUT, 'upg-badbin');
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'ffmpeg' + ext), 'OLD-KEEP-2');
      let err = null;
      try {
        await U.upgradeFfmpeg({ targetDir, env: customEnv, runFn: async () => ({ ok: false, code: 1, stdout: '', stderr: 'corrupt exe' }) });
      } catch (e) { err = e; }
      assert(err && /failed self-test/.test(err.message), String(err));
      assert.strictEqual(fs.readFileSync(path.join(targetDir, 'ffmpeg' + ext), 'utf8'), 'OLD-KEEP-2');
    });

    await ta('updater swapBinaries rolls back cleanly if second binary swap fails', async () => {
      const targetDir = path.join(OUT, 'upg-rollback');
      const stgDir = path.join(OUT, 'upg-rollback-stage');
      fs.mkdirSync(targetDir, { recursive: true });
      fs.mkdirSync(stgDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'ffmpeg' + ext), 'ORIG-FF');
      fs.writeFileSync(path.join(targetDir, 'ffprobe' + ext), 'ORIG-FP');
      fs.writeFileSync(path.join(stgDir, 'ffmpeg' + ext), 'NEW-FF');
      fs.writeFileSync(path.join(stgDir, 'ffprobe' + ext), 'NEW-FP');
      let err = null;
      try {
        await U.swapBinaries(
          { ffmpeg: path.join(stgDir, 'ffmpeg' + ext), ffprobe: path.join(stgDir, 'ffprobe' + ext) },
          targetDir,
          { moveFile: async (src, dst) => { if (src === path.join(stgDir, 'ffprobe' + ext)) throw new Error('simulated EBUSY'); fs.renameSync(src, dst); } }
        );
      } catch (e) { err = e; }
      assert(err && /simulated EBUSY/.test(err.message));
      assert.strictEqual(fs.readFileSync(path.join(targetDir, 'ffmpeg' + ext), 'utf8'), 'ORIG-FF', 'ffmpeg rolled back');
      assert.strictEqual(fs.readFileSync(path.join(targetDir, 'ffprobe' + ext), 'utf8'), 'ORIG-FP', 'ffprobe rolled back');
      assert.strictEqual(fs.existsSync(path.join(targetDir, 'ffmpeg' + ext + '.old')), false, 'no stray .old');
    });

    await ta('updater defers swap cleanly when conversion starts mid-download', async () => {
      const targetDir = path.join(OUT, 'upg-defer');
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'ffmpeg' + ext), 'OLD-DEFER');
      const r = await U.upgradeFfmpeg({ targetDir, env: customEnv, runFn: okRun, beforeInstall: () => false });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.deferred, true);
      assert.strictEqual(fs.readFileSync(path.join(targetDir, 'ffmpeg' + ext), 'utf8'), 'OLD-DEFER');
    });
    await ta('updater: a crash in the middle of the swap is repaired at next start (previous ffmpeg put back)', async () => {
      const d = path.join(OUT, 'upg-crash'); fs.mkdirSync(d, { recursive: true });
      // crash after ffmpeg moved to .old, before the new one arrived; ffprobe untouched
      fs.writeFileSync(path.join(d, 'ffmpeg' + ext + '.old'), 'PREV-FF'); fs.writeFileSync(path.join(d, 'ffprobe' + ext), 'PREV-FP');
      const fixed = U.repairSwap(d);
      assert.strictEqual(fs.readFileSync(path.join(d, 'ffmpeg' + ext), 'utf8'), 'PREV-FF');
      assert(!fs.existsSync(path.join(d, 'ffmpeg' + ext + '.old')) && fixed.length === 1, fixed.join());
      // crash after the new ffmpeg arrived, before the leftover was removed
      fs.writeFileSync(path.join(d, 'ffprobe' + ext + '.old'), 'OLDER');
      U.repairSwap(d);
      assert.strictEqual(fs.readFileSync(path.join(d, 'ffprobe' + ext), 'utf8'), 'PREV-FP', 'the newer file is kept');
      assert(!fs.existsSync(path.join(d, 'ffprobe' + ext + '.old')));
      assert.deepStrictEqual(U.repairSwap(path.join(OUT, 'no-such-dir')), []);
    });

    await ta('updater: a download finished during a conversion waits and installs, it is not downloaded again', async () => {
      const targetDir = path.join(OUT, 'upg-wait'); fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'ffmpeg' + ext), 'OLD-WAIT');
      let asked = 0;
      const r = await U.upgradeFfmpeg({ targetDir, env: customEnv, runFn: okRun, beforeInstall: async () => { asked++; await new Promise((x) => setTimeout(x, 300)); return true; } });
      assert.strictEqual(r.ok, true); assert.strictEqual(asked, 1);
      assert.notStrictEqual(fs.readFileSync(path.join(targetDir, 'ffmpeg' + ext), 'utf8'), 'OLD-WAIT');
    });
  } finally {
    srv.close();
  }

  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
