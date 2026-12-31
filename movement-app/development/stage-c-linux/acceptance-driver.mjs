// Mechanical Stage C driver reuse. Entry/authorization/platform binding is Linux-owned.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { StageCEvidence,localCompletionStage,localFrontendCoverage } from './evidence.mjs';
import { runLifecycleSuite,lifecycleCases,policyRaceCases } from './lifecycle-suite.mjs';
import { negativeCases } from './negative-cases.mjs';
import {loadProductionFrontendParser} from './frontend-parser.mjs';
import {assertDisclosure} from './rendered-disclosure.mjs';
import {assertSettledTarget} from './socket-settlement.mjs';
export const requiredCases=Object.freeze([...negativeCases,...policyRaceCases,...lifecycleCases]);
export function safeDiagnostic(error, stage, operation) {
  const code=error?.exitCode??error?.diagnostics?.cliExitCode;
  const frame=/[/\\]([a-zA-Z0-9_-]+\.(?:cjs|mjs|ts)):(\d{1,5}):\d+/.exec(error?.stack??'');
  return {status:'HOLD',stage,operation,
    assertionId:frame?frame[1]+':'+frame[2]:stage,
    ...(Number.isFinite(error?.expected)?{required:error.expected}:{}),
    ...(Number.isFinite(error?.actual)?{observed:error.actual}:{}),
    category:error?.receiptUpdateUncertain||error?.terminalPublicationUncertain?'receipt_update_uncertain':
      error?.name==='AssertionError'?'assertion':error?.name==='AbortError'||error?.name==='TimeoutError'?'deadline_or_cancellation':'operation',
    ...(Number.isInteger(code)?{nativeExitCode:code}:{}),
    ...(Number.isFinite(error?.elapsedMs)?{elapsedMs:error.elapsedMs}:{}),
    ...(error?.receiptUpdateUncertain||error?.terminalPublicationUncertain?{receipt_update:'uncertain'}:{})};
}

