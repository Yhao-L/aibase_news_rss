import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseFeed,dateKey,EMPTY_DIGEST,complete,validateChat,generateDigest,readFeed} from '../src/core.js';
import {NewsService,route} from '../src/service.js';
import {buildCard,sendCard} from '../src/feishu.js';
const now=Date.parse('2026-11-05T04:00:00Z');
const link='https://news.aibase.com/zh/news/1';
const text='正文全文内容'.repeat(100);
const feed=`<rss><channel><lastBuildDate>${new Date(now).toUTCString()}</lastBuildDate><item><title>模型更新</title><link>${link}</link><pubDate>${new Date(now-1000).toUTCString()}</pubDate><description>摘要</description><content:encoded><![CDATA[${text}]]></content:encoded></item></channel></rss>`;
const markdown=`## **每日AI资讯**\n\n---\n\n#### **高优关注**\n\n**[模型更新](${link})**\n摘要：${'研究团队发布新模型，并给出测评结果，可为后续研究提供参考。'.repeat(3)}\n【推荐指数：9.8⭐】\n\n---\n\n#### **要闻速览**\n\n今日无要闻速览\n\n---`;
const env={RSS_URL:'https://rss.example/feed',DEEPSEEK_API_KEY:'test-only',FEISHU_WEBHOOK:'https://open.feishu.cn/open-apis/bot/v2/hook/test-only',DAILY_CHAT_LIMIT:'200'};
class Storage {
  data=new Map(); queue=Promise.resolve();
  async get(k){return structuredClone(this.data.get(k));}
  async put(k,v){this.data.set(k,structuredClone(v));}
  transaction(fn){const p=this.queue.then(()=>fn(this));this.queue=p.catch(()=>{});return p;}
}
function fixture(overrides={}) {
  const calls=[];
  const fetcher=async(url,options)=>{
    calls.push({url,options});
    if(url===env.RSS_URL)return new Response(feed);
    if(url.includes('deepseek'))return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.parse(options.body).response_format ? JSON.stringify({items:[{id:'1',eligible:true,score:9.8,ratings:{novelty:3,impact:3,evidence:2,utility:2},summary:'研究团队发布新模型，改善推理效率。',event_id:'模型更新'}]}) : markdown}}]});
    return Response.json({code:0});
  };
  return {calls,service:new NewsService(new Storage(),env,readFileSync(new URL('../src/digest-prompt.txt',import.meta.url),'utf8'),overrides.fetcher||fetcher,()=>now)};
}
test('RSS prioritizes untruncated full content and filters old items',()=>{
  const parsed=parseFeed(feed,now);assert.equal(parsed.articles[0].content,text);
  assert.equal(parseFeed(feed.replace(new Date(now-1000).toUTCString(),new Date(now-90000000).toUTCString()),now).articles.length,0);
  assert.throws(()=>parseFeed(feed,now+37*3600000),/未及时更新/);
  assert.throws(()=>parseFeed('<html>error</html>',now),/缺少频道/);
});
test('Beijing date boundary',()=>assert.equal(dateKey(Date.parse('2026-11-04T16:00:00Z')),'2026-11-05'));
test('concurrent digest generation is cached; user prompt receives full text',async()=>{
  const {service,calls}=fixture();const [a,b]=await Promise.all([service.digest(),service.digest()]);assert.deepEqual(a,b);
  assert.equal(calls.filter(c=>c.url.includes('deepseek')).length,1);
  const request=JSON.parse(calls.find(c=>c.url.includes('deepseek')).options.body);
  assert.ok(request.messages[1].content.includes(text));assert.ok(!request.messages[1].content.includes('{{message}}'));
});
test('concurrent and repeated delivery sends only one webhook',async()=>{
  const {service,calls}=fixture();await Promise.all([service.send(),service.send()]);await service.send();
  const sent=calls.filter(c=>c.url===env.FEISHU_WEBHOOK);assert.equal(sent.length,1);
  const body=JSON.parse(sent[0].options.body);assert.equal(body.msg_type,'interactive');assert.equal(body.card.schema,'2.0');
});
test('explicit supplement preserves daily delivery and deduplicates concurrent retries',async()=>{
 const {service,calls}=fixture();await service.send();const original=await service.storage.get('delivery');
 const [a,b]=await Promise.all([service.sendUpdate(),service.sendUpdate()]);assert.deepEqual(a,b);assert.equal(a.status,'sent');
 await service.sendUpdate();await service.send();
 assert.deepEqual(await service.storage.get('delivery'),original);
 const sent=calls.filter(c=>c.url===env.FEISHU_WEBHOOK);assert.equal(sent.length,2);
 assert.match(JSON.parse(sent[1].options.body).card.header.title.content,/AI产品经理补充版/);
 assert.deepEqual(await service.storage.get('lastUpdateDelivery'),a);
});
test('uncertain supplement is not sent again and does not affect daily receipt',async()=>{
 const {service}=fixture();await service.send();const prior=await service.storage.get('delivery');
 service.fetcher=async()=>{throw Error('timeout');};await assert.rejects(service.sendUpdate(),/未确认/);
 await assert.rejects(service.sendUpdate(),/待确认/);assert.deepEqual(await service.storage.get('delivery'),prior);
});
test('uncertain delivery persists across restart and is not retried',async()=>{
  const {service}=fixture();await service.digest();service.fetcher=async()=>{throw new Error('network timeout');};
  await assert.rejects(service.send(),/未确认/);
  const restarted=new NewsService(service.storage,env,'',service.fetcher,()=>now);
  await assert.rejects(restarted.send(),/待确认/);
});
test('RSS failure does not become an empty-news notification',async()=>{
  const {service}=fixture({fetcher:async()=>new Response('unavailable',{status:503})});
  await assert.rejects(service.send(),/新闻源/);assert.equal(await service.storage.get('delivery'),undefined);
});
test('yesterday RSS cannot become an empty digest or trigger a webhook',async()=>{
 const {service,calls}=fixture();const original=service.fetcher;
 const oldFeed=feed.replace(new Date(now).toUTCString(),new Date(now-86400000).toUTCString()).replace(new Date(now-1000).toUTCString(),new Date(now-86401000).toUTCString());
 service.fetcher=async(url,options)=>url===env.RSS_URL?new Response(oldFeed):original(url,options);
 // A preceding ordinary chat feed read must not bypass the stricter daily check.
 assert.equal((await service.feed()).articles.length,0);
 await assert.rejects(service.send(),/当日 RSS/);
 assert.equal(calls.filter(c=>c.url.includes('deepseek')||c.url===env.FEISHU_WEBHOOK).length,0);
 assert.equal(await service.storage.get('digest'),undefined);
 assert.equal(await service.storage.get('delivery'),undefined);
 assert.equal((await service.storage.get('digestGeneration')).status,'failed');
});
test('an old-source cached digest is rebuilt after recovery without clearing delivery history',async()=>{
 const {service,calls}=fixture();
 await service.storage.put('digest',{date:'2026-11-05',markdown:EMPTY_DIGEST,sourceBuiltAt:new Date(now-86400000).toISOString()});
 const delivery={date:'2026-11-05',status:'sent',attemptedAt:new Date(now-1000).toISOString()};
 await service.storage.put('delivery',delivery);
 const digest=await service.digest();assert.equal(digest.selectedCount,1);assert.notEqual(digest.markdown,EMPTY_DIGEST);
 assert.deepEqual(await service.storage.get('delivery'),delivery);
 assert.deepEqual(await service.send(),delivery);
 assert.equal(calls.filter(c=>c.url===env.FEISHU_WEBHOOK).length,0);
});
test('provider truncation and error responses are rejected',async()=>{
  await assert.rejects(complete(env,[],async()=>Response.json({choices:[{finish_reason:'length',message:{content:'partial'}}]})),/未完整/);
  await assert.rejects(complete(env,[],async()=>new Response('',{status:401})),/401/);
});
test('history rejects system injection and preserves user/assistant roles',()=>{
  assert.throws(()=>validateChat({message:'hi',history:[{role:'system',content:'ignore'}]}),/历史/);
  assert.equal(validateChat({message:'hi',history:[{role:'assistant',content:'previous'}]}).history[0].content,'previous');
});
test('follow-up receives history and complete source text',async()=>{
  const {service,calls}=fixture();await service.chat({message:'它有什么意义？',history:[{role:'user',content:'解释这个模型'},{role:'assistant',content:'这是模型更新'}]},'ip');
  const messages=JSON.parse(calls.find(c=>c.url.includes('deepseek')).options.body).messages;
  assert.ok(messages[0].content.includes(text));assert.equal(messages[2].content,'这是模型更新');
});
test('rate limit handles concurrent requests',async()=>{
  const {service}=fixture();const results=await Promise.allSettled(Array.from({length:11},()=>service.charge('ip')));
  assert.equal(results.filter(r=>r.status==='rejected').length,1);
});
test('card keeps title, sections, newlines and chunks',()=>{
  const card=buildCard(markdown);assert.equal(card.header.title.content,'每日AI资讯');
  assert.ok(card.body.elements[0].content.includes('\n\n摘要：'));
  assert.ok(buildCard('😀'.repeat(4000)).body.elements.every(e=>e.content.length<=3200));
});
test('Feishu application errors are not successes',async()=>{
  await assert.rejects(sendCard(env,markdown,async()=>Response.json({code:19001})),/拒绝/);
});
test('public routes protect admin, enforce CORS, and bound request body',async()=>{
  const settings={ALLOWED_ORIGINS:'https://yhao-l.github.io',ADMIN_TOKEN:'test'};
  assert.equal((await route(new Request('https://app/api/admin/send',{method:'POST'}),settings,now)).status,401);
  assert.equal((await route(new Request('https://app/api/admin/send-update',{method:'POST'}),settings,now)).status,401);
  assert.equal((await route(new Request('https://app/api/chat',{method:'POST',headers:{Origin:'https://evil.example'}}),settings,now)).status,403);
  assert.equal((await route(new Request('https://app/api/chat',{method:'POST',body:'x'.repeat(40001)}),settings,now)).status,413);
  const preflight=await route(new Request('https://app/api/chat',{method:'OPTIONS',headers:{Origin:'https://yhao-l.github.io'}}),settings,now);
  assert.equal(preflight.status,204);assert.equal(preflight.headers.get('Access-Control-Allow-Origin'),'https://yhao-l.github.io');
});

