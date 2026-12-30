---
license: mit
annotations_creators:
  - expert-generated
  - found
language_creators:
  - expert-generated
  - found
task_categories:
  - question-answering
  - multiple-choice
  - visual-question-answering
language:
  - en
tags:
  - reasoning
  - multi-modal-qa
  - science
  - stem
  - electrical and electronics engineering
pretty_name: EEE-Bench
size_categories:
  - 1K<n<10K
configs:
  - config_name: default
    data_files:
      - split: test
        path: data/test.*
      - split: testmini
        path: data/testmini*
---

# EEE-Bench: A Comprehensive Multimodal Electrical And Electronics Engineering Benchmark

## Introduction:
EEE-Bench is a multimodal benchmark designed to evaluate the practical engineering capabilities of large multimodal models (LMMs), using electrical and electronics engineering (EEE) as the domain focus. It comprises 2,860 carefully curated problems across 10 core subdomains, including analog circuits and control systems, featuring complex visual inputs such as abstract circuit diagrams and system schematics. Compared to other domains, EEE tasks are inherently more visually intricate and less deterministic, requiring precise integration of textual and visual information. EEE-Bench also includes extensive evaluations of 17 popular open- and closed-source models, revealing significant performance gaps (ranging from 19.48% to 46.78%) and a tendency toward visual neglect, termed laziness. This benchmark highlights the limitations of current LMMs in real-world engineering tasks and provides a valuable foundation for future research in technical multimodal reasoning.

Paper Link: [https://arxiv.org/abs/2411.01492](https://arxiv.org/abs/2411.01492)

## 🚀 Data Usage

```python
from datasets import load_dataset
dataset = load_dataset("afdsafas/EEE-Bench")
print(dataset)
```

## 📑 Citation
If you find this benchmark useful in your research, please consider citing this BibTex:

```
@InProceedings{Li_2025_CVPR,
    author    = {Li, Ming and Zhong, Jike and Chen, Tianle and Lai, Yuxiang and Psounis, Konstantinos},
    title     = {EEE-Bench: A Comprehensive Multimodal Electrical And Electronics Engineering Benchmark},
    booktitle = {Proceedings of the Computer Vision and Pattern Recognition Conference (CVPR)},
    month     = {June},
    year      = {2025},
    pages     = {13337-13349}
}
```