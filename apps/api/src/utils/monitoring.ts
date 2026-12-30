export function poolAlerts(pool?:{waiting:number;errors:number;max:number}) {
  const alerts:string[]=[];
  if (pool && pool.waiting>=pool.max) alerts.push('Database connection queue is elevated');
  if (pool && pool.errors>0) alerts.push('Database connection errors recorded since startup');
  return alerts;
}

// Only aggregate counts leave the platform. Never send a project name, key, log or user identifier.
export async function notifyOperations(summary:{backupFailures:number;serverErrors:number;poolAlerts:number}) {
  if (!Object.values(summary).some(n=>n>0)) return 'clear';
  if (!process.env.STACKWIRE_ALERT_URL) return 'unconfigured';
  try {
    const url=new URL(process.env.STACKWIRE_ALERT_URL);
    if(url.protocol!=='https:' || url.username || url.password) return 'invalid';
    const result=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{'content-type':'application/json'},
      body:JSON.stringify({event:'stackwire.daily-alert',...summary})});
    return result.ok?'sent':'failed';
  } catch {return 'failed'}
}
