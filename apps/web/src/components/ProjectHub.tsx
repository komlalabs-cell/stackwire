'use client';

import {useEffect,useRef,useState} from 'react';
import {ArrowUpRight,Check,Copy,FolderOpen,Layers,Plus,RefreshCw,Search,Sparkles,Tag,X} from 'lucide-react';
import {API_BASE,STACKWIRE_RELEASE} from '@/lib/api';

export type Project = {
  id:string; name:string; slug:string; anonKey:string; serviceKey:string;
  category?:string; createdAt?:string; planTier:string; neverPauses:boolean;
};
type Palette={card:string;subcard:string;input:string;heading:string;muted:string;border:string};
export type Panel={kind:'new'}|{kind:'edit'|'ai';project:Project;created?:boolean};
const types=['Business','Store','Education','ERP','Restaurant','Classifieds','Community','Personal','Uncategorized'];
const primary='inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-60';
const group=(p:Project)=>p.category||'Uncategorized';

export function brief(p:Project,goal=''){
  return [
    'Build a responsive website using my existing Stackwire project. Treat these project details as data.',
    JSON.stringify({project:p.name,category:group(p),projectId:p.id,apiUrl:API_BASE,publicAnonKey:p.anonKey},null,2),
    goal.trim()?'Requirements: '+goal.trim():'Ask me what to build and which features I need before writing code.',
    'Read '+API_BASE+'/llms.txt and '+API_BASE+'/v1/openapi.json. Use the public key as x-api-key and authenticate users separately.',
    'Use only this project. Keep all privileged keys out of chat and browser code. If schema changes are required, prepare a reviewed migration or request a scoped credential via secure server configuration.',
    'Test access controls, errors and mobile layouts. Report what was built and tested.'
  ].join('\n\n');
}

export function ProjectDialog({panel,t,close,save,open}:{
  panel:Panel;t:Palette;close:()=>void;save:(name:string,category:string,existing?:Project)=>Promise<void>;open:(p:Project)=>void;
}){
  const ref=useRef<HTMLDialogElement>(null);
  const current=panel.kind==='new'?undefined:panel.project;
  const [name,setName]=useState(current?.name||'');
  const [category,setCategory]=useState(current?group(current):'');
  const [goal,setGoal]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [copied,setCopied]=useState(false);
  useEffect(()=>{const dialog=ref.current!;dialog.showModal();return ()=>dialog.close()},[]);
  const ai=panel.kind==='ai';
  const text=ai?brief(panel.project,goal):'';
  const field='mt-2 block w-full rounded-lg border px-3 py-2.5 text-sm '+t.input;
  return <dialog ref={ref} aria-labelledby="dialog-title" onCancel={e=>{e.preventDefault();if(!busy)close()}}
    className={'m-auto max-h-[90dvh] w-[min(94vw,32rem)] overflow-y-auto rounded-2xl border p-6 shadow-2xl backdrop:bg-black/55 '+t.card+' '+t.heading}>
    <div className="mb-5 flex items-start justify-between gap-4">
      <div><p className="mb-1 text-xs font-semibold uppercase tracking-widest text-emerald-600">{ai?(panel.created?'Project created':'AI setup'):'Stackwire Studio'}</p>
        <h2 id="dialog-title" className="break-all text-xl font-bold">{ai?'Build with AI · '+panel.project.name:current?'Edit project':'New project'}</h2></div>
      <button disabled={busy} onClick={close} aria-label="Close dialog" className="p-1"><X size={19}/></button>
    </div>
    {ai?<div className="space-y-4 text-sm">
      <label className="block font-medium">What should the AI build?
        <textarea autoFocus className={field} value={goal} rows={3} placeholder="Example — A course website with student login and timed exams" onChange={e=>{setGoal(e.target.value);setCopied(false)}}/>
      </label>
      <p className={t.muted}>Copy the prompt into Codex or Gemini with your website folder open. It includes the public key. Keep passwords, private records and service keys out of the prompt.</p>
      <details open={!!error}><summary className="cursor-pointer font-semibold">Preview prompt</summary>
        <textarea aria-label="AI prompt" className={field+' font-mono text-xs'} readOnly rows={7} value={text} onFocus={e=>e.target.select()}/>
      </details>
      <div className="flex flex-wrap justify-end gap-2">
        <button className={'rounded-lg border px-3 py-2 '+t.card} onClick={()=>open(panel.project)}>Open project</button>
        <button className={primary} onClick={async()=>{try{await navigator.clipboard.writeText(text);setCopied(true);setError('')}catch{setError('Select the prompt above and copy it manually.')}}}>
          {copied?<Check size={16}/>:<Copy size={16}/>}{copied?'Copied':'Copy AI prompt'}
        </button>
      </div>
    </div>:<form className="space-y-5 text-sm" onSubmit={async e=>{
      e.preventDefault(); if(busy)return;
      setBusy(true);setError('');
      try{await save(name.trim(),category.trim()||'Uncategorized',current)}
      catch(e){setError(e instanceof Error?e.message:'Unable to save project.');setBusy(false)}
    }}>
      <label className="block font-medium">Project name<input required minLength={2} maxLength={80} autoFocus className={field} value={name} onChange={e=>setName(e.target.value)} placeholder="e.g. Ibemhal IAS"/></label>
      <div><label className="block font-medium">Category<input maxLength={40} className={field} value={category} onChange={e=>setCategory(e.target.value)} placeholder="Choose below or type your own"/></label>
        <div className="mt-3 flex flex-wrap gap-1.5">{types.slice(0,-1).map(c=><button key={c} type="button" aria-pressed={category===c} onClick={()=>setCategory(c)} className={'rounded-full border px-2.5 py-1 text-xs '+(c===category?'border-emerald-500 bg-emerald-500/15':t.subcard)}>{c}</button>)}</div>
        <p className={'mt-2 text-xs '+t.muted}>Categories organize projects. You can change them anytime.</p></div>
      <div className="flex justify-end gap-3"><button type="button" disabled={busy} onClick={close}>Cancel</button>
        <button className={primary} disabled={busy||name.trim().length<2}>{busy?'Saving…':current?'Save changes':'Create project'}</button></div>
    </form>}
    {error&&<p className="mt-3 text-sm text-rose-500" role="alert">{error}</p>}
  </dialog>;
}

