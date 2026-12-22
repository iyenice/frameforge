'use strict';
// Automatic FFmpeg download, SHA-256 verification, staged extraction, self-test, and atomic swap with rollback.
// Zero external dependencies; pure helpers exported for unit testing.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

const DEFAULT_VER_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.ver';
const DEFAULT_ZIP_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';
const DEFAULT_SHA_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256';
const DEFAULT_GH_API = 'https://api.github.com/repos/GyanD/codexffmpeg/releases/latest';
const UA = 'FrameForge/1.0';

function parseVersion(line) {
  const m = /ffmpeg version n?(\d+(?:\.\d+)+)/.exec(String(line || ''));
  return m ? m[1] : null;
}

function newer(a, b) {
  if (!a || !b) return false;
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

function parseSha256(text) {
  const s = String(text || '').trim();
  const m = /^(?:sha256:)?([0-9a-fA-F]{64})(?:\s|$)/.exec(s);
  return m ? m[1].toLowerCase() : null;
}

function runExec(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs || 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), err }));
  });
}

async function defaultMoveFile(src, dst) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(src, dst); return; }
    catch (e) {
      if (e && e.code === 'EXDEV') { fs.copyFileSync(src, dst); fs.unlinkSync(src); return; }
      if (!e || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i >= 4) throw e;
      await new Promise((r) => setTimeout(r, 80 * (i + 1)));
    }
  }
}

