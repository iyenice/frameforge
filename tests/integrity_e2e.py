#!/usr/bin/env python3
"""Data integrity under faults, in the real app (Linux, CPU encoders). Each case checks the files on disk afterwards.
   An original must never be lost or replaced by a bad result.
   Needs root (tmpfs for a full disk, chattr for locked files).
   SAMPLES=<dir from make-samples.sh> ELECTRON=<electron binary> python3 tests/integrity_e2e.py"""
import glob, hashlib, json, os, shutil, subprocess, sys, time
APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = os.environ.get('SAMPLES', os.path.join(APP, 'tests', 'samples'))
ELECTRON = os.environ.get('ELECTRON', os.path.join(APP, 'node_modules', '.bin', 'electron'))
ROOT = '/tmp/ff-integrity'
ok = bad = 0
def check(name, cond, info=''):
    global ok, bad
    if cond: ok += 1; print('  ok  ' + name)
    else: bad += 1; print('FAIL  ' + name + ('  ' + str(info)[:300] if info else ''))
def sha(f):
    h = hashlib.sha256()
    with open(f, 'rb') as fh:
        for b in iter(lambda: fh.read(1 << 20), b''): h.update(b)
    return h.hexdigest()
def ffprobe(f):
    r = subprocess.run(['ffprobe', '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', f], capture_output=True, text=True)
    return json.loads(r.stdout) if r.returncode == 0 else None
def decodes(f):
    r = subprocess.run(['ffmpeg', '-v', 'error', '-i', f, '-f', 'null', '-'], capture_output=True, text=True)
    return r.returncode == 0 and not r.stderr.strip()
def leftovers(d): return [f for f in glob.glob(d + '/**/*', recursive=True) if os.path.basename(f).startswith('~ff-')]
def app(case, steps, env=None, ud=None, timeout=180):
    D = ROOT + '/' + case
    cfg = {"outDir": D, "steps": steps}
    tag = str(len(glob.glob(D + '/cfg*.json')))
    json.dump(cfg, open(D + '/cfg' + tag + '.json', 'w'))
    e = dict(os.environ); e.update({'FRAMEFORGE_FAKE_CAPS': '', 'FRAMEFORGE_SELFTEST': D + '/cfg' + tag + '.json', 'FRAMEFORGE_NO_TRASH': '1'})
    e.update(env or {})
    try: os.remove(D + '/result.json')
    except OSError: pass
    r = subprocess.run(['timeout', str(timeout), 'xvfb-run', '-a', '-s', '-screen 0 1300x900x24', ELECTRON, '--no-sandbox', '--disable-gpu', '--user-data-dir=' + (ud or D + '/ud'), APP], env=e, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try: res = json.load(open(D + '/result.json'))
    except Exception: res = None
    return r.returncode, res
def items(res, name=None):
    if not res: return []
    st = [s for s in res['steps'] if s.get('items') is not None and (name is None or s.get('name') == name)]
    return st[-1]['items'] if st else []
def setup(case, files):
    D = ROOT + '/' + case
    shutil.rmtree(D, ignore_errors=True); os.makedirs(D + '/media')
    out = []
    for src, name in files:
        shutil.copy(src, D + '/media/' + name); out.append(D + '/media/' + name)
    return D, out
STATE = "0"
def undo_entries(D):
    try: return len(json.load(open(D + '/ud/last-replace.json'))['entries'])
    except Exception: return -1
OVER = {"hw": "cpu", "speed": "fast", "vcodec": "hevc", "quality": "medium", "outMode": "replace", "smart": False}

print('1. full disk while overwriting')
D = ROOT + '/diskfull'; shutil.rmtree(D, ignore_errors=True); os.makedirs(D + '/media')
small = D + '/media'
subprocess.run(['umount', small], capture_output=True)
subprocess.run(['mount', '-t', 'tmpfs', '-o', 'size=9m', 'tmpfs', small], check=True)
try:
    f = small + '/clip.mp4'; shutil.copy(S + '/h264_1080.mp4', f); h0 = sha(f)
    free = shutil.disk_usage(small).free
    with open(small + '/filler.bin', 'wb') as fh: fh.write(b'\0' * max(0, free - 300 * 1024))  # leave ~300 KB
    rc, res = app('diskfull', [{"set": dict(OVER, quality="veryhigh"), "add": [f]}, {"start": True, "name": "run"}])
    it = items(res, 'run')
    check('the job ends in an error, not "done"', it and it[0]['state'] == 'error', it)
    check('original unchanged', os.path.isfile(f) and sha(f) == h0)
    check('no partial file left', not leftovers(small), leftovers(small))
finally:
    subprocess.run(['umount', small], capture_output=True)

print('2. original locked (cannot be moved or deleted)')
D, (f,) = setup('locked', [(S + '/h264_1080.mp4', 'clip.mp4')]); h0 = sha(f)
subprocess.run(['chattr', '+i', f], check=True)
try:
    rc, res = app('locked', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}])
    it = items(res, 'run')
