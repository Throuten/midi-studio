const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {buildSync}=require('esbuild');
const root=path.resolve(__dirname,'..');
const code=buildSync({stdin:{contents:`export {parseMidi} from './src/midi.js'; export {computeMetrics} from './src/metrics.js'; export {preparePlayback} from './src/playback.js'; export {demoGenerate} from './src/demogen.js'; export {renderWav} from './src/wav_export.js';`,resolveDir:root},bundle:true,write:false,platform:'node',format:'cjs',logLevel:'silent'}).outputFiles[0].text;
const bundle={exports:{}};
new Function('require','module','exports',code)(require,bundle,bundle.exports);
const {parseMidi,computeMetrics,preparePlayback,demoGenerate,renderWav}=bundle.exports;
const binary=file=>{const b=fs.readFileSync(path.join(root,file));return b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength);};
const be=(n,b)=>Array.from({length:b},(_,i)=>(n>>((b-1-i)*8))&255);
const text=s=>Array.from(s,c=>c.charCodeAt(0));
const chunk=events=>[...text('MTrk'),...be(events.length,4),...events];
const midi=tracks=>new Uint8Array([...text('MThd'),0,0,0,6,0,tracks.length>1?1:0,...be(tracks.length,2),1,224,...tracks.flatMap(chunk)]).buffer;
const note=(p,v,t0,t1,ch=0)=>({p,v,t0,t1,ch});

