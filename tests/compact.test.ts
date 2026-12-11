import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeSegment, encodeSegment, MAX_SEGMENT_ACTIONS } from '../src/reel/compact.js';
import { SegmentEncoder } from '../src/reel/rows.js';
import { HEADER, MAX_SEGMENT_BODY, pack, packSegment, Scanner } from '../src/reel/transport.js';
import { type Action } from '../src/score/timeline.js';
import { type CueEvent, type Intent } from '../src/score/event.js';
import { frameSpans, has, read, rows, score, wire } from './fixtures.js';

function compactWire(events:readonly CueEvent[],width=4096):Buffer {
  const out:Buffer[]=[];
  const encoder=new SegmentEncoder(data=>out.push(data));
  const bytes=Buffer.from(events.map(row=>JSON.stringify(row)).join('\n')+'\n');
  for (let at=0;at<bytes.length;at+=width) encoder.append(bytes.subarray(at,at+width));
  encoder.finish();
  return Buffer.concat(out);
}
function segmentFrames(bytes:Buffer):{from:number;until:number}[] {
  return frameSpans(bytes).filter(span=>span.kind===3);
}
function u32(value:number):Buffer {
  const out=Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

test('紧凑节目段与旧逐帧编码承载同一节目内容',()=>{
  const events=score();
  const oldReport=read(wire(events));
  const compact=compactWire(events);
  assert.ok(compact.length<wire(events).length);
  const report=read(compact);
  assert.ok(report.complete);
  assert.equal(report.chapters.length,2);
  for (const [i,chapter] of report.chapters.entries()) {
    const old=oldReport.chapters[i]!;
    assert.equal(chapter.programDigest,old.programDigest);
    assert.deepEqual(chapter.actions.map(a=>a.event),old.actions.map(a=>a.event));
    assert.deepEqual(chapter.hazards,[]);
    assert.equal(chapter.review?.event.reviewer,'li');
  }
  const segments=segmentFrames(compact);
  assert.equal(segments.length,2);
  for (const chapter of report.chapters) {
    const first=chapter.actions[0]!.origin.from;
    const segment=segments.find(s=>first>=s.from && first<s.until)!;
    for (const action of chapter.actions) {
      assert.ok(action.origin.from>=segment.from+HEADER,'动作起点落在段内');
      assert.ok(action.origin.until<=segment.until,'动作终点落在段内');
    }
    const sorted=[...chapter.actions].sort((a,b)=>a.origin.from-b.origin.from);
    for (let i=1;i<sorted.length;i++) assert.equal(sorted[i]!.origin.from,sorted[i-1]!.origin.until);
  }
  assert.deepEqual(read(compact,1),read(compact,4096));
});

test('同一卷内旧帧与紧凑段可以混排接收',()=>{
  const events=score();
  const pieces:Buffer[]=[];
  for (const event of events.slice(0,8)) pieces.push(pack(event));
  pieces.push(pack(events[8]!));
  pieces.push(packSegment(encodeSegment('finale',1800,[events[9] as Action])));
  pieces.push(pack(events[10]!));
  for (const event of events.slice(11)) pieces.push(pack(event));
  const report=read(Buffer.concat(pieces));
  assert.deepEqual(report.chapters.map(c=>c.hazards),[[],[]]);
  assert.equal(report.chapters[1]!.programDigest,read(wire(events)).chapters[1]!.programDigest);
  assert.equal(report.chapters[1]!.actions.length,1);
  assert.equal(report.chapters[1]!.actions[0]!.event.at,0);
});

test('中间段损坏不波及后续段的独立核对',()=>{
  const events=score();
  const compact=compactWire(events);
  const good=read(compact);
  const segments=segmentFrames(compact);
  const damaged=Buffer.from(compact);
  damaged[segments[0]!.until-2]=(damaged[segments[0]!.until-2]!+1)&255;
  const report=read(damaged,1);
  assert.deepEqual(report.chapters.map(c=>c.hazards.length?'held':'clean'),['held','clean']);
  assert.equal(report.chapters[0]!.actions.length,0);
  assert.ok(report.chapters[0]!.hazards.includes('media-gap'));
  const finale=report.chapters[1]!;
  assert.equal(finale.programDigest,good.chapters[1]!.programDigest);
  assert.equal(finale.actions.length,1);
  assert.deepEqual(finale.actions[0]!.event,good.chapters[1]!.actions[0]!.event);
  assert.ok(finale.actions[0]!.origin.from>=segments[1]!.from);
  assert.ok(finale.actions[0]!.origin.until<=segments[1]!.until);
  assert.deepEqual(report.missing.map(m=>[m.first,m.last]),[[3,7]]);
});

test('段声明总时长与开场不符时该段待核但动作仍落位',()=>{
  const events=score();
  const opening=events.slice(2,7) as Action[];
  const pieces:Buffer[]=[];
  for (const event of events.slice(0,2)) pieces.push(pack(event));
  pieces.push(packSegment(encodeSegment('opening',3001,opening)));
  for (const event of events.slice(7)) pieces.push(pack(event));
  const report=read(Buffer.concat(pieces));
  const chapter=report.chapters[0]!;
  assert.ok(chapter.hazards.includes('segment-duration'));
  assert.equal(chapter.actions.length,5);
  assert.equal(report.chapters[1]!.hazards.length,0);
});

test('错位与畸形的紧凑段只影响所属节目',()=>{
  const events=score();
  const stray=packSegment(encodeSegment('ghost',1800,
    [{kind:'cue',sequence:3,program:'ghost',at:0,lane:'front',level:100,fade:0}]));
  const report=read(Buffer.concat([pack(events[0]!),pack(events[1]!),stray]));
  assert.equal(report.issues[0]!.code,'program');
  assert.ok(report.chapters[0]!.hazards.includes('program'));

  const bad=Buffer.from(encodeSegment('opening',3000,
    [{kind:'cue',sequence:3,program:'opening',at:0,lane:'front',level:100,fade:0}]));
  bad.writeUInt32BE(2,17);
  const broken=read(Buffer.concat([pack(events[0]!),pack(events[1]!),packSegment(bad)]));
  assert.equal(broken.issues[0]!.code,'segment-shape');
  assert.ok(broken.chapters[0]!.hazards.includes('segment-shape'));
});

test('紧凑段解码拒绝越界数值、非最简编码与尾随字节',()=>{
  const base:Action={kind:'cue',sequence:1,program:'p1',at:0,lane:'front',level:100,fade:0};
  const good=encodeSegment('p1',3000,[base]);
  assert.equal(decodeSegment(good).actions.length,1);
  assert.throws(()=>decodeSegment(good.subarray(0,good.length-1)),has('segment-shape'));
  assert.throws(()=>decodeSegment(Buffer.concat([good,Buffer.from([0])])),has('segment-shape'));
  assert.throws(()=>decodeSegment(Buffer.concat([Buffer.from([9]),good.subarray(1)])),has('segment-version'));
  const level=Buffer.from(good);
  level[level.length-4]=0xff;
  assert.throws(()=>decodeSegment(level),has('segment-shape'));
  const over=Buffer.from(good);
  over.writeUInt32BE(MAX_SEGMENT_ACTIONS+1,12);
  assert.throws(()=>decodeSegment(over),has('segment-shape'));

  const head=Buffer.concat([Buffer.from([1,2]),Buffer.from('p1'),u32(3000),u32(1),u32(2),u32(0),
    Buffer.from([1,5]),Buffer.from('front')]);
  const record=Buffer.from([1,0,0,100,0,0]);
  const minimal=Buffer.concat([head,record,Buffer.from([1,5]),record.subarray(1)]);
  assert.equal(decodeSegment(minimal).actions[1]!.event.at,5);
  const stretched=Buffer.concat([head,record,Buffer.from([1,0x85,0x00]),record.subarray(1)]);
  assert.throws(()=>decodeSegment(stretched),has('segment-shape'));

  const many=Array.from({length:MAX_SEGMENT_ACTIONS+1},(_,i)=>({...base,sequence:i+1,at:i}));
  assert.throws(()=>encodeSegment('p1',MAX_SEGMENT_ACTIONS+2,many),has('segment-order'));
  assert.throws(()=>encodeSegment('p1',3000,[{...base,at:5},{...base,sequence:2,at:4}]),has('segment-order'));
  assert.throws(()=>encodeSegment('p1',3000,[base,{...base,sequence:3,at:1}]),has('segment-order'));
  assert.throws(()=>encodeSegment('p1',3000,[{...base,program:'p2'}]),has('segment-order'));
});

test('编码器按节目聚合并拒绝无法编入段的动作',()=>{
  const events=score();
  const out:Buffer[]=[];
  const encoder=new SegmentEncoder(data=>out.push(data));
  encoder.append(Buffer.from(events.map(row=>JSON.stringify(row)).join('\n')+'\n'));
  const result=encoder.finish();
  assert.equal(result.bytes,Buffer.concat(out).length);
  assert.equal(result.frames,10);

  const lanes=[{id:'front',category:'light',safe:30}];
  const reversed=rows([
    {kind:'open',show:'highland',revision:1,mode:'performance',lanes},
    {kind:'part',program:'opening',duration:3000},
    {kind:'cue',program:'opening',at:9,lane:'front',level:1,fade:0},
    {kind:'cue',program:'opening',at:3,lane:'front',level:2,fade:0},
  ] as Intent[]);
  const sink=new SegmentEncoder(()=>undefined);
  assert.throws(()=>sink.append(Buffer.from(reversed.map(r=>JSON.stringify(r)).join('\n')+'\n')),has('segment-order'));

  const gapped=rows([
    {kind:'open',show:'highland',revision:1,mode:'performance',lanes},
    {kind:'part',program:'opening',duration:3000},
    {kind:'cue',program:'opening',at:0,lane:'front',level:1,fade:0},
    {kind:'cue',program:'opening',at:1,lane:'front',level:2,fade:0},
  ] as Intent[]);
  gapped[3]={...gapped[3]!,sequence:9};
  const sink2=new SegmentEncoder(()=>undefined);
  assert.throws(()=>sink2.append(Buffer.from(gapped.map(r=>JSON.stringify(r)).join('\n')+'\n')),has('segment-order'));
});

test('同一节目的多个自含段依次落位',()=>{
  const events=score();
  const opening=events.slice(2,7) as Action[];
  const pieces:Buffer[]=[pack(events[0]!),pack(events[1]!)];
  pieces.push(packSegment(encodeSegment('opening',3000,opening.slice(0,2))));
  pieces.push(packSegment(encodeSegment('opening',3000,opening.slice(2))));
  for (const event of events.slice(7)) pieces.push(pack(event));
  const report=read(Buffer.concat(pieces));
  assert.deepEqual(report.chapters[0]!.hazards,[]);
  assert.equal(report.chapters[0]!.actions.length,5);
  assert.equal(report.chapters[0]!.actions[2]!.event.at,400);
  assert.equal(report.chapters[0]!.programDigest,read(wire(events)).chapters[0]!.programDigest);
});

test('无动作节目不产生段帧',()=>{
  const events=rows([
    {kind:'open',show:'highland',revision:1,mode:'performance',lanes:[{id:'front',category:'light',safe:30}]},
    {kind:'part',program:'opening',duration:3000},
    {kind:'end',program:'opening'},
    {kind:'close',operator:'zhao'},
  ] as Intent[]);
  const compact=compactWire(events);
  assert.equal(segmentFrames(compact).length,0);
  const report=read(compact);
  assert.equal(report.chapters.length,1);
  assert.deepEqual(report.chapters[0]!.hazards,[]);
  assert.ok(report.complete);
});

test('扫描器按帧类别分派并保留旧帧上限',()=>{
  const events=score();
  const segment=packSegment(encodeSegment('opening',3000,events.slice(2,7) as Action[]));
  const reel=Buffer.concat([pack(events[0]!),segment,pack(events.at(-1)!)]);
  for (const width of [1,7,4096]) {
    const kinds:string[]=[];
    const scanner=new Scanner(frame=>kinds.push(frame.kind));
    for (let at=0;at<reel.length;at+=width) scanner.push(reel.subarray(at,at+width));
    const summary=scanner.finish();
    assert.deepEqual(kinds,['event','segment','event']);
    assert.equal(summary.faults.length,0);
  }
  assert.throws(()=>packSegment(Buffer.alloc(MAX_SEGMENT_BODY+1)),has('body-size'));
  assert.equal(packSegment(Buffer.alloc(MAX_SEGMENT_BODY)).length,HEADER+MAX_SEGMENT_BODY);
});
