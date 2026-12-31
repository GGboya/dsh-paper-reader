"""Offline, read-only reconstruction benchmark. Never sends PDF content to an API."""
import sys, tempfile, time, json
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"runtime"))
from dpr_volumes import fitz, merge, split, digest

def test(source):
    started=time.monotonic()
    with tempfile.TemporaryDirectory() as tmp,fitz.open(source) as original:
        root=Path(tmp)
        pieces=[]
        for start in range(0,len(original),50):
            path=root/f"{start}.pdf"
            split(original,start,min(len(original),start+50),path)
            pieces.append(path)
            fitz.TOOLS.store_shrink(90)
        output=root/"merged.pdf"
        merge(original,pieces,output)
        with fitz.open(output) as merged:
            assert merged.get_toc()==original.get_toc()
            links=0
            cross=0
            for i,page in enumerate(original):
                rebuilt=merged[i]
                assert rebuilt.rect==page.rect
                def destinations(p):
                    return sorted(link["page"] for link in p.get_links() if link["kind"]==fitz.LINK_GOTO and 0<=link.get("page",-1)<len(original))
                targets=destinations(page)
                assert targets==destinations(rebuilt),i
                links+=len(targets)
                cross+=sum(x//50!=i//50 for x in targets)
                if i%50 in (0,49) or i==len(original)-1:
                    assert page.get_text().replace("\xa0"," ")==rebuilt.get_text().replace("\xa0"," "),i
                    assert page.get_pixmap().digest==rebuilt.get_pixmap().digest,i
                    fitz.TOOLS.store_shrink(80)
            print(json.dumps(dict(pages=len(original),volumes=len(pieces),outline=len(original.get_toc()),links=links,cross=cross,seconds=round(time.monotonic()-started,1))))
if __name__=="__main__":
    test(sys.argv[1])
