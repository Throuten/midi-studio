import { t } from './i18n.js';
import { audioBufferToWav } from 'spessasynth_lib';
import { BasicMIDI, MIDIMessage, SoundBankLoader, SpessaSynthProcessor, SpessaSynthSequencer } from 'spessasynth_core';

/**
 * Verified against installed SpessaSynth 4.4.x declarations and source maps:
 * WorkletSynthesizer.startOfflineRender must be the first message; Chromium may
 * ignore OfflineAudioContext worklet messages. Use the same underlying processor
 * directly, processing 128-sample quanta into an offline stereo AudioBuffer.
 * This also avoids a second live AudioContext and never disturbs playback.
 */
export async function renderWav({ binary, duration, rate=1, channels=new Map(), onProgress=()=>{} }) {
  const sampleRate=44100, length=Math.ceil((duration/rate+2)*sampleRate);
  if (!Number.isFinite(length)||length<=0||length>sampleRate*1800) throw new Error(t('ui.wavDuration'));
  const Offline=globalThis.OfflineAudioContext||globalThis.webkitOfflineAudioContext;
  if(!Offline)throw new Error(t('ui.offlineUnsupported'));
  const context=new Offline(2,length,sampleRate), audio=context.createBuffer(2,length,sampleRate);
  if(channels.size && [...channels.values()].every(s=>s.muted||s.volume===0)){onProgress(1);return audioBufferToWav(audio);}
  const response=await fetch('assets/TimGM6mb.sf2');if(!response.ok)throw new Error('SoundFont HTTP '+response.status);
  const bank=SoundBankLoader.fromArrayBuffer(await response.arrayBuffer());
  const midi=BasicMIDI.fromArrayBuffer(binary.slice(0));
  for(const track of midi.tracks){
    const offset=midi.portChannelOffsetMap[track.port]??0;
    track.events=track.events.filter(e=>{
      const ch=e.statusByte&15,kind=e.statusByte&240,setting=channels.get(ch+offset);
      if(!setting)return true;
      if((kind===0x90||kind===0x80)&&setting.muted)return false;
      if(kind===0xb0&&e.data[0]===7)e.data[1]=setting.volume;
      return true;
    });
    const initial=[];
    for(const ch of track.channels){const setting=channels.get(ch+offset);if(setting)initial.push(new MIDIMessage(0,0xb0|ch,new Uint8Array([7,setting.muted?0:setting.volume])));}
    // Keep MIDI-port meta events before the initial channel messages.
    const at=track.events.findIndex(e=>e.ticks>0||e.statusByte>=0x80);
    track.events.splice(at<0?track.events.length:at,0,...initial);
  }
  // Filtering/inserting events invalidates BasicMIDI timeline indices.
  midi.flush();
  const synth=new SpessaSynthProcessor(sampleRate,{eventsEnabled:false});
  try{
    await synth.ready;synth.soundBankManager.addSoundBank(bank,'gm');
    const seq=new SpessaSynthSequencer(synth);seq.loadNewSongList([midi]);seq.loopCount=0;seq.playbackRate=rate;seq.skipToFirstNoteOn=false;seq.play();
    const left=audio.getChannelData(0),right=audio.getChannelData(1);let lastYield=performance.now();
    for(let offset=0;offset<length;offset+=128){
      seq.processTick();synth.process(left,right,offset,Math.min(128,length-offset));
      if(performance.now()-lastYield>24){onProgress(offset/length);await new Promise(resolve=>setTimeout(resolve,0));lastYield=performance.now();}
    }
    onProgress(1);return audioBufferToWav(audio);
  }finally{synth.destroy();}
}
