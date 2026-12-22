'use strict';
/* global FF */
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

const ENCODE_KEYS = ['mode', 'container', 'vcodec', 'rateMode', 'quality', 'customQ', 'targetMB', 'bitrateK', 'speed', 'resolution', 'fps',
  'audioMode', 'audioBitrate', 'audioTracks', 'subsMode', 'remuxContainer', 'audioFormat', 'audioOnlyBitrate', 'tenBit', 'deinterlace', 'targetVmaf', 'hdr'];
const NUMERIC = new Set(['targetVmaf', 'customQ', 'targetMB', 'bitrateK', 'audioBitrate', 'audioOnlyBitrate', 'jobs']);
const BUILTIN = [
  { name: 'MP4 · HEVC — small files, iPhone and TV friendly', s: { mode: 'video', container: 'mp4', vcodec: 'hevc' } },
  { name: 'MP4 · H.264 — plays everywhere', s: { mode: 'video', container: 'mp4', vcodec: 'h264' } },
  { name: 'MKV · HEVC — keeps every track and subtitle', s: { mode: 'video', container: 'mkv', vcodec: 'hevc' } },
  { name: 'MP4 · AV1 — smallest files', s: { mode: 'video', container: 'mp4', vcodec: 'av1' } },
  { name: '1080p H.264 — for sharing', s: { mode: 'video', container: 'mp4', vcodec: 'h264', resolution: '1080', quality: 'medium', audioMode: 'aac', audioTracks: 'first' } },
  { name: '720p under 100 MB — for messaging apps', s: { mode: 'video', container: 'mp4', vcodec: 'h264', resolution: '720', rateMode: 'size', targetMB: 100, audioMode: 'aac', audioBitrate: 128, audioTracks: 'first', subsMode: 'none' } },
  { name: 'Remux to MP4 — no re-encode', s: { mode: 'remux', remuxContainer: 'mp4' } },
  { name: 'Remux to MKV — no re-encode', s: { mode: 'remux', remuxContainer: 'mkv' } },
  { name: 'Audio → MP3', s: { mode: 'audio', audioFormat: 'mp3' } },
  { name: 'Audio → M4A', s: { mode: 'audio', audioFormat: 'm4a' } },
];

const S = { items: [], settings: null, presets: [], caps: { ready: false }, defaults: {}, running: false, selected: null, batch: null, watchIds: new Set() };

// ---------- helpers ----------
function fmtSize(b) {
  if (!b) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1024 && i < 4) { b /= 1024; i++; }
  return (b >= 100 || i === 0 ? Math.round(b) : b.toFixed(b >= 10 ? 1 : 2)) + ' ' + u[i];
}
function fmtTime(sec) {
  if (sec == null || !isFinite(sec) || sec < 0) return '–';
  sec = Math.round(sec); const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
}
const CODEC = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', mpeg2video: 'MPEG-2', mpeg4: 'MPEG-4', prores: 'ProRes', vc1: 'VC-1' };
function describe(p) {
  const a = [];
  if (p.video) {
    const v = p.video;
    a.push(`${v.dispW}×${v.dispH}`, (CODEC[v.codec] || v.codec.toUpperCase()) + (v.bitDepth > 8 ? ' 10-bit' : '') + (v.hdr ? ' HDR' : ''));
    if (v.fps) a.push((Math.round(v.fps * 100) / 100) + ' fps' + (v.interlaced ? ' interlaced' : ''));
  }
  if (p.duration) a.push(fmtTime(p.duration));
  a.push(fmtSize(p.size));
  if (p.audio.length) a.push(p.audio.length === 1 ? p.audio[0].codec.toUpperCase() + (p.audio[0].channels > 2 ? ' ' + p.audio[0].channels + 'ch' : '') : p.audio.length + ' audio tracks');
  else a.push('no audio');
  if (p.subs.length) a.push(p.subs.length + ' sub' + (p.subs.length > 1 ? 's' : ''));
  return a.join('  ·  ');
}
// can this file be used with the mode that is selected right now?
function unusable(it) {
  if (!it.probe || !S.settings) return null;
  if (S.settings.mode === 'video' && !it.probe.video) return 'No video track: use Audio only for this file';
  if (S.settings.mode === 'audio' && !it.probe.audio.length) return 'No audio track in this file';
  return null;
}
const rowClass = (it) => 'item ' + (it.probe ? it.state : 'error') + (it.id === S.selected ? ' sel' : '') + (it.trimOpen ? ' trimOpen' : '') + (unusable(it) && !['running', 'queued', 'done'].includes(it.state) ? ' na' : '');
const pending = () => S.items.filter((i) => i.probe && !unusable(i) && ['ready', 'error', 'cancelled'].includes(i.state));

// ---------- settings form ----------
function readForm() {
  for (const e of $$('[data-k]')) {
    const k = e.dataset.k;
    S.settings[k] = e.type === 'checkbox' ? e.checked : k === 'customQ' && e.value.trim() !== '' && Number.isFinite(Number(e.value)) ? Number(e.value) : NUMERIC.has(k) ? Number(e.value) || S.defaults[k] : e.value;
  }
}
function writeForm() {
  for (const e of $$('[data-k]')) {
    const v = S.settings[e.dataset.k];
    if (e.type === 'checkbox') e.checked = !!v; else e.value = v == null ? '' : String(v);
  }
  refreshVisibility();
}
function refreshVisibility() {
  const s = S.settings;
  for (const b of $$('#tabs button')) b.classList.toggle('on', b.dataset.mode === s.mode);
  for (const m of $$('.mode')) m.classList.toggle('on', m.dataset.show === s.mode);
  for (const e of $$('[data-if]')) {
    const ok = e.dataset.if.split(',').every((c) => { const [k, v] = c.split('='); return String(s[k]) === v; });
    e.style.display = ok ? '' : 'none';
  }
  const webm = s.container === 'webm';
  $('[data-k=vcodec]').disabled = webm;
  $('[data-k=audioBitrate]').disabled = s.audioMode === 'none';
  $('[data-k=audioOnlyBitrate]').disabled = ['flac', 'wav', 'copy'].includes(s.audioFormat);
}
let saveTimer = null;
function settingsChanged(fromPreset) {
  if (!fromPreset) $('#preset').value = '';
  refreshVisibility(); refreshUi(); if (!S.running) renderList();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => FF.saveSettings({ current: S.settings, presets: S.presets }), 300);
  updatePreview(); updateFooter();
}
function fillPresets() {
  const sel = $('#preset'); sel.textContent = '';
  sel.append(new Option('Custom settings', ''));
  const g1 = el('optgroup'); g1.label = 'Built in';
  BUILTIN.forEach((p, i) => g1.append(new Option(p.name, 'b' + i)));
  sel.append(g1);
  if (S.presets.length) {
    const g2 = el('optgroup'); g2.label = 'Mine';
    S.presets.forEach((p, i) => g2.append(new Option(p.name, 'u' + i)));
    sel.append(g2);
  }
}
function applyPreset(id) {
  if (!id) return;
  const p = id[0] === 'b' ? BUILTIN[+id.slice(1)] : S.presets[+id.slice(1)];
  if (!p) return;
  for (const k of ENCODE_KEYS) S.settings[k] = k in p.s ? p.s[k] : S.defaults[k];
  writeForm(); settingsChanged(true);
}

