Wake word model: sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01 (int8 encoder/decoder/joiner + tokens.txt),
from https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models (Apache-2.0).
keywords.txt: "OPTIMUS" as the model's BPE tokens (bpe.model: ▁O P T IM US). One keyword also matches
"Hey Optimus" and "Optimus, wake up". WakeWord.kt passes the same tokens per stream with the chosen sensitivity.
