const test = require('node:test');
const assert = require('node:assert/strict');
const {createHarness, transcript, answerDeepSeek, bindReply, flush} = require('./helpers/userscript-harness.cjs');

test('切换视频会取消旧请求，旧响应不能覆盖新视频或写入缓存', async () => {
  const h = createHarness({engine: 'deepseek', respond: () => {}});
  await h.capture('A', transcript(['Video A.']));
  const oldRequest = h.requests[0];
  await h.navigate('B');
  assert.equal(oldRequest.aborted, true);
  assert.equal(h.sourceText(), '');
  assert.equal(h.nativeHidden(), false);
  await h.capture('B', transcript(['Video B.']));
  answerDeepSeek(h.requests[1], '[1] 视频 B 的译文。');
  await flush();
  answerDeepSeek(oldRequest, '[1] 已取消的 A。');
  await flush();
  assert.equal(h.sourceText(), 'Video B.');
  assert.equal(h.targetText(), '视频 B 的译文。');
  assert.equal(h.caches().length, 1);
  assert.equal(JSON.parse(h.caches()[0][1]).videoId, 'B');
});

test('字幕等待超时后保留原生字幕，迟到的 CC 可以自动恢复', async () => {
  const h = createHarness();
  await h.clock.advance(31000);
  assert.equal(h.nativeHidden(), false);
  assert.equal(h.sourceText(), '');
  await h.capture();
  assert.equal(h.sourceText(), 'Hello there.');
  assert.equal(h.targetText(), '谷歌译文。');
  assert.equal(h.nativeHidden(), true);
});

test('Google 连续限流会重试，失败结果不缓存；刷新后可重新翻译', async () => {
  const h = createHarness({respond: request => request.onload({status: 429, responseText: '{}'})});
  const body = transcript(['First sentence.', 'Second sentence.']);
  await h.capture('A', body);
  await h.clock.advance(1500);
  assert.equal(h.requests.length, 6);
  assert.equal(h.caches().length, 0);
  assert.equal(h.targetText(), '');
  assert.match(h.ids.get('ytdsk-debug').textContent, /未完成/);
  const reloaded = createHarness({storage: [...h.storage]});
  await reloaded.capture('A', body);
  assert.equal(reloaded.requests.length, 2);
  assert.equal(reloaded.caches().length, 1);
});

for (const [name, content, reason] of [
  ['重复编号', '[1] 第一行。\n[1] 重复行。\n[2] 第二行。', 'stop'],
  ['无效编号', '[1] 第一行。\n[3] 第三行。', 'stop'],
  ['截断', '[1] 第一行。\n[2] 第二行。', 'length'],
  ['服务端中断', '[1] 第一行。\n[2] 第二行。', 'aborted'],
  ['资源不足', '[1] 第一行。\n[2] 第二行。', 'insufficient_system_resource'],
  ['内容过滤', '[1] 第一行。\n[2] 第二行。', 'content_filter'],
  ['空结果', '', 'stop'],
]) {
  test(`DeepSeek ${name}会有限重试且不写入成功缓存`, async () => {
    const h = createHarness({engine: 'deepseek', respond: request => answerDeepSeek(request, content, reason)});
    await h.capture('A', transcript(['First.', 'Second.']));
    await h.clock.advance(1500);
    assert.equal(h.requests.length, 3);
    assert.equal(h.caches().length, 0);
    assert.equal(h.targetText(), '');
  });
}

test('Google 部分失败时保留成功译文，但整个结果不能标记为完整缓存', async () => {
  const h = createHarness({respond(request) {
    const text = new URL(request.url).searchParams.get('q');
    if (text === 'Second.') request.onload({status: 403, responseText: '{}'});
    else request.onload({status: 200, responseText: JSON.stringify([[['第一句译文。']]])});
  }});
  await h.capture('A', transcript(['First.', 'Second.']));
  assert.equal(h.targetText(), '第一句译文。');
  assert.equal(h.caches().length, 0);
});

test('暂停在同一句时，译文完成后立即更新画面', async () => {
  const h = createHarness({engine: 'deepseek', respond: () => {}});
  await h.capture();
  assert.equal(h.sourceText(), 'Hello there.');
  assert.equal(h.targetText(), '');
  answerDeepSeek(h.requests[0], '[1] 你好。');
  await flush();
  assert.equal(h.video.currentTime, 1);
  assert.equal(h.targetText(), '你好。');
});

test('长静音两侧的字幕保持各自区间，静音中不显示未来台词', async () => {
  const h = createHarness();
  await h.capture('A', transcript(['Before the break', 'After the break.'], {
    starts: [0, 30000], durations: [2000, 2000],
  }));
  const cues = JSON.parse(h.caches()[0][1]).cues;
  assert.deepEqual(cues.map(cue => [cue.start, cue.end]), [[0, 2], [30, 32]]);
  await h.frame(15);
  assert.equal(h.sourceText(), '');
  assert.equal(h.nativeHidden(), false);
  await h.frame(31);
  assert.equal(h.sourceText(), 'After the break.');
});

test('非英语字幕沿用十秒上限，在加入下一段之前检查长度', async () => {
  const h = createHarness();
  await h.capture('A', transcript(['Primera parte', 'Segunda parte'], {starts: [0, 6000], durations: [6000, 6000]}), 'es');
  const cues = JSON.parse(h.caches()[0][1]).cues;
  assert.equal(cues.length, 2);
  assert.ok(cues.every(cue => cue.end - cue.start <= 10));
});

test('滚动追加字幕的原始结束时间不能被后续静音拉长', async () => {
  const h = createHarness();
  const body = JSON.stringify({events: [
    {tStartMs: 0, dDurationMs: 2000, segs: [{utf8: 'Before the break'}]},
    {tStartMs: 30000, dDurationMs: 2000, aAppend: 1, segs: [{utf8: 'After the break.'}]},
  ]});
  await h.capture('A', body);
  const cues = JSON.parse(h.caches()[0][1]).cues;
  assert.deepEqual(cues.map(cue => [cue.start, cue.end]), [[0, 2], [30, 32]]);
  await h.frame(15);
  assert.equal(h.sourceText(), '');
});

test('DeepSeek 两批之间切换视频，不会继续发送旧视频后续批次', async () => {
  const h = createHarness({engine: 'deepseek'});
  await h.capture('A', transcript(Array.from({length: 13}, (_, index) => `Sentence ${index + 1}.`)));
  assert.equal(h.requests.length, 1);
  await h.navigate('B');
  await h.capture('B', transcript(['Video B.']));
  await h.clock.advance(1000);
  assert.equal(h.requests.length, 2);
  assert.equal(h.sourceText(), 'Video B.');
  assert.equal(h.caches().length, 1);
  assert.equal(JSON.parse(h.caches()[0][1]).videoId, 'B');
});