function isWritableDir(dir) {
  if (!dir) return false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.ff-write-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function pickTargetDir({ envBin, exeFfDir, userFfDir } = {}) {
  for (const dir of [envBin, exeFfDir, userFfDir]) {
    if (dir && isWritableDir(dir)) return dir;
  }
  return null;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(filePath);
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

async function fetchWithTimeout(fetchFn, url, opts, timeoutMs) {
  const ctl = new AbortController();
  const extSignal = opts && opts.signal;
  const onExtAbort = () => ctl.abort();
  if (extSignal) {
    if (extSignal.aborted) ctl.abort();
    else extSignal.addEventListener('abort', onExtAbort, { once: true });
  }
  const to = setTimeout(() => ctl.abort(), timeoutMs || 15000);
  try {
    const headers = Object.assign({ 'User-Agent': UA }, (opts && opts.headers) || {});
    return await fetchFn(url, Object.assign({}, opts, { headers, signal: ctl.signal }));
  } finally {
    clearTimeout(to);
    if (extSignal) extSignal.removeEventListener('abort', onExtAbort);
  }
}

// Which gyan.dev build a version line comes from: "9.1-full_build-www.gyan.dev" -> 'full'.
function buildVariant(line) {
  const m = /ffmpeg version \S*?(full|essentials)_build/i.exec(String(line || ''));
  return m ? m[1].toLowerCase() : null;
}

// The full build (every encoder, e.g. SVT-AV1) is published as a .zip only on the GyanD GitHub releases;
// gyan.dev itself offers it as .7z, which Windows cannot unpack without extra tools.
async function fetchFullRelease({ fetchFn = global.fetch, signal } = {}) {
  let gh;
  try { gh = await fetchWithTimeout(fetchFn, DEFAULT_GH_API, { signal, headers: { Accept: 'application/vnd.github+json' } }, 15000); }
  catch (e) { throw new Error('Could not reach GitHub to find the full ffmpeg build (' + e.message + ').'); }
  if (!gh.ok) throw new Error('Could not reach GitHub to find the full ffmpeg build (HTTP ' + gh.status + ').');
  const j = await gh.json();
  const latest = String(j.tag_name || '').replace(/^v/i, '').trim();
  if (!/^\d+(\.\d+)+$/.test(latest)) throw new Error('Unexpected release name on GitHub: ' + String(j.tag_name).slice(0, 40));
  const asset = (j.assets || []).find((a) => /^ffmpeg-[\d.]+-full_build\.zip$/i.test(a.name || ''));
  if (!asset || !asset.browser_download_url) throw new Error('The latest GitHub release has no full_build.zip.');
  const sha256 = parseSha256(asset.digest);
  const shaAsset = !sha256 ? (j.assets || []).find((a) => (a.name || '').toLowerCase() === asset.name.toLowerCase() + '.sha256') : null;
  return { latest, zipUrl: asset.browser_download_url, shaUrl: shaAsset && shaAsset.browser_download_url ? shaAsset.browser_download_url : '', sha256, source: 'github', variant: 'full', bytes: asset.size || 0 };
}

async function fetchLatestRelease({ fetchFn = global.fetch, env = process.env, signal, variant = 'essentials' } = {}) {
  const customVer = env.FRAMEFORGE_FF_VER_URL || '';
  const customZip = env.FRAMEFORGE_FF_URL || '';
  const customSha = env.FRAMEFORGE_FF_SHA_URL || '';
  const isCustom = !!(customVer || customZip || customSha);
  if (variant === 'full' && !isCustom) return fetchFullRelease({ fetchFn, signal });

  const verUrl = customVer || DEFAULT_VER_URL;
  const zipUrl = customZip || DEFAULT_ZIP_URL;
  const shaUrl = customSha || (isCustom ? '' : DEFAULT_SHA_URL);

  try {
    const res = await fetchWithTimeout(fetchFn, verUrl, { signal }, 12000);
    const latest = (await res.text()).trim();
    if (!res.ok || !/^\d+(\.\d+)+$/.test(latest)) throw new Error('unexpected version response (' + res.status + ')');
    return { latest, zipUrl, shaUrl, sha256: null, source: isCustom ? 'custom' : 'gyan.dev' };
  } catch (gyanErr) {
    if (isCustom || (signal && signal.aborted)) throw gyanErr;
    // Fallback to official GyanD GitHub releases mirror when gyan.dev has a transient 503/outage.
    const gh = await fetchWithTimeout(fetchFn, DEFAULT_GH_API, { signal, headers: { Accept: 'application/vnd.github+json' } }, 15000);
    if (!gh.ok) throw gyanErr;
    const j = await gh.json();
    const latest = String(j.tag_name || '').replace(/^v/i, '').trim();
    if (!/^\d+(\.\d+)+$/.test(latest)) throw gyanErr;
    const asset = (j.assets || []).find((a) => /^ffmpeg-.*essentials.*\.zip$/i.test(a.name || ''));
    if (!asset || !asset.browser_download_url) throw gyanErr;
    const sha256 = parseSha256(asset.digest);
    const shaAsset = !sha256 ? (j.assets || []).find((a) => (a.name || '').toLowerCase() === (asset.name || '').toLowerCase() + '.sha256') : null;
    return {
      latest,
      zipUrl: asset.browser_download_url,
      shaUrl: shaAsset && shaAsset.browser_download_url ? shaAsset.browser_download_url : '',
      sha256,
      source: 'github',
    };
  }
}

async function downloadFile(url, dstPath, { fetchFn = global.fetch, onProgress, signal, idleTimeoutMs = 45000 } = {}) {
  const ctl = new AbortController();
  const onExtAbort = () => ctl.abort();
  if (signal) {
    if (signal.aborted) ctl.abort();
    else signal.addEventListener('abort', onExtAbort, { once: true });
  }
  let idleTimer = null;
  const bump = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ctl.abort(), idleTimeoutMs);
  };
  bump();
  let ws = null;
  try {
    const res = await fetchFn(url, { headers: { 'User-Agent': UA }, signal: ctl.signal });
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
    const total = parseInt(res.headers.get('content-length') || '0', 10) || 0;
    const hash = crypto.createHash('sha256');
    ws = fs.createWriteStream(dstPath);
    let received = 0, lastEmit = 0, streamErr = null;
    ws.on('error', (e) => { streamErr = e; });

    const writeChunk = (buf) => new Promise((resolve, reject) => {
      if (streamErr) return reject(streamErr);
      if (ws.write(buf)) return resolve();
      const onDrain = () => { ws.off('error', onErr); resolve(); };
      const onErr = (e) => { ws.off('drain', onDrain); reject(e); };
      ws.once('drain', onDrain);
      ws.once('error', onErr);
    });

    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bump();
        const buf = Buffer.from(value);
        hash.update(buf);
        await writeChunk(buf);
        received += buf.length;
        const now = Date.now();
        if (onProgress && (now - lastEmit > 200 || (total && received >= total))) {
          lastEmit = now;
          onProgress({ received, total, pct: total ? Math.min(100, (received / total) * 100) : null });
        }
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      bump();
      hash.update(buf);
      await writeChunk(buf);
      received = buf.length;
      if (onProgress) onProgress({ received, total: total || received, pct: 100 });
    }
    if (streamErr) throw streamErr;
    await new Promise((resolve, reject) => { ws.once('error', reject); ws.end(resolve); });
    ws = null;
    if (total && received !== total) throw new Error(`Incomplete download (${received} of ${total} bytes)`);
    return { bytes: received, sha256: hash.digest('hex') };
  } catch (e) {
    if (ws) { try { ws.destroy(); } catch {} }
    try { fs.unlinkSync(dstPath); } catch {}
    throw e;
  } finally {
    clearTimeout(idleTimer);
    if (signal) signal.removeEventListener('abort', onExtAbort);
  }
}

