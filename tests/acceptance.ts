import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, framedDamage, frameSpans, has, read, rows, score, venueInput, wire } from './fixtures.js';
import { readReel, readWindow } from '../src/io/store.js';
import { handoff, verify } from '../src/desk/handoff.js';
import { trace } from '../src/desk/trace.js';
import { venue } from '../src/desk/venue.js';
import { simulate } from '../src/score/timeline.js';
import { damage } from '../src/reel/forensics.js';
import { type Intent } from '../src/score/event.js';

const dir=await mkdtemp(join(tmpdir(),'tour-open-accept-'));
try {
  const room=join(dir,'hall.json');
  const healthy=join(dir,'healthy.tcd');
  const damaged=join(dir,'damaged.tcd');
  const packet=join(dir,'old.json');
  const finale=join(dir,'finale.json');
  const eventLog=join(dir,'original.jsonl');
  const rehearsal=join(dir,'rehearsal.tcd');
  const source=score();
  await writeFile(room,JSON.stringify(venueInput));
  await writeFile(eventLog,source.map(r=>JSON.stringify(r)).join('\n')+'\n');
  await writeFile(damaged,framedDamage(source,2));
  await writeFile(rehearsal,wire(score('rehearsal')));
  cli(['encode',eventLog,healthy]);
  const split=cli(['inspect',damaged,'--chunk','1']);
  const whole=cli(['inspect',damaged,'--chunk','4096']);
  assert.deepEqual(split,whole);
  const held=cli(['issue',damaged,room,'opening',packet],1);
  assert.equal(held.code,'handoff-blocked');
  assert.equal(cli(['issue',rehearsal,room,'opening',packet],1).code,'handoff-blocked');
  const normal=cli(['issue',healthy,room,'opening',packet]);
  const good=cli(['issue',damaged,room,'finale',finale]);
  assert.equal(cli(['verify',healthy,room,packet]).digest,normal.digest);
  assert.equal(cli(['verify',damaged,room,finale]).digest,good.digest);
  assert.equal(cli(['verify',damaged,room,packet],1).code,'source-changed');
  const preview=cli(['preview',damaged,room,'opening','--at','250']);
  assert.equal(preview.status,'held');
  assert.ok(preview.sockets.every((row:{level:number})=>row.level===0));

  // 小卷的紧凑编码：逐字节读与整块读一致，签发与复核照旧
  const smallCompact=join(dir,'small-compact.tcd');
  const smallPacket=join(dir,'small-opening.json');
  cli(['compact',eventLog,smallCompact]);
  assert.deepEqual(cli(['inspect',smallCompact,'--chunk','1']),cli(['inspect',smallCompact,'--chunk','4096']));
  const smallIssued=cli(['issue',smallCompact,room,'opening',smallPacket]);
  assert.equal(cli(['verify',smallCompact,room,smallPacket]).digest,smallIssued.digest);

  // 确定性合成卷：一万次毫秒提示、五个节目、中间一段末尾缺损
  const megaLanes=[
    {id:'spot-a',category:'light',safe:10},
    {id:'spot-b',category:'light',safe:20},
    {id:'deck-a',category:'audio',safe:0},
    {id:'deck-b',category:'audio',safe:5},
  ] as const;
  const programs=['alpha','bravo','charlie','delta','echo'];
  const duration=2100;
  const cuesPerProgram=2000;
  const intents:Intent[]=[{kind:'open',show:'mega-tour',revision:7,mode:'performance',
    lanes:megaLanes.map(l=>({...l}))}];
  for (const [p,program] of programs.entries()) {
    intents.push({kind:'part',program,duration});
    for (let i=0;i<cuesPerProgram;i++) {
      intents.push({kind:'cue',program,at:i,lane:megaLanes[(i+p)%megaLanes.length]!.id,
        level:(i*37+p*113)%1001,fade:(i*7)%5});
    }
    intents.push({kind:'end',program});
  }
  const digests=new Map(read(wire(rows(intents))).chapters.map(c=>[c.name,c.programDigest!]));
  for (const program of programs) intents.push({kind:'check',program,reviewer:'yan',digest:digests.get(program)!});
  intents.push({kind:'close',operator:'zhao'});
  const megaEvents=rows(intents);
  assert.equal(megaEvents.filter(e=>e.kind==='cue').length,10000);

  const megaRows=join(dir,'mega.jsonl');
  const megaOld=join(dir,'mega-old.tcd');
  const megaCompact=join(dir,'mega-compact.tcd');
  const megaDamaged=join(dir,'mega-damaged.tcd');
  const megaRoom=join(dir,'mega-hall.json');
  const megaPacket=join(dir,'mega-delta.json');
  const megaVenueInput={
    format:'cue-venue/1',venue:'mega-hall',revision:1,
    outputs:[
      {socket:'spot-a-out',category:'light',ceiling:1000},
      {socket:'spot-b-out',category:'light',ceiling:1000},
      {socket:'deck-a-out',category:'audio',ceiling:1000},
      {socket:'deck-b-out',category:'audio',ceiling:1000},
    ],
    connections:[
      {lane:'spot-a',socket:'spot-a-out'},{lane:'spot-b',socket:'spot-b-out'},
      {lane:'deck-a',socket:'deck-a-out'},{lane:'deck-b',socket:'deck-b-out'},
    ],
  };
  await writeFile(megaRows,megaEvents.map(r=>JSON.stringify(r)).join('\n')+'\n');
  await writeFile(megaRoom,JSON.stringify(megaVenueInput));
  assert.equal(cli(['encode',megaRows,megaOld]).frames,megaEvents.length);
  assert.equal(cli(['compact',megaRows,megaCompact]).frames,22);

  const oldBytes=await readFile(megaOld);
  const compactBytes=await readFile(megaCompact);
  const compactSpans=frameSpans(compactBytes);
  const segmentSpans=compactSpans.filter(s=>s.kind===3);
  assert.equal(segmentSpans.length,5);
  const damagedBytes=Buffer.from(compactBytes);
  const middle=segmentSpans[2]!;
  damagedBytes[middle.until-2]=(damagedBytes[middle.until-2]!+0x5a)&255;
  await writeFile(megaDamaged,damagedBytes);

  const oldReport=await readReel(megaOld);
  const cleanReport=await readReel(megaCompact);
  const damagedReport=await readReel(megaDamaged,13);
  assert.deepEqual(damagedReport.chapters.map(c=>c.hazards.length?'held':'clean'),
    ['clean','clean','held','clean','clean']);
  assert.equal(damagedReport.chapters[2]!.actions.length,0);

  // 紧凑成品保持原逐路刻度及绝对时间
  for (const i of [0,1,3,4]) {
    assert.equal(damagedReport.chapters[i]!.actions.length,cuesPerProgram);
    assert.equal(damagedReport.chapters[i]!.actions[0]!.event.at,0);
    assert.equal(damagedReport.chapters[i]!.programDigest,oldReport.chapters[i]!.programDigest);
    assert.deepEqual(damagedReport.chapters[i]!.actions.map(a=>a.event),
      oldReport.chapters[i]!.actions.map(a=>a.event));
  }
  for (const at of [0,1,7,999,1500,1999,2003,2099]) {
    const expected=simulate(oldReport.show!.lanes,oldReport.chapters[3]!,at);
    const actual=simulate(damagedReport.show!.lanes,damagedReport.chapters[3]!,at);
    assert.deepEqual(actual.output,expected.output);
    assert.deepEqual(actual.applied,expected.applied);
  }

  // 干净部分的编码总字节不超过同内容旧编码的 65%
  const oldSpans=frameSpans(oldBytes);
  const clean=[0,1,3,4];
  const total=(spans:{from:number;until:number}[])=>spans.reduce((n,s)=>n+s.until-s.from,0);
  const oldClean=total(clean.flatMap(p=>oldSpans.slice(1+p*2003,1+(p+1)*2003)));
  const compactClean=total(clean.flatMap(p=>compactSpans.slice(1+p*4,1+(p+1)*4)));
  assert.ok(compactClean*20<=oldClean*13,`紧凑干净部分 ${compactClean} 超过旧编码 ${oldClean} 的 65%`);

  // 损坏定位：中段待核，其余节目段干净
  const scene=damage(damagedReport);
  assert.deepEqual(scene.sections.map(s=>s.status),['clean','clean','held','clean','clean']);

  // 新交台件追到压缩段里的原部位
  const sheet=venue(megaVenueInput);
  const issued=handoff(damagedReport,sheet,'delta');
  const deltaSegment=segmentSpans[3]!;
  assert.ok(issued.actions.every(a=>a.origin.from>=deltaSegment.from && a.origin.until<=deltaSegment.until));
  assert.equal(verify(damagedReport,sheet,issued).digest,issued.digest);
  const located=trace(damagedReport,'delta');
  const cueRows=located.rows.filter(r=>r.kind==='cue');
  assert.equal(cueRows.length,cuesPerProgram);
  assert.ok(cueRows.every(r=>r.from>=deltaSegment.from && r.until<=deltaSegment.until));
  const excerpt=await readWindow(megaDamaged,cueRows[0]!.from,cueRows[0]!.until);
  assert.deepEqual(excerpt,compactBytes.subarray(cueRows[0]!.from,cueRows[0]!.until));
  assert.throws(()=>handoff(damagedReport,sheet,'charlie'),has('handoff-blocked'));

  // 旧交台件保持有效，且只认原卷
  const oldPacket=handoff(oldReport,sheet,'delta');
  assert.equal(verify(oldReport,sheet,oldPacket).digest,oldPacket.digest);
  assert.throws(()=>verify(cleanReport,sheet,oldPacket),has('source-changed'));

  // 命令行层面签发与复核
  const made=cli(['issue',megaDamaged,megaRoom,'delta',megaPacket]);
  assert.equal(cli(['verify',megaDamaged,megaRoom,megaPacket]).digest,made.digest);
  assert.equal(cli(['issue',megaDamaged,megaRoom,'charlie',join(dir,'mega-charlie.json')],1).code,'handoff-blocked');

  console.log(JSON.stringify({verified:true,healthyProgram:normal.program,unaffectedProgram:good.program,
    affectedProgram:'opening',blocked:held.code,checks:'original-replay-and-damage-isolation',
    compact:{programs:programs.length,cues:10000,heldProgram:'charlie',cleanPrograms:['alpha','bravo','delta','echo'],
      oldCleanBytes:oldClean,compactCleanBytes:compactClean,
      ratio:Number((compactClean/oldClean).toFixed(4)),limit:0.65,
      tracedProgram:made.program,oldPacketStillValid:true}}));
} finally {
  await rm(dir,{recursive:true,force:true});
}