test('改变目标语言时不会读取其他目标语言的缓存', async () => {
  const first = createHarness();
  await first.capture();
  const other = createHarness({storage: [...first.storage], target: 'ja'});
  await other.capture();
  assert.equal(other.requests.length, 1);
  assert.equal(new URL(other.requests[0].url).searchParams.get('tl'), 'ja');
  assert.equal(other.caches().length, 2);
});

test('同引擎复用完整缓存，切换引擎后生成新的译文', async () => {
  const google = createHarness();
  const body = transcript();
  await google.capture('A', body);
  const same = createHarness({storage: [...google.storage]});
  await same.capture('A', body);
  assert.equal(same.requests.length, 0);
  assert.equal(same.targetText(), '谷歌译文。');
  google.menus.find(menu => menu.label.startsWith('切换引擎')).callback();
  const deepseek = createHarness({storage: [...google.storage]});
  await deepseek.capture('A', body);
  assert.equal(deepseek.requests.length, 1);
  assert.equal(deepseek.targetText(), '深度求索译文1。');
  assert.equal(deepseek.caches().length, 2);
});

test('同一视频切换字幕轨道，会重新解析和翻译', async () => {
  const h = createHarness();
  await h.capture('A', transcript(['An English sentence.']), 'en');
  await h.capture('A', transcript(['Una frase en espanol.']), 'es');
  assert.equal(h.sourceText(), 'Una frase en espanol.');
  assert.equal(h.requests.length, 2);
  assert.equal(h.caches().length, 2);
});

test('轨道切换期间取消旧翻译，不接受旧轨道迟到的响应', async () => {
  const h = createHarness({engine: 'deepseek', respond: () => {}});
  await h.capture('A', transcript(['English.']), 'en');
  await h.capture('A', transcript(['Espanol.']), 'es');
  assert.equal(h.requests[0].aborted, true);
  answerDeepSeek(h.requests[1], '[1] 新字幕轨道。');
  answerDeepSeek(h.requests[0], '[1] 旧字幕轨道。');
  await flush();
  assert.equal(h.sourceText(), 'Espanol.');
  assert.equal(h.targetText(), '新字幕轨道。');
  assert.equal(h.caches().length, 1);
});

test('字幕请求乱序返回时，旧请求不能取代后发请求的轨道', async () => {
  const h = createHarness();
  const old = h.beginCapture('A', 'en');
  const current = h.beginCapture('A', 'es');
  await current.respond(transcript(['Espanol.']));
  await old.respond(transcript(['English.']));
  assert.equal(h.sourceText(), 'Espanol.');
  assert.equal(h.requests.length, 1);
});

for (const [source, target, text, translate] of [
  ['zh-TW', 'zh-CN', '這是一個測試。', false],
  ['zh-Hant', 'zh-CN', '這是一個測試。', false],
  ['zh-CN', 'zh-TW', '这是一个测试。', false],
  ['zh-Hans', 'zh-CN', '这是一个测试。', false],
  ['zh-Hant-HK', 'zh-TW', '這是一個測試。', false],
  ['zh', 'zh-CN', '这是中文。', false],
  ['yue-HK', 'zh-CN', '你好。', false],
  ['cmn', 'zh-CN', '你好。', false],
  ['zh', 'en', '这是中文。', true],
  ['en', 'en', 'An English sentence.', false],
]) {
  test(`语言比较 ${source} → ${target}：${translate ? '调用翻译' : '明确同语言时跳过'}`, async () => {
    const h = createHarness({target});
    await h.capture('A', transcript([text]), source);
    assert.equal(h.requests.length, translate ? 1 : 0);
    assert.equal(h.targetText(), translate ? '谷歌译文。' : '');
    if (!translate) assertNative(h);
  });
}

test('YouTube 已自动翻译的字幕以 tlang 作为正文语言', async () => {
  const h = createHarness({target: 'en'});
  await h.capture('A', transcript(['Already in English.']), 'es', {tlang: 'en'});
  assert.equal(h.requests.length, 0);
  assertNative(h);
});

test('同语言不同字幕类型不能混用缓存；完全相同的响应不会重复翻译', async () => {
  const h = createHarness();
  const body = transcript();
  await h.capture('A', body, 'en', {kind: 'asr'});
  await h.capture('A', body, 'en', {kind: 'asr'});
  assert.equal(h.requests.length, 1);
  await h.capture('A', body, 'en');
  assert.equal(h.requests.length, 2);
});

test('旧版缓存和损坏的成功缓存都不会阻止重新翻译', async () => {
  const h = createHarness({storage: [['yt-trans-A-zh-CN', JSON.stringify({v: 2, cues: []})]]});
  const body = transcript();
  await h.capture('A', body);
  const [key, value] = h.caches().find(([name]) => name.includes('-v3-'));
  const corrupted = JSON.parse(value);
  corrupted.cues[0].tgt = '';
  h.storage.set(key, JSON.stringify(corrupted));
  const reloaded = createHarness({storage: [...h.storage]});
  await reloaded.capture('A', body);
  assert.equal(reloaded.requests.length, 1);
  assert.equal(reloaded.targetText(), '谷歌译文。');
});

test('清除缓存会删除当前视频的所有变体并立即重试，不影响其他视频', async () => {
  const h = createHarness({storage: [
    ['yt-trans-A-zh-CN', 'old'], ['yt-trans-A-another-engine', 'old'], ['yt-trans-B-zh-CN', 'keep'],
  ]});
  await h.capture();
  await h.clearCache();
  assert.equal(h.storage.has('yt-trans-A-zh-CN'), false);
  assert.equal(h.storage.has('yt-trans-A-another-engine'), false);
  assert.equal(h.storage.get('yt-trans-B-zh-CN'), 'keep');
  assert.equal(h.requests.length, 2);
  assert.equal(h.caches().filter(([key]) => key.startsWith('yt-trans-A-')).length, 1);
});

test('离开视频页面会清理画面、恢复原生字幕并取消请求', async () => {
  const h = createHarness({engine: 'deepseek', respond: () => {}});
  await h.capture();
  assert.equal(h.nativeHidden(), true);
  await h.navigate(null);
  assert.equal(h.requests[0].aborted, true);
  assert.equal(h.nativeHidden(), false);
  assert.equal(h.sourceText(), '');
  answerDeepSeek(h.requests[0], '[1] 已经离开页面。');
  await flush();
  assert.equal(h.caches().length, 0);
});

test('等待字幕时连续导航不会积累三十秒超时监听', async () => {
  const h = createHarness();
  for (let i = 0; i < 25; i++) await h.navigate(`video-${i}`);
  assert.equal([...h.clock.timers.values()].filter(timer => timer.delay === 30000).length, 1);
  await h.navigate(null);
  assert.equal([...h.clock.timers.values()].filter(timer => timer.delay === 30000).length, 0);
});

