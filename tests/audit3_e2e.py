#!/usr/bin/env python3
"""Regressions from the third audit, in the real app (Linux, CPU encoders, xvfb).
   SAMPLES=<dir from make-samples.sh> python3 tests/audit3_e2e.py"""
import glob, json, os, shutil, subprocess, time
APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = os.environ.get('SAMPLES', os.path.join(APP, 'tests', 'samples'))
ELECTRON = os.environ.get('ELECTRON', os.path.join(APP, 'node_modules', '.bin', 'electron'))
ROOT = '/tmp/ff-audit3'
ok = bad = 0
def check(name, cond, info=''):
    global ok, bad
    if cond: ok += 1; print('  ok  ' + name)
    else: bad += 1; print('FAIL  ' + name + ('  ' + str(info)[:400] if info else ''))
def app(D, steps, env=None, timeout=300):
    cfg = D + '/cfg-%d.json' % time.time_ns()
    json.dump({"outDir": D, "steps": steps}, open(cfg, 'w'))
    e = dict(os.environ); e.update({'FRAMEFORGE_SELFTEST': cfg, 'FRAMEFORGE_DATA': D + '/data'}); e.update(env or {})
    try: os.remove(D + '/result.json')
    except OSError: pass
    subprocess.run(['timeout', str(timeout), 'xvfb-run', '-a', '-s', '-screen 0 1300x900x24', ELECTRON, '--no-sandbox', '--disable-gpu', APP], env=e, capture_output=True, text=True)
    try: return json.load(open(D + '/result.json'))
    except Exception: return None
def fresh(name):
    D = ROOT + '/' + name; shutil.rmtree(D, ignore_errors=True); os.makedirs(D + '/media'); return D
def step(res, name):
    for s in (res or {}).get('steps', []):
        if s.get('name') == name: return s
    return {}
def log(D):
    try: return open(D + '/data/frameforge.log').read()
    except OSError: return ''
OVER = {"hw": "cpu", "speed": "fast", "vcodec": "h264", "quality": "medium", "outMode": "replace", "smart": False, "container": "mp4"}
UNDO = {"js": "document.querySelector('#undoBtn').click(); 0", "waitJs": "document.querySelector('#summary').textContent.startsWith('Undo')", "name": "undo"}

print('1. an original too large for the Recycle Bin is not sent there (Windows would delete it for good)')
D = fresh('binsmall'); f = D + '/media/clip.mov'; shutil.copy(S + '/h264_1080.mp4', f); want = open(f, 'rb').read()
res = app(D, [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}, UNDO], env={'FRAMEFORGE_BIN_LIMITS': '{"max": 100000, "nuke": false}'})
it = (step(res, 'run').get('items') or [{}])[0]
check('original moved to "FrameForge originals", not the Recycle Bin', 'original kept out of the Recycle Bin' in log(D) and 'clip.mov' in json.dumps(json.load(open(D + '/data/last-replace.json')) if os.path.exists(D + '/data/last-replace.json') else '') or 'kept out of the Recycle Bin' in log(D), [l for l in log(D).splitlines() if 'Recycle' in l][:3])
check('the row explains it', it.get('placeNote') and 'too large for the Recycle Bin' in it['placeNote'], it)
check('Undo brings the original back byte for byte', os.path.exists(f) and open(f, 'rb').read() == want, glob.glob(D + '/media/**', recursive=True))

