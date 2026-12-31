'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawnSync}=require('node:child_process');const yaml=require('yaml');
const r=require('./stage-c-linux-runtime.cjs'),e=require('./stage-c-linux/entry.cjs'),p=require('./stage-c-linux-prerequisites.cjs'),pins=require('./stage-c-linux-prerequisites.json');
const profile=require('./stage-c-linux/runner-profile.json'),artifact=require('./stage-c-github-evidence.cjs'),privacy=require('./stage-c-linux/private-evidence.cjs');
const auth={schema:'BELT_LINUX_STAGE_C_SINGLE_USE_V1',scope:'fresh_synthetic_stage_c_server_and_web_only',sourceAllowlistSha256:p.approvedAdapter,suffix:'a'.repeat(24),runnerTemp:'/tmp/belt-test',tools:Object.fromEntries(['node','deno','docker'].map(name=>[name,{path:'/opt/belt/'+name,sha256:name==='docker'?pins.tools.docker.members[0].sha256:pins.tools[name].sha256,version:profile.tools[name].version,...(name==='docker'?{serverVersion:'29.10.2'}:{})}])),npmTreeSha256:'1'.repeat(64),denoCache:'/tmp/belt-cache',denoCacheSha256:pins.dependencies.portablePublicDenoCache.treeSha256,recipientPath:'/tmp/belt-recipient',recipientSha256:'96f2634454391cfe0ebcaf7f8410620fb1a502c5f04410ef4cefed3ec5990d59',removeOnPass:true};
const readiness={schema:'BELT_LINUX_RUNTIME_READINESS_V1',sourceSha256:p.approvedAdapter,npmTreeSha256:auth.npmTreeSha256,denoCacheSha256:auth.denoCacheSha256,dockerDaemonSha256:pins.tools.docker.members[1].sha256,dockerImageStore:'verified_containerd_snapshotter',imageInspectIds:Object.fromEntries(Object.entries(profile.images).map(([n,i])=>[n,i.configImageId])),canaryRunId:52877351528,ownerDecryption:'PASS',runtimeGranted:false};
const encode=x=>Buffer.from(JSON.stringify(x,null,2)+'\n');
test('actual owner-record validator plus independent readiness contract preserve reviewed pins',()=>{
 const bytes=encode(auth),a=e.validateRecord(bytes,p.sha(bytes),p.approvedAdapter,auth.runnerTemp);const rb=encode(readiness);
 assert.equal(r.validateReadiness(rb,p.sha(rb),a).runtimeGranted,false);
});
test('pure authorization renderer matches actual canonical entry contract and cannot self-approve readiness',()=>{
 const b=encode(readiness);const bindings={suffix:auth.suffix,runnerTemp:auth.runnerTemp,tools:auth.tools,denoCache:auth.denoCache,recipientPath:auth.recipientPath};
 assert.deepEqual(r.renderAuthorization(bindings,b,p.sha(b)),encode(auth));
 assert.throws(()=>r.renderAuthorization(bindings,b,'0'.repeat(64)));
});
test('unmeasured/wrong dependency, daemon, store, image and canary bindings fail closed',()=>{
 for(const delta of [{npmTreeSha256:null},{denoCacheSha256:'0'.repeat(64)},{dockerDaemonSha256:'0'.repeat(64)},{dockerImageStore:'assumed'},{imageInspectIds:{}},{ownerDecryption:'pending'},{runtimeGranted:true},{canaryRunId:1}]){const b=encode({...readiness,...delta});assert.throws(()=>r.validateReadiness(b,p.sha(b),auth));}
 assert.throws(()=>r.validateReadiness(encode(readiness),'0'.repeat(64),auth));
 const b=encode(readiness);assert.throws(()=>r.validateReadiness(b,p.sha(b),{...auth,tools:{...auth.tools,node:{...auth.tools.node,sha256:'0'.repeat(64)}}}));
});
test('existing entry on Windows is not invoked past host gate or allowed to acquire a fence',()=>{
 if(process.platform!=='linux'){const child=spawnSync(process.execPath,['development/stage-c-linux-runtime.cjs'],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(child.status,2);assert.equal(child.stderr,'');assert.ok(child.stdout.includes('BELT_LINUX_RUNTIME=HOLD'));}
});
test('freshness fence rejects any entry including a dangling symlink',t=>{
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'belt-runtime-fence-'));const real=fs.realpathSync(root);
 t.after(()=>{assert.equal(fs.realpathSync(root),real);fs.rmSync(root,{recursive:true,maxRetries:0});});
 r.absent(path.join(root,'absent'));fs.writeFileSync(path.join(root,'regular'),'x');assert.throws(()=>r.absent(path.join(root,'regular')));
 fs.mkdirSync(path.join(root,'directory'));assert.throws(()=>r.absent(path.join(root,'directory')));
 fs.symlinkSync(path.join(root,'missing'),path.join(root,'dangling'),process.platform==='win32'?'junction':'dir');assert.throws(()=>r.absent(path.join(root,'dangling')));
});
test('real sealer and artifact gate retain PASS/HOLD native result without certifying pricing',()=>{
 const pem=Buffer.from(process.env.RECIPIENT_PUBLIC_PEM??'');assert.ok(pem.length,'explicit_public_test_recipient_required');
 const run=r.githubContext({GITHUB_REPOSITORY:'appmeshach/myapp-backend',GITHUB_SHA:'b'.repeat(40),GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1'});
 const bytes=privacy.encryptEnvelope(Buffer.from('offline runtime-boundary fixture only'),pem,auth.recipientSha256);
 for(const exitCode of [0,2]){const result=r.packetFromClosedEntry({auth,exitCode,bytes,expectedSha256:p.sha(bytes),pem,run});
  assert.equal(result.acceptanceCertified,false);const done=r.confirmArtifact({downloaded:result.packet,expectedMetadataSha256:result.metadataSha256,pem,run,outcome:'success',artifactId:'1',archiveDigest:'c'.repeat(64),acceptanceExitCode:exitCode});assert.equal(done.exitCode,exitCode);assert.equal(done.acceptanceCertified,false);
  assert.throws(()=>r.confirmArtifact({downloaded:result.packet,expectedMetadataSha256:result.metadataSha256,pem,run,outcome:'failure',artifactId:'1',archiveDigest:'c'.repeat(64),acceptanceExitCode:exitCode}));
 }
 assert.throws(()=>r.packetFromClosedEntry({auth,exitCode:1,bytes,expectedSha256:p.sha(bytes),pem,run}));
});
test('reviewed workflow fragment preserves HOLD evidence and rejects masked native failure',()=>{
 const w=yaml.parse(fs.readFileSync('development/stage-c-linux-runtime.steps.yml.review','utf8'));assert.equal(w.steps.length,5);
 const upload=w.steps.find(x=>x.id==='runtime_upload');assert.equal(upload.with['retention-days'],7);assert.equal(upload.with.overwrite,false);assert.equal(upload.with.path.trim().split('\n').length,2);assert.ok(upload.if.includes('always()'));
 const last=w.steps.at(-1);assert.ok(last.run.includes('ACCEPTANCE_EXIT_CODE'));assert.ok(last.run.includes('exit 2'));assert.ok(!JSON.stringify(w).includes('verify-local'));
});