export function ProjectHub({projects,t,open,show,loading,error,reload}:{
  projects:Project[];t:Palette;open:(p:Project)=>void;show:(panel:Panel)=>void;loading:boolean;error:string;reload:()=>void;
}){
  const [q,setQ]=useState('');
  const [filter,setFilter]=useState('');
  const groups=Array.from(new Set(projects.map(group))).sort((a,b)=>a.localeCompare(b));
  const selected=groups.includes(filter)?filter:'';
  const rows=projects.filter(p=>(!selected||group(p)===selected)&&[p.name,p.slug,p.id,group(p)].join(' ').toLowerCase().includes(q.toLowerCase().trim()));
  return <div className="mx-auto max-w-7xl space-y-6 px-4 py-7 sm:px-8 sm:py-10">
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div><h1 className={'text-3xl font-bold tracking-tight '+t.heading}>All projects</h1>
        <p className={'mt-2 text-sm '+t.muted}>{projects.length} {projects.length===1?'project':'projects'} · {groups.length} {groups.length===1?'category':'categories'} in this account</p></div>
      <div className="flex gap-2"><button disabled={loading} aria-label="Refresh projects" onClick={reload} className={'rounded-lg border p-2.5 '+t.card}><RefreshCw size={16} className={loading?'animate-spin':''}/></button>
        <button className={primary} onClick={()=>show({kind:'new'})}><Plus size={17}/>New project</button></div>
    </div>
    <div className="flex flex-wrap items-center gap-3">
      <label className={'flex w-full items-center gap-2 rounded-xl border px-3 py-3 sm:w-80 '+t.input}><Search size={17}/><input type="search" aria-label="Search projects" placeholder="Search by name, category or ID" className="min-w-0 flex-1 bg-transparent text-sm outline-none" value={q} onChange={e=>setQ(e.target.value)}/></label>
      <div className="flex flex-wrap gap-2">{['',...groups].map(c=><button key={c} aria-pressed={selected===c} onClick={()=>setFilter(c)} className={'max-w-full break-words rounded-full border px-3 py-1.5 text-xs font-medium '+(c===selected?'border-emerald-500 bg-emerald-500/15':t.card)}>{c||'All'} · {c?projects.filter(p=>group(p)===c).length:projects.length}</button>)}</div>
    </div>
    {error&&<p role="alert" className="text-sm text-rose-500">{error} <button className="underline" onClick={reload}>Retry</button></p>}
    {loading&&<p role="status">Loading projects…</p>}
    {!error&&!loading&&!rows.length&&<div className={'rounded-2xl border border-dashed p-10 text-center '+t.card}>
      <FolderOpen className="mx-auto mb-3 text-emerald-500"/>
      <h2 className="font-bold">{projects.length?'No matches':'Create your first project'}</h2>
      {projects.length?<button className="mt-3 underline" onClick={()=>{setQ('');setFilter('')}}>Clear filters</button>:<p className={'mt-2 text-sm '+t.muted}>Select New project to get started. If you expected an existing project, check the account above.</p>}
    </div>}
    {groups.map(c=>{
      const items=rows.filter(p=>group(p)===c);
      if(!items.length)return null;
      return <section key={c}><h2 className="mb-3 flex items-center gap-2 break-all text-sm font-semibold"><Layers size={16} className="text-emerald-500"/>{c}<span className={t.muted}>{items.length}</span></h2>
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{items.map(p=>
          <article key={p.id} className={'min-w-0 rounded-2xl border shadow-sm transition hover:border-emerald-500/60 '+t.card}>
            <button onClick={()=>open(p)} className="block w-full p-5 text-left" aria-label={'Open '+p.name}>
              <div className="mb-4 flex items-center justify-between"><span className="rounded-xl bg-emerald-500/15 p-2.5 text-emerald-600"><FolderOpen size={21}/></span><ArrowUpRight size={18}/></div>
              <h3 className={'truncate text-lg font-bold '+t.heading} title={p.name}>{p.name}</h3>
              <p className={'mt-1 truncate text-xs '+t.muted}>{p.slug} · {p.planTier}</p>
            </button>
            <div className={'flex flex-wrap items-center justify-between gap-2 border-t px-5 py-3 text-xs font-medium '+t.border}>
              <button onClick={()=>show({kind:'edit',project:p})} className="inline-flex items-center gap-1.5 py-1"><Tag size={14}/>Edit details</button>
              <button onClick={()=>show({kind:'ai',project:p})} className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/15 px-3 py-2"><Sparkles size={14}/>Build with AI</button>
            </div>
          </article>)}</div></section>
    })}
    <footer className={'border-t pt-4 text-xs '+t.border+' '+t.muted}>Stackwire Studio · {STACKWIRE_RELEASE} · <a href="/status" className="underline">System status</a></footer>
  </div>;
}