test('event-slice metrics have analytical values and exclude drums from HCR/velocity',()=>{
 const p={tracks:[{drum:false,notes:[note(60,80,0,1),note(60,80,2,3)]},{drum:false,notes:[note(61,100,0,1)]},{drum:true,notes:[note(66,127,0,1,9)]}]};
 const m=computeMetrics(p);
 assert.equal(m.hcr,100);assert.equal(m.poly,2);assert.equal(m.rep1,100);
 assert.ok(Math.abs(m.velStd-Math.sqrt(800/9))<1e-9);
 const empty=computeMetrics({tracks:[]});for(const value of Object.values(empty))assert.equal(value,0);
});
test('HCR and polyphony weight elapsed time and omit silent gaps',()=>{
 const m=computeMetrics({tracks:[{notes:[note(60,90,0,1),note(60,90,10,13)]},{notes:[note(61,90,0,1),note(64,90,10,13)]}]});
 assert.equal(m.hcr,25);assert.equal(m.poly,2);
});
test('parser retains overlapping same-pitch notes and follows tempo changes',()=>{
 const p=parseMidi(midi([[0,255,81,3,7,161,32,0,0x90,60,80,0x81,0x70,0x90,60,90,0x81,0x70,0x80,60,0,0,255,81,3,15,66,64,0x83,0x60,0x80,60,0,0,255,47,0]]));
 assert.equal(p.tracks[0].notes.length,2);assert.equal(p.tracks[0].notes[0].t1,.5);assert.equal(p.tracks[0].notes[1].t1,1.5);
 assert.throws(()=>parseMidi(new ArrayBuffer(4)));
});
test('shared-channel tracks get independent virtual MIDI ports without altering source bytes',()=>{
 const source=midi([60,64].map(p=>[0,0xc0,0,0,0x90,p,100,0x83,0x60,0x80,p,0,0,255,47,0]));
 const before=Buffer.from(source).toString('hex'),p=parseMidi(source);preparePlayback(p,source);
 assert.equal(p.tracks[0].notes[0].ch,0);assert.equal(p.tracks[1].notes[0].ch,16);assert.ok(p.playbackBinary.byteLength);
 assert.equal(Buffer.from(source).toString('hex'),before);
});
test('all 34 shipped MIDI files parse and produce finite metrics',()=>{
 const songs=JSON.parse(fs.readFileSync(path.join(root,'assets/manifest.json'),'utf8'));
 assert.equal(songs.length,34);
 for(const song of songs){const p=parseMidi(binary('assets/mids/'+song.id));assert.ok(p.duration>0,song.id);assert.equal(p.tracks.length,song.tracks.length,song.id);for(const value of Object.values(computeMetrics(p)))assert.ok(Number.isFinite(value),song.id);}
});
test('offline demo generation is reproducible and produces playable multi-track MIDI',async()=>{
 const songs=JSON.parse(fs.readFileSync(path.join(root,'assets/manifest.json'),'utf8'));
 const params={bpm:108,key:5,energy:1.15,seed:1234,tier:'short',phrases:8,instruments:null};
 const context={songs,parseMidi,getBinary:async id=>binary('assets/mids/'+id)};
 const a=await demoGenerate(params,context),b=await demoGenerate(params,context);
 assert.deepEqual(Buffer.from(a.buffer),Buffer.from(b.buffer));
 const p=parseMidi(a.buffer.buffer.slice(a.buffer.byteOffset,a.buffer.byteOffset+a.buffer.byteLength));assert.ok(p.tracks.length>=2);assert.ok(p.duration>30);
});
test('DOM references resolve and bilingual dictionaries have matching keys and placeholders',()=>{
 const html=fs.readFileSync(path.join(root,'index.html'),'utf8'),ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);assert.equal(ids.length,new Set(ids).size);
 const sources=fs.readdirSync(path.join(root,'src')).filter(f=>f.endsWith('.js')).map(f=>fs.readFileSync(path.join(root,'src',f),'utf8')).join('\n');
 for(const m of sources.matchAll(/\$\(['"]([\w-]+)['"]\)/g))assert.ok(ids.includes(m[1]),'Missing DOM ID '+m[1]);
 const i18n=fs.readFileSync(path.join(root,'src/i18n.js'),'utf8').replace(/\bexport /g,'');
 const dict=vm.runInNewContext(i18n+'\nDICT;',{navigator:{language:'en'}});
 assert.deepEqual(Object.keys(dict.zh).sort(),Object.keys(dict.en).sort());
 for(const key of Object.keys(dict.zh)){
  assert.deepEqual([...dict.zh[key].matchAll(/\{(\w+)\}/g)].map(m=>m[1]).sort(),[...dict.en[key].matchAll(/\{(\w+)\}/g)].map(m=>m[1]).sort(),key);
  assert.ok(!dict.zh[key].includes('???'),key);
 }
 for(const m of html.matchAll(/data-i18n(?:-title|-ph|-aria)?="([\w.]+)"/g))assert.ok(dict.zh[m[1]]&&dict.en[m[1]],'Missing translation '+m[1]);
});

test('light-only startup ignores cached dark mode and retains the acoustic paper artwork',()=>{
 const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
 const css=fs.readFileSync(path.join(root,'assets/style.css'),'utf8');
 const app=fs.readFileSync(path.join(root,'src/app.js'),'utf8');
 // A previously saved preference must never change the initial light presentation.
 const document={documentElement:{dataset:{}}};
 for(const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)){
  if(script[1].trim())vm.runInNewContext(script[1],{document,localStorage:{getItem:()=> 'dark'}});
 }
 assert.notEqual(document.documentElement.dataset.theme,'dark');
 assert.doesNotMatch(html+app,/themeBtn|midi_theme/);
 assert.doesNotMatch(css,/data-theme|color-scheme:\s*dark/);
 assert.match(css,/color-scheme:\s*light/);
 assert.match(html,/<meta name="theme-color" content="#f8faff"/);
 for(const attribute of ['property="og:image"','name="twitter:image"']){
  assert.ok(html.includes(`<meta ${attribute} content="assets/img/hero_acoustic_banner.jpg"`));
 }
 assert.match(css,/\.paper-banner\s*\{[^}]*hero_acoustic_banner\.jpg/);
 assert.match(html,/src="assets\/img\/thermoarr_pipeline_art\.jpg"/);
 for(const image of ['hero_acoustic_banner.jpg','thermoarr_pipeline_art.jpg'])assert.ok(fs.statSync(path.join(root,'assets/img',image)).size>0);
});


test('offline WAV rendering keeps muted virtual tracks silent and writes audible stereo PCM',async()=>{
 const previousFetch=globalThis.fetch,previousOffline=globalThis.OfflineAudioContext;
 globalThis.fetch=async()=>({ok:true,arrayBuffer:async()=>binary('assets/TimGM6mb.sf2')});
 globalThis.OfflineAudioContext=class {
  createBuffer(numberOfChannels,length,sampleRate){
   const channels=Array.from({length:numberOfChannels},()=>new Float32Array(length));
   return {numberOfChannels,sampleRate,length,getChannelData:i=>channels[i]};
  }
 };
 try {
  const source=midi([60,64].map(p=>[0,0xc0,0,0,0x90,p,100,0x83,0x60,0x80,p,0,0,255,47,0]));
  const p=parseMidi(source);preparePlayback(p,source);
  const hasAudio=async muted=>{
   const channels=new Map([[0,{muted,volume:100}],[16,{muted:true,volume:100}]]);
   const wav=await renderWav({binary:p.playbackBinary,duration:p.duration,rate:1,channels});
   const data=Buffer.from(await wav.arrayBuffer());assert.equal(data.toString('ascii',0,4),'RIFF');assert.equal(data.toString('ascii',8,12),'WAVE');
   let at=12;while(at+8<data.length){const size=data.readUInt32LE(at+4);if(data.toString('ascii',at,at+4)==='data')return data.subarray(at+8,at+8+size).some(x=>x!==0);at+=8+size+(size%2);}
   throw new Error('Missing WAV data chunk');
  };
  assert.equal(await hasAudio(false),true);assert.equal(await hasAudio(true),false);
 }finally{globalThis.fetch=previousFetch;globalThis.OfflineAudioContext=previousOffline;}
});


test('format-0 mixed percussion tracks retain tonal notes in metrics',()=>{
 const p=parseMidi(midi([[0,0x90,60,80,0,0x90,61,100,0,0x99,66,127,0x83,0x60,0x80,60,0,0,0x80,61,0,0,0x89,66,0,0,255,47,0]]));
 assert.equal(p.tracks.length,1);assert.equal(p.tracks[0].drum,false);
 const m=computeMetrics(p);assert.equal(m.hcr,100);assert.equal(m.velStd,10);assert.equal(m.poly,3);
});
