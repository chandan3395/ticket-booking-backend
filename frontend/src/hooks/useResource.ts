import {useEffect,useState} from 'react';
export function useResource<T>(load:(signal:AbortSignal)=>Promise<T>,key:unknown){
  const [data,setData]=useState<T>(),[error,setError]=useState(''),[loading,setLoading]=useState(true),[revision,setRevision]=useState(0);
  useEffect(()=>{const controller=new AbortController();setLoading(true);setError('');setData(undefined);
    load(controller.signal).then(value=>{if(!controller.signal.aborted)setData(value);}).catch(e=>{if(!controller.signal.aborted)setError(e.message);}).finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return()=>controller.abort();
    // key explicitly defines the request identity; callers pass their route/filter identity.
  },[key,revision]);
  return {data,error,loading,retry:()=>setRevision(n=>n+1)};
}
