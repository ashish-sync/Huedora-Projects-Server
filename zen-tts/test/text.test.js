import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanText, indianNumberWords, loadLexicon, _test } from "../src/text.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
loadLexicon(path.join(ROOT, "data", "hinglish.json"));

function langs(sentence) {
  const tokens = _test.tokenizeSentence(sentence);
  _test.resolveAmbiguous(tokens);
  return tokens.filter((t) => t.kind !== "punct").map((t) => `${t.text}:${t.lang}`).join(" ");
}

test("Indian number words", () => {
  assert.equal(indianNumberWords(250000), "two lakh fifty thousand");
  assert.equal(indianNumberWords(12500000), "one crore twenty five lakh");
  assert.equal(indianNumberWords(1005), "one thousand five");
  assert.equal(indianNumberWords(0), "zero");
});

test("cleaning: currency, grouping, percent, danda, abbreviations", () => {
  assert.equal(cleanText("Total ₹2,50,000 hai।"), "Total 250000 rupees hai.");
  assert.equal(cleanText("Rs. 500 and 18%"), "500 rupees and 18 percent");
  assert.equal(cleanText("Dr. Rao vs Mr. Shah"), "Doctor Rao versus Mister Shah");
  assert.equal(cleanText("see https://tylo.systems/zen now"), "see link now");
});

test("Hinglish words are tagged Hindi, English words stay English", () => {
  assert.equal(langs("Kal meeting hai"), "Kal:hi meeting:en hai:hi");
  assert.equal(langs("Please report ready rakhna"), "Please:en report:en ready:en rakhna:hi");
});

test("ambiguous words follow their neighbours", () => {
  assert.match(langs("Main kal office aaunga"), /^Main:hi/);
  assert.match(langs("The main road is closed"), /The:en main:en road:en is:en/);
  assert.match(langs("Wo log wahan the"), /the:hi$/);
  assert.match(langs("Mujhe 5 baje call karo"), /5:hi/);
  assert.match(langs("The meeting is at 5 today"), /5:en/);
});

test("Devanagari is always Hindi", () => {
  assert.equal(langs("कल मिलते हैं"), "कल:hi मिलते:hi हैं:hi");
});