async function extractBinaries(zipPath, stageDir, { platform = process.platform, extractRunFn = runExec } = {}) {
  fs.mkdirSync(stageDir, { recursive: true });
  const isWin = platform === 'win32';
  const wantNames = isWin ? ['ffmpeg.exe', 'ffprobe.exe'] : ['ffmpeg', 'ffprobe'];
  if (isWin) {
    const ps = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      '$z = [System.IO.Compression.ZipFile]::OpenRead($env:FF_ZIP);',
      'try {',
      '  foreach ($e in $z.Entries) {',
      '    if (-not $e.Name) { continue }',
      '    $nm = [System.IO.Path]::GetFileName($e.FullName);',
      '    if ($nm -ieq "ffmpeg.exe" -or $nm -ieq "ffprobe.exe") {',
      '      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, (Join-Path $env:FF_STAGE $nm.ToLower()), $true);',
      '    }',
      '  }',
      '} finally { $z.Dispose(); }',
    ].join(' ');
    const r = await new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        timeout: 600000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
        env: Object.assign({}, process.env, { FF_ZIP: zipPath, FF_STAGE: stageDir }),
      }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err }));
    });
    if (!r.ok) throw new Error('Could not extract zip: ' + (r.stderr.trim() || (r.err && r.err.message) || 'unknown error').slice(0, 240));
  } else {
    const py = 'import os,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z:\n for m in z.infolist():\n  if m.is_dir(): continue\n  nm=os.path.basename(m.filename).lower()\n  if nm in ("ffmpeg","ffprobe"):\n   dst=os.path.join(sys.argv[2],nm)\n   with z.open(m) as s, open(dst,"wb") as d: d.write(s.read())\n   os.chmod(dst,0o755)\n';
    const r = await extractRunFn('python3', ['-c', py, zipPath, stageDir], 120000);
    if (!r.ok) throw new Error('Could not extract zip: ' + (r.stderr.trim() || (r.err && r.err.message) || 'unknown error').slice(0, 240));
  }
  const paths = {};
  for (const nm of wantNames) {
    const p = path.join(stageDir, nm);
    let st;
    try { st = fs.statSync(p); } catch { st = null; }
    if (!st || !st.isFile() || st.size === 0) throw new Error(`Archive did not contain a valid ${nm}`);
    paths[nm.replace(/\.exe$/, '')] = p;
  }
  return paths;
}

