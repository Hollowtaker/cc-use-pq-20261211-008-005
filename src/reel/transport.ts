import { createHash } from 'node:crypto';
import { fail, stable } from '../score/value.js';

const PREFIX = Buffer.from([0x54,0x43,0x44]);
const EVENT_MARK = Buffer.from([0x54,0x43,0x44,0x02]);
const SEGMENT_MARK = Buffer.from([0x54,0x43,0x44,0x03]);
export const HEADER = 16;
export const MAX_BODY = 4096;
// 紧凑节目段上限：2048 条动作按最坏记录（停台 320 字节原因）约 674 KiB，取 1 MiB。
export const MAX_SEGMENT_BODY = 1024*1024;
export const MAX_REEL = 8*1024*1024;
const MAX_FRAMES = 16384;
const MAX_FAULTS = 1024;

function tag(bytes: Buffer): Buffer {
  return createHash('sha256').update(bytes).digest().subarray(0,8);
}
function frame(mark: Buffer, data: Buffer, limit: number): Buffer {
  if (!data.length || data.length>limit) fail('body-size','帧长度无效');
  const header=Buffer.alloc(HEADER);
  mark.copy(header);
  header.writeUInt32BE(data.length,4);
  tag(data).copy(header,8);
  return Buffer.concat([header,data]);
}
export function pack(value: unknown): Buffer {
  return frame(EVENT_MARK,Buffer.from(stable(value)),MAX_BODY);
}
export function packSegment(payload: Buffer): Buffer {
  return frame(SEGMENT_MARK,payload,MAX_SEGMENT_BODY);
}

export interface Span {
  from:number;
  until:number;
}
export interface CarrierFrame extends Span {
  payload:Buffer;
  kind:'event'|'segment';
}
export interface Fault extends Span {
  kind:'skipped'|'bad-length'|'bad-tag'|'short-tail';
}
export interface ReelSummary {
  bytes:number;
  frames:number;
  faults:Fault[];
  sha256:string;
}

export class Scanner {
  private readonly buffer=Buffer.alloc(HEADER+MAX_SEGMENT_BODY);
  private used=0;
  private base=0;
  private total=0;
  private readonly hash=createHash('sha256');
  private frames=0;
  private readonly faults:Fault[]=[];
  private done=false;
  private failed=false;

  constructor(private readonly accept:(frame:CarrierFrame)=>void) {}

  push(chunk:Buffer):void {
    if (this.done || this.failed) fail('reader','采集器已结束');
    if (this.total+chunk.length>MAX_REEL) {
      this.failed=true;
      fail('reel-size','超过介质可接收大小');
    }
    try {
      this.total+=chunk.length;
      this.hash.update(chunk);
      let offset=0;
      while (offset<chunk.length) {
        const take=Math.min(chunk.length-offset,this.buffer.length-this.used);
        if (!take) fail('scanner','未能释放采集缓冲');
        chunk.copy(this.buffer,this.used,offset,offset+take);
        this.used+=take;
        offset+=take;
        this.drain(false);
      }
    } catch(error) {
      this.failed=true;
      throw error;
    }
  }

  finish():ReelSummary {
    if (this.done || this.failed) fail('reader','采集器已结束');
    this.done=true;
    this.drain(true);
    return {bytes:this.total,frames:this.frames,faults:this.faults.map(f=>({...f})),sha256:this.hash.digest('hex')};
  }

  private discard(count:number):void {
    if (!count) return;
    this.buffer.copyWithin(0,count,this.used);
    this.used-=count;
    this.base+=count;
  }

  private fault(kind:Fault['kind'], length:number):void {
    if (!length) return;
    const old=this.faults.at(-1);
    if (old?.kind===kind && old.until===this.base) old.until+=length;
    else {
      if (this.faults.length>=MAX_FAULTS) fail('fault-limit','坏区过多，停止收验');
      this.faults.push({kind,from:this.base,until:this.base+length});
    }
    this.discard(length);
  }

  private keepSuffix():number {
    const pending=this.buffer.subarray(0,this.used);
    for (let size=Math.min(3,this.used);size>0;size--) {
      if (pending.subarray(this.used-size).equals(PREFIX.subarray(0,size))) return size;
    }
    return 0;
  }

  private locate():number {
    const pending=this.buffer.subarray(0,this.used);
    let at=0;
    while (at+4<=this.used) {
      const position=pending.indexOf(PREFIX,at);
      if (position<0 || position+4>this.used) return -1;
      const version=this.buffer[position+3];
      if (version===2 || version===3) return position;
      at=position+1;
    }
    return -1;
  }

  private drain(final:boolean):void {
    while (this.used) {
      const position=this.locate();
      if (position<0) {
        const suffix=this.keepSuffix();
        this.fault('skipped',this.used-suffix);
        if (final) this.fault('short-tail',suffix);
        return;
      }
      if (position) {
        this.fault('skipped',position);
        continue;
      }
      if (this.used<HEADER) {
        if (final) this.fault('short-tail',this.used);
        return;
      }
      const segment=this.buffer[3]===3;
      const length=this.buffer.readUInt32BE(4);
      if (!length || length>(segment?MAX_SEGMENT_BODY:MAX_BODY)) {
        this.fault('bad-length',1);
        continue;
      }
      const size=HEADER+length;
      if (this.used<size) {
        if (final) this.fault('short-tail',this.used);
        return;
      }
      const payload=this.buffer.subarray(HEADER,size);
      if (!this.buffer.subarray(8,16).equals(tag(payload))) {
        this.fault('bad-tag',1);
        continue;
      }
      if (++this.frames>MAX_FRAMES) fail('frame-limit','帧数超过上限');
      this.accept({from:this.base,until:this.base+size,payload:Buffer.from(payload),
        kind:segment?'segment':'event'});
      this.discard(size);
    }
  }
}
