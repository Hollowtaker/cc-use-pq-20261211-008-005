import { MAX_LANES, MAX_TIME } from '../score/event.js';
import type { Action } from '../score/timeline.js';
import { decode, fail, name, text } from '../score/value.js';

export const SEGMENT_VERSION = 1;
export const MAX_SEGMENT_ACTIONS = 2048;
const MAX_SEQUENCE = 16384;
const KIND_CODE:Record<Action['kind'],number> = {cue:1,hold:2,release:3};
const CODE_KIND:readonly (Action['kind']|undefined)[] = [undefined,'cue','hold','release'];

export interface SegmentAction {
  event:Action;
  offset:number;
  length:number;
}
export interface Segment {
  program:string;
  duration:number;
  firstSequence:number;
  actions:SegmentAction[];
}

class Writer {
  private readonly bytes:number[]=[];
  byte(value:number):void {this.bytes.push(value&255);}
  u16(value:number):void {this.bytes.push((value>>>8)&255,value&255);}
  u32(value:number):void {
    this.bytes.push((value>>>24)&255,(value>>>16)&255,(value>>>8)&255,value&255);
  }
  varint(value:number):void {
    let rest=value;
    while (rest>=128) {this.bytes.push((rest&127)|128); rest=Math.floor(rest/128);}
    this.bytes.push(rest);
  }
  raw(text:string):void {for (const byte of Buffer.from(text,'utf8')) this.bytes.push(byte);}
  done():Buffer {return Buffer.from(this.bytes);}
}

function checkAction(action:Action, first:number, index:number, duration:number):void {
  if (action.sequence!==first+index) fail('segment-order','节目段序号不连续');
  if (!Number.isSafeInteger(action.at) || action.at<0 || action.at>MAX_TIME) {
    fail('segment-order','节目段动作时间越界');
  }
  if (action.at>=duration) fail('segment-order','节目段动作超出总时长');
  if (action.kind==='cue') {
    name(action.lane);
    if (action.level<0 || action.level>1000 || action.fade<0 || action.fade>60000) {
      fail('segment-order','节目段动作刻度越界');
    }
  } else if (action.kind==='hold') text(action.reason,320);
}

// 紧凑节目段：段头自含绝对起点（首条动作的绝对毫秒），其后动作只记与相邻前一条的毫秒差。
// 段与段之间不共用任何基准，任何一段都可凭段头独立解码核对。
export function encodeSegment(program:string, duration:number, actions:readonly Action[]):Buffer {
  name(program);
  if (!Number.isSafeInteger(duration) || duration<1 || duration>MAX_TIME) {
    fail('segment-order','节目段总时长越界');
  }
  if (actions.length>MAX_SEGMENT_ACTIONS) fail('segment-order','节目段动作超过上限');
  const first=actions.length?actions[0]!.sequence:0;
  const lanes:string[]=[];
  const laneIndex=new Map<string,number>();
  for (const [i,action] of actions.entries()) {
    if (action.program!==program) fail('segment-order','动作不属于该节目段');
    if (action.sequence!==first+i) fail('segment-order','节目段序号不连续');
    checkAction(action,first,i,duration);
    if (action.kind==='cue' && !laneIndex.has(action.lane)) {
      if (lanes.length>=MAX_LANES) fail('segment-order','节目段通道超过上限');
      laneIndex.set(action.lane,lanes.length);
      lanes.push(action.lane);
    }
  }
  const out=new Writer();
  out.byte(SEGMENT_VERSION);
  out.byte(Buffer.byteLength(program));
  out.raw(program);
  out.u32(duration);
  out.u32(first);
  out.u32(actions.length);
  out.u32(actions.length?actions[0]!.at:0);
  out.byte(lanes.length);
  for (const id of lanes) {out.byte(Buffer.byteLength(id)); out.raw(id);}
  let previous=0;
  for (const [i,action] of actions.entries()) {
    out.byte(KIND_CODE[action.kind]);
    if (!i) previous=action.at;
    else {
      const delta=action.at-previous;
      if (delta<0) fail('segment-order','节目段动作时间倒退');
      out.varint(delta);
      previous=action.at;
    }
    if (action.kind==='cue') {
      out.byte(laneIndex.get(action.lane)!);
      out.u16(action.level);
      out.u16(action.fade);
    } else if (action.kind==='hold') {
      out.u16(Buffer.byteLength(action.reason));
      out.raw(action.reason);
    }
  }
  return out.done();
}

