// Pure rules over one persisted database snapshot. No application writes or HTTP calls.
function evaluate(s) {
  const checks=[];
  const map=rows=>new Map(rows.map(r=>[String(r.id),r]));
  const seats=map(s.seats), bookings=map(s.bookings), payments=map(s.payments), users=map(s.users);
  const bySeat=id=>s.bookings.filter(b=>b.seat_id===id);
  const guard=id=>s.guards.find(g=>g.booking_id===id);
  const capture=id=>s.captures.find(c=>c.payment_id===id);
  const history=(type,id)=>s.history.filter(e=>e.source==='application'&&e.entity_type===type&&e.entity_id===String(id));
  function add(id,name,failures,explanation,warning=false) {
    const relevant_ids={};
    for(const item of failures) for(const [key,value] of Object.entries(item)) {
      const typed=key==='id'?`${id.split('.')[0]}_id`:key;
      if(/_ids?$/.test(typed)&&value!==null) {
        relevant_ids[typed]=[...new Set([...(relevant_ids[typed]||[]),...(Array.isArray(value)?value:[value])])];
      }
    }
    checks.push({check_id:id,name,status:failures.length?(warning?'WARNING':'FAIL'):'PASS',
      explanation:failures.length?explanation:'No violations found in the recorded snapshot.',
      relevant_ids,evidence:failures,verified_at:s.snapshot_at});
  }
  const issue=(row,extra={})=>({id:row.id,status:row.status,...extra});
  add('seat.unique_confirmation','One confirmed booking per seat',s.seats.filter(a=>bySeat(a.id).filter(b=>b.status==='CONFIRMED').length>1)
    .map(a=>issue(a,{booking_ids:bySeat(a.id).filter(b=>b.status==='CONFIRMED').map(b=>b.id)})), 'Multiple confirmed bookings reference one seat.');
  add('seat.booked','Booked seats have exactly one confirmed booking',s.seats.filter(a=>a.status==='BOOKED'&&
    (bySeat(a.id).filter(b=>b.status==='CONFIRMED').length!==1||a.hold_expires_at!==null)).map(a=>issue(a)), 'BOOKED seat lacks a unique confirmation or retains a hold deadline.');
  add('seat.available','Available seats have no reservation',s.seats.filter(a=>a.status==='AVAILABLE'&&
    (a.hold_expires_at!==null||bySeat(a.id).some(b=>['PENDING','CONFIRMED'].includes(b.status)))).map(a=>issue(a)), 'AVAILABLE seat retains a deadline or a pending/confirmed booking.');
  add('seat.held','Held seats match a pending booking',s.seats.filter(a=>a.status==='HELD'&&
    (!a.hold_expires_at||bySeat(a.id).filter(b=>b.status==='PENDING').length!==1||
      bySeat(a.id).some(b=>b.status==='CONFIRMED')||!bySeat(a.id).some(b=>b.status==='PENDING'&&
        +new Date(b.hold_expires_at)===+new Date(a.hold_expires_at)))).map(a=>issue(a)), 'HELD seat has no unique pending booking with the same deadline.');
  add('seat.expiration','Hold deadlines remain live',s.seats.filter(a=>a.status==='HELD'&&a.hold_expires_at&&
    +new Date(a.hold_expires_at)<=+new Date(s.snapshot_at)).map(a=>issue(a,{hold_expires_at:a.hold_expires_at})),
    'Expired hold still awaits the asynchronous expiration worker or explicit interrupted-run recovery.',true);
  add('booking.association','Active booking has the matching seat state',s.bookings.filter(b=>{
    const seat=seats.get(String(b.seat_id));
    return !seat||(b.status==='CONFIRMED'&&seat.status!=='BOOKED')||
      (b.status==='PENDING'&&(seat.status!=='HELD'||!b.hold_expires_at||+new Date(b.hold_expires_at)!==+new Date(seat.hold_expires_at)));
  }).map(b=>issue(b,{seat_id:b.seat_id})), 'Booking association or active reservation state is inconsistent.');
  // Historical closed bookings may legitimately share a seat subsequently held/booked by another booking.
  add('booking.closed_reservation','Closed bookings do not retain reservations',s.bookings.filter(b=>{
    if(!['CANCELLED','EXPIRED'].includes(b.status)) return false;
    const seat=seats.get(String(b.seat_id));
    return seat&&seat.status!=='AVAILABLE'&&!bySeat(b.seat_id).some(other=>other.id!==b.id&&
      (seat.status==='BOOKED'?other.status==='CONFIRMED':other.status==='PENDING'));
  }).map(b=>issue(b,{seat_id:b.seat_id})), 'Closed booking is the only possible owner of a retained seat reservation.');

  const illegal=[],missing=[];
  for(const b of s.bookings) {
    const events=history('bookings',b.id);
    if(!events.length||events[0].operation!=='INSERT') missing.push({booking_id:b.id,reason:'Missing insertion history'});
    let previous=null;
    for(const e of events) {
      const valid=e.operation==='INSERT'?e.old_status===null&&e.new_status==='PENDING':
        e.old_status==='PENDING'&&['CONFIRMED','EXPIRED','CANCELLED'].includes(e.new_status);
      if(!valid||(previous!==null&&e.old_status!==previous)) illegal.push({booking_id:b.id,event_id:e.id,old_status:e.old_status,new_status:e.new_status});
      previous=e.new_status;
    }
    if(events.length&&previous!==b.status) illegal.push({booking_id:b.id,recorded_status:previous,current_status:b.status});
  }
  add('booking.transitions','Permitted committed booking transitions',illegal,'Booking history contains an illegal transition, broken chain or final-state mismatch.');
  add('booking.history','Booking transition evidence is present',missing,'History is incomplete; the full booking lifecycle cannot be proved.',true);

  add('payment.amount','Payment pricing and provider order match',s.payments.flatMap(p=>{
    const b=bookings.get(String(p.booking_id)),seat=b&&seats.get(String(b.seat_id)),event=seat&&s.events.find(e=>e.id===seat.event_id);
    const order=s.orders.find(o=>o.id===p.provider_order_id);
    return !event||p.amount_paise!==event.price_paise||p.currency!=='INR'||(p.provider_order_id&&
      (!order||order.amount!==p.amount_paise||order.currency!==p.currency))?
      [{payment_id:p.id,booking_id:p.booking_id,amount:p.amount_paise,currency:p.currency,expected_amount:event?.price_paise??null}]:[];
  }), 'Payment differs from database event pricing/INR or its durable provider order. Bookings have no separate price snapshot.');
  add('payment.confirmation','Confirmed bookings have valid successful payments',s.bookings.filter(b=>b.status==='CONFIRMED').flatMap(b=>{
    const success=s.payments.filter(p=>p.booking_id===b.id&&p.status==='SUCCEEDED'),g=guard(b.id),p=success[0],c=p&&capture(p.id);
    return success.length!==1||!g||g.selected_payment_id!==p?.id||g.fulfilled_payment_id!==p?.id||!c||c.disposition!=='APPLIED'?
      [{booking_id:b.id,payment_ids:success.map(p=>p.id),selected_payment_id:g?.selected_payment_id??null,fulfilled_payment_id:g?.fulfilled_payment_id??null}]:[];
  }), 'Confirmation lacks exactly one successful selected/fulfilled payment and applied capture. Failed attempts cannot fulfill a booking.');
  add('payment.captures','Capture disposition and evidence agree',s.payments.flatMap(p=>{
    const c=capture(p.id),expected={SUCCEEDED:'APPLIED',REFUND_REQUIRED:'REFUND_REQUIRED',REFUNDED:'REFUNDED'}[p.status];
    const b=bookings.get(String(p.booking_id));
    const w=c&&s.webhooks.find(w=>w.provider_event_id===c.event_id&&w.payment_id===p.id&&w.event_type==='payment.captured');
    const bad=expected?(!c||c.disposition!==expected||c.amount_paise!==p.amount_paise||c.currency!==p.currency||
      c.provider_payment_id!==p.provider_payment_id||!w||(p.status==='SUCCEEDED'&&(b?.status!=='CONFIRMED'||
        !b.hold_expires_at||+new Date(w.received_at)>+new Date(b.hold_expires_at)))):!!c;
    return bad?[{payment_id:p.id,booking_id:p.booking_id,status:p.status,capture_disposition:c?.disposition??null,event_id:c?.event_id??null}]:[];
  }), 'Capture ledger, processed event, deadline or payment disposition is inconsistent; late successes must not fulfill expired holds.');
  add('payment.selected','Superseded attempts cannot fulfill or remain active',s.payments.flatMap(p=>{
    const g=guard(p.booking_id);
    const bad=!g||(g.selected_payment_id!==p.id&&['INITIATING','PENDING','SUCCEEDED'].includes(p.status))||
      (g.fulfilled_payment_id===p.id&&p.status!=='SUCCEEDED');
    return bad?[{payment_id:p.id,status:p.status,booking_id:p.booking_id,selected_payment_id:g?.selected_payment_id??null}]:[];
  }), 'Selected/fulfilled attempt disagrees with payment state; superseded captures require refund disposition.');
  const duplicateTransitions=[];
  for(const p of s.payments) for(const status of ['SUCCEEDED','REFUND_REQUIRED']) {
    const rows=history('payments',p.id).filter(e=>e.new_status===status);
    if(rows.length>1) duplicateTransitions.push({payment_id:p.id,status,event_ids:rows.map(e=>e.id)});
  }
  for(const b of s.bookings) {
    const rows=history('bookings',b.id).filter(e=>e.new_status==='CONFIRMED');
    if(rows.length>1) duplicateTransitions.push({booking_id:b.id,event_ids:rows.map(e=>e.id)});
  }
  add('payment.duplicate_effects','No duplicate fulfillment transitions',duplicateTransitions,'More than one terminal fulfillment/capture transition was recorded.');
  add('payment.event_correlation','Processed mock events match durable evidence',s.webhooks.flatMap(w=>{
    const event=s.providerEvents.find(e=>e.id===w.provider_event_id),p=payments.get(String(w.payment_id));
    return !event||!p||event.order_id!==p.provider_order_id||event.payload_hash!==w.payload_hash||
      w.event_type!==(event.outcome==='SUCCESS'?'payment.captured':'payment.failed')?
      [{event_id:w.provider_event_id,payment_id:w.payment_id,reason:'Missing or inconsistent provider/order/hash/type correlation'}]:[];
  }), 'Webhook deduplication ledger does not match the durable provider event and local payment.');
  add('payment.unresolved','Payments and generated events are settled',[
    ...s.payments.filter(p=>['INITIATING','PENDING','REFUND_REQUIRED'].includes(p.status)).map(p=>({payment_id:p.id,status:p.status})),
    ...s.providerEvents.filter(e=>!s.webhooks.some(w=>w.provider_event_id===e.id)).map(e=>({event_id:e.id,status:'UNDELIVERED'}))
  ],'Payment acceptance, event delivery or refund obligation requires investigation; no automatic repair is performed.',true);
  add('booking.unresolved','No pending booking remains',s.bookings.filter(b=>b.status==='PENDING')
    .map(b=>({booking_id:b.id,seat_id:b.seat_id,status:b.status})),
    'Pending bookings are preserved but not settled; inspect explicit recovery or expiration.',true);

  const correlations=[];
  function refs(row,owner) {
    const b=row.booking_id&&bookings.get(String(row.booking_id)),p=row.payment_id&&payments.get(String(row.payment_id));
    const seatId=row.selected_seat_id??row.seat_id;
    if((row.booking_id&&!b)||(row.payment_id&&!p)||(seatId&&!seats.has(String(seatId)))||
      (b&&seatId&&b.seat_id!==seatId)||(p&&b&&p.booking_id!==b.id)) correlations.push({...owner,booking_id:row.booking_id??null,payment_id:row.payment_id??null,seat_id:seatId??null});
  }
  for(const u of s.users) { refs(u,{user_id:u.id});for(const r of u.results||[]) refs(r,{user_id:u.id,journey:r.journey}); }
  for(const r of s.requests) {
    refs(r,{request_id:r.id});
    if(r.user_id&&!users.has(String(r.user_id))) correlations.push({request_id:r.id,user_id:r.user_id});
    for(const [kind,key] of [['booking','booking_id'],['payment','payment_id']]) if(r.response_summary?.[kind]?.id) {
      const id=r.response_summary[kind].id;
      refs({[key]:id},{request_id:r.id});
      if(r[key]!==id) correlations.push({request_id:r.id,reason:'Response reference differs from trace',kind,id});
      refs({...r.response_summary[kind],[key]:id},{request_id:r.id});
    }
    const match=r.endpoint.match(/^\/(?:seats\/(\d+)\/hold|bookings\/(\d+)|payments\/bookings\/(\d+)\/payments|payments\/(\d+)(?:\/simulate)?)(?:$|\/cancel$)/);
    if(match) {
      const endpointRefs={seat_id:match[1]?Number(match[1]):undefined,booking_id:match[2]||match[3]?Number(match[2]||match[3]):undefined,
        payment_id:match[4]?Number(match[4]):undefined};
      refs(endpointRefs,{request_id:r.id});
      for(const [key,id] of Object.entries(endpointRefs)) if(id&&r[key==='seat_id'?'selected_seat_id':key]!==id)
        correlations.push({request_id:r.id,reason:'Endpoint differs from trace reference',field:key,id});
    }
  }
  for(const order of s.orders) if(order.run_id!==s.run.id) correlations.push({order_id:order.id,reason:'Provider order belongs to another run'});
  for(const e of s.history) {
    const table={bookings,seats,payments,events:map(s.events)}[e.entity_type];
    if(e.source==='application'&&table&&!table.has(e.entity_id)) correlations.push({event_id:e.id,entity_type:e.entity_type,entity_id:e.entity_id});
  }
  add('simulation.correlation','Run ownership and trace references agree',correlations,'Reference is missing, belongs to another run, or disagrees with its related record. Foreign record details are not exposed.');

  const outcomes=[],incomplete=[],stale=[];
  for(const u of s.users) {
    const results=u.results||[];
    const aggregate=new Set(results.map(r=>r.result)).size>1?'PARTIAL':results.at(-1)?.result||'NO_REQUESTS';
    if(['COMPLETED','FAILED'].includes(u.status)&&u.final_result!==aggregate) outcomes.push({user_id:u.id,final_result:u.final_result,expected:aggregate});
    if(u.status==='COMPLETED'&&results.some(r=>['UNKNOWN','CONFLICT','ERROR','PAYMENT_FAILED'].includes(r.result))) outcomes.push({user_id:u.id,reason:'Failed journey reported as completed user'});
    if(u.final_result==='CONFIRMED'&&(!results.length||u.status!=='COMPLETED')) outcomes.push({user_id:u.id,reason:'Confirmation on incomplete user'});
    if(['COMPLETED','FAILED'].includes(u.status)&&results.length!==(s.run.execution_config?.users.requestsPerUser??results.length)&&
      !results.some(r=>r.result==='UNKNOWN')) outcomes.push({user_id:u.id,reason:'Finished user is missing configured journey results'});
    for(const r of results) {
      const b=bookings.get(String(r.booking_id)),p=payments.get(String(r.payment_id));
      if(r.result==='CONFIRMED'&&(b?.status!=='CONFIRMED'||p?.status!=='SUCCEEDED'||p.booking_id!==b?.id)) outcomes.push({user_id:u.id,journey:r.journey,booking_id:r.booking_id,payment_id:r.payment_id,reason:'Claimed confirmation absent from persisted state'});
      if(r.booking_id&&!s.requests.some(q=>q.user_id===u.id&&q.journey===r.journey&&q.method==='POST'&&
        q.endpoint.endsWith('/hold')&&q.response_summary?.booking?.id===r.booking_id)) outcomes.push({user_id:u.id,journey:r.journey,booking_id:r.booking_id,reason:'Journey booking lacks a correlated observed hold response'});
      if(r.result==='CANCELLED'&&b?.status!=='CANCELLED') outcomes.push({user_id:u.id,journey:r.journey,reason:'Claimed cancellation absent'});
      if(r.result==='REFUND_REQUIRED'&&p?.status!=='REFUND_REQUIRED') {
        const refunded=p?.status==='REFUNDED'&&history('payments',p.id).some(e=>e.new_status==='REFUND_REQUIRED');
        (refunded?stale:outcomes).push({user_id:u.id,journey:r.journey,reason:'Refund observation differs from persisted payment'});
      }
      if(['CONFLICT','ERROR'].includes(r.result)&&!s.requests.some(q=>q.user_id===u.id&&q.journey===r.journey&&
        (r.result==='CONFLICT'?q.http_status===409:q.http_status>=400))) outcomes.push({user_id:u.id,journey:r.journey,reason:'Claimed failure lacks HTTP evidence'});
      if(r.result==='PAYMENT_FAILED'&&p?.status!=='FAILED') {
        const prior=p&&history('payments',p.id).some(e=>e.new_status==='FAILED');
        (prior?stale:outcomes).push({user_id:u.id,journey:r.journey,reason:prior?'Failed attempt subsequently changed; inspect recovery history':'Claimed payment failure lacks evidence'});
      }
      if(r.result==='HELD'&&b?.status!=='PENDING') {
        (b&&history('bookings',b.id).some(e=>e.new_status==='PENDING')?stale:outcomes).push({user_id:u.id,journey:r.journey,reason:'Hold observation differs from current state'});
      }
      if(r.result==='CONFIRMED'&&s.requests.some(q=>q.user_id===u.id&&q.journey===r.journey&&
        (q.failure_reason||!q.completed_at||q.status!=='COMPLETED'))) incomplete.push({user_id:u.id,journey:r.journey,reason:'Confirmed journey contains an interrupted or unknown request'});
    }
    if(['SCHEDULED','RUNNING','INTERRUPTED','STOPPED'].includes(u.status)&&u.final_result==='CONFIRMED') incomplete.push({user_id:u.id,reason:'Interrupted user claims success'});
  }
  add('simulation.outcomes','User summaries agree with persisted outcomes',outcomes,'User summary or claimed business outcome contradicts persisted records.');
  add('simulation.interrupted_success','Incomplete operations are not reported successful',incomplete,'Interrupted or ambiguous operation was recorded as successful.');
  add('simulation.historical_outcomes','Historical observations match current state',stale,'An earlier observed outcome changed later; committed history supports the earlier observation.',true);
  add('simulation.trace_timing','Request completion evidence is coherent',s.requests.filter(r=>
    (r.http_status!==null&&(!r.dispatched_at||!r.completed_at||r.status!=='COMPLETED'))||
    (r.completed_at&&(!r.dispatched_at||+new Date(r.completed_at)<+new Date(r.dispatched_at)))).map(r=>({request_id:r.id,status:r.status,http_status:r.http_status})), 'Response status/timestamps contradict request dispatch/completion state.');
  add('simulation.partial','Execution evidence is complete',[
    ...s.users.filter(u=>!['COMPLETED','FAILED'].includes(u.status)).map(u=>({user_id:u.id,status:u.status})),
    ...s.requests.filter(r=>!r.completed_at||r.failure_reason).map(r=>({request_id:r.id,status:r.status,reason:r.failure_reason})),
    ...(!s.run.engine_started_at?[{reason:'No engine execution exists for this run'}]:[])
  ],'Partial execution or transport ambiguity prevents a complete execution verdict.',true);
  const injected=s.history.filter(e=>e.event_type==='PAYMENT_OUTCOME_SCHEDULED');
  add('experiments.provider_evidence','Scheduled outcomes have durable provider evidence',injected.filter(e=>
    !s.providerEvents.some(p=>p.id===e.payload?.event_id&&p.outcome===e.payload?.outcome&&
      payments.get(String(e.payload?.payment_id))?.provider_order_id===p.order_id))
    .map(e=>({event_id:e.id,provider_event_id:e.payload?.event_id})), 'Scheduled outcome does not match a persisted provider event.');
  add('experiments.invalid_signature','Rejected signatures never enter the webhook ledger',s.requests.filter(r=>
    r.endpoint==='/payments/webhooks/mock'&&r.http_status===400&&s.run.execution_config?.payment?.experiments?.invalidSignature&&
    s.webhooks.some(w=>w.payment_id===r.payment_id)).map(r=>({request_id:r.id,payment_id:r.payment_id})),
    'A rejected-event experiment also has an accepted ledger entry. Investigate legitimate recovery or other delivery; this snapshot cannot attribute acceptance to the rejected request.',true);
  return checks;
}
module.exports={evaluate};
