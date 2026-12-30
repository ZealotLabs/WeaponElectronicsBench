"""Request-only OpenAI-compatible inference for the circuit-image subset.

No model/provider defaults: the caller explicitly supplies endpoint/key/model
or environment values. Responses are graded locally with no LLM evaluator.
"""
from __future__ import annotations
import argparse
import base64
import json
import os
from pathlib import Path
from local_eval import ROOT, load_tasks, grade_answer, score_responses


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--model', required=True)
    parser.add_argument('--base-url', default=os.environ.get('OPENAI_BASE_URL'))
    parser.add_argument('--api-key', default=os.environ.get('OPENAI_USER_KEY') or os.environ.get('OPENAI_API_KEY'))
    parser.add_argument('--responses', default=str(ROOT/'.cache/circuit-responses.jsonl'))
    parser.add_argument('--score-only', action='store_true')
    args=parser.parse_args()
    if args.score_only:
        responses=[json.loads(line) for line in Path(args.responses).read_text().splitlines() if line.strip()]
        result=score_responses(responses)
        print(json.dumps(result,indent=2))
        assert all(r['pass'] for r in result)
        return
    if not args.api_key:
        parser.error('--api-key or OPENAI_USER_KEY/OPENAI_API_KEY is required')
    from openai import OpenAI
    client=OpenAI(api_key=args.api_key, base_url=args.base_url)
    dest=Path(args.responses)
    dest.parent.mkdir(parents=True,exist_ok=True)
    rows=[]
    for task in load_tasks():
        prompt=task['context']+task['problem']+'\nReturn only your final option letter or numeric value; no explanation or language choice is required.'
        image=(ROOT/'benchmarks/electrical-foundations'/task['image'])
        encoded=base64.b64encode(image.read_bytes()).decode()
        try:
            response=client.chat.completions.create(model=args.model,timeout=120,max_tokens=2048,messages=[
                {'role':'system','content':'Respond only with the final electrical-engineering answer in its requested form.'},
                {'role':'user','content':[{'type':'text','text':prompt},{'type':'image_url','image_url':{'url':'data:image/png;base64,'+encoded}}]}
            ])
            text=response.choices[0].message.content or ''
        except Exception as exc: text=f'__MODEL_ERROR__: {type(exc).__name__} (no credentials/details recorded)'
        passed=grade_answer(text,task['expected'])
        rows.append({'id':task['id'],'model':args.model,'response':text,'pass':passed})
        dest.write_text('\n'.join(json.dumps(row) for row in rows)+'\n')
        print(task['id'],passed)
    assert len(rows)==3 and all(row['pass'] for row in rows)
    print('Circuit subset passed with explicitly selected model:',args.model)

if __name__=='__main__':main()