export async function executeAcceptance({auth,authorizationPath,authorizationSha256,approvedManifest,
  runtimeFactory,report=value=>console.log(JSON.stringify(value))}) {
  const wholeDeadlineAt=performance.now()+150*60000;
  const controller=new AbortController();
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(150*60000)]);
  const evidence=new StageCEvidence(path.join(auth.evidenceRoot,'receipts'),auth.suffix);
  let runtime,stage='claim',operation='entry',watchdog,resourceTimer,resourcePending=Promise.resolve(),monitorError,monitorStopped=false;
  let activeCase=null,lostAckAttestation;const casePasses=[];
  const disclosures=[];
  const uncertain=error=>error?.receiptUpdateUncertain||error?.terminalPublicationUncertain;
  const source={packageManifestSha256:approvedManifest,sourceManifestSha256:auth.sourceManifestSha256,authorizationSha256,
    executionPlatform:'linux',evidenceScope:'fresh_linux_synthetic_stage_c'};
  const persist=record=>evidence.publish({...source,...record});
  async function confirmInheritedSettlement() {
    assertSettledTarget(runtime.target);
    return assertSettledTarget(await runtime.verifyInheritedSettlement());
  }
  async function confirmDisclosures() {
    assert.deepEqual(disclosures.map(item=>item.binding.role),['offerer','requester']);
    const [offerer,requester]=disclosures.map(item=>item.binding);
    assert.deepEqual({...offerer,role:'requester'},requester);
    for (const item of disclosures) {
      const saved = await evidence.confirm(item.receipt);
      assert.equal(saved.stage,'rendered-disclosure');
      assert.equal(saved.status,'PASS');
      assertDisclosure(saved.observation,item.binding,{fresh:false});
    }
  }
  const watchdogFor=milliseconds=>{
    clearTimeout(watchdog);
    watchdog=setTimeout(()=>{
      fs.writeSync(2,JSON.stringify({status:'HOLD',stage,operation,case:activeCase,settlement:'unconfirmed',
        evidenceRoot:auth.evidenceRoot,category:'watchdog'})+'\n');process.exit(2);
    },milliseconds+27000);watchdog.unref();
  };
  const onInterrupt=()=>controller.abort(new Error('Operator interrupt'));
  process.on('SIGINT',onInterrupt);
  async function step(name,work,limit=180000) {
    stage=name;operation=name;signal.throwIfAborted();
    const ms=Math.max(1,Math.floor(Math.min(limit,wholeDeadlineAt-performance.now())));
    watchdogFor(ms);
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(ms)]);
    await persist({stage,status:'START'});report({stage,status:'START'});
    const value=await work(deadline);deadline.throwIfAborted();
    await persist({stage,status:'PASS',...(runtime?.target?{target:runtime.target}:{})});
    report({stage,status:'PASS'});return value;
  }
  async function stopMonitor() {
    monitorStopped=true;
    clearTimeout(resourceTimer);resourceTimer=null;
    await resourcePending;
    if(monitorError)throw monitorError;
  }
  const probe=async bounded=>{
    const started=performance.now(),scenario=activeCase,probeDeadline=AbortSignal.timeout(12000);
    try {await runtime.usage(AbortSignal.any([bounded,probeDeadline]));}
    catch(error) {
      error.elapsedMs=Math.ceil(performance.now()-started);
      const native=error?.diagnostics?.cliExitCode;
      error.resourceDiagnostic={scenario,operation:error.resourceSubstep??'owned_resource_probe',elapsedMs:error.elapsedMs,
        cancellationCause:probeDeadline.aborted?'probe_deadline':bounded.aborted?'scenario_or_run_cancelled':'native_probe_failure',
        ...(Number.isInteger(native)?{nativeExitCode:native}:{})};
      monitorError??=error;controller.abort(error);throw error;
    }
  };
  function scheduleMonitor(bounded) {
    resourceTimer=setTimeout(()=>{
      resourcePending=probe(bounded).catch(()=>{}).finally(()=>{if(!bounded.aborted&&!monitorError&&!monitorStopped)scheduleMonitor(bounded);});
    },1000);
  }
  try {
    await persist({stage:'claim',status:'PASS'});
    watchdogFor(Math.min(60000,Math.max(1,wholeDeadlineAt-performance.now())));
    runtime=await runtimeFactory({auth,authorizationPath,persist,wholeDeadlineAt});
    await step('baseline',s=>runtime.baseline(s));
    await step('bootstrap',s=>runtime.bootstrap(s));
    await step('storage',s=>runtime.storage(s),5*60000);
    await step('auth',s=>runtime.auth(s),5*60000);
    await step('socket-only',s=>runtime.socketOnly(s));
    await confirmInheritedSettlement();
    await step('109-version-replay',s=>runtime.replay(s),32*60000);
    const fixture=await step('stage-c-install-and-fixture',s=>runtime.install(s));
    await step('confined-services',s=>runtime.stageServices(s));
    await step('stage-c-cases',async bounded=>{
      const lifecycle=runtime.beginSuite(bounded);await probe(bounded);scheduleMonitor(bounded);
      let caseError;
      try {
        await runLifecycleSuite({fixture,target:runtime.target,runtime:lifecycle,signal:bounded,
          parseFrontend:loadProductionFrontendParser(),
          runId:auth.suffix,
          persistDisclosure:async(observation,binding)=>{
            assertDisclosure(observation,binding);
            assert.equal(binding.runId,auth.suffix);
            const receipt=await persist({stage:'rendered-disclosure',status:'PASS',observation});
            disclosures.push({receipt,binding});
            return {receipt,confirm:async expected=>{
              assert.deepEqual(expected,binding);
              const saved=await evidence.confirm(receipt);
              assert.equal(saved.stage,'rendered-disclosure');
              assert.equal(saved.status,'PASS');
              assertDisclosure(saved.observation,expected);
            }};
          },
          progress:async(name,details)=>{
            assert.ok(requiredCases.includes(name));activeCase=name;operation=name;
            if(details.status==='PASS') {
              await resourcePending;if(monitorError)throw monitorError;bounded.throwIfAborted();
              assert.equal(name,requiredCases[casePasses.length],'Stage C case order differs');
            }
            const binding=await persist({stage:'stage-c-cases',case:name,...details,
              targetId:runtime.target.containerId,databaseOid:runtime.target.databaseOid,systemIdentifier:runtime.target.systemIdentifier});
            if(details.status==='PASS')casePasses.push({name,filename:binding.filename,receiptSha256:binding.sha256,targetId:runtime.target.containerId,
              databaseOid:runtime.target.databaseOid,systemIdentifier:runtime.target.systemIdentifier});
            report({stage:'stage-c-cases',case:name,status:details.status});
            if(name===lifecycleCases[0]&&details.status==='PASS') {
              const counts=await runtime.attestation(bounded);
              assert.deepEqual(counts,{publishAttempts:1,readbacks:1,lostAcknowledgements:1,incorrectPasswordRejected:true});
              lostAckAttestation=await persist({stage:'lost-ack-attestation',status:'PASS',...counts});
            }
          }});
      } catch(error){caseError=error;throw error;}
      finally {try{await stopMonitor();}catch(error){if(!caseError)throw error;}}
      assert.deepEqual(casePasses.map(row=>row.name),requiredCases);
      assert.equal(lostAckAttestation?.confirmed,true);
    },15*60000);
    activeCase=null;
    await step('settlement-verification',s=>runtime.observeSettled(s));
    await confirmInheritedSettlement();
    await confirmDisclosures();
    const eligible=await persist({stage:'cleanup-eligibility',status:'PASS',casePasses,lostAckAttestation,target:runtime.target});
    const accepted=await evidence.confirm(eligible);
    assert.deepEqual(accepted.casePasses,casePasses);
    for(const pass of casePasses){
      const event=await evidence.confirm({filename:pass.filename,sha256:pass.receiptSha256,confirmed:true});
      assert.equal(event.case,pass.name);assert.equal(event.status,'PASS');
      assert.equal(event.targetId,pass.targetId);assert.equal(event.databaseOid,pass.databaseOid);
      assert.equal(event.systemIdentifier,pass.systemIdentifier);
    }
    await evidence.confirm(lostAckAttestation);
    let cleanupVerifiedWithinDeadline=false;
    if(auth.removeOnPass) {
      const deadlineAt=Math.min(wholeDeadlineAt,performance.now()+40000);
      await step('guarded-cleanup',async s=>{
        assert.deepEqual(casePasses.map(row=>row.name),requiredCases);
        await confirmInheritedSettlement();
        await confirmDisclosures();
        await runtime.cleanup(s,deadlineAt);s.throwIfAborted();
        assert.ok(performance.now()<deadlineAt);cleanupVerifiedWithinDeadline=true;
      },Math.max(1,Math.floor(deadlineAt-performance.now())));
    } else {
      // A retained successful environment is not a cleanup certification.
      await persist({stage:'final',status:'HOLD',reason:'resources_retained',casePasses});
      report({status:'HOLD',stage:'final',settlement:'observed-settled',evidenceRoot:auth.evidenceRoot});return 2;
    }
    assert.equal(cleanupVerifiedWithinDeadline,true);
    // Publication follows completed destructive work; it does not extend the
    // interval in which removal is permitted. Numbered PASS is provisional.
    stage='terminal-publication';operation='terminal-publication';watchdogFor(30000);
    await confirmInheritedSettlement();
    await confirmDisclosures();
    const terminal=await evidence.publishLocalTerminal({...source,runId:auth.suffix,
      stage:localCompletionStage,frontendCoverage:localFrontendCoverage,
      finalStatus:'PASS',recoveryRequired:false,casePasses,lostAckAttestation,disclosures,cleanup:'removed',target:runtime.target,
      cleanupVerifiedWithinDeadline,events:[{name:'K',status:'PASS'}],terminalPublication:{state:'provisional'}});
    report({caseCount:casePasses.length,
      evidenceRoot:auth.evidenceRoot,...terminal});return 0;
  } catch(original) {
    controller.abort(original);clearTimeout(resourceTimer);
    // Keep the original failure even if settlement or HOLD publication fails.
    let settlement='unconfirmed';
    if(runtime&&!uncertain(original)&&stage!=='guarded-cleanup'&&stage!=='terminal-publication') {
      try {const deadline=AbortSignal.timeout(18000);await runtime.settle(deadline);await runtime.observeSettled(deadline);settlement='observed-settled';}catch{}
    }
    const diagnostic=safeDiagnostic(original,stage,operation);
    if(!uncertain(original)&&!evidence.uncertain)try {
      await persist({...diagnostic,settlement,casePasses,resourceDiagnostic:monitorError?.resourceDiagnostic});
    }catch{diagnostic.receipt_update='uncertain';}
    report({...diagnostic,settlement,evidenceRoot:auth.evidenceRoot,
      ...(monitorError?.resourceDiagnostic?{resourceDiagnostic:monitorError.resourceDiagnostic}:{})});return 2;
  } finally {clearTimeout(watchdog);clearTimeout(resourceTimer);process.off('SIGINT',onInterrupt);}
}

