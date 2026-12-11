import type {ReactNode} from 'react';
import {Activity,ArrowRight,RefreshCw} from 'lucide-react';
export function Badge({value}:{value:string|null|undefined}){return <span className={`badge badge-${(value||'unknown').toLowerCase()}`}>{value?.replaceAll('_',' ')||'Not verified'}</span>}
export function PageTitle({eyebrow,title,description,actions}:{eyebrow:string;title:string;description:string;actions?:ReactNode}){return <header className="page-title"><div><p className="eyebrow">{eyebrow}</p><h1>{title}</h1><p className="muted">{description}</p></div><div className="actions">{actions}</div></header>}
export function Panel({title,aside,children,className=''}:{title:string;aside?:ReactNode;children:ReactNode;className?:string}){return <section className={`panel ${className}`}><div className="panel-heading"><h2>{title}</h2>{aside}</div>{children}</section>}
export function Metrics({items}:{items:{label:string;value:ReactNode;note?:string}[]}){return <div className="metrics">{items.map(m=><div className="metric" key={m.label}><span>{m.label}</span><strong>{m.value}</strong>{m.note&&<small>{m.note}</small>}</div>)}</div>}
export function Empty({title,children}:{title:string;children?:ReactNode}){return <div className="empty"><Activity size={26}/><h3>{title}</h3><p>{children}</p></div>}
export function ErrorState({error,retry}:{error:string;retry?:()=>void}){return <div role="alert" className="error-state"><strong>Unable to complete the request</strong><p>{error}</p>{retry&&<button onClick={retry}><RefreshCw size={15}/>Retry</button>}</div>}
export function Loading(){return <div role="status" className="loading"><span className="pulse-dot"/>Loading persisted data…</div>}
export function Pagination({previous,next,label}:{previous?:()=>void;next?:()=>void;label:string}){return <div className="pagination"><span>{label}</span><div><button disabled={!previous} onClick={previous}>Previous</button><button disabled={!next} onClick={next}>Next <ArrowRight size={14}/></button></div></div>}
export const short=(id:string|null|undefined)=>id?`${id.slice(0,8)}`:'—';
export const date=(value:string|null|undefined)=>value?new Date(value).toLocaleString():'—';
export function duration(start:string|null,end:string|null){if(!start)return '—';const seconds=Math.max(0,Math.floor(((end?new Date(end).getTime():Date.now())-new Date(start).getTime())/1000));return `${Math.floor(seconds/60)}m ${seconds%60}s`;}