// ---------- hardware chips ----------
function renderChips() {
  const box = $('#chips'); box.textContent = '';
  const c = S.caps;
  if (!c.ready) { box.append(el('span', 'chip wait', 'Checking graphics hardware…')); return; }
  for (const [hw, name] of [['nvenc', 'NVIDIA'], ['qsv', 'Intel'], ['amf', 'AMD']]) {
    const ok = ['h264', 'hevc', 'av1'].filter((k) => c[hw] && c[hw][k]);
    if (!ok.length && hw === 'amf') continue;
    const chip = el('button', 'chip' + (ok.length ? ' on' : ''), name + (ok.length ? ': ' + ok.map((k) => CODEC[k]).join(' · ') : ': not available'));
    const why = ['h264', 'hevc', 'av1'].filter((k) => !ok.includes(k)).map((k) => (c.reasons || {})[hw + ':' + k] ? `${CODEC[k]}: ${c.reasons[hw + ':' + k]}` : '').filter(Boolean);
    chip.title = [(c.gpus || []).join(', '), ...why, 'Click to test again'].filter(Boolean).join('\n');
    box.append(chip);
  }
  const sw = c.enc ? [['libx264', 'x264'], ['libx265', 'x265'], [c.enc.includes('libsvtav1') ? 'libsvtav1' : 'libaom-av1', 'AV1']].filter((x) => c.enc.includes(x[0])).map((x) => x[1]) : [];
  if (S.ffUpgrade && !['done', 'error', 'deferred'].includes(S.ffUpgrade.stage)) {
    const u = S.ffUpgrade;
    const verb = u.mode === 'install' ? 'Downloading' : 'Updating';
    const lbl = u.stage === 'downloading'
      ? `${verb} ffmpeg${u.version ? ' ' + u.version : ''}…${u.pct != null ? ' ' + u.pct + '%' : ''}`
      : u.stage === 'verifying' ? `Verifying ffmpeg${u.version ? ' ' + u.version : ''}…`
      : u.stage === 'extracting' ? `Extracting ffmpeg${u.version ? ' ' + u.version : ''}…`
      : u.stage === 'testing' ? `Testing ffmpeg${u.version ? ' ' + u.version : ''}…`
      : u.stage === 'waiting' ? `ffmpeg${u.version ? ' ' + u.version : ''} ready, installs when the conversions finish`
      : `Installing ffmpeg${u.version ? ' ' + u.version : ''}…`;
    const chip = el('span', 'chip wait upd', lbl.trim());
    chip.title = 'Downloading and installing the latest ffmpeg release';
    chip.dataset.upd = 'busy';
    box.append(chip);
  } else if (S.ffChecked && !S.ffmpeg) {
    const u = el('button', 'chip wait upd', 'Download ffmpeg');
    u.title = 'ffmpeg is missing. Click to download and install the latest ffmpeg release automatically.';
    u.dataset.upd = 'upgrade';
    box.append(u);
  } else if (S.ffUpdate && S.ffUpdate.newer) {
    const u = el('button', 'chip wait upd', S.ffUpdate.switchToFull ? `Get full ffmpeg ${S.ffUpdate.latest}` : `Update to ffmpeg ${S.ffUpdate.latest}`);
    u.title = S.ffUpdate.switchToFull ? `You have the smaller "essentials" build. Click to download and install the full build of ffmpeg ${S.ffUpdate.latest} (about 260 MB), which has every encoder.` : `You have ${S.ffUpdate.current}. Click to download and install ffmpeg ${S.ffUpdate.latest} automatically.`;
    u.dataset.upd = 'upgrade';
    box.append(u);
  }
  box.append(el('button', 'chip on', 'CPU' + (sw.length ? ': ' + sw.join(' · ') : '')));
}

