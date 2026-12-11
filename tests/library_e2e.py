import json, os, shutil, subprocess, hashlib, sys, time
HERE=os.path.dirname(os.path.abspath(__file__)); APP=os.path.dirname(HERE); ORI='FrameForge originals'
SRC=os.environ['LIBRARY']  # a folder of your own videos; they are copied, never changed
D=os.environ.get('WORK','/tmp/lib'); ELECTRON=os.environ.get('ELECTRON', os.path.join(APP,'node_modules','.bin','electron'))
def md5(p):
    h=hashlib.md5()
    with open(p,'rb') as f:
        for c in iter(lambda:f.read(1<<20),b''): h.update(c)
    return h.hexdigest()
def tree(d): return sorted(os.path.relpath(os.path.join(r,f),d) for r,_,fs in os.walk(d) for f in fs)
def probe(p):
    j=json.loads(subprocess.check_output(['ffprobe','-v','error','-print_format','json','-show_format','-show_streams',p]))
    v=[s for s in j['streams'] if s['codec_type']=='video']
    return {'dur':float(j['format'].get('duration',0)),'v':v[0]['codec_name'] if v else None,'w':v[0]['width'] if v else 0,'h':v[0]['height'] if v else 0,'tags':{k.lower():x for k,x in (j['format'].get('tags') or {}).items()},'na':len([s for s in j['streams'] if s['codec_type']=='audio'])}
