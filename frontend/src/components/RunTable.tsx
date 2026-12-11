import {Link} from 'react-router-dom';
import type {Run} from '../api/contracts';
import {Badge,date,duration,Empty,short} from './ui';
export function RunTable({runs,onRerun}:{runs:Run[];onRerun?:(id:string)=>void}){if(!runs.length)return <Empty title="No runs yet">Save a scenario and start an experiment to build an execution history.</Empty>;
  return <div className="table-scroll"><table><thead><tr><th>Scenario / run</th><th>Started</th><th>Duration</th><th>Users</th><th>Confirmed</th><th>Execution</th><th>Correctness</th><th>Investigate</th></tr></thead><tbody>{runs.map(r=><tr key={r.id}><td><Link to={`/live/${r.id}`} className="strong">{r.scenario_name||'Scenario'}</Link><code>{short(r.id)}</code></td><td>{date(r.started_at||r.created_at)}</td><td>{duration(r.started_at,r.finished_at)}</td><td>{r.user_count??'—'}</td><td>{r.confirmed_bookings??'—'}</td><td><Badge value={r.status}/></td><td><Badge value={r.verification_status}/></td><td><div className="actions"><Link to={`/results/${r.id}`}>Results ↗</Link>{onRerun&&<button className="text-button" onClick={()=>onRerun(r.scenario_id)}>Re-run</button>}</div></td></tr>)}</tbody></table></div>;
}
