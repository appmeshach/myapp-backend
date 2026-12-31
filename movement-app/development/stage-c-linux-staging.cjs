'use strict';
// Observation-only capability boundary. Never import runtime/entry/construction,
// an authorization publisher, SQL executor, dispatcher or package executable.
const fs=require('node:fs'),path=require('node:path'),net=require('node:net');
const crypto=require('node:crypto'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const encode=x=>Buffer.from(JSON.stringify(x)+'\n');
const base=path.resolve(__dirname,'..');
const sourceSha='1b12d4580ba3053a9b7813c84070423e17f3748c4c3c08873193ebd35280edbe';
const pemSha='96f2634454391cfe0ebcaf7f8410620fb1a502c5f04410ef4cefed3ec5990d59';
const spkiSha='721b59be781d34cbdacbd2ce578df3c736dc38a5f74f5f7e021cb6b6669d5d26';
const packetNames=['evidence.sealed.json','integrity.json'];
const scope='linux_prerequisite_readiness_only';
function check(ok,id){if(!ok)throw Object.assign(new Error(id),{assertion:id});}
function regular(filename,io=fs){
 for(let at=path.resolve(filename);;at=path.dirname(at)){
  const st=io.lstatSync(at);check(!st.isSymbolicLink()&&io.realpathSync(at)===at,'path_ancestry');
  if(path.dirname(at)===at)break;
 }
 check(io.lstatSync(filename).isFile()&&io.lstatSync(filename).nlink===1,'regular_single_link');
 return io.readFileSync(filename);
}
function verifyPackage(expected){
 check(/^[a-f0-9]{64}$/.test(expected??''),'external_package_digest');
 const bytes=regular(path.join(__dirname,'stage-c-linux-runtime-package.json'));
 check(sha(bytes)===expected,'external_package_digest');const record=JSON.parse(bytes),seen=new Set();
 for(const row of record.files){
  check(/^[A-Za-z0-9_./-]+$/.test(row.path)&&!row.path.split('/').some(x=>['','..','.'].includes(x)),'package_path');
  check(!seen.has(row.path),'duplicate_package_path');seen.add(row.path);
  const content=regular(path.join(base,row.path));check(content.length===row.bytes&&sha(content)===row.sha256,'package_artifact_digest');
 }
 check(seen.has('development/stage-c-linux-staging.cjs'),'staging_package_binding');
 check(record.approvedAdapterSha256===sourceSha,'adapter_binding');
 // Verify the safe leaf's bytes BEFORE loading it, then every original source.
 const listBytes=regular(path.join(__dirname,'stage-c-linux/source-allowlist.json'));
 check(sha(listBytes)===sourceSha,'source_allowlist_digest');const list=JSON.parse(listBytes);
 for(const row of [...list.files,...list.reviewFiles])check(sha(regular(path.join(base,row.path)))===row.sha256,'source_digest');
 return record;
}
function recipient(pem){
 check(sha(pem)===pemSha,'recipient_pem');
 const key=crypto.createPublicKey(pem);
 check(key.asymmetricKeyType==='rsa'&&key.asymmetricKeyDetails.modulusLength===3072,'recipient_rsa');
 check(sha(key.export({type:'spki',format:'der'}))===spkiSha,'recipient_spki');return key;
}
function context(env){
 check(env.GITHUB_ACTIONS==='true'&&env.GITHUB_REPOSITORY==='appmeshach/myapp-backend','github_context');
 check(env.GITHUB_REF==='refs/heads/development/stage-c-linux','review_branch');
 check(/^[a-f0-9]{40}$/.test(env.GITHUB_SHA??''),'commit');
 for(const k of ['GITHUB_RUN_ID','GITHUB_RUN_ATTEMPT'])check(/^[1-9][0-9]{0,19}$/.test(env[k]??''),'run_identity');
 return {repository:env.GITHUB_REPOSITORY,commit:env.GITHUB_SHA,runId:env.GITHUB_RUN_ID,runAttempt:env.GITHUB_RUN_ATTEMPT};
}
function layout(temp){
 check(path.isAbsolute(temp)&&path.resolve(temp)===temp,'runner_temp');
 return {node:process.execPath,deno:path.join(temp,'belt-stage-c-tools/deno'),docker:'/usr/bin/docker',
  cache:path.join(temp,'belt-stage-c-public-cache'),npm:path.join(base,'node_modules')};
}
function commands(paths,profile){
 const host=['--host','unix:///var/run/docker.sock'];
 // This is the COMPLETE native capability list. No free-form command arguments.
 return Object.freeze({node:{file:paths.node,args:['--version']},deno:{file:paths.deno,args:['--version']},
  version:{file:paths.docker,args:[...host,'version','--format','{{json .}}']},
  info:{file:paths.docker,args:[...host,'info','--format','{{json .}}']},
  containers:{file:paths.docker,args:[...host,'ps','--all','--quiet','--no-trunc']},
  volumes:{file:paths.docker,args:[...host,'volume','ls','--quiet']},
  networks:{file:paths.docker,args:[...host,'network','ls','--format','{{json .}}']},
  ...Object.fromEntries(Object.entries(profile.images).map(([name,image])=>['image_'+name,
   {file:paths.docker,args:[...host,'image','inspect',image.registryManifest]}]))});
}
async function nativeProcess(command,{timeoutMs,signal}){
 return new Promise(resolve=>{
  let child,done=false,timedOut=false,size=0;const out=[],err=[];
  const finish=(code,started)=>{if(done)return;done=true;clearTimeout(timer);clearTimeout(killTimer);clearTimeout(settlementTimer);signal?.removeEventListener('abort',cancel);
   resolve({code,started,timedOut,cancelled:!!signal?.aborted,settled:!started||child.exitCode!==null||child.signalCode!==null,
    stdout:Buffer.concat(out).toString(),stderrObserved:err.length>0});};
  const cancel=()=>{if(child&&!settlementTimer){child.kill('SIGTERM');killTimer=setTimeout(()=>child.kill('SIGKILL'),250);
   settlementTimer=setTimeout(()=>{finish(null,true);child.stdout.destroy();child.stderr.destroy();child.unref();},1500);}};
  let timer,killTimer,settlementTimer;
  if(signal?.aborted){finish(null,false);return;}
  try{child=spawn(command.file,command.args,{shell:false,windowsHide:true,stdio:['ignore','pipe','pipe'],
   env:{PATH:path.dirname(process.execPath)+':/usr/bin:/bin',LANG:'C.UTF-8',HOME:'/nonexistent',DOCKER_CONFIG:'/nonexistent'}});
  }catch{finish(null,false);return;}
  timer=setTimeout(()=>{timedOut=true;cancel();},timeoutMs);signal?.addEventListener('abort',cancel,{once:true});
  child.stdout.on('data',b=>{size+=b.length;if(size<=4*1024**2)out.push(b);else{timedOut=true;cancel();}});
  child.stderr.on('data',()=>{if(!err.length)err.push(true);});
  child.on('error',()=>finish(null,false));child.on('close',code=>finish(code,true));
 });
}
function executor(allowed,boundary=nativeProcess,signal,deadline=Date.now()+300000){
 return async name=>{
  check(Object.hasOwn(allowed,name),'native_capability_denied');
  check(!signal?.aborted&&Date.now()<deadline,'staging_deadline');
  const result=await boundary(allowed[name],{timeoutMs:Math.min(15000,deadline-Date.now()),signal});
  check(result.started===true&&result.code===0&&!result.timedOut&&!result.cancelled&&result.settled===true,'native_'+name);
  return result.stdout;
 };
}
function tree(directory,{excludeBin=false,io=fs}={}){
 const rows=[];
 function walk(at){
  for(const name of io.readdirSync(at).sort()){
   if(excludeBin&&name==='.bin')continue;
   const f=path.join(at,name),st=io.lstatSync(f);check(!st.isSymbolicLink(),'dependency_redirected');
   if(st.isDirectory())walk(f);else rows.push([path.relative(directory,f).split(path.sep).join('/'),sha(regular(f,io))]);
  }
 }
 walk(directory);return sha(Buffer.from(JSON.stringify(rows)));
}
function disk(at,io=fs){const s=io.statfsSync(at,{bigint:true});return Number(s.bavail*s.bsize/1048576n);}
function memory(io=fs){const m=io.readFileSync('/proc/meminfo','utf8').match(/^MemAvailable:\s+(\d+) kB$/m);check(!!m,'memory_observation');return Math.floor(Number(m[1])/1024);}
async function portFree(port){
 return new Promise(resolve=>{const s=net.createServer();s.once('error',()=>resolve(false));s.listen({host:'127.0.0.1',port,exclusive:true},()=>s.close(()=>resolve(true)));});
}
function observations(paths,io=fs){
 // Only filesystem/syscall boundaries are replaceable in offline tests.
 return {digest:f=>sha(regular(f,io)),text:f=>io.readFileSync(f,'utf8'),
  daemon:()=>{const pid=io.readFileSync('/var/run/docker.pid','utf8').trim();check(/^[1-9][0-9]*$/.test(pid),'daemon_pid');
   const exe=io.readlinkSync('/proc/'+pid+'/exe');check(path.isAbsolute(exe)&&!exe.endsWith(' (deleted)'),'daemon_executable');
   const cmd=io.readFileSync('/proc/'+pid+'/cmdline','utf8').split('\0');check(cmd[0]===exe,'daemon_process_binding');
   check(!cmd.some(x=>/^--(?:host|data-root|config-file)(?:=|$)|^-H/.test(x)),'nondefault_daemon_configuration');
   let config={};try{config=JSON.parse(regular('/etc/docker/daemon.json',io));}catch(e){if(e.code!=='ENOENT')throw e;}
   check(!config.hosts&&!config['data-root']&&!config['containerd-namespace']&&!config.containerd,'nondefault_daemon_configuration');
   return {pid:Number(pid),sha256:sha(regular(exe,io))};},
  tree:()=>tree(paths.npm,{excludeBin:true,io}),memory:()=>memory(io),disk:at=>disk(at,io),port:portFree};
}
async function observe(paths,pins,profile,cacheManifest,read=observations(paths),native=nativeProcess,signal){
 const report={schema:'BELT_LINUX_STAGING_READINESS_V1',scope,runtimeGranted:false,pricingCertified:false,
  status:'HOLD',checks:[],assertion:null,observations:{}};
 const started=Date.now(),deadline=started+300000;
 const step=async(id,fn)=>{report.assertion=id;check(Date.now()<deadline&&!signal?.aborted,'staging_deadline');
  const value=await fn();report.observations[id]=value;report.checks.push(id);return value;};
 try{
  const run=executor(commands(paths,profile),native,signal,deadline);
  await step('resource_staging',()=>{const ram=read.memory(),free=read.disk(base),value={availableMiB:ram,requiredMiB:2368,stagingDiskMiB:free,requiredDiskMiB:10240};
   report.observations.resource_staging=value;check(ram>=2368,'ram_staging');check(free>=10240,'disk_staging');return value;});
  await step('tool_hashes',()=>{for(const [name,pin] of [['node',pins.tools.node],['deno',pins.tools.deno],['docker',pins.tools.docker.members[0]]])check(read.digest(paths[name])===pin.sha256,'tool_'+name);return {verified:['node','deno','docker']};});
  await step('tool_versions',async()=>{check((await run('node')).trim()==='v24.13.1','node_version');check((await run('deno')).split('\n')[0]==='deno 2.1.4 (stable, release, x86_64-unknown-linux-gnu)','deno_version');
   const v=JSON.parse(await run('version'));check(v.Client.Version==='29.10.2'&&v.Server.Version==='29.10.2','docker_versions');return {node:'24.13.1',deno:'2.1.4',docker:'29.10.2'};});
  await step('daemon_identity',()=>{const d=read.daemon();report.observations.daemon_identity=d;check(d.sha256===pins.tools.docker.members[1].sha256,'daemon_hash');return d;});
  await step('npm_tree',()=>{check(read.digest(path.join(base,'package-lock.json'))===pins.dependencies.npm.lockSha256,'npm_lock');const digest=read.tree();check(/^[a-f0-9]{64}$/.test(digest),'npm_tree_digest');return {sha256:digest,independentApproval:'pending'};});
  await step('deno_cache',()=>{check(read.digest(path.join(base,pins.dependencies.denoLock.path))===pins.dependencies.denoLock.sha256,'deno_lock');
   const rows=cacheManifest.files.map(row=>{check(/^[a-f0-9]{64}$/.test(row.name)&&row.name===sha(Buffer.from(row.url))&&new URL(row.url).origin==='https://jsr.io','public_cache_path');
    check(read.digest(path.join(paths.cache,row.name))===row.sha256,'public_cache_hash');return [row.name,row.sha256];});
   check(sha(Buffer.from(JSON.stringify(rows)))===cacheManifest.treeSha256,'public_cache_tree');return {sha256:cacheManifest.treeSha256};});
  const info=await step('docker_store',async()=>{const i=JSON.parse(await run('info'));
   check(i.OSType==='linux'&&i.Architecture==='x86_64'&&i.DockerRootDir==='/var/lib/docker','daemon_platform_root');
   check(i.DriverStatus?.some(row=>row[0]==='driver-type'&&row[1]==='io.containerd.snapshotter.v1'),'containerd_snapshotter');return {root:i.DockerRootDir,store:'verified_containerd_snapshotter'};});
  await step('runtime_disks',()=>{check(!read.text('/etc/containerd/config.toml').match(/^\s*root\s*=\s*["'](?!\/var\/lib\/containerd["'])/m),'containerd_root');
   const docker=read.disk(info.root),containerd=read.disk('/var/lib/containerd');check(docker>=5120&&containerd>=5120,'runtime_disk');return {dockerMiB:docker,containerdMiB:containerd};});
  await step('empty_daemon',async()=>{check((await run('containers')).trim()===''&&(await run('volumes')).trim()==='','empty_daemon');
   const networks=(await run('networks')).trim().split('\n').map(x=>JSON.parse(x));check(networks.length===3&&['bridge','host','none'].every(n=>networks.some(x=>x.Name===n)),'default_network_inventory');
   return networks.map(x=>({name:x.Name,id:x.ID}));});
  await step('six_images',async()=>{const ids={};for(const [name,image] of Object.entries(profile.images)){
   const result=JSON.parse(await run('image_'+name));check(result.length===1,'image_unique');const i=result[0];
   check(i.Id===image.configImageId&&i.Os==='linux'&&i.Architecture==='amd64'&&i.RepoDigests?.includes(image.registryManifest),'image_'+name);ids[name]=i.Id;
  }return ids;});
  await step('ports',async()=>{for(const port of [55431,55434,55433])check(await read.port(port),'loopback_port');return {free:[55431,55434,55433],preserved:55432};});
  await step('resource_final',()=>{const ram=read.memory(),free=read.disk(base),value={availableMiB:ram,requiredMiB:2368,stagingDiskMiB:free,requiredDiskMiB:10240};
   report.observations.resource_final=value;check(ram>=2368&&free>=10240,'fresh_admission');return value;});
  report.status='PASS';report.assertion=null;
 }catch(e){report.assertion=/^[a-z0-9_]+$/.test(e.assertion??'')?e.assertion:report.assertion;}
 report.elapsedMs=Date.now()-started;return report;
}
function packet(report,pem,run,packageSha){
 recipient(pem);check(report.scope===scope&&report.runtimeGranted===false&&report.pricingCertified===false,'readiness_scope');
 const {encryptEnvelope}=require('./stage-c-linux/private-evidence.cjs');
 const sealed=encryptEnvelope(encode({...report,sourceSha256:sourceSha,packageSha256:packageSha,...run}),pem,pemSha);
 const metadata=encode({schema:'BELT_STAGING_SEALED_ARTIFACT_V1',scope,...run,sourceSha256:sourceSha,packageSha256:packageSha,
  runtimeGranted:false,pricingCertified:false,retentionDays:7,recipientPemSha256:pemSha,recipientSpkiSha256:spkiSha,sealedSha256:sha(sealed),sealedBytes:sealed.length});
 return {'evidence.sealed.json':sealed,'integrity.json':metadata};
}
function verifyPacket(files,expected,pem,run,packageSha){
 recipient(pem);check(Object.keys(files).sort().join()===packetNames.slice().sort().join(),'artifact_inventory');
 check(sha(files['integrity.json'])===expected,'metadata_readback');const m=JSON.parse(files['integrity.json']);
 const rebuilt={schema:'BELT_STAGING_SEALED_ARTIFACT_V1',scope,...run,sourceSha256:sourceSha,packageSha256:packageSha,runtimeGranted:false,pricingCertified:false,
  retentionDays:7,recipientPemSha256:pemSha,recipientSpkiSha256:spkiSha,sealedSha256:sha(files['evidence.sealed.json']),sealedBytes:files['evidence.sealed.json'].length};
 check(encode(rebuilt).equals(files['integrity.json']),'metadata_binding');
 const {envelope}=require('./stage-c-github-evidence.cjs');envelope(files['evidence.sealed.json'],pem,{pemSha256:pemSha,spkiSha256:spkiSha});return m;
}
function writePacket(parent,run,files){
 const {noRedirect,assertPrivate}=require('./stage-c-linux/private-evidence.cjs');noRedirect(parent);
 const directory=path.join(parent,`belt-stage-c-staging-${run.runId}-${run.runAttempt}`);fs.mkdirSync(directory,{mode:0o700});assertPrivate(directory);
 for(const name of packetNames){const fd=fs.openSync(path.join(directory,name),'wx',0o600);try{fs.writeFileSync(fd,files[name]);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
 const fd=fs.openSync(directory,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 for(const name of packetNames){const file=path.join(directory,name);assertPrivate(file);check(regular(file).equals(files[name]),'packet_readback');}
 return directory;
}
async function cli(args,env=process.env){
 check(process.platform==='linux'&&process.arch==='x64','linux_amd64_required');
 check(['stage','confirm'].includes(args[0]),'staging_mode_only');check(args.length===2,'staging_arguments');verifyPackage(args[1]);
 const run=context(env),pem=Buffer.from(env.RECIPIENT_PUBLIC_PEM??'');recipient(pem);
 if(args[0]==='confirm'){
  check(env.UPLOAD_OUTCOME==='success'&&/^[1-9][0-9]*$/.test(env.ARTIFACT_ID??'')&&/^[a-f0-9]{64}$/.test(env.ARTIFACT_DIGEST??''),'upload_acknowledgement');
  const directory=path.join(env.RUNNER_TEMP,`belt-stage-c-staging-download-${run.runId}-${run.runAttempt}`);
  check(fs.readdirSync(directory).sort().join()===packetNames.slice().sort().join(),'artifact_inventory');
  const files=Object.fromEntries(packetNames.map(n=>[n,regular(path.join(directory,n))]));verifyPacket(files,env.EXPECTED_METADATA_SHA256,pem,run,args[1]);
  console.log('BELT_LINUX_STAGING=PASS scope=encrypted_readiness_readback_only pricing_certified=no');return 0;
 }
 const pins=JSON.parse(regular(path.join(__dirname,'stage-c-linux-prerequisites.json'))),profile=JSON.parse(regular(path.join(__dirname,'stage-c-linux/runner-profile.json')));
 const manifest=JSON.parse(regular(path.join(__dirname,'stage-c-linux-public-cache.json'))),paths=layout(env.RUNNER_TEMP);
 const controller=new AbortController(),cancel=()=>controller.abort();process.once('SIGTERM',cancel);process.once('SIGINT',cancel);
 let report;try{report=await observe(paths,pins,profile,manifest,undefined,undefined,controller.signal);}finally{process.off('SIGTERM',cancel);process.off('SIGINT',cancel);}
 const files=packet(report,pem,run,args[1]),expected=sha(files['integrity.json']);writePacket(env.RUNNER_TEMP,run,files);verifyPacket(files,expected,pem,run,args[1]);
 // Only fixed nonsecret keys leave the private packet. Never emit probe output.
 fs.appendFileSync(env.GITHUB_OUTPUT,`ready=true\nmetadata_sha256=${expected}\nstaging_exit_code=${report.status==='PASS'?0:2}\n`);
 console.log(`BELT_LINUX_STAGING=${report.status} scope=${scope} check=${report.assertion??'complete'} pricing_certified=no runtime_granted=no`);
 return report.status==='PASS'?0:2;
}
if(require.main===module)cli(process.argv.slice(2)).then(code=>{process.exitCode=code;}).catch(()=>{
 console.log('BELT_LINUX_STAGING=HOLD check=staging_gate pricing_certified=no runtime_granted=no no_retry=yes');process.exitCode=2;
});
module.exports={sha,scope,encode,regular,verifyPackage,recipient,context,layout,commands,nativeProcess,executor,tree,observations,observe,packet,verifyPacket,writePacket,cli};