export function decodeSegment(payload:Buffer):Segment {
  let at=0;
  const need=(count:number):void=>{
    if (count<0 || at+count>payload.length) fail('segment-shape','紧凑节目段字节不完整');
  };
  const byte=():number=>{need(1); return payload[at++]!;};
  const u16=():number=>{need(2); const value=payload.readUInt16BE(at); at+=2; return value;};
  const u32=():number=>{need(4); const value=payload.readUInt32BE(at); at+=4; return value;};
  const varint=():number=>{
    let value=0;
    let shift=0;
    for (let count=1;;count++) {
      if (count>5) fail('segment-shape','时间差编码过长');
      const next=byte();
      value+=(next&127)*2**shift;
      if (!(next&128)) {
        if (count>1 && !next) fail('segment-shape','时间差编码不是最简形式');
        return value;
      }
      shift+=7;
    }
  };
  const text_=(length:number):string=>{
    need(length);
    const value=decode(payload.subarray(at,at+length));
    at+=length;
    return value;
  };

  if (byte()!==SEGMENT_VERSION) fail('segment-version','紧凑节目段版本不受支持');
  const program=name(text_(byte()));
  const duration=u32();
  if (duration<1 || duration>MAX_TIME) fail('segment-shape','节目段总时长越界');
  const firstSequence=u32();
  const count=u32();
  if (count>MAX_SEGMENT_ACTIONS) fail('segment-shape','节目段动作超过上限');
  if (count && (!firstSequence || firstSequence+count-1>MAX_SEQUENCE)) {
    fail('segment-shape','节目段序号越界');
  }
  if (!count && firstSequence) fail('segment-shape','空节目段序号无效');
  const base=u32();
  if (base>MAX_TIME || (!count && base)) fail('segment-shape','节目段绝对起点越界');
  const laneCount=byte();
  if (laneCount>MAX_LANES) fail('segment-shape','节目段通道表超过上限');
  const lanes:string[]=[];
  for (let i=0;i<laneCount;i++) {
    const id=name(text_(byte()));
    if (lanes.includes(id)) fail('segment-shape','节目段通道表重复');
    lanes.push(id);
  }
  const actions:SegmentAction[]=[];
  let clock=base;
  for (let i=0;i<count;i++) {
    const start=at;
    const kind=CODE_KIND[byte()];
    if (!kind) fail('segment-shape','节目段动作类型无效');
    if (i) {
      clock+=varint();
      if (clock>MAX_TIME) fail('segment-shape','节目段动作时间越界');
    }
    let event:Action;
    if (kind==='cue') {
      const lane=byte();
      if (lane>=lanes.length) fail('segment-shape','节目段通道序号越界');
      const level=u16();
      const fade=u16();
      if (level>1000) fail('segment-shape','节目段亮度越界');
      if (fade>60000) fail('segment-shape','节目段渐变越界');
      event={kind,sequence:firstSequence+i,program,at:clock,lane:lanes[lane]!,level,fade};
    } else if (kind==='hold') {
      event={kind,sequence:firstSequence+i,program,at:clock,reason:text(text_(u16()),320)};
    } else {
      event={kind,sequence:firstSequence+i,program,at:clock};
    }
    actions.push({event,offset:start,length:at-start});
  }
  if (at!==payload.length) fail('segment-shape','节目段尾部有多余字节');
  return {program,duration,firstSequence,actions};
}
