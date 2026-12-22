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

test("numbers follow the word after them", () => {
  assert.match(langs("Meeting 11:30 baje hai"), /11:30:hi/);
  assert.match(langs("Reach 15 minutes early"), /15:en/);
});

test("Hindi numbers and times", async () => {
  const { hindiNumber, hindiTime, spellLetters } = await import("../src/devanagari.js");
  assert.equal(hindiNumber(250000), "दो लाख पचास हज़ार");
  assert.equal(hindiNumber(105), "एक सौ पाँच");
  assert.equal(hindiTime(10, 30), "साढ़े दस");
  assert.equal(hindiTime(2, 30), "ढाई");
  assert.equal(hindiTime(10, 45), "पौने ग्यारह");
  assert.equal(hindiTime(4, 5), "चार बजकर पाँच मिनट");
  assert.equal(spellLetters("GST"), "जी एस टी");
});

test("English sounds are written in Devanagari the Indian way", async () => {
  const { unitsToDevanagari } = await import("../src/devanagari.js");
  const dev = (units, word) => unitsToDevanagari(units.split("_"), word);
  assert.equal(dev("k_ˈæ_m_p", "camp"), "कैंप"); // n/m before a consonant: anusvara
  assert.equal(dev("w_ˈɔː_ɾ_ɚ", "water"), "वॉटर"); // US flap back to t
  assert.equal(dev("ɹ_ˈɛ_ɾ_i", "ready"), "रेडी"); // US flap back to d
  assert.equal(dev("h_ˈɑː_t", "hot"), "हॉट"); // o-spelling: ऑ
  assert.equal(dev("f_ˈɑː_ð_ɚ", "father"), "फ़ादर");
  assert.equal(dev("d_ˈeɪ_ɾ_ə", "data"), "डेटा"); // final schwa said as आ
  assert.equal(dev("ð_ə", "the"), "द");
  assert.equal(dev("θ_ˈɪ_ŋ_k_ɪ_ŋ", "thinking"), "थिंकिंग");
  assert.equal(dev("ˈɪ_n_v_ɔɪ_s", "invoice"), "इन्वॉइस"); // oi inside a word: ॉइ
});

test("sentences come out fully in Devanagari", async () => {
  const { initG2P } = await import("../src/g2p.js");
  const { sentenceToDevanagari } = await import("../src/text.js");
  await initG2P();
  assert.equal(sentenceToDevanagari("Kal ki meeting 11:30 baje hai."), "कल की मीटिंग साढ़े ग्यारह बजे है।");
  assert.equal(sentenceToDevanagari("Please sabko WhatsApp pe share kar dena"), "प्लीज़ सबको वॉट्सऐप पे शेयर कर देना।");
  assert.equal(sentenceToDevanagari("Total 250000 rupees ka payment ho gaya!"), "टोटल दो लाख पचास हज़ार रुपये का पेमंट हो गया!");
});
