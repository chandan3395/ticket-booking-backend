const {random,delay}=require('./scheduling');
const record=require('./recorder');
const defaults={successProbability:null,providerDelayMs:0,providerMode:'normal',providerTimeoutMs:1000,
  outcomeDelayMs:0,webhookDelayMs:0,duplicateDeliveries:0,eventOrder:'single',invalidSignature:false,
  temporaryFailures:0,deliveryRetries:0,deliveryIntervalMs:100,deliveryTimeoutMs:3000,
  acknowledgementDelayMs:0,holdTtlMs:300000,bookingAction:'none',cancelAfterMs:0,competingAttempts:false,recoverAmbiguous:false};
function validate(value) {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!Object.hasOwn(defaults,k))) throw new Error('Invalid payment experiment fields');
  const e={...defaults,...value};
  for(const key of ['providerDelayMs','outcomeDelayMs','webhookDelayMs','deliveryIntervalMs','acknowledgementDelayMs','cancelAfterMs'])
    if(!Number.isInteger(e[key])||e[key]<0||e[key]>10000) throw new Error(`${key} must be 0–10000 ms`);
  for(const key of ['providerTimeoutMs','deliveryTimeoutMs']) if(!Number.isInteger(e[key])||e[key]<10||e[key]>10000) throw new Error(`${key} must be 10–10000 ms`);
  for(const key of ['duplicateDeliveries','temporaryFailures','deliveryRetries']) if(!Number.isInteger(e[key])||e[key]<0||e[key]>5) throw new Error(`${key} must be 0–5`);
  if(!Number.isInteger(e.holdTtlMs)||e.holdTtlMs<100||e.holdTtlMs>300000) throw new Error('holdTtlMs must be 100–300000');
  if(e.successProbability!==null&&(!Number.isFinite(e.successProbability)||e.successProbability<0||e.successProbability>1)) throw new Error('successProbability must be null or 0–1; failure probability is its complement');
  for(const key of ['invalidSignature','competingAttempts','recoverAmbiguous']) if(typeof e[key]!=='boolean') throw new Error(`${key} must be boolean`);
  if(!['normal','timeout','accepted_response_lost'].includes(e.providerMode)||!['single','failure_then_success','success_then_failure'].includes(e.eventOrder)||!['none','cancel','expire'].includes(e.bookingAction)) throw new Error('Invalid experiment mode');
  if(e.competingAttempts&&(e.providerMode!=='normal'||e.eventOrder!=='single')) throw new Error('Competing attempts require normal provider and single event order');
  return e;
}
function outcome(config,user) {const e=config.payment.experiments;return e?.successProbability==null?config.payment.outcome:random(config.seed,'payment',user.ordinal,user.journey)<e.successProbability?'SUCCESS':'FAILURE';}
const ok=r=>r.status>=200&&r.status<300;
async function execute(state,user,booking) {
  const e={...defaults,...state.config.payment.experiments};
  const emit=(type,data={})=>record.emit(state.id,type,{userId:user.id,data:{journey:user.journey,payment_id:user.paymentId,booking_id:user.bookingId,...data}});
  async function generate(outcomeValue) {
    return state.send(user,'POST',`/payments/${user.paymentId}/simulate`,{outcome:outcomeValue,delivery:'manual'});
  }
  async function deliver(outcomeValue,prepared) {
    const generated=prepared||await generate(outcomeValue);
    if(!ok(generated)) return false;
    const eventId=generated.body.event_id;
    await emit('PAYMENT_OUTCOME_SCHEDULED',{event_id:eventId,outcome:outcomeValue,delay_ms:e.outcomeDelayMs+e.webhookDelayMs});
    if(!await delay(e.outcomeDelayMs+e.webhookDelayMs,state.controller.signal)) return false;
    for(let duplicate=0;duplicate<=e.duplicateDeliveries;duplicate++) {
      for(let attempt=0;attempt<=e.deliveryRetries;attempt++) {
        if(state.controller.signal.aborted)return false;
        await emit('WEBHOOK_DELIVERY_DISPATCHED',{event_id:eventId,duplicate,attempt});
        const response=await state.send(user,'POST','/payments/webhooks/mock',generated.body.raw_body,{raw:true,
          signature:e.invalidSignature?'0'.repeat(64):generated.body.signature,timeoutMs:e.deliveryTimeoutMs,
          deliveryAttempt:attempt,retryCount:attempt});
        await emit(ok(response)?'WEBHOOK_DELIVERED':'WEBHOOK_DELIVERY_FAILED',{event_id:eventId,duplicate,attempt,http_status:response.status||null,failure:response.failure||null,outcome:response.body?.outcome||null});
        if(ok(response))break;
        if(!response.failure&&response.status<500)return false;
        if(attempt===e.deliveryRetries)return false;
        await emit('WEBHOOK_RETRY_SCHEDULED',{event_id:eventId,attempt:attempt+1,delay_ms:e.deliveryIntervalMs});
        if(!await delay(e.deliveryIntervalMs,state.controller.signal))return false;
      }
    }
    return true;
  }
  if(e.bookingAction==='cancel') {
    if(!await delay(e.cancelAfterMs,state.controller.signal))return false;
    if(!ok(await state.send(user,'POST',`/bookings/${user.bookingId}/cancel`)))return false;
    await emit('BOOKING_CANCELLATION_OBSERVED');
  }
  if(e.bookingAction==='expire') {
    await emit('HOLD_EXPIRY_WAIT_SCHEDULED',{expires_at:booking.hold_expires_at});
    if(!await delay(+new Date(booking.hold_expires_at)-Date.now()+25,state.controller.signal))return false;
  }
  if(e.competingAttempts) {
    if(!await deliver('FAILURE'))return false;
    const old=user.paymentId;user.paymentId=null;
    const second=await state.send(user,'POST',`/payments/bookings/${user.bookingId}/payments`,undefined,{idempotencySuffix:':competing'});
    if(!ok(second)||!second.body.payment?.id)return false;
    const selected=second.body.payment.id;user.paymentId=old;
    if(!await deliver('SUCCESS'))return false;
    const observed=await state.send(user,'GET',`/payments/${old}`);
    if(!ok(observed)||observed.body.payment?.status!=='REFUND_REQUIRED')return false;
    await emit('SUPERSEDED_CAPTURE_OBSERVED',{selected_payment_id:selected,payment_status:observed.body.payment.status});user.paymentId=selected;
  }
  const outcomes=e.eventOrder==='failure_then_success'?['FAILURE','SUCCESS']:e.eventOrder==='success_then_failure'?['SUCCESS','FAILURE']:[outcome(state.config,user)];
  const prepared={};
  if(e.eventOrder!=='single') {
    // Provider chronology is failure then capture. Transport can reverse that order.
    prepared.FAILURE=await generate('FAILURE');prepared.SUCCESS=await generate('SUCCESS');
    if(!ok(prepared.FAILURE)||!ok(prepared.SUCCESS))return false;
  }
  for(const choice of outcomes)if(!await deliver(choice,prepared[choice]))return false;
  return true;
}
module.exports={defaults,validate,outcome,execute};
