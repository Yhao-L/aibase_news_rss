import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';

test('Workers runtime processes 51 independent articles via SQLite objects and reuses cache next day',async()=>{
 const contents=`
 import {generateDigest} from './src/core.js';
 import {decisionCache} from './src/article-cache.js';
 export {ArticleDecisionCache} from './src/index.js';
 // Never contact the real provider; this fixture exercises runtime bindings/storage.
 globalThis.fetch=async(url,options)=>{
   if(url!=='https://api.deepseek.com/chat/completions')throw Error('Unexpected network');
   const input=JSON.parse(JSON.parse(options.body).messages[1].content);
   if(input.articles.length!==1)throw Error('Not independent');
   return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({items:[{id:input.articles[0].id,eligible:true,ratings:{novelty:3,impact:3,evidence:2,utility:1},summary:'独立处理完成'}]})}}]});
 };
 let started;
 export default {async fetch(request,env){
   started??=Date.now();
   const offset=new URL(request.url).pathname==='/next-day'?86400000:0;
   const articles=Array.from({length:51},(_,i)=>({title:'模型'+i,link:'https://news.aibase.com/zh/news/'+(i+1),content:'完整正文'+i,published:started-1000,windowHours:72}));
   const result=await generateDigest(env,'fixed rules',articles,started+offset,undefined,{cache:decisionCache(env)});
   return Response.json(result.diagnostics);
 }};`;
 const bundle=await build({stdin:{contents,resolveDir:fileURLToPath(new URL('..',import.meta.url))},loader:{'.txt':'text'},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
 const runtime=new Miniflare({workers:[{config:{name:'screening-test',compatibilityDate:'2026-11-05',
   env:{DEEPSEEK_API_KEY:{type:'text',value:'test-only'},ARTICLE_CACHE:{type:'durable-object',worker:'screening-test',exportName:'ArticleDecisionCache'}},
   exports:{ArticleDecisionCache:{type:'durable-object',storage:'sqlite'}},
   manifest:{mainModule:'worker.js',modules:{'worker.js':{type:'esm',contents:bundle.outputFiles[0].text}}}
 }}]});
 try{
   const firstResponse=await runtime.dispatchFetch('https://local/');assert.equal(firstResponse.status,200);
   const first=await firstResponse.json();assert.equal(first.modelCalls,51);assert.equal(first.returnedCount,51);assert.equal(first.missingIds.length,0);
   const secondResponse=await runtime.dispatchFetch('https://local/next-day');assert.equal(secondResponse.status,200);
   const second=await secondResponse.json();assert.equal(second.modelCalls,0);assert.equal(second.cacheHits,51);assert.equal(second.cacheWarnings.length,0);
 }finally{await runtime.dispose();}
});
