'use strict';
// Acquisition/session boundary only. No acceptance entry, authorization or SQL API.
// R4 delta from the pinned R3 bootstrap: split the two npm config sources.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),zlib=require('node:zlib');
const {spawn}=require('node:child_process'),{pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'..'),baseSha='bb3ce14b670c48758f88507c63a0da4361db78e8399da8afaf43eb19dd699886';
const sha=b=>crypto.createHash('sha256').update(b).digest('hex'),json=x=>Buffer.from(JSON.stringify(x)+'\n');
const nativeSource='supabase/release-candidates/pricing-policy-v04/stage-c-local-acceptance-driver-wrapper-r4/native-command.mjs';
function check(ok,id){if(!ok)throw Object.assign(new Error(id),{assertion:id});}
function plain(file){for(let at=path.resolve(file);;at=path.dirname(at)){check(!fs.lstatSync(at).isSymbolicLink()&&fs.realpathSync(at)===at,'ancestry');if(path.dirname(at)===at)break;}
 const s=fs.lstatSync(file);check(s.isFile()&&s.nlink===1,'regular_file');return fs.readFileSync(file);}
function absent(file){try{fs.lstatSync(file);throw Error('existing_entry');}catch(e){if(e.code!=='ENOENT')throw e;}}
function exclusive(file,bytes,mode=0o600){const fd=fs.openSync(file,'wx',mode);try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}check(plain(file).equals(bytes),'file_readback');}
function safeName(name){check(typeof name==='string'&&!name.startsWith('/')&&!name.includes('\\')&&!name.split('/').some(x=>['.','..',''].includes(x)),'archive_path');return name;}
function tar(bytes){
 const b=zlib.gunzipSync(bytes,{maxOutputLength:400*1024**2}),items=[];let at=0,long=null;
 while(at+512<=b.length){const h=b.subarray(at,at+512);if(h.every(x=>x===0))break;
  const text=(a,n)=>h.subarray(a,a+n).toString().split('\0')[0],oct=(a,n)=>{const s=text(a,n).trim();check(/^[0-7]*$/.test(s),'tar_number');return parseInt(s||'0',8);};
  let sum=0;for(let i=0;i<512;i++)sum+=i>=148&&i<156?32:h[i];check(sum===oct(148,8),'tar_header');
  const size=oct(124,12);check(Number.isSafeInteger(size)&&at+512+size<=b.length,'tar_size');const body=b.subarray(at+512,at+512+size),type=String.fromCharCode(h[156]||48);
  if(type==='L'){check(!long,'tar_long_duplicate');long=body.toString().replace(/\0+$/,'');}
  else{let name=long??[text(345,155),text(0,100)].filter(Boolean).join('/');long=null;name=name.replace(/\/$/,'');safeName(name);
   check(['0','2','5'].includes(type),'tar_type');const link=type==='2'?text(157,100):null;
   if(link){check(!path.posix.isAbsolute(link)&&!link.includes('\\'),'tar_link');check(path.posix.normalize(path.posix.join(path.posix.dirname(name),link)).startsWith(name.split('/')[0]+'/'),'tar_link_escape');}
   items.push({name,type,body,link});}
  at+=512+Math.ceil(size/512)*512;
 }
 check(!long&&new Set(items.map(x=>x.name)).size===items.length,'tar_duplicate');return items;
}
function zipDeno(bytes){
 let end=-1;for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--)if(bytes.readUInt32LE(i)===0x06054b50){end=i;break;}
 check(end>=0&&bytes.readUInt16LE(end+8)===1&&bytes.readUInt16LE(end+10)===1&&end+22+bytes.readUInt16LE(end+20)===bytes.length,'zip_inventory');
 const at=bytes.readUInt32LE(end+16);check(at+46<=end&&bytes.readUInt32LE(at)===0x02014b50,'zip_directory');
 const flags=bytes.readUInt16LE(at+8),method=bytes.readUInt16LE(at+10),compressed=bytes.readUInt32LE(at+20),size=bytes.readUInt32LE(at+24),len=bytes.readUInt16LE(at+28);
 check(!(flags&1)&&[0,8].includes(method)&&bytes.subarray(at+46,at+46+len).toString()==='deno'&&size<=160*1024**2,'zip_entry');
 const local=bytes.readUInt32LE(at+42);check(bytes.readUInt32LE(local)===0x04034b50,'zip_local');const nl=bytes.readUInt16LE(local+26),extra=bytes.readUInt16LE(local+28);
 check(bytes.subarray(local+30,local+30+nl).toString()==='deno'&&bytes.readUInt16LE(local+8)===method,'zip_local_binding');
 const start=local+30+nl+extra;check(start+compressed<=at,'zip_bounds');const body=method===0?bytes.subarray(start,start+compressed):zlib.inflateRawSync(bytes.subarray(start,start+compressed),{maxOutputLength:160*1024**2});
 check(body.length===size,'zip_size');return body;
}
function elf(bytes,pin){check(bytes.length===pin.bytes&&sha(bytes)===pin.sha256,'elf_digest');check(bytes.subarray(0,6).toString('hex')==='7f454c460201'&&bytes.readUInt16LE(18)===62,'elf_amd64');}
function checksum(text,pin){const rows=text.trim().split(/\r?\n/).map(x=>x.match(/^([a-f0-9]{64})\s+\*?(.+)$/)).filter(x=>x&&x[2]===pin.archive);check(rows.length===1&&rows[0][1]===pin.archiveSha256,'publisher_checksum');}
function verifiedArchive(bytes,text,pin){checksum(text,pin);check(sha(bytes)===pin.archiveSha256,'archive_digest');return bytes;}
async function download(url,{limit=200*1024**2,signal,request=fetch,redirects=0}={}){
 const u=new URL(url);check(u.protocol==='https:'&&!u.username&&!u.password,'https_only');
 check(['nodejs.org','github.com','release-assets.githubusercontent.com','objects.githubusercontent.com','download.docker.com','jsr.io'].includes(u.hostname),'download_host');
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),120000),abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
 try{const r=await request(u,{redirect:'manual',signal:controller.signal,headers:{Accept:'application/octet-stream'}});
  if([301,302,303,307,308].includes(r.status)){check(redirects<3&&['github.com','release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(u.hostname),'redirect_origin');const next=new URL(r.headers.get('location'),u);check(['release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(next.hostname),'redirect_destination');return await download(next.href,{limit,signal,request,redirects:redirects+1});}
  check(r.status===200,'download_http');const chunks=[];let size=0;for await(const b of r.body){size+=b.length;check(size<=limit,'download_size');chunks.push(Buffer.from(b));}return Buffer.concat(chunks);
 }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}
