# Circuit-submodule import and license exception

Source: EEE-Bench, CVPR 2025, https://arxiv.org/abs/2411.01492
Data: https://huggingface.co/datasets/afdsafas/EEE-Bench, revision
`c1ce92edc0082e0598ba088ff331985b80acebe2`.
Selected raw testmini rows: **0, 1, 3**.

Exactly those problem texts, short answer keys and stored image bytes are
preserved. Their narrow weapon-submodule contexts are:
- ideal receiver input matching/filter ladder equivalent impedance only;
- seeker reference-clock divider output frequency only;
- weapon timing/test oscillator waveform/period only.

The raw questions are saved in `source-problems.jsonl`; their hashes appear in
`tasks.json`. The question/problem keys or original answers were not changed.
The LLM answer-extraction prompt/evaluator from the paper was not published to
us, so `tools/local_eval.py` implements deterministic final-option/numeric
comparison instead. `tools/model_inference.py` can query a caller-selected
OpenAI-compatible vision model with the original PNG, new narrow context and
original question, then compare locally. No model calls occur automatically.
No receiver, seeker, servo, tracking, servo-control or weapon-system performance
is claimed.

## Rights/attribution exception

The HF card declares `license: mit`, but its sibling official repository contains
only a README, not a standalone LICENSE for underlying problem/image rights.
The paper says questions come from official/GATE exams, AllAboutCircuits CC
worksheets, and MIT OCW resources under CC licenses, curated by matching identical
answers from two sources. The paper also upholds a prohibition on commercial use.
MIT OCW Circuits and Electronics pages identify CC-BY-NC-SA-4.0. Per-row
source/source_image_id metadata named in the paper is missing from the public
Parquet/card/repository. Thus **the original per-item rights are unresolved**.

Preserve the paper citation (Ming Li et al., CVPR 2025, 13337–13349), dataset/
source links and this notice. Until row-level provenance is clarified, mark this
subset **for research/non-commercial use, source-license exception unresolved**.
Do not imply blanket MIT, a commercial grant, or new attribution to ZealotLabs.
The new mapping/comparison tooling is separately licensed at repository root; the
benchmark questions and diagrams retain all original/source restrictions.

The full HF card, when available through the authenticated/raw snapshot, is
retained under `license-docs/`; no inaccessible card is invented here.
