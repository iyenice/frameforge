#!/usr/bin/env python3
"""Closing FrameForge in the middle of a conversion: the app must quit by itself, leave no partial ~ff- files
   next to the user's videos and leave every original untouched.
   SAMPLES=<dir with long.mp4> ELECTRON=<electron binary> python3 tests/quit_e2e.py"""
import glob, json, os, shutil, subprocess, sys, time
APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = os.environ.get('SAMPLES', os.path.join(APP, 'tests', 'samples'))
ELECTRON = os.environ.get('ELECTRON', os.path.join(APP, 'node_modules', '.bin', 'electron'))
ok = bad = 0
def check(name, cond, info=''):
    global ok, bad
    if cond: ok += 1; print('  ok  ' + name)
    else: bad += 1; print('FAIL  ' + name + ('  ' + str(info) if info else ''))
def run_case(name, settings):
    D = '/tmp/ff-quit-e2e/' + name
    shutil.rmtree(D, ignore_errors=True); os.makedirs(D + '/media')
    src = D + '/media/clip.mp4'; shutil.copy(S + '/long.mp4', src); before = os.path.getsize(src)
    cfg = {"outDir": D, "steps": [{"size": [1200, 800], "set": settings, "add": [src]}, {"name": "closed", "closeAfter": 2500}]}
    json.dump(cfg, open(D + '/cfg.json', 'w'))
    e = dict(os.environ); e.update({'FRAMEFORGE_FAKE_CAPS': '', 'FRAMEFORGE_SELFTEST': D + '/cfg.json', 'FRAMEFORGE_NO_TRASH': '1'})
    t0 = time.time()
    r = subprocess.run(['timeout', '120', 'xvfb-run', '-a', '-s', '-screen 0 1300x900x24', ELECTRON, '--no-sandbox', '--disable-gpu', '--user-data-dir=' + D + '/ud', APP], env=e, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    took = time.time() - t0
    res = json.load(open(D + '/result.json'))
    st = [s for s in res['steps'] if s.get('name') == 'closed']
    check(name + ': was converting when the window closed', bool(st) and 'running' in st[0]['closedWhile'], st)
    check(name + ': app quit by itself within a few seconds', r.returncode != 124 and took < 60, (r.returncode, round(took, 1)))
    left = [f for f in glob.glob(D + '/media/**/*', recursive=True) if os.path.basename(f).startswith('~ff-')]
    check(name + ': no partial ~ff- file left next to the videos', not left, left)
    check(name + ': original untouched', os.path.isfile(src) and os.path.getsize(src) == before)
    check(name + ': no FrameForge originals folder created', not os.path.isdir(D + '/media/FrameForge originals'))
run_case('subfolder', {"hw": "cpu", "speed": "best", "vcodec": "hevc", "outMode": "subfolder"})
run_case('overwrite', {"hw": "cpu", "speed": "best", "vcodec": "hevc", "outMode": "replace"})
print(f'{ok} passed, {bad} failed'); sys.exit(1 if bad else 0)
