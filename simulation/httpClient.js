const record=require("./recorder");
const {delay}=require("./scheduling");

function createHttpClient(state) {
  return async function send(user,method,endpoint,body,{retryCount=0,signature=null,raw=false,timeoutMs,deliveryAttempt,idempotencySuffix=''}={}) {
    if(state.controller.signal.aborted) return {failure:"stopped"};
    const remaining=state.config.execution.perUserRequestDelayMs-(Date.now()-(user.lastDispatch||0));
    if(remaining>0 && !await delay(remaining,state.controller.signal)) return {failure:"stopped"};
    if(state.controller.signal.aborted) return {failure:"stopped"};
    if(++state.requestCount>10000) {state.stopReason="request_budget";state.controller.abort();return {failure:"request_budget"};}
    const id=await record.reserve(state.id,user,method,endpoint,retryCount);
    if(state.controller.signal.aborted) {
      await record.transaction(async client=>{
        await client.query("UPDATE simulation_request_attempts SET status='INTERRUPTED',failure_reason='not_dispatched' WHERE id=$1",[id]);
      });
      return {failure:"stopped"};
    }
    const controller=new AbortController();
    let timedOut=false;
    const abort=()=>controller.abort();
    state.controller.signal.addEventListener("abort",abort,{once:true});
    const timer=setTimeout(()=>{timedOut=true;controller.abort();},timeoutMs??state.config.execution.requestTimeoutMs);
    const headers={"content-type":"application/json","x-simulation-run-id":state.id,"x-simulation-run-token":state.token};
    if(endpoint.endsWith("/payments")) headers["idempotency-key"]=`sim:${state.id}:${user.id}:${user.journey}${idempotencySuffix}`;
    if(deliveryAttempt!==undefined)headers['x-simulation-delivery-attempt']=String(deliveryAttempt);
    if(endpoint.startsWith('/simulation/')&&endpoint.endsWith('/recover'))headers['x-simulation-control-token']=process.env.SIMULATION_CONTROL_TOKEN;
    if(endpoint.endsWith("/simulate")) headers["x-mock-simulation-token"]=process.env.MOCK_PAYMENT_SIMULATION_TOKEN;
    if(signature) headers["x-mock-signature"]=signature;
    const start=new Date();user.lastDispatch=start.getTime();state.active++;
    // Every caller is one of the fixed worker slots; setup runs before workers.
    if(state.active>state.config.execution.maxConcurrentRequests) throw new Error("HTTP concurrency invariant violated");
    const response=fetch(state.baseUrl+endpoint,{method,headers,body:body===undefined?undefined:raw?body:JSON.stringify(body),
      signal:controller.signal,redirect:"error"}).then(async response=>({status:response.status,body:await response.json(),completedAt:new Date()}))
      .catch(()=>({failure:timedOut?"timeout_unknown":state.controller.signal.aborted?"aborted_unknown":"network_unknown",completedAt:new Date()}));
    try {
      await record.dispatched(state.id,user.id||null,id,start,state.active);
      const result=await response;
      if(result.failure) {state.unknown=true;user.transportUnknown=true;}
      await record.completed(state.id,user.id||null,id,result,result.completedAt);
      return result;
    } catch(error) {
      controller.abort();
      await response;
      throw error;
    } finally {
      clearTimeout(timer);state.controller.signal.removeEventListener("abort",abort);state.active--;
    }
  };
}
module.exports={createHttpClient};