test('无效字幕保留原生字幕，下一次有效响应可以恢复', async () => {
  const h = createHarness();
  await h.capture('A', '<invalid response without captions>');
  assert.equal(h.nativeHidden(), false);
  assert.equal(h.caches().length, 0);
  await h.capture();
  assert.equal(h.targetText(), '谷歌译文。');
});

test('DeepSeek 请求使用最新模型、非思考模式和有限超时', async () => {
  const h = createHarness({engine: 'deepseek'});
  await h.capture();
  const request = h.requests[0], payload = JSON.parse(request.data);
  assert.equal(request.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(payload.model, 'deepseek-flash');
  assert.deepEqual(payload.thinking, {type: 'disabled'});
  assert.equal(payload.stream, false);
  assert.equal(request.timeout, 45000);
  assert.equal(h.targetText(), '深度求索译文1。');
});

test('DeepSeek 临时失败后恢复可以正常完成并缓存', async () => {
  const h = createHarness({engine: 'deepseek', respond(request, index) {
    if (index === 0) request.onload({status: 503, responseText: '{}'});
    else answerDeepSeek(request, '[1] 重试成功。');
  }});
  await h.capture();
  await h.clock.advance(500);
  assert.equal(h.requests.length, 2);
  assert.equal(h.targetText(), '重试成功。');
  assert.equal(h.caches().length, 1);
});

test('API 鉴权失败不做无效重试，也不写缓存', async () => {
  const h = createHarness({engine: 'deepseek', respond: request => request.onload({status: 401, responseText: '{}'})});
  await h.capture();
  await h.clock.advance(2000);
  assert.equal(h.requests.length, 1);
  assert.equal(h.caches().length, 0);
});

test('没有回应的翻译请求会按超时和重试上限结束', async () => {
  const h = createHarness({engine: 'deepseek', respond: () => {}});
  await h.capture();
  await h.clock.advance(136500);
  assert.equal(h.requests.length, 3);
  assert.equal(h.caches().length, 0);
  assert.match(h.ids.get('ytdsk-debug').textContent, /未完成/);
});

test('XHR 拦截支持复用对象，不会重复处理旧 URL 的监听', async () => {
  const h = createHarness();
  const xhr = await h.xhrCapture('A', transcript(['English.']));
  await h.xhrCapture('A', transcript(['Espanol.']), 'es', xhr);
  assert.equal(h.sourceText(), 'Espanol.');
  assert.equal(h.requests.length, 2);
  assert.equal(xhr.listeners.get('load').size, 1);
});

test('视频元素稍后出现时可以继续处理已捕获字幕', async () => {
  const h = createHarness({noVideo: true});
  await h.capture();
  await h.addVideo();
  await h.clock.advance(250);
  assert.equal(h.targetText(), '谷歌译文。');
});

test('document-start 阶段捕获的字幕在 DOM 就绪后仍可读取', async () => {
  const h = createHarness({readyState: 'loading'});
  await h.capture();
  assert.equal(h.requests.length, 0);
  await h.ready();
  assert.equal(h.targetText(), '谷歌译文。');
});

function answerGPT(request, text, status = 'completed') {
  text = bindReply(request, text);
  request.onload({status: 200, responseText: JSON.stringify({status, output: [
    {type: 'message', role: 'assistant', content: [{type: 'output_text', text}]},
  ]})});
}

test('首次选择 GPT 可取消或保存独立密钥，切换后读取对应缓存', async () => {
  const original = createHarness({engine: 'deepseek'});
  await original.capture();
  const select = original.menus.find(menu => menu.label === '切换引擎 → GPT (OpenAI)').callback;
  select();
  assert.equal(original.storage.get('translate_engine'), 'deepseek');
  original.context.prompt = () => ' test-openai-key ';
  select();
  assert.equal(original.storage.get('translate_engine'), 'openai');
  assert.equal(original.storage.get('deepseek_api_key'), 'mock-test-key');
  const gpt = createHarness({storage: [...original.storage],
    respond: request => answerGPT(request, '[1] 你好。')});
  await gpt.capture();
  const [request] = gpt.requests;
  assert.equal(request.url, 'https://api.openai.com/v1/responses');
  assert.equal(request.headers.Authorization, 'Bearer test-openai-key');
  assert.equal(request.method, 'POST');
  const data = JSON.parse(request.data);
  assert.equal(data.model, 'gpt-6.3-astra');
  assert.equal(data.store, false);
  assert.match(data.instructions, /Simplified Chinese/);
  assert.match(data.input, /^\[\d{8}\] Hello there\./);
  assert.equal(gpt.targetText(), '你好。');
  assert.equal(gpt.caches().length, 2);
  const cached = createHarness({storage: [...gpt.storage]});
  await cached.capture();
  assert.equal(cached.requests.length, 0);
  assert.equal(cached.targetText(), '你好。');
  gpt.menus.find(menu => menu.label === '切换引擎 → Google').callback();
  const google = createHarness({storage: [...gpt.storage]});
  await google.capture();
  assert.equal(google.requests[0].headers?.Authorization, undefined);
});

test('未设置 OpenAI Key 时不发送请求，额度用完时只请求一次', async () => {
  const missing = createHarness({engine: 'openai'});
  await missing.capture();
  assert.equal(missing.requests.length, 0);
  assert.match(missing.logs.flat().join(' '), /未设置 GPT \(OpenAI\) API Key/);
  const h = createHarness({engine: 'openai', storage: [['openai_api_key', 'test-key']],
    respond: request => request.onload({status: 429, responseText: '{"error":{"code":"credit_balance_exhausted"}}'})});
  await h.capture();
  await h.clock.advance(2000);
  assert.equal(h.requests.length, 1);
  assert.equal(h.caches().length, 0);
  assert.match(h.logs.flat().join(' '), /credit_balance_exhausted/);
});

test('GPT 截断的响应不能写入缓存，重试成功后只补译漏行', async () => {
  const h = createHarness({engine: 'openai', storage: [['openai_api_key', 'test-key']],
    respond(request, index) {
      if (index === 0) answerGPT(request, '[1] 截断的译文。', 'incomplete');
      else answerGPT(request, index === 1 ? '[1] 第一句。' : '[1] 第二句。');
    }});
  await h.capture('A', transcript(['First sentence.', 'Second sentence.']));
  assert.equal(h.caches().length, 0);
  await h.clock.advance(1500);
  assert.equal(h.requests.length, 3);
  assert.match(JSON.parse(h.requests[2].data).input, /\[\d{8}\] Second sentence\.$/);
  assert.equal(h.caches().length, 1);
  assert.equal(h.targetText(), '第一句。');
});

test('GPT 重试时保留邻句消歧上下文，并按编号将乱序译文放回原时间轴', async () => {
  const source = [
    'The river rose overnight.',
    'We waited on the bank until the water went down.',
    'The bank declined our loan the next morning.',
  ];
  const h = createHarness({engine: 'openai', storage: [['openai_api_key', 'test-key']],
    respond(request, attempt) {
      answerGPT(request, attempt === 0 ? '[3] 第二天早晨，银行拒绝了我们的贷款申请。\n[1] 一夜之间河水涨了。'
        : '[1] 我们在河岸上等到水退。');
    }});
  await h.capture('A', transcript(source));
  await h.clock.advance(500);
  assert.equal(h.requests.length, 2);
  const retry = JSON.parse(h.requests[1].data);
  const [reference, passages] = retry.input.split('\n\nPassages to translate:\n');
  const number = Number(passages.match(/^\[(\d{8})\] /)[1]);
  assert.deepEqual(JSON.parse(reference.split('\n')[1]), [{number, before: source[0], after: source[2]}]);
  assert.equal(passages, '[' + number + '] ' + source[1]);
  for (const [i, word] of ['河水', '河岸', '银行'].entries()) {
    await h.frame(i * 6 + 0.5);
    assert.equal(h.sourceText(), source[i]);
    assert.ok(h.targetText().includes(word));
  }
});

for (const origin of ['https://www.youtube.com', 'https://m.youtube.com']) {
  test(`翻译时播放器没有引擎选择框，播放器内短暂显示进度，油猴菜单可以切换到 GPT（${origin}）`, async () => {
    const h = createHarness({origin, respond(request, index) {
      if (request.url === 'https://api.openai.com/v1/responses') answerGPT(request, '[1] 你好。\n[2] 再见。');
      else if (index === 0) request.onload({status: 200, responseText: JSON.stringify([[['你好。']]])});
    }});
    const engines = h.menus.filter(menu => menu.label.startsWith('切换引擎 →'));
    assert.deepEqual(engines.map(menu => menu.label), [
      '切换引擎 → DeepSeek', '切换引擎 → GPT (OpenAI)', '切换引擎 → Google',
    ]);
    await h.capture('A', transcript(['Hello.', 'Bye.']));
    assert.equal(h.ids.has('ytdsk-engine-picker'), false);
    const banner = h.ids.get('ytdsk-debug');
    assert.match(banner.textContent, /翻译中 1\/2/);
    const pending = h.requests[1];
    const selectGPT = engines.find(menu => menu.label === '切换引擎 → GPT (OpenAI)').callback;
    selectGPT();
    assert.equal(h.storage.get('translate_engine'), 'google');
    assert.equal(pending.aborted, false);
    h.context.prompt = () => 'mock-openai';
    selectGPT();
    await flush();
    assert.equal(pending.aborted, true);
    assert.equal(h.storage.get('translate_engine'), 'openai');
    assert.equal(JSON.parse(h.requests.at(-1).data).model, 'gpt-6.3-astra');
    assert.equal(h.targetText(), '你好。');
    assert.match(h.ids.get('ytdsk-debug').textContent, /翻译完成/);
    await h.clock.advance(1500);
    assert.equal(h.ids.has('ytdsk-debug'), false);
    assert.equal(h.ids.has('ytdsk-engine-picker'), false);
  });
}

function assertNative(h) {
  assert.equal(h.nativeHidden(), false);
  for (const id of ['ytdsk-overlay', 'ytdsk-debug', 'ytdsk-toggle', 'ytdsk-panel']) {
    assert.equal(h.ids.has(id), false, id);
  }
}

const styleKey = 'yt_bilingual_style_v1';

function setupAa(h) {
  const button = h.ids.get('ytdsk-toggle');
  // 播放器不在页面原点，按下点也不在按钮中心。去除按钮和边距后可移动 1000 × 500。
  h.player.getBoundingClientRect = () => ({left: 115, top: 71, width: 1053, height: 545});
  button.offsetWidth = 41;
  button.offsetHeight = 33;
  button.getBoundingClientRect = () => ({left: 1113, top: 85});
  const captures = [];
  button.setPointerCapture = id => captures.push(id);
  const send = (type, clientX, clientY, extra = {}) => button.dispatch(type,
    {pointerId: 1, isPrimary: true, button: 0, clientX, clientY, ...extra});
  const position = el => el.classList.contains('ytdsk-placed')
    ? [Number(el.style['--aa-x']), Number(el.style['--aa-y'])] : null;
  return {button, send, captures, position};
}

test('Aa 拖动保留按下点，松手只保存一次，换视频、全屏和重载后保持比例，可单独归位', async () => {
  const h = createHarness({storage: [[styleKey, JSON.stringify({target: 31, shade: 66})]]});
  await h.capture();
  const {button, send, position, captures} = setupAa(h);
  assert.equal(position(button), null);
  const writes = () => h.writes.filter(w => w.key === styleKey).length;
  send('pointerdown', 1122, 91);
  assert.deepEqual(captures, [1]);
  send('pointermove', 330, 333);
  assert.deepEqual(position(button), [0.2, 0.5]);
  send('pointermove', 380, 383);
  assert.equal(writes(), 0);
  send('pointerup', 380, 383);
  send('lostpointercapture');
  button.dispatch('click', {detail: 1});
  assert.equal(h.ids.has('ytdsk-panel'), false);
  assert.equal(writes(), 1);
  assert.deepEqual(JSON.parse(h.storage.get(styleKey)).button, {x: 0.25, y: 0.6});
  h.player.offsetWidth = 360;
  await h.lifecycle('resize');
  h.context.document.webkitFullscreenElement = h.player;
  await h.lifecycle('webkitfullscreenchange');
  assert.deepEqual(position(button), [0.25, 0.6]);
  assert.equal(writes(), 1);
  assert.equal(h.requests.length, 1);
  await h.navigate('B');
  await h.capture('B');
  assert.deepEqual(position(h.ids.get('ytdsk-toggle')), [0.25, 0.6]);
  const next = createHarness({storage: h.storage});
  await next.capture();
  const restored = next.ids.get('ytdsk-toggle');
  assert.deepEqual(position(restored), [0.25, 0.6]);
  restored.dispatch('click');
  assert.deepEqual(position(next.ids.get('ytdsk-panel')), [0.25, 0.6]);
  next.ids.get('ytdsk-restore-button').dispatch('click');
  assert.equal(position(restored), null);
  assert.equal(next.ids.has('ytdsk-panel'), false);
  const prefs = JSON.parse(next.storage.get(styleKey));
  assert.equal(prefs.button, undefined);
  assert.equal(prefs.target, 31);
  assert.equal(prefs.shade, 66);
  assert.equal(next.requests.length, 0);
});

test('Aa 边缘限制、触控取消、次要指针和轻微抖动不干扰单击或键盘', async () => {
  const h = createHarness({storage: [[styleKey, JSON.stringify({button: {x: 4, y: 'bad'}})]]});
  await h.capture();
  const {button, send, position, captures} = setupAa(h);
  assert.equal(position(button), null);
  send('pointerdown', 1122, 91, {button: 2});
  send('pointerdown', 1122, 91, {isPrimary: false});
  assert.deepEqual(captures, []);
  for (const cancel of ['lostpointercapture', 'pointercancel']) {
    send('pointerdown', 1122, 91, {pointerType: 'touch'});
    send('pointermove', -100, 900, {pointerType: 'touch'});
    assert.deepEqual(position(button), [0, 1]);
    send('pointermove', 2400, -10, {pointerId: 2});
    assert.deepEqual(position(button), [0, 1]);
    send(cancel);
    assert.equal(position(button), null);
    assert.equal(button.classList.contains('ytdsk-dragging'), false);
  }
  send('pointerdown', 1122, 91);
  send('pointermove', 1124, 92);
  send('pointerup', 1125, 93);
  button.dispatch('click', {detail: 1});
  assert.ok(h.ids.has('ytdsk-panel'));
  h.ids.get('ytdsk-panel').dispatch('keydown', {key: 'Escape'});
  assert.equal(h.writes.some(w => w.key === styleKey), false);
  send('pointerdown', 1122, 91);
  send('pointerup', 2400, -10);
  assert.deepEqual(position(button), [1, 0]);
  button.dispatch('click', {detail: 0});
  assert.ok(h.ids.has('ytdsk-panel'));
  h.ids.get('ytdsk-panel').children.at(-1).children[0].dispatch('click');
  assert.equal(position(button), null);
  assert.equal(h.ids.has('ytdsk-restore-button'), false);
});

test('切换视频中断拖动，卸载的 Aa 松手不会改变新播放器的位置', async () => {
  const h = createHarness();
  await h.capture();
  const {send, position} = setupAa(h);
  send('pointerdown', 1122, 91);
  send('pointermove', 330, 333);
  await h.navigate('B');
  await h.capture('B');
  send('pointerup', 380, 383);
  assert.equal(position(h.ids.get('ytdsk-toggle')), null);
  assert.equal(h.storage.has(styleKey), false);
});
test('没有视频、等待超时、字幕为空和页面跳转都不显示提示', async () => {
  const missing = createHarness({noVideo: true});
  await missing.clock.advance(21000);
  assertNative(missing);
  const h = createHarness();
  assertNative(h);
  await h.clock.advance(31000);
  assertNative(h);
  await h.capture('A', transcript([]));
  assertNative(h);
  assert.equal(h.requests.length, 0);
  await h.capture();
  assert.equal(h.ids.get('ytdsk-debug').parentElement, h.player);
  await h.navigate('B');
  assertNative(h);
  await h.navigate(null);
  assertNative(h);
});

test('简繁互译必须主动开启，仅转换明确标注的简繁字幕', async () => {
  const h = createHarness();
  await h.capture('A', transcript(['這是一個測試。']), 'zh-TW');
  assertNative(h);
  h.menus.find(item => item.label === '字幕样式').callback();
  const input = h.ids.get('ytdsk-convertChinese');
  input.checked = true;
  input.dispatch('change');
  await flush();
  assert.equal(h.requests.length, 1);
  assert.equal(h.targetText(), '谷歌译文。');
  await h.capture('A', transcript(['中文。']), 'zh');
  assertNative(h);
  assert.equal(h.requests.length, 1);
  const tw = createHarness({storage: h.storage, target: 'zh-TW'});
  await tw.capture('A', transcript(['这是一个测试。']), 'zh-CN');
  assert.equal(tw.requests.length, 1);
  tw.ids.get('ytdsk-toggle').dispatch('click');
  const toggle = tw.ids.get('ytdsk-convertChinese');
  toggle.checked = false;
  toggle.dispatch('change');
  await flush();
  assertNative(tw);
});

test('独立调整双语字号、位置及背景，预览和当前暂停画面即时更新，重载后沿用', async () => {
  const h = createHarness();
  await h.capture();
  const toggle = h.ids.get('ytdsk-toggle');
  assert.equal(toggle.parentElement, h.player);
  toggle.dispatch('click');
  const panel = h.ids.get('ytdsk-panel');
  assert.equal(panel.getAttribute('role'), 'dialog');
  const preview = panel.children.find(el => el.className === 'ytdsk-preview');
  const overlay = h.ids.get('ytdsk-overlay');
  assert.equal(overlay.style['--src-size'], '16px');
  for (const [key, n] of Object.entries({target: 31, source: 20, bottom: 22, shade: 63})) {
    const input = h.ids.get('ytdsk-' + key);
    input.value = String(n);
    input.dispatch('input');
    if (key === 'target') {
      assert.equal(overlay.style['--tgt-size'], '31px');
      assert.equal(overlay.style['--src-size'], '16px');
    }
    input.dispatch('change');
  }
  assert.equal(preview.style['--shade'], '0.63');
  assert.equal(overlay.style['--src-size'], '20px');
  assert.equal(overlay.style.bottom, '22%');
  assert.equal(h.sourceText(), 'Hello there.');
  assert.equal(h.requests.length, 1);
  panel.dispatch('keydown', {key: 'Escape'});
  assert.equal(h.ids.has('ytdsk-panel'), false);
  assert.equal(h.context.document.activeElement, h.player);
  toggle.dispatch('keydown', {key: 'f', stopPropagation: () => assert.fail('应将全屏快捷键交给播放器')});
  await h.clock.advance(2500);
  assert.equal(toggle.classList.contains('ytdsk-awake'), false);
  h.player.dispatch('pointermove');
  assert.equal(toggle.classList.contains('ytdsk-awake'), true);
  const reloaded = createHarness({storage: h.storage});
  await reloaded.capture();
  assert.equal(reloaded.requests.length, 0);
  assert.equal(reloaded.ids.has('ytdsk-debug'), false);
  const style = reloaded.ids.get('ytdsk-overlay').style;
  assert.equal(style['--tgt-size'], '31px');
  assert.equal(style['--src-size'], '20px');
  assert.equal(style['--shade'], '0.63');
  assert.equal(style.bottom, '22%');
  reloaded.context.document.dispatch('keydown', {altKey: true, shiftKey: true, code: 'KeyS', preventDefault() {}});
  const footer = reloaded.ids.get('ytdsk-panel').children.at(-1);
  footer.children[0].dispatch('click');
  assert.equal(style['--tgt-size'], '24px');
  assert.equal(style['--src-size'], '16px');
  assert.equal(reloaded.requests.length, 0);
});

test('损坏或超范围的字号设置会回退或限制到滑块范围内', async () => {
  const storage = [[styleKey, JSON.stringify({target: 1000, source: -5, bottom: 'invalid', shade: null})]];
  const h = createHarness({storage});
  await h.capture();
  const style = h.ids.get('ytdsk-overlay').style;
  assert.equal(style['--tgt-size'], '48px');
  assert.equal(style['--src-size'], '10px');
  assert.equal(style.bottom, '13%');
  assert.equal(style['--shade'], '0.48');
});

test('进度开关即时生效，关闭 CC 取消未完成的任务并清理界面，重新开启可继续', async () => {
  const h = createHarness({respond() {}});
  await h.capture();
  assert.match(h.ids.get('ytdsk-debug').textContent, /翻译中/);
  h.ids.get('ytdsk-toggle').dispatch('click');
  const toggle = h.ids.get('ytdsk-progress');
  toggle.checked = false;
  toggle.dispatch('change');
  assert.equal(h.ids.has('ytdsk-debug'), false);
  let cc = false;
  h.context.document.querySelector = () => ({getAttribute: () => String(cc)});
  await h.clock.advance(500);
  assert.equal(h.requests[0].aborted, true);
  assertNative(h);
  await h.capture();
  assert.equal(h.requests.length, 1);
  cc = true;
  await h.clock.advance(500);
  assert.equal(h.requests.length, 2);
  assert.equal(h.ids.has('ytdsk-debug'), false);
  h.requests[1].onload({status: 200, responseText: JSON.stringify([[['译文。']]])});
  await flush();
  assert.equal(h.targetText(), '译文。');
  assert.equal(h.ids.has('ytdsk-debug'), false);
});

test('GPT-6.3 Astra 不会复用旧模型的译文', async () => {
  const source = require('node:fs').readFileSync(require.resolve('../youtube-bilingual-subs.user.js'), 'utf8');
  const old = createHarness({source: source.replace('gpt-6.3-astra', 'gpt-6.2-astra'),
    engine: 'openai', storage: [['openai_api_key', 'mock-openai']], respond: r => answerGPT(r, '[1] 旧版。')});
  await old.capture();
  assert.equal(old.targetText(), '旧版。');
  const current = createHarness({storage: old.storage, respond: r => answerGPT(r, '[1] 新版。')});
  await current.capture();
  assert.equal(JSON.parse(current.requests[0].data).model, 'gpt-6.3-astra');
  assert.equal(current.targetText(), '新版。');
  assert.equal(current.caches().length, 2);
});

function attachSizing(h, width = 1920, height = 1080) {
  const observers = new Map();
  h.context.screen = {width, height};
  h.context.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(host) { observers.set(this, host); }
    disconnect() { observers.delete(this); }
  };
  const resize = (w, hgt, host = h.player) => {
    host.offsetWidth = w;
    host.offsetHeight = hgt;
    observers.forEach((target, observer) => {
      if (target === host) observer.callback([{target}]);
    });
  };
  const sizes = () => {
    const style = h.ids.get('ytdsk-overlay').style;
    return [style['--tgt-size'], style['--src-size']];
  };
  return {observers, resize, sizes};
}

