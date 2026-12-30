'use client';

import {useEffect,useState} from 'react';
import Link from 'next/link';
import {API_BASE,STACKWIRE_RELEASE} from '@/lib/api';

export default function StatusPage(){
  const [sample,setSample]=useState<{api:string;database:string;checkedAt:string;version?:string}>();
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    const check=async()=>{
      try {
        const response=await fetch(API_BASE+'/status',{cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])});
        const data=await response.json();
        if(data.api!=='operational'||(!response.ok&&response.status!==503)) throw Error();
        if(!controller.signal.aborted) setSample(data);
      }catch{
        if(!controller.signal.aborted)setSample({api:'unreachable',database:'unknown',checkedAt:new Date().toISOString()});
      }
    };
    void check();
    const timer=setInterval(check,60000);
    return ()=>{controller.abort();clearInterval(timer)};
  },[retry]);
  return <main className="min-h-screen bg-slate-950 px-5 py-16 text-slate-100">
    <div className="mx-auto max-w-2xl space-y-8">
      <header className="flex justify-between text-sm"><b>Stackwire</b><Link href="/dashboard" className="text-emerald-300">Open Studio →</Link></header>
      <h1 className="text-4xl font-semibold tracking-tight">System status</h1>
      <section aria-live="polite" className="divide-y divide-slate-800 rounded-2xl border border-slate-800 bg-slate-900 px-6">
        {Object.entries({'API':sample?.api,'PostgreSQL':sample?.database}).map(([label,value])=>
          <div key={label} className="flex justify-between py-6"><strong>{label}</strong>
          <span className={'capitalize '+(!value?'text-slate-400':value==='operational'?'text-emerald-300':'text-amber-300')}>● {value??'Checking'}</span></div>)}
      </section>
      <div className="flex flex-wrap items-center justify-between gap-4 text-sm text-slate-300">
        <span>{sample?'Checked '+new Date(sample.checkedAt).toLocaleString():'Checking services…'}</span>
        <button className="rounded-lg border border-slate-600 px-4 py-2" onClick={()=>setRetry(n=>n+1)}>Check again</button>
      </div>
      <p className="text-sm leading-6 text-slate-400">Updates every minute while open. This checks API reachability and a database query. Messaging, file storage and historical uptime are outside this check.</p>
      <footer className="text-xs text-slate-400">{STACKWIRE_RELEASE}{sample?.version?' · API v'+sample.version:''}</footer>
    </div>
  </main>;
}
