const publication=require('./eventPublication');
const {getProgress}=require('./runProgress');

// One non-overlapping timer per app. No per-client database connections, transactions or queues.
function createEventStream({pollMs=500,heartbeatMs=15000,maxClients=100,maxPerRun=20,backpressureMs=5000}={}) {
  const clients=new Set();let timer=null,stopped=false,running=false,pending=Promise.resolve();
  function remove(client) {
    clients.delete(client);
    if(client.onDrain) client.res.off('drain',client.onDrain);
    if(!clients.size&&timer) {clearTimeout(timer);timer=null;}
  }
  function close(client) {remove(client);client.res.destroy();}
  function write(client,text) {
    if(!clients.has(client)) return false;
    // Honor ordinary socket backpressure without enqueueing more frames. Bound each frame and wait.
    if(client.blocked) return false;
    if(client.res.writableLength+Buffer.byteLength(text)>65536) {close(client);return false;}
    if(!client.res.write(text)) {client.blocked=true;client.blockedAt=Date.now();}
    client.lastWrite=Date.now();return true;
  }
  function eventFrame(row) {
    const id=`${row.run_id}:${row.stream_position}`;
    const type=row.event_type||'DOMAIN_TRANSITION';
    // Event names are persisted internal constants; never interpolate unvalidated data into SSE lines.
    const event=/^[A-Z][A-Z0-9_]{0,79}$/.test(type)?type:'DOMAIN_TRANSITION';
    return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify({...row,event_id:id,type:event})}\n\n`;
  }
  async function tick() {
    const groups=new Map();
    for(const c of clients) {if(c.authorized&&!c.authorized()){close(c);continue;}if(!groups.has(c.runId)) groups.set(c.runId,[]);groups.get(c.runId).push(c);}
    for(const [runId,watchers] of groups) {
      if(stopped) break;
      try {
        await publication.publish(runId);
        const pages=new Map();
        for(const c of watchers) {
          if(stopped||!clients.has(c)) continue;
          if(c.blocked) {if(Date.now()-c.blockedAt>=backpressureMs) close(c);continue;}
          if(!pages.has(c.cursor)) pages.set(c.cursor,await publication.read(runId,c.cursor));
          for(const row of pages.get(c.cursor)) {
            if(!write(c,eventFrame(row))) break;
            c.cursor=row.stream_position;
            if(c.blocked) break;
          }
          if(clients.has(c)&&Date.now()-c.lastWrite>=heartbeatMs) write(c,': heartbeat\n\n');
        }
      } catch {for(const c of watchers) close(c);} // No internal errors or secrets on the wire.
    }
  }
  function schedule() {
    if(timer||running||stopped||!clients.size) return;
    timer=setTimeout(()=>{
      timer=null;running=true;
      pending=tick().finally(()=>{running=false;schedule();});
    },pollMs);
    timer.unref();
  }
  async function connect(req,res) {
    if(stopped) return res.status(503).json({error:'Stream server is shutting down'});
    const runId=req.params.id.toLowerCase(),cursor=publication.parseCursor(req.get('last-event-id'),runId);
    const snapshot=await getProgress(runId);
    if(!snapshot) return res.status(404).json({error:'Run not found'});
    await publication.validateCursor(runId,cursor);
    // Recheck after awaits: parallel connection admission must respect limits and shutdown.
    if(stopped) return res.status(503).json({error:'Stream server is shutting down'});
    if(req.destroyed||res.destroyed) return;
    if(clients.size>=maxClients||[...clients].filter(c=>c.runId===runId).length>=maxPerRun)
      return res.status(429).json({error:'Stream connection limit reached'});
    res.status(200).set({'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-transform',
      Connection:'keep-alive','X-Accel-Buffering':'no'});
    res.flushHeaders();
    const client={runId,cursor,res,lastWrite:Date.now(),authorized:req.operator?()=>req.app.locals.operatorSessions.isActive(req.operator.token):null};clients.add(client);
    client.onDrain=()=>{client.blocked=false;};res.on('drain',client.onDrain);
    res.once('close',()=>remove(client));res.once('error',()=>remove(client));
    // Snapshot is current state, not an outbox event: it has no ID and does not advance replay.
    write(client,`retry: 2000\nevent: RUN_SNAPSHOT\ndata: ${JSON.stringify(snapshot)}\n\n`);
    schedule();
  }
  async function shutdown() {
    stopped=true;if(timer) {clearTimeout(timer);timer=null;}
    for(const c of [...clients]) close(c);
    await pending;
  }
  return {connect,shutdown,clientCount:()=>clients.size};
}
module.exports={createEventStream};