async function verifyBinaries(paths, { runFn = runExec } = {}) {
  const [rFf, rFp] = await Promise.all([
    runFn(paths.ffmpeg, ['-hide_banner', '-version'], 30000),
    runFn(paths.ffprobe, ['-hide_banner', '-version'], 30000),
  ]);
  const ffLine = (rFf.stdout.split(/\r?\n/)[0] || '').trim();
  const fpLine = (rFp.stdout.split(/\r?\n/)[0] || '').trim();
  if (!rFf.ok || !/ffmpeg version/i.test(ffLine)) {
    throw new Error('New ffmpeg failed self-test: ' + (rFf.stderr.trim() || (rFf.err && rFf.err.message) || ffLine || 'exit ' + rFf.code).slice(0, 200));
  }
  if (!rFp.ok || !/ffprobe version/i.test(fpLine)) {
    throw new Error('New ffprobe failed self-test: ' + (rFp.stderr.trim() || (rFp.err && rFp.err.message) || fpLine || 'exit ' + rFp.code).slice(0, 200));
  }
  return { ffmpegLine: ffLine, ffprobeLine: fpLine, version: parseVersion(ffLine) };
}

async function swapBinaries(stagedPaths, targetDir, { moveFile = defaultMoveFile, platform = process.platform } = {}) {
  fs.mkdirSync(targetDir, { recursive: true });
  const ext = platform === 'win32' ? '.exe' : '';
  const pairs = [
    { key: 'ffmpeg', src: stagedPaths.ffmpeg, dst: path.join(targetDir, 'ffmpeg' + ext) },
    { key: 'ffprobe', src: stagedPaths.ffprobe, dst: path.join(targetDir, 'ffprobe' + ext) },
  ];
  const backedUp = [];
  const placed = [];
  try {
    for (const item of pairs) {
      const bak = item.dst + '.old';
      try { if (fs.existsSync(bak)) fs.unlinkSync(bak); } catch {}
      if (fs.existsSync(item.dst)) {
        await moveFile(item.dst, bak);
        backedUp.push({ dst: item.dst, bak });
      }
      await moveFile(item.src, item.dst);
      placed.push(item.dst);
    }
  } catch (err) {
    // Roll back any placed new binaries and restore previous .old binaries.
    for (const dst of placed.reverse()) { try { fs.unlinkSync(dst); } catch {} }
    for (const b of backedUp.reverse()) { try { await moveFile(b.bak, b.dst); } catch {} }
    throw err;
  }
  for (const b of backedUp) { try { fs.unlinkSync(b.bak); } catch {} }
  return { ffmpegPath: pairs[0].dst, ffprobePath: pairs[1].dst };
}

// A crash or power cut in the middle of swapBinaries can leave ffmpeg.exe missing next to ffmpeg.exe.old (the
// working previous version). Put the previous version back, or drop the leftover once the new one is in place.
function repairSwap(dir, platform = process.platform) {
  const fixed = [];
  if (!dir) return fixed;
  const ext = platform === 'win32' ? '.exe' : '';
  for (const name of ['ffmpeg', 'ffprobe']) {
    const dst = path.join(dir, name + ext), bak = dst + '.old';
    try {
      if (!fs.existsSync(bak)) continue;
      if (!fs.existsSync(dst)) { fs.renameSync(bak, dst); fixed.push(name + ' restored from ' + path.basename(bak)); }
      else { fs.unlinkSync(bak); fixed.push('leftover ' + path.basename(bak) + ' removed'); }
    } catch (e) { fixed.push(name + ': ' + e.message); }
  }
  return fixed;
}