test('字幕随画面缩放，影院黑边不影响字号，窗口和全屏切换不改变偏好或翻译任务', async () => {
  const saved = JSON.stringify({target: 36, source: 24, bottom: 8, shade: 47});
  const h = createHarness({storage: [[styleKey, saved]]});
  const {observers, resize, sizes} = attachSizing(h);
  await h.capture();
  const requests = h.requests.length, writes = h.writes.length;
  assert.deepEqual(sizes(), ['29px', '20px']);
  assert.equal(observers.size, 1);
  h.ids.get('ytdsk-toggle').dispatch('click');
  assert.equal(h.ids.get('ytdsk-autoScale').checked, true);
  const readout = h.ids.get('ytdsk-size-readout');
  assert.match(readout.textContent, /译文 29 px · 原文 20 px/);
  assert.equal(h.ids.get('ytdsk-target').value, 36);
  for (const key of ['f', 't']) {
    h.ids.get('ytdsk-panel').dispatch('keydown', {key, stopPropagation: () => assert.fail('应允许切换播放器模式')});
  }
  const preview = h.ids.get('ytdsk-panel').children.find(el => el.className === 'ytdsk-preview');
  for (let i = 0; i < 4; i++) {
    resize(1600, 810);
    assert.deepEqual(sizes(), ['31px', '21px']);
    assert.match(readout.textContent, /译文 31 px · 原文 21 px/);
    assert.equal(preview.style['--src-size'], 21 * 0.78 + 'px');
    resize(960, 540);
    assert.deepEqual(sizes(), ['25px', '17px']);
    h.context.document.fullscreenElement = h.player;
    await h.lifecycle('fullscreenchange');
    assert.deepEqual(sizes(), ['36px', '24px']);
    h.context.document.fullscreenElement = null;
    await h.lifecycle('fullscreenchange');
    assert.deepEqual(sizes(), ['25px', '17px']);
  }
  h.context.document.webkitFullscreenElement = h.video;
  await h.lifecycle('webkitfullscreenchange');
  assert.deepEqual(sizes(), ['36px', '24px']);
  h.context.document.webkitFullscreenElement = null;
  await h.lifecycle('webkitfullscreenchange');
  assert.deepEqual(sizes(), ['25px', '17px']);
  resize(240, 135);
  assert.deepEqual(sizes(), ['14px', '11px']);
  resize(2560, 1440);
  assert.deepEqual(sizes(), ['36px', '24px']);
  assert.equal(h.ids.get('ytdsk-overlay').style.bottom, '8%');
  assert.equal(h.ids.get('ytdsk-overlay').style['--shade'], '0.47');
  assert.equal(h.storage.get(styleKey), saved);
  assert.equal(h.requests.length, requests);
  assert.equal(h.writes.length, writes);
  assert.equal(h.targetText(), '谷歌译文。');
  await h.navigate(null);
  assert.equal(observers.size, 0);
  assertNative(h);
});

