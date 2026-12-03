import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';

// Exercise the actual Workers HTMLRewriter, not a selector mock.
let runtime;
before(async()=>{
 const bundle=await build({stdin:{contents:`import {parseArticle} from './src/collector.js';
 export default {async fetch(request){try{return Response.json(await parseArticle(await request.text(),123));}catch(error){return Response.json({message:error.message},{status:502});}}};`,resolveDir:fileURLToPath(new URL('..',import.meta.url))},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
 runtime=new Miniflare({workers:[{config:{name:'parser-test',compatibilityDate:'2026-11-05',manifest:{mainModule:'worker.js',modules:{'worker.js':{type:'esm',contents:bundle.outputFiles[0].text}}}}}]});
 await runtime.ready;
});
after(async()=>{await runtime?.dispose();});

test('native parser preserves full v2 content and ignores analysis cards and sidebar',async()=>{
 const body='模型正文的长段落。'.repeat(250);
 const html=`<h1>新的模型评测</h1><span>发布时间：<time datetime="2026-12-03">2026-12-03 11:25:15</time></span>
 <section class="analysis-section"><p>核心要点不是正文</p></section>
 <div class="v2-article-content mt-4"><p>开头 &amp; <span>实体</span></p><p>${body}</p><h2>段落标题</h2><p>末尾<br>换行保留</p></div>
 <aside>推荐内容不是正文</aside>`;
 const response=await runtime.dispatchFetch('https://parser.test/',{method:'POST',body:html});
 assert.equal(response.status,200);const article=await response.json();
 assert.equal(article.title,'新的模型评测');assert.equal(article.published,Date.parse('2026-12-03T03:25:15Z'));
 assert.ok(article.content.includes(body));assert.ok(article.content.startsWith('开头 & 实体'));
 assert.ok(article.content.endsWith('末尾\n换行保留'));assert.ok(article.content.includes('\n\n段落标题'));
 assert.ok(!article.content.includes('不是正文'));
});
test('legacy content still works and overlapping selectors do not duplicate text',async()=>{
 for(const classes of ['articleContent','v2-article-content articleContent']) {
  const response=await runtime.dispatchFetch('https://parser.test/',{method:'POST',body:`<h1>模型</h1>发布时间：2026年11月9号 11:30<div class="${classes}"><p>唯一正文</p></div>`});
  assert.equal(response.status,200);const article=await response.json();assert.equal(article.content,'唯一正文');
 }
});
test('a challenge or empty article cannot pass merely because the page has a heading',async()=>{
 const response=await runtime.dispatchFetch('https://parser.test/',{method:'POST',body:'<h1>验证页面</h1>发布时间：2026-12-03 11:25:15<div class="analysis-section">摘要不是正文</div>'});
 assert.equal(response.status,502);assert.match((await response.json()).message,/正文解析失败/);
});
