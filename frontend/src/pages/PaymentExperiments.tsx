import type {PaymentExperiments as Experiments} from '../api/contracts';
export const experimentDefaults:Experiments={successProbability:null,providerDelayMs:0,providerMode:'normal',providerTimeoutMs:1000,outcomeDelayMs:0,webhookDelayMs:0,duplicateDeliveries:0,eventOrder:'single',invalidSignature:false,temporaryFailures:0,deliveryRetries:0,deliveryIntervalMs:100,deliveryTimeoutMs:3000,acknowledgementDelayMs:0,holdTtlMs:300000,bookingAction:'none',cancelAfterMs:0,competingAttempts:false,recoverAmbiguous:false};
export function experimentErrors(e:Experiments){const errors:Record<string,string>={};
  for(const [key,value] of Object.entries(e))if(typeof value==='number'){
    const min=['providerTimeoutMs','deliveryTimeoutMs'].includes(key)?10:key==='holdTtlMs'?100:0;
    const max=['duplicateDeliveries','temporaryFailures','deliveryRetries'].includes(key)?5:key==='holdTtlMs'?300000:key==='successProbability'?1:10000;
    if(!Number.isFinite(value)||value<min||value>max||(key!=='successProbability'&&!Number.isInteger(value)))errors[key]=`Use ${min}–${max}${key==='successProbability'?'':' as a whole number'}.`;
  }
  if(e.competingAttempts&&(e.providerMode!=='normal'||e.eventOrder!=='single'))errors.competingAttempts='Competing attempts require normal provider response and single event order.';
  return errors;
}
export function PaymentExperiments({value,onChange}:{value?:Experiments;onChange:(e:Experiments|undefined)=>void}){
  const e={...experimentDefaults,...value},errors=value?experimentErrors(e):{};
  const set=<K extends keyof Experiments>(key:K,v:Experiments[K])=>onChange({...e,[key]:v});
  const number=(key:keyof Experiments,label:string)=> <label className="field" key={key}>{label}<input type="number" step={key==='successProbability'?0.01:1} value={Number(e[key])} onChange={event=>set(key,Number(event.target.value))} aria-invalid={!!errors[key]}/>{errors[key]&&<span className="field-error">{errors[key]}</span>}</label>;
  return <div><label className="check-field"><input type="checkbox" checked={!!value} onChange={event=>onChange(event.target.checked?structuredClone(experimentDefaults):undefined)}/>Enable advanced payment experiments</label>{value&&<>
    <p className="section-note">These controls execute real backend operations. Delays and retries are bounded; the run deadline may interrupt delivery. A seed reproduces outcome choices, not race winners.</p>
    <div className="form-grid"><label className="check-field full"><input type="checkbox" checked={e.successProbability!==null} onChange={event=>set('successProbability',event.target.checked?0.5:null)}/>Use seeded payment probabilities</label>
      {e.successProbability!==null&&<>{number('successProbability','Success probability (0–1)')}<label className="field">Failure probability<input type="number" step="0.01" value={Number((1-e.successProbability).toFixed(6))} onChange={event=>set('successProbability',1-Number(event.target.value))}/><small>Complement of success probability; together they equal 1.</small></label></>}
      <label className="field">Provider response behavior<select value={e.providerMode} onChange={event=>set('providerMode',event.target.value as Experiments['providerMode'])}><option value="normal">Normal response</option><option value="timeout">Timeout before acceptance</option><option value="accepted_response_lost">Accepted, response lost</option></select></label>
      {number('providerDelayMs','Provider response delay (ms)')}{number('providerTimeoutMs','Provider timeout (ms)')}
      <label className="check-field full"><input type="checkbox" checked={e.recoverAmbiguous} onChange={event=>set('recoverAmbiguous',event.target.checked)}/>Explicitly recover ambiguous order creation using durable provider evidence</label>
      {number('outcomeDelayMs','Payment outcome delivery delay (ms)')}{number('webhookDelayMs','Additional webhook delay (ms)')}
      <label className="field">Payment event order<select value={e.eventOrder} onChange={event=>set('eventOrder',event.target.value as Experiments['eventOrder'])}><option value="single">Single selected outcome</option><option value="failure_then_success">Failure then success</option><option value="success_then_failure">Success then stale failure</option></select></label>
      {number('duplicateDeliveries','Additional duplicate deliveries')}{number('temporaryFailures','Temporary failures before success')}{number('deliveryRetries','Maximum webhook retries')}{number('deliveryIntervalMs','Webhook retry interval (ms)')}{number('deliveryTimeoutMs','Webhook request timeout (ms)')}{number('acknowledgementDelayMs','First delivery acknowledgement delay (ms)')}
      <label className="check-field full"><input type="checkbox" checked={e.invalidSignature} onChange={event=>set('invalidSignature',event.target.checked)}/>Deliver invalid signatures (expected rejection; no automatic retry)</label>
      {number('holdTtlMs','Simulation hold lifetime (ms)')}<label className="field">Booking action during payment<select value={e.bookingAction} onChange={event=>set('bookingAction',event.target.value as Experiments['bookingAction'])}><option value="none">Keep booking</option><option value="cancel">Cancel before delivery</option><option value="expire">Wait for actual hold expiry</option></select></label>{number('cancelAfterMs','Delay before cancellation (ms)')}
      <label className="check-field full"><input type="checkbox" checked={e.competingAttempts} onChange={event=>set('competingAttempts',event.target.checked)}/>Fail first attempt, start another, then capture both</label>{errors.competingAttempts&&<p className="field-error">{errors.competingAttempts}</p>}
    </div><p className="section-note">For retry after expiry, choose “Wait for actual hold expiry”, same-seat selection and at least two journeys per user. Capture settles the expired hold before the next real hold request. No automatic refunds or process/database corruption controls are available.</p></>}</div>;
}
