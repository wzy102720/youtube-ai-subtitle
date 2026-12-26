const test = require('node:test');
const assert = require('node:assert/strict');
const {createHarness, transcript, answerDeepSeek, flush} = require('./helpers/userscript-harness.cjs');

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
  assert.match(data.input, /\[1\] Hello there\./);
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
  assert.match(JSON.parse(h.requests[2].data).input, /\[1\] Second sentence\.$/);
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
  assert.deepEqual(JSON.parse(reference.split('\n')[1]), [{number: 1, before: source[0], after: source[2]}]);
  assert.equal(passages, '[1] ' + source[1]);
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
