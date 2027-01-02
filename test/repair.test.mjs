import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {mkdtempSync,rmSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {execFileSync} from 'node:child_process'
import {createServer} from 'node:http'
import {createRequire} from 'node:module'
import {apply} from '../dist/index.js'
import {Repair} from '../dist/repair.js'
import {publishTranslationVersion,listTranslationVersions,translationVariantPath} from '../dist/translation-versions.js'
import {findBabeldoc,resolveDriverPython} from '../dist/translate.js'

const root=mkdtempSync(join(tmpdir(),'dpr-review-'))
process.env.DSH_HOME=join(root,'home')
const dataDir=join(root,'data')
const ref={topic:'sample',name:'Review'}
const folder=join(dataDir,ref.topic,ref.name)
const pdfPath=join(folder,'Review.pdf')
const python=resolveDriverPython(await findBabeldoc(dataDir))
const box=[.1,.16,.8,.11]
const input={...ref,page:1,version:'v1',box}
test('校对拒绝越界选区和无效授权',async()=>{
  await assert.rejects(Repair.open(dataDir,{pdfPath},{...input,box:[0,0,1,2]}),/选区/)
  await assert.rejects(Repair.agent(dataDir,'test',{id:'invalid',action:'inspect'}),/截图/)
})
test('校对 · 会话隔离、受限工具、选区与整页预览、发布和回滚', {skip:!python},async t=>{
  mkdirSync(folder,{recursive:true})
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync(python,['-c',[
    'import pymupdf as p',
    'for file,w in [("Review",500),("zh",500),("dual",1000)]:',
    '    d=p.open()',
    '    for i in range(2):',
    '        page=d.new_page(width=w,height=600)',
    '        if file!="zh":page.insert_text((65,130),"DMA acknowledgement time")',
    '        if file!="Review":page.insert_text((w-435,130),"DMA old text")',
    '        page.insert_text((60,250),"KEEP THIS TEXT")',
    '    d.save(file+".pdf")'
  ].join('\n')],{cwd:folder})
  const paper={...ref,pdfPath}
  await publishTranslationVersion(paper,{files:['zh','dual'].map(variant=>({variant,source:join(folder,variant+'.pdf')})),translatedPages:[1,2]})
  const files=join(folder,'.translations','v1')
  const original=readFileSync(join(files,'zh.pdf'))
  let route,request,registry,emit
  const tools=new Map()
  const ctx={
    tools:{register:x=>tools.set(x.name,x),get:(name,scope)=>name==='ask_user_question'?{}:registry.get(name,scope),
      include:r=>{registry=r;return ()=>{}}},
    on:(name,fn)=>{if(name==='session/event')emit=fn},
    attachments:{saveImage:async ({data})=>{
      assert.equal(data[0],137)
      return {attachmentId:'sample-preview'}
    },imageLimits:{mediaTypes:['image/png'],maxImagesPerMessage:2,maxImageBytes:6000000,maxMessageImageBytes:12000000,maxImagePixels:5000000,maxImageDimension:4096},validateImage:async()=>{}},
    webServer:{register:s=>{route=s;return ()=>{}}},
    connection:{requestRejection:()=>undefined},
    sessionController:{list:async()=>({items:[]}),create:async()=>({}),prompt:async req=>{request=req;return {accepted:true}}},
    workspaceController:{},workspaceRegistry:{},effect:fn=>fn()
  }
  // Cordis guards the attachment service outside its injection scope.
  const images=ctx.attachments
  let detach
  Object.defineProperty(ctx,'attachments',{get(){throw Error('without inject')}})
  ctx.inject=(keys,fn)=>{
    if(keys.includes('webServer')) fn(ctx)
    if(keys.includes('attachments')) fn({attachments:images,effect:cb=>{detach=cb()}})
  }
  apply(ctx,{dataDir})
  const server=createServer((req,res)=>route.handler(req,res))
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
  t.after(()=>server.close())
  const base='http://127.0.0.1:'+server.address().port+'/paper-reader/'
  const post=async(action,extra={},expected=200)=>{
    const res=await fetch(base+'api/zh/repair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...input,action,...extra})})
    const value=await res.json()
    assert.equal(res.status,expected,value.error)
    return value
  }
  const job=await post('open')
  assert.match(job.sourceText,/acknowledgement/)
  assert.equal(job.text,'DMA old text')
  const id=job.id
  assert.deepEqual((await post('scan',{id,start:0})).pages,[2])
  await post('edit',{id,text:'DMA',factor:1,others:[1]},409)
  const group=await post('edit',{id,text:'DMA 时间',factor:1,others:[2]})
  const paired=await post('preview',{id,draft:group.draft})
  assert.equal(paired.others[0].page,2)
  await post('page',{id,mode:'retry'},400)
  await post('apply',{id,confirm:'publish-preview',draft:'forged'},409)
  const ask=await fetch(base+'api/ask',{method:'POST',body:JSON.stringify({...ref,repairId:id,question:'请校对',page:1,
    images:[job.sourceImage,job.image].map(data=>({mediaType:'image/png',data}))})})
  assert.equal(ask.status,200)
  assert.ok(!request.content[0].text.includes(id))
  assert.doesNotMatch(request.content[0].text,/review_translation/)
  await assert.rejects(Repair.agent(dataDir,'other',{action:'inspect'}),/截图/)
  assert.match(await Repair.agent(dataDir,request.sessionId,{action:'inspect'}),/DMA old text/)
  const scope={id:request.sessionId}
  assert.equal(registry.getAll(scope).length,7)
  assert.equal(registry.getAll({id:'other'}).length,0)
  const tool=registry.get('pdf_visual',scope)
  const invoke=(action,session=request.sessionId)=>registry.get('pdf_'+(action==='retry'?'reflow':action),scope)
    .execute(action==='preview'?{text:'DMA 应答时间 t_{Ack}'}:action==='retry'?{requestRetry:true}:{},{agent:{id:session}})
  assert.match(await invoke('inspect'),/ask_user_question/)
  await assert.rejects(invoke('preview'),/选择/)
  emit(scope,{seq:1,type:'tool/call',data:{name:'ask_user_question',callId:'q1'}})
  const reply=(seq,callId,value)=>emit(scope,{seq,type:'tool/result',data:{message:{source:{callId},content:[{text:JSON.stringify(value)}]}}})
  reply(2,'q1',{pending:true})
  reply(3,'stale',{answers:[{selected:['1']}]})
  await assert.rejects(invoke('preview'),/选择/)
  const answer=(callId,answer)=>emit(scope,{type:'user/message',data:{content:[{type:'text',text:
    '<send_user_message_question_reply>'+JSON.stringify([{questionItemId:JSON.stringify(['ask_user_question',callId,0]),answer}])+'</send_user_message_question_reply>'}]}})
  for(const [key,value] of [['q1','取消'],['q1','跳过'],['q10','1'],['q1',{}]]){
    answer(key,value)
    await assert.rejects(invoke('preview'),/选择/)
  }
  answer('q1','1')
  assert.equal(JSON.parse(await invoke('inspect')).waitingForChoice,false)
  emit(scope,{type:'tool/call',data:{name:'ask_user_question',callId:'q1'}})
  reply(4,'q1',{answers:[{selected:['1']}]})
  await assert.rejects(invoke('preview','other'),/截图/)
  await assert.rejects(invoke('retry'),/授权/)
  assert.equal((await post('status',{id})).needsApproval,true)
  assert.match(await invoke('inspect'),/DMA old text/)
  const proposed=JSON.parse(await invoke('preview'))
  assert.equal(proposed.draft,true)
  assert.equal(proposed.attachment.attachmentId,'sample-preview')
  assert.ok(!('candidateImage' in proposed))
  const visual=await invoke('visual')
  const parts=tool.output.render({action:'visual'},visual)
  assert.equal(parts[1].type,'image')
  assert.equal(parts[1].attachment.attachmentId,'sample-preview')
  assert.match(parts[0].text,/实际渲染/)
  const save=images.saveImage
  images.saveImage=async()=>{throw Error('sensitive')}
  assert.match(await invoke('visual'),/无法附加/)
  images.saveImage=save
  const draft=(await post('status',{id})).draft
  let actual
  images.saveImage=async input=>{actual=input.data.toString('base64');return save(input)}
  await invoke('visual')
  assert.equal(actual,(await post('preview',{id,draft})).image)
  images.saveImage=save
  t.after(()=>detach())
  assert.equal(listTranslationVersions(paper).activeId,'v1')
  assert.ok((await post('preview',{id,draft})).image)
  await post('formula',{id},409)
  await post('code',{id},409)
  await post('formula',{id,draft},409)
  assert.equal((await post('status',{id})).draft,draft)
  const plan=Repair.get(id,dataDir,paper)
  plan.followup(request.sessionId,draft,'保留代码原样，翻译所有注释')
  await assert.rejects(Repair.agent(dataDir,request.sessionId,{action:'code'}),/pdf_translate_comments/)
  const savedReport=plan.report, savedEdit=plan.edit
  try {
    plan.report={...savedReport,comments:['Read register']}
    let writes=0
    plan.edit=async()=>{writes++}
    const comments=value=>Repair.agent(dataDir,request.sessionId,{action:'comments',comments:[value]})
    await assert.rejects(comments('Read register'),/中文译文/)
    assert.equal(JSON.parse(await comments('读取寄存器')).remaining,0)
    for(const action of ['code','comments','select','reflow','preview']) {
      assert.equal(JSON.parse(await Repair.agent(dataDir,request.sessionId,{action})).completed,true)
    }
    assert.equal(writes,1)
  } finally {plan.report=savedReport;plan.edit=savedEdit}
  assert.doesNotMatch(plan.followup(request.sessionId,draft),/review_translation|[a-f0-9]{8}-/)

  await plan.startPage('reflow',async(sel,stage,finish)=>{
    assert.deepEqual(sel.pages,[1])
    await stage({files:['zh','dual'].map(variant=>({variant,source:join(files,variant+'.pdf')})),target:sel})
    finish()
    return true
  })
  assert.ok(plan.preview(plan.status().draft).full)
  await post('apply',{id,confirm:'publish-preview',draft},409)
  await invoke('preview')
  const final=await post('status',{id})
  assert.ok(final.choices.length>=2)
  await post('select',{id,draft:final.draft,next:draft})
  await post('select',{id,draft:final.draft,next:draft},409)
  await post('select',{id,draft,next:final.draft})
  const pdf=(draft,variant='zh',range='bytes=0-3')=>fetch(base+'api/zh/repair/pdf?'+new URLSearchParams({...ref,id,draft,variant}),{headers:{range}})
  assert.equal((await pdf(draft)).status,409)
  assert.equal((await pdf(final.draft,'../source')).status,409)
  assert.equal((await pdf(final.draft,'zh','bytes=999999999-')).status,416)
  for(const variant of ['zh','dual']){
    const candidate=await pdf(final.draft,variant)
    assert.equal(candidate.status,206)
    assert.equal(await candidate.text(),'%PDF')
  }
  const stale=await post('open')
  const result=await post('apply',{id,confirm:'publish-preview',draft:final.draft})
  assert.equal(result.version,'v2')
  assert.ok(result.undoId)
  assert.equal((await post('undo-info',{version:result.version})).undoId,result.undoId)
  assert.equal(listTranslationVersions(paper).versions.length,2)
  assert.equal((await pdf(final.draft)).status,409)
  await post('edit',{id:stale.id,text:'old',factor:1},409)
  await post('close',{id:stale.id})
  const changed=translationVariantPath(paper,'zh',result.version)
  assert.notDeepEqual(readFileSync(changed),original)
  writeFileSync(join(folder,'before.pdf'),original)
  execFileSync(python,['-c',[
    'import pymupdf as p,sys',
    'old=p.open("before.pdf")',
    'for path in sys.argv[1:]:',
    '    new=p.open(path)',
    '    if path.endswith("zh.pdf"): assert old[1].get_pixmap().samples==new[1].get_pixmap().samples',
    '    assert "KEEP THIS TEXT" in new[0].get_text() and "DMA old text" not in new[0].get_text()',
    '    if path.endswith("dual.pdf"):assert "acknowledgement" in new[0].get_text()'
  ].join('\n'),changed,translationVariantPath(paper,'dual',result.version)],{cwd:folder})
  await post('undo',{version:result.version,undoId:'invalid'},409)
  await post('undo',{version:result.version,undoId:result.undoId})
  assert.deepEqual(readFileSync(translationVariantPath(paper,'zh','v1')),original)
  await post('undo',{version:result.version,undoId:result.undoId},409)
  assert.equal((await post('undo-info',{version:result.version})).undoId,null)
  if(process.env.DPR_REPAIR_SMOKE==='1'){
    process.env.DPR_SKIP_ENGINE_ENSURE='1'
    const requests=[]
    const local=createServer(async (req,res)=>{
      let json=''
      for await (const chunk of req) json+=chunk
      const payload=JSON.parse(json)
      requests.push(payload.messages)
      res.setHeader('content-type','application/json')
      res.end(JSON.stringify({id:'test',model:payload.model,object:'chat.completion',created:123,
        usage:{prompt_tokens:30,completion_tokens:10,total_tokens:40},
        choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'这是模拟翻译模型测试文本，用于确认修复预览结果。'}}]}))
    })
    await new Promise(ok=>local.listen(0,'127.0.0.1',ok))
    t.after(()=>local.close())
    const dir=join(process.env.DSH_HOME,'.dsh-paper-reader')
    mkdirSync(dir,{recursive:true})
    const ep={id:'local',model:'offline-test',apiKey:'test',baseUrl:'http://127.0.0.1:'+local.address().port+'/v1'}
    writeFileSync(join(dir,'translate.json'),JSON.stringify({activeId:ep.id,endpoints:[ep]}))
    const pageJob=await post('open')
    const auth=await fetch(base+'api/ask',{method:'POST',body:JSON.stringify({...ref,repairId:pageJob.id,
      allowPage:'send-one-page',repairEndpoint:ep.id,question:'模拟授权',page:1})})
    assert.equal(auth.status,200)
    const attempt=()=>invoke('retry')
    await assert.rejects(attempt(),/授权/)
    assert.equal(requests.length,0)
    await post("page",{id:pageJob.id,mode:"retry",confirm:"send-one-page",endpointId:ep.id})
    let state
    for(let k=0;k<180;k++){
      state=await post('status',{id:pageJob.id})
      if(!state.busy)break
      await new Promise(ok=>setTimeout(ok,1000))
    }
    assert.ok(state.draft,state.error||'no draft')
    assert.equal(listTranslationVersions(paper).activeId,'v1')
    assert.ok(requests.length>0)
    await assert.rejects(attempt(),/授权/)
    assert.ok((await post('preview',{id:pageJob.id,draft:state.draft})).full)
    const initial=await post('apply',{id:pageJob.id,confirm:'publish-preview',draft:state.draft})
    const count=requests.length
    const reflow=await post('open',{version:initial.version})
    assert.ok(reflow.archive)
    const offline=Repair.get(reflow.id,dataDir,paper)
    let calls=0
    offline.bind('offline',async mode=>{calls++;await post('page',{id:reflow.id,mode})},false)
    const runAction=action=>Repair.agent(dataDir,'offline',{id:reflow.id,action,text:' '})
    for(let i=0;i<3;i++) await assert.rejects(runAction('preview'),/译文/)
    await assert.rejects(runAction('preview'),/最多三次/)
    await assert.rejects(runAction('retry'),/授权/)
    await runAction('inspect')
    Repair.event('offline',{seq:1,type:'user/message',data:{content:[{type:'text',text:'尝试离线重排'}]}})
    await runAction('reflow')
    assert.equal(calls,1)
    for(let k=0;k<100;k++){
      state=await post('status',{id:reflow.id})
      if(!state.busy)break
      await new Promise(ok=>setTimeout(ok,1000))
    }
    assert.ok(state.draft,state.error||'offline draft missing')
    assert.equal(state.scope,'page')
    await assert.rejects(runAction('reflow'),/已尝试/)
    assert.equal(requests.length,count)
    await post('close',{id:reflow.id})
    await post('undo',{version:initial.version,undoId:initial.undoId})
    assert.deepEqual(readFileSync(translationVariantPath(paper,'zh','v1')),original)
  }
  const pending=await post('open')
  const candidate=await post('edit',{id:pending.id,text:'DMA',factor:1})
  const path=Repair.get(pending.id,dataDir,paper).candidate(candidate.draft,'zh')
  const {renameSync,existsSync}=await import('node:fs')
  assert.ok(existsSync(path))
  renameSync(folder,folder+'-renamed')
  await post('close',{id:pending.id})
  assert.equal(existsSync(path),false)
  renameSync(folder+'-renamed',folder)
  if(!process.env.DPR_BROWSER) return
  const browser=await createRequire(import.meta.url)('playwright-core').chromium.launch({channel:process.env.DPR_BROWSER})
  try {
    const p=await browser.newPage({viewport:{width:850,height:780}})
    const errors=[]
    p.on('pageerror',err=>errors.push(err.message))
    p.setDefaultTimeout(15000)
    p.on('console',m=>{if(m.type()==='error')console.error(m.text().slice(0,150))})
    await p.goto(base+'?'+new URLSearchParams(ref))
    await p.waitForFunction(()=>window.dpr?.readingPage()?.page===1 && zhState.zh)
    assert.deepEqual(await p.evaluate(()=>['这是什么意思？','不要改动，只解释','这里翻译错了','这些列表应该分行','请重新翻译这一页','这一页全部重新排版'].map(repairIntent)),['','','repair','repair','retry','reflow'])
    assert.deepEqual(await p.evaluate(()=>['这里是公式保留原来样式就行','公式是什么意思？','不要保留原样','保留原来的样式','这是公式，保持原样'].map(repairIntent)),['formula','','','formula','formula'])
    assert.deepEqual(await p.evaluate(()=>['修复这里，这是代码，应该保留原来的样式','代码原样保留','代码是什么意思？','不要恢复代码'].map(repairIntent)),['code','code','',''])
    await p.evaluate(()=>setViewMode('orig'))
    assert.equal(await p.evaluate(()=>shotRepairIntent({left:0},'把这段伪代码改成 Python')),'')
    await p.evaluate(()=>setViewMode('zh'))
    await p.click('#shot-open')
    const rect=await p.locator('#pdf-pane .page').first().boundingBox()
    const move=(x,y)=>p.mouse.move(rect.x+rect.width*x,rect.y+rect.height*y)
    await move(.1,.16); await p.mouse.down(); await move(.9,.27); await p.mouse.up()
    assert.equal(await p.evaluate(()=>repairIntent('保留代码原样，翻译所有注释')),'repair')
    await p.fill('#shot-input','请你修复这一块')
    await p.click('#shot-send')
    await p.waitForFunction(()=>reviewJob?.sent)
    const browserId=await p.evaluate(()=>reviewJob.id)
    assert.ok(!request.content[0].text.includes(browserId))
    assert.doesNotMatch(request.content[0].text,/DMA old text/)
    await p.waitForSelector('#repair-bar.compact.pending')
    assert.equal(await p.locator('#repair-options,#repair-retry,#repair-reflow,#repair-extra').count(),0)
    await invoke('inspect')
    await assert.rejects(invoke('preview'),/选择/)
    emit({id:request.sessionId},{seq:8,type:'user/message',data:{content:[{type:'text',text:'1'}]}})
    await invoke('preview')
    await p.waitForSelector('canvas.repair-preview:visible')
    const first=await p.evaluate(()=>reviewJob.draft)
    await registry.get('pdf_preview',{id:request.sessionId}).execute({text:'DMA second choice'},{agent:{id:request.sessionId}})
    await p.waitForSelector('#repair-prev:visible')
    await p.click('#repair-prev')
    await p.waitForFunction(id=>reviewJob.draft===id && reviewJob.canvas?.isConnected,first)
    assert.equal(await p.textContent('#repair-count'),'1/2')
    if(process.env.DPR_REPAIR_CAPTURE) await p.screenshot({path:'../repair-inline.png'})
    await p.focus('#repair-hold')
    await p.keyboard.down('Space')
    await p.waitForSelector('canvas.repair-preview.comparing',{state:'attached'})
    assert.equal(await p.isVisible('canvas.repair-preview'),false)
    await p.keyboard.up('Space')
    await p.waitForSelector('canvas.repair-preview:visible')
    await p.evaluate(()=>{
      document.documentElement.dataset.dprPdf='dark'
      document.documentElement.dataset.dprChrome='on'
    })
    await p.setViewportSize({width:360,height:620})
    await p.waitForSelector('canvas.repair-preview:visible')
    assert.ok(await p.locator('#repair-bar').evaluate(d=>d.scrollWidth<=d.clientWidth+1))
    if(process.env.DPR_REPAIR_CAPTURE) await p.screenshot({path:'../repair-inline-small.png'})
    await p.click('#repair-accept')
    await p.waitForSelector('#repair-undo:visible',{timeout:6000}).catch(async err=>{
      console.log(errors,await p.evaluate(()=>[document.querySelector('#repair-state').textContent,!!reviewJob,!!repairUndo,zhState.activeId,zhState.activeRevision,document.querySelector('#repair-notice').hidden,document.querySelector('#toast')?.textContent]))
      throw err
    })
    await p.waitForSelector('#repair-notice',{state:'hidden',timeout:4000})
    await p.click('#view-menu-btn')
    await p.click('[data-act="undo-repair"]')
    await p.waitForFunction(()=>!repairUndo && zhState.activeId==='v1')
    assert.deepEqual(readFileSync(translationVariantPath(paper,'zh','v1')),original)
    assert.equal(await p.evaluate(()=>zhState.activeRevision ?? 0),0)
    const manual=execFileSync(python,['-c',[
      'import pymupdf as pdf,sys',
      'd=pdf.open()',
      'for n in range(584): d.new_page().insert_text((40,60),str(n+1))',
      'sys.stdout.buffer.write(d.tobytes())',
    ].join('\n')])
    await p.route('**/api/pdf?*',route=>route.fulfill({contentType:'application/pdf',body:manual}))
    await p.reload()
    await p.waitForFunction(()=>pdfDoc?.numPages===584 && zhState.zh)
    await p.evaluate(async()=>{await setViewMode('dual');await goPage(583,true)})
    await p.waitForFunction(()=>livePos().p===583)
    const status=await p.evaluate(()=>zhState)
    for(const busy of [true,false]){
      await p.route('**/api/zh?*',route=>route.fulfill({json:{...status,busy}}))
      assert.equal(await p.evaluate(async()=>{
        const pdf=pdfDoc,top=$('pdf-pane').scrollTop
        await refreshZhState()
        return pdf===pdfDoc && top===$('pdf-pane').scrollTop && livePos().p===583
      }),true)
      assert.equal(await p.evaluate(()=>zhState.busy),busy)
      await p.unroute('**/api/zh?*')
    }
    assert.deepEqual(errors,[])
  }finally{await browser.close()}
})
