import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {openHarnessTranslationBridge} from '../dist/harness-translate.js'
import {buildRequestBody, translateSelection, TranslateSelectionCache} from '../dist/translate-selection.js'
import {writeTranslateRunOptions, readTranslateEndpointStore} from '../dist/translate-config.js'

test('partial preference changes preserve advanced settings and validate types', async t => {
  const home = await mkdtemp(join(tmpdir(), 'thinking-'))
  t.after(() => rm(home,{recursive:true,force:true}))
  await writeTranslateRunOptions({layoutDevice:'dml',qps:5},home)
  await writeTranslateRunOptions({thinking:'on'},home)
  await writeTranslateRunOptions({reuseAcrossModels:true},home)
  await assert.rejects(writeTranslateRunOptions({thinking:'always'},home))
  await assert.rejects(writeTranslateRunOptions({reuseAcrossModels:'false'},home))
  const {options:o} = await readTranslateEndpointStore(home)
  assert.deepEqual([o.layoutDevice,o.qps,o.thinking,o.reuseAcrossModels],['dml',5,'on',true])
})

const selected = {model:'deepseek-flash',provider:'deepseek-account',providerName:'DeepSeek'}
for (const [thinking,expected] of [[undefined,'off'],['on','high'],['auto',undefined]]) {
  test('Harness translation effort '+expected,async t=>{
    const calls=[]
    const bridge=await openHarnessTranslationBridge({async *stream(opts){
      calls.push(opts.reasoningEffort)
      yield {type:'text-delta',index:0,text:'译文'}
      yield {type:'usage',usage:{outputTokens:3,reasoningTokens:1}}
      yield {type:'finish',reason:{kind:'stop'}}
    }},selected,thinking)
    t.after(()=>bridge.close())
    const ep=bridge.endpoint
    const res=await fetch(ep.baseUrl+'/chat/completions',{method:'POST',
      headers:{authorization:'Bearer '+ep.apiKey,'content-type':'application/json'},
      body:JSON.stringify({model:selected.model,messages:[{role:'user',content:'test'}]})})
    assert.equal((await res.json()).usage.completion_tokens_details.reasoning_tokens,1)
    assert.deepEqual(calls,[expected])
  })
}
for (const mode of ['exception','finish','quota','partial']) {
  test('Harness compatibility '+mode,async t=>{
    const calls=[]
    const bridge=await openHarnessTranslationBridge({async *stream(opts){
      calls.push(opts.reasoningEffort)
      if(opts.reasoningEffort){
        const failure = {code:'UNSUPPORTED_REASONING_EFFORT',message:'unsupported'}
        if(mode==='partial') yield {type:'text-delta',index:0,text:'已生成'}
        if(mode==='finish') yield {type:'finish',reason:{kind:'error',failure}}
        else throw mode==='quota'?{status:429,message:'quota'}:failure
        return
      }
      yield {type:'text-delta',index:0,text:'译文'}
      yield {type:'finish',reason:{kind:'stop'}}
    }},selected)
    t.after(()=>bridge.close())
    const run=s=>translateSelection(bridge.endpoint,s,{cache:new TranslateSelectionCache(),log:()=>{}})
    if(mode==='partial'||mode==='quota'){
      await assert.rejects(run('one'))
      assert.deepEqual(calls,['off'])
    } else {
      await run('one')
      await run('two')
      assert.deepEqual(calls,['off',undefined,undefined])
    }
  })
}
test('known direct dialects and unknown providers',()=>{
  for(const model of ['deepseek-flash','kimi-k2','glm-5']) {
    assert.equal(buildRequestBody(model,'test').thinking.type,'disabled')
    assert.equal(buildRequestBody(model,'test','','on').thinking.type,'enabled')
    assert.equal(buildRequestBody(model,'test','','auto').thinking,undefined)
  }
  assert.equal(buildRequestBody('Qwen3','test').enable_thinking,false)
  assert.equal(buildRequestBody('gpt-5.2','test').reasoning_effort,'none')
  assert.equal(buildRequestBody('unknown','test').thinking,undefined)
})
test('selection retries rejected fields only and separates cache by mode',async()=>{
  const calls=[],cache=new TranslateSelectionCache()
  const run=thinking=>translateSelection({model:'deepseek-flash',baseUrl:'https://example.org/v1',apiKey:'local'},'test',{
    thinking,cache,log:()=>{},fetchImpl:async (_,init)=>{
      calls.push(JSON.parse(init.body))
      if(calls.length===1)return new Response('unknown thinking',{status:422})
      return Response.json({choices:[{message:{content:'测试'}}]})
    }})
  await run('off'); await run('off'); await run('on')
  assert.deepEqual(calls.map(x=>x.thinking?.type),['disabled',undefined,'enabled'])
})
