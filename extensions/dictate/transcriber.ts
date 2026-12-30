// Speech to text on this computer. To use something else, return another Transcriber here.
import { createRequire } from "node:module";
import { join } from "node:path";
import { checkModel, modelFile, modelProblem } from "./model.ts";
import { fuller, unheard } from "./unheard.ts";

export interface Transcriber {
  // sound: samples from -1 to 1, 16,000 a second. Called for one piece at a time. early: only to show it while the owner
  // speaks, so it may miss words.
  transcribe(sound: Float32Array, early?: boolean): Promise<string>;
}

// An error's message is shown to the owner.
export async function openTranscriber(): Promise<Transcriber> {
  const problem = modelProblem();
  if (problem) throw new Error(problem);
  await checkModel();
  const { OfflineRecognizer } = createRequire(import.meta.url)("sherpa-onnx-node");
  const open = (search: object) => OfflineRecognizer.createAsync({
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: modelFile("encoder.int8.onnx"), decoder: modelFile("decoder.int8.onnx"), joiner: modelFile("joiner.int8.onnx") },
      tokens: modelFile("tokens.txt"),
      bpeVocab: modelFile("bpe.vocab"),
      modelingUnit: "bpe",
      modelType: "nemo_transducer",
      numThreads: 4,
      provider: "cpu",
      debug: 0,
    },
    ...search,
  });
  const listen = async (recognizer: any, sound: Float32Array): Promise<{ text: string; timestamps?: number[] }> => {
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: 16_000, samples: sound });
    return recognizer.decodeAsync(stream);
  };
  // This way of searching is needed for the word list, but now and then it drops words, or all of them.
  const usual = await open({ decodingMethod: "modified_beam_search", maxActivePaths: 4, hotwordsFile: join(import.meta.dirname, "words.txt"), hotwordsScore: 2 });
  let second: Promise<any> | undefined; // takes as much memory again, so it is loaded when words are missing
  return {
    async transcribe(sound, early) {
      const first = await listen(usual, sound);
      const text = first.text.trim();
      if (early || !unheard(sound, text ? (first.timestamps ?? []) : [])) return text;
      second ??= open({ decodingMethod: "greedy_search" }).catch(() => (second = undefined));
      const recognizer = await second;
      return recognizer ? fuller(text, (await listen(recognizer, sound)).text.trim()) : text;
    },
  };
}