// ---------- queue list ----------
function targetText(st) {
  if (st.mode === 'remux') return 'Remux → ' + st.remuxContainer.toUpperCase();
  if (st.mode === 'audio') return 'Audio → ' + (st.audioFormat === 'copy' ? 'original' : st.audioFormat.toUpperCase());
  const SV = { veryhigh: 96, high: 94, medium: 91, small: 87 };
  const q = st.rateMode === 'vmaf' ? 'VMAF ' + st.targetVmaf : st.rateMode === 'quality' && st.scoreSearch && SV[st.quality] ? 'VMAF ' + SV[st.quality] : st.rateMode === 'size' ? st.targetMB + ' MB' : st.rateMode === 'bitrate' ? st.bitrateK + ' kbps' : { veryhigh: 'Very high', high: 'High', medium: 'Medium', small: 'Small', custom: 'Q ' + st.customQ }[st.quality];
  return [st.container.toUpperCase(), CODEC[st.container === 'webm' ? 'av1' : st.vcodec], st.resolution === 'source' ? null : st.resolution + 'p', q].filter(Boolean).join(' · ');
}
const HWN = { auto: 'Auto', nvenc: 'NVIDIA', qsv: 'Intel', amf: 'AMD', cpu: 'CPU' };
function encText(it) {
  if (it.label && ['running', 'done'].includes(it.state)) return /^(Measuring|Finding|Checking)/.test(it.label) ? (it.encLabel || '…') : (it.encLabel = it.label);
  return S.settings.mode === 'video' ? HWN[S.settings.hw] : '–';
}
function resText(it) {
  if (it.state !== 'done') return '';
  const src = it.probe.size; let t = fmtSize(it.outSize);
  if (it.kept) return /already efficient|cannot reach|already converted/.test(it.kept) ? 'Left as it is' : 'Original kept';
  if (src && it.doneMode !== 'audio') { const d = Math.round((it.outSize / src - 1) * 100); t += ` (${d > 0 ? '+' : ''}${d}%)`; }
  return t;
}
function statusText(it) {
  switch (it.state) {
    case 'ready': return it.probe ? (unusable(it) || 'Ready') : it.error;
    case 'queued': return 'Waiting…';
    case 'running': {
      const a = /^(Measuring|Finding|Checking)/.test(it.label || '') ? [it.label] : [];
      if (it.pct) a.push(it.pct.toFixed(it.pct < 10 ? 1 : 0) + '%'); else a.push('Starting…');
      if (it.fps) a.push(Math.round(it.fps) + ' fps');
      if (it.speed) a.push(it.speed.toFixed(it.speed < 10 ? 1 : 0) + '×');
      if (it.eta != null) a.push(fmtTime(it.eta) + ' left');
      return a.join('  ·  ');
    }
    case 'done': if (it.kept) return (/already efficient|cannot reach|already converted/.test(it.kept) ? 'Not converted: ' : 'Original kept: ') + it.kept;
      return 'Done in ' + fmtTime(it.seconds) + (it.auto ? `  ·  auto Q ${it.auto.q} (${it.auto.metric === 'vmaf' ? 'VMAF ' + it.auto.score.toFixed(1) : 'SSIM ' + it.auto.score.toFixed(3)} on samples)` : '') + (it.quality ? '  ·  ' + (it.quality.vmaf != null ? 'VMAF ' + it.quality.vmaf.toFixed(1) : 'SSIM ' + it.quality.ssim.toFixed(3)) : '') + (it.placeNote ? '  ·  ' + it.placeNote : '') + (it.fellBack && it.fellBack.length ? `  ·  ${it.fellBack.length} faster path${it.fellBack.length > 1 ? 's' : ''} failed first (see log)` : '');
    case 'cancelled': return 'Cancelled';
    case 'error': return unusable(it) || it.msg || 'Failed';
  }
  return '';
}
function renderList() {
  const list = $('#list'); list.textContent = '';
  $('#empty').style.display = S.items.length ? 'none' : '';
  const tgt = targetText(S.settings);
  for (const it of S.items) {
    const row = el('div', rowClass(it)); const na = row.classList.contains('na');
    row.dataset.id = it.id;
    const nm = el('div', 'namecell'); const name = el('div', 'name', it.name); name.title = it.path; nm.append(name);
    if (it.probe) nm.append(el('div', 'info', describe(it.probe)));
    const src = el('div', 'src', it.probe ? describe(it.probe) : ''); src.title = src.textContent;
    const pc = el('div', 'pcell'); const pr = el('div', 'prog'); const bar = el('div'); bar.style.width = (it.state === 'done' ? 100 : it.pct || 0) + '%'; pr.append(bar);
    const msg = el('span', 'msg', statusText(it)); msg.title = it.state === 'error' && it.detail ? msg.textContent + '\n\n' + it.detail : msg.textContent; pc.append(pr, msg);
    const act = el('div', 'act');
    if (it.state === 'done') { const b = el('button', 'ib', 'Show'); b.dataset.act = 'reveal'; b.title = 'Show the result in its folder'; act.append(b); }
    if (it.probe && it.probe.video && S.settings.mode === 'video') { const p = el('button', 'ib ghost', 'Preview'); p.dataset.act = 'compare'; p.title = 'Encode a few seconds with the current settings and compare the picture with the original'; act.append(p); }
    if (it.probe) { const t = el('button', 'ib ghost', it.trim.start || it.trim.end ? 'Trim ✓' : 'Trim'); t.dataset.act = 'trim'; t.title = 'Cut a part out of this file'; act.append(t); }
    const x = el('button', 'ib ghost', '✕'); x.dataset.act = 'remove'; x.title = 'Remove from the list'; x.setAttribute('aria-label', 'Remove'); act.append(x);
    row.append(nm, src, el('div', 'tgt', !it.probe ? '' : na ? '–' : (it.state === 'done' && it.doneTarget) || tgt), el('div', 'enc', !it.probe ? '' : na ? '–' : encText(it)), pc, el('div', 'res', it.probe ? resText(it) : ''), act);
    if (it.probe) {
      const tr = el('div', 'trim');
      const a = el('input'); a.type = 'text'; a.placeholder = '0:00'; a.value = it.trim.start; a.dataset.trim = 'start'; a.setAttribute('aria-label', 'Keep from');
      const b = el('input'); b.type = 'text'; b.placeholder = fmtTime(it.probe.duration); b.value = it.trim.end; b.dataset.trim = 'end'; b.setAttribute('aria-label', 'Keep to');
      tr.append('Keep from', a, 'to', b, el('span', null, '(m:ss or h:mm:ss; empty = start / end of file)'));
      row.append(tr);
    }
    list.append(row);
  }
  updateFooter();
}
function updateRow(it) {
  const row = $(`.item[data-id="${it.id}"]`);
  if (!row) return;
  row.className = rowClass(it);
  const msg = $('.msg', row);
  msg.textContent = statusText(it);
  msg.title = it.state === 'error' && it.detail ? msg.textContent + '\n\n' + it.detail : msg.textContent;
  $('.enc', row).textContent = !it.probe ? '' : row.classList.contains('na') ? '–' : encText(it);
  $('.res', row).textContent = it.probe ? resText(it) : '';
  $('.prog > div', row).style.width = (it.state === 'done' ? 100 : it.pct || 0) + '%';
  const act = $('.act', row), hasReveal = !!$('[data-act="reveal"]', act);
  if (it.state === 'done' && !hasReveal) {
    const b = el('button', 'ib', 'Show'); b.dataset.act = 'reveal'; b.title = 'Show the result in its folder';
    act.prepend(b);
  } else if (it.state !== 'done' && hasReveal) {
    $('[data-act="reveal"]', act).remove();
  }
  const tb = $('[data-act="trim"]', act);
  if (tb) tb.textContent = it.trim.start || it.trim.end ? 'Trim ✓' : 'Trim';
}

