const crypto=require("node:crypto");
function random(seed,...parts) {
  return crypto.createHash("sha256").update(JSON.stringify([seed,...parts])).digest().readUInt32BE(0)/4294967296;
}
function arrivalOffset(config,index) {
  const a=config.arrivals;
  if(a.mode==="batch") return Math.floor(index/a.batchSize)*a.batchDelayMs;
  if(a.mode==="staggered") return index*a.intervalMs;
  if(a.mode==="randomized") return Math.floor(random(config.seed,"arrival",index)*(a.windowMs+1));
  return 0;
}
function selectSeat(config,seats,user,journey,retry) {
  let index=0;
  if(config.seatSelection==="sequential") index=(journey+retry)%seats.length;
  if(config.seatSelection==="distributed") index=(user+(journey+retry)*config.users.count)%seats.length;
  if(config.seatSelection==="random") index=Math.floor(random(config.seed,"seat",user,journey,retry)*seats.length);
  return seats[index];
}
function delay(ms,signal) {
  if(signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve=>{
    const done=value=>{clearTimeout(timer);signal?.removeEventListener("abort",abort);resolve(value);};
    const abort=()=>done(false);
    const timer=setTimeout(()=>done(true),Math.max(0,ms));
    signal?.addEventListener("abort",abort,{once:true});
  });
}
module.exports={random,arrivalOffset,selectSeat,delay};
