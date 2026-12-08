---
name: data-science-workflow
description: Plan and do applied machine learning work - classical ML training, LLM fine-tuning, model evaluation, and batch prediction - with real training runs, resumable checkpoints, experiment records, held-out evaluation of the saved model, per-example predictions, and a complete model bundle.
---

# Data science workflow

The user's request sets the outcome, scope, and budget. Use this skill for how to do the ML work well and what each part must produce. It does not decide how work is split between agents, how long commands run, or what you may access: follow your own workflow's rules for those.

First decide which kind of task this is, then read its guide:

- Training or tuning a classical model (tables, features): [classical ML](references/classical-ml.md).
- Fine-tuning a language model (LoRA, QLoRA, full fine-tuning): [LLM fine-tuning](references/llm-finetuning.md).
- Predicting or evaluating with a model that already exists: [prediction and evaluation](references/prediction-and-evaluation.md) only. Don't train. This guide also sets how to save predictions after training.

## When planning

Plan steps by what each must produce. Each step's description names its result, the inputs it uses, and the evidence that shows it is done. For training, the usual steps are below. Combine small neighbouring ones when a separate step would hand nothing useful to the next. Leave out the ones the request doesn't need.

1. **Data profile and cleaning**: a short report (schema, target validity, missing values, duplicates, class balance, leakage risks) and the cleaned data or the cleaning code.
2. **Splits**: the split files or a reproducible split recipe, chosen to avoid leakage, with row counts per split and class.
3. **Training trials**: each trial *runs training* and produces a saved checkpoint and its validation metric. A step that only builds a training script or a sweep runner is not a trial: when the user asks for training, plan the runs themselves.
4. **Selection and held-out evaluation**: the chosen trial, then the *saved* model reloaded and scored on held-out data, with the metric, per-class results, and a confusion matrix for classification.
5. **Predictions**: one row per example with a stable ID, the predicted label, the class order, and raw logits where the model exposes them.
6. **The model bundle**: the loadable model or adapter, its preprocessing or tokenizer, the label mapping, the training configuration, and the experiment record, in one folder under `output/`.

For prediction with an existing model, plan only: load and check the model, run inference, check the output, and write the predictions.

## When doing a step

- Do your step's part of the list above, and produce what its description names. Leave other steps' parts to them.
- Reuse the project's environment when it works. Run a small smoke test before a long run, unless an earlier step already passed one with the same environment and configuration.
- Run long training or inference as a long-running command the way your workflow provides, not as a background process you start yourself.
- Save checkpoints during training under `output/<trial>/` in your working folder, including the trainer state needed to resume, and give that path in your report so a retry can continue from it. Check once, early, that a checkpoint loads.
- Keep one record per trial: data and split version, base model, configuration, seed, metrics, and artifact paths. Record failed and interrupted trials too.
- Choose the winner on validation data. Report held-out results separately, scored on the saved model reloaded in a fresh process.
- Put deliverables under `output/`, and list their paths in your report.