// ---------- Basic / Advanced ----------
const TILES = [0, 1, 6, 8]; // indexes into BUILTIN
function refreshUi() {
  if (S.settings.outMode !== 'replace') S.prevOutMode = S.settings.outMode;
  const ui = S.settings.ui === 'adv' ? 'adv' : 'basic', st = S.settings;
  document.body.classList.toggle('adv', ui === 'adv'); document.body.classList.toggle('basic', ui === 'basic');
  for (const b of $$('#uiMode button')) b.classList.toggle('on', b.dataset.ui === ui);
  const active = st.mode === 'remux' ? 2 : st.mode === 'audio' ? 3 : st.container === 'mp4' && st.vcodec === 'hevc' ? 0 : st.container === 'mp4' && st.vcodec === 'h264' ? 1 : -1;
  $$('#tiles button').forEach((b, i) => b.classList.toggle('on', i === active));
  for (const l of $$('#basicRow label')) l.style.display = l.dataset.b === st.mode ? '' : 'none';
  for (const e of $$('[data-bk]')) {
    const k = e.dataset.bk;
    if (k === 'quality' && st.mode === 'video' && st.rateMode !== 'quality') { e.selectedIndex = -1; continue; }
    e.value = String(st[k]);
    if (e.value !== String(st[k])) e.selectedIndex = -1;
  }
  $('#basicNow').textContent = 'Will make: ' + targetText(st) + (st.mode === 'video' ? ' · encoder ' + HWN[st.hw] : '') + (st.outMode === 'replace' && st.mode !== 'audio' ? ' · OVERWRITES ORIGINALS' + (st.sameFormat && st.mode === 'video' ? ' (each keeps its own format)' : '') : '');
  for (const e of $$('[data-bc]')) e.checked = !!st[e.dataset.bc];
  $('#basicReplace').checked = st.outMode === 'replace'; $('#basicReplaceL').style.display = st.mode === 'audio' ? 'none' : '';
  for (const b of $$('.bq')) b.style.display = st.mode === 'video' ? '' : 'none';
}

function upgradeProgressText(u) {
  if (!u) return '';
  const v = u.version ? ' ' + u.version : '';
  if (u.stage === 'downloading') {
    const sz = u.totalMB ? ` (${u.receivedMB} / ${u.totalMB} MB)` : u.receivedMB ? ` (${u.receivedMB} MB)` : '';
    return `Downloading ffmpeg${v}…${u.pct != null ? ' ' + u.pct + '%' : ''}${sz}`;
  }
  if (u.stage === 'verifying') return `Verifying SHA-256 for ffmpeg${v}…`;
  if (u.stage === 'extracting') return `Extracting ffmpeg${v}…`;
  if (u.stage === 'testing') return `Testing ffmpeg${v}…`;
  if (u.stage === 'installing') return `Installing ffmpeg${v}…`;
  if (u.stage === 'waiting') return `ffmpeg${v} is ready and installs when the conversions finish`;
  if (u.stage === 'done') return `Updated to ffmpeg${v}`;
  if (u.stage === 'error') return `ffmpeg download failed: ${u.error || 'unknown error'}`;
  return '';
}

function updateFooter() {
  const ok = S.items.filter((i) => i.probe);
  const p = pending();
  const upgBusy = !!(S.ffUpgrade && !['done', 'error', 'deferred'].includes(S.ffUpgrade.stage));
  const ffMissing = !!(S.ffChecked && !S.ffmpeg);
  const go = $('#go');
  go.textContent = S.running ? 'Cancel' : p.length ? `Start (${p.length})` : 'Start';
  go.classList.toggle('stop', S.running);
  go.disabled = !S.running && (!p.length || ffMissing);
  $('#clearAll').disabled = $('#clearDone').disabled = S.running;
  $('#undoBtn').hidden = !S.undoCount || S.running;
  if ($('#ffUpgrade')) $('#ffUpgrade').disabled = S.running || upgBusy;
  let total = 0;
  if (S.batch) {
    const ids = S.batch.ids; let sum = 0;
    for (const id of ids) { const it = S.items.find((i) => i.id === id); sum += !it ? 100 : ['done', 'error', 'cancelled'].includes(it.state) ? 100 : it.pct || 0; }
    total = ids.length ? sum / ids.length : 0;
  }
  $('#totalBar').style.width = total + '%';
  if (!S.running) {
    const done = ok.filter((i) => i.state === 'done' && i.doneMode !== 'audio');
    const inB = done.reduce((a, i) => a + i.probe.size, 0), outB = done.reduce((a, i) => a + i.outSize, 0);
    const allDone = ok.filter((i) => i.state === 'done').length;
    $('#summary').textContent = upgBusy ? upgradeProgressText(S.ffUpgrade)
      : ffMissing ? (S.ffUpgrade && S.ffUpgrade.stage === 'error' ? `ffmpeg download failed (${S.ffUpgrade.error}) — click "Download ffmpeg" to retry` : 'ffmpeg is missing — click "Download ffmpeg" to install it')
      : !S.items.length ? (S.notice || S.ffmpeg || 'Getting ffmpeg ready…')
      : allDone && !p.length && inB ? `${allDone} done  ·  ${fmtSize(inB)} → ${fmtSize(outB)} (${Math.round((outB / inB - 1) * 100)}%)`
      : `${ok.length} file${ok.length === 1 ? '' : 's'}  ·  ${fmtSize(ok.reduce((a, i) => a + i.probe.size, 0))}` + (allDone ? `  ·  ${allDone} done` : '');
  } else {
    const left = S.batch.ids.filter((id) => { const it = S.items.find((i) => i.id === id); return it && ['queued', 'running'].includes(it.state); }).length;
    $('#summary').textContent = `Converting — ${left} left`;
  }
}

// ---------- preview ----------
let prevTimer = null;
function updatePreview() {
  clearTimeout(prevTimer);
  prevTimer = setTimeout(async () => {
    const it = S.items.find((i) => i.id === S.selected && i.probe) || pending()[0] || S.items.find((i) => i.probe);
    const notes = $('#notes'); notes.textContent = '';
    if (!it) { $('#cmd').textContent = 'Add a file to see the exact ffmpeg command.'; return; }
    const r = await FF.preview({ path: it.path, probe: it.probe, trim: it.trim }, S.settings);
    if (r.error) { $('#cmd').textContent = r.error; notes.append(el('div', null, r.error)); return; }
    S.cmd = r.attempts[0].cmd;
    $('#cmd').textContent = r.attempts.map((a, i) => (r.attempts.length > 1 ? `# ${i ? 'if that fails' : 'first try'}: ${a.label}\n` : '') + a.cmd).join('\n\n');
    for (const n of r.notes) notes.append(el('div', null, n));
    notes.append(el('div', 'path', `${it.name} → ${r.out}`));
  }, 120);
}

