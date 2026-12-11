import json, os, shutil, subprocess, hashlib, sys, time
HERE=os.path.dirname(os.path.abspath(__file__)); APP=os.path.dirname(HERE)
S=os.environ.get('SAMPLES', os.path.join(HERE,'samples')); OW=S; ELECTRON=os.environ.get('ELECTRON', os.path.join(APP,'node_modules','.bin','electron'))
BASE={"ui":"adv","mode":"video","vcodec":"hevc","container":"mp4","hw":"cpu","speed":"fast","quality":"high","outMode":"replace","jobs":1,"smart":True,"scoreSearch":False,"measure":False,"sameFormat":False,"suffix":"","audioMode":"auto","subsMode":"keep","resolution":"source"}
def md5(p): return hashlib.md5(open(p,'rb').read()).hexdigest()
def tree(d):
    out={}
    for r,_,fs in os.walk(d):
        for f in fs: out[os.path.relpath(os.path.join(r,f),d)]=os.path.getsize(os.path.join(r,f))
    return out
def probe(p):
    j=json.loads(subprocess.check_output(['ffprobe','-v','error','-print_format','json','-show_format','-show_streams',p]))
    return {'fmt':j['format']['format_name'],'dur':float(j['format'].get('duration',0)),'v':[s['codec_name'] for s in j['streams'] if s['codec_type']=='video'],'a':[s['codec_name'] for s in j['streams'] if s['codec_type']=='audio'],'s':[s['codec_name'] for s in j['streams'] if s['codec_type']=='subtitle']}
