import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { spawnSync, execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../', import.meta.url))
const python = [
  process.env.DPR_REPAIR_PYTHON,
  join(process.env.DSH_HOME || homedir(), '.dsh-paper-reader', '.venv-pdf2zh',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
  'python3', 'python',
].find(bin => bin && spawnSync(bin, ['-B', '-c', 'import pymupdf'], { windowsHide: true }).status === 0)

test('offline repair verifies saved glyph bounds and rendered geometry in both variants', {
  skip: !python && 'PyMuPDF unavailable',
}, () => {
  const result = execFileSync(python, ['-B', '-X', 'utf8', '-'], { cwd, encoding: 'utf8', input: String.raw`
from pathlib import Path
from tempfile import TemporaryDirectory
from runtime.dpr_repair import pdf, run, verify_edit, replace

def reject(job):
    try:
        run(job)
    except ValueError:
        assert not list(Path(job["out"]).iterdir())
    else:
        raise AssertionError("unsafe edit accepted")

with TemporaryDirectory() as folder:
    root = Path(folder)
    job = dict(page=1, box=[.1,.16,.8,.11], action="edit", factor=1,
               replacement="office 应答时间 t_{Ack} x^{2}\nA & B < C", others=[2])
    for key, width in (("source",500), ("zh",500), ("dual",1000)):
        job[key] = str(root / (key+".pdf"))
        with pdf.open() as doc:
            for i in range(3):
                page = doc.new_page(width=width, height=600)
                if key != "zh":
                    page.insert_text((65,130), "ORIGINAL")
                if key != "source":
                    page.insert_text((width-435,130), "old t_{Ack}")
                page.insert_text((60,250), "KEEP")
                page.draw_line((0,170),(width,170),color=(1,0,0))
            doc.save(job[key])
    originals = {k:Path(job[k]).read_bytes() for k in ("source","zh","dual")}
    out = root/"accepted"
    out.mkdir()
    result = run(dict(job, out=str(out)))
    assert result["others"][0]["page"] == 2
    assert "office" in result["text"] and "应答时间" in result["text"]
    for key, dx in (("zh",0),("dual",500)):
        with pdf.open(job[key]) as old, pdf.open(out/(key+".pdf")) as new:
            assert old[2].get_pixmap().samples == new[2].get_pixmap().samples
            area = pdf.Rect(dx+50,96,dx+450,162)
            for i in (0,1):
                page = new[i]
                assert "KEEP" in page.get_text() and "old" not in page.get_text()
                if dx:
                    assert "ORIGINAL" in page.get_text()
                for word in page.get_text("words"):
                    if word[4] not in ("KEEP","ORIGINAL"):
                        assert area.contains(pdf.Rect(word[:4]))
                for clip in [(0,0,dx+500,96),(0,162,dx+500,600),
                             (0,96,dx+50,162),(dx+450,96,dx+500,162)]:
                    assert old[i].get_pixmap(clip=clip).samples == page.get_pixmap(clip=clip).samples
    reflow = root/"reflow"
    reflow.mkdir()
    assert "t_{Ack}" in run(dict(job, action="reflow", out=str(reflow)))["text"]
    bad = root/"failed"
    bad.mkdir()
    job.update(out=str(bad))
    reject(dict(job, replacement="W"*4000))
    reject(dict(job, box=[.14,.16,.8,.11]))
    reject(dict(job, dual=job["source"]))
    for key, data in originals.items():
        assert Path(job[key]).read_bytes() == data

    # The translated code was compressed above the original closing brace.
    from runtime.dpr_repair import code_region
    with pdf.open() as src, pdf.open() as dst:
        a, b = src.new_page(), dst.new_page()
        a.insert_text((50,70), 'Appendix C', fontsize=16)
        b.insert_text((50,70), 'KEEP TITLE', fontsize=16)
        a.insert_text((50,110), 'struct Foo {', fontname='cour', fontsize=9)
        a.insert_text((50,124), '    int x_y;', fontname='cour', fontsize=9)
        a.insert_text((50,138), '};', fontname='cour', fontsize=9)
        b.insert_text((50,110), 'broken code')
        rect = pdf.Rect(30,45,330,129)
        region = code_region(a,b,rect)
        assert region.y0 > 75 and region.y1 > 138
        snap = replace(b,region,'code',1,{},(a,region))
        verify_edit(b,region,snap)
        assert 'KEEP TITLE' in b.get_text() and 'x_y' in b.get_text()
        assert b.get_pixmap(clip=region).samples == a.get_pixmap(clip=region).samples
        b.insert_text((80,137),'outside')
        try:
            code_region(a,b,rect)
        except ValueError:
            pass
        else:
            raise AssertionError('unsafe extension')

    # Text extraction alone cannot detect a changed drawing outside the box.
    with pdf.open(job["zh"]) as doc:
        page = doc[0]
        area = pdf.Rect(50,96,450,162)
        snap = replace(page, area, "new", 1, {})
        verify_edit(page, area, snap)
        page.draw_rect((5,5,25,25), fill=(1,0,0))
        try:
            verify_edit(page, area, snap)
        except ValueError as e:
            assert "选区外" in str(e)
        else:
            raise AssertionError("changed drawing accepted")
print("verified")
` })
  assert.match(result, /verified/)
})

test('BabelDOC repair preserves body typography, blank lines and indented items', {
  skip: !python && 'PyMuPDF unavailable',
}, t => {
  const result = execFileSync(python, ['-B', '-X', 'utf8', '-'], { cwd, encoding: 'utf8', input: String.raw`
from pathlib import Path
from runtime.dpr_repair import pdf, lines, replace, verify_edit
root = Path.home()/'.cache'/'babeldoc'/'fonts'
han, latin = root/'SourceHanSansCN-Regular.ttf', root/'NotoSans-Italic.ttf'
if not (han.exists() and latin.exists()):
    print('missing fonts')
    raise SystemExit
area = pdf.Rect(30, 35, 350, 150)
for overflow in (False, True):
    with pdf.open() as doc:
        page = doc.new_page(width=400, height=200)
        for y in (50,65,80):
            page.insert_text((35,y), '注意：', fontname='han', fontfile=str(han), fontsize=10)
            page.insert_text((70,y), 'USART', fontname='latin', fontfile=str(latin), fontsize=10)
        text = '注意：引导程序\n通信\n\n- Boot_SW = 0\n    PB8 适用'
        try:
            snap = replace(page, area, text* (6 if overflow else 1), 1, {})
        except ValueError as e:
            assert overflow and '原字号' in str(e), str(e)
            continue
        assert not overflow
        with pdf.open(stream=doc.tobytes(), filetype='pdf') as saved:
            page = saved[0]
            verify_edit(page, area, snap)
            rows = lines(page, area)
            ys = [r[2][0]['origin'][1] for r in rows]
            assert [round(y-ys[0],1) for y in ys] == [0,15,45,60], ys
            item = next(s for s in rows[-1][2] if 'PB8' in s['text'])
            assert item['origin'][0] > rows[-2][0].x0 + 8
            assert 'Source Han Sans' in rows[0][2][0]['font']
            assert any('Italic' in s['font'] for s in rows[-1][2])
            assert all(abs(s['size']-10)<.05 for r in rows for s in r[2])
print('verified')
` })
  if (result.includes('missing fonts')) return t.skip('BabelDOC fonts unavailable')
  assert.match(result, /verified/)
})