print('2. a Recycle Bin that is switched off is not used')
D = fresh('nuke'); f = D + '/media/clip.mov'; shutil.copy(S + '/h264_1080.mp4', f)
res = app(D, [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_BIN_LIMITS': '{"max": null, "nuke": true}'})
it = (step(res, 'run').get('items') or [{}])[0]
check('original in "FrameForge originals"; note says the bin is off', os.path.exists(D + '/media/FrameForge originals/clip.mov') and 'switched off' in (it.get('placeNote') or ''), (it.get('placeNote'), glob.glob(D + '/media/**', recursive=True)))

print('3. overwriting with "first audio track only" says what the result leaves out')
D = fresh('tracks'); f = D + '/media/two.mkv'; shutil.copy(S + '/hevc10.mkv', f)
res = app(D, [{"set": dict(OVER, container='mkv', vcodec='hevc', quality='small', audioTracks='first'), "add": [f]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_NO_TRASH': '1'})
it = (step(res, 'run').get('items') or [{}])[0]
check('note names the left-out audio track', it.get('state') == 'done' and 'leaves out 1 audio track' in (it.get('placeNote') or ''), it)

print('4. ffmpeg left as ffmpeg.old by a crash during an update is put back at start')
D = fresh('swap'); B = D + '/bin'; os.makedirs(B)
real = shutil.which('ffmpeg'); realp = shutil.which('ffprobe')
os.symlink(real, B + '/ffmpeg.old'); os.symlink(realp, B + '/ffprobe')
res = app(D, [{"js": "0", "name": "ready"}], env={'FRAMEFORGE_BIN': B, 'FRAMEFORGE_NO_TRASH': '1'})
check('ffmpeg is back under its own name, leftover gone', os.path.lexists(B + '/ffmpeg') and not os.path.lexists(B + '/ffmpeg.old'), os.listdir(B))
check('the app uses it', B + '/ffmpeg' in log(D), [l for l in log(D).splitlines() if 'ffmpeg=' in l][:1])

print('5. files added while ffmpeg is missing wait for it and are read once it is installed')
D = fresh('ffwait'); F = D + '/fake'; os.makedirs(F)
for n in ('ffmpeg', 'ffprobe'):
    open(F + '/' + n, 'w').write('#!/bin/sh\nexit 1\n'); os.chmod(F + '/' + n, 0o755)
f = D + '/media/clip.mp4'; shutil.copy(S + '/tiny.mp4', f)
# ffmpeg "installed" while the file waits: the test points the app at the real ffmpeg, as the installer does
res = app(D, [{"js": "window.__test.addPaths([" + json.dumps(f) + "]).then(() => 0)", "waitJs": "window.__test.S.items.length > 0", "name": "added"},
              {"js": "window.__test.S.items[0].error || ''", "name": "waiting"},
              {"fakeInstall": [shutil.which("ffmpeg"), shutil.which("ffprobe")], "waitJs": "window.__test.S.items[0] && window.__test.S.items[0].probe", "name": "installed"}],
          env={'FRAMEFORGE_BIN': F, 'PATH': F + ':' + os.environ['PATH']})
w = (step(res, 'added').get('items') or [{}])[0]
check('while ffmpeg is missing the file says it waits for ffmpeg', 'Waiting for ffmpeg' in (w.get('msg') or ''), w)
i2 = (step(res, 'installed').get('items') or [{}])[0]
check('after the install the file is read and ready to convert', i2.get('state') == 'ready' and not i2.get('msg'), i2)

print('6. a batch whose originals together exceed the Recycle Bin: the ones that do not fit go to the folder')
D = fresh('binbatch'); fs_ = []
for n in ('a', 'b', 'c'):
    f = D + '/media/%s.mov' % n; shutil.copy(S + '/h264_1080.mp4', f); fs_.append((f, open(f, 'rb').read()))
one = os.path.getsize(fs_[0][0])
res = app(D, [{"set": OVER, "add": [x[0] for x in fs_]}, {"start": True, "name": "run"}], env={'FRAMEFORGE_BIN_LIMITS': json.dumps({"max": int(one * 2.5), "nuke": False}), 'FRAMEFORGE_RECYCLE': D + '/no-bin'})
notes = [i.get('placeNote') or '' for i in step(res, 'run').get('items') or []]
check('two fit in the bin, the third goes to the folder', sum('all the originals of this batch' in n for n in notes) == 1, notes)
kept = glob.glob(D + '/media/FrameForge originals/*')
check('the third original is in "FrameForge originals", unchanged', len(kept) == 1 and open(kept[0], 'rb').read() == fs_[2][1], kept)

print('7. overwrite batch: each file is checked while the next one encodes; every file still checked, replaced and undoable')
D = fresh('pipe'); fs_ = []
for n in ('a', 'b', 'c', 'd'):
    f = D + '/media/%s.mov' % n; shutil.copy(S + '/h264_1080.mp4', f); fs_.append((f, open(f, 'rb').read()))
res = app(D, [{"set": OVER, "add": [x[0] for x in fs_]}, {"start": True, "name": "run"}, UNDO], env={'FRAMEFORGE_NO_TRASH': '1', 'FRAMEFORGE_HANDOFF_CPU': '1'})
its = step(res, 'run').get('items') or []
L = log(D)
check('all four done and replaced', len(its) == 4 and all(i.get('state') == 'done' and not i.get('kept') for i in its), its)
check('checks ran beside the next encode (3 hand-offs)', L.count('check and replace run beside the next file') == 3, L.count('check and replace'))
check('every result was fully checked before its original moved', L.count('result checked in') == 4, L.count('result checked in'))
check('Undo brings all four back byte for byte', all(os.path.exists(f) and open(f, 'rb').read() == b for f, b in fs_), glob.glob(D + '/media/**', recursive=True))

print('8. Stop while a finished file waits for its check: its original is kept, nothing left over')
D = fresh('pipestop'); fs_ = []
for n in ('a', 'b', 'c'):
    f = D + '/media/%s.mov' % n; shutil.copy(S + '/long.mp4', f); fs_.append((f, open(f, 'rb').read()))
res = app(D, [{"set": dict(OVER, speed='veryslow'), "add": [x[0] for x in fs_]},
              {"js": "window.__test.start(); 0", "waitJs": "window.__test.S.items.some(i => /waiting for the check|Checking every frame/.test(i.label || ''))", "name": "handed"},
              {"js": "window.__test.start(); 0", "waitJs": "!window.__test.S.running", "name": "stopped"}], env={'FRAMEFORGE_NO_TRASH': '1', 'FRAMEFORGE_HANDOFF_CPU': '1'})
left = [p for p in glob.glob(D + '/media/**', recursive=True) if '~ff-' in p]
changed = [f for f, b in fs_ if not (os.path.exists(f) and open(f, 'rb').read() == b)]
st = [(i.get('name'), i.get('state'), i.get('kept')) for i in step(res, 'stopped').get('items') or []]
check('no original lost or changed except ones fully replaced', all(i[1] == 'done' and not i[2] for i in st if i[0] in [os.path.basename(f) for f in changed]), (changed, st))
check('no partial files left beside the videos', not left, left)

print('%d passed, %d failed' % (ok, bad))
shutil.rmtree(ROOT, ignore_errors=True)
raise SystemExit(1 if bad else 0)