def run(name, files, steps, env=None, settings=None):
    d=f'/tmp/ow/{name}'; shutil.rmtree(d,ignore_errors=True); os.makedirs(d+'/in'); os.makedirs(d+'/out')
    for dst,src in files.items():
        p=os.path.join(d,'in',dst); os.makedirs(os.path.dirname(p),exist_ok=True)
        if src is None: open(p,'w').write('not a video')
        else: shutil.copy(src,p)
    before={k:md5(os.path.join(d,'in',k)) for k in files}
    st=dict(BASE); st.update(settings or {})
    cfg={"outDir":d+'/out',"steps":[]}
    first=True
    for s in steps:
        s=json.loads(json.dumps(s).replace('$IN',d+'/in'))
        if first and 'set' not in s: s['set']=st
        elif first: s['set']={**st,**s['set']}
        first=False; cfg['steps'].append(s)
    json.dump(cfg,open(d+'/cfg.json','w'))
    e=dict(os.environ); e.update({'FRAMEFORGE_FAKE_CAPS':'','FRAMEFORGE_SELFTEST':d+'/cfg.json','FRAMEFORGE_NO_TRASH':'1'}); e.update(env or {})
    subprocess.run(['timeout','240','xvfb-run','-a','-s','-screen 0 1400x900x24',ELECTRON,'--no-sandbox','--disable-gpu','--user-data-dir='+d+'/ud',APP],env=e,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    try: res=json.load(open(d+'/out/result.json'))
    except Exception as ex: res={'error':'no result: '+str(ex),'steps':[]}
    return d+'/in', before, res
R=[]
def check(name, cond, detail=''):
    R.append((name,bool(cond),detail)); print(('  ok  ' if cond else 'FAIL  ')+name+('' if cond else '  -> '+str(detail)),flush=True)
def items(res,i=-1): return {x['name']:x for x in res['steps'][i]['items']} if res.get('steps') else {}
def no_temps(d): return not [k for k in tree(d) if '~ff-' in k or k.endswith('.ff-undo')]
ORI='FrameForge originals'
which=sys.argv[1:]
def want(n): return not which or n in which

if want('A'):
    print('A. default: everything becomes MP4')
    d,b,res=run('A',{'solo.mov':S+'/rot.mov','clip.mov':S+'/rot.mov','clip.mp4':S+'/h264_1080.mp4','UPPER.MOV':S+'/rot.mov','Tatil (2) çğş İ.mov':S+'/rot.mov','film.mkv':S+'/hevc10.mkv','tv.ts':S+'/inter.ts','old.avi':OW+'/old.avi','tiny.mp4':OW+'/tiny.mp4','broken.mp4':None,'sub/deep/nested.mov':S+'/rot.mov','noaudio.mp4':S+'/odd.mp4'},[{"name":"a","add":["$IN"],"start":True}])
    t=tree(d); it=items(res)
    check('no error from the run', not res.get('error'), res.get('error'))
    check('solo.mov -> solo.mp4, original moved to backup', 'solo.mp4' in t and 'solo.mov' not in t and md5(f'{d}/{ORI}/solo.mov')==b['solo.mov'], t)
    check('pair: clip.mp4 replaced in place, clip.mov -> "clip (1).mp4"', 'clip.mp4' in t and 'clip (1).mp4' in t and 'clip.mov' not in t and md5(f'{d}/{ORI}/clip.mov')==b['clip.mov'] and md5(f'{d}/{ORI}/clip.mp4')==b['clip.mp4'] and md5(d+'/clip.mp4')!=b['clip.mp4'], sorted(t))
    check('UPPER.MOV -> UPPER.mp4', 'UPPER.mp4' in t and 'UPPER.MOV' not in t, sorted(t))
    check('name with spaces, brackets, Turkish letters', 'Tatil (2) çğş İ.mp4' in t and md5(f'{d}/{ORI}/Tatil (2) çğş İ.mov')==b['Tatil (2) çğş İ.mov'], sorted(t))
    p=probe(d+'/film.mp4') if 'film.mp4' in t else None
    check('film.mkv -> film.mp4 with HEVC, DTS converted, AC3 kept, subtitle kept', p and p['v']==['hevc'] and p['a']==['aac','ac3'] and p['s']==['mov_text'], p)
    check('tv.ts -> tv.mp4', 'tv.mp4' in t and 'tv.ts' not in t, sorted(t))
    check('old.avi -> old.mp4', 'old.mp4' in t and 'old.avi' not in t, sorted(t))
    check('tiny.mp4 (already efficient) untouched, no backup made', md5(d+'/tiny.mp4')==b['tiny.mp4'] and f'{ORI}/tiny.mp4' not in t and it.get('tiny.mp4',{}).get('kept'), it.get('tiny.mp4'))
    check('broken.mp4 untouched and reported', md5(d+'/broken.mp4')==b['broken.mp4'], it.get('broken.mp4'))
    check('nested file replaced in its own folder', 'sub/deep/nested.mp4' in t and md5(f'{d}/sub/deep/{ORI}/nested.mov')==b['sub/deep/nested.mov'], sorted(t))
    check('file without audio', 'noaudio.mp4' in t and md5(d+'/noaudio.mp4')!=b['noaudio.mp4'], it.get('noaudio.mp4'))
    check('every converted file is readable and keeps its length', all(abs(probe(os.path.join(d,k))['dur']-probe(os.path.join(d,os.path.dirname(k),ORI,os.path.basename(v)))['dur'])<0.2 for k,v in [('solo.mp4','solo.mov'),('film.mp4','film.mkv'),('tv.mp4','tv.ts'),('old.mp4','old.avi')]))
    check('no temp files left, no "converted" folder made', no_temps(d) and not any(k.startswith('converted/') for k in t), sorted(t))
    check('every original still exists somewhere, byte for byte', all((os.path.exists(os.path.join(d,k)) and md5(os.path.join(d,k))==h) or md5(os.path.join(d,os.path.dirname(k),ORI,os.path.basename(k)))==h for k,h in b.items()))

if want('B'):
    print('B. undo after a full replace batch')
    d,b,res=run('B',{'solo.mov':S+'/rot.mov','clip.mov':S+'/rot.mov','clip.mp4':S+'/h264_1080.mp4','film.mkv':S+'/hevc10.mkv','sub/n.mov':S+'/rot.mov'},[{"name":"a","add":["$IN"],"start":True},{"name":"u","js":"FF.undo().then(r=>{window.__undo=r}); 0","waitJs":"window.__undo"},{"name":"u2","js":"window.__r=null; FF.undo().then(r=>{window.__r=r}); 0","waitJs":"window.__r"}])
    t=tree(d)
    check('all originals back under their own names, byte for byte', all(os.path.exists(os.path.join(d,k)) and md5(os.path.join(d,k))==h for k,h in b.items()), sorted(t))
    check('nothing else left behind (no converted files, no temp, no empty backup folder)', sorted(t)==sorted(b.keys()) and not os.path.exists(d+'/'+ORI), sorted(t))
    check('a second Undo does nothing', sorted(tree(d))==sorted(b.keys()))

if want('C'):
    print('C. keep each file\'s format')
    d,b,res=run('C',{'clip.MOV':S+'/rot.mov','clip.mp4':S+'/h264_1080.mp4','film.mkv':S+'/hevc10.mkv','phone.m4v':S+'/h264_1080.mp4','old.avi':OW+'/old.avi'},[{"name":"a","add":["$IN"],"start":True}],settings={"sameFormat":True})
    t=tree(d)
    check('clip.MOV stays clip.MOV (real MOV), clip.mp4 stays clip.mp4, no "(1)"', 'clip.MOV' in t and 'clip.mp4' in t and not any('(1)' in k for k in t if not k.startswith(ORI)) and md5(d+'/clip.MOV')!=b['clip.MOV'], sorted(t))
    check('film.mkv stays MKV with DTS, AC3 and SRT untouched', 'film.mkv' in t and probe(d+'/film.mkv')['a']==['dts','ac3'] and probe(d+'/film.mkv')['s']==['subrip'], probe(d+'/film.mkv') if 'film.mkv' in t else t)
    check('phone.m4v keeps its .m4v name', 'phone.m4v' in t and md5(d+'/phone.m4v')!=b['phone.m4v'] and 'phone.mp4' not in t, sorted(t))
    check('old.avi (no kept format) -> old.mp4', 'old.mp4' in t and 'old.avi' not in t, sorted(t))
    check('every original still exists, in place (left as it is) or in backup, byte for byte', all(any(os.path.exists(p) and md5(p)==h for p in (f'{d}/{ORI}/{k}', f'{d}/{k}')) for k,h in b.items()), sorted(t))
    check('film.mkv was either left as it is or replaced by a real MKV', md5(d+'/film.mkv')==b['film.mkv'] or probe(d+'/film.mkv')['fmt'].startswith('matroska'), items(res).get('film.mkv'))

if want('D'):
    print('D. remux and audio-only with overwrite selected')
    d,b,res=run('D1',{'film.mkv':S+'/hevc10.mkv','solo.mov':S+'/rot.mov'},[{"name":"a","add":["$IN"],"start":True}],settings={"mode":"remux","remuxContainer":"mp4"})
    t=tree(d)
    check('remux: film.mkv -> film.mp4, video copied (still HEVC), original in backup', 'film.mp4' in t and probe(d+'/film.mp4')['v']==['hevc'] and md5(f'{d}/{ORI}/film.mkv')==b['film.mkv'], sorted(t))
    check('remux: solo.mov -> solo.mp4', 'solo.mp4' in t and 'solo.mov' not in t, sorted(t))
    d,b,res=run('D2',{'solo.mov':S+'/rot.mov','clip.mp4':S+'/h264_1080.mp4'},[{"name":"a","add":["$IN"],"start":True}],settings={"mode":"audio","audioFormat":"mp3"})
    t=tree(d)
    check('audio only never replaces a video: originals untouched, MP3s in "converted"', all(md5(os.path.join(d,k))==h for k,h in b.items()) and 'converted/solo.mp3' in t and 'converted/clip.mp3' in t and not os.path.exists(d+'/'+ORI), sorted(t))

if want('E'):
    print('E. cancel in the middle of a replace batch')
    d,b,res=run('E',{'a.mp4':OW+'/long.mp4','b.mp4':OW+'/long.mp4','c.mp4':OW+'/long.mp4'},[{"name":"a","add":["$IN"],"js":"window.__test.start(); setTimeout(()=>FF.cancel(), 4000); 0","waitJs":"!window.__test.S.running && window.__test.S.items.some(i=>i.state==='cancelled')"}],settings={"speed":"best"})
    t=tree(d); it=items(res)
    states={k:v['state'] for k,v in it.items()}
    check('batch was really cancelled part-way', 'cancelled' in states.values(), states)
    check('cancelled files are untouched; finished ones (if any) have a backup', all((md5(os.path.join(d,k))==h) or md5(f'{d}/{ORI}/{k}')==h for k,h in b.items()), (states,sorted(t)))
    check('no temp files left after cancel', no_temps(d), sorted(t))

if want('F'):
    print('F. three files at once, with a name clash')
    d,b,res=run('F',{'x.mov':S+'/rot.mov','x.mp4':S+'/h264_1080.mp4','x.mkv':S+'/hevc10.mkv','x.ts':S+'/inter.ts','x.avi':OW+'/old.avi'},[{"name":"a","add":["$IN"],"start":True}],settings={"jobs":3})
    t=tree(d); live=[k for k in t if not k.startswith(ORI)]
    check('five sources -> five results, all different names', len(live)==5 and len(set(live))==5 and all(k.endswith('.mp4') for k in live), sorted(live))
    check('all five originals in backup, byte for byte', all(md5(f'{d}/{ORI}/{k}')==h for k,h in b.items()), sorted(t))
    check('each result is a different video (lengths match their own source)', sorted(round(probe(os.path.join(d,k))['dur'],1) for k in live)==sorted(round(probe(f'{d}/{ORI}/{k}')['dur'],1) for k in b), [(k,round(probe(os.path.join(d,k))['dur'],2)) for k in live])
    d2,b2,res2=d,b,res

if want('G'):
    print('G. second pass over an already-converted folder, trim, backup-name clash, changed file')
    d,b,res=run('G1',{'solo.mov':S+'/rot.mov','clip.mp4':S+'/h264_1080.mp4'},[{"name":"a","add":["$IN"],"start":True},{"name":"b","pre":"window.__test.S.items.length=0; 0","add":["$IN"],"start":True}])
    t=tree(d); it=items(res)
    first={}
    check('second run leaves already-converted files alone', all('already converted' in (v.get('kept') or '') for v in it.values()) and all(md5(os.path.join(d,k))==first.get(k) for k in first) and len([k for k in t if k.startswith(ORI)])==2, {k:(v['state'],v.get('kept')) for k,v in it.items()})
    check('second run did not pick up the backup folder as new work', not any('originals' in (v.get('outPath') or '') for v in it.values()) and len(it)==2, list(it))
    d,b,res=run('G2',{'long.mp4':OW+'/long.mp4'},[{"name":"a","add":["$IN"],"js":"window.__test.S.items[0].trim={start:'5',end:'0:12'}; 0","start":True}])
    t=tree(d)
    check('trim + overwrite: result is the 7 s cut, full original in backup', 'long.mp4' in t and abs(probe(d+'/long.mp4')['dur']-7)<0.3 and md5(f'{d}/{ORI}/long.mp4')==b['long.mp4'], probe(d+'/long.mp4'))
    d,b,res=run('G3',{'solo.mov':S+'/rot.mov','FrameForge originals/solo.mov':S+'/h264_1080.mp4'},[{"name":"a","add":["$IN/solo.mov"],"start":True}])
    t=tree(d)
    check('backup folder already holds a same-named file: neither is overwritten', md5(f'{d}/{ORI}/solo.mov')==b['FrameForge originals/solo.mov'] and md5(f'{d}/{ORI}/solo (1).mov')==b['solo.mov'], sorted(t))
    d,b,res=run('G4',{'solo.mov':S+'/rot.mov'},[{"name":"a","add":["$IN"],"start":True},{"name":"u","copy":[S+'/h264_1080.mp4',"$IN/solo.mp4"]},{"name":"u2","js":"FF.undo().then(r=>{window.__undo=r}); 0","waitJs":"window.__undo"}])
    t=tree(d)
    check('undo refuses when the converted file was changed afterwards; nothing is lost', md5(d+'/solo.mp4')==md5(S+'/h264_1080.mp4') and md5(f'{d}/{ORI}/solo.mov')==b['solo.mov'], sorted(t))

if want('H'):
    print('H. watch folder with overwrite: no endless loop')
    d,b,res=run('H',{'keep.txt':None},[{"name":"w","js":"window.__t1=Date.now(); 0","waitJs":"Date.now()-window.__t1>4000"},{"name":"a","copy":[S+'/rot.mov',"$IN/new.mov"],"waitJs":"window.__test.S.items.some(i=>i.state==='done')"},{"name":"b","js":"window.__t0=Date.now(); 0","waitJs":"Date.now()-window.__t0>14000"}],env={'FRAMEFORGE_WATCH':'/tmp/ow/H/in'})
    t=tree(d); it=items(res)
    log=open('/tmp/ow/H/ud/frameforge.log').read()
    check('new file converted once and replaced', 'new.mp4' in t and 'new.mov' not in t and len(it)==1, (sorted(t),list(it)))
    check('its own result and the backup were not picked up again', log.count(' try "')==1, log.count(' try "'))

bad=[r for r in R if not r[1]]
print(f'\n{len(R)-len(bad)} passed, {len(bad)} failed')