finally:
    subprocess.run(['chattr', '-i', f])
check('original unchanged', sha(f) == h0)
others = [x for x in glob.glob(D + '/media/*') if x != f]
check('result saved next to it instead, and it plays; no empty folder left behind', len(others) == 1 and decodes(others[0]), others)
check('the row says why', it and 'could not be moved' in str(it[0].get('placeNote') or ''), it)
check('no partial file left', not leftovers(D + '/media'), leftovers(D + '/media'))

print('3. folder is read-only')
D, (f,) = setup('readonly', [(S + '/h264_1080.mp4', 'clip.mp4')]); h0 = sha(f)
subprocess.run(['chattr', '+i', D + '/media'], check=True)
try:
    rc, res = app('readonly', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}])
    it = items(res, 'run')
finally:
    subprocess.run(['chattr', '-i', D + '/media'])
check('the job ends in an error', it and it[0]['state'] == 'error', it)
check('original unchanged and nothing else in the folder', sha(f) == h0 and glob.glob(D + '/media/*') == [f], glob.glob(D + '/media/*'))

print('4. result is missing its sound (overwrite must refuse it)')
D, (f,) = setup('nosound', [(S + '/h264_1080.mp4', 'clip.mp4')]); h0 = sha(f)
rc, res = app('nosound', [{"set": dict(OVER, extraArgs='-an'), "add": [f]}, {"start": True, "name": "run"}])
it = items(res, 'run')
check('original kept', os.path.isfile(f) and sha(f) == h0, it)
check('the row says the result was not used', it and it[0].get('kept') and 'sound' in it[0]['kept'], it)
check('no partial file left', not leftovers(D + '/media'), leftovers(D + '/media'))

print('5. power cut / killed while converting')
D, (f,) = setup('killenc', [(S + '/long.mp4', 'clip.mp4')]); h0 = sha(f)
p = subprocess.Popen(['bash', '-c', 'sleep 6; pkill -9 -f "user-data-dir=%s/ud"' % D])
rc, res = app('killenc', [{"set": dict(OVER, speed='best'), "add": [f]}, {"start": True, "name": "run"}])
p.wait()
check('app was killed mid-conversion (test precondition)', res is None)
check('original unchanged', sha(f) == h0)
rc, res = app('killenc', [{"js": "0", "name": "next start"}])
check('next start removes the partial file', not leftovers(D + '/media'), leftovers(D + '/media'))

