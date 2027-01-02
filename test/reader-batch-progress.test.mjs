import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'

const html=readFileSync(new URL('../reader/index.html',import.meta.url),'utf8')
const script=html.slice(html.indexOf('function updateZhProgress()'),html.indexOf('function updateViewButtons()'))
function reader(){
  const nodes={}, timers=new Map(), listeners={}
  const node=id=>nodes[id]??={style:{},dataset:{},classList:{contains:()=>false,toggle(){},remove(){}},querySelector:node}
  const events={addEventListener:(name,cb)=>listeners[name]=cb}
  const ctx={
    document:{...events,hidden:false},window:events,current:{topic:'manual',name:'AN2606'},
    zhState:{busy:false},openingPaper:false,pdfDoc:null,viewMode:'orig',zoomScale:1,fitMode:true,
    statusMeta:'AN2606', $:node,iconHtml:()=>'',invalidateAltViews:async()=>{},
    renderVersionsRunning(){},disarmRegen(){},updateViewButtons(){},
    setTimeout:(cb,ms)=>{timers.set(cb,ms);return cb},clearTimeout:cb=>timers.delete(cb)
  }
  vm.runInNewContext(script,ctx)
  ctx.ensureZhWatch()
  return {ctx,node,timers,listeners}
}
test('open before batch start, follow volume progress, restore title on completion',async()=>{
  const {ctx,node,timers}=reader()
  assert.deepEqual([...timers.values()],[5000])
  ctx.api=async path=>{
    assert.equal(path,'/zh?topic=manual&name=AN2606')
    return {busy:true,phase:'第 2/12 卷',progress:{overall:11,label:'解析段落'}}
  }
  await ctx.checkZhActivity()
  assert.equal(node('zh-prog').hidden,false)
  assert.equal(node('.fill').style.width,'11.0%')
  assert.equal(node('.txt').textContent,'解析段落 11%')
  assert.equal(node('status').textContent,'第 2/12 卷')
  assert.deepEqual([...timers.values()],[1200])
  ctx.api=async()=>({busy:false,zh:true})
  await ctx.checkZhActivity()
  assert.equal(node('zh-prog').hidden,true)
  assert.equal(node('status').textContent,'AN2606')
  assert.deepEqual([...timers.values()],[5000])
})
test('hidden, transient errors, concurrent wakeups and a stale paper response',async()=>{
  const {ctx,timers,listeners}=reader()
  ctx.document.hidden=true
  await listeners.visibilitychange()
  assert.equal(timers.size,0)
  ctx.document.hidden=false
  ctx.api=async()=>{throw Error('offline')}
  await listeners.visibilitychange()
  assert.deepEqual([...timers.values()],[5000])
  let release,calls=0
  ctx.api=()=>new Promise(resolve=>{calls++;release=resolve})
  const request=listeners.focus()
  await listeners.focus()
  assert.equal(calls,1)
  ctx.current={topic:'manual',name:'AN2639'}
  release({busy:true})
  await request
  assert.equal(ctx.zhState.busy,false)
  assert.deepEqual([...timers.values()],[5000])
})

test('page 583 stays mounted during repair, failed replay and a pending preview', async()=>{
  for(const mode of ['dual','zh','split']){
    const {ctx}=reader()
    let resets=0
    const base={zh:true,dual:true,activeId:'v1',activeRevision:3}
    Object.assign(ctx,{pdfDoc:{numPages:584},curPage:583,viewMode:mode,activeKey:mode,
      zhState:{...base,busy:false},livePos:()=>({p:ctx.curPage,r:.45}),
      captureScrollAnchor:()=>({page:583,ratio:.3}),
      invalidateAltViews:async()=>{resets++;ctx.curPage=1},toast(){}})
    for(const state of [{busy:true},{busy:false,error:'离线重排失败'},{busy:true},{busy:false}]){
      ctx.api=async()=>({...base,...state})
      await ctx.refreshZhState(true)
      assert.equal(ctx.curPage,583)
      assert.equal(resets,0)
    }
    Object.assign(ctx,{pageMode:'scroll',lazyView:true,openSplit:async()=>{},
      ensureLazyPage:async p=>assert.equal(p,583),
      restoreScrollAnchor:(pane,box,a)=>{ctx.curPage=a.page}})
    ctx.api=async()=>({...base,busy:false,activeRevision:4})
    await ctx.refreshZhState(true)
    assert.equal(resets,1)
    assert.equal(ctx.curPage,583)
  }
})
