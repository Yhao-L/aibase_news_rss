import test from 'node:test';
import assert from 'node:assert/strict';
import {screenArticles} from '../src/screening.js';
import {assembleDigest,eventKey} from '../src/digest.js';
import {ArticleDecisionCache,CACHE_TTL_MS,decisionCache} from '../src/article-cache.js';
const now=Date.parse('2026-12-04T04:00:00Z');
const articles=Array.from({length:5},(_,i)=>({title:`模型${i}`,link:`https://news.aibase.com/zh/news/${i+1}`,published:now-1000,content:`全文${i}`,windowHours:72}));
const item=(a,extra={})=>({id:a.link.split('/').at(-1),eligible:true,ratings:{novelty:3,impact:3,evidence:2,utility:1},score:10,summary:'有依据的模型研究进展。',event:{entity:'Example',subject:a.title,action:'release'},...extra});
const output=(a,extra)=>JSON.stringify({items:[item(a,extra)]});
const memory=()=>{const data=new Map();return {data,get:async key=>structuredClone(data.get(key)),put:async(key,value)=>data.set(key,structuredClone(value))};};
const run=options=>screenArticles({articles,now,template:'fixed rules',call:async a=>output(a),sleep:async()=>{},...options});

test('one article per call, bounded concurrency, sum ratings rather than trusting score',async()=>{
 let active=0,max=0,calls=0;
 const result=await run({call:async a=>{calls++;active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,5));active--;return output(a);}});
 assert.equal(calls,5);assert.equal(max,3);assert.equal(result.diagnostics.selectedIds.length,5);
 assert.ok(result.markdown.includes('9.0⭐'));assert.ok(!result.markdown.includes('10.0⭐'));
});
test('successes and exclusions persist across dates; content, prompt and expiry invalidate cache',async()=>{
 const cache=memory();let calls=0;const call=async a=>{calls++;return output(a,a===articles[1]?{eligible:false}:{});};
 await run({cache,call});assert.equal(calls,5);
 const second=await run({cache,call,now:now+86400000});assert.equal(calls,5);assert.equal(second.diagnostics.cacheHits,5);
 await run({cache,call,articles:[{...articles[0],content:'正文已更新'}]});assert.equal(calls,6);
 await run({cache,call,template:'new fixed rules'});assert.equal(calls,11);
 for(const value of cache.data.values())value.expiresAt=now-1;
 await run({cache,call});assert.equal(calls,16);
});
test('expired articles cannot re-enter via cached decisions',async()=>{
 const cache=memory();await run({cache});let calls=0;
 const result=await run({cache,now:now+73*3600000,call:async()=>{calls++;throw Error();}});
 assert.equal(calls,0);assert.equal(result.diagnostics.selectedIds.length,0);
});
test('partial failure retries once, remains failed and resumes from cached successes',async()=>{
 const cache=memory(),counts=new Map();let repaired=false;
 const call=async a=>{counts.set(a.title,(counts.get(a.title)||0)+1);return a===articles[1]&&!repaired?'broken':output(a);};
 const partial=await run({cache,call});assert.equal(partial.diagnostics.selectedIds.length,4);
 assert.deepEqual(partial.diagnostics.missingIds,['2']);assert.equal(partial.diagnostics.items.find(i=>i.id==='2').status,'failed');
 repaired=true;const full=await run({cache,call});assert.equal(full.diagnostics.selectedIds.length,5);assert.equal(full.diagnostics.cacheHits,4);
 assert.equal(counts.get(articles[0].title),1);assert.equal(counts.get(articles[1].title),3);
});
test('failed articles plus exclusions are never reported as no news',async()=>{
 await assert.rejects(run({call:async a=>a===articles[0]?'broken':output(a,{eligible:false})}),error=>error.diagnostics.items.some(i=>i.status==='failed') && /不能将处理失败/.test(error.message));
 const empty=await run({call:async a=>output(a,{eligible:false})});assert.equal(empty.diagnostics.selectedIds.length,0);
});
test('invalid dimensions are retried, low score needs no summary, auth errors stop pending paid calls',async()=>{
 await assert.rejects(run({articles:[articles[0]],call:async a=>output(a,{ratings:{novelty:99,impact:3,evidence:2,utility:1}})}));
 const low=await run({call:async a=>output(a,{ratings:{novelty:2,impact:2,evidence:1,utility:1},summary:undefined})});assert.equal(low.diagnostics.selectedIds.length,0);
 let calls=0;await assert.rejects(run({call:async()=>{calls++;throw Object.assign(new Error('unauthorized'),{retryable:false,fatal:true});}}));assert.ok(calls<=3);
 const isolated=await run({call:async a=>{if(a===articles[0])throw Object.assign(new Error('bad request'),{retryable:false});return output(a);}});
 assert.equal(isolated.diagnostics.selectedIds.length,4);assert.equal(isolated.diagnostics.items.find(i=>i.id==='1').attempts,1);
});
test('product rubric accepts utility up to two, recalculates totals and rejects old novelty ceiling',async()=>{
 const result=await run({articles:[articles[0]],call:async a=>output(a,{ratings:{novelty:2.5,impact:3,evidence:2,utility:2},score:8})});
 assert.ok(result.markdown.includes('9.5⭐'));assert.equal(result.diagnostics.selectedIds.length,1);
 assert.equal(result.diagnostics.strategy,'independent-v2-product');
 await assert.rejects(run({articles:[articles[0]],call:async a=>output(a,{ratings:{novelty:4,impact:3,evidence:2,utility:1}})}));
});
test('identical bodies need only one model call and render once without event grouping',async()=>{
 let calls=0;const duplicate={...articles[1],content:articles[0].content};
 const result=await run({articles:[articles[0],duplicate],call:async a=>{calls++;return output(a,{event:undefined});}});
 assert.equal(calls,1);assert.equal(result.diagnostics.selectedIds.length,1);assert.equal(result.diagnostics.missingIds.length,0);
});
test('cache outages do not discard usable news; malformed cached values are recomputed',async()=>{
 const result=await run({cache:{get:async()=>{throw Error();},put:async()=>{throw Error();}}});
 assert.equal(result.diagnostics.selectedIds.length,5);assert.equal(result.diagnostics.cacheWarnings.length,10);
 const corrupt=await run({cache:{get:async()=>({expiresAt:now+1000,item:{id:'wrong',eligible:false}}),put:async()=>{}}});assert.equal(corrupt.diagnostics.modelCalls,5);
});
test('event normalization merges known aliases but separates versions and actions',()=>{
 const event={entity:'谷歌',subject:'Gemma 2.1',action:'release'};
 assert.equal(eventKey(event),eventKey({...event,entity:'Google',subject:'Ｇｅｍｍａ 2.1'}));
 assert.notEqual(eventKey(event),eventKey({...event,subject:'Gemma 21'}));
 assert.notEqual(eventKey(event),eventKey({...event,action:'research'}));
 assert.equal(eventKey({...event,subject:'大模型'}),'');
 const a=item(articles[0],{event,score:9}),b=item(articles[1],{event:{...event,entity:'google'},score:9.5});
 const result=assembleDigest(JSON.stringify({items:[a,b]}),articles.slice(0,2));assert.deepEqual(result.diagnostics.selectedIds,['2']);
});
test('durable cache is internal, expires, and cleans storage using alarm',async()=>{
 const storage=memory();storage.setAlarm=async at=>{storage.alarm=at;};storage.deleteAll=async()=>storage.data.clear();
 const object=new ArticleDecisionCache({storage});const keyNames=[];
 const adapter=decisionCache({ARTICLE_CACHE:{idFromName:key=>{keyNames.push(key);return key;},get:()=>({fetch:(url,opts)=>object.fetch(new Request(url,opts))})}});
 assert.equal(await adapter.get('hash'),undefined);
 const expiresAt=Date.now()+CACHE_TTL_MS-1000;await adapter.put('hash',{item:item(articles[0]),expiresAt});
 assert.equal((await adapter.get('hash')).item.id,'1');assert.equal(storage.alarm,expiresAt);assert.deepEqual(new Set(keyNames),new Set(['hash']));
 await object.alarm();assert.equal(await adapter.get('hash'),undefined);
 await assert.rejects(adapter.put('hash',{item:item(articles[0]),expiresAt:Date.now()-1}));
});
