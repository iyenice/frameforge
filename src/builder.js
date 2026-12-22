'use strict';
// Pure command builder: (probed file, settings, detected hardware) -> list of ffmpeg attempts.
// No Electron or fs here, so it runs in plain Node for the tests.

const QUALITY = {
  nvenc: { h264: [19, 23, 27, 31], hevc: [21, 25, 29, 33], av1: [25, 30, 35, 41] },
  qsv:   { h264: [19, 23, 27, 31], hevc: [20, 24, 28, 32], av1: [22, 27, 32, 38] },
  amf:   { h264: [18, 22, 26, 30], hevc: [20, 24, 28, 32], av1: [80, 110, 140, 170] },
  cpu:   { h264: [18, 21, 24, 28], hevc: [20, 23, 26, 30], av1: [24, 29, 34, 40] },
};
const QNAMES = ['veryhigh', 'high', 'medium', 'small'];
const SPEED = {
  nvenc: { fast: 'p3', balanced: 'p5', best: 'p7' },
  qsv:   { fast: 'veryfast', balanced: 'medium', best: 'veryslow' },
  amf:   { fast: 'speed', balanced: 'balanced', best: 'quality' },
  x264:  { fast: 'faster', balanced: 'medium', best: 'slow' },
  x265:  { fast: 'fast', balanced: 'medium', best: 'slow' },
  aom:   { fast: '8', balanced: '6', best: '4' },
  svt:   { fast: '10', balanced: '8', best: '5' },
};
const HW_NAME = { nvenc: 'NVIDIA', qsv: 'Intel', amf: 'AMD', cpu: 'CPU' };
const QSV_DEC = { h264: 'h264_qsv', hevc: 'hevc_qsv', av1: 'av1_qsv', vp9: 'vp9_qsv', mpeg2video: 'mpeg2_qsv', vc1: 'vc1_qsv' };
const GPU_DECODABLE = new Set(['h264', 'hevc', 'av1', 'vp9', 'mpeg2video']);
const PIX_420 = new Set(['yuv420p', 'yuvj420p', 'nv12', 'yuv420p10le', 'p010le']);

const AUDIO_OK = {
  mp4: new Set(['aac', 'ac3', 'eac3', 'mp3', 'alac', 'opus']),
  mov: new Set(['aac', 'ac3', 'eac3', 'mp3', 'alac', 'pcm_s16le', 'pcm_s24le']),
  mkv: null, // anything
  webm: new Set(['opus', 'vorbis']),
};
const SUB_TEXT = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
const SUB_BITMAP = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle']);
const COPY_EXT = { aac: 'm4a', mp3: 'mp3', ac3: 'ac3', eac3: 'eac3', flac: 'flac', opus: 'opus', vorbis: 'ogg', alac: 'm4a', dts: 'dts' };

const DEFAULTS = {
  mode: 'video', container: 'mp4', vcodec: 'hevc', hw: 'auto',
  rateMode: 'quality', quality: 'high', customQ: 24, targetMB: 100, bitrateK: 6000,
  speed: 'balanced', resolution: 'source', fps: 'source', deinterlace: 'auto', tenBit: 'keep', hwDecode: true,
  audioMode: 'auto', audioBitrate: 160, audioTracks: 'all', subsMode: 'keep',
  remuxContainer: 'mp4', audioFormat: 'mp3', audioOnlyBitrate: 192,
  outMode: 'subfolder', outDir: '', suffix: '', jobs: 1, extraArgs: '', ui: 'basic', measure: false, smart: true, scoreSearch: false, ffVariant: 'full', hdr: 'keep', sameFormat: false, targetVmaf: 93, watchDir: '', watchOn: false, ffCheck: true, ffAutoUpdate: false,
};