// ---------- before / after preview ----------
const C = { open: false, item: null, res: null, frame: 0, split: 50, zoom: 'fit', seq: 0, busy: false };
function cmpLayout() {
  const r = C.res; if (!r) return;
  const st = $('#cmpScroll'), k = C.zoom === 'fit' ? Math.min(1, (st.clientWidth - 2) / r.w, (st.clientHeight - 2) / r.h) : 1;
  for (const i of [$('#cmpA'), $('#cmpB')]) { i.style.width = Math.round(r.w * k) + 'px'; i.style.height = Math.round(r.h * k) + 'px'; }
}
function cmpSplit(pct) {
  C.split = Math.max(0, Math.min(100, pct));
  $('#cmpB').style.clipPath = `inset(0 0 0 ${C.split}%)`;
  $('#cmpBar').style.left = C.split + '%';
  $('#cmpBar').setAttribute('aria-valuenow', String(Math.round(C.split)));
}
function cmpPosText() {
  const it = C.item; if (!it) return;
  const d = it.probe.duration || 0;
  $('.cmpPosL').firstChild.textContent = 'Where in the file' + (d ? ': about ' + fmtTime(d * (+$('#cmpPos').value / 100)) : '');
}
function cmpShow() {
  const r = C.res, has = !!r;
  $('#cmpView').style.display = has ? '' : 'none'; $('#cmp').classList.toggle('empty', !has);
  $('#cmpPlay').disabled = !has; $('#cmpRedo').disabled = C.busy;
  const fb = $('#cmpFrame'); fb.textContent = '';
  if (!has) { $('#cmpStats').textContent = ''; return; }
  $('#cmpMsg').textContent = '';
  r.frames.forEach((_f, i) => { const b = el('button', i === C.frame ? 'on' : '', 'Picture ' + (i + 1)); b.dataset.f = i; fb.append(b); });
  $('#cmpA').src = r.frames[C.frame].src; $('#cmpB').src = r.frames[C.frame].out;
  for (const b of $$('#cmpZoom button')) b.classList.toggle('on', b.dataset.z === C.zoom);
  const trimmed = !!(C.item.trim.start || C.item.trim.end);
  const pct = r.srcBytes && !trimmed ? Math.round((r.est / r.srcBytes - 1) * 100) : null;
  const a = [`${Math.round(r.len)} s sample from ${fmtTime(r.start)}`, r.label, `whole file about ${fmtSize(r.est)}` + (pct != null ? ` (${pct > 0 ? '+' : ''}${pct}% vs ${fmtSize(r.srcBytes)})` : '')];
  if (r.score) a.push(r.score.vmaf != null ? 'VMAF ' + r.score.vmaf.toFixed(1) + ' on this sample' : 'SSIM ' + r.score.ssim.toFixed(3) + ' on this sample');
  $('#cmpStats').textContent = a.join('  ·  ') + (r.notes.length ? '\n' + r.notes.join(' ') : '');
  cmpLayout(); cmpSplit(C.split);
}
async function openCompare(it) {
  readForm();
  if (C.item !== it) { $('#cmpPos').value = 50; C.split = 50; C.zoom = 'fit'; }
  C.item = it; C.open = true; C.res = null; C.busy = true; const seq = ++C.seq;
  if ($('#cmp').hidden) C.returnFocus = document.activeElement;
  $('#cmp').hidden = false; $('#cmpTitle').textContent = it.name; cmpPosText(); $('#cmpClose').focus();
  $('#cmpMsg').textContent = 'Encoding a short sample with the current settings…';
  cmpShow();
  const r = await FF.compare({ path: it.path, probe: it.probe, trim: it.trim }, S.settings, { pos: +$('#cmpPos').value / 100 });
  if (seq !== C.seq || !C.open) return;
  C.busy = false;
  if (r.cancelled) { $('#cmpMsg').textContent = 'Preview stopped: conversions started.'; return cmpShow(); }
  if (r.error) { $('#cmpMsg').textContent = r.error; return cmpShow(); }
  C.res = r; C.frame = Math.min(1, r.frames.length - 1);
  cmpShow();
}
function closeCompare() {
  if (!C.open) return;
  C.open = false; C.seq++; C.res = null; C.busy = false;
  $('#cmp').hidden = true; $('#cmpA').removeAttribute('src'); $('#cmpB').removeAttribute('src');
  FF.compareClose();
  if (C.returnFocus && C.returnFocus.isConnected) C.returnFocus.focus(); C.returnFocus = null;
}
function wireCompare() {
  $('#cmpClose').onclick = closeCompare;
  $('#cmpPlay').onclick = () => FF.comparePlay();
  $('#cmpRedo').onclick = () => { if (C.item) openCompare(C.item); };
  $('#cmpPos').oninput = cmpPosText;
  $('#cmpFrame').onclick = (e) => { const f = e.target.dataset.f; if (f != null && C.res) { C.frame = +f; cmpShow(); } };
  $('#cmpZoom').onclick = (e) => { const z = e.target.dataset.z; if (!z || z === C.zoom) return; C.zoom = z; cmpShow(); const sc = $('#cmpScroll'); sc.scrollLeft = (sc.scrollWidth - sc.clientWidth) / 2; sc.scrollTop = (sc.scrollHeight - sc.clientHeight) / 2; };
  // move the mouse to slide between original and result; hold the button and drag to move around at 100%
  $('#cmpView').addEventListener('mousemove', (e) => {
    if (e.buttons & 1) { $('#cmp').classList.add('pan'); $('#cmpScroll').scrollBy(-e.movementX, -e.movementY); return; }
    const b = $('#cmpA').getBoundingClientRect(); if (b.width) cmpSplit(((e.clientX - b.left) / b.width) * 100);
  });
  $('#cmpView').addEventListener('mousedown', (e) => e.preventDefault());
  window.addEventListener('mouseup', () => $('#cmp').classList.remove('pan'));
  window.addEventListener('resize', () => { if (C.open) cmpLayout(); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && C.open) closeCompare(); });
  // the divider also moves with the keyboard: arrows 5 %, Shift+arrows 1 %, Home/End to the edges
  $('#cmpBar').addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 1 : 5, k = e.key;
    const to = k === 'ArrowLeft' || k === 'ArrowDown' ? C.split - step : k === 'ArrowRight' || k === 'ArrowUp' ? C.split + step : k === 'Home' ? 0 : k === 'End' ? 100 : null;
    if (to != null) { e.preventDefault(); cmpSplit(to); }
  });
  $('#cmp').addEventListener('mousedown', (e) => { if (e.target.id === 'cmp') closeCompare(); });
}

