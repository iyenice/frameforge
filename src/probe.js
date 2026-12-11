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
      const hdrSide = (st.side_data_list || []).some((sd) => /DOVI|Dolby Vision|Mastering display|Content light/i.test(sd.side_data_type || ''));
      p.video = { index: st.index, codec: st.codec_name || '?', width: w, height: h, dispW: swap ? h : w, dispH: swap ? w : h, rotation: rot,
        fps: fraction(st.avg_frame_rate) || fraction(st.r_frame_rate), pixFmt: pix, bitDepth: depth,
        interlaced: ['tt', 'bb', 'tb', 'bt'].includes(st.field_order),
        hdr: ['smpte2084', 'arib-std-b67'].includes(st.color_transfer) || hdrSide,
        bitrate: parseInt(st.bit_rate, 10) || tagBitrate(tags) };
      if (!p.duration) p.duration = parseFloat(st.duration) || tagDuration(tags);
    } else if (st.codec_type === 'audio') {
      p.audio.push({ aIndex: ai++, codec: st.codec_name || '?', channels: st.channels || 2,
        bitrate: parseInt(st.bit_rate, 10) || tagBitrate(tags),
        lang: tags.language || '', title: tags.title || '' });
      if (!p.duration) p.duration = parseFloat(st.duration) || tagDuration(tags);
    } else if (st.codec_type === 'subtitle') {
      p.subs.push({ sIndex: si++, codec: st.codec_name || '?', lang: tags.language || '' });
    }
  }
  if (!p.video && !p.audio.length) return { error: 'No video or audio found in this file' };
  return p;
}
module.exports = { parseProbe };
