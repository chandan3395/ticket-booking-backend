import type {DomainEvent,Progress} from './contracts';
import {endpoint} from './client';
export interface Frame {id?:string;event:string;data?:string}
export class SseParser {
  private buffer='';
  feed(text:string):Frame[]{this.buffer+=text;this.buffer=this.buffer.replace(/\r\n/g,'\n');const frames:Frame[]=[];let end;
    while((end=this.buffer.indexOf('\n\n'))>=0){const block=this.buffer.slice(0,end);this.buffer=this.buffer.slice(end+2);const frame:Frame={event:'message'};const data:string[]=[];
      for(const line of block.split('\n')){if(line.startsWith(':'))continue;const colon=line.indexOf(':');if(colon<0)continue;const key=line.slice(0,colon),value=line.slice(colon+1).replace(/^ /,'');if(key==='id')frame.id=value;if(key==='event')frame.event=value;if(key==='data')data.push(value);}
      if(data.length){frame.data=data.join('\n');frames.push(frame);}}
    if(this.buffer.length>131072)throw new Error('SSE frame exceeds limit');return frames;}
}
export function newer(id:string,last:string|undefined,runId:string){const parts=id.split(':');return parts[0]===runId&&/^[1-9]\d*$/.test(parts[1]||'')&&(!last||BigInt(parts[1])>BigInt(last.split(':')[1]));}
const pause=(ms:number,signal:AbortSignal)=>new Promise<void>(resolve=>{const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve();};const timer=setTimeout(done,ms);signal.addEventListener('abort',done,{once:true});if(signal.aborted)done();});
export async function streamRun(runId:string,signal:AbortSignal,callbacks:{snapshot:(p:Progress)=>void;event:(e:DomainEvent)=>void;status:(s:string)=>void;reset:()=>void},retryMs=2000){
  let last:string|undefined,attempt=0;
  while(!signal.aborted){const connection=new AbortController();const abort=()=>connection.abort();signal.addEventListener('abort',abort,{once:true});let watchdog:ReturnType<typeof setTimeout>|undefined;
    try{
      callbacks.status(last?'Reconnecting':'Connecting');const response=await fetch(endpoint(`/simulation/runs/${runId}/stream`),{credentials:'same-origin',headers:last?{'Last-Event-ID':last}:{},signal:connection.signal});
      if([401,403].includes(response.status)){callbacks.status('Session expired');window.dispatchEvent(new Event('seatlab:unauthorized'));return;}
      if(response.status===404){callbacks.status('Run not found');return;}
      if(response.status===409){last=undefined;callbacks.reset();throw new Error('Cursor reset');}
      if(!response.ok||!response.body)throw new Error(`HTTP ${response.status}`);
      callbacks.status('Connected');attempt=0;const reader=response.body.getReader(),decoder=new TextDecoder(),parser=new SseParser();
      try{while(!signal.aborted){clearTimeout(watchdog);watchdog=setTimeout(()=>connection.abort(),45000);const chunk=await reader.read();if(chunk.done)break;
        for(const frame of parser.feed(decoder.decode(chunk.value,{stream:true}))){if(!frame.data)continue;
          if(frame.event==='RUN_SNAPSHOT'){const snapshot=JSON.parse(frame.data) as Progress;if(snapshot.id!==runId)throw new Error('Cross-run snapshot');callbacks.snapshot(snapshot);continue;}
          if(frame.id&&newer(frame.id,last,runId)){const event=JSON.parse(frame.data) as DomainEvent;if(event.run_id!==runId)throw new Error('Cross-run event');callbacks.event(event);last=frame.id;}}
      }}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
    }catch{if(!signal.aborted)callbacks.status('Reconnecting');}
    finally{clearTimeout(watchdog);signal.removeEventListener('abort',abort);connection.abort();}
    if(!signal.aborted){callbacks.status('Reconnecting');await pause(Math.min(retryMs*2**attempt++,15000),signal);}
  }
}