shutil.rmtree(D,ignore_errors=True); os.makedirs(D+'/in'); os.makedirs(D+'/out')
names=[f for f in sorted(os.listdir(SRC)) if os.path.isfile(os.path.join(SRC,f))]
for f in names: shutil.copy(os.path.join(SRC,f),os.path.join(D,'in',f)); os.chmod(os.path.join(D,'in',f),0o644)
before={f:md5(os.path.join(D,'in',f)) for f in names}
src={f:probe(os.path.join(D,'in',f)) for f in names}
st={"ui":"basic","mode":"video","vcodec":"h264","container":"mp4","hw":"cpu","speed":"fast","quality":"high","outMode":"replace","jobs":2,"smart":True,"scoreSearch":False,"measure":False,"sameFormat":False}
cfg={"outDir":D+'/out',"steps":[{"name":"batch","add":[D+'/in'],"set":st,"start":True},{"name":"snap","js":"0"}]}
json.dump(cfg,open(D+'/cfg.json','w'))
def electron(cfgpath):
    e=dict(os.environ); e.update({'FRAMEFORGE_FAKE_CAPS':'','FRAMEFORGE_SELFTEST':cfgpath,'FRAMEFORGE_NO_TRASH':'1'})
    subprocess.run(['timeout','3000','xvfb-run','-a','-s','-screen 0 1400x900x24',ELECTRON,'--no-sandbox','--disable-gpu','--user-data-dir='+D+'/ud',APP],env=e,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
t0=time.time(); electron(D+'/cfg.json'); t1=time.time()
res=json.load(open(D+'/out/result.json')); items={x['name']:x for x in res['steps'][0]['items']}
out=[]; ok=lambda n,c,d='': out.append(('  ok  ' if c else 'FAIL  ')+n+('' if c else '  -> '+str(d)[:600]))
t=tree(D+'/in'); live=[k for k in t if not k.startswith(ORI)]
ok(f'{len(names)} files added and all finished without error ({int(t1-t0)} s)', not res.get('error') and len(items)==len(names) and all(x['state']=='done' for x in items.values()), {k:(x['state'],x.get('msg')) for k,x in items.items() if x['state']!='done'})
ok('every original still exists byte for byte (in place if left alone, else in the backup folder)', all(any(os.path.exists(p) and md5(p)==h for p in (f'{D}/in/{ORI}/{k}',f'{D}/in/{k}')) for k,h in before.items()))
conv={k:x for k,x in items.items() if not x.get('kept')}; kept={k:x.get('kept') for k,x in items.items() if x.get('kept')}
ok(f'file count unchanged: {len(names)} videos before, {len(live)} after', len(live)==len(names), live)
ok('every result is .mp4 unless the file was left alone', all(k.endswith('.mp4') or k in kept for k in live), [k for k in live if not k.endswith('.mp4')])
bad=[]
for k,x in conv.items():
    p=probe(x['outPath']); s=src[k]
    if p['v']!='h264' or abs(p['dur']-s['dur'])>0.25 or p['na']!=s['na'] or sorted((p['w'],p['h']))!=sorted((s['w'],s['h'])): bad.append((k,p['v'],p['dur'],s['dur']))
ok(f'{len(conv)} converted files: H.264, same length, same picture size, same number of audio tracks', not bad, bad)
loc=[k for k in conv if 'com.apple.quicktime.location.iso6709' in src[k]['tags']]
ok(f'GPS location and camera model kept in all {len(loc)} converted files that had them', loc and all(probe(conv[k]['outPath'])['tags'].get('com.apple.quicktime.location.iso6709')==src[k]['tags']['com.apple.quicktime.location.iso6709'] and probe(conv[k]['outPath'])['tags'].get('com.apple.quicktime.model')==src[k]['tags'].get('com.apple.quicktime.model') for k in loc), loc)
ok('recording time kept in every converted file that had one', all(probe(conv[k]['outPath'])['tags'].get('creation_time')==src[k]['tags'].get('creation_time') for k in conv if src[k]['tags'].get('creation_time')))
ok('all converted files carry the FrameForge mark', all('frameforge' in probe(x['outPath'])['tags'] for x in conv.values()))
ok('no temp files; no "converted" folder', not [k for k in t if '~ff-' in k or k.startswith('converted')], t)
pairs=sorted(set(os.path.splitext(a)[0] for a in names for b in names if a!=b and os.path.splitext(a)[0]==os.path.splitext(b)[0]))
ok(f'same-name pairs ({len(pairs)}): both videos survive as separate files', all(len([k for k in live if k.startswith(p+'.') or k.startswith(p+' (')])>=2 for p in pairs), pairs)
ins=sum(os.path.getsize(os.path.join(SRC,f)) for f in names); outs=sum(os.path.getsize(os.path.join(D,'in',k)) for k in live)
out.append(f'      library {ins/1048576:.1f} MB -> {outs/1048576:.1f} MB ({(outs/ins-1)*100:.1f}%), {len(conv)} converted, {len(kept)} left alone: '+json.dumps({k:v[:40] for k,v in kept.items()},ensure_ascii=False))
# second run must not recompress; then undo
cfg2={"outDir":D+'/out2',"steps":[{"name":"again","add":[D+'/in'],"start":True},{"name":"undo","js":"FF.undo().then(r=>{window.__undo=r}); 0","waitJs":"window.__undo"}]}
os.makedirs(D+'/out2'); json.dump(cfg2,open(D+'/cfg2.json','w'))
snap={k:md5(os.path.join(D,'in',k)) for k in live}
electron(D+'/cfg2.json')
r2=json.load(open(D+'/out2/result.json')); i2={x['name']:x for x in r2['steps'][0]['items']}
ok('second run over the same folder converts nothing again', all(x.get('kept') for x in i2.values()) and len(i2)==len(live), {k:(x['state'],x.get('kept')) for k,x in i2.items() if not x.get('kept')})
t3=tree(D+'/in')
ok('undo (after a restart of the app): every original back under its own name, byte for byte', all(os.path.exists(os.path.join(D,'in',k)) and md5(os.path.join(D,'in',k))==h for k,h in before.items()), [k for k,h in before.items() if not os.path.exists(os.path.join(D,'in',k))])
ok('after undo the folder is exactly as it started', t3==sorted(names), [k for k in t3 if k not in names])
with open(D+'/report.txt','w') as f: f.write('\n'.join(out)+'\n')
print('\n'.join(out))
sys.exit(1 if any(line.startswith('FAIL') for line in out) else 0)
