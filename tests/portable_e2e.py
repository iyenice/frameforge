#!/usr/bin/env python3
"""Portable mode: everything FrameForge writes must land in the data folder (FRAMEFORGE_DATA stands in for
   <folder of FrameForge.exe>\\data), nothing in the home/AppData folders or the system temp folder.
   SAMPLES=<dir from make-samples.sh> ELECTRON=<electron binary> python3 tests/portable_e2e.py"""
import json, os, shutil, subprocess, sys
APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = os.environ.get('SAMPLES', os.path.join(APP, 'tests', 'samples'))
ELECTRON = os.environ.get('ELECTRON', os.path.join(APP, 'node_modules', '.bin', 'electron'))
P = '/tmp/ff-portable-e2e'
# written by Linux desktop libraries (GTK settings, NSS certificate store), not by FrameForge; Windows has no equivalent
LINUX_ONLY = ('/.cache/dconf/', '/.local/share/pki/')
ok = bad = 0
def check(name, cond, info=''):
    global ok, bad
    if cond: ok += 1; print('  ok  ' + name)
    else: bad += 1; print('FAIL  ' + name + ('  ' + str(info) if info else ''))
def files(d): return sorted(os.path.join(r, f) for r, _, fs in os.walk(d) for f in fs)
shutil.rmtree(P, ignore_errors=True)
home, data, media, tmp = P + '/home', P + '/app/data', P + '/media', P + '/systemp'
for d in (home + '/.config/FrameForge', media, tmp, P + '/shots'): os.makedirs(d)
shutil.copy(S + '/h264_1080.mp4', media + '/clip.mp4')
old = {'current': {'vcodec': 'hevc'}, 'presets': [{'name': 'Old preset', 's': {'vcodec': 'av1'}}]}
json.dump(old, open(home + '/.config/FrameForge/settings.json', 'w'))
before = files(home)
steps = [{"size": [1300, 850], "set": {"hw": "cpu", "speed": "fast"}, "add": [media + '/clip.mp4']},
  {"js": "window.__test.compare(0); 0", "waitJs": "!!window.__test.C.res || !window.__test.C.busy"},
  {"js": "document.querySelector('#summary').textContent = JSON.stringify({presets: window.__test.S.presets.map(p=>p.name), vcodec: window.__test.S.settings.vcodec, prev: !!window.__test.C.res}); 0", "name": "state"},
  {"js": "window.__test.closeCompare(); 0", "start": True, "waitJs": "!window.__test.S.running && window.__test.S.items.every(i=>i.status!=='running' && i.status!=='queued')", "name": "done"}]
json.dump({"outDir": P + '/shots', "steps": steps}, open(P + '/cfg.json', 'w'))
e = dict(os.environ); e.update({'FRAMEFORGE_DATA': data, 'HOME': home, 'XDG_CONFIG_HOME': home + '/.config', 'XDG_CACHE_HOME': home + '/.cache',
  'TMPDIR': tmp, 'TEMP': tmp, 'TMP': tmp, 'FRAMEFORGE_FAKE_CAPS': '', 'FRAMEFORGE_SELFTEST': P + '/cfg.json'})
subprocess.run(['timeout', '300', 'xvfb-run', '-a', '-s', '-screen 0 1400x900x24', ELECTRON, '--no-sandbox', '--disable-gpu', APP], env=e, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
r = json.load(open(P + '/shots/result.json'))
check('app ran without an error', not r.get('error'), r.get('error'))
st = json.loads([x['summary'] for x in r['steps'] if x.get('name') == 'state'][0])
check('old settings and presets taken over on first portable start', st['presets'] == ['Old preset'] and st['vcodec'] == 'hevc', st)
check('preview worked', st['prev'] is True)
check('conversion written next to the source as usual', os.path.isfile(media + '/converted/clip.mp4'))
new_home = [f for f in files(home) if f not in before and not any(x in f for x in LINUX_ONLY)]
check('nothing written to the home / AppData folders', not new_home, new_home)
check('old settings file left untouched', json.load(open(home + '/.config/FrameForge/settings.json')) == old)
check('nothing left in the system temp folder', not files(tmp), files(tmp)[:5])
for n in ('settings.json', 'frameforge.log'): check('data folder has ' + n, os.path.isfile(os.path.join(data, n)))
check('browser cache inside the data folder', os.path.isdir(data + '/browser'))
check('temporary samples and previews removed on exit', not files(data + '/temp'), files(data + '/temp')[:5])
check('log says portable', ' (portable) took over settings.json' in open(data + '/frameforge.log').read())
print(f'{ok} passed, {bad} failed'); sys.exit(1 if bad else 0)
