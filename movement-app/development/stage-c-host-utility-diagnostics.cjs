'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const paths=Object.freeze(['/usr/bin/setpriv','/usr/bin/mount','/usr/sbin/ip']);
const types=['regular','directory','symlink','other','missing','unavailable'];
const conditions=['root_owner','write_restriction','regular_file','no_symlink','ancestor_trust','file_identity','digest','readable'];
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
function sanitizeUtility(value){
 if(!value||!paths.includes(value.expectedPath)||!types.includes(value.actualFileType)||!conditions.includes(value.failedCondition))throw Error('utility_diagnostic');
 if(value.uid!==null&&(!Number.isSafeInteger(value.uid)||value.uid<0||value.uid>4294967295))throw Error('utility_diagnostic');
 if(value.mode!==null&&(typeof value.mode!=='string'||! /^[0-7]{4}$/.test(value.mode)))throw Error('utility_diagnostic');
 return {expectedPath:value.expectedPath,actualFileType:value.actualFileType,uid:value.uid,mode:value.mode,failedCondition:value.failedCondition,
  expectedUid:0,forbiddenWriteMask:'0022',expectedFileType:'regular',symlinkAllowed:false};
}
function fileType(st){return !st?'unavailable':st.isSymbolicLink()?'symlink':st.isFile()?'regular':st.isDirectory()?'directory':'other';}
function checkHostUtility(file,expectedDigest,io=fs){
 if(!paths.includes(file))throw Error('host_utility_path');let st=null,fd=null,condition='readable',observedType=null;
 const fail=()=>{const e=new Error('host_utility_security');e.assertion=['root_owner','write_restriction'].includes(condition)?'host_utility_owner_mode':'host_utility_'+condition;
  e.utility=sanitizeUtility({expectedPath:file,actualFileType:observedType??fileType(st),uid:st?.uid??null,mode:st?((st.mode&0o7777).toString(8).padStart(4,'0')):null,failedCondition:condition});return e;};
 const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.uid===b.uid&&a.mode===b.mode&&a.nlink===b.nlink;
 try{
  st=io.lstatSync(file);condition='no_symlink';if(st.isSymbolicLink())throw fail();
  condition='regular_file';if(!st.isFile()||st.nlink!==1)throw fail();
  condition='root_owner';if(st.uid!==0)throw fail();condition='write_restriction';if(st.mode&0o022)throw fail();
  condition='ancestor_trust';const ancestors=[];
  for(let at=path.posix.dirname(file);;at=path.posix.dirname(at)){
   const s=io.lstatSync(at);if(s.isSymbolicLink()||!s.isDirectory()||s.uid!==0||(s.mode&0o022)||io.realpathSync(at)!==at)throw fail();
   ancestors.push([at,s]);if(at==='/')break;
  }
  condition='file_identity';if(io.realpathSync(file)!==file)throw fail();
  condition='readable';fd=io.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));condition='file_identity';const opened=io.fstatSync(fd);if(!same(st,opened))throw fail();
  condition='readable';const bytes=io.readFileSync(fd);condition='file_identity';if(!same(st,io.fstatSync(fd))||!same(st,io.lstatSync(file)))throw fail();
  for(const [at,before]of ancestors){const after=io.lstatSync(at);if(!same(before,after)||after.isSymbolicLink()||io.realpathSync(at)!==at){condition='ancestor_trust';throw fail();}}
  const digest=sha(bytes);condition='digest';if(expectedDigest!==undefined&&(!/^[a-f0-9]{64}$/.test(expectedDigest)||digest!==expectedDigest))throw fail();
  return digest;
 }catch(e){if(e.utility)throw e;if(!st&&e.code==='ENOENT')observedType='missing';throw fail();}
 finally{if(fd!==null)io.closeSync(fd);}
}
function hostHelpers(io=fs){return Object.fromEntries(paths.map(file=>[file,checkHostUtility(file,undefined,io)]));}
function attachUtility(diagnostic,error){if(error.utility)diagnostic.utility=sanitizeUtility(error.utility);return diagnostic;}
module.exports={paths,sanitizeUtility,checkHostUtility,hostHelpers,attachUtility};
