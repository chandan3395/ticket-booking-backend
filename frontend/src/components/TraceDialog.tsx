import {useEffect,useRef,useState} from 'react';
import {api} from '../api/client';
import type {VirtualUser} from '../api/contracts';
import {useResource} from '../hooks/useResource';
import {Badge,date,ErrorState,Loading,Pagination,short} from './ui';
export function TraceDialog({runId,user,close}:{runId:string;user:VirtualUser;close:()=>void}){const dialog=useRef<HTMLDialogElement>(null),[cursors,setCursors]=useState([0]);const after=cursors.at(-1)!;const resource=useResource(s=>api.traces(runId,user.id,after,s),`${runId}:${user.id}:${after}`);
  useEffect(()=>{dialog.current?.showModal();},[]);
  return <dialog ref={dialog} className="trace-dialog" onCancel={close}><header><div><p className="eyebrow">VIRTUAL USER TRACE</p><h2>User {user.ordinal+1} <code>{short(user.id)}</code></h2></div><button onClick={close} aria-label="Close user trace">Close ×</button></header><p><Badge value={user.status}/> {user.final_result||'No final result yet'} · Seat {user.selected_seat_id||'—'} · Booking {user.booking_id||'—'} · Payment {user.payment_id||'—'}</p>
    {resource.loading?<Loading/>:resource.error?<ErrorState error={resource.error} retry={resource.retry}/>:resource.data&&<><div className="trace-list">{resource.data.items.map(r=><details key={r.id}><summary><code>#{r.sequence}</code><strong>{r.method}</strong><span>{r.endpoint}</span><Badge value={r.http_status?String(r.http_status):r.status}/></summary><div className="trace-detail"><p>Dispatched {date(r.dispatched_at)} · Completed {date(r.completed_at)} · Retry {r.retry_count}</p>{r.failure_reason&&<p className="field-error">{r.failure_reason}</p>}<pre>{JSON.stringify(r.response_summary,null,2)}</pre></div></details>)}</div><Pagination label="Request sequence order" previous={cursors.length>1?()=>setCursors(c=>c.slice(0,-1)):undefined} next={resource.data.nextCursor!==null?()=>setCursors(c=>[...c,resource.data!.nextCursor!]):undefined}/></>}
    <details><summary>Persisted journey results</summary><pre>{JSON.stringify(user.results,null,2)}</pre></details>
  </dialog>;
}
