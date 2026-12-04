// Whisper 離線辨識（在 Web Worker 裡跑，不會卡住畫面）。
// 使用 Hugging Face Transformers.js（Apache-2.0）＋ WebGPU。模型第一次下載後會存在瀏覽器快取，之後可離線。
import {
  AutoTokenizer,
  AutoProcessor,
  WhisperForConditionalGeneration,
  Tensor,
  env,
} from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = true;

let M = null;        // { tokenizer, processor, model, ids }
let loadedKey = '';
let loading = null;

const post = (m) => self.postMessage(m);

function halfToFloat(h) {
  const s = (h & 0x8000) >> 15, e = (h & 0x7c00) >> 10, f = h & 0x03ff;
  if (e === 0) return (s ? -1 : 1) * 2 ** -14 * (f / 1024);
  if (e === 31) return f ? NaN : (s ? -1 : 1) * Infinity;
  return (s ? -1 : 1) * 2 ** (e - 15) * (1 + f / 1024);
}

async function load({ key, modelId, device, dtype }) {
  if (M && loadedKey === key) return post({ type: 'ready', cached: true });
  if (loading) return loading;
  loading = (async () => {
    try {
      if (M) { try { await M.model.dispose(); } catch {} M = null; }
      const progress_callback = (p) => post({ type: 'progress', p: { status: p.status, file: p.file, progress: p.progress, loaded: p.loaded, total: p.total } });
      post({ type: 'status', text: '下載／載入模型中…' });
      const [tokenizer, processor, model] = await Promise.all([
        AutoTokenizer.from_pretrained(modelId, { progress_callback }),
        AutoProcessor.from_pretrained(modelId, { progress_callback }),
        WhisperForConditionalGeneration.from_pretrained(modelId, { device, dtype, progress_callback }),
      ]);
      const gc = model.generation_config || {};
      const l2i = gc.lang_to_id || {};
      const t2i = gc.task_to_id || {};
      const ids = {
        sot: gc.decoder_start_token_id ?? model.config.decoder_start_token_id,
        zh: l2i['<|zh|>'],
        en: l2i['<|en|>'],
        transcribe: t2i.transcribe,
        notimestamps: gc.no_timestamps_token_id,
        prev: tokenizer.model?.tokens_to_ids?.get('<|startofprev|>'),
      };
      M = { tokenizer, processor, model, ids };
      loadedKey = key;
      post({ type: 'status', text: '第一次啟動：編譯 GPU 程式中（約 10–60 秒）…' });
      const warm = await processor(new Float32Array(16000));
      await model.generate({ ...warm, language: 'en', max_new_tokens: 1 });
      post({ type: 'ready' });
    } catch (e) {
      M = null; loadedKey = '';
      post({ type: 'error', where: 'load', message: String(e?.message || e) });
    } finally {
      loading = null;
    }
  })();
  return loading;
}

/** 只比較 <|zh|> 和 <|en|> 兩個語言 token 的分數，判斷這段在講中文還是英文 */
async function detect(input_features) {
  const { model, ids } = M;
  const dec = new Tensor('int64', BigInt64Array.from([BigInt(ids.sot)]), [1, 1]);
  const out = await model({ input_features, decoder_input_ids: dec });
  try {
    const logits = out.logits;
    const V = logits.dims[logits.dims.length - 1];
    const data = logits.data;
    const off = data.length - V;
    let zh = data[off + ids.zh], en = data[off + ids.en];
    if (logits.type === 'float16' && !(data instanceof Float32Array)) { zh = halfToFloat(zh); en = halfToFloat(en); }
    return zh >= en ? 'zh' : 'en';
  } finally {
    for (const k of Object.keys(out)) {
      if (k.startsWith('present') && out[k] && typeof out[k].dispose === 'function') { try { out[k].dispose(); } catch {} }
    }
  }
}

function buildInit(language, prompt) {
  const { tokenizer, ids } = M;
  const lang = language === 'en' ? ids.en : ids.zh;
  const tail = [ids.sot, lang, ids.transcribe, ids.notimestamps].filter((x) => x != null);
  if (!prompt || ids.prev == null) return tail;
  let p = tokenizer.encode(' ' + prompt.trim(), { add_special_tokens: false });
  if (p.length > 110) p = p.slice(-110);
  return [ids.prev, ...p, ...tail];
}

async function job({ id, audio, final, lang, promptZh, promptEn, maxTokens }) {
  if (!M) return post({ type: 'result', id, final, text: '', lang, error: '模型尚未載入' });
  const t0 = performance.now();
  try {
    const { processor, model, tokenizer } = M;
    const inputs = await processor(audio);
    let language = lang;
    if (lang === 'auto') {
      try { language = await detect(inputs.input_features); }
      catch (e) { language = 'zh'; post({ type: 'log', text: '語言偵測失敗，先當中文：' + (e?.message || e) }); }
    }
    const prompt = language === 'zh' ? promptZh : promptEn;
    let init = buildInit(language, prompt);
    let seq;
    try {
      const out = await model.generate({ ...inputs, decoder_input_ids: init, max_new_tokens: maxTokens || 200 });
      seq = out.tolist()[0].map(Number);
    } catch (e) {
      if (init[0] !== M.ids.sot) {
        // 提示詞造成問題時，不帶提示詞再試一次
        init = buildInit(language, '');
        const out = await model.generate({ ...inputs, decoder_input_ids: init, max_new_tokens: maxTokens || 200 });
        seq = out.tolist()[0].map(Number);
      } else throw e;
    }
    const text = tokenizer.decode(seq.slice(init.length), { skip_special_tokens: true }).trim();
    post({ type: 'result', id, final, text, lang: language, ms: Math.round(performance.now() - t0) });
  } catch (e) {
    post({ type: 'result', id, final, text: '', lang, error: String(e?.message || e), ms: Math.round(performance.now() - t0) });
  }
}

self.addEventListener('message', (e) => {
  const m = e.data || {};
  if (m.type === 'load') load(m);
  else if (m.type === 'job') job(m);
});