test('开关可在随播放器缩放与固定字号之间切换，拖动后保存全屏上限，重载后仍生效', async () => {
  const h = createHarness();
  const {resize, sizes} = attachSizing(h);
  resize(960, 540);
  await h.capture();
  h.ids.get('ytdsk-toggle').dispatch('click');
  const auto = h.ids.get('ytdsk-autoScale');
  const target = h.ids.get('ytdsk-target');
  const source = h.ids.get('ytdsk-source');
  assert.equal(target.getAttribute('aria-label'), '译文上限');
  for (const [input, n] of [[target, 40], [source, 28]]) {
    input.value = String(n);
    input.dispatch('input');
    input.dispatch('change');
  }
  assert.deepEqual(sizes(), ['28px', '20px']);
  assert.equal(JSON.parse(h.storage.get(styleKey)).target, 40);
  auto.checked = false;
  auto.dispatch('change');
  assert.deepEqual(sizes(), ['40px', '28px']);
  assert.equal(target.getAttribute('aria-label'), '译文字号');
  resize(500, 300);
  assert.deepEqual(sizes(), ['40px', '28px']);
  const next = createHarness({storage: h.storage});
  const nextSizing = attachSizing(next);
  await next.capture();
  assert.equal(next.requests.length, 0);
  assert.deepEqual(nextSizing.sizes(), ['40px', '28px']);
  next.ids.get('ytdsk-toggle').dispatch('click');
  const restored = next.ids.get('ytdsk-autoScale');
  assert.equal(restored.checked, false);
  restored.checked = true;
  restored.dispatch('change');
  assert.deepEqual(nextSizing.sizes(), ['33px', '23px']);
  assert.equal(next.requests.length, 0);
  assert.equal(JSON.parse(next.storage.get(styleKey)).source, 28);
});

