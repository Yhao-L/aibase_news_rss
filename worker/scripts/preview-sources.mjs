// Local six-source integration trial. Never calls the Feishu webhook or writes production state.
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {readNewsFeeds} from '../src/wechat-feeds.js';
import {dateKey,generateDigest} from '../src/core.js';
import {sourceId} from '../src/article-identity.js';

const now=Date.now(),out=resolve(process.env.PREVIEW_OUTPUT_DIR||`/tmp/ai-news-multi-source-${dateKey(now)}`);
const env={...process.env,WECHAT_RSS_ENABLED:'true',RSS_URL:'https://ai-news-service.sky1342866713.workers.dev/feed.xml'};
await mkdir(out,{recursive:true});
const feed=await readNewsFeeds(env,fetch,now,{requireCurrentDay:true});
await writeFile(resolve(out,'input.json'),JSON.stringify(feed,null,2));
const report={at:new Date(now).toISOString(),sources:feed.sources,articleCount:feed.articles.length,inputCharacters:JSON.stringify(feed.articles).length,modelCalled:false};
console.log(JSON.stringify(report,null,2));
if(process.argv.includes('--model')) {
  const template=await readFile(new URL('../src/digest-prompt.txt',import.meta.url),'utf8');
  const start=Date.now();
  try {
    const result=await generateDigest(env,template,feed.articles,now);
    const selected=new Set(result.diagnostics.selectedIds);
    Object.assign(report,{modelCalled:true,modelMs:Date.now()-start,selectedCount:selected.size,selectedSources:feed.articles.filter(a=>selected.has(sourceId(a))).map(a=>({id:sourceId(a),source:a.sourceName,title:a.title})),diagnostics:result.diagnostics});
    await writeFile(resolve(out,'digest.md'),result.markdown);
    await writeFile(resolve(out,'model-output.json'),result.rawOutput);
    console.log(JSON.stringify({modelMs:report.modelMs,selectedCount:report.selectedCount,selectedSources:report.selectedSources},null,2));
  }catch(error){Object.assign(report,{modelCalled:true,error:error.message,diagnostics:error.diagnostics||null});if(error.rawOutput)await writeFile(resolve(out,'model-output.txt'),error.rawOutput);process.exitCode=1;}
}
await writeFile(resolve(out,'report.json'),JSON.stringify(report,null,2));
console.log(`Results: ${out}`);