// ---------- actions ----------
function addItems(items, fromWatch) {
  S.notice = '';
  const byPath = new Map(S.items.map((i, idx) => [i.path.toLowerCase(), idx]));
  for (const it of items) {
    const key = it.path.toLowerCase();
    const fresh = Object.assign(it, { state: 'ready', trim: { start: '', end: '' }, pct: 0 });
    if (byPath.has(key)) {
      const idx = byPath.get(key);
      if (fromWatch && ['done', 'error', 'cancelled'].includes(S.items[idx].state)) S.items[idx] = fresh;
      continue;
    }
    byPath.set(key, S.items.length);
    S.items.push(fresh);
  }
  renderList(); updatePreview();
}
async function start(auto) {
  if (S.running) { if (auto !== true) FF.cancel(); return; }
  readForm();
  // an automatic start (watch folder) only takes files the watch folder added and that are waiting for the first time:
  // never files added by hand, and never ones that failed or were cancelled
  const p = auto === true ? pending().filter((i) => S.watchIds.has(i.id) && i.state === 'ready') : pending();
  if (!p.length) return;
  if (S.settings.outMode === 'custom' && !S.settings.outDir) { const d = await FF.pickOutDir(); if (!d) return; S.settings.outDir = d; writeForm(); settingsChanged(true); }
  S.running = true; S.batch = { ids: p.map((i) => i.id), mode: S.settings.mode, outMode: S.settings.outMode };
  for (const it of p) { it.state = 'queued'; it.pct = 0; it.msg = ''; it.detail = ''; it.label = ''; it.encLabel = ''; it.kept = null; it.quality = null; it.auto = null; it.secondPass = false; it.placeNote = null; it.doneTarget = targetText(S.settings); }
  renderList();
  const ok = await FF.start(p.map((i) => ({ id: i.id, path: i.path, probe: i.probe, trim: i.trim, mtime: i.mtime })), S.settings, auto === true);
  if (!ok) { S.running = false; S.batch = null; for (const it of p) it.state = 'ready'; renderList(); }
}

