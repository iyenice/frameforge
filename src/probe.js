'use strict';
// ffprobe JSON -> the compact description the builder and UI use.
function fraction(s) {
  if (!s) return 0;
  const parts = String(s).split('/');
  if (parts.length === 2) { const a = Number(parts[0]), b = Number(parts[1]); return b > 0 && isFinite(a / b) && a > 0 ? a / b : 0; }
  const n = Number(s);
  return isFinite(n) && n > 0 ? n : 0;
}
function tagDuration(tags) {
  const raw = tags && (tags.DURATION || tags['DURATION-eng'] || tags.duration);
  if (!raw) return 0;
  const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(String(raw).trim());
  return m ? (+m[1] * 3600 + +m[2] * 60 + +m[3]) : 0;
}
function tagBitrate(tags) {
  return parseInt(tags && (tags.BPS || tags['BPS-eng'] || tags.bps), 10) || 0;
}
// "34000/50000" -> 0.68
const fr = (x) => { const p = String(x == null ? '' : x).split('/'); const a = Number(p[0]), b = p.length > 1 ? Number(p[1]) : 1; return isFinite(a) && isFinite(b) && b ? a / b : NaN; };
// HDR10 static metadata (mastering display colour volume) as plain numbers, or null when incomplete.
function parseMaster(sd) {
  if (!sd) return null;
  const m = { rx: fr(sd.red_x), ry: fr(sd.red_y), gx: fr(sd.green_x), gy: fr(sd.green_y), bx: fr(sd.blue_x), by: fr(sd.blue_y),
    wx: fr(sd.white_point_x), wy: fr(sd.white_point_y), min: fr(sd.min_luminance), max: fr(sd.max_luminance) };
  return Object.values(m).every((x) => isFinite(x) && x >= 0) && m.max > 0 ? m : null;
}
// default/forced flags, start and length of a stream (used to check a result against its source)
const flags = (st) => { const d = st.disposition || {}, t = st.tags || {}; return { def: !!d.default, forced: !!d.forced, start: parseFloat(st.start_time) || 0, dur: parseFloat(st.duration) || tagDuration(t) }; };
function parseProbe(j) {
  const streams = j.streams || [], fmt = j.format || {};
  const p = { duration: parseFloat(fmt.duration) || 0, size: parseInt(fmt.size, 10) || 0, formatName: fmt.format_name || '', ffTag: Object.keys(fmt.tags || {}).some((k) => k.toLowerCase() === 'frameforge'),
    bitrate: parseInt(fmt.bit_rate, 10) || 0, video: null, audio: [], subs: [] };
  let ai = 0, si = 0;
  for (const st of streams) {
    const tags = st.tags || {};
    if (st.codec_type === 'video') {
      if ((st.disposition && st.disposition.attached_pic) || p.video) continue;
      let rot = 0;
      for (const sd of st.side_data_list || []) if (sd.rotation != null) rot = Number(sd.rotation) || 0;
      if (!rot && tags.rotate) rot = Number(tags.rotate) || 0;
      rot = ((Math.round(rot) % 360) + 360) % 360;
      const w = st.width || 0, h = st.height || 0, swap = rot === 90 || rot === 270;
      const pix = st.pix_fmt || '';
      const pm = /(?:p0?)(10|12|14|16)(?:le|be)?$/.exec(pix);
      const depth = parseInt(st.bits_per_raw_sample, 10) || (pm ? parseInt(pm[1], 10) : 8);
      const side = st.side_data_list || [];
      const hdrSide = side.some((sd) => /DOVI|Dolby Vision|Mastering display|Content light/i.test(sd.side_data_type || ''));
      const dv = side.find((sd) => /DOVI|Dolby Vision/i.test(sd.side_data_type || ''));
      const cl = side.find((sd) => /Content light/i.test(sd.side_data_type || ''));
      const known = (x) => (x && x !== 'unknown' && x !== 'unspecified' ? x : '');
      p.video = { index: st.index, codec: st.codec_name || '?', width: w, height: h, dispW: swap ? h : w, dispH: swap ? w : h, rotation: rot,
        fps: fraction(st.avg_frame_rate) || fraction(st.r_frame_rate), pixFmt: pix, bitDepth: depth,
        interlaced: ['tt', 'bb', 'tb', 'bt'].includes(st.field_order),
        // HDR by its transfer curve, or by Dolby Vision; leftover HDR10 metadata on a file tagged as SDR does not make it HDR
        hdr: ['smpte2084', 'arib-std-b67'].includes(st.color_transfer) || !!dv || (hdrSide && !known(st.color_transfer)),
        transfer: known(st.color_transfer), primaries: known(st.color_primaries), space: known(st.color_space),
        dovi: dv ? { profile: Number(dv.dv_profile) || 0, compat: Number(dv.dv_bl_signal_compatibility_id) || 0 } : null,
        master: parseMaster(side.find((sd) => /Mastering display/i.test(sd.side_data_type || ''))),
        cll: cl && Number(cl.max_content) > 0 ? { max: Number(cl.max_content), avg: Number(cl.max_average) || 0 } : null,
        bitrate: parseInt(st.bit_rate, 10) || tagBitrate(tags) };
      if (!p.duration) p.duration = parseFloat(st.duration) || tagDuration(tags);
    } else if (st.codec_type === 'audio') {
      p.audio.push({ aIndex: ai++, codec: st.codec_name || '?', channels: st.channels || 2,
        bitrate: parseInt(st.bit_rate, 10) || tagBitrate(tags),
        lang: tags.language || '', title: tags.title || '', ...flags(st) });
      if (!p.duration) p.duration = parseFloat(st.duration) || tagDuration(tags);
    } else if (st.codec_type === 'subtitle') {
      p.subs.push({ sIndex: si++, codec: st.codec_name || '?', lang: tags.language || '', ...flags(st) });
    }
  }
  if (!p.video && !p.audio.length) return { error: 'No video or audio found in this file' };
  return p;
}
// HDR10 files often carry their static metadata only inside the video stream; it shows up on the first frame.
const FRAME_SIDE_ARGS = ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#1', '-show_frames', '-show_entries', 'frame=side_data_list', '-print_format', 'json'];
const needsFrameSide = (p) => !!(p && p.video && p.video.transfer === 'smpte2084' && !p.video.master);
function applyFrameSide(p, j) {
  const side = ((j && j.frames && j.frames[0]) || {}).side_data_list || [];
  const m = parseMaster(side.find((sd) => /Mastering display/i.test(sd.side_data_type || '')));
  const cl = side.find((sd) => /Content light/i.test(sd.side_data_type || ''));
  if (m) p.video.master = m;
  if (!p.video.cll && cl && Number(cl.max_content) > 0) p.video.cll = { max: Number(cl.max_content), avg: Number(cl.max_average) || 0 };
  return p;
}
module.exports = { parseProbe, FRAME_SIDE_ARGS, needsFrameSide, applyFrameSide };
