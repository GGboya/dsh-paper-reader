// Run with DPR_PAPER=<directory containing the original and .translations/v1>.
// Use an isolated local fixture, intercept /ask and never send data to a model.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {join,basename,resolve} from 'node:path'
import {readFileSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {once} from 'node:events'
const require = createRequire(import.meta.url)
const {chromium} = require('playwright')
const sharp = require('sharp')
const root = process.env.DPR_PAPER
const out = process.env.DPR_OUTPUT
const reader = join(process.cwd(),'reader')
const orig = join(root,basename(root)+'.pdf')
const images = []
let fail = false
const service = createServer(async(req,res) => {
  const url = new URL(req.url,'http://localhost')
  const key = url.pathname.replace(/^\/paper-reader\//,'')
  function send(data,type='application/json') {
    res.setHeader('content-type',type)
    res.end(type==='application/json'?JSON.stringify(data):data)
  }
  if (key==='desk.css') return send(readFileSync(join(reader,key)),'text/css')
  if (key==='api/translate-selection') return send({translation:'响应迅速的',formulaTotal:0})
  if (['desk.js','evidence.js','preview-worker.js'].includes(key)) return send(readFileSync(join(reader,key)),'text/javascript')
  if (!key) return send(readFileSync(join(reader,'index.html'),'utf8').replaceAll('__DPR_VERSION__','test'),'text/html;charset=utf-8')
  if (/^vendor\/[\w.-]+$/.test(key)) return send(readFileSync(join(reader,key)),key.endsWith('.css')?'text/css':'text/javascript')
  if (key==='api/library') return send({topics:['T'],papers:[{topic:'T',name:'P'}],tree:[{name:'T',path:'T',papers:['P'],children:[]}]})
  if (key==='api/paper') return send({pageCount:23,hasTranscript:false,pdfPath:orig})
  if (key==='api/pdf') {
    const v = url.searchParams.get('variant')
    return send(readFileSync(['zh','dual'].includes(v)?join(root,'.translations',process.env.DPR_VERSION||'v1',v+'.pdf'):orig),'application/pdf')
  }
  if (key==='api/zh') return send({zh:true,dual:true,busy:false,activeId:'v1'})
  if (key==='api/formulas') return send({equations:[]})
  if (key==='api/theme/config') return send({pdfTheme:process.env.LIGHT?'light':'dark',pdfDarkStrength:3,pdfDarkChrome:true})
  if (key==='api/notes'||key==='api/highlights') return send({notes:[],highlights:[]})
  if (key==='api/ask/image-limits') return send({mediaTypes:['image/png','image/jpeg'],maxImageDimension:4096,maxImagePixels:16000000,maxImageBytes:5000000,maxMessageImageBytes:5000000,maxImagesPerMessage:1})
  if (key==='api/ask') {
    const chunks=[]
    for await (const chunk of req) chunks.push(chunk)
    images.push(JSON.parse(Buffer.concat(chunks)))
    if (fail) { res.statusCode=400;return send({error:'模拟拒收'}) }
    return send({ok:true,n:1})
  }
  res.statusCode=404;send({})
})
service.listen(0,'127.0.0.1')
await once(service,'listening')
const url='http://127.0.0.1:'+service.address().port+'/paper-reader/?topic=T&name=P'
const browser=await chromium.launch({executablePath:process.env.DPR_BROWSER,headless:true})
const W=+(process.env.BENCH_W||1600), H=+(process.env.BENCH_H||950)
const ctx=await browser.newContext({viewport:{width:W,height:H},deviceScaleFactor:1,...(out && process.env.RECORD ? {recordVideo:{dir:out,size:{width:1280,height:720}}} : {})})
const p=await ctx.newPage()
const errors=[]
await p.addInitScript(()=>{
  const listen=EventTarget.prototype.addEventListener
  EventTarget.prototype.addEventListener=function(type,fn,...args) {
    if(type!=='wheel'||!this.id?.startsWith('pdf-pane'))return listen.call(this,type,fn,...args)
    return listen.call(this,type,function(e) {
      const t=performance.now()
      const r=fn.call(this,e)
      if(window.stats)window.stats.handlers.push(performance.now()-t)
      return r
    },...args)
  }
})
p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
p.on('console',m=>{if(m.text().startsWith('preview'))console.error(m.text())})
p.setDefaultTimeout(8000)
const shot = async name => { if (out) await p.screenshot({path:join(out,name+'.png')}) }
const click = id => p.evaluate(id=>document.getElementById(id).click(),id)
const wait = n => p.waitForTimeout(n)
const pageSel = (v,n=1) => (v==='split'?'#pdf-pages-zh':'#pdf-pages')+' .page[data-page="'+n+'"][data-variant="'+(v==='split'?'zh':v)+'"]'
try {
  await p.goto(url)
  await p.waitForSelector('#pdf-pages .textLayer span')
  await wait(400)
  if (process.env.AN6569) {
    // AN6569 v1 loses internal PDF links on both translated variants.
    const goto = async (n,mode) => {
      await p.fill('#page-input',String(n))
      await p.keyboard.press('Enter')
      await p.waitForSelector(pageSel(mode,n)+' .textLayer span')
      await wait(350)
    }
    const toolbar = async n => {
      await p.locator('#desk-nav').click()
      await p.locator('#desk-rows .desk-row').filter({has:p.locator('span:last-child',{hasText:new RegExp('^'+n+'$')})}).first().click()
      await p.waitForFunction(n=>document.querySelector('#page-input').value===String(n),n)
      assert.ok(!await p.locator('#ask-pop').isVisible())
    }
    await click('dual-toggle')
    await p.waitForSelector(pageSel('dual')+' .textLayer span')
    await goto(10,'dual')
    const responsive = p.locator(pageSel('dual',10)+' .textLayer span').filter({hasText:'responsive'}).first()
    await responsive.evaluate(el=>el.scrollIntoView({block:'center'}))
    await wait(300)
    const xy = await responsive.evaluate(el=>{
      const t=el.firstChild, i=t.textContent.indexOf('responsive')
      const r=document.createRange();r.setStart(t,i);r.setEnd(t,i+10)
      const b=r.getBoundingClientRect()
      return [b.left+b.width/2,b.top+b.height/2]
    })
    await p.mouse.dblclick(...xy)
    await p.waitForSelector('#ask-translate:visible')
    await shot('dual-selection')
    if(process.env.RECORD)await wait(1000)
    const req=p.waitForRequest(r=>r.url().endsWith('/api/translate-selection'))
    await p.locator('#ask-translate').click()
    assert.deepEqual((await req).postDataJSON().chunks,[{kind:'text',page:10,text:'responsive'}])
    await p.waitForSelector('#tr-body:has-text("响应迅速的")')
    if(process.env.RECORD)await wait(1000)
    await p.keyboard.press('Escape')
    await toolbar(19)
    await p.waitForSelector(pageSel('dual',19)+' .textLayer span')
    await wait(300)
    await shot('dual-contents')
    for(const [mode,side,opt] of [['dual',0],['dual',1],['dual',0,'zoom'],['dual',1,'paged'],['zh',0],['orig',0],['split',0]]){
      if (opt==='zoom') { await click('zoom-in');await wait(500) }
      if (opt==='paged') { await click('mode-toggle');await p.waitForSelector('#pdf-pages.paged .textLayer span') }
      if (mode!=='dual') {
        await p.locator('#view-menu-btn').click()
        await p.locator('#view-menu [data-act="'+mode+'"]').click()
      }
      const toc = p.locator(pageSel(mode,19))
      await toc.locator('.textLayer span').first().waitFor()
      await toc.evaluate(el=>el.scrollIntoView({block:'start'}))
      await wait(400)
      const b=await toc.boundingBox()
      const pos=[b.x+b.width*(side+0.15)/(mode==='dual'?2:1),b.y+b.height*137/842]
      await p.mouse.move(...pos)
      await p.waitForSelector(pageSel(mode,19)+'.has-pdf-link')
      await p.mouse.click(...pos)
      await p.waitForFunction(()=>document.querySelector('#page-input').value==='2')
      await p.waitForSelector(pageSel(mode,2)+' .textLayer span')
      await wait(300)
      console.log('TOC',mode,side,opt||'scroll','19 -> 2')
      await p.locator('#desk-back').click()
      await p.waitForFunction(()=>document.querySelector('#page-input').value==='19')
      if (opt==='paged') {
        await click('mode-toggle')
        await p.waitForSelector('#pdf-pages:not(.paged) .page[data-page="19"] .textLayer span')
        await click('zoom-fit');await wait(500)
      }
    }
    assert.deepEqual(errors,[])
  } else if (process.env.SCROLL) {
    for(const mode of ['orig','zh','dual','split','independent']){
      if(mode==='independent')await click('sync-toggle')
      else if(mode!=='orig')await click(mode+'-toggle')
      const q=pageSel(mode==='independent'?'split':mode)
      await p.waitForSelector(q+' canvas')
      await wait(1200)
      const s=await p.evaluate(async()=>{
        const pane=document.querySelector('#pdf-pane')
        const data=[],long=[]
        const po=new PerformanceObserver(l=>long.push(...l.getEntries().map(e=>e.duration)))
        po.observe({entryTypes:['longtask']})
        const start=performance.now(),duration=3500
        let prev=null,empty=0
        const r=pane.getBoundingClientRect()
        const max=pane.scrollHeight-pane.clientHeight
        await new Promise(resolve=>{
          function step(t) {
            if(prev) data.push(t-prev)
            prev=t
            const k=Math.max(0,Math.min(1,(t-start)/duration))
            pane.scrollTop=max*k
            const page=document.elementFromPoint(r.left+pane.clientWidth/2,r.top+pane.clientHeight/2)?.closest('.page')
            if(page && !page.querySelector('canvas'))empty++
            if(k<1)requestAnimationFrame(step);else resolve()
          }
          requestAnimationFrame(step)
        })
        po.disconnect()
        data.sort((a,b)=>a-b)
        return {avg:data.reduce((a,b)=>a+b,0)/data.length,p95:data[Math.floor(data.length*.95)],max:data.at(-1),long,empty,frames:data.length}
      })
      console.log(JSON.stringify({mode,...s}))
      await p.evaluate(()=>document.querySelector('#pdf-pane').scrollTop=0)
      await wait(450)
    }
  } else if(process.env.PERF) {
// DOM instrumentation counts actual PDF.js draws and committed geometry changes.
  const report = []
  const cdp=await ctx.newCDPSession(p)
  const dispatch=(x,y,dy,ctrl=true)=>cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY:dy,modifiers:ctrl?2:0})
  for (const mode of ['orig','zh','dual','split']) {
    const start=Date.now()
    if(mode!=='orig')await click(mode+'-toggle')
    const sel=pageSel(mode)
    await p.waitForSelector(sel+' canvas')
    console.log('ready',mode,Date.now()-start,await p.locator('.page canvas').count())
    await wait(650)
    for(let round=0;round<+(process.env.ROUNDS||5);round++){
      const rect=await p.locator(sel).boundingBox()
      const x=Math.round(rect.x+rect.width*.48),y=425
      await p.evaluate(selector=>{
        const node=document.querySelector(selector)
        const stats=window.stats={handlers:[],events:[],frames:[],tasks:[],paints:[],commits:[],done:[],draws:0}
        let last=performance.now()
        let raf
        function sample(t){
          if(t>last)stats.frames.push([t,t-last])
          last=t
          raf=requestAnimationFrame(sample)
        }
        raf=requestAnimationFrame(sample)
        const po=new PerformanceObserver(l=>{for(const e of l.getEntries())stats.tasks.push([e.startTime,e.duration])})
        po.observe({entryTypes:['longtask']})
        const onwheel=e=>{const time=performance.now();stats.events.push([time,e.timeStamp])
          requestAnimationFrame(()=>stats.paints.push(performance.now()-time))}
        window.addEventListener('wheel',onwheel,true)
        const observer=new MutationObserver(ms=>{
          for(const m of ms){
            if(m.type==='attributes' && m.attributeName==='data-rendered'){
              if(m.oldValue==='1')stats.commits.push(performance.now())
              if(m.oldValue==='0')requestAnimationFrame(()=>stats.done.push(performance.now()))
            }
          }
        })
        observer.observe(node,{attributes:true,attributeOldValue:true})
        const get=HTMLCanvasElement.prototype.getContext
        HTMLCanvasElement.prototype.getContext=function(...args){if(args[0]==='2d')stats.draws++;return get.apply(this,args)}
        window.finish=()=>{po.disconnect();observer.disconnect();cancelAnimationFrame(raf);window.removeEventListener('wheel',onwheel,true);HTMLCanvasElement.prototype.getContext=get;return stats}
      },sel)
      for(let i=0;i<10;i++)await dispatch(x,y,round%2?10:-10)
      await wait(70)
      const during=await p.evaluate(()=>window.stats.draws)
      await wait(650)
      const s=await p.evaluate(()=>window.finish())
      const after=await p.locator(sel).boundingBox()
      const drift=Math.max(Math.abs(after.x+(x-rect.x)/rect.width*after.width-x),Math.abs(after.y+(y-rect.y)/rect.height*after.height-y))
      const first=s.events[0][0],last=s.events.at(-1)[0],commit=s.commits[0]
      const times=s.frames.filter(([t])=>t>first&&t<commit).map(k=>k[1])
      const row={mode,round,rect,after,x,y,events:s.events.length,handlers:s.handlers,dispatch:s.events.map(e=>e[0]-e[1]),during,commits:s.commits.length,drift,draw:s.done[0]-commit,total:s.done[0]-last,frames:times,raf:s.paints,long:s.tasks.filter(([t])=>t>first&&t<commit)}
      console.log(JSON.stringify(row))
      report.push(row)
      if(out)writeFileSync(join(out,'perf.json'),JSON.stringify(report))
    }
    await click('zoom-fit');await wait(500)
    if(mode==='dual'){
      await p.fill('#page-input','8');await p.keyboard.press('Enter');await wait(1100)
      await shot('dual8-fit')
      await p.fill('#page-input','1');await p.keyboard.press('Enter');await wait(550)
    }
  }
  assert.deepEqual(errors,[])
  } else for (const mode of ['orig','zh','dual','split']) {
    if (mode!=='orig') await click(mode+'-toggle')
    const sel=pageSel(mode)
    await p.waitForSelector(sel+' canvas')
    await wait(380)
    if (mode==='split') {
      assert.ok(await p.locator('.page canvas').count()<46)
      await click('sync-toggle')
    }
    const before=await p.locator('#pdf-pages .page').first().boundingBox()
    const rect=await p.locator(sel).boundingBox()
    const x=Math.round(rect.x+rect.width*.5), y=Math.round(rect.y+Math.min(430,rect.height*.36))
    const cdp=await ctx.newCDPSession(p)
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,modifiers:2,deltaX:0,deltaY:-100})
    await wait(520)
    const after=await p.locator(sel).boundingBox()
    assert.ok(after.width>rect.width,'Ctrl+滚轮应放大 '+mode)
    const drift=Math.max(Math.abs(after.x+(x-rect.x)/rect.width*after.width-x),Math.abs(after.y+(y-rect.y)/rect.height*after.height-y))
    assert.ok(drift<=2, '漂移 '+drift)
    if (mode==='split') assert.equal((await p.locator('#pdf-pages .page').first().boundingBox()).width,before.width)
    const clip={x:x-215,y:y-103,width:430,height:206}
    const expected=await p.screenshot({clip})
    const drag=async(w,h)=>{
      await p.mouse.move(clip.x,clip.y); await p.mouse.down()
      await p.mouse.move(clip.x+w,clip.y+h,{steps:5});await p.mouse.up()
    }
    await p.click('#shot-open')
    await drag(5,5)
    assert.ok(await p.isDisabled('#shot-send'))
    await p.keyboard.press('Escape')
    assert.ok(await p.isHidden('#shot-bar'))
    await p.click('#shot-open')
    await drag(clip.width,clip.height)
    await p.waitForSelector('#shot-preview[src]')
    assert.equal(await p.locator('#shot-box').evaluate(el=>getComputedStyle(el).borderStyle),'dashed')
    await p.fill('#shot-input','这段文字的关键条件是什么？')
    await shot('capture-'+mode)
    if (mode==='orig') {
      fail=true;await p.click('#shot-send')
      await p.waitForFunction(()=>document.querySelector('#shot-status').textContent.includes('拒收'))
      assert.ok(await p.inputValue('#shot-input'))
      fail=false
    }
    await p.click('#shot-send')
    await p.waitForSelector('#shot-bar',{state:'hidden'})
    const m=images.at(-1), im=m.images[0]
    assert.equal(m.page,1); assert.equal(m.topic,'T')
    assert.equal(im.mediaType,'image/png')
    const data=Buffer.from(im.data,'base64')
    assert.equal(data.toString('base64'),im.data)
    const meta=await sharp(data).metadata()
    assert.ok(meta.width>clip.width && meta.width<=4096)
    const pixels=buf=>sharp(buf).resize(110,53,{fit:'fill'}).removeAlpha().raw().toBuffer()
    const [a,b]=await Promise.all([pixels(expected),pixels(data)])
    const diff=a.reduce((v,c,i)=>v+Math.abs(c-b[i]),0)/a.length
    console.log({mode,drift,mae:diff,width:meta.width})
    assert.ok(diff<16,'解码附件与选区不符')
    if (out) writeFileSync(join(out,'attachment-'+mode+'.png'),data)
    if (mode==='dual') {
      await p.fill('#page-input','8');await p.keyboard.press('Enter');await wait(900)
      await shot('table7')
      await p.fill('#page-input','1');await p.keyboard.press('Enter');await wait(600)
    }
  }
  assert.deepEqual(errors,[])
} catch(e) {
  await shot('failure')
  if (process.env.AN6569) console.log(await p.locator('#tr-pop').innerText(),await p.locator('#page-input').inputValue())
  console.log(await p.evaluate(()=>[document.querySelector('#shot-status')?.textContent,document.querySelector('#zoom-label')?.textContent,document.querySelector('#view-menu-btn')?.textContent]))
  throw e
} finally { await ctx.close();await browser.close();service.close() }