function verify(expected){
 check(/^[a-f0-9]{64}$/.test(expected??''),'external_bootstrap_digest');
 const bytes=plain(path.join(__dirname,'stage-c-linux-npm-config-package.json'));
 check(sha(bytes)===expected,'npm_config_package_digest');const p=JSON.parse(bytes);
 check(p.schema==='BELT_LINUX_NPM_CONFIG_FIX_V1'&&p.preparationOnly===true&&
  p.runtimeAuthorized===false&&p.publicationAuthorized===false,'npm_config_package_scope');
 const files=['development/stage-c-linux-bootstrap-r4.cjs','development/stage-c-linux-npm-config.test.cjs'];
 check(JSON.stringify(p.files.map(x=>x.path))===JSON.stringify(files),'npm_config_file_scope');
 for(const row of p.files){const bytes=plain(path.join(root,row.path));check(sha(bytes)===row.sha256&&bytes.length===row.bytes,'npm_config_source');}
 const integration=plain(path.join(__dirname,'stage-c-linux-r3-integration-package.json'));
 check(p.approvedR3IntegrationSha256==='f4e278deabe40131607e409021828d6d0180b7d519ecbedbeb3ad51338a71aaa'&&
  sha(integration)===p.approvedR3IntegrationSha256,'r3_integration_binding');
 check(p.approvedR3IpFixSha256==='6ad93d9265714a6966890c17298370e8b9168e275450c0549eda2df3b8f0ad18'&&
  JSON.parse(integration).evidencePackageSha256===p.approvedR3IpFixSha256,'r3_ip_fix_binding');
 require('./stage-c-linux-bootstrap-r3.cjs').verify(p.approvedR3IpFixSha256);
 return p;
}
function paths(env){check(/^[1-9][0-9]{0,19}$/.test(env.GITHUB_RUN_ID??'')&&/^[1-9][0-9]{0,19}$/.test(env.GITHUB_RUN_ATTEMPT??''),'run_identity');
 check(env.GITHUB_RUN_ATTEMPT==='1','no_rerun');
 const temp=env.RUNNER_TEMP;check(path.isAbsolute(temp??'')&&path.resolve(temp)===temp,'temp_path');
 return {work:path.join(temp,`belt-stage-c-bootstrap-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`),temp,
  node:path.join(temp,`belt-stage-c-bootstrap-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`,'node/node-v24.13.1-linux-x64/bin/node'),
  deno:path.join(temp,'belt-stage-c-tools'),cache:path.join(temp,'belt-stage-c-public-cache'),npm:path.join(root,'node_modules')};}
function resource(p){const text=fs.readFileSync('/proc/meminfo','utf8'),m=text.match(/^MemAvailable:\s+(\d+) kB$/m),s=fs.statfsSync(p,{bigint:true});
 const value={availableMiB:m?Math.floor(Number(m[1])/1024):0,freeMiB:Number(s.bavail*s.bsize/1048576n)};if(value.availableMiB<2368||value.freeMiB<10240)throw Object.assign(Error('resource_admission'),{assertion:'resource_admission',resources:value});return value;}
