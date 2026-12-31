// Resource probes and quiescence observations share this queue. Cancelling a
// waiter never releases a running operation or permits overlapping observers.
export function createObservationQueue() {
  let tail=Promise.resolve();
  return async function exclusive(work,signal){
    const previous=tail;let release,abort;
    tail=new Promise(resolve=>{release=resolve;});
    try{
      await Promise.race([previous,new Promise((_,reject)=>{
        abort=()=>reject(signal.reason??new Error('Observation cancelled'));
        signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
      })]);
      signal.throwIfAborted();return await work();
    }finally{signal.removeEventListener('abort',abort);previous.finally(release);}
  };
}