// ---------- about ----------
async function openAbout() {
  const a = await FF.about();
  $('#aboutVer').textContent = 'Version ' + a.version;
  $('#aboutFf').textContent = a.ffmpeg ? a.ffmpeg : 'not found';
  $('#aboutFf').title = a.ffmpegPath || '';
  $('#aboutData').textContent = a.data + (a.portable ? '  (portable: everything FrameForge keeps is here)' : '  (the folder next to FrameForge.exe cannot be written, so Windows’ settings folder is used)');
  $('#aboutCopy').textContent = '© ' + Math.max(2026, a.year) + ' Ilker Yenice';
  aboutReturn = document.activeElement; $('#about').hidden = false; $('#aboutClose').focus();
}
let aboutReturn = null;
const closeAbout = () => { $('#about').hidden = true; if (aboutReturn && aboutReturn.isConnected) aboutReturn.focus(); aboutReturn = null; };
// keep Tab inside an open dialog (preview or About), as in a normal Windows dialog
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  const box = !$('#about').hidden ? $('#about') : !$('#cmp').hidden ? $('#cmp') : null; if (!box) return;
  const f = [...box.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled && x.offsetParent);
  if (!f.length) return;
  const i = f.indexOf(document.activeElement);
  if (e.shiftKey ? i <= 0 : i === f.length - 1 || i < 0) { e.preventDefault(); (e.shiftKey ? f[f.length - 1] : f[0]).focus(); }
});
function wireAbout() {
  $('#brand').onclick = openAbout;
  $('#aboutClose').onclick = closeAbout;
  $('#aboutDataBtn').onclick = () => FF.openData();
  $('#aboutFfBtn').onclick = () => FF.openFfDir();
  $('#about').addEventListener('click', (e) => { if (e.target.dataset.url) FF.openUrl(e.target.dataset.url); });
  $('#about').addEventListener('mousedown', (e) => { if (e.target.id === 'about') closeAbout(); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#about').hidden) closeAbout(); });
}

function wire() {
  wireCompare(); wireAbout();
  $('#addFiles').onclick = async () => addItems(await FF.pickFiles());
  $('#addFolder').onclick = async () => addItems(await FF.pickFolder());
  $('#clearDone').onclick = () => { S.items = S.items.filter((i) => i.state !== 'done' && i.probe); if (!S.items.length) S.batch = null; renderList(); updatePreview(); };
  $('#clearAll').onclick = () => { S.items = []; S.batch = null; renderList(); updatePreview(); };
  $('#go').onclick = start;
  $('#chips').onclick = async (e) => {
    if (e.target.dataset.upd === 'busy') return;
    if (e.target.dataset.upd === 'upgrade') {
      const r = await FF.ffUpgrade();
      if (r && r.error) $('#ffInfo').textContent = 'Upgrade failed: ' + r.error;
      return;
    }
    if (S.running) { $('#summary').textContent = 'Test the graphics hardware again once the conversions have finished.'; return; }
    const prev = S.caps; S.caps = { ready: false }; renderChips(); const r = await FF.detect(); S.caps = r && r.busy ? prev : r; renderChips(); updatePreview(); };
  $('#pickOut').onclick = async () => { const d = await FF.pickOutDir(); if (d) { S.settings.outDir = d; writeForm(); settingsChanged(true); } };
  $('#copyCmd').onclick = () => { if (S.cmd) navigator.clipboard.writeText(S.cmd); };
  $('#openLog').onclick = () => FF.openLog();
  $('#openFf').onclick = () => FF.openFfDir();
  $('#ffCheck').onclick = async () => {
    $('#ffInfo').textContent = 'Checking…';
    const r = await FF.ffCheck(); S.ffUpdate = r; renderChips();
    $('#ffInfo').textContent = r.error || r.note || (r.newer ? `ffmpeg ${r.latest} is available (you have ${r.current}). Click Upgrade ffmpeg or the chip at the top to install it.` : `ffmpeg ${r.current} is the latest release.`);
  };
  $('#ffUpgrade').onclick = async () => {
    $('#ffInfo').textContent = 'Checking for newer ffmpeg…';
    const r = await FF.ffUpgrade();
    if (!r) return;
    if (r.upToDate) $('#ffInfo').textContent = `ffmpeg ${r.current} is already the latest release.`;
    else if (r.ok) $('#ffInfo').textContent = `Upgraded to ffmpeg ${r.version}  ·  ${r.path}`;
    else if (r.error) $('#ffInfo').textContent = 'Upgrade failed: ' + r.error;
  };
  const watchLabel = (d) => { $('#watchBtn').textContent = d ? 'Watching: ' + d.split(/[\\/]/).filter(Boolean).pop() + '  ✕' : 'Watch folder: off'; $('#watchBtn').classList.toggle('watching', !!d); $('#watchBtn').title = d ? d + '\nNew videos here are converted with the current settings. Click to stop.' : 'Convert every new video that appears in a folder, while FrameForge is open'; };
  $('#watchBtn').onclick = async () => { readForm(); const r = await FF.watch(!S.watchDir, S.settings); S.watchDir = r.dir; if (r.dir) { S.settings.watchDir = r.dir; settingsChanged(true); } watchLabel(r.dir); };
  FF.on('watch', (w) => { if (w.dir !== S.watchDir) S.watchIds.clear(); S.watchDir = w.dir; watchLabel(w.dir); if (w.error) $('#summary').textContent = w.error; });
  FF.on('watch-add', (items) => { for (const i of items) S.watchIds.add(i.id); addItems(items, true); start(true); });
  FF.on('ff-update', (u) => { S.ffUpdate = u; renderChips(); });
  FF.on('adding', (p) => { if (!p.end) $('#summary').textContent = `Reading files… ${p.done} of ${p.total}`; });
  FF.on('undo', (n) => { $('#undoBtn').hidden = !n || S.running; S.undoCount = n; });
  $('#undoBtn').onclick = async () => {
    $('#undoBtn').disabled = true;
    const r = await FF.undo(); $('#undoBtn').disabled = false;
    const restoredSet = Array.isArray(r.restoredPaths) ? new Set(r.restoredPaths) : null;
    S.items = S.items.filter((i) => !(i.state === 'done' && i.replaced && (!restoredSet || restoredSet.has(i.path.toLowerCase()))));
    renderList(); updatePreview();
    $('#summary').textContent = `Undo: ${r.restored} original${r.restored === 1 ? '' : 's'} put back` + (r.failed.length ? ` · ${r.failed.length} could not be restored: ${r.failed[0]}` : '');
    $('#summary').title = r.failed.join('\n');
  };
  $('#uiMode').onclick = (e) => { const u = e.target.dataset.ui; if (u) { S.settings.ui = u; settingsChanged(true); } };
  $('#tiles').onclick = (e) => { const b = e.target.closest('button'); if (b) { $('#preset').value = 'b' + TILES[+b.dataset.tile]; applyPreset('b' + TILES[+b.dataset.tile]); } };
  $('#basicRow').addEventListener('change', (e) => {
    if (e.target.id === 'basicReplace') { S.settings.outMode = e.target.checked ? 'replace' : (S.prevOutMode || 'subfolder'); writeForm(); settingsChanged(true); return; } if (e.target.dataset.bc) { S.settings[e.target.dataset.bc] = e.target.checked; writeForm(); settingsChanged(true); return; } const k = e.target.dataset.bk; if (k) { S.settings[k] = e.target.value; if (k === 'quality') S.settings.rateMode = 'quality'; writeForm(); settingsChanged(); } });
  $('#preset').onchange = (e) => applyPreset(e.target.value);
  $('#savePreset').onclick = () => {
    readForm();
    const s = {}; for (const k of ENCODE_KEYS) s[k] = S.settings[k];
    const vc = S.settings.container === 'webm' ? 'av1' : S.settings.vcodec;
    const rate = S.settings.rateMode === 'vmaf' ? 'VMAF ' + S.settings.targetVmaf
      : S.settings.rateMode === 'size' ? S.settings.targetMB + ' MB'
      : S.settings.rateMode === 'bitrate' ? S.settings.bitrateK + ' kbps'
      : S.settings.quality === 'custom' ? 'Q ' + S.settings.customQ : S.settings.quality;
    const label = S.settings.mode === 'video' ? `${S.settings.container.toUpperCase()} ${CODEC[vc]} ${S.settings.resolution === 'source' ? '' : S.settings.resolution + 'p '}${rate}`
      : S.settings.mode === 'remux' ? 'Remux to ' + S.settings.remuxContainer.toUpperCase() : 'Audio ' + S.settings.audioFormat.toUpperCase();
    const base = 'My ' + label.replace(/\s+/g, ' ').trim();
    let name = base, n = 2;
    while (S.presets.some((p) => p.name === name)) name = base + ' ' + n++;
    S.presets.push({ name, s });
    fillPresets(); $('#preset').value = 'u' + (S.presets.length - 1);
    FF.saveSettings({ current: S.settings, presets: S.presets });
  };
  $('#delPreset').onclick = () => {
    const id = $('#preset').value; if (!id || id[0] !== 'u') return;
    S.presets.splice(+id.slice(1), 1); fillPresets(); FF.saveSettings({ current: S.settings, presets: S.presets });
  };
  $('#tabs').onclick = (e) => { const m = e.target.dataset.mode; if (m) { S.settings.mode = m; settingsChanged(); } };
  $('#panel').addEventListener('input', (e) => { if (e.target.dataset.k) { readForm(); settingsChanged(); } });
  $('#panel').addEventListener('change', (e) => { if (e.target.dataset.k) { readForm(); settingsChanged(); } });

  $('#list').addEventListener('click', (e) => {
    const row = e.target.closest('.item'); if (!row) return;
    const it = S.items.find((i) => i.id === +row.dataset.id); if (!it) return;
    const act = e.target.dataset.act;
    if (act === 'remove') { if (['queued', 'running'].includes(it.state)) return; S.items = S.items.filter((i) => i !== it); renderList(); updatePreview(); return; }
    if (act === 'reveal') return FF.reveal(it.outPath);
    if (act === 'compare') { S.selected = it.id; $$('.item').forEach((r) => r.classList.toggle('sel', +r.dataset.id === it.id)); updatePreview(); return openCompare(it); }
    if (act === 'trim') { it.trimOpen = !it.trimOpen; S.selected = it.id; renderList(); updatePreview(); return; }
    if (e.target.tagName === 'INPUT') return;
    if (S.selected !== it.id) { S.selected = it.id; $$('.item').forEach((r) => r.classList.toggle('sel', +r.dataset.id === it.id)); updatePreview(); }
  });
  $('#list').addEventListener('input', (e) => {
    const k = e.target.dataset.trim; if (!k) return;
    const it = S.items.find((i) => i.id === +e.target.closest('.item').dataset.id);
    if (it) { it.trim[k] = e.target.value.trim(); if (it.state === 'done') it.state = 'ready'; updateRow(it); updatePreview(); updateFooter(); }
  });

  let depth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; document.body.classList.add('drag'); });
  window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; document.body.classList.remove('drag'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault(); depth = 0; document.body.classList.remove('drag');
    const paths = [...e.dataTransfer.files].map((f) => FF.pathOf(f)).filter(Boolean);
    if (paths.length) addItems(await FF.addPaths(paths));
  });

  FF.on('caps', (c) => { S.caps = c; renderChips(); updatePreview(); });
  FF.on('job', (u) => {
    const it = S.items.find((i) => i.id === u.id); if (!it) return;
    Object.assign(it, u);
    if (u.state === 'done') { it.doneMode = S.batch && S.batch.mode; it.replaced = !!(S.batch && S.batch.outMode === 'replace' && S.batch.mode !== 'audio' && !u.kept); if (u.kept) it.outPath = it.path; }
    if (u.state !== 'running') { it.eta = null; it.fps = 0; it.speed = 0; }
    updateRow(it); updateFooter();
  });
  FF.on('queue-done', (q) => { if (q && q.failed) for (const it of S.items) if (['queued', 'running'].includes(it.state)) { it.state = 'error'; it.msg = 'FrameForge could not run this conversion (details in the log).'; }
    S.running = false; renderList(); updatePreview(); $('#undoBtn').hidden = !S.undoCount; if (S.watchDir && pending().some((i) => i.state === 'ready' && S.watchIds.has(i.id))) start(true); });
}