function cleanEnv(p,env){const out={PATH:path.dirname(p.node)+':/usr/bin:/bin',HOME:path.join(p.work,'home'),TMPDIR:p.work,LANG:'C.UTF-8',DOCKER_CONFIG:path.join(p.work,'docker-client')};
 for(const name of ['GITHUB_ACTIONS','GITHUB_REPOSITORY','GITHUB_REF','GITHUB_SHA','GITHUB_RUN_ID','GITHUB_RUN_ATTEMPT','RUNNER_TEMP','RUNNER_ENVIRONMENT','RUNNER_OS','RUNNER_ARCH','GITHUB_OUTPUT','RECIPIENT_PUBLIC_PEM'])if(env[name]!==undefined)out[name]=env[name];return out;}
function acquisitionInvocation(p, env, uid, gid) {
  const digest = env.APPROVED_BOOTSTRAP_SHA256;
  const childEnv = cleanEnv(p, env);
  if (digest !== undefined) childEnv.APPROVED_BOOTSTRAP_SHA256 = digest;
  return {
    args: ['--reuid', String(uid), '--regid', String(gid), '--clear-groups', '--no-new-privs',
      p.node, __filename, 'acquire', digest],
    env: childEnv,
  };
}
async function nativeRunner(){return (await import(pathToFileURL(path.join(root,nativeSource)))).runNative;}
function npmConfigPaths(work) {
  return [path.join(work, 'npm-user.npmrc'), path.join(work, 'npm-global.npmrc')];
}
function commandPlan(p,pins){const [userConfig,globalConfig]=npmConfigPaths(p.work);return {
 npm:{file:p.node,args:[path.join(path.dirname(path.dirname(p.node)),'lib/node_modules/npm/bin/npm-cli.js'),'ci','--ignore-scripts','--no-audit','--no-fund','--registry=https://registry.npmjs.org',
  '--userconfig='+userConfig,'--globalconfig='+globalConfig],timeoutMs:480000},
 images:Object.entries(pins.images).map(([name])=>({name,file:'/usr/bin/docker',args:['--host','unix:///var/run/docker.sock','pull','--platform','linux/amd64',require('./stage-c-linux/runner-profile.json').images[name].registryManifest],timeoutMs:180000}))};}

