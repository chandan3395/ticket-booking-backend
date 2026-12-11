import {Link} from 'react-router-dom';
import {Plus,ArrowUpRight} from 'lucide-react';
import {api} from '../api/client';
import {useResource} from '../hooks/useResource';
import {Badge,Empty,ErrorState,Loading,Metrics,PageTitle,Panel,date} from '../components/ui';
import {RunTable} from '../components/RunTable';
export function Dashboard(){const resource=useResource(signal=>api.overview(signal),'overview');
  return <><PageTitle eyebrow="WORKSPACE / OVERVIEW" title="Simulation workspace" description="Run real contention. Observe committed state. Verify the outcome." actions={<Link className="button primary" to="/scenarios"><Plus size={16}/>New scenario</Link>}/>
    {resource.loading?<Loading/>:resource.error?<ErrorState error={resource.error} retry={resource.retry}/>:resource.data&&<>
      <Metrics items={[{label:'Total runs',value:resource.data.totals.total,note:'Persisted execution records'},{label:'Completed',value:resource.data.totals.completed,note:'Execution status, not a correctness verdict'},{label:'Failed',value:resource.data.totals.failed,note:'Runs ending in FAILED'},{label:'Active simulations',value:resource.data.totals.active,note:'Preparing · running · stopping'}]}/>
      <Panel title="Recent executions" aside={<Link to="/history">View history <ArrowUpRight size={14}/></Link>}><RunTable runs={resource.data.runs}/></Panel>
      <div className="split"><Panel title="Scenario library" aside={<Link to="/scenarios">Open builder ↗</Link>}>{resource.data.scenarios.length?resource.data.scenarios.map(s=><Link className="list-row" key={s.id} to={`/scenarios?load=${s.id}`}><div><strong>{s.name}</strong><span>{s.category} · {s.config.fixture.capacity} seats · {s.config.payment.outcome.toLowerCase()}</span></div><ArrowUpRight size={17}/></Link>):<Empty title="Your first experiment starts here">Configure users, seat contention and a controlled payment outcome.</Empty>}</Panel>
      <Panel title="Recent correctness findings" aside={<span className="muted">Latest 20 reports</span>}>{resource.data.findings.length?resource.data.findings.map((f,i)=><Link className="list-row" key={`${f.verification_id}-${i}`} to={`/results/${f.run_id}?report=${f.verification_id}`}><div><strong>{f.check.name}</strong><span>{date(f.created_at)}</span></div><Badge value={f.check.status}/></Link>):<Empty title="No recorded findings">Verify a terminal run to inspect its persisted invariants.</Empty>}</Panel></div>
    </>}</>;
}