print('6. killed right after the original was moved away (before the result took its place)')
D, (f,) = setup('killtrash', [(S + '/h264_1080.mp4', 'IMG_0001.MOV')]); h0 = sha(f)
rc, res = app('killtrash', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': 'after-trash'})
check('app was killed at that point (test precondition)', res is None and not os.path.exists(f))
rc, res = app('killtrash', [{"js": STATE, "name": "next start"}])
final = D + '/media/IMG_0001.mp4'
check('next start finishes the overwrite: the result is in place and plays', os.path.isfile(final) and decodes(final), glob.glob(D + '/media/**', recursive=True))
check('no partial file left', not leftovers(D + '/media'), leftovers(D + '/media'))
check('Undo is offered for it, and the user is told', undo_entries(D) == 1 and res and 'cut off' in res['steps'][-1]['summary'], (undo_entries(D), res and res['steps'][-1]['summary']))
rc, res = app('killtrash', [{"js": "window.__test.undo ? 0 : 0"}, {"js": "document.querySelector('#undoBtn').click(); 0", "waitJs": "document.querySelector('#summary').textContent.startsWith('Undo')", "name": "undo"}])
check('Undo puts the original back byte for byte', os.path.isfile(f) and sha(f) == h0 and not os.path.exists(final), glob.glob(D + '/media/**', recursive=True))

print('7. killed after the result took its place, before Undo was recorded')
D, (f,) = setup('killplace', [(S + '/h264_1080.mp4', 'IMG_0002.MOV')]); h0 = sha(f)
rc, res = app('killplace', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': 'after-place'})
final = D + '/media/IMG_0002.mp4'
check('app was killed at that point (test precondition)', res is None and os.path.isfile(final))
rc, res = app('killplace', [{"js": STATE, "name": "next start"}])
check('Undo is offered after the restart', undo_entries(D) == 1, undo_entries(D))
rc, res = app('killplace', [{"js": "document.querySelector('#undoBtn').click(); 0", "waitJs": "document.querySelector('#summary').textContent.startsWith('Undo')", "name": "undo"}])
check('Undo puts the original back byte for byte', os.path.isfile(f) and sha(f) == h0 and not os.path.exists(final))

print('8. killed before the original was touched (result finished, nothing moved yet) is a no-op')
D, (f,) = setup('killbefore', [(S + '/h264_1080.mp4', 'clip.mp4')]); h0 = sha(f)
rc, res = app('killbefore', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': 'before-trash'})
check('app was killed at that point (test precondition)', res is None)
rc, res = app('killbefore', [{"js": "0", "name": "next start"}])
check('original unchanged, nothing else left', sha(f) == h0 and glob.glob(D + '/media/*') == [f], glob.glob(D + '/media/**', recursive=True))

print('9. converted file changed after overwrite: Undo must not destroy it')
D, (f,) = setup('undochanged', [(S + '/h264_1080.mp4', 'clip.mov')]); h0 = sha(f)
rc, res = app('undochanged', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}])
final = D + '/media/clip.mp4'
with open(final, 'ab') as fh: fh.write(b'edited')
h1 = sha(final)
rc, res = app('undochanged', [{"js": "document.querySelector('#undoBtn').click(); 0", "waitJs": "document.querySelector('#summary').textContent.startsWith('Undo')", "name": "undo"}])
check('the changed file is left alone', sha(final) == h1)
check('the original is still safe in "FrameForge originals"', any(sha(x) == h0 for x in glob.glob(D + '/media/FrameForge originals/*')))

print('10. overwrite would drop subtitles MP4 cannot hold (picture subtitles from an MKV)')
if os.path.exists(S + '/dvdsub.mkv'):
    D, (f,) = setup('subs', [(S + '/dvdsub.mkv', 'film.mkv')]); h0 = sha(f)
    rc, res = app('subs', [{"set": dict(OVER, container='mp4'), "add": [f]}, {"start": True, "name": "run"}])
    it = items(res, 'run')
    check('original kept', os.path.isfile(f) and sha(f) == h0, glob.glob(D + '/media/**', recursive=True))
    check('the row says why', it and 'subtitle' in str(it[0].get('kept') or ''), it)
    check('no partial file left', not leftovers(D + '/media'))
    rc, res = app('subs', [{"set": dict(OVER, container='mkv'), "add": [f]}, {"start": True, "name": "mkv"}])
    out = [x for x in glob.glob(D + '/media/*.mkv')]
    pr = ffprobe(out[0]) if out else None
    check('to MKV the subtitles fit: converted, subtitles kept', pr and any(x['codec_type'] == 'subtitle' for x in pr['streams']), out)
else: print('  (skipped: no dvdsub.mkv sample)')

print('11. result damaged at the start, middle or end: the original must stay')
for where in ('begin', 'mid', 'end'):
    D, (f,) = setup('corrupt-' + where, [(S + '/h264_1080.mp4', 'clip.mov')]); h0 = sha(f)
    rc, res = app('corrupt-' + where, [{"set": dict(OVER, container='mp4'), "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': 'corrupt-' + where})
    it = items(res, 'run')
    check(f'{where}: original unchanged and no result placed', sha(f) == h0 and not os.path.exists(D + '/media/clip.mp4'), glob.glob(D + '/media/**', recursive=True))
    check(f'{where}: the row says the result did not play back cleanly', it and 'cleanly' in str(it[0].get('kept') or ''), it and it[0].get('kept'))
    check(f'{where}: no partial file and no Undo entry', not leftovers(D + '/media') and undo_entries(D) <= 0)

print('12. recovery on the next start leaves an unreadable record aside and touches nothing')
D, (f,) = setup('badjournal', [(S + '/h264_1080.mp4', 'clip.mp4')]); h0 = sha(f)
os.makedirs(D + '/ud', exist_ok=True); stray = D + '/media/~ff-1-1.mp4'; shutil.copy(f, stray)
open(D + '/ud/in-progress.json', 'w').write('{"replace":[{"orig')
rc, res = app('badjournal', [{"js": "document.querySelector('#summary').textContent", "name": "start"}])
check('files untouched', sha(f) == h0 and os.path.exists(stray))
check('record kept aside', glob.glob(D + '/ud/in-progress.unreadable-*.json') and not os.path.exists(D + '/ud/in-progress.json'))
st = [x for x in (res or {}).get('steps', []) if x.get('name') == 'start']
check('the user is told', st and 'could not' in str(st[0].get('summary')).lower(), st and st[0].get('summary'))

print('13. result cannot be put in place after the original moved away')
D, (f,) = setup('failplace', [(S + '/h264_1080.mp4', 'clip.mov')]); h0 = sha(f)
rc, res = app('failplace', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': 'fail-place'})
check('original put back when possible, nothing else left', os.path.isfile(f) and sha(f) == h0 and not leftovers(D + '/media'), glob.glob(D + '/media/**', recursive=True))
D, (f,) = setup('failplace2', [(S + '/h264_1080.mp4', 'clip.mov')]); h0 = sha(f)
rc, res = app('failplace2', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': 'fail-place-norestore'})
it = items(res, 'run')
tmps = leftovers(D + '/media'); keepf = glob.glob(D + '/media/FrameForge originals/*')
check('original not put back: the checked result is kept, not deleted', len(tmps) == 1 and decodes(tmps[0]) and keepf and sha(keepf[0]) == h0, (tmps, keepf))
check('the row explains it', it and 'next start' in str(it[0].get('msg') or ''), it and it[0].get('msg'))
rc, res = app('failplace2', [{"js": "0", "name": "next start"}])
check('next start puts the result in place, Undo restores the original byte for byte',
      os.path.isfile(D + '/media/clip.mp4') and not leftovers(D + '/media') and undo_entries(D) == 1)
rc, res = app('failplace2', [{"js": "document.querySelector('#undoBtn').click(); 0", "waitJs": "document.querySelector('#summary').textContent.startsWith('Undo')", "name": "undo"}])
check('... and Undo brings the original back', os.path.isfile(f) and sha(f) == h0)

# after a shutdown with the overwrite unresolved, the record and the only good copy must both still be there
print('13b. shutdown with an overwrite unresolved keeps its record and the only good copy')
D, (f,) = setup('unresolved', [(S + '/h264_1080.mp4', 'clip.mov')]); h0 = sha(f)
rc, res = app('unresolved', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': 'fail-place-norestore'})
j = json.load(open(D + '/ud/in-progress.json')) if os.path.exists(D + '/ud/in-progress.json') else {}
tm = leftovers(D + '/media')
check('after the app closed: record lists the overwrite, result file still there and plays', len(j.get('replace', [])) == 1 and len(tm) == 1 and decodes(tm[0]), (j, tm))
check('the original is not in the folder but safe in "FrameForge originals"', not os.path.exists(f) and any(sha(x) == h0 for x in glob.glob(D + '/media/FrameForge originals/*')))
for k in (1, 2):
    rc, res = app('unresolved', [{"js": "0", "name": "start%d" % k}])
check('two more starts: finished once, one Undo entry, record gone', os.path.isfile(D + '/media/clip.mp4') and undo_entries(D) == 1 and not os.path.exists(D + '/ud/in-progress.json') and not leftovers(D + '/media'))

print('14. a file appears at the destination while converting')
import threading
for mode in ('replace', 'custom'):
    D, (f,) = setup('appear-' + mode, [(S + '/long.mp4', 'clip.mov')]); h0 = sha(f)
    outdir = D + '/media'; theirs = outdir + '/clip.mp4'
    def drop_in():
        t0 = time.time()
        while time.time() - t0 < 120:
            if leftovers(outdir): open(theirs, 'w').write('their file'); return
            time.sleep(0.05)
    th = threading.Thread(target=drop_in); th.start()
    st = dict(OVER, outMode=mode) if mode == 'replace' else dict(OVER, outMode='custom', outDir=outdir)
    rc, res = app('appear-' + mode, [{"set": st, "add": [f]}, {"start": True, "name": "run"}]); th.join()
    it = items(res, 'run'); out = it[0].get('outPath') if it else None
    check(f'{mode}: their file untouched', os.path.exists(theirs) and open(theirs).read() == 'their file')
    check(f'{mode}: result saved under another name and plays', out and out != theirs and os.path.isfile(out) and decodes(out), out)
    if mode == 'replace':
        rc, res = app('appear-' + mode, [{"js": "document.querySelector('#undoBtn').click(); 0", "waitJs": "document.querySelector('#summary').textContent.startsWith('Undo')", "name": "undo"}])
        check('replace: Undo brings the original back and leaves their file alone', os.path.isfile(f) and sha(f) == h0 and open(theirs).read() == 'their file')

print('15. a file appears at the very moment of final placement')
for mode in ('replace', 'custom'):
    D, (f,) = setup('race-' + mode, [(S + '/h264_1080.mp4', 'clip.mov')]); h0 = sha(f)
    st = dict(OVER, outMode=mode) if mode == 'replace' else dict(OVER, outMode='custom', outDir=D + '/media')
    rc, res = app('race-' + mode, [{"set": st, "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': 'taken-at-place'})
    it = items(res, 'run'); out = it[0].get('outPath') if it else None
    check(f'{mode}: the other program\'s file is untouched, result saved beside it', open(D + '/media/clip.mp4').read() == 'another program' and out and out.endswith('clip (1).mp4') and decodes(out), out)
    if mode == 'replace':
        rc, res = app('race-' + mode, [{"js": "document.querySelector('#undoBtn').click(); 0", "waitJs": "document.querySelector('#summary').textContent.startsWith('Undo')", "name": "undo"}])
        check('replace: Undo restores the original byte for byte', os.path.isfile(f) and sha(f) == h0)

print('16. damage limited to the sound, or lost track languages, is refused')
D0 = ROOT + '/lang-src'; shutil.rmtree(D0, ignore_errors=True); os.makedirs(D0)
src_l = D0 + '/lang.mkv'
subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', S + '/long.mp4', '-map', '0', '-c', 'copy', '-metadata:s:a:0', 'language=tur', src_l], check=True)
for fault, word in (('corrupt-audio', 'cleanly'), ('strip-lang', 'language')):
    D, (f,) = setup(fault, [(src_l, 'clip.mkv')]); h0 = sha(f)
    rc, res = app(fault, [{"set": dict(OVER, container='mp4'), "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': fault})
    it = items(res, 'run')
    check(f'{fault}: original kept, row says {word}', sha(f) == h0 and it and word in str(it[0].get('kept') or ''), it and it[0].get('kept'))
    check(f'{fault}: nothing placed, no partial file', not os.path.exists(D + '/media/clip.mp4') and not leftovers(D + '/media'))
D, (f,) = setup('lang-ok', [(src_l, 'clip.mkv')])
rc, res = app('lang-ok', [{"set": dict(OVER, container='mp4'), "add": [f]}, {"start": True, "name": "run"}])
pr = ffprobe(D + '/media/clip.mp4')
check('without damage: overwrite done and the language is kept', pr and [x.get('tags', {}).get('language') for x in pr['streams'] if x['codec_type'] == 'audio'] == ['tur'], pr and [x.get('tags') for x in pr['streams']])

print('17. Stop pressed while the result is being checked')
D, (f,) = setup('stopcheck', [(S + '/long.mp4', 'clip.mov')]); h0 = sha(f)
rc, res = app('stopcheck', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': 'cancel-in-check'})
pidf = glob.glob(D + '/media/*.checkpid'); pid = int(open(pidf[0]).read()) if pidf else None
for x in pidf: os.remove(x)
alive = pid is not None and os.path.exists('/proc/%d' % pid) and 'zombie' not in open('/proc/%d/status' % pid).read().lower()
it = items(res, 'run')
check('the check had started (test precondition)', pid is not None)
check('the check process was ended', pid is not None and not alive)
check('original untouched, nothing placed, no partial file', sha(f) == h0 and not os.path.exists(D + '/media/clip.mp4') and not leftovers(D + '/media'), glob.glob(D + '/media/*'))
check('the row says the original was kept because it was stopped', it and 'stopped' in str(it[0].get('kept') or it[0].get('state')), it and (it[0].get('state'), it[0].get('kept')))

print('18. the data folder is locked (Dropbox) during an overwrite')
D, (f,) = setup('journal-locked', [(S + '/h264_1080.mp4', 'clip.mov')]); h0 = sha(f)
rc, res = app('journal-locked', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': 'journal-locked'})
it = items(res, 'run')
check('record cannot be saved: original left in place, result saved next to it', sha(f) == h0 and os.path.isfile(D + '/media/clip.mp4') and decodes(D + '/media/clip.mp4') and not leftovers(D + '/media'), (glob.glob(D + '/media/*'), it and it[0].get('placeNote')))
D, (f,) = setup('undo-locked', [(S + '/h264_1080.mp4', 'clip.mov')]); h0 = sha(f)
rc, res = app('undo-locked', [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_FAULT': 'undo-locked'})
j = json.load(open(D + '/ud/in-progress.json')) if os.path.exists(D + '/ud/in-progress.json') else {}
check('Undo cannot be saved: result in place, record kept for the next start', os.path.isfile(D + '/media/clip.mp4') and len(j.get('replace', [])) == 1, j)
rc, res = app('undo-locked', [{"js": "0", "name": "next"}])
check('next start records Undo and clears the record', undo_entries(D) == 1 and not os.path.exists(D + '/ud/in-progress.json'))
rc, res = app('undo-locked', [{"js": "document.querySelector('#undoBtn').click(); 0", "waitJs": "document.querySelector('#summary').textContent.startsWith('Undo')", "name": "undo"}])
check('... and Undo brings the original back byte for byte', os.path.isfile(f) and sha(f) == h0)

print(f'{ok} passed, {bad} failed'); sys.exit(1 if bad else 0)