async function installPinnedNpm(p,pins,{env,signal,run},io=fs,uid=process.getuid?.(),gid=process.getgid?.()) {
  check(Number.isSafeInteger(uid)&&uid>0&&Number.isSafeInteger(gid)&&gid>0,'npm_config_identity');
  check(path.isAbsolute(p.work)&&path.resolve(p.work)===p.work,'npm_config_workspace');
  const sameEntry=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
  function workspace() {
    const work=io.lstatSync(p.work);
    check(work.uid===uid&&work.gid===gid&&(work.mode&0o7777)===0o700,'npm_config_workspace');
    for(let at=p.work;;at=path.dirname(at)) {
      const stat=at===p.work?work:io.lstatSync(at);
      check(stat.isDirectory()&&!stat.isSymbolicLink()&&io.realpathSync(at)===at&&
        (stat.uid===0||stat.uid===uid)&&(stat.mode&0o022)===0,'npm_config_ancestry');
      if(path.dirname(at)===at) return work;
    }
  }
  function checkFile(stat) {
    check(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.uid===uid&&stat.gid===gid&&
      (stat.mode&0o7777)===0o600&&stat.size===0,'npm_config_file');
  }
  const filenames=npmConfigPaths(p.work);
  const records=[];
  let admitted;
  function recheck() {
    check(sameEntry(workspace(),admitted),'npm_config_workspace_changed');
    for(const [file,opened] of records) {
      const stat=io.lstatSync(file);
      checkFile(stat);
      check(io.realpathSync(file)===file&&sameEntry(stat,opened)&&stat.ctimeMs===opened.ctimeMs,
        'npm_config_file_changed');
    }
  }
  function checkConfig(operation) {
    try { operation(); }
    catch(error) {
      if(error.assertion) throw error;
      check(false,error.code==='EEXIST'?'npm_config_collision':'npm_config_io');
    }
  }
  checkConfig(()=>{
    admitted=workspace();
    for(const file of filenames) {
      recheck();
      try {
        io.lstatSync(file);
        check(false,'npm_config_collision');
      } catch(error) {
        if(error.code!=='ENOENT') throw error;
      }
      const flags=fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|(fs.constants.O_NOFOLLOW??0);
      const fd=io.openSync(file,flags,0o600);
      try {
        io.fsyncSync(fd);
        const opened=io.fstatSync(fd);
        checkFile(opened);
        records.push([file,opened]);
      } finally { io.closeSync(fd); }
    }
    check(!sameEntry(records[0][1],records[1][1]),'npm_config_alias');
    recheck();
  });
  const plan=commandPlan(p,pins).npm;
  const result=await run(plan.file,plan.args,{cwd:root,env:{...cleanEnv(p,env),
    npm_config_cache:path.join(p.work,'npm-cache')},signal,timeoutMs:plan.timeoutMs,maxBytes:1048576});
  checkConfig(recheck);
  check(result.exitCode===0&&result.signal===null,'npm_install');
}
async function acquire({env=process.env,signal,request=fetch,run,io={exclusive,plain,absent,mkdir:(f)=>fs.mkdirSync(f,{mode:0o700})}}={}){
 const p=paths(env),pins=JSON.parse(io.plain(path.join(__dirname,'stage-c-linux-prerequisites.json'))),cache=JSON.parse(io.plain(path.join(__dirname,'stage-c-linux-public-cache.json')));
 const get=(url,limit)=>download(url,{limit,signal,request});
 // Verify the exact already checksum-verified Node archive and EVERY extracted file
 // before npm is executed; no dependency script or arbitrary package command runs.
 const nb=io.plain(path.join(p.work,'node.tar.gz'));check(sha(nb)===pins.tools.node.archiveSha256,'node_archive');
 for(const item of tar(nb)){if(item.type==='0')check(sha(io.plain(path.join(p.work,'node',item.name)))===sha(item.body),'node_bundle_member');}
 for(const [kind,unpack] of [['deno',b=>[{name:'deno',body:zipDeno(b)}]],['docker',b=>tar(b).filter(x=>x.type==='0')]]){
  const pin=pins.tools[kind],bytes=verifiedArchive(await get(pin.origin+pin.archive,100*1024**2),(await get(pin.checksumUrl,65536)).toString(),pin),files=unpack(bytes);
  const expected=kind==='deno'?[{member:'deno',...pin}]:pin.members;
  check(files.length===expected.length&&new Set(files.map(x=>x.name)).size===expected.length,'tool_inventory');
  for(const wanted of expected){const item=files.find(x=>x.name===wanted.member);check(!!item,'tool_member_missing');elf(item.body,wanted);}
  const directory=kind==='deno'?p.deno:path.join(p.work,'docker');io.absent(directory);io.mkdir(directory);
  for(const wanted of expected){const item=files.find(x=>x.name===wanted.member);io.exclusive(path.join(directory,path.posix.basename(item.name)),item.body,0o500);}
 }
 io.absent(p.cache);io.mkdir(p.cache);let cursor=0;
 const worker=async()=>{while(cursor<cache.files.length){const row=cache.files[cursor++],u=new URL(row.url);check(u.origin==='https://jsr.io'&&!u.search&&!u.hash&&!u.username&&!u.password&&sha(Buffer.from(row.url))===row.name,'cache_url');safeName(row.name);
  const body=await get(row.url,8*1024**2),bytes=Buffer.concat([body,Buffer.from('\n// denoCacheMetadata='),Buffer.from(JSON.stringify({url:row.url}))]);check(sha(bytes)===row.sha256,'cache_digest');io.exclusive(path.join(p.cache,row.name),bytes);}};
 const workers=await Promise.allSettled([worker(),worker(),worker(),worker()]);check(workers.every(x=>x.status==='fulfilled'),'cache_acquisition');
 check(sha(Buffer.from(JSON.stringify(cache.files.map(x=>[x.name,x.sha256]))))===pins.dependencies.portablePublicDenoCache.treeSha256,'cache_tree');
 check(sha(io.plain(path.join(root,'package-lock.json')))===pins.dependencies.npm.lockSha256,'npm_lock');
 for(const f of [p.npm,path.join(root,'.npmrc'),path.join(path.dirname(root),'.npmrc'),path.join(root,'npm-shrinkwrap.json')])io.absent(f);
 await installPinnedNpm(p,pins,{env,signal,run});
 check(sha(io.plain(path.join(root,'package-lock.json')))===pins.dependencies.npm.lockSha256,'npm_lock_changed');
 return {status:'PASS',scope:'pinned_dependency_acquisition_only',pricingCertified:false,runtimeGranted:false,archives:['node','deno','docker'],cacheFiles:cache.files.length,npmScriptsExecuted:false};
}
function bridgeName(env){return 'belt'+sha(Buffer.from(env.GITHUB_RUN_ID+':'+env.GITHUB_RUN_ATTEMPT)).slice(0,10);}
function subnet(routes){
 const number=s=>{const a=s.split('.').map(Number);check(a.length===4&&a.every(x=>Number.isInteger(x)&&x>=0&&x<=255),'route_ipv4');return a.reduce((v,x)=>v*256+x,0);};
 const interval=s=>{const [ip,p='32']=s.split('/'),bits=Number(p);check(Number.isInteger(bits)&&bits>=0&&bits<=32,'route_prefix');const size=2**(32-bits),first=Math.floor(number(ip)/size)*size;return [first,first+size-1];};
 const occupied=routes.filter(x=>x.dst&&x.dst!=='default').map(x=>interval(x.dst));
 for(const candidate of ['192.168.251.1/24','192.168.252.1/24','172.30.251.1/24']){const [a,b]=interval(candidate);if(!occupied.some(([c,d])=>a<=d&&c<=b))return candidate;}
 throw Object.assign(Error('bridge_subnet'),{assertion:'bridge_subnet'});
}
function daemonConfig(bridge,bip){check(/^belt[a-f0-9]{10}$/.test(bridge)&&['192.168.251.1/24','192.168.252.1/24','172.30.251.1/24'].includes(bip),'bridge_binding');return {bridge,bip,iptables:false,ip6tables:false,'ip-forward':false,'ip-masq':false,'userland-proxy':false,features:{'containerd-snapshotter':true},'max-download-attempts':1};}
function sameBridge(links,expected){return links.length===1&&links[0].ifindex===expected.ifindex&&links[0].address===expected.address;}
const hostDiagnostics=require('./stage-c-host-utility-diagnostics.cjs');
const hostUtilities=require('./stage-c-noble-ip-utility.cjs').createHostUtilityChecks();
function hostHelpers(){return hostUtilities.admit();}
function hostExecutable(file,helpers,utilities=hostUtilities){
 if(Object.hasOwn(helpers,file))return utilities.executableFor(file,helpers[file]);
 check(!hostDiagnostics.paths.includes(file),'host_utility_not_admitted');
 return file;
}
function observerReadback(files,expected,pem,ctx){const stage=require('./stage-c-linux-staging.cjs');stage.verifyPacket(files,expected,pem,ctx,baseSha);return {metadataSha256:expected,files:Object.fromEntries(Object.entries(files).map(([n,bytes])=>[n,bytes.toString('base64')]))};}
function namespaceProcesses(io=fs,self=process.pid){return io.readdirSync('/proc').filter(n=>/^[1-9][0-9]*$/.test(n)&&Number(n)!==self).filter(n=>{try{const stat=io.readFileSync('/proc/'+n+'/stat','utf8');return stat.slice(stat.lastIndexOf(')')+2).split(' ')[0]!=='Z';}catch(e){if(e.code==='ENOENT')return false;throw e;}}).map(Number);}
async function session({env=process.env,signal}={}){
 const p=paths(env),pins=JSON.parse(plain(path.join(__dirname,'stage-c-linux-prerequisites.json'))),stage=require('./stage-c-linux-staging.cjs');
 check(process.getuid()===0&&process.pid===1,'private_pid_init');
 for(const name of ['mnt','pid'])check(fs.readlinkSync('/proc/self/ns/'+name)!==env['BELT_PARENT_'+name.toUpperCase()+'_NS'],'private_namespace');
 const uid=Number(env.BELT_RUNNER_UID),gid=Number(env.BELT_RUNNER_GID);check(Number.isSafeInteger(uid)&&uid>0&&Number.isSafeInteger(gid)&&gid>0,'runner_identity');
 const run=await nativeRunner(),safeEnv=cleanEnv(p,env),controller=new AbortController(),abort=()=>controller.abort();let helpers={};signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
 let daemon=null,bridge=null,bridgeIdentity=null,bridgePending=false,settled=false,unresolvedNative=false,stagingExit=2,report={schema:'BELT_LINUX_BOOTSTRAP_V1',scope:'pinned_dependency_acquisition_only',pricingCertified:false,runtimeGranted:false,status:'HOLD',checks:[],assertion:null};
 const wholeTimer=setTimeout(()=>controller.abort(),2100000);
 const invoke=async(file,args,ms=15000,independent=false,childEnv=safeEnv)=>{const executable=hostExecutable(file,helpers);let r;try{r=await run(executable,args,{env:childEnv,signal:independent?new AbortController().signal:controller.signal,timeoutMs:ms,maxBytes:1048576});}catch(e){if(e.settled===false)unresolvedNative=true;throw e;}
  if(r.exitCode!==0||r.signal!==null){const text=r.stdout.toString(),child=text.match(/BELT_LINUX_BOOTSTRAP=HOLD check=([a-z0-9_]{1,64})/);if(text.includes('settlement=unconfirmed'))unresolvedNative=true;throw Object.assign(Error('native_result'),{assertion:'native_result',nativeExit:r.exitCode,elapsedMs:r.elapsedMs,childAssertion:child?.[1]??null});}return r.stdout.toString();};
 const step=async(id,fn)=>{report.phase=id;report.assertion=id;const v=await fn();report.checks.push(id);return v;};
 try{
  report.resources=resource(p.work);helpers=hostHelpers();report.hostUtilities=Object.fromEntries(Object.entries(helpers).map(([file,record])=>[file,record.digest]));
  await step('dependency_acquisition',()=>{
   const child=acquisitionInvocation(p,env,uid,gid);
   return invoke('/usr/bin/setpriv',child.args,900000,false,child.env);
  });
  report.acquisition=JSON.parse(plain(path.join(p.work,'acquisition.json')));check(report.acquisition.status==='PASS'&&report.acquisition.pricingCertified===false&&report.acquisition.runtimeGranted===false,'acquisition_report');
  report.afterAcquisition=resource(p.work);
  // Mount changes are namespace-local. Never replace the stock VM daemon,
  // socket, data roots, binaries, config files or its network/firewall rules.
  await step('private_mounts',async()=>{
   await invoke('/usr/bin/mount',['--make-rprivate','/']);const isolated=path.join(p.work,'isolated');fs.mkdirSync(isolated,{mode:0o700});
   for(const [name,target] of [['run','/run'],['docker','/var/lib/docker'],['containerd','/var/lib/containerd'],['etc-docker','/etc/docker'],['etc-containerd','/etc/containerd']]){
    const source=path.join(isolated,name);fs.mkdirSync(source,{mode:0o700});check(fs.lstatSync(target).isDirectory()&&!fs.lstatSync(target).isSymbolicLink(),'mount_target');await invoke('/usr/bin/mount',['--bind',source,target]);}
   for(const n of ['bin-upper','bin-work'])fs.mkdirSync(path.join(isolated,n),{mode:0o700});
   check(!p.work.includes(',')&&!p.work.includes(':'),'overlay_path');await invoke('/usr/bin/mount',['-t','overlay','overlay','-o',`lowerdir=/usr/bin,upperdir=${isolated}/bin-upper,workdir=${isolated}/bin-work`,'/usr/bin']);
   for(const member of pins.tools.docker.members){const src=path.join(p.work,'docker',path.posix.basename(member.member));elf(plain(src),member);const tmp='/usr/bin/.belt-'+path.posix.basename(member.member);exclusive(tmp,plain(src),0o500);fs.renameSync(tmp,'/usr/bin/'+path.posix.basename(member.member));}
  });
  await step('owned_bridge',async()=>{
   bridge=bridgeName(env);const before=JSON.parse(await invoke('/usr/sbin/ip',['-j','link','show']));check(!before.some(x=>x.ifname===bridge),'bridge_absent');
   const routes=JSON.parse(await invoke('/usr/sbin/ip',['-j','-4','route','show','table','all'])),bip=subnet(routes);
   bridgePending=true;
   await invoke('/usr/sbin/ip',['link','add','name',bridge,'type','bridge']);const links=JSON.parse(await invoke('/usr/sbin/ip',['-j','link','show','dev',bridge]));check(links.length===1,'bridge_unique');
   bridgeIdentity={ifindex:links[0].ifindex,address:links[0].address};check(Number.isSafeInteger(bridgeIdentity.ifindex)&&typeof bridgeIdentity.address==='string','bridge_identity');
   bridgePending=false;
   exclusive('/etc/docker/daemon.json',json(daemonConfig(bridge,bip)));exclusive('/etc/containerd/config.toml',Buffer.from('version = 2\nroot = "/var/lib/containerd"\n'));
  });
  await step('private_daemon',async()=>{
   report.beforeDaemon=resource(p.work);
   daemon=spawn('/usr/bin/dockerd',[],{env:safeEnv,stdio:['ignore','pipe','pipe']});daemon.stdout.resume();daemon.stderr.resume();
   daemon.on('error',()=>{});const end=Date.now()+30000;let ready=false;
   while(Date.now()<end&&!controller.signal.aborted){check(daemon.exitCode===null&&daemon.signalCode===null,'daemon_early_exit');try{const v=JSON.parse(await invoke('/usr/bin/docker',['--host','unix:///var/run/docker.sock','version','--format','{{json .}}'],2000));ready=v.Server?.Version==='29.10.2';if(ready)break;}catch{}await new Promise(r=>setTimeout(r,250));}
   check(ready,'daemon_readiness');report.daemonPid=daemon.pid;
   const after=JSON.parse(await invoke('/usr/sbin/ip',['-j','link','show','dev',bridge]));check(after.length===1&&after[0].ifindex===bridgeIdentity.ifindex,'bridge_after_daemon');bridgeIdentity.address=after[0].address;
  });
  await step('six_image_acquisition',async()=>{for(const image of commandPlan(p,pins).images){resource(p.work);await invoke(image.file,image.args,image.timeoutMs);}report.imageCount=6;});
  await step('read_only_observer',async()=>{const r=await run(p.node,[path.join(__dirname,'stage-c-linux-staging.cjs'),'stage',baseSha],{env:safeEnv,signal:controller.signal,timeoutMs:305000,maxBytes:1048576});stagingExit=r.exitCode;check(r.exitCode===0&&r.signal===null,'staging_hold');});
  report.status='PASS';report.assertion=null;
 }catch(e){if(e.settled===false)unresolvedNative=true;report.assertion=/^[a-z0-9_]+$/.test(e.assertion??'')?e.assertion:report.assertion??'bootstrap_operation';
  report.diagnostic={phase:report.phase??'admission',assertion:report.assertion,category:controller.signal.aborted?'cancelled':e.code==='ETIMEDOUT'?'timeout':'operation',nativeExit:Number.isInteger(e.nativeExit)?e.nativeExit:null,elapsedMs:Number.isFinite(e.elapsedMs)?e.elapsedMs:null,childAssertion:e.childAssertion??null};hostDiagnostics.attachUtility(report.diagnostic,e);if(e.resources)report.diagnostic.resources={requiredMiB:2368,observedMiB:e.resources.availableMiB,requiredDiskMiB:10240,observedDiskMiB:e.resources.freeMiB};}
 finally{
  // Independent settlement; never inherit an already-aborted acquisition signal.
  if(daemon){try{check(fs.readlinkSync('/proc/'+daemon.pid+'/exe')==='/usr/bin/dockerd'&&sha(fs.readFileSync('/proc/'+daemon.pid+'/exe'))===pins.tools.docker.members[1].sha256,'settlement_identity');daemon.kill('SIGTERM');
    const end=Date.now()+10000;while(daemon.exitCode===null&&daemon.signalCode===null&&Date.now()<end)await new Promise(r=>setTimeout(r,50));
    if(daemon.exitCode===null&&daemon.signalCode===null){daemon.kill('SIGKILL');await new Promise(r=>setTimeout(r,250));}settled=daemon.exitCode!==null||daemon.signalCode!==null;
   }catch(e){if(e.code==='ENOENT'&&(daemon.exitCode!==null||daemon.signalCode!==null))settled=true;}
  }else settled=true;
  if(bridgeIdentity)try{const links=JSON.parse(await invoke('/usr/sbin/ip',['-j','link','show'],3000,true)).filter(x=>x.ifname===bridge);
   if(links.length){check(sameBridge(links,bridgeIdentity),'bridge_cleanup_identity');await invoke('/usr/sbin/ip',['link','delete','dev',bridge],3000,true);}
   const remaining=JSON.parse(await invoke('/usr/sbin/ip',['-j','link','show'],3000,true));check(!remaining.some(x=>x.ifname===bridge),'bridge_absence_readback');
  }catch{settled=false;}
  if(unresolvedNative||bridgePending)settled=false;
  try{const until=Date.now()+3000;let active=namespaceProcesses();while(active.length&&Date.now()<until){await new Promise(r=>setTimeout(r,50));active=namespaceProcesses();}report.remainingNamespaceProcesses=active.length;if(active.length)settled=false;}catch{settled=false;}
  if(!settled){report.status='HOLD';report.assertion='settlement_unconfirmed';}
  report.settlement=settled?'confirmed':'unconfirmed';report.bridgePending=bridgePending;report.stagingExit=stagingExit;
  // Existing sealer/packet/readback; separate parent prevents a staging packet collision.
  try{const parent=path.join(p.work,'evidence');fs.mkdirSync(parent,{mode:0o700});const ctx=stage.context(env),pem=Buffer.from(env.RECIPIENT_PUBLIC_PEM??'');
   const observer=path.join(p.temp,`belt-stage-c-staging-${ctx.runId}-${ctx.runAttempt}`);
   try{if(fs.existsSync(observer)){
     const inner=Object.fromEntries(['evidence.sealed.json','integrity.json'].map(n=>[n,plain(path.join(observer,n))]));
     const outputs=fs.readFileSync(env.GITHUB_OUTPUT,'utf8').split('\n').filter(x=>x.startsWith('metadata_sha256='));check(outputs.length===1,'observer_digest_output');
     report.observerPacket=observerReadback(inner,outputs[0].slice('metadata_sha256='.length),pem,ctx);
    }else check(stagingExit!==0,'observer_evidence_absent');
   }catch{report.status='HOLD';report.assertion='observer_evidence_unconfirmed';report.observerEvidence='unconfirmed';}
   const adapted={...report,scope:stage.scope,bootstrapScope:report.scope};const packet=stage.packet(adapted,pem,ctx,env.APPROVED_BOOTSTRAP_SHA256),metadata=stage.sha(packet['integrity.json']);
   const directory=stage.writePacket(parent,ctx,packet);stage.verifyPacket(packet,metadata,pem,ctx,env.APPROVED_BOOTSTRAP_SHA256);
   // Only two encrypted/public metadata files are exported to the caller. No raw logs.
   for(const name of ['evidence.sealed.json','integrity.json'])fs.chownSync(path.join(directory,name),uid,gid);fs.chownSync(directory,uid,gid);fs.chownSync(parent,uid,gid);
   // The separate observer directory stays private; only its confirmed encrypted
   // bytes inside this outer packet are exported. Partial observer files cannot
   // suppress an otherwise sealable HOLD diagnostic or enter the upload paths.
   const plainReport=path.join(p.work,'acquisition.json');if(fs.existsSync(plainReport)){check(fs.lstatSync(plainReport).uid===uid&&fs.lstatSync(plainReport).nlink===1,'owned_acquisition_report');fs.unlinkSync(plainReport);}
   fs.appendFileSync(env.GITHUB_OUTPUT,`bootstrap_ready=true\nbootstrap_metadata_sha256=${metadata}\nbootstrap_exit_code=${report.status==='PASS'?0:2}\n`);
  }catch{report.status='HOLD';report.assertion='encrypted_publication';}
  clearTimeout(wholeTimer);signal?.removeEventListener('abort',abort);
 }
 console.log(`BELT_LINUX_BOOTSTRAP=${report.status} scope=acquisition_and_readiness_only check=${report.assertion??'complete'} pricing_certified=no no_retry=yes`);
 return report.status==='PASS'?0:2;
}
async function cli(args,env=process.env){
 check(process.platform==='linux'&&process.arch==='x64','linux_amd64');check(args.length===2&&['acquire','session','confirm'].includes(args[0]),'bootstrap_mode');verify(args[1]);
 check(env.APPROVED_BOOTSTRAP_SHA256===args[1],'bootstrap_environment_digest');
 const p=paths(env);check(env.GITHUB_ACTIONS==='true'&&env.RUNNER_ENVIRONMENT==='github-hosted'&&env.GITHUB_REPOSITORY==='appmeshach/myapp-backend'&&env.GITHUB_REF==='refs/heads/development/stage-c-linux','ephemeral_github_only');
 const gate=require('./stage-c-linux-staging.cjs');gate.context(env);gate.recipient(Buffer.from(env.RECIPIENT_PUBLIC_PEM??''));
 const controller=new AbortController(),cancel=()=>controller.abort();process.once('SIGTERM',cancel);process.once('SIGINT',cancel);
 try{if(args[0]==='acquire'){check(process.getuid()>0,'unprivileged_acquisition');resource(p.work);const result=await acquire({env,signal:controller.signal,run:await nativeRunner()});exclusive(path.join(p.work,'acquisition.json'),json(result));return 0;}
  if(args[0]==='confirm'){const stage=require('./stage-c-linux-staging.cjs');check(env.UPLOAD_OUTCOME==='success'&&/^[1-9][0-9]*$/.test(env.ARTIFACT_ID??'')&&/^[a-f0-9]{64}$/.test(env.ARTIFACT_DIGEST??''),'artifact_ack');const ctx=stage.context(env),directory=path.join(p.temp,`belt-stage-c-bootstrap-download-${ctx.runId}-${ctx.runAttempt}`);check(fs.readdirSync(directory).sort().join()===['evidence.sealed.json','integrity.json'].join(),'artifact_files');stage.verifyPacket(Object.fromEntries(['evidence.sealed.json','integrity.json'].map(n=>[n,plain(path.join(directory,n))])),env.EXPECTED_METADATA_SHA256,Buffer.from(env.RECIPIENT_PUBLIC_PEM??''),ctx,args[1]);console.log('BELT_LINUX_BOOTSTRAP=PASS scope=encrypted_acquisition_readback_only pricing_certified=no');return 0;}
  return await session({env,signal:controller.signal});
 }finally{process.off('SIGTERM',cancel);process.off('SIGINT',cancel);}
}
// Namespace init must terminate after the bounded settlement/evidence path,
// even if an unconfirmed native client still holds a pipe. Kernel PID-namespace
// teardown then kills its descendants; never wait indefinitely on their handles.
if(require.main===module)cli(process.argv.slice(2)).then(code=>{process.stdout.write('',()=>process.exit(code));}).catch(e=>{const id=/^[a-z0-9_]{1,64}$/.test(e.assertion??'')?e.assertion:'bootstrap_gate';process.stdout.write(`BELT_LINUX_BOOTSTRAP=HOLD check=${id} settlement=${e.settled===false?'unconfirmed':'not_started_or_unverified'} pricing_certified=no no_retry=yes\n`,()=>process.exit(2));});
module.exports={hostHelpers,hostExecutable,hostDiagnostics,sha,json,check,plain,absent,exclusive,safeName,tar,zipDeno,elf,checksum,verifiedArchive,download,verify,paths,resource,cleanEnv,acquisitionInvocation,commandPlan,installPinnedNpm,acquire,bridgeName,subnet,daemonConfig,sameBridge,observerReadback,namespaceProcesses,session,cli};