test('无 ResizeObserver 时可响应窗口变化，纵向视频按实际比例计算，最小值不覆盖手动上限', async () => {
  const h = createHarness({storage: [[styleKey, JSON.stringify({target: 30, source: 20})]]});
  h.context.screen = {width: 1920, height: 1080};
  await h.capture();
  h.player.offsetWidth = 540;
  h.player.offsetHeight = 960;
  h.video.videoWidth = 1080;
  h.video.videoHeight = 1920;
  await h.lifecycle('loadedmetadata', {target: h.video});
  const style = h.ids.get('ytdsk-overlay').style;
  assert.equal(style['--tgt-size'], '28px');
  assert.equal(style['--src-size'], '19px');
  h.player.offsetHeight = 540;
  await h.lifecycle('resize');
  assert.equal(style['--tgt-size'], '21px');
  assert.equal(style['--src-size'], '14px');
  h.player.offsetHeight = 270;
  await h.lifecycle('yt-navigate-finish');
  assert.equal(style['--tgt-size'], '15px');
  assert.equal(style['--src-size'], '11px');
  h.player.classList.add('ytp-fullscreen');
  await h.lifecycle('resize');
  assert.equal(style['--tgt-size'], '30px');
  const tiny = createHarness({storage: [[styleKey, JSON.stringify({target: 12, source: 10})]]});
  const sizing = attachSizing(tiny);
  sizing.resize(250, 150);
  await tiny.capture();
  assert.deepEqual(sizing.sizes(), ['12px', '10px']);
});

