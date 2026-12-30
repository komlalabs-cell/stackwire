// Collect identical lookups only until dispatch. No result survives a database
// round trip, so later requests always observe a fresh authorization decision.
export function coalesce<T>(lookup:(key:string)=>Promise<T>) {
  const pending = new Map<string,Promise<T>>();
  return (key:string) => {
    const existing=pending.get(key);
    if(existing) return existing;
    const work = new Promise<T>((resolve,reject)=>{
      setImmediate(()=>{
        pending.delete(key);
        lookup(key).then(resolve,reject);
      });
    });
    pending.set(key,work);
    return work;
  };
}
