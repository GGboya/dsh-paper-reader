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

# Provider explicitly rejects a preference. Drop only that field and remember
# the decision for this translator, including subsequent batch requests.
import os
import httpx
import openai
os.environ.update(DPR_THINKING="off", DPR_HARNESS_PRIMARY="0")
owner.model = "deepseek-flash"
response = httpx.Response(422, request=httpx.Request("POST", "http://localhost"))
rejected = openai.UnprocessableEntityError("unsupported thinking", response=response, body=None)
create.reset_mock()
create.side_effect = [rejected, complete, complete]
for text in ["first", "second"]:
    assert OpenAITranslator.do_llm_translate(owner, text) == "complete"
assert [c.kwargs["extra_body"] for c in create.call_args_list] == [
    {"thinking": {"type": "disabled"}}, {}, {}
]
print("thinking compatibility OK")
