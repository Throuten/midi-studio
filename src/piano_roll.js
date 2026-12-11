import { t } from './i18n.js';
const $ = id => document.getElementById(id);
const names = ['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
const form = ['intro','verse','pre','chorus1','chorus2','climax1','climax2','outro'];

/** One shared time transform keeps the energy strip, notes and velocity stems aligned. */
export class PianoRoll {
  constructor({state, roll, palette, seek, loop, trackName}) {
    Object.assign(this,{state,roll,palette,seek,loop,trackName,zoom:1,follow:true,offset:0,hits:[],phrases:[],energy:[]});
  }
  setup() {
    this.scroll=$('timelineScroll');
    new ResizeObserver(()=>this.resize()).observe($('rollWrap'));
    this.scroll.addEventListener('scroll',()=>{this.offset=this.scroll.scrollLeft;this.draw();});
    const wrap=$('rollWrap'); let scrubbing=false;
    wrap.addEventListener('pointerdown',e=>{
      if(!this.state.parsed||e.button!==0||e.offsetX<42)return;
      scrubbing=true;wrap.setPointerCapture(e.pointerId);this.seek(this.timeAt(e));
    });
    wrap.addEventListener('pointermove',e=>{
      if(scrubbing){this.seek(this.timeAt(e));return;}
      const r=wrap.getBoundingClientRect(), x=e.clientX-r.left,y=e.clientY-r.top;
      const hit=this.hits.findLast ? this.hits.findLast(n=>x>=n.x&&x<=n.x+n.w&&y>=n.y&&y<=n.y+n.h) : [...this.hits].reverse().find(n=>x>=n.x&&x<=n.x+n.w&&y>=n.y&&y<=n.y+n.h);
      if(!hit){$('noteInspector').textContent=t('ui.inspect');return;}
      const {note:n,track}=hit, p=this.state.parsed;
      const tick=n.tick0??n.t0*p.bpm/60*p.division, barTicks=p.division*(p.numerator||4)*4/(p.denominator||4);
      $('noteInspector').textContent=t('ui.note',{pos:t('ui.position',{bar:Math.floor(tick/barTicks)+1,beat:(tick%barTicks/(p.division*4/(p.denominator||4))+1).toFixed(1)}),pitch:names[n.p%12]+(Math.floor(n.p/12)-1),vel:n.v,dur:(n.t1-n.t0).toFixed(2),track});
    });
    const stop=()=>{scrubbing=false;};
    wrap.addEventListener('pointerup',stop);wrap.addEventListener('pointercancel',stop);
    wrap.addEventListener('pointerleave',()=>{if(!scrubbing)$('noteInspector').textContent=t('ui.inspect');});
    const wheel=e=>{
      if(e.ctrlKey){e.preventDefault();this.setZoom(this.zoom*(e.deltaY<0?2:.5));}
      else if(e.deltaX || (e.shiftKey&&e.deltaY)){e.preventDefault();this.scroll.scrollLeft+=e.deltaX||e.deltaY;}
    };
    for(const id of ['rollWrap','energyCanvas','velocityCanvas'])$(id).addEventListener('wheel',wheel,{passive:false});
    $('phraseButtons').addEventListener('click',e=>{
      const b=e.target.closest('[data-phrase]');if(!b)return;
      const ph=this.phrases[Number(b.dataset.phrase)];if(!ph)return;
      if(e.shiftKey)this.loop(ph.start,ph.end);this.seek(ph.start);
    });
    this.resize();
  }
  get gw(){return Math.max(1,this.roll.w-54);}
  x(time){return 42+time/(this.state.parsed?.duration||1)*this.gw*this.zoom-this.offset;}
  timeAt(e){const r=$('rollWrap').getBoundingClientRect();return Math.max(0,Math.min(this.state.parsed.duration,(e.clientX-r.left-42+this.offset)/(this.gw*this.zoom)*this.state.parsed.duration));}
  setZoom(z){
    const prev=this.zoom;this.zoom=Math.max(1,Math.min(8,z));
    $('zoomLabel').textContent=this.zoom+'×';
    $('timelineSpace').style.width=(this.gw*this.zoom+12)+'px';
    this.scroll.scrollLeft=(this.offset+this.gw/2)/prev*this.zoom-this.gw/2;
    this.offset=this.scroll.scrollLeft;this.draw();
  }
  resize(){
    const box=$('rollWrap'),w=box.clientWidth,h=box.clientHeight;if(!w||!h)return;
    Object.assign(this.roll,{w,h,dpr:Math.min(devicePixelRatio||1,2)});
    for(const [id,height] of [['roll',h],['energyCanvas',64],['velocityCanvas',54]]){
      const c=$(id);c.width=Math.round(w*this.roll.dpr);c.height=Math.round(height*this.roll.dpr);
      // CSS owns the roll's display size so resizing cannot pin its flex height.
      if(id!=='roll'){c.style.width=w+'px';c.style.height=height+'px';}
    }
    $('timelineSpace').style.width=(this.gw*this.zoom+12)+'px';
    this.draw();
  }
  analyze(parsed){
    const barTicks=parsed.division*(parsed.numerator||4)*4/(parsed.denominator||4);
    const bars=Math.max(1,Math.ceil(parsed.endTick/barTicks));
    const sec=tick=>parsed.tickToSec(tick);
    this.energy=Array.from({length:bars},(_,b)=>({start:sec(b*barTicks),end:Math.min(parsed.duration,sec((b+1)*barTicks)),value:0}));
    for(const tr of parsed.tracks)for(const n of tr.notes){
      const a=Math.max(0,Math.floor(n.tick0/barTicks)),b=Math.min(bars-1,Math.floor(n.tick1/barTicks));
      for(let i=a;i<=b;i++){const bar=this.energy[i],overlap=Math.max(0,Math.min(n.t1,bar.end)-Math.max(n.t0,bar.start));bar.value+=overlap*n.v/127/Math.max(.001,bar.end-bar.start);}
    }
    const max=Math.max(...this.energy.map(x=>x.value),1);this.energy.forEach(x=>x.value/=max);
    const count=Math.ceil(bars/4);
    this.phrases=Array.from({length:count},(_,i)=>({start:sec(i*4*barTicks),end:Math.min(parsed.duration,sec((i+1)*4*barTicks)),name:form[Math.min(7,Math.floor(i/count*8))]}));
    this.offset=0;this.scroll.scrollLeft=0;this.localize();
  }
  localize(){
    $('phraseButtons').innerHTML=this.phrases.map((p,i)=>`<button data-phrase="${i}" title="${t('phrase.tip',{name:t('phrase.'+p.name),start:this.format(p.start),end:this.format(p.end)})}">${t('phrase.'+p.name)}</button>`).join('');
    this.draw();
  }
  format(s){return Math.floor(s/60)+':'+String(Math.floor(s%60)).padStart(2,'0');}
  audible(i){return this.state.stage>=3||i<this.state.stage;}
  muted(tr,i){const ch=tr.notes[0]?.ch??tr.ch;return !this.audible(i)||(this.state.solo!==null?this.state.solo!==ch:this.state.muted.has(ch));}
  colors(){
    const css=getComputedStyle(document.documentElement),v=name=>css.getPropertyValue(name).trim();
    return {bg:v('--roll-bg'),row:v('--roll-row'),grid:v('--roll-grid'),text:v('--roll-label'),accent:v('--navy'),white:v('--key-white'),black:v('--key-black'),divider:v('--key-divider')};
  }
  context(id,h){const c=$(id).getContext('2d');c.setTransform(this.roll.dpr,0,0,this.roll.dpr,0,0);c.clearRect(0,0,this.roll.w,h);return c;}
  region(c,h){const {loopA:a,loopB:b}=this.state;if(a!==null){const x=this.x(a);c.fillStyle='#d9770618';if(b!==null)c.fillRect(x,0,this.x(b)-x,h);c.fillStyle='#d97706';c.fillRect(x,0,1,h);if(b!==null)c.fillRect(this.x(b),0,1,h);}}
  draw(){
    const {w,h}=this.roll;if(!w||!h)return;
    const colors=this.colors(),p=this.state.parsed,c=this.context('roll',h),ec=this.context('energyCanvas',64),vc=this.context('velocityCanvas',54);
    for(const [ctx,height]of [[c,h],[ec,64],[vc,54]]){ctx.fillStyle=colors.bg;ctx.fillRect(0,0,w,height);}
    if(!p)return;
    if(this.follow&&this.zoom>1&&this.state.playing){const x=this.x(this.roll.playT);if(x>w-70||x<42){this.scroll.scrollLeft=Math.max(0,this.roll.playT/p.duration*this.gw*this.zoom-this.gw*.28);this.offset=this.scroll.scrollLeft;}}
    const top=8,bottom=18,rows=this.roll.hi-this.roll.lo+1,rowH=(h-top-bottom)/rows;
    const y=pitch=>top+(this.roll.hi-pitch)*rowH;
    c.save();c.beginPath();c.rect(42,0,w-42,h);c.clip();
    for(let pitch=this.roll.lo;pitch<=this.roll.hi;pitch++){
      if([1,3,6,8,10].includes(pitch%12)){c.fillStyle=colors.row;c.fillRect(42,y(pitch),w-42,rowH);}
      if(pitch%12===0){c.fillStyle=colors.grid;c.fillRect(42,y(pitch)+rowH,w-42,1);}
    }
    const visibleStart=Math.max(0,(this.offset/this.gw/this.zoom)*p.duration),visibleEnd=visibleStart+p.duration/this.zoom;
    const beatTicks=p.division*4/(p.denominator||4),barTicks=beatTicks*(p.numerator||4);
    for(let b=0;b<this.energy.length;b++){
      // Use MIDI ticks so beat lines stay correct through tempo changes.
      c.fillStyle=colors.grid;
      for(let beat=1;beat<(p.numerator||4);beat++){
        const tick=b*barTicks+beat*beatTicks;
        if(tick>=p.endTick)break;
        const x=this.x(p.tickToSec(tick));
        if(x>=42&&x<w&&this.x(p.tickToSec(tick+beatTicks))-x>=8)c.fillRect(Math.round(x),top,.5,h-top-bottom);
      }
      const x=Math.round(this.x(this.energy[b].start));if(x<42||x>w)continue;
      c.fillStyle=colors.grid;c.fillRect(x,top,1,h-top-bottom);
      if(this.gw*this.zoom/this.energy.length>23||b%4===0){c.fillStyle=colors.text;c.font='9px monospace';c.fillText(String(b+1),x+3,h-4);}
    }
    this.region(c,h);this.hits=[];const sounding=new Map();
    for(let i=0;i<p.tracks.length;i++){
      const tr=p.tracks[i],muted=this.muted(tr,i),focused=this.state.focus===null||this.state.focus===i,color=this.palette[i%this.palette.length];
      for(const n of tr.notes){
        if(!muted&&n.t0<=this.roll.playT&&n.t1>this.roll.playT&&this.state.playing)sounding.set(n.p,color);
        if(n.t0>visibleEnd||n.t1<visibleStart||n.p<this.roll.lo||n.p>this.roll.hi)continue;
        const x=this.x(n.t0),nw=Math.max(2,this.x(n.t1)-x),nh=Math.max(2,rowH*(i===0?.78:.58)),ny=y(n.p)+(rowH-nh)/2;
        c.globalAlpha=(muted?.14:focused?.82+n.v/706:.12);c.fillStyle=color;
        c.fillRect(x,ny,nw,nh);
        if(focused)this.hits.push({x:Math.max(42,x),y:y(n.p),w:nw-Math.max(0,42-x),h:rowH,note:n,track:this.trackName(tr,i)});
      }
    }
    c.globalAlpha=1;c.shadowBlur=0;c.fillStyle=colors.accent;c.fillRect(this.x(this.roll.playT),top,1.5,h-top-bottom);c.restore();
    // The keyboard stays pinned while the musical timeline scrolls.
    for(let pitch=this.roll.lo;pitch<=this.roll.hi;pitch++){
      const black=[1,3,6,8,10].includes(pitch%12),yy=y(pitch);
      c.fillStyle=colors.white;c.fillRect(0,yy,41,rowH);
      if(black){c.fillStyle=colors.black;c.fillRect(0,yy,28,rowH);}
      if(sounding.has(pitch)){c.fillStyle=sounding.get(pitch);c.fillRect(0,yy,black?28:41,rowH);}
      c.fillStyle=colors.divider;c.fillRect(0,yy+rowH-.5,41,.5);
      if(pitch%12===0){
        // Keep octave labels legible even while the key is lit in a track color.
        c.fillStyle=colors.white;c.fillRect(25,yy,16,rowH-.5);
        c.fillStyle=colors.text;c.font='8px monospace';c.fillText('C'+(pitch/12-1),26,yy+Math.max(6,rowH*.8));
      }
    }
    c.fillStyle=colors.divider;c.fillRect(41,0,1,h);
    ec.save();ec.beginPath();ec.rect(42,0,w-42,64);ec.clip();this.region(ec,64);
    const points=this.energy.map(b=>({x:this.x((b.start+b.end)/2),y:60-b.value*33}));
    const arc=()=>{
      ec.beginPath();ec.moveTo(this.x(0),points[0]?.y??60);
      for(let i=0;i<points.length;i++){const a=points[i],next=points[i+1]||a;ec.quadraticCurveTo(a.x,a.y,(a.x+next.x)/2,(a.y+next.y)/2);}
      ec.lineTo(this.x(p.duration),points[points.length-1]?.y??60);
    };
    arc();ec.lineTo(this.x(p.duration),62);ec.lineTo(this.x(0),62);ec.closePath();
    const gradient=ec.createLinearGradient(0,22,0,64);gradient.addColorStop(0,'#db277740');gradient.addColorStop(.65,'#db27771a');gradient.addColorStop(1,'#6366f10d');ec.fillStyle=gradient;ec.fill();
    arc();ec.strokeStyle='#db2777';ec.lineWidth=1.75;ec.stroke();
    ec.fillStyle=colors.accent;ec.fillRect(this.x(this.roll.playT),20,1,44);ec.restore();
    ec.fillStyle=colors.text;ec.font='8px monospace';ec.fillText(t('ui.energyCanvas'),3,48);
    for(const el of $('phraseButtons').children){const ph=this.phrases[Number(el.dataset.phrase)],x=this.x(ph.start);el.style.left=(x-42)+'px';el.style.width=Math.max(1,this.x(ph.end)-x)+'px';el.classList.toggle('current',this.roll.playT>=ph.start&&this.roll.playT<ph.end);}
    vc.save();vc.beginPath();vc.rect(42,0,w-42,54);vc.clip();
    for(const v of [0,64,127]){const yy=51-v/127*46;vc.fillStyle=colors.grid;vc.fillRect(42,Math.round(yy),w-42,1);}
    this.region(vc,54);
    if(!$('velocityWrap').classList.contains('hide'))for(let i=0;i<p.tracks.length;i++){
      const tr=p.tracks[i];if(this.muted(tr,i)||(this.state.focus!==null&&this.state.focus!==i))continue;
      vc.fillStyle=this.palette[i%this.palette.length];vc.globalAlpha=.95;
      for(const n of tr.notes){if(n.t0<visibleStart)continue;if(n.t0>visibleEnd)break;const x=this.x(n.t0);vc.fillRect(x,51-n.v/127*46,1.5,n.v/127*46);}
    }
    vc.globalAlpha=1;vc.fillStyle=colors.accent;vc.fillRect(this.x(this.roll.playT),0,1,54);vc.restore();vc.fillStyle=colors.text;vc.font='8px monospace';vc.fillText('127',10,10);vc.fillText('64',15,31);vc.fillText('0',20,51);
  }
}
