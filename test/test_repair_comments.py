import unittest
from runtime.dpr_repair import pdf, comment_slots, write_comments

class CommentRepair(unittest.TestCase):
    def test_wrapped_listing(self):
        with pdf.open() as doc:
            p = doc.new_page()
            for i, text in enumerate([' * @param addr Source address', ' */', '/* R0 = addr --> Source address */', 'asm("MOV"); // Read data from', 'R0', 'puts("// literal");', '// Open (test', 'next_call();']):
                p.insert_text((40, 60+i*11), text, fontsize=10, fontname='cour')
            self.assertEqual([s[0] for s in comment_slots(p, p.rect)], ['Source address', 'Source address', 'Read data from R0', 'Open (test'])
            write_comments(p, p.rect, ['源地址','源地址','读取 R0',''])
            with pdf.open(stream=doc.tobytes(), filetype='pdf') as saved:
                out = saved[0].get_text()
                for term in ['@param addr','R0 = addr -->','next_call();','// literal','读取','源地址']:
                    self.assertIn(term, out)
                self.assertNotIn('\nR0\n', out)
