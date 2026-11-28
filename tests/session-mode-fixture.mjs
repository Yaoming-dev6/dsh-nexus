// Commands/turn boundary double for portable tests; no arbitrary Session events.
import {randomUUID} from 'node:crypto';
export function modeActor(id,cwd){
  const events=[], b={openTurnStartSeq:null,lastTurn:0};const a={session:{id,header:{id,cwd,createdAt:Date.now()},seq:0,boundary:b,
    snapshotEvents:(start=0)=>events.filter(e=>e.seq>=start),isOwnSeq:seq=>seq>=0,
    append(type,data){const e={seq:this.seq++,time:Date.now(),type,data};events.push(e);if(type==='turn/start'){b.openTurnStartSeq=e.seq;b.lastTurn=data.turn;}if(type==='turn/end')b.openTurnStartSeq=null;return e;}}};return a;
}
export async function modeCommand(cmds,agent,name,args){
  const commandId=randomUUID(),rawInput=' '+args;agent.session.append('command/run',{commandId,name,args:rawInput,source:{kind:'user'}});
  const r=await cmds.get(name).handler({agent,rawInput,commandId,signal:new AbortController().signal});agent.session.append('command/done',{commandId,...r});return r;
}
