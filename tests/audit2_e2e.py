#!/usr/bin/env python3
"""Regressions from the second independent audit, in the real app (Linux, CPU encoders, xvfb).
   SAMPLES=<dir from make-samples.sh> python3 tests/audit2_e2e.py"""
import glob, json, os, shutil, subprocess, sys, threading, time
APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = os.environ.get('SAMPLES', os.path.join(APP, 'tests', 'samples'))
ELECTRON = os.environ.get('ELECTRON', os.path.join(APP, 'node_modules', '.bin', 'electron'))
ROOT = '/tmp/ff-audit2'
ok = bad = 0
def check(name, cond, info=''):
    global ok, bad
    if cond: ok += 1; print('  ok  ' + name)
    else: bad += 1; print('FAIL  ' + name + ('  ' + str(info)[:300] if info else ''))
def app(D, steps, env=None, timeout=240):
    cfg = D + '/cfg-%d.json' % time.time_ns()
    json.dump({"outDir": D, "steps": steps}, open(cfg, 'w'))
    e = dict(os.environ); e.update({'FRAMEFORGE_SELFTEST': cfg, 'FRAMEFORGE_DATA': D + '/data', 'FRAMEFORGE_NO_TRASH': '1'}); e.update(env or {})
    try: os.remove(D + '/result.json')
    except OSError: pass
    r = subprocess.run(['timeout', str(timeout), 'xvfb-run', '-a', '-s', '-screen 0 1300x900x24', ELECTRON, '--no-sandbox', '--disable-gpu', APP], env=e, capture_output=True, text=True)
    try: return json.load(open(D + '/result.json'))
    except Exception: return None
def fresh(name):
    D = ROOT + '/' + name; shutil.rmtree(D, ignore_errors=True); os.makedirs(D); return D
WAIT = lambda s: {"js": "new Promise(r => setTimeout(() => r(0), %d))" % (s * 1000)}
OVER = {"hw": "cpu", "speed": "fast", "vcodec": "h264", "quality": "medium", "outMode": "replace", "smart": False, "container": "mp4"}

print('1. a file arriving in the watched folder starts only itself, not files added by hand')
D = fresh('watch'); os.makedirs(D + '/manual'); os.makedirs(D + '/watched')
shutil.copy(S + '/h264_1080.mp4', D + '/manual/manual.mp4')
def drop():
    time.sleep(8); shutil.copy(S + '/h264_1080.mp4', D + '/watched/new.mp4')
threading.Thread(target=drop).start()
res = app(D, [{"set": {"hw": "cpu", "vcodec": "h264", "outMode": "subfolder", "smart": False}, "add": [D + '/manual/manual.mp4'], "js": "0"},
              dict(WAIT(30), name="after")], env={'FRAMEFORGE_WATCH': D + '/watched'})
check('the watched file was converted', glob.glob(D + '/watched/converted/new*.mp4'), glob.glob(D + '/**', recursive=True))
check('the file added by hand was not touched', not os.path.exists(D + '/manual/converted'), glob.glob(D + '/manual/**', recursive=True))

print('2. an overwritten file keeps the original\'s date')
D = fresh('mtime'); os.makedirs(D + '/media'); f = D + '/media/clip.mov'; shutil.copy(S + '/h264_1080.mp4', f)
old = time.time() - 400 * 86400; os.utime(f, (old, old))
res = app(D, [{"set": OVER, "add": [f]}, {"start": True, "name": "run"}])
out = D + '/media/clip.mp4'
check('result in place with the original\'s modified time', os.path.exists(out) and abs(os.path.getmtime(out) - old) < 2, os.path.exists(out) and os.path.getmtime(out))

print('3. the original changed on disk between Add and Start: it is not overwritten')
D = fresh('changed'); os.makedirs(D + '/media'); f = D + '/media/clip.mov'; shutil.copy(S + '/h264_1080.mp4', f)
def grow():
    time.sleep(6)
    with open(f, 'ab') as fh: fh.write(b'\0' * 1000)
threading.Thread(target=grow).start()
res = app(D, [{"set": OVER, "add": [f]}, WAIT(10), {"start": True, "name": "run"}])
it = [s for s in (res or {}).get('steps', []) if s.get('name') == 'run']
kept = it and it[0]['items'] and it[0]['items'][0].get('kept')
check('original kept, row says it changed', os.path.exists(f) and not os.path.exists(D + '/media/clip.mp4') and kept and 'changed' in kept, (kept, glob.glob(D + '/media/*')))

print('4. starting a second copy does not empty the running copy\'s temp folder')
D = fresh('second'); os.makedirs(D + '/data/temp', exist_ok=True)
t = threading.Thread(target=lambda: app(D, [WAIT(25)], timeout=120)); t.start()
time.sleep(10); marker = D + '/data/temp/ff-upgrade-test/ffmpeg.zip'; os.makedirs(os.path.dirname(marker), exist_ok=True); open(marker, 'w').write('in progress')
e = dict(os.environ); e.update({'FRAMEFORGE_DATA': D + '/data'})
subprocess.run(['timeout', '60', 'xvfb-run', '-a', '-s', '-screen 0 1300x900x24', ELECTRON, '--no-sandbox', '--disable-gpu', APP], env=e, capture_output=True)
check('the first copy\'s temporary download is still there', os.path.exists(marker))
t.join()
log = open(D + '/data/frameforge.log').read() if os.path.exists(D + '/data/frameforge.log') else ''
check('only one copy started on that data folder', log.count('start 1.0.0') == 1, log.count('start 1.0.0'))

print(f'{ok} passed, {bad} failed'); sys.exit(1 if bad else 0)
