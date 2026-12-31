'use strict';
// Offline launcher/workflow composition only. No acquisition/native session runs.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process'),yaml=require('yaml');
const profile=require('./stage-c-linux/profile.cjs'),r2=require('./stage-c-linux-bootstrap-r2.cjs');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex'),read=p=>profile.readPlain(process.cwd(),p);
const diagnostic='96deb405cf1afa0246d899b0bd22d03a98b949c8be760f3cc65888db23838aec',original='1f7d047a1b8013ca19f0de3d1ba30fc4a267087ac99b61a33da0b280ffce6201';
const packageFile='development/stage-c-linux-r2-integration-package.json',packageBytes=read(packageFile),record=JSON.parse(packageBytes),integrationSha=sha(packageBytes);
const launcherFile='development/stage-c-linux-bootstrap-r2.sh',workflowFile='development/stage-c-linux-bootstrap-r2.workflow.yml.review';
const launcher=read(launcherFile).toString(),workflow=yaml.parse(read(workflowFile).toString()),oldLauncher=read('development/stage-c-linux-bootstrap.sh').toString(),oldWorkflow=yaml.parse(read('development/stage-c-linux-bootstrap.workflow.yml.review').toString());
const guard=launcher.slice(launcher.indexOf("printf '%s  %s\\n' \"$1\" development/stage-c-linux-r2-integration-package.json"),launcher.indexOf('phase=resource_ram'));
const bash=process.platform==='win32'?path.join(process.env.ProgramFiles,'Git','bin','bash.exe'):'/bin/bash';
function guardOnly(digest,cwd=process.cwd()){return spawnSync(bash,['--noprofile','--norc','-s','--',digest],{cwd,encoding:'utf8',windowsHide:true,timeout:5000,input:'set -euo pipefail\n'+guard+"\nprintf 'INTEGRATION_HASH_GUARD=PASS\\n'\n"});}
test('approved diagnostic bytes and all original package/source bindings remain unchanged',()=>{
 const bytes=read('development/stage-c-linux-hold-diagnostic-package.json');assert.equal(sha(bytes),diagnostic);const p=r2.verify(diagnostic);assert.equal(p.files.length,4);
 for(const row of p.files){const b=read(row.path);assert.equal(sha(b),row.sha256);assert.equal(b.length,row.bytes);}
 assert.equal(sha(read('development/stage-c-linux-bootstrap-package.json')),original);assert.equal(sha(read('development/stage-c-linux-bootstrap.sh')),'d9e548cb410e0994ad5b964851add311a143c9d42e40073576d384554c493c86');assert.equal(sha(read('development/stage-c-linux-bootstrap.workflow.yml.review')),'c031b4ab545f459ee90082929c45d53350d94f0ce0c70950ca2a6745df5b00db');
});
test('integration package has exactly launcher, workflow and focused test hashes; no runtime authority',()=>{
 assert.deepEqual(record.files.map(r=>r.path),[launcherFile,workflowFile,'development/stage-c-linux-r2-integration.test.cjs']);
 for(const row of record.files){const b=read(row.path);assert.equal(sha(b),row.sha256);assert.equal(b.length,row.bytes);profile.inspectText(b);}
 assert.equal(record.approvedDiagnosticPackageSha256,diagnostic);assert.equal(record.approvedOriginalBootstrapPackageSha256,original);assert.equal(record.runtimeAuthorized,false);assert.equal(record.publicationAuthorized,false);
});
test('actual launcher hash guard passes matching external digest and blocks a wrong digest',()=>{
 assert.ok(guard.length>200);assert.ok(!/curl|sudo|unshare|node |docker|psql/.test(guard),'guard_has_no_execution_path');
 const good=guardOnly(integrationSha);assert.equal(good.status,0,good.stderr);assert.ok(good.stdout.includes('INTEGRATION_HASH_GUARD=PASS'));
 const bad=guardOnly('0'.repeat(64));assert.notEqual(bad.status,0);assert.ok(!bad.stdout.includes('INTEGRATION_HASH_GUARD=PASS'));
});
test('self-consistent changed integration package fails original external digest before downstream access',t=>{
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'belt-r2-integration-')),identity=fs.realpathSync(root);assert.equal(path.dirname(identity),parent);
 t.after(()=>{assert.equal(fs.realpathSync(root),identity);assert.equal(path.dirname(identity),parent);fs.rmSync(root,{recursive:true,maxRetries:0});});fs.mkdirSync(path.join(root,'development'));
 const changed=structuredClone(record);for(const row of changed.files){let b=read(row.path);if(row.path===launcherFile)b=Buffer.concat([b,Buffer.from('# harmless changed source\n')]);fs.writeFileSync(path.join(root,row.path),b,{flag:'wx'});row.sha256=sha(b);row.bytes=b.length;}
 fs.writeFileSync(path.join(root,packageFile),JSON.stringify(changed,null,2)+'\n',{flag:'wx'});const bad=guardOnly(integrationSha,root);assert.notEqual(bad.status,0);assert.ok(!bad.stdout.includes('INTEGRATION_HASH_GUARD=PASS'));assert.ok(!bad.stderr.includes('No such file'),'must_stop_at_external_digest');
});
test('new launcher differs only in hash-chain and approved R2 entry/argument bindings',()=>{
 const oldGuard="printf '%s  %s\\n' \"$1\" development/stage-c-linux-bootstrap-package.json | /usr/bin/sha256sum --check --status\n";
 const normalized=launcher.replace(guard,oldGuard).replace('APPROVED_BOOTSTRAP_SHA256="$diagnostic_sha"','APPROVED_BOOTSTRAP_SHA256="$1"').replace('development/stage-c-linux-bootstrap-r2.cjs session "$diagnostic_sha"','development/stage-c-linux-bootstrap.cjs session "$1"');
 assert.equal(normalized,oldLauncher);assert.ok(guard.includes(diagnostic));assert.ok(guard.includes(original));assert.ok(launcher.indexOf(guard)<launcher.indexOf('phase=resource_ram'));assert.ok(launcher.indexOf(guard)<launcher.indexOf('phase=fresh_workspace'));
});
test('workflow first binds external integration digest and every required source layer',()=>{
 const job=workflow.jobs.staging,run=job.steps.find(s=>s.name?.startsWith('Verify externally')).run;
 assert.deepEqual(Object.keys(workflow.on),['workflow_dispatch']);assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs),['approved_integration_sha256']);assert.equal(job.env.APPROVED_BOOTSTRAP_SHA256,diagnostic);
 assert.equal(job.env.APPROVED_INTEGRATION_SHA256,'${{ inputs.approved_integration_sha256 }}');
 for(const file of [packageFile,'development/stage-c-linux-hold-diagnostic-package.json','development/stage-c-linux-bootstrap-package.json'])assert.ok(run.includes(file));
 assert.ok(run.indexOf('"$APPROVED_INTEGRATION_SHA256"')<run.indexOf('/usr/bin/jq'));assert.ok(run.includes('.approvedDiagnosticPackageSha256'));assert.equal((run.match(/sha256sum --check --status/g)||[]).length,6);
 assert.ok(job.steps.find(s=>s.id==='readiness').run.includes('development/stage-c-linux-bootstrap-r2.sh "$APPROVED_INTEGRATION_SHA256"'));
 assert.equal(job.steps.find(s=>s.id==='confirmed').run,'node development/stage-c-linux-bootstrap-r2.cjs confirm "$APPROVED_BOOTSTRAP_SHA256"');
});
test('all workflow behavior outside explicit R2 bindings remains identical',()=>{
 const normalized=structuredClone(workflow);normalized.name=oldWorkflow.name;normalized.on=oldWorkflow.on;normalized.jobs.staging.env=oldWorkflow.jobs.staging.env;
 for(const id of ['readiness','confirmed'])normalized.jobs.staging.steps.find(s=>s.id===id).run=oldWorkflow.jobs.staging.steps.find(s=>s.id===id).run;
 normalized.jobs.staging.steps.find(s=>s.name?.startsWith('Verify externally')).run=oldWorkflow.jobs.staging.steps.find(s=>s.name?.startsWith('Verify externally')).run;
 assert.deepEqual(normalized,oldWorkflow);
});
test('readiness scope, single-use fences, encryption, retention and final HOLD remain enforced',()=>{
 const j=workflow.jobs.staging;assert.deepEqual(workflow.permissions,{contents:'read',actions:'read'});assert.equal(j.services,undefined);assert.equal(j['timeout-minutes'],50);assert.match(j.if,/refs\/heads\/development\/stage-c-linux/);
 assert.ok(launcher.includes('test "$GITHUB_RUN_ATTEMPT" = 1'));assert.ok(launcher.includes('--mount --pid --fork --mount-proc --kill-child=KILL'));
 const up=j.steps.find(s=>s.id==='sealed');assert.equal(up.with['retention-days'],7);assert.equal(up.with.overwrite,false);assert.deepEqual(up.with.path.trim().split('\n').map(x=>path.posix.basename(x)),['evidence.sealed.json','integrity.json']);assert.equal(j.steps.find(s=>s.id==='downloaded').with['digest-mismatch'],'error');
 assert.match(j.steps.at(-1).run,/pricing_certified=no runtime_granted=no/);assert.match(j.steps.at(-1).run,/exit 2/);
 const text=JSON.stringify(workflow)+launcher;for(const forbidden of ['entry.main','verify-local-readiness','acquireClaim','dispatchB2','psql','docker run','docker create','secrets.','PRIVATE KEY','workflow_call'])assert.ok(!text.includes(forbidden));
});
test('actual existing Bash parses the new launcher without executing any acquisition',()=>{
 const r=spawnSync(bash,['--noprofile','--norc','-n',launcherFile],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(r.status,0,r.stderr);
});
test('actual Bash parses every embedded workflow shell block without running it',()=>{
 for(const step of workflow.jobs.staging.steps.filter(s=>s.run)){const r=spawnSync(bash,['--noprofile','--norc','-n'],{input:step.run,encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(r.status,0,r.stderr);}
});
