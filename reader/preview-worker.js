// Low-resolution, non-interactive fallback for fast scrolling. No second
// network fetch: the active view supplies a bounded copy of its PDF bytes.
import * as pdf from './vendor/pdf.min.mjs'
const vendor = new URL('./vendor/', self.location.href).href
pdf.GlobalWorkerOptions.workerSrc = vendor + 'pdf.worker.min.mjs'
const ownerDocument = {
  fonts: self.fonts,
  createElement(name) {
    if (name === 'canvas') return new OffscreenCanvas(1, 1)
    throw new Error('Requires DOM')
  },
}
let doc, order = [], paused = false, running = false, task
const done = new Set()
async function pump() {
  if (running || !doc || paused) return
  running = true
  try {
    while (order.length && !paused) {
      const i = order.shift()
      if (done.has(i)) continue
      const page = await doc.getPage(i)
      if (paused) { order.unshift(i); break }
      const base = page.getViewport({scale:1})
      const viewport = page.getViewport({scale:480/Math.max(base.width,base.height)})
      const canvas = new OffscreenCanvas(Math.ceil(viewport.width),Math.ceil(viewport.height))
      task = page.render({canvasContext:canvas.getContext('2d'),viewport,intent:'print',annotationMode:0})
      try { await task.promise }
      catch (err) {
        if (err?.name === 'RenderingCancelledException') { order.unshift(i);continue }
        throw err
      } finally { task = null }
      const bitmap = canvas.transferToImageBitmap()
      done.add(i)
      self.postMessage({i,bitmap,width:base.width,height:base.height},[bitmap])
      page.cleanup()
    }
    if (!order.length) self.postMessage({complete:true})
  } catch (err) {
    self.postMessage({error:err.name})
  } finally { running = false }
}
self.onmessage = async ({data}) => {
  if (data.order) order = data.order
  if (data.pause != null) paused = data.pause
  if (paused) task?.cancel()
  if (data.pdf) {
    try {
      doc = await pdf.getDocument({data:data.pdf, ownerDocument, useWasm:false, wasmUrl:vendor,
        cMapUrl:vendor, cMapPacked:true, useSystemFonts:true, useWorkerFetch:true,
        isEvalSupported:false, maxImageSize:16_000_000,verbosity:0}).promise
    } catch(err) { self.postMessage({error:err.name}); return }
  }
  void pump()
}