async function upgradeFfmpeg({
  release = null,
  targetDir,
  fetchFn = global.fetch,
  runFn = runExec,
  moveFile = defaultMoveFile,
  onProgress = () => {},
  beforeInstall = null,
  signal,
  env = process.env,
  platform = process.platform,
  tmpRoot = os.tmpdir(),
} = {}) {
  if (!targetDir) throw new Error('No writable folder available for ffmpeg.');
  const rel = release || await fetchLatestRelease({ fetchFn, env, signal });
  const version = rel.latest;
  fs.mkdirSync(tmpRoot, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'ff-upgrade-'));
  const zipPath = path.join(tmpDir, 'ffmpeg.zip');
  const stageDir = path.join(tmpDir, 'stage');
  try {
    onProgress({ stage: 'downloading', version, pct: 0, receivedMB: 0, totalMB: 0 });
    let dl;
    try {
      dl = await downloadFile(rel.zipUrl, zipPath, {
        fetchFn,
        signal,
        onProgress: ({ received, total, pct }) => {
          onProgress({
            stage: 'downloading',
            version,
            pct: pct != null ? Math.round(pct) : null,
            receivedMB: +(received / 1048576).toFixed(1),
            totalMB: total ? +(total / 1048576).toFixed(1) : 0,
          });
        },
      });
    } catch (dlErr) {
      // If gyan.dev zip download fails with transient 503/network error, try GitHub Releases fallback once.
      if (rel.source === 'gyan.dev' && !(signal && signal.aborted)) {
        const gh = await fetchWithTimeout(fetchFn, DEFAULT_GH_API, { signal, headers: { Accept: 'application/vnd.github+json' } }, 15000);
        if (!gh.ok) throw dlErr;
        const j = await gh.json();
        const asset = (j.assets || []).find((a) => /^ffmpeg-.*essentials.*\.zip$/i.test(a.name || ''));
        if (!asset || !asset.browser_download_url) throw dlErr;
        rel.zipUrl = asset.browser_download_url;
        rel.sha256 = parseSha256(asset.digest) || rel.sha256;
        const shaAsset = !rel.sha256 ? (j.assets || []).find((a) => (a.name || '').toLowerCase() === (asset.name || '').toLowerCase() + '.sha256') : null;
        rel.shaUrl = !rel.sha256 && shaAsset && shaAsset.browser_download_url ? shaAsset.browser_download_url : '';
        rel.source = 'github';
        dl = await downloadFile(rel.zipUrl, zipPath, {
          fetchFn,
          signal,
          onProgress: ({ received, total, pct }) => {
            onProgress({
              stage: 'downloading',
              version,
              pct: pct != null ? Math.round(pct) : null,
              receivedMB: +(received / 1048576).toFixed(1),
              totalMB: total ? +(total / 1048576).toFixed(1) : 0,
            });
          },
        });
      } else {
        throw dlErr;
      }
    }

    onProgress({ stage: 'verifying', version, pct: 100 });
    let expectedSha = rel.sha256 ? parseSha256(rel.sha256) : null;
    if (!expectedSha && rel.shaUrl) {
      let sRes;
      try {
        sRes = await fetchWithTimeout(fetchFn, rel.shaUrl, { signal }, 12000);
      } catch (e) {
        throw new Error('Could not verify download checksum (' + e.message + '); upgrade cancelled.');
      }
      if (!sRes.ok) {
        throw new Error(`Could not verify download checksum (HTTP ${sRes.status}); upgrade cancelled.`);
      }
      expectedSha = parseSha256(await sRes.text());
    }
    if (!expectedSha) {
      throw new Error('Could not verify download checksum (missing or invalid SHA-256); upgrade cancelled.');
    }
    if (dl.sha256 !== expectedSha) {
      throw new Error(`SHA-256 checksum mismatch (expected ${expectedSha.slice(0, 12)}…, got ${dl.sha256.slice(0, 12)}…)`);
    }

    onProgress({ stage: 'extracting', version });
    const staged = await extractBinaries(zipPath, stageDir, { platform });

    onProgress({ stage: 'testing', version });
    const verified = await verifyBinaries(staged, { runFn });

    if (beforeInstall) {
      const okToSwap = await beforeInstall();
      if (!okToSwap) return { ok: false, deferred: true, version };
    }

    onProgress({ stage: 'installing', version });
    const swapped = await swapBinaries(staged, targetDir, { moveFile, platform });
    return {
      ok: true,
      version: verified.version || version,
      ffmpegPath: swapped.ffmpegPath,
      ffprobePath: swapped.ffprobePath,
      ffmpegLine: verified.ffmpegLine,
      targetDir,
      sha256: dl.sha256,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = {
  DEFAULT_VER_URL, DEFAULT_ZIP_URL, DEFAULT_SHA_URL, DEFAULT_GH_API,
  buildVariant, fetchFullRelease,
  parseVersion, newer, parseSha256, pickTargetDir, sha256File,
  fetchLatestRelease, downloadFile, extractBinaries, verifyBinaries, swapBinaries, repairSwap, upgradeFfmpeg,
};
