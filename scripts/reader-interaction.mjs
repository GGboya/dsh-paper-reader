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
const root = process.env.DPR_PAPER
const out = process.env.DPR_OUTPUT
const reader = join(process.cwd(),'reader')
const orig = join(root,basename(root)+'.pdf')
const service = createServer(async(req,res) => {
  const url = new URL(req.url,'http://localhost')
  const key = url.pathname.replace(/^\/paper-reader\//,'')
  function send(data,type='application/json') {
    res.setHeader('content-type',type)
    res.end(type==='application/json'?JSON.stringify(data):data)
  }
  if (['preview-worker.js','desk.js','evidence.js'].includes(key)) return send(readFileSync(join(reader,key)),'text/javascript')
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
  if (process.env.SCROLL) {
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
  } else {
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
  }
  assert.deepEqual(errors,[])
} catch(e) {
  await shot('failure')
  console.log(await p.evaluate(()=>[document.querySelector('#shot-status')?.textContent,document.querySelector('#zoom-label')?.textContent,document.querySelector('#view-menu-btn')?.textContent]))
  throw e
} finally { await ctx.close();await browser.close();service.close() }