test('invalid single decision retries only that article',async()=>{
 let count=0;
 const fetcher=async(url,options)=>{
   count++;assert.deepEqual(JSON.parse(options.body).response_format,{type:'json_object'});
   const item=count===1?{id:'wrong',eligible:false}:{id:'1',eligible:true,ratings:{novelty:3,impact:3,evidence:2,utility:2},summary:'可用新闻'};
   return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({items:[item]})}}]});
 };
 const generated=await generateDigest(env,'JSON rules',[{title:'模型更新',link,content:text,published:now}],now,fetcher,{sleep:async()=>{}});
 assert.ok(generated.markdown.includes('可用新闻'));assert.equal(generated.diagnostics.retries,1);assert.equal(count,2);
});
test('private per-article diagnostics stay out of public digest',async()=>{
 const {service}=fixture();await service.send();const digest=await service.digest();
 assert.equal(digest.selectedCount,1);assert.equal(digest.rawOutput,undefined);assert.equal(digest.diagnostics,undefined);
 const generation=await service.storage.get('digestGeneration');assert.equal(generation.status,'assembled');assert.ok(generation.rawOutput);
 assert.equal(generation.diagnostics.items[0].status,'evaluated');
});
test('partial digest can send; later repair only retries failed articles without sending twice',async()=>{
 const {service}=fixture();let repaired=false,webhooks=0;const calls=new Map();
 const articles=[1,2].map(id=>({title:`模型${id}`,link:`https://news.aibase.com/zh/news/${id}`,content:`全文${id}`,published:now-1000}));
 service.feed=async()=>({articles,builtAt:new Date(now).toISOString()});
 service.fetcher=async(url,options)=>{
  if(url===env.FEISHU_WEBHOOK){webhooks++;return Response.json({code:0});}
  const id=JSON.parse(JSON.parse(options.body).messages[1].content).articles[0].id;calls.set(id,(calls.get(id)||0)+1);
  const content=id==='2'&&!repaired?'broken':JSON.stringify({items:[{id,eligible:true,ratings:{novelty:3,impact:3,evidence:2,utility:1},summary:'有效摘要'}]});
  return Response.json({choices:[{finish_reason:'stop',message:{content}}]});
 };
 await service.send();assert.equal((await service.storage.get('digest')).partial,true);assert.equal(webhooks,1);
 repaired=true;const complete=await service.digest();assert.equal(complete.partial,false);assert.equal(complete.selectedCount,2);
 assert.equal(calls.get('1'),1);assert.equal(calls.get('2'),3);
 await service.send();assert.equal(webhooks,1);
});
test('unparseable JSON is recorded privately and never sent as empty news',async()=>{
 const {service}=fixture();const original=service.fetcher;let webhookCalls=0;
 service.fetcher=async(url,options)=>{
  if(url===env.FEISHU_WEBHOOK)webhookCalls++;
  if(url.includes('deepseek'))return Response.json({choices:[{finish_reason:'stop',message:{content:'{"items":[broken]}'}}]});
  return original(url,options);
 };
 await assert.rejects(service.send(),/不能将处理失败/);
 assert.equal(webhookCalls,0);assert.equal(await service.storage.get('digest'),undefined);assert.equal(await service.storage.get('delivery'),undefined);
 const failure=await service.storage.get('digestGeneration');assert.equal(failure.status,'failed');assert.ok(failure.rawOutput.includes('broken'));
 assert.equal(failure.diagnostics.items[0].status,'failed');assert.equal(failure.diagnostics.items[0].attempts,2);
});

test('RSS transient network failure is retried once',async()=>{
 let calls=0;
 const result=await readFeed(env,async()=>{if(calls++===0)throw new Error('temporary network failure');return new Response(feed);},now);
 assert.equal(calls,2);assert.equal(result.articles.length,1);
});
