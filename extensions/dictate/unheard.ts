// The second text only if words were missing. A single word more is often just one word written as two.
export function fuller(first: string, second: string): string {
  const count = (text: string) => text.split(/\s+/).filter(Boolean).length;
  return count(second) >= count(first) + (first ? 2 : 1) ? second : first;
}

// Whether the sound has a loud part for which there is no word: half a second or more in all, between two words, before
// the first or after the last. times: the second at which each part of a word was said.
export function unheard(sound: Float32Array, times: number[]): boolean {
  const step = 1600; // a tenth of a second
  const loud: number[] = [];
  for (let at = 0; at + step <= sound.length; at += step) {
    let sum = 0;
    for (let i = at; i < at + step; i++) sum += sound[i] ** 2;
    loud.push(Math.sqrt(sum / step));
  }
  const speech = [...loud].sort((a, b) => a - b)[Math.floor(loud.length * 0.95)];
  const least = Math.max(0.003, speech * 0.15); // quieter is breath and noise
  let wordless = 0;
  return loud.some((level, i) => {
    if (times.some((time) => time > i / 10 - 0.6 && time < i / 10 + 0.4)) wordless = 0;
    else if (level > least) wordless++;
    return wordless >= 5;
  });
}