const gptOptions = {engine: 'openai', storage: [['openai_api_key', 'mock-openai']]};
const gptIds = request => Array.from(JSON.parse(request.data).input.matchAll(/^\[(\d+)\] /gm), m => m[1]);
const longSource = 'An automated tool can finish this work faster and at a lower cost than a person working alone.';
const wrongAmount = '本季度收入达到了 40 万美元。';

test('GPT 拒绝其他批次中数量正确但原句编号不匹配的译文，重试时更换编号', async () => {
  let first;
  const h = createHarness({...gptOptions, respond(request, n) {
    const reply = gptIds(request).map((id, i) => '[' + id + '] 译文' + (n === 0 ? i + 1 : i + 13)).join('\n');
    if (!n) first = reply;
    answerGPT(request, n === 1 ? first : reply);
  }});
  await h.capture('A', transcript(Array.from({length: 24}, (_, i) => 'Sentence ' + (i + 1) + '.')));
  await h.clock.advance(200);
  await h.frame(73);
  assert.equal(h.targetText(), '');
  assert.equal(h.caches().length, 0);
  await h.clock.advance(500);
  assert.equal(h.requests.length, 3);
  assert.equal(new Set(h.requests.flatMap(gptIds)).size, 36);
  assert.equal(h.targetText(), '译文13');
  assert.equal(h.caches().length, 1);
});

test('编号正确但无端出现金额时，拒收整批且不提前显示相邻错译', async () => {
  const h = createHarness({...gptOptions, respond(request, n) {
    answerGPT(request, n === 0 ? '[1] ' + wrongAmount + '\n[2] 我们做媒体。' : '[2] 试试吧。\n[1] 自动化工具能更快完成这项工作，成本也比一个人做更低。');
  }});
  await h.capture('A', transcript([longSource, 'Try it.']));
  assert.equal(h.targetText(), '');
  await h.frame(7);
  assert.equal(h.targetText(), '');
  assert.equal(h.caches().length, 0);
  await h.clock.advance(500);
  assert.equal(h.targetText(), '试试吧。');
  assert.equal(h.requests.length, 2);
  assert.equal(h.caches().length, 1);
});

test('英文数字词和中文金额换算不会被误判', async () => {
  const h = createHarness({...gptOptions, respond: r => answerGPT(r, '[1] 本季度收入达到了 40 万美元。')});
  await h.capture('A', transcript(['Quarterly revenues reached four hundred thousand dollars.']));
  assert.equal(h.caches().length, 1);
  assert.equal(h.requests.length, 1);
});

test('连续异常短译文有限重试，失败时只保留原文', async () => {
  const h = createHarness({...gptOptions, respond: r => answerGPT(r, '[1] 公司。\n[2] 媒体。')});
  await h.capture('A', transcript([longSource, 'The speaker tells us why this tool is important today and how it can make our work easier.']));
  await h.clock.advance(4500);
  assert.equal(h.requests.length, 3);
  assert.equal(h.caches().length, 0);
  assert.equal(h.sourceText(), longSource);
  assert.equal(h.targetText(), '');
});

for (const complete of [true, false]) {
  test('错配的旧' + (complete ? '完整缓存' : '未完成进度') + '仅补译异常批次和原本缺失的行，再次打开不请求', async () => {
    const source = Array.from({length: 36}, (_, n) => n === 16 ? longSource : 'Sentence ' + (n + 1) + '.');
    const body = transcript(source);
    const h = createHarness({...gptOptions, respond: (r, n) => answerGPT(r, gptIds(r).map((id, i) =>
      '[' + id + '] 已验证译文' + (n * 12 + i)).join('\n'))});
    await h.capture('A', body);
    await h.clock.advance(600);
    const [key, value] = h.caches()[0];
    const data = JSON.parse(value);
    for (let i = 12; i < 24; i++) data.cues[i].tgt = i === 16 ? wrongAmount : '无关内容';
    data.complete = complete;
    if (!complete) data.cues[35].tgt = '';
    h.storage.delete(key);
    h.storage.set(complete ? key : key.replace('yt-trans-', 'yt-progress-'), JSON.stringify(data));
    const restored = createHarness({storage: h.storage, respond: r => answerGPT(r, gptIds(r).map(id =>
      '[' + id + '] 修正后的译文与原文逐句对应。').join('\n'))});
    await restored.capture('A', body);
    await restored.clock.advance(600);
    assert.deepEqual(restored.requests.map(r => gptIds(r).length), complete ? [12] : [12, 1]);
    await restored.frame(96);
    assert.equal(restored.sourceText(), longSource);
    assert.match(restored.targetText(), /修正/);
    await restored.frame(145);
    assert.equal(restored.targetText(), '已验证译文24');
    const reload = createHarness({storage: restored.storage});
    await reload.capture('A', body);
    assert.equal(reload.requests.length, 0);
    await reload.frame(96);
    assert.match(reload.targetText(), /修正/);
  });
}