function applyFfUpgrade(u) {
  S.ffUpgrade = u;
  if (!S.settings) return;
  renderChips(); updateFooter();
  if (u.stage === 'done') $('#ffInfo').textContent = `Updated to ffmpeg ${u.version}  ·  ${u.path || S.ffmpegPath || ''}`;
  else if (u.stage === 'error') $('#ffInfo').textContent = `ffmpeg download failed: ${u.error || 'unknown error'}`;
  else { const txt = upgradeProgressText(u); if (txt) $('#ffInfo').textContent = txt; }
}
function applyFfVersion(v) {
  if (v.path) S.ffmpegPath = v.path;
  S.ffmpeg = v.ok ? v.line : null;
  S.ffChecked = true;
  if (!S.settings) return;
  $('#ffInfo').textContent = (v.ok ? v.line : 'ffmpeg not installed') + '  ·  ' + S.ffmpegPath;
  renderChips(); updateFooter();  if (v.ok) readWaiting();
}
// files added while ffmpeg was being installed: read them now, in place
async function readWaiting() {
  const wait = S.items.filter((i) => i.waitFf);
  if (!wait.length) return;
  const fresh = await FF.addPaths(wait.map((i) => i.path));
  if (fresh.some((f) => f.waitFf)) return; // still missing (a later ff-version will try again)
  const byPath = new Map(fresh.map((f) => [f.path.toLowerCase(), f]));
  S.items = S.items.map((i) => {
    const f = i.waitFf && byPath.get(i.path.toLowerCase());
    if (!f) return i;
    if (S.watchIds.has(i.id)) { S.watchIds.delete(i.id); S.watchIds.add(f.id); }
    return Object.assign(f, { state: 'ready', trim: { start: '', end: '' }, pct: 0 });
  });
  renderList(); updatePreview(); updateFooter();
}
function fatal(e) { const m = 'FrameForge could not start: ' + (e && e.message ? e.message : e); const s = document.querySelector('#summary'); if (s) { s.textContent = m; s.style.color = '#ff6b6b'; s.style.whiteSpace = 'normal'; } }
window.addEventListener('error', (e) => fatal(e.error || e.message));
window.addEventListener('unhandledrejection', (e) => fatal(e.reason));
(async function boot() {
  $('#summary').textContent = 'Starting…';
  FF.on('ff-version', applyFfVersion);
  FF.on('ff-upgrade', applyFfUpgrade);
  const init = await FF.init();
  S.settings = init.settings.current; S.presets = init.settings.presets; S.caps = init.caps; S.defaults = init.defaults;
  if (!S.ffChecked) { S.ffmpeg = init.ffmpeg; S.ffChecked = !!init.ffChecked; }
  if (!S.ffmpegPath) S.ffmpegPath = init.ffmpegPath;
  if (!S.ffUpgrade && init.ffUpgrade) S.ffUpgrade = init.ffUpgrade;
  S.undoCount = init.undo; $('#undoBtn').hidden = !init.undo;
  const upgTxt = S.ffUpgrade && !['done', 'deferred'].includes(S.ffUpgrade.stage) ? upgradeProgressText(S.ffUpgrade) : '';
  $('#ffInfo').textContent = upgTxt || ((S.ffmpeg || (S.ffChecked ? 'ffmpeg not installed' : 'Reading ffmpeg version…')) + '  ·  ' + S.ffmpegPath);
  fillPresets(); writeForm(); refreshUi(); renderChips(); wire(); renderList(); updatePreview();
  const rec = init.recovered || { done: [], open: [] };
  const notes = [];
  if (rec.done.length) notes.push(`Finished ${rec.done.length} overwrite${rec.done.length === 1 ? '' : 's'} cut off when FrameForge last closed (${rec.done.join(', ')}). Undo can still put the original${rec.done.length === 1 ? '' : 's'} back.`);
  if ((rec.gone || []).length) notes.push(`Stopped trying to finish an earlier overwrite of ${rec.gone.join(', ')}: FrameForge could not find the original or the result any more. If the original is still in the Recycle Bin, restore it from there (details in the log).`);
  if (rec.open.length) notes.push(`Could not finish yet: ${rec.open.join(', ')}. Nothing was deleted; FrameForge tries again next start (details in the log).`);
  if (notes.length) $('#summary').textContent = S.notice = notes.join(' ');
  window.__ready = true;
})();

// used by the built-in self test
window.__test = { S, C, openAbout, closeAbout, compare: (i, pos) => { if (pos != null) { C.item = S.items[i]; $('#cmpPos').value = pos; } return openCompare(S.items[i]); }, cmpSplit, closeCompare, showFfUpdate: (u) => { S.ffUpdate = u; renderChips(); }, addPaths: async (p) => addItems(await FF.addPaths(p)), start, set: (o) => { Object.assign(S.settings, o); writeForm(); settingsChanged(); } };
