import { BasicMIDI, MIDIMessage } from 'spessasynth_core';

/** Isolate shared MIDI channels on virtual ports so live stage/mixer controls
 * remain independent even when an imported file puts several tracks on ch 0.
 * Original download bytes stay untouched. Non-note controllers are mirrored to
 * every owner of their source channel to preserve programs, pedals and bends.
 */
export function preparePlayback(parsed, binary) {
  const owners=new Map();let shared=false;
  parsed.tracks.forEach((tr,i)=>{
    for(const ch of new Set(tr.notes.map(n=>n.ch))){if(owners.has(ch)&&owners.get(ch)!==i)shared=true;owners.set(ch,i);}
  });
  if(!shared||!binary)return;
  const midi=BasicMIDI.fromArrayBuffer(binary.slice(0)),controllers=[];
  for(const tr of midi.tracks)for(const e of tr.events){const kind=e.statusByte&240;if(e.statusByte>=0xa0&&e.statusByte<0xf0)controllers.push(e);}
  for(const tr of midi.tracks)tr.events=tr.events.filter(e=>e.statusByte!==0x21&&!(e.statusByte>=0xa0&&e.statusByte<0xf0));
  parsed.tracks.forEach((tr,i)=>{
    const track=midi.tracks[tr.index],channels=new Set(tr.notes.map(n=>n.ch));
    track.events=[new MIDIMessage(0,0x21,new Uint8Array([i])),...track.events,...controllers.filter(e=>channels.has(e.statusByte&15)).map(e=>new MIDIMessage(e.ticks,e.statusByte,e.data.slice()))].sort((a,b)=>a.ticks-b.ticks);
    track.port=i;
    tr.ch=(tr.notes[0]?.ch??tr.ch)+i*16;
    for(const n of tr.notes)n.ch+=i*16;
  });
  midi.flush();parsed.playbackBinary=midi.writeMIDI();
}