test('重译本句只请求当前原文，返回前跳转不会让译文串到下一句', async () => {
  const h = createHarness({...gptOptions, respond(r, n) {
    if (n === 0) answerGPT(r, '[1] 第一句。\n[2] 第二句。');
  }});
  const body = transcript(['The first line.', 'The second line.']);
  await h.capture('A', body);
  h.ids.get('ytdsk-toggle').dispatch('click');
  const button = h.ids.get('ytdsk-retry-line');
  button.dispatch('click', {isTrusted: false});
  await flush();
  assert.equal(h.requests.length, 1);
  button.dispatch('click');
  await flush();
  assert.equal(h.requests.length, 2);
  assert.equal(gptIds(h.requests[1]).length, 1);
  assert.match(JSON.parse(h.requests[1].data).input, /The first line\.$/);
  await h.frame(7);
  answerGPT(h.requests[1], '[1] 修订第一句。');
  await flush();
  assert.equal(h.targetText(), '第二句。');
  await h.frame(1);
  assert.equal(h.targetText(), '修订第一句。');
  const reload = createHarness({storage: h.storage});
  await reload.capture('A', body);
  assert.equal(reload.targetText(), h.targetText());
  assert.equal(reload.requests.length, 0);
});

test('快进、回放、广告插播和静音后恢复，严格跟随视频时间', async () => {
  const h = createHarness({...gptOptions, respond: r => answerGPT(r, '[1] 开场。\n[2] 正文。\n[3] 结束。')});
  await h.capture('A', transcript(['Intro.', 'Main.', 'End.'], {starts: [0, 2200, 18000], durations: [2000, 2000, 2000]}));
  assert.equal(h.ids.get('ytdsk-overlay').getAttribute('translate'), 'no');
  await h.frame(2.1);
  assert.equal(h.sourceText(), 'Intro.');
  await h.frame(2.2);
  assert.equal(h.targetText(), '正文。');
  await h.frame(4.6);
  assert.equal(h.targetText(), '');
  h.video.seeking = true;
  await h.frame(18);
  assert.equal(h.targetText(), '');
  h.video.seeking = false;
  await h.frame(18.2);
  assert.equal(h.targetText(), '结束。');
  h.player.classList.add('ad-showing');
  await h.frame(1);
  assert.equal(h.nativeHidden(), false);
  assert.equal(h.targetText(), '');
  h.player.classList.remove('ad-showing');
  await h.frame(1.2);
  assert.equal(h.targetText(), '开场。');
  await h.frame(20);
  assert.equal(h.targetText(), '');
  assert.equal(h.requests.length, 1);
});

test('不同视频和不同轨道的相同原句也有独立编号，拒收其他视频的有效回复', async () => {
  const ids = [];
  const h = createHarness({...gptOptions, respond(r, attempt) {
    const id = gptIds(r)[0];
    ids.push(id);
    if (attempt === 1) answerGPT(r, '[' + ids[0] + '] 上一条视频的含义。');
    else answerGPT(r, '[' + id + '] 文本' + attempt);
  }});
  const body = transcript(['Let’s check this.']);
  await h.capture('A', body);
  await h.navigate('B');
  await h.capture('B', body);
  assert.equal(h.targetText(), '');
  await h.clock.advance(500);
  assert.equal(h.targetText(), '文本2');
  await h.capture('B', body, 'en', {kind: 'asr'});
  assert.equal(h.targetText(), '文本3');
  assert.equal(new Set(ids).size, 4);
  assert.equal(h.caches().length, 3);
});

test('主视频优先于较大的预览，快进和不同播放速度下中英文始终来自同一时间段', async () => {
  const h = createHarness({...gptOptions, respond(r, n) {
    const lines = gptIds(r).map((id, i) => '[' + id + '] 对应字幕' + (12 * n + i));
    answerGPT(r, lines.reverse().join('\n'));
  }});
  const closest = h.video.closest.bind(h.video);
  h.video.closest = selector => selector === '#movie_player' ? h.player : closest(selector);
  const preview = {currentTime: 0, offsetHeight: 2160, offsetWidth: 3840, closest: () => null};
  h.context.document.querySelectorAll = selector => selector === 'video' ? [preview, h.video] : [];
  const count = 48;
  const body = transcript(Array.from({length: count}, (_, i) => 'Sentence ' + i + '.'));
  await h.capture('A', body);
  await h.clock.advance(900);
  for (const rate of [0.5, 1, 1.5, 2]) {
    h.video.playbackRate = rate;
    for (let i = 0; i < count; i++) {
      const position = (i * 31) % count;
      await h.frame(position * 6 + rate);
      assert.equal(h.sourceText(), 'Sentence ' + position + '.');
      assert.equal(h.targetText(), '对应字幕' + position);
    }
  }
  assert.equal(h.requests.length, 4);
});

test('重译失败时保留原先的可用译文，旧视频的重译不会覆盖新视频', async () => {
  const h = createHarness({...gptOptions, respond(r, n) {
    if (n === 0) answerGPT(r, '[1] 原有译文。');
    if (n === 1) r.onload({status: 401, responseText: '{}'});
    if (n === 3) answerGPT(r, '[1] 新视频。');
  }});
  const retry = async () => {
    h.ids.get('ytdsk-toggle').dispatch('click');
    h.ids.get('ytdsk-retry-line').dispatch('click');
    await flush();
  };
  await h.capture();
  await retry();
  assert.equal(h.targetText(), '原有译文。');
  assert.equal(JSON.parse(h.caches()[0][1]).cues[0].tgt, '原有译文。');
  await retry();
  await h.navigate('B');
  await h.capture('B', transcript(['Next video.']));
  answerGPT(h.requests[2], '[1] 上一条视频的重译。');
  await flush();
  assert.equal(h.targetText(), '新视频。');
  assert.equal(JSON.parse(h.caches()[0][1]).cues[0].tgt, '原有译文。');
});
