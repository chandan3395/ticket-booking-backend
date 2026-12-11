import {useState} from 'react';
import {useNavigate,Link} from 'react-router-dom';
import {api} from '../api/client';
import {useResource} from '../hooks/useResource';
import {ErrorState,Loading,PageTitle,Pagination,Panel} from '../components/ui';
import {RunTable} from '../components/RunTable';
export function History({mode='history'}:{mode?:'history'|'live'|'results'}){const [offset,setOffset]=useState(0),[actionError,setActionError]=useState(''),[busy,setBusy]=useState(false),navigate=useNavigate();const resource=useResource(s=>api.runs(offset,s),offset);
  async function rerun(id:string){setBusy(true);setActionError('');try{const {run}=await api.createRun(id);await api.start(run.id);navigate(`/live/${run.id}`);}catch(e){setActionError((e as Error).message);}finally{setBusy(false);}}
  return <><PageTitle eyebrow="WORKSPACE / RUNS" title={mode==='history'?'Run history':mode==='live'?'Choose a run to observe':'Choose a run to investigate'} description="Immutable scenarios. Real executions. Persistent evidence." actions={<Link to="/scenarios" className="button primary">New experiment</Link>}/>
    <p className="hint">Re-run creates a new execution from the saved scenario. Run comparison is not supported by the backend.</p>
    {actionError&&<ErrorState error={actionError}/>}<Panel title={busy?'Starting a new run…':'Executions'} aside={<button onClick={resource.retry}>Refresh</button>}>
      {resource.loading?<Loading/>:resource.error?<ErrorState error={resource.error} retry={resource.retry}/>:resource.data&&<><RunTable runs={resource.data.items} onRerun={busy?undefined:rerun}/><Pagination label={`${resource.data.total} persisted runs`} previous={offset?()=>setOffset(Math.max(0,offset-20)):undefined} next={offset+20<resource.data.total?()=>setOffset(offset+20):undefined}/></>}
    </Panel></>;
}
