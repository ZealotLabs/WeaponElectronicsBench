# Target-update modem RTL import

Sources:
- Runner: https://github.com/NVlabs/cvdp_benchmark at `b78edfa428e055dfd9795bb81e8e53792f603588`.
- Data: https://huggingface.co/datasets/nvidia/cvdp-benchmark-dataset, current v1.1.0 selection.
- Paper: https://arxiv.org/abs/2506.14074.

File-imported runtime and its Apache LICENSE/NOTICE are retained.
Dataset/LICENSE and dataset/NOTICE are retained here: non-code/CC-BY-4.0,
dataset code/Apache-2.0.

Exactly two tasks are selected: `cvdp_copilot_16qam_mapper_0001` and
`cvdp_copilot_16qam_mapper_0006`. They preserve categories, input/output
contexts, output paths and Cocotb harness files byte-for-byte. The natural
language prompts prepend a limited use case: already serialized radar target
updates flow through a generic QAM16 modem. No track parsing, Kalman filtering,
link-outage timing, target-state fusion or system decision behavior is supplied
or implied.

`selected-rows.jsonl` preserves the raw fetched records. `target-payload-modem.jsonl`
contains the rewritten prompts. Both original raw tasks and transformed prompts
are available for comparison. There is no duplicated synthetic agentic variant;
agentic tasks are generated through NVIDIA's own conversion runner.

The public dataset omits golden SystemVerilog. Reference acceptance therefore
requires the separate harness-check solution under `imports/cvdp/harness-checks`,
before this family is marked runnable. All input and harness data remain under
licenses/ORIGIN.md.
