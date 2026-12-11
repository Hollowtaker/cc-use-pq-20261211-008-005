import { type CueEvent, event } from '../score/event.js';
import type { Action } from '../score/timeline.js';
import { decode, fail, parse } from '../score/value.js';
import { encodeSegment } from './compact.js';
import { MAX_REEL, pack, packSegment } from './transport.js';

const LINE_LIMIT=8192;
const FRAME_LIMIT=16384;

export class RowEncoder {
  private readonly row=Buffer.alloc(LINE_LIMIT);
  private used=0;
  private frames=0;
  private bytes=0;
  private ended=false;
  private failed=false;

  constructor(private readonly emit:(data:Buffer)=>void) {}

  append(chunk:Buffer):void {
    if (this.ended || this.failed) fail('row-closed','事件编码器已经结束');
    try {
      let start=0;
      while (start<chunk.length) {
        const next=chunk.indexOf(0x0a,start);
        const until=next<0?chunk.length:next;
        const length=until-start;
        if (this.used+length>LINE_LIMIT) fail('row-size','事件行过长，第 '+(this.frames+1)+' 行');
        chunk.copy(this.row,this.used,start,until);
        this.used+=length;
        if (next<0) break;
        this.encode();
        start=next+1;
      }
    } catch(error) {
      this.failed=true;
      throw error;
    }
  }

  finish() {
    if (this.ended || this.failed) fail('row-closed','事件编码器已经结束');
    this.ended=true;
    if (this.used) this.encode();
    if (!this.frames) fail('rows','事件资料为空');
    return {frames:this.frames,bytes:this.bytes};
  }

  private encode():void {
    if (!this.used) fail('empty-event','事件资料含空行，第 '+(this.frames+1)+' 行');
    if (this.frames===FRAME_LIMIT) fail('row-count','事件数量超过接受上限');
    let data:Buffer;
    try {
      const slice=this.row.subarray(0,this.used);
      const value=decode(slice);
      data=pack(event(parse(value)));
    } catch(error) {
      return fail('event-row','第 '+(this.frames+1)+' 行 '+String(error));
    }
    if (this.bytes+data.length>MAX_REEL) fail('reel-size','编码后超过采集卷上限');
    this.emit(data);
    this.bytes+=data.length;
    this.frames++;
    this.used=0;
  }
}

// 紧凑节目段编码器：同一节目内的连续动作聚合成一个自含绝对起点的节目段帧，
// 其余事件（开场、节目声明、结束、核对、封场）仍按旧逐事件帧写出。
export class SegmentEncoder {
  private readonly row=Buffer.alloc(LINE_LIMIT);
  private used=0;
  private frames=0;
  private bytes=0;
  private lines=0;
  private ended=false;
  private failed=false;
  private pending:Action[]=[];
  private pendingProgram:string|null=null;
  private readonly durations=new Map<string,number>();

  constructor(private readonly emit:(data:Buffer)=>void) {}

  append(chunk:Buffer):void {
    if (this.ended || this.failed) fail('row-closed','事件编码器已经结束');
    try {
      let start=0;
      while (start<chunk.length) {
        const next=chunk.indexOf(0x0a,start);
        const until=next<0?chunk.length:next;
        const length=until-start;
        if (this.used+length>LINE_LIMIT) fail('row-size','事件行过长，第 '+(this.lines+1)+' 行');
        chunk.copy(this.row,this.used,start,until);
        this.used+=length;
        if (next<0) break;
        this.encode();
        start=next+1;
      }
    } catch(error) {
      this.failed=true;
      throw error;
    }
  }

  finish() {
    if (this.ended || this.failed) fail('row-closed','事件编码器已经结束');
    this.ended=true;
    try {
      if (this.used) this.encode();
      this.flush();
    } catch(error) {
      this.failed=true;
      throw error;
    }
    if (!this.frames) fail('rows','事件资料为空');
    return {frames:this.frames,bytes:this.bytes};
  }

  private encode():void {
    if (!this.used) fail('empty-event','事件资料含空行，第 '+(this.lines+1)+' 行');
    this.lines++;
    let row:CueEvent;
    try {
      row=event(parse(decode(this.row.subarray(0,this.used))));
    } catch(error) {
      return fail('event-row','第 '+this.lines+' 行 '+String(error));
    }
    this.used=0;
    this.route(row);
  }

  private route(row:CueEvent):void {
    if (row.kind==='cue' || row.kind==='hold' || row.kind==='release') {
      const last=this.pending.at(-1);
      if (row.program!==this.pendingProgram ||
          (last!==undefined && (row.sequence!==last.sequence+1 || row.at<last.at))) {
        fail('segment-order','第 '+this.lines+' 行动作无法编入紧凑节目段');
      }
      this.pending.push(row);
      return;
    }
    this.flush();
    if (row.kind==='part') {
      this.durations.set(row.program,row.duration);
      this.pendingProgram=row.program;
    }
    this.emitFrame(pack(row));
  }

  private flush():void {
    if (!this.pending.length) {
      this.pendingProgram=null;
      return;
    }
    const program=this.pendingProgram!;
    const duration=this.durations.get(program);
    if (duration===undefined) fail('segment-order','节目 '+program+' 缺少开场声明，无法成段');
    this.emitFrame(packSegment(encodeSegment(program,duration,this.pending)));
    this.pending=[];
    this.pendingProgram=null;
  }

  private emitFrame(data:Buffer):void {
    if (this.frames>=FRAME_LIMIT) fail('row-count','事件数量超过接受上限');
    if (this.bytes+data.length>MAX_REEL) fail('reel-size','编码后超过采集卷上限');
    this.emit(data);
    this.bytes+=data.length;
    this.frames++;
  }
}
