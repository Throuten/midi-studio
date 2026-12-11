/** Event-slice analysis. All ratios are weighted by musical time, never by UI frames. */
export function computeMetrics(parsed) {
  const events = [], velocities = [];
  for (const tr of parsed.tracks) for (const n of tr.notes) {
    if (!(n.t1 > n.t0)) continue;
    const tonal = !tr.drum && n.ch % 16 !== 9;
    events.push({ t: n.t0, d: 1, pc: tonal ? n.p % 12 : -1 });
    events.push({ t: n.t1, d: -1, pc: tonal ? n.p % 12 : -1 });
    if (tonal) velocities.push(n.v);
  }
  events.sort((a,b) => a.t - b.t);
  const pcs = new Int32Array(12);
  let active = 0, tonal = 0, soundingTime = 0, polyTime = 0, pairTime = 0, clashTime = 0, last = 0;
  for (let i=0; i<events.length;) {
    const time = events[i].t, dt = time - last;
    if (active > 0) { soundingTime += dt; polyTime += active * dt; }
    if (tonal > 1) {
      pairTime += tonal * (tonal - 1) / 2 * dt;
      let clashes = 0;
      for (let a=0;a<12;a++) for(let b=a+1;b<12;b++)
        if ([1,6,11].includes(b-a)) clashes += pcs[a] * pcs[b];
      clashTime += clashes * dt;
    }
    while (i<events.length && events[i].t === time) {
      const e=events[i++]; active += e.d;
      if(e.pc>=0) { pcs[e.pc]+=e.d; tonal+=e.d; }
    }
    last=time;
  }
  const mean=velocities.reduce((a,b)=>a+b,0)/(velocities.length||1);
  const velStd=Math.sqrt(velocities.reduce((a,b)=>a+(b-mean)**2,0)/(velocities.length||1));
  const lead=[...(parsed.tracks[0]?.notes||[])].sort((a,b)=>a.t0-b.t0||a.p-b.p);
  let repeated=0; for(let i=1;i<lead.length;i++) if(lead[i].p===lead[i-1].p) repeated++;
  return {hcr: pairTime ? 100*clashTime/pairTime : 0, velStd, poly: soundingTime ? polyTime/soundingTime : 0, rep1: lead.length>1 ? 100*repeated/(lead.length-1) : 0};
}
