#!/usr/bin/env python3
"""End-to-end check of the before/after preview in the real window (CPU encoders, local ffmpeg).
   SAMPLES=<dir from make-samples.sh> ELECTRON=<electron binary> python3 tests/preview_e2e.py"""
import json, os, shutil, subprocess, sys, glob
APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = os.environ.get('SAMPLES', os.path.join(APP, 'tests', 'samples'))
ELECTRON = os.environ.get('ELECTRON', os.path.join(APP, 'node_modules', '.bin', 'electron'))
D = '/tmp/pv-e2e'
ok = bad = 0
def check(name, cond, info=''):
    global ok, bad
    if cond: ok += 1; print('  ok  ' + name)
    else: bad += 1; print('FAIL  ' + name + ('  ' + str(info) if info else ''))
STASH = "document.querySelector('#summary').textContent = JSON.stringify({res: window.__test.C.res, msg: document.querySelector('#cmpMsg').textContent, open: !document.querySelector('#cmp').hidden, imgA: document.querySelector('#cmpA').naturalWidth, imgB: document.querySelector('#cmpB').naturalWidth, stats: document.querySelector('#cmpStats').textContent, btns: document.querySelectorAll('[data-act=compare]').length}); 0"
WAIT = "!!window.__test.C.res || !window.__test.C.busy"
LOADED = "document.querySelector('#cmpA').naturalWidth > 0 && document.querySelector('#cmpB').naturalWidth > 0"
def step(name, pre, wait=WAIT, loaded=True):
    st = [{"js": pre + "; 0", "waitJs": wait}]
    if loaded: st.append({"js": "0", "waitJs": LOADED})
    st.append({"js": STASH, "name": name})
    return st
shutil.rmtree(D, ignore_errors=True); os.makedirs(D)
files = [S + '/h264_1080.mp4', S + '/hdr_hlg.mov', S + '/hdr_pq.mp4', S + '/inter.ts', S + '/song.flac']
steps = [{"size": [1300, 850], "set": {"ui": "adv", "vcodec": "hevc", "hw": "cpu", "speed": "fast"}, "add": files}]
steps += step('sdr', "window.__test.compare(0)")
steps += step('redo', "window.__test.compare(0, 100)")
steps += step('hlg_keep', "window.__test.closeCompare(); window.__test.compare(1)")
steps += step('hlg_sdr', "window.__test.closeCompare(); window.__test.set({vcodec:'h264'}); window.__test.compare(1)")
steps += step('pq_forced', "window.__test.closeCompare(); window.__test.set({vcodec:'hevc', hdr:'sdr'}); window.__test.compare(2)")
steps += step('interlaced', "window.__test.closeCompare(); window.__test.set({hdr:'keep'}); window.__test.compare(3)")
steps += step('size720', "window.__test.closeCompare(); window.__test.set({rateMode:'size', targetMB:1, resolution:'720'}); window.__test.compare(0)")
steps += step('closed', "window.__test.closeCompare(); window.__test.set({rateMode:'quality', resolution:'source', mode:'remux'})", wait="true", loaded=False)
json.dump({"outDir": D, "steps": steps}, open(D + '/cfg.json', 'w'))
e = dict(os.environ); e.update({'FRAMEFORGE_FAKE_CAPS': '', 'FRAMEFORGE_SELFTEST': D + '/cfg.json', 'FRAMEFORGE_NO_TRASH': '1'})
subprocess.run(['timeout', '420', 'xvfb-run', '-a', '-s', '-screen 0 1400x900x24', ELECTRON, '--no-sandbox', '--disable-gpu', '--user-data-dir=' + D + '/ud', APP], env=e, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try: res = json.load(open(D + '/result.json'))
except Exception as x: print('FAIL  no result: ' + str(x)); sys.exit(1)
check('self test ran without an error', not res.get('error'), res.get('error'))
R = {s['name']: json.loads(s['summary']) for s in res['steps'] if s.get('name') and s['summary'].startswith('{')}
def good(name):
    r = R.get(name) or {}; x = r.get('res')
    check(name + ': three matching pictures loaded in the window', bool(x) and len(x['frames']) == 3 and r['imgA'] > 0 and r['imgA'] == r['imgB'], r.get('msg'))
    return x or {'notes': [], 'frames': []}
x = good('sdr')
check('sdr: 1920 wide, 4 s sample from the middle, size estimate and score', x.get('w') == 1920 and abs(x.get('len', 0) - 4) < 0.01 and x.get('est', 0) > 0 and bool(x.get('score')), x)
check('sdr: four files offer Preview, the audio file does not', R['sdr']['btns'] == 4, R['sdr']['btns'])
x = good('redo')
check('redo: position slider at the end is respected (sample ends at the end of the file)', abs(x.get('start', 0) + x.get('len', 0) - 4) < 0.1, x.get('start'))
x = good('hlg_keep')
check('HLG kept: scored, shown tone mapped, not converted to SDR', bool(x.get('score')) and not x.get('toSdr') and any('tone mapped' in n for n in x['notes']), x)
x = good('hlg_sdr')
check('HLG to H.264: converted to SDR, no score offered', x.get('toSdr') is True and not x.get('score'), x)
x = good('pq_forced')
check('HDR10 with "Convert to SDR": converted even for HEVC', x.get('toSdr') is True, x)
x = good('interlaced')
check('interlaced source: pictures picked by time, no score', not x.get('score') and x.get('w') == 720, x)
x = good('size720')
check('target size + 720p: estimate close to the 1 MB target, pictures at source size', x.get('w') == 1920 and 0.5e6 < x.get('est', 0) < 1.5e6, x.get('est'))
check('closing hides the dialog; Remux offers no Preview', R['closed']['open'] is False and R['closed']['btns'] == 0, R['closed'])
left = glob.glob(D + '/ud/temp/frameforge-preview-*/*') + glob.glob('/tmp/frameforge-preview-*/*')
check('temporary preview files are removed on close', not left, left[:3])
print(f'{ok} passed, {bad} failed'); sys.exit(1 if bad else 0)