function parseTime(t) {
  if (t == null) return null;
  const s = String(t).trim().replace(',', '.');
  if (!s) return null;
  if (!/^\d+(\.\d+)?(:\d+(\.\d+)?){0,2}$/.test(s)) return null;
  return s.split(':').reduce((a, p) => a * 60 + parseFloat(p), 0);
}
function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '–';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
}
function splitArgs(str) {
  const out = []; let cur = '', q = null, had = false;
  for (const ch of String(str || '')) {
    if (q) { if (ch === q) q = null; else cur += ch; }
    else if (ch === '"' || ch === "'") { q = ch; had = true; }
    else if (/\s/.test(ch)) { if (cur || had) { out.push(cur); cur = ''; had = false; } }
    else cur += ch;
  }
  if (cur || had) out.push(cur);
  return out;
}
function quoteArg(a) { return /[\s"&|<>^();]/.test(a) || a === '' ? '"' + a.replace(/"/g, '\\"') + '"' : a; }
const even = (x) => Math.max(2, 2 * Math.round(x / 2));
const num = (n) => String(Math.round(n * 1000) / 1000);

function trimRange(item) {
  const p = item.probe, notes = [];
  let start = parseTime(item.trim && item.trim.start) || 0;
  let end = parseTime(item.trim && item.trim.end);
  if (p.duration && start >= p.duration) { start = 0; notes.push('Trim start is past the end of the file; ignored.'); }
  if (end != null && end <= start) { end = null; notes.push('Trim end is before the start; ignored.'); }
  if (end != null && p.duration && end > p.duration) end = null;
  const duration = Math.max(0, (end != null ? end : (p.duration || 0)) - start);
  return { start, end, duration, notes };
}

function targetDims(v, res) {
  const dw = v.dispW, dh = v.dispH;
  if (res !== 'source') {
    const want = Number(res), short = Math.min(dw, dh);
    if (want > 0 && short > want) { const k = want / short; return { w: even(dw * k), h: even(dh * k) }; }
  }
  if (dw % 2 || dh % 2) return { w: dw - (dw % 2), h: dh - (dh % 2) };
  return null;
}

function audioBitrateFor(base, channels) {
  const ch = channels || 2;
  if (ch <= 1) return Math.max(64, Math.round(base / 2));
  if (ch === 2) return base;
  return Math.min(640, Math.round(base * ch / 2));
}

// Per-stream audio decisions for video/remux modes.
function audioPlan(p, s, container, notes) {
  const args = []; let kbps = 0; const mode = s.mode === 'remux' ? 'auto' : s.audioMode;
  if (mode === 'none' || !p.audio.length) return { args: p.audio.length || mode === 'none' ? ['-an'] : [], kbps: 0 };
  const list = s.audioTracks === 'first' && s.mode !== 'remux' ? p.audio.slice(0, 1) : p.audio;
  const ok = AUDIO_OK[container];
  list.forEach((a, j) => {
    args.push('-map', '0:a:' + a.aIndex);
    const fits = !ok || ok.has(a.codec);
    if ((mode === 'auto' || mode === 'copy') && fits) {
      args.push('-c:a:' + j, 'copy'); kbps += a.bitrate ? a.bitrate / 1000 : 192;
    } else {
      if (mode === 'copy' || s.mode === 'remux') notes.push(`Audio track ${j + 1} (${a.codec}) cannot go into ${container.toUpperCase()} as it is; converted.`);
      const br = audioBitrateFor(s.audioBitrate, a.channels);
      args.push('-c:a:' + j, container === 'webm' ? 'libopus' : 'aac', '-b:a:' + j, br + 'k');
      if (container === 'webm' && a.channels > 2) args.push('-mapping_family:a:' + j, '1', '-filter:a:' + j, 'aformat=channel_layouts=7.1|5.1|5.0|quad|3.0|stereo|mono');
      kbps += br;
    }
  });
  return { args, kbps };
}

function subsPlan(p, s, container, notes) {
  const args = []; if (s.mode !== 'remux' && s.subsMode === 'none') return ['-sn'];
  let j = 0, dropped = 0;
  for (const sub of p.subs) {
    const text = SUB_TEXT.has(sub.codec), bmp = SUB_BITMAP.has(sub.codec);
    let c = null;
    if (container === 'mkv') c = (sub.codec === 'mov_text' || sub.codec === 'text') ? 'srt' : (text || bmp) ? 'copy' : null;
    else if (container === 'webm') c = text ? 'webvtt' : null;
    else c = text ? 'mov_text' : null;
    if (!c) { dropped++; continue; }
    args.push('-map', '0:s:' + sub.sIndex, '-c:s:' + j, c); j++;
  }
  if (dropped) notes.push(`${dropped} subtitle track${dropped > 1 ? 's' : ''} left out (picture-based or unsupported in ${container.toUpperCase()}).`);
  return args;
}

// How well each codec compresses, roughly: re-encoding into an equal or weaker one cannot shrink a file by quality setting alone.
const RANK = { mpeg2video: 0, mpeg4: 0, vc1: 0, h264: 1, vp8: 1, hevc: 2, vp9: 2, av1: 3 };
// Smart size: each quality level is a VMAF goal that the app reaches by measuring short samples.
const SMART_VMAF = { veryhigh: 96, high: 94, medium: 91, small: 87 };
// Smart size "already efficient" skip only applies when shrinking by Smart quality without resize, trim,
// fps/deinterlace change, 10-bit->8-bit conversion, or a compatibility codec downgrade (e.g. HEVC -> H.264).
// A file FrameForge already converted is not converted again with the same codec: every extra generation loses quality.
function alreadyConverted(settings, item, plan) {
  const s = Object.assign({}, DEFAULTS, settings);
  const v = item && item.probe && item.probe.video;
  if (s.mode !== 'video' || !s.smart || s.rateMode !== 'quality' || s.quality === 'custom' || !v || !item.probe.ffTag) return false;
  if (!plan || plan.error || plan.dims || !plan.comparable) return false;
  if (plan.trim && (plan.trim.start || plan.trim.end != null)) return false;
  if (v.bitDepth > 8 && !plan.out10) return false;
  return plan.codec === v.codec;
}
function canSmartSkip(settings, item, plan) {
  const s = Object.assign({}, DEFAULTS, settings);
  if (s.mode !== 'video' || !s.smart || s.rateMode !== 'quality' || s.quality === 'custom') return false;
  if (!plan || plan.error || plan.dims || !plan.comparable) return false;
  if (plan.trim && (plan.trim.start || plan.trim.end != null)) return false;
  const v = item && item.probe && item.probe.video;
  if (!v) return false;
  if (v.bitDepth > 8 && !plan.out10) return false;
  const srcRank = RANK[v.codec] != null ? RANK[v.codec] : 0;
  const dstRank = RANK[plan.codec] != null ? RANK[plan.codec] : 0;
  return dstRank >= srcRank;
}
function initialSearchQ(hw, codec, s) {
  const t = QUALITY[hw][codec];
  if (s.rateMode === 'vmaf') {
    const want = Number(s.targetVmaf) || 93;
    const goals = [SMART_VMAF.veryhigh, SMART_VMAF.high, SMART_VMAF.medium, SMART_VMAF.small];
    if (want >= goals[0]) return t[0];
    if (want <= goals[3]) return t[3];
    for (let i = 0; i < 3; i++) {
      if (want <= goals[i] && want >= goals[i + 1]) {
        const f = (goals[i] - want) / (goals[i] - goals[i + 1]);
        return Math.round(t[i] + f * (t[i + 1] - t[i]));
      }
    }
    return t[1];
  }
  const idx = QNAMES.indexOf(s.quality);
  return t[idx >= 0 ? idx : 1];
}
function srcVideoKbps(p) {
  const v = p.video; if (!v) return 0;
  if (v.bitrate) return v.bitrate / 1000;
  if (!p.bitrate) return 0;
  return Math.max(0, p.bitrate - p.audio.reduce((a, x) => a + (x.bitrate || 128000), 0)) / 1000;
}
function qualityRange(hw, codec) {
  const t = QUALITY[hw][codec], top = hw === 'amf' && codec === 'av1' ? 255 : hw === 'cpu' && codec === 'av1' ? 63 : 51;
  return [Math.max(1, t[0] - (top > 100 ? 30 : 6)), Math.min(top, t[3] + (top > 100 ? 40 : 8))];
}
const SAME_FORMAT = { mov: 'mov', mp4: 'mp4', m4v: 'mp4', mkv: 'mkv' };
const feat = (caps, kind, name) => !(caps && Array.isArray(caps[kind])) || caps[kind].includes(name);

function qualityValue(hw, codec, s) {
  // 0 is a real value on the CPU (lossless for x264/x265); NVIDIA reads 0 as "automatic" and Intel/AMD start at 1
  if (s.quality === 'custom') { const n = s.customQ === '' || s.customQ == null || !Number.isFinite(Number(s.customQ)) ? 24 : Number(s.customQ);
    return Math.max(hw === 'cpu' ? 0 : 1, Math.min(hw === 'amf' && codec === 'av1' ? 255 : hw === 'cpu' && codec === 'av1' ? 63 : 51, Math.round(n))); }
  const i = Math.max(0, QNAMES.indexOf(s.quality));
  return QUALITY[hw][codec][i < 0 ? 1 : i];
}

function videoEncArgs(hw, codec, s, kbps, caps) {
  const br = kbps ? ['-b:v', kbps + 'k', '-maxrate', Math.round(kbps * 1.5) + 'k', '-bufsize', kbps * 2 + 'k'] : null;
  const q = qualityValue(hw, codec, s);
  if (hw === 'nvenc') {
    return ['-c:v', codec + '_nvenc', '-preset', SPEED.nvenc[s.speed], '-tune', 'hq', '-rc', 'vbr',
      ...(br || ['-cq', String(q), '-b:v', '0', '-maxrate', '200M']), '-spatial-aq', '1', '-rc-lookahead', '20'];
  }
  if (hw === 'qsv') {
    return ['-c:v', codec + '_qsv', '-preset', SPEED.qsv[s.speed], ...(br || ['-global_quality', String(q)])];
  }
  if (hw === 'amf') {
    const a = ['-c:v', codec + '_amf', '-quality', SPEED.amf[s.speed]];
    if (br) return [...a, '-rc', 'vbr_peak', ...br];
    return [...a, '-rc', 'cqp', '-qp_i', String(q), '-qp_p', String(q + (codec === 'av1' ? 8 : 2))];
  }
  if (codec === 'h264') return ['-c:v', 'libx264', '-preset', SPEED.x264[s.speed], ...(br || ['-crf', String(q)])];
  if (codec === 'hevc') return ['-c:v', 'libx265', '-preset', SPEED.x265[s.speed], ...(br || ['-crf', String(q)])];
  if (caps && Array.isArray(caps.enc) && caps.enc.includes('libsvtav1')) return ['-c:v', 'libsvtav1', '-preset', SPEED.svt[s.speed], ...(kbps ? ['-b:v', kbps + 'k'] : ['-crf', String(q)])];
  return ['-c:v', 'libaom-av1', '-cpu-used', SPEED.aom[s.speed], '-row-mt', '1', ...(br || ['-crf', String(q), '-b:v', '0'])];
}

// Which hardware encoders to try, in order, for this codec.
// All concurrent workers use the same primary GPU order (never split across NVIDIA and Intel).
function hwOrder(s, codec, caps) {
  const has = (h) => !!(caps && caps[h] && caps[h][codec]);
  if (s.hw === 'cpu') return [];
  if (s.hw === 'auto') return ['nvenc', 'qsv', 'amf'].filter(has);
  return has(s.hw) ? [s.hw] : [];
}

// ---------- HDR ----------
// HDR (PQ or HLG) -> SDR BT.709 on the CPU. Needs the zscale filter (in the full and essentials gyan.dev builds).
function hdrKind(v) { return !v || !v.hdr ? null : v.transfer === 'arib-std-b67' ? 'hlg' : 'pq'; }
// the image sequence name is a pattern (%d): a literal % in the folder (e.g. "100% Projects") must be doubled
function escapePattern(p) { const s = String(p); const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')); return s.slice(0, i + 1).replace(/%/g, '%%') + s.slice(i + 1); }
function tonemapChain(v) {
  const tin = hdrKind(v) === 'hlg' ? 'arib-std-b67' : 'smpte2084';
  // Brightest level in the file, in units of 100 nits (given outright so every ffmpeg version maps the same way).
  // HLG is defined up to 1000 nits; HDR10 says so in its metadata, 1000 nits when it does not.
  const nits = tin === 'arib-std-b67' ? 1000 : (v.cll && v.cll.max) || (v.master && v.master.max) || 1000;
  const peak = Math.max(2, Math.min(100, Math.round(nits) / 100));
  // linear light with 100 nits = SDR white, then "mobius": everyday tones stay as they are, only highlights are compressed
  return `zscale=tin=${tin}:pin=bt2020:min=bt2020nc:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=mobius:param=0.3:peak=${num(peak)},zscale=t=bt709:m=bt709:r=tv`;
}
// An SDR result must not carry the source's HDR metadata (HDR10 mastering data, HDR10+, Dolby Vision), or
// players treat it as HDR. Only the kinds this ffmpeg build knows are named; older builds lack the Dolby ones.
const HDR_SIDE = ['MASTERING_DISPLAY_METADATA', 'CONTENT_LIGHT_LEVEL', 'DYNAMIC_HDR_PLUS', 'DOVI_RPU_BUFFER', 'DOVI_METADATA'];
function stripHdrSide(caps) {
  if (!feat(caps, 'filters', 'sidedata')) return [];
  const known = caps && Array.isArray(caps.sidedata) ? caps.sidedata : HDR_SIDE.slice(0, 3);
  return HDR_SIDE.filter((t) => known.includes(t)).map((t) => `sidedata=mode=delete:type=${t}`);
}
// HDR10 static metadata handed to the CPU encoders in their own syntax (hardware encoders take it from ffmpeg).
function hdrEncParams(encName, v) {
  const m = v && v.master, c = v && v.cll;
  if (!m) return [];
  if (encName === 'libx265') {
    const u = (x) => Math.round(x * 50000), l = (x) => Math.round(x * 10000);
    return ['-x265-params', `master-display=G(${u(m.gx)},${u(m.gy)})B(${u(m.bx)},${u(m.by)})R(${u(m.rx)},${u(m.ry)})WP(${u(m.wx)},${u(m.wy)})L(${l(m.max)},${l(m.min)})` + (c ? `:max-cll=${c.max},${c.avg}` : '')];
  }
  if (encName === 'libsvtav1') {
    const f = (x) => x.toFixed(4);
    return ['-svtav1-params', `mastering-display=G(${f(m.gx)},${f(m.gy)})B(${f(m.bx)},${f(m.by)})R(${f(m.rx)},${f(m.ry)})WP(${f(m.wx)},${f(m.wy)})L(${f(m.max)},${f(m.min)})` + (c ? `:content-light=${c.max},${c.avg}` : '')];
  }
  return [];
}

// Still frames for the before/after preview. pick = { frames: [n, ...] } (by order) or { times: [sec, ...] }.
function grabArgs(file, o) {
  const pick = o.frames ? o.frames.map((n) => `eq(n,${n})`).join('+')
    : o.times.map((t, i) => (i ? `gte(t,${num(t)})*lt(prev_selected_t,${num(t)})` : `gte(t,${num(t)})*isnan(prev_selected_t)`)).join('+');
  const f = [`select='${pick}'`];
  if (o.tonemap) f.push(o.tonemap);
  if (o.size) f.push(`scale=${o.size.w}:${o.size.h}:flags=lanczos`);
  f.push('format=rgb24');
  const n = (o.frames || o.times).length;
  return ['-hide_banner', '-nostdin', '-v', 'error', '-y', ...(o.seek ? ['-ss', num(o.seek)] : []), ...(o.dur ? ['-t', num(o.dur)] : []), '-i', file,
    '-map', '0:v:0', '-vf', f.join(','), '-fps_mode', 'passthrough', '-frames:v', String(n), '-start_number', '0', escapePattern(o.pattern)];
}

function buildPlan(item, settings, caps, lane) {
  const s = Object.assign({}, DEFAULTS, settings);
  const p = item.probe;
  const tr = trimRange(item);
  const notes = [...tr.notes];
  const head = ['-hide_banner', '-y', '-nostdin', '-v', 'error', '-nostats', '-progress', 'pipe:1', '-stats_period', '0.5'];
  const seek = tr.start ? ['-ss', num(tr.start)] : [];
  const cut = tr.end != null ? ['-t', num(tr.end - tr.start)] : [];
  const extra = splitArgs(s.extraArgs);
  const meta = ['-map_metadata', '0', '-map_chapters', '0'];

  // ---------- audio only ----------
  if (s.mode === 'audio') {
    if (!p.audio.length) return { error: 'This file has no audio track.' };
    const a = p.audio[0]; let ext, enc;
    const br = audioBitrateFor(s.audioOnlyBitrate, a.channels) + 'k';
    switch (s.audioFormat) {
      case 'm4a': ext = 'm4a'; enc = a.codec === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', br]; break;
      case 'flac': ext = 'flac'; enc = ['-c:a', 'flac']; break;
      case 'wav': ext = 'wav'; enc = ['-c:a', 'pcm_s16le']; break;
      case 'opus': ext = 'opus'; enc = ['-c:a', 'libopus', '-b:a', br, ...(a.channels > 2 ? ['-mapping_family', '1', '-af', 'aformat=channel_layouts=7.1|5.1|5.0|quad|3.0|stereo|mono'] : [])]; break;
      case 'copy': ext = COPY_EXT[a.codec] || 'mka'; enc = ['-c:a', 'copy']; break;
      default: ext = 'mp3'; enc = ['-c:a', 'libmp3lame', '-b:a', br];
    }
    if (p.audio.length > 1) notes.push('Several audio tracks: the first one is used.');
    if (tr.start && enc[1] === 'copy') notes.push('Cut without re-encoding: the start may shift slightly.');
    return { ext, duration: tr.duration, notes,
      attempts: [{ label: enc[1] === 'copy' ? 'Copy (no re-encode)' : 'CPU', hw: 'cpu',
        args: [...head, ...seek, '-i', item.path, '-vn', '-sn', '-dn', '-map', '0:a:0', ...enc, ...cut, '-map_metadata', '0', ...extra] }] };
  }

  // ---------- remux ----------
  if (s.mode === 'remux') {
    const c = s.remuxContainer;
    const au = audioPlan(p, s, c, notes);
    const args = [...head, ...seek, '-i', item.path, ...(p.video ? ['-map', '0:V', '-c:v', 'copy'] : []), ...au.args, ...subsPlan(p, s, c, notes)];
    if (p.video && p.video.codec === 'hevc' && (c === 'mp4' || c === 'mov')) args.push('-tag:v', 'hvc1');
    if (c === 'mkv' && /matroska/.test(p.formatName || '')) args.push('-map', '0:t?', '-c:t', 'copy');
    if (c === 'mp4' || c === 'mov') args.push('-movflags', '+faststart+use_metadata_tags', '-metadata', 'major_brand=', '-metadata', 'minor_version=', '-metadata', 'compatible_brands=');
    args.push(...cut, ...meta, '-max_muxing_queue_size', '4096', ...extra);
    if (tr.start || tr.end != null) notes.push('Cut without re-encoding: the cut lands on the nearest keyframe.');
    return { ext: c, duration: tr.duration, notes, attempts: [{ label: 'Copy (no re-encode)', hw: 'cpu', args }] };
  }

  // ---------- video ----------
  const v = p.video;
  if (!v) return { error: 'This file has no video track. Use the Audio tab instead.' };
  // Overwriting: keep each file's own format, so clip.mov stays clip.mov and cannot collide with a clip.mp4 beside it
  const pStr = String(item.path || ''), dot = pStr.lastIndexOf('.'), sep = Math.max(pStr.lastIndexOf('/'), pStr.lastIndexOf('\\'));
  const own = dot > sep + 1 ? SAME_FORMAT[pStr.slice(dot + 1).toLowerCase()] : null;
  const keptFormat = s.outMode === 'replace' && s.sameFormat && !!own && own !== s.container;
  let c = keptFormat ? own : s.container;
  let codec = s.vcodec;
  if (c === 'webm' && codec !== 'av1') { codec = 'av1'; notes.push('WebM needs AV1 here; codec switched to AV1.'); }
  // ffmpeg cannot write AV1 into MOV ("av1 only supported in MP4"): such a file becomes MP4 (a .mov kept in its own
  // format when overwriting gets HEVC instead, so it can stay a .mov)
  const ownMovKept = s.outMode === 'replace' && s.sameFormat && own === 'mov';
  if (c === 'mov' && codec === 'av1') {
    if (keptFormat || ownMovKept) { codec = 'hevc'; notes.push('MOV cannot hold AV1; this .mov is converted to HEVC so it can stay a .mov.'); }
    else { c = 'mp4'; notes.push('MOV cannot hold AV1; the result is MP4 instead.'); }
  }

  const au = audioPlan(p, s, c, notes);
  const subs = subsPlan(p, s, c, notes);

  let kbps = 0, smart = false;
  const dims = targetDims(v, s.resolution);
  const srcKbps = srcVideoKbps(p);
  if (s.rateMode === 'bitrate') kbps = Math.max(100, Math.round(Number(s.bitrateK) || 6000));
  else if (s.rateMode === 'size') {
    if (!tr.duration) return { error: 'Target size needs a known duration, and this file does not report one.' };
    const total = (Number(s.targetMB) || 100) * 8192 / tr.duration * 0.97;
    kbps = Math.round(total - au.kbps);
    if (kbps < 150) { kbps = 150; notes.push('Target size is too small for this length; the file will be larger than asked.'); }
  }

  const srcFps = v.fps || 0, wantFps = s.fps === 'source' ? 0 : Number(s.fps);
  const fps = wantFps && srcFps && wantFps < srcFps - 0.01 ? ['-r', String(wantFps)] : [];
  const deint = s.deinterlace === 'auto' && v.interlaced;
  const src10 = v.bitDepth > 8;
  const wantSdr = !!v.hdr && s.hdr === 'sdr';
  const out10 = src10 && s.tenBit === 'keep' && codec !== 'h264' && !wantSdr;
  // Dolby Vision profile 5 has no HDR10/HLG picture underneath, so neither keeping nor tone mapping gives right colours
  const dv5 = !!(v.dovi && v.dovi.profile === 5);
  const canTonemap = feat(caps, 'filters', 'zscale') && feat(caps, 'filters', 'tonemap');
  const toSdr = !!v.hdr && !out10 && canTonemap && !dv5;
  const hdrOut = !!v.hdr && out10 && !dv5;
  if (src10 && !out10 && !v.hdr) notes.push(codec === 'h264' ? '10-bit source: H.264 output is 8-bit.' : '10-bit source converted to 8-bit.');
  if (v.hdr) {
    const kind = hdrKind(v) === 'hlg' ? 'HLG' : 'HDR10';
    if (dv5) notes.push('Dolby Vision profile 5 source: it has no standard HDR picture underneath, so a converted file shows wrong colours. Use Remux for this file.');
    else if (toSdr) notes.push(wantSdr ? 'HDR source: converted to SDR (tone mapped on the CPU, slower).'
      : `HDR source: ${codec === 'h264' ? 'H.264 output is 8-bit' : 'the output is 8-bit'}, so the picture is converted to SDR (tone mapped on the CPU, slower). Use HEVC or AV1 with 10-bit kept to keep HDR.`);
    else if (!out10) notes.push('HDR source without 10-bit output will look washed out, and this ffmpeg build has no zscale filter to convert it to SDR. Use HEVC or AV1 with 10-bit kept.');
    else if (v.dovi) notes.push(`Dolby Vision source: the ${kind} HDR picture is kept; the extra Dolby Vision layer is not carried over.`);
  }
  const colorArgs = toSdr ? ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv']
    : hdrOut ? [...(v.primaries ? ['-color_primaries', v.primaries] : []), ...(v.transfer ? ['-color_trc', v.transfer] : []), ...(v.space ? ['-colorspace', v.space] : [])] : [];

  const tail = [];
  if (codec === 'hevc' && (c === 'mp4' || c === 'mov')) tail.push('-tag:v', 'hvc1');
  if (c === 'mkv' && /matroska/.test(p.formatName || '')) tail.push('-map', '0:t?', '-c:t', 'copy');
  if (!s._sample && (c === 'mp4' || c === 'mov')) tail.push('-movflags', '+faststart+use_metadata_tags', '-metadata', 'major_brand=', '-metadata', 'minor_version=', '-metadata', 'compatible_brands=');
  // mark the result, so a later run over the same folder does not compress it a second time
  tail.push(...cut, ...(s._sample ? [] : [...meta, '-metadata', 'frameforge=1']), '-max_muxing_queue_size', '4096', ...extra);

  const map = ['-map', '0:' + v.index];
  const swFilters = (pix) => {
    const f = [];
    if (deint) f.push('bwdif=mode=send_frame:parity=auto:deint=interlaced');
    if (dims) f.push(`scale=${dims.w}:${dims.h}:flags=lanczos`);
    if (toSdr) f.push(tonemapChain(v), ...stripHdrSide(caps));
    f.push('format=' + pix);
    return ['-vf', f.join(',')];
  };
  const assemble = (inArgs, vf, enc) => [...head, ...inArgs, ...seek, '-i', item.path, ...map, ...vf, ...fps, ...enc, ...colorArgs, ...au.args, ...subs, ...tail];

  const attempts = [];
  const gpuOk = s.hwDecode && !v.rotation && !toSdr && src10 === out10 && GPU_DECODABLE.has(v.codec) && PIX_420.has(v.pixFmt) && !(v.width % 2 || v.height % 2);

  for (const hw of hwOrder(s, codec, caps, lane)) {
    const enc = videoEncArgs(hw, codec, s, kbps);
    if (gpuOk && hw === 'nvenc' && (!dims || feat(caps, 'filters', 'scale_cuda')) && (!deint || feat(caps, 'filters', 'yadif_cuda'))) {
      const f = [];
      if (deint) f.push('yadif_cuda=mode=send_frame:parity=auto:deint=interlaced');
      if (dims) f.push(`scale_cuda=${dims.w}:${dims.h}:interp_algo=lanczos`);
      attempts.push({ label: 'NVIDIA · decode + encode on GPU', hw,
        args: assemble(['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'], f.length ? ['-vf', f.join(',')] : [], enc) });
    }
    if (gpuOk && hw === 'qsv' && QSV_DEC[v.codec] && ((!dims && !deint) || feat(caps, 'filters', 'vpp_qsv'))) {
      const o = [];
      if (deint) o.push('deinterlace=2');
      if (dims) o.push('w=' + dims.w, 'h=' + dims.h);
      // On Windows, QSV + vpp_qsv fails D3D11 texture allocation (80070057) on Intel iGPUs unless backed by dxva2.
      const qsvInit = o.length && process.platform === 'win32' ? ['-init_hw_device', 'qsv=hw:hw,child_device_type=dxva2'] : [];
      attempts.push({ label: 'Intel · decode + encode on GPU', hw,
        args: assemble([...qsvInit, '-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv', '-c:v', QSV_DEC[v.codec]], o.length ? ['-vf', 'vpp_qsv=' + o.join(':')] : [], enc) });
    }
    const dec = !s.hwDecode ? [] : hw === 'nvenc' ? ['-hwaccel', 'cuda'] : ['-hwaccel', 'd3d11va'];
    attempts.push({ label: HW_NAME[hw] + ' · encode on GPU', hw, args: assemble(dec, swFilters(out10 ? 'p010le' : 'nv12'), enc) });
  }
  if (s.hw !== 'auto' && s.hw !== 'cpu' && !attempts.length) notes.push(`${HW_NAME[s.hw]} cannot encode ${codec.toUpperCase()} on this PC; using the CPU.`);
  const cpuEnc = videoEncArgs('cpu', codec, s, kbps, caps);
  if (feat(caps, 'enc', cpuEnc[1])) {
    attempts.push({ label: 'CPU', hw: 'cpu', args: assemble([], swFilters(out10 ? 'yuv420p10le' : 'yuv420p'), [...cpuEnc, ...(hdrOut ? hdrEncParams(cpuEnc[1], v) : [])]) });
    if (codec === 'av1' && attempts.length === 1 && cpuEnc[1] === 'libaom-av1') notes.push('AV1 on the CPU is very slow with this ffmpeg build.');
  } else if (attempts.length) notes.push(`This ffmpeg build has no CPU encoder for ${codec.toUpperCase()}; only the graphics card can do it.`);
  else return { error: `This ffmpeg build cannot encode ${codec.toUpperCase()} on this PC (no ${cpuEnc[1]} and no working graphics encoder).` };

  // colours known to come out wrong: never worth replacing an original with
  const badColours = !!v.hdr && (dv5 || (!out10 && !toSdr));
  return { ext: c, duration: tr.duration, notes, attempts, dims, kbps, out10, trim: tr, badColours, comparable: !fps.length && !deint && !toSdr, toSdr, hdrOut, audioKbps: au.kbps, smart, srcKbps, codec, keptFormat };
}

// Tiny test encodes used at startup to see which hardware encoders really work.
function probeArgs(hw, codec) {
  const s = Object.assign({}, DEFAULTS);
  return ['-hide_banner', '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30:d=0.3',
    '-vf', 'format=nv12', '-frames:v', '5', ...videoEncArgs(hw, codec, s, 0), '-f', 'null', '-'];
}

// Frames are paired by their order, not their timestamps: phone clips have uneven frame times that the
// converted file evens out, and pairing by time then compares each frame with its neighbour.
// Compare a finished file with its source: VMAF when the ffmpeg build has it, SSIM otherwise.
// off = { d, r }: frames to skip at the start of the result / of the source so that both begin on the same picture.
// metric 'align' is a quick low-resolution PSNR over the first two seconds, used to find that offset.
function measureArgs(outFile, srcFile, plan, metric, threads, off) {
  const skip = (n) => (n ? `,trim=start_frame=${n}` : ''), o = off || { d: 0, r: 0 };
  const small = metric === 'align' ? ',scale=320:-2:flags=fast_bilinear' : '';
  const fmt = 'format=' + (plan.out10 ? 'yuv420p10le' : 'yuv420p');
  const ref = (plan.dims ? `scale=${plan.dims.w}:${plan.dims.h}:flags=bicubic,` : '') + fmt + small + skip(o.r) + ',settb=AVTB,setpts=N*40000';
  const m = metric === 'vmaf' ? `libvmaf=n_threads=${Math.max(1, threads || 4)}:n_subsample=5` : metric === 'align' ? 'psnr' : 'ssim';
  const t = plan.trim || {};
  return ['-hide_banner', '-nostdin', '-v', 'info', '-nostats', '-progress', 'pipe:1', '-i', outFile,
    ...(t.start ? ['-ss', num(t.start)] : []), ...(t.end != null ? ['-t', num(t.end - t.start)] : []), '-i', srcFile,
    '-lavfi', `[0:v:0]${fmt}${small}${skip(o.d)},settb=AVTB,setpts=N*40000[d];[1:v:0]${ref}[r];[d][r]${m}`, '-an', ...(metric === 'align' ? ['-frames:v', '50'] : []), '-f', 'null', '-'];
}
const ALIGN_OFFSETS = [{ d: 0, r: 0 }, { d: 1, r: 0 }, { d: 0, r: 1 }, { d: 2, r: 0 }, { d: 0, r: 2 }];
// Single-pass 5-offset alignment: decodes ~32 frames once at 320px and evaluates all 5 offsets in parallel.
function alignAllArgs(outFile, srcFile, plan) {
  const fmt = 'format=' + (plan.out10 ? 'yuv420p10le' : 'yuv420p');
  const small = ',scale=320:-2:flags=fast_bilinear';
  const refPre = (plan.dims ? `scale=${plan.dims.w}:${plan.dims.h}:flags=bicubic,` : '') + fmt + small;
  const n = ALIGN_OFFSETS.length;
  const dLabels = ALIGN_OFFSETS.map((_, i) => `[d${i}]`).join('');
  const rLabels = ALIGN_OFFSETS.map((_, i) => `[r${i}]`).join('');
  const parts = [
    `[0:v:0]${fmt}${small},trim=end_frame=32,split=${n}${dLabels}`,
    `[1:v:0]${refPre},trim=end_frame=32,split=${n}${rLabels}`,
  ];
  const maps = [];
  ALIGN_OFFSETS.forEach((off, i) => {
    parts.push(`[d${i}]trim=start_frame=${off.d}:end_frame=${off.d + 30},settb=AVTB,setpts=N*40000[a${i}]`);
    parts.push(`[r${i}]trim=start_frame=${off.r}:end_frame=${off.r + 30},settb=AVTB,setpts=N*40000[b${i}]`);
    parts.push(`[a${i}][b${i}]psnr@o${i}[o${i}]`);
    maps.push('-map', `[o${i}]`);
  });
  const t = plan.trim || {};
  const maxDur = t.end != null ? Math.min(3, Math.max(0.5, t.end - t.start)) : 3;
  return ['-hide_banner', '-nostdin', '-v', 'info', '-nostats', '-i', outFile,
    ...(t.start ? ['-ss', num(t.start)] : []), '-t', num(maxDur), '-i', srcFile,
    '-lavfi', parts.join(';'), ...maps, '-an', '-f', 'null', '-'];
}
function parseAlignAll(stderr) {
  const scores = new Map();
  const re = /\[psnr@o(\d+)[^\]]*\]\s*PSNR [^\r\n]*average:([\d.]+|inf)/g;
  let m;
  while ((m = re.exec(stderr))) {
    const idx = parseInt(m[1], 10);
    scores.set(idx, m[2] === 'inf' ? 100 : parseFloat(m[2]));
  }
  if (!scores.size) return null;
  let bestIdx = 0, top = scores.has(0) ? scores.get(0) : -1;
  for (let i = 1; i < ALIGN_OFFSETS.length; i++) {
    const v = scores.get(i);
    if (v != null && v > top + 0.3) { top = v; bestIdx = i; }
  }
  return ALIGN_OFFSETS[bestIdx];
}
function parseMeasure(stderr) {
  let m = /VMAF score: ([\d.]+)/.exec(stderr); if (m) return { vmaf: parseFloat(m[1]) };
  m = /SSIM .*All:([\d.]+)/.exec(stderr); if (m) return { ssim: parseFloat(m[1]) };
  m = /PSNR .*average:([\d.]+|inf)/.exec(stderr); if (m) return { psnr: m[1] === 'inf' ? 100 : parseFloat(m[1]) };
  return null;
}

function commandLine(exe, args) { return [exe, ...args].map(quoteArg).join(' '); }

module.exports = { escapePattern, stripHdrSide, hdrKind, tonemapChain, hdrEncParams, grabArgs, alreadyConverted, SMART_VMAF, ALIGN_OFFSETS, canSmartSkip, initialSearchQ, qualityRange, qualityValue, srcVideoKbps, measureArgs, alignAllArgs, parseAlignAll, parseMeasure, DEFAULTS, buildPlan, probeArgs, parseTime, fmtTime, splitArgs, commandLine, targetDims, videoEncArgs, HW_NAME, QUALITY };
