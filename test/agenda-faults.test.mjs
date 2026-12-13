import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {createAccountData} from '../src/account-data.mjs';
import {createLibraryBooking} from '../src/library-booking.mjs';
import {createLibrarySpaces} from '../src/library-spaces.mjs';
import {createHsLibrary} from '../src/hs-library.mjs';
import {openFaultDiagnosis} from '../src/client/fault-diagnosis.mjs';

const range = {from:'2026-12-04',through:'2026-12-04',refresh:true};
const empty = {state:'empty',complete:true,entries:[]};

test('BB and each library report independently, keep usable rows and clear on recovery',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'agenda-sources-'));
  let west=empty, hs=empty, bb={...empty,items:[],term:'2026FA'};
  const account=createAccountData({dir,school:{status:()=>({state:'connected'}),ownsCachedData:()=>true,
    isLive:()=>true,semesterAgenda:async()=>({...empty,state:'ok',semesterName:'2026年秋季学期'}),sliceAgenda:s=>s},
    createExams:()=>({snapshot:async()=>empty}), youth:{read:async()=>empty},bb:{agenda:async()=>bb},
    libraryBooking:{agenda:async()=>west},hsLibrary:{agenda:async()=>hs}});
  t.after(()=>{account.close();rmSync(dir,{recursive:true,force:true})});
  west={state:'ok',complete:true,entries:[{title:'预约',date:range.from}]};
  await account.agenda(range);
  bb={state:'unavailable',complete:false,items:[],fault:{category:'parse',code:'bb_term_unrecognized',reportable:true}};
  west={...empty,state:'not_connected',complete:false};
  hs={...empty,state:'failure',complete:false,reason:'timeout'};
  const result=await account.agenda(range);
  assert.equal(result.reservations.complete,false);
  assert.equal(result.schoolEntries[0].title,'预约');
  assert.deepEqual(result.faults.map(f=>[f.source,f.category,f.code]),[
    ['assignments','parse','bb_term_unrecognized'],['hs','timeout','library_timeout'],['west','degraded','library_not_connected']]);
  hs=empty;bb={...empty,items:[],term:'2026FA'};west={...empty,state:'failure',complete:false};
  assert.deepEqual((await account.agenda(range)).faults.map(f=>f.code),['library_upstream']);
  west=empty;
  assert.equal((await account.agenda(range)).faults,undefined);
});

test('west and high-tech session timeouts are not mislabeled as logout',async()=>{
  const withSchoolContext=cb=>cb({request:{get:async()=>{throw new Error('apiRequestContext.get: Timeout 8000ms exceeded.')}}});
  const categories = await createLibrarySpaces({withSchoolContext}).categories();
  assert.equal(categories.fault.code,'library_timeout');
  for(const create of [createLibraryBooking,createHsLibrary]){
    const result=await create({withSchoolContext}).agenda(range);
    assert.equal(result.reason,'timeout');
    assert.equal(result.complete,false);
  }
});

test('desktop diagnosis includes known source/code only, never private context',async()=>{
  const prompts=[];
  const ctx={sessions:{create:async()=>1,using:async(id,opts,fn)=>fn({binding:{session:{prompt:async content=>{
    prompts.push(content[0].text); return {ok:true};
  }}}})},uiWorkspace:{openSession(){}}};
  for(const [source,code] of [['assignments','bb_term_unrecognized'],['west','library_not_connected'],['private_source','private_code']]){
    await openFaultDiagnosis(ctx,'desktop_agenda',{category:'parse',reportable:true,source,code,message:'private_message'});
  }
  assert.match(prompts[0],/Blackboard.*bb_term_unrecognized.*门户课程缺少学期标记/);
  assert.match(prompts[1],/西区图书馆.*library_not_connected/);
  assert.doesNotMatch(prompts.join(''),/private_/);
});
