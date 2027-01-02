import unittest
from runtime.dpr_repair import pdf, code_region

class Listing(unittest.TestCase):
    def test_selection_and_collision(self):
        with pdf.open() as a, pdf.open() as b:
            src, dst = a.new_page(), b.new_page()
            for i, line in enumerate(['static void TestEntry(void)', '{', '    StartTimer();', '    StopTimer();', '}', '/**']):
                src.insert_text((60,100+i*15),line,fontname='cour',fontsize=9)
            dst.insert_text((60,100),'TestEntry StartTimer StopTimer', fontsize=9)
            dst.insert_text((60,175),'/**',fontname='cour',fontsize=9)
            tiny = pdf.Rect(72,94,110,102)
            rect = code_region(src,dst,tiny)
            self.assertEqual(rect,code_region(src,dst,pdf.Rect(42,82,500,120)))
            self.assertTrue(160 < rect.y1 < 166)
            dst.insert_text((60,150),'Other paragraph', fontsize=9)
            with self.assertRaises(ValueError):
                code_region(src,dst,tiny)
