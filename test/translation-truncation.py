"""Run with the BabelDOC Python environment. No network or model access."""
import importlib.util
import sys
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location('driver', Path(__file__).resolve().parents[1] / 'runtime/babeldoc-driver.py')
driver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(driver)
driver.MAX_OUT = 32768
driver.install_translation()
from babeldoc.translator.translator import OpenAITranslator

create = Mock()
owner = NS(model='mock', options={}, client=NS(chat=NS(completions=NS(create=create))),
           update_token_count=lambda _: None, prompt=lambda text: [dict(role='user', content=text)])
short = NS(choices=[NS(message=NS(content='partial'), finish_reason='length')])
complete = NS(choices=[NS(message=NS(content='complete'), finish_reason='stop')])
create.side_effect = [short, complete]
assert OpenAITranslator.do_llm_translate(owner, 'test') == 'complete'
assert create.call_args.kwargs['max_tokens'] == 32768
create.side_effect = [short, short]
try:
    OpenAITranslator.do_llm_translate(owner, 'structured prompt')
except driver.TruncatedOutput:
    pass
else:
    raise AssertionError('accepted partial output')
create.side_effect = [short, short, complete, complete]
assert OpenAITranslator.do_translate(owner, 'word ' * 300 + chr(10) + 'text ' * 300) == 'complete' + chr(10) + 'complete'
print('truncation recovery OK')
