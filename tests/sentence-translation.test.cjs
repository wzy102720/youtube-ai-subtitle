const test = require('node:test');
const assert = require('node:assert/strict');
const {createHarness, transcript, answerDeepSeek, deepSeekInput, flush} = require('./helpers/userscript-harness.cjs');

const asr = {kind: 'asr'};
const input = deepSeekInput;
const savedCues = h => JSON.parse(h.caches().at(-1)[1]).cues;
function respondAll(request) {
  answerDeepSeek(request, input(request).split('\n').map((line, i) =>
    `[${i + 1}] ${line.replace(/^\[\d+\] /, '')}的译文`).join('\n'));
}

test('自动英语字幕跨事件的逗号、冒号和分号不会把一句话拆开翻译', async () => {
  const h = createHarness({engine: 'deepseek'});
  const parts = ['When you open the app,', 'you can do this:', 'search your notes;', 'then ask a question.'];
  await h.capture('A', transcript(parts, {starts: [0, 2000, 4000, 6000], durations: [2000, 2000, 2000, 2000]}), 'en', asr);
  assert.equal(input(h.requests[0]), `[1] ${parts.join(' ')}`);
  assert.deepEqual(savedCues(h).map(c => [c.start, c.end]), [[0, 8]]);
});

test('一句超过十秒的 ASR 仍完整翻译，句末之后另起一句', async () => {
  const h = createHarness({engine: 'deepseek'});
  const parts = ['This searchable collection of your notes', 'helps the model find the information', 'before it answers your question.', 'Now try it.'];
  await h.capture('A', transcript(parts, {starts: [0, 6000, 12000, 16000], durations: [6000, 6000, 4000, 2000]}), 'en-US', asr);
  assert.equal(input(h.requests[0]), `[1] ${parts.slice(0, 3).join(' ')}\n[2] Now try it.`);
  assert.deepEqual(savedCues(h).map(c => [c.start, c.end]), [[0, 16], [16, 18]]);
  await h.frame(13);
  assert.equal(h.sourceText(), parts.slice(0, 3).join(' '));
  await h.frame(17);
  assert.equal(h.sourceText(), 'Now try it.');
});

test('词级 ASR 保留句子边界时间，缩写、小数和引号不会误断句', async () => {
  const h = createHarness({engine: 'deepseek'});
  const words = ['Dr.', 'Smith', 'uses', '3.14', 'in', 'the', 'U.S.', 'lab,', 'and', 'says', '“it', 'works.”', 'Next', 'test.'];
  const body = JSON.stringify({events: [{tStartMs: 0, dDurationMs: 7000,
    segs: words.map((text, i) => ({utf8: (i ? ' ' : '') + text, tOffsetMs: i * 500}))}]});
  await h.capture('A', body, 'en', asr);
  assert.equal(input(h.requests[0]), '[1] Dr. Smith uses 3.14 in the U.S. lab, and says “it works.”\n[2] Next test.');
  assert.deepEqual(savedCues(h).map(c => [c.start, c.end]), [[0, 6], [6, 7]]);
});

test('同一 ASR 事件中的多个完整句子仍分别显示', async () => {
  const h = createHarness({engine: 'deepseek'});
  await h.capture('A', transcript(['Open it. Can you see it? Yes!']), 'en', asr);
  assert.equal(input(h.requests[0]), '[1] Open it.\n[2] Can you see it?\n[3] Yes!');
  const cues = savedCues(h);
  assert.equal(cues[0].start, 0);
  assert.equal(cues.at(-1).end, 5);
  assert.ok(cues.every((c, i) => !i || c.start >= cues[i - 1].end));
});

test('ASR 显示时段重叠时仍保持原文词序，不交错两个事件的单词', async () => {
  const h = createHarness({engine: 'deepseek'});
  await h.capture('A', transcript(['The quick brown', 'fox jumps over the lazy dog.'], {starts: [0, 3000], durations: [6000, 6000]}), 'en', asr);
  assert.equal(input(h.requests[0]), '[1] The quick brown fox jumps over the lazy dog.');
});

test('ASR 滚动追加与重发不重复翻译半句', async () => {
  const h = createHarness({engine: 'deepseek'});
  const body = JSON.stringify({events: [
    {tStartMs: 0, dDurationMs: 2000, segs: [{utf8: 'When it starts,'}]},
    {tStartMs: 2000, dDurationMs: 4000, aAppend: 1, segs: [{utf8: 'wait for the answer.'}]},
    {tStartMs: 3000, dDurationMs: 3000, segs: [{utf8: 'wait for the answer.'}]},
  ]});
  await h.capture('A', body, 'en', asr);
  assert.equal(input(h.requests[0]), '[1] When it starts, wait for the answer.');
  assert.deepEqual(savedCues(h).map(c => [c.start, c.end]), [[0, 6]]);
});

test('英文人工字幕同样按句合并，Google 收到完整句子', async () => {
  const h = createHarness();
  await h.capture('A', transcript(['If you have a question,', 'ask the assistant.']), 'en');
  assert.equal(h.requests.length, 1);
  assert.equal(new URL(h.requests[0].url).searchParams.get('q'), 'If you have a question, ask the assistant.');
});

test('完整句子不会被 DeepSeek 的十二条批次边界拆开', async () => {
  const h = createHarness({engine: 'deepseek'});
  const parts = [...Array.from({length: 11}, (_, i) => `Sentence ${i + 1}.`), 'If the model searches first,', 'it can answer correctly.', 'Last sentence.'];
  const starts = parts.map((_, i) => i * 2000);
  await h.capture('A', transcript(parts, {starts, durations: parts.map(() => 2000)}), 'en', asr);
  assert.match(input(h.requests[0]), /\[12\] If the model searches first, it can answer correctly\.$/);
  await h.clock.advance(200);
  assert.equal(input(h.requests[1]), '[1] Last sentence.');
});

test('没有标点的长语流有长度上限，拆分处提供相邻原文上下文', async () => {
  const h = createHarness({engine: 'deepseek', respond: respondAll});
  const words = Array.from({length: 100}, (_, i) => `word${i}`);
  const body = JSON.stringify({events: [{tStartMs: 0, dDurationMs: 50000,
    segs: words.map((text, i) => ({utf8: (i ? ' ' : '') + text, tOffsetMs: i * 500}))}]});
  await h.capture('A', body, 'en', asr);
  const cues = savedCues(h);
  assert.ok(cues.length > 1);
  assert.equal(cues.map(c => c.src).join(' '), words.join(' '));
  assert.ok(cues.every(c => c.end - c.start <= 20 && c.src.length <= 280));
  const payload = JSON.parse(h.requests[0].data);
  assert.match(payload.messages[0].content, /context/i);
  assert.equal(payload.messages.length, 2);
  assert.ok(payload.messages[1].content.includes(cues[1].src));
});

test('长句被迫拆分时优先使用分句边界', async () => {
  const h = createHarness({engine: 'deepseek'});
  const parts = ['we first collect the sources,', 'then we search the relevant notes,', 'because the answer depends on those notes'];
  await h.capture('A', transcript(parts, {starts: [0, 7000, 14000], durations: [7000, 7000, 9000]}), 'en', asr);
  const cues = savedCues(h);
  assert.equal(cues[0].src, parts.slice(0, 2).join(' '));
  assert.equal(cues[1].src, parts[2]);
  assert.deepEqual(cues.map(c => [c.start, c.end]), [[0, 14], [14, 23]]);
});

test('跨长静音不合并，静音中不显示后一句', async () => {
  const h = createHarness({engine: 'deepseek'});
  await h.capture('A', transcript(['When you open it,', 'another scene begins.'], {starts: [0, 30000], durations: [2000, 2000]}), 'en', asr);
  assert.equal(input(h.requests[0]), '[1] When you open it,\n[2] another scene begins.');
  await h.frame(15);
  assert.equal(h.sourceText(), '');
  assert.equal(h.targetText(), '');
});

test('漏行重试仍携带已经成功的相邻句子，仅翻译缺失行', async () => {
  const h = createHarness({engine: 'deepseek', respond(request, i) {
    if (!i) answerDeepSeek(request, '[1] 第一句译文。');
    else answerDeepSeek(request, '[1] 第二句译文。');
  }});
  await h.capture('A', transcript(['First sentence.', 'It follows that sentence.']), 'en', asr);
  await h.clock.advance(500);
  assert.equal(input(h.requests[1]), '[1] It follows that sentence.');
  assert.ok(JSON.parse(h.requests[1].data).messages[1].content.includes('First sentence.'));
  assert.deepEqual(savedCues(h).map(c => c.tgt), ['第一句译文。', '第二句译文。']);
});

test('手机后台恢复后仍按合并后的完整句子续译', async () => {
  const h = createHarness({origin: 'https://m.youtube.com', engine: 'deepseek', respond: () => {}});
  await h.capture('A', transcript(['When it returns,', 'translation should continue.']), 'en', asr);
  await h.setHidden(true);
  assert.equal(h.requests[0].aborted, true);
  await h.setHidden(false);
  assert.equal(input(h.requests[1]), '[1] When it returns, translation should continue.');
  respondAll(h.requests[1]); await flush();
  assert.equal(savedCues(h).length, 1);
});

// 构造 0.11.2 已存的缓存：正文身份保持不变，分句算法升级后不能复用被拆散的半句。
function legacyStorage(h, legacyCues, complete) {
  const current = JSON.parse((h.caches()[0] || h.progress()[0])[1]);
  const identity = current.identity.slice(0, 4);
  const prefix = complete ? 'yt-trans' : 'yt-progress';
  const key = `${prefix}-A-v3-${encodeURIComponent(JSON.stringify(identity))}`;
  return [[key, JSON.stringify({...current, v: 3, identity, complete, cues: legacyCues})]];
}

for (const complete of [true, false]) {
  test(`升级时旧${complete ? '完整缓存' : '未完成进度'}中的半句重新合并翻译，保留未变的完整句`, async () => {
    const body = transcript(['When you open it,', 'you see your notes.', 'This sentence is unchanged.'], {starts: [0, 2000, 4000], durations: [2000, 2000, 2000]});
    const initial = createHarness({engine: 'deepseek'});
    await initial.capture('A', body, 'en', asr);
    const legacy = [
      {start: 0, end: 2, src: 'When you open it,', tgt: '旧半句一'},
      {start: 2, end: 4, src: 'you see your notes.', tgt: complete ? '旧半句二' : ''},
      {start: 4, end: 6, src: 'This sentence is unchanged.', tgt: '保留的完整译文'},
    ];
    const updated = createHarness({engine: 'deepseek', storage: legacyStorage(initial, legacy, complete)});
    await updated.capture('A', body, 'en', asr);
    assert.equal(updated.requests.length, 1);
    assert.equal(input(updated.requests[0]), '[1] When you open it, you see your notes.');
    const migrated = savedCues(updated);
    assert.equal(migrated.length, 2);
    assert.equal(migrated[1].tgt, '保留的完整译文');
    const reloaded = createHarness({engine: 'deepseek', storage: [...updated.storage]});
    await reloaded.capture('A', body, 'en', asr);
    assert.equal(reloaded.requests.length, 0);
  });
}

test('新分句进度重载后仅翻译剩余句子', async () => {
  const body = transcript(['If it is ready,', 'open it.', 'Then continue.'], {starts: [0, 2000, 4000], durations: [2000, 2000, 2000]});
  const h = createHarness({engine: 'deepseek', respond: request => answerDeepSeek(request, '[1] 第一句完整译文。')});
  await h.capture('A', body, 'en', asr);
  const reloaded = createHarness({engine: 'deepseek', storage: [...h.storage]});
  await reloaded.capture('A', body, 'en', asr);
  assert.equal(input(reloaded.requests[0]), '[1] Then continue.');
  assert.equal(savedCues(reloaded)[0].tgt, '第一句完整译文。');
});

test('旧版完整句子的缓存迁移不发起额外翻译请求', async () => {
  const body = transcript(['First sentence.', 'Second sentence.']);
  const h = createHarness({engine: 'deepseek'});
  await h.capture('A', body, 'en', asr);
  const previous = savedCues(h);
  const updated = createHarness({engine: 'deepseek', storage: legacyStorage(h, previous, true)});
  await updated.capture('A', body, 'en', asr);
  assert.equal(updated.requests.length, 0);
  assert.deepEqual(savedCues(updated), previous);
});

for (const srv3 of [true, false]) {
  test(`${srv3 ? 'SRV3' : '旧格式'} XML 英语字幕使用相同的整句规则`, async () => {
    const h = createHarness({engine: 'deepseek'});
    const tag = srv3 ? 'p' : 'text';
    const attrs = srv3 ? [{t: '0', d: '2000'}, {t: '2000', d: '2000'}]
      : [{start: '0', dur: '2'}, {start: '2', dur: '2'}];
    const parts = ['If it is ready,', 'you can open it.'];
    const body = `<transcript>${parts.map((text, i) => `<${tag} ${Object.entries(attrs[i]).map(([k, v]) => `${k}="${v}"`).join(' ')}>${text}</${tag}>`).join('')}</transcript>`;
    // DOMParser 由浏览器提供；这里提供固定 XML 的 DOM，验证实际脚本如何使用其文本和时间。
    h.context.DOMParser = class {
      parseFromString(xml, type) {
        assert.equal(xml, body); assert.equal(type, 'text/xml');
        return {querySelectorAll: selector => selector === tag ? parts.map((text, i) => ({
          textContent: text, getAttribute: name => attrs[i][name] ?? null,
        })) : []};
      }
    };
    await h.capture('A', body, 'en', {...asr, fmt: srv3 ? 'srv3' : 'srv1'});
    assert.equal(input(h.requests[0]), '[1] If it is ready, you can open it.');
    assert.deepEqual(savedCues(h).map(c => [c.start, c.end]), [[0, 4]]);
  });
}

test('JSON3 缺少时间的标点紧跟前词，单词偏移和长静音不丢失', async () => {
  const h = createHarness({engine: 'deepseek'});
  const body = JSON.stringify({events: [
    {tStartMs: 1000, dDurationMs: 8000, segs: [
      {utf8: 'Don', tOffsetMs: 300}, {utf8: '’t'}, {utf8: ' stop', tOffsetMs: 800},
      {utf8: '.'}, {utf8: ' Now', tOffsetMs: 5000}, {utf8: ' go!', tOffsetMs: 5600}]},
    {tStartMs: 10000, dDurationMs: 2500, segs: [{utf8: 'Again!', tOffsetMs: 400}]},
  ]});
  await h.capture('A', body, 'en', asr);
  assert.deepEqual(savedCues(h).map(c => [c.start, c.src]), [[1.3, 'Don’t stop.'], [6, 'Now go!'], [10.4, 'Again!']]);
  await h.frame(4.5);
  assert.equal(h.sourceText(), '');
  await h.frame(6.1);
  assert.equal(h.sourceText(), 'Now go!');
});

test('无句号的对话换人保留分界，不再显示换人符号或音乐提示', async () => {
  const h = createHarness({engine: 'deepseek'});
  const body = transcript(['Is this ready', '>> Almost', '[Music]', 'We are back.'],
    {starts: [0, 2000, 4000, 6000], durations: [2000, 2000, 2000, 2000]});
  await h.capture('A', body, 'en', asr);
  assert.deepEqual(savedCues(h).map(c => c.src), ['Is this ready', 'Almost', 'We are back.']);
});

test('词级长句按分句就近切开，逐词时间不提前，也不重复或丢词', async () => {
  const h = createHarness({engine: 'deepseek', respond: respondAll});
  const words = 'We can build the first part in this room, then we can take the whole project over to the studio to finish it.'.split(' ');
  const body = JSON.stringify({events: [{tStartMs: 2000, dDurationMs: words.length * 700,
    segs: words.map((text, i) => ({utf8: ' ' + text, tOffsetMs: i * 700}))}]});
  await h.capture('A', body, 'en', asr);
  const cues = savedCues(h);
  assert.equal(cues.map(c => c.src).join(' '), words.join(' '));
  assert.ok(cues.every(c => c.end - c.start <= 12));
  assert.equal(cues[1].start, 8.3);
  await h.frame(8.29);
  assert.match(h.sourceText(), /room,$/);
  await h.frame(8.31);
  assert.match(h.sourceText(), /^then /);
});

test('SRV3 时间优先使用词级偏移，旧式 XML 缺少时长时不会停留两千秒', async () => {
  for (const timed of [true, false]) {
    const h = createHarness({engine: 'deepseek'});
    const seq = ['Hi.', ' Great!'];
    const event = {textContent: seq.join(''), getAttribute: key => (timed ? {t:'2000', d:'6500'} : {start:'2'})[key] ?? null,
      querySelectorAll: () => seq.map((textContent, i) => ({textContent, getAttribute: () => String(i * 1500)}))};
    h.context.DOMParser = class {
      parseFromString() { return {querySelectorAll: q => q === (timed ? 'p' : 'text') ? [event] : []}; }
    };
    await h.capture('A', '<transcript></transcript>', 'en', {fmt: timed ? 'srv3' : 'srv1'});
    const cues = savedCues(h);
    assert.equal(cues[0].start, 2);
    assert.equal(cues[1].end, timed ? 8.5 : 4);
    if (timed) assert.equal(cues[1].start, 3.5);
  }
});

test('音乐、笑声和掌声打断同一句时只翻译完整台词，句末仍独立断句', async () => {
  const h = createHarness({engine: 'deepseek', respond: respondAll});
  const parts = ['When you', '[music]', 'open [Laughter] the app,', '(applause)', 'you see this.', '【背景音乐】', 'Next example!'];
  await h.capture('A', transcript(parts, {starts: [0, 1000, 3000, 4000, 4400, 6000, 6200],
    durations: [1000, 2000, 1000, 400, 1600, 200, 800]}), 'en', asr);
  assert.equal(input(h.requests[0]), '[1] When you open the app, you see this.\n[2] Next example!');
  assert.deepEqual(savedCues(h).map(c => [c.start, c.end]), [[0, 6], [6.2, 7]]);
  await h.frame(2);
  assert.equal(h.sourceText(), 'When you open the app, you see this.');
  await h.frame(6.1);
  assert.equal(h.sourceText(), '');
  assert.equal(h.targetText(), '');
  assert.equal(h.nativeHidden(), true);
  await h.frame(6.2);
  assert.equal(h.sourceText(), 'Next example!');
  await h.frame(7);
  assert.equal(h.nativeHidden(), false);
});

test('保留自然说出的 music、括号补充、代码下标和音符里的歌词，去掉描述性的音效', async () => {
  const h = createHarness({engine: 'deepseek'});
  const parts = ['[Narrator] I love music (I love music) and laughter.', '♪ Keep the words. ♫',
    'Read items[0] and (AI).', 'Wait[door slams], is that [crowd cheering] you?', 'Hello [inaudible] there!'];
  await h.capture('A', transcript(parts), 'en', asr);
  assert.deepEqual(savedCues(h).map(c => c.src), ['I love music (I love music) and laughter.', 'Keep the words.',
    'Read items[0] and (AI).', 'Wait, is that you?', 'Hello there!']);
});

test('提示独占整个轨道时不发请求、不显示进度，离开或切轨后恢复', async () => {
  const h = createHarness({engine: 'deepseek'});
  const parts = ['[Music]', '♪ ♫', '[Applause]', '(laughter)', '[audience cheering]', '（叹气）', '【音效】',
    '[Silence]', '[sighs]', '[door opens]', '[clears throat]', '[bell ringing]', '[coughs]', '[breathing]'];
  await h.capture('A', transcript(parts), 'en', asr);
  assert.equal(h.requests.length, 0);
  assert.equal(h.caches().length, 0);
  assert.equal(h.ids.has('ytdsk-debug'), false);
  assert.equal(h.ids.has('ytdsk-toggle'), false);
  await h.frame(19);
  assert.equal(h.nativeHidden(), true);
  h.player.classList.add('ad-showing');
  await h.frame(19);
  assert.equal(h.nativeHidden(), false);
  h.player.classList.remove('ad-showing');
  await h.frame(1);
  assert.equal(h.nativeHidden(), true);
  await h.frame(5.5);
  assert.equal(h.nativeHidden(), false);
  await h.capture('A', transcript(['继续保留中文原生字幕。']), 'zh-Hans');
  assert.equal(h.nativeHidden(), false);
  assert.equal(h.requests.length, 0);
});

test('不跨长间奏合句，不吞换人后的台词，回退与快进不会让原生提示重现', async () => {
  const h = createHarness({engine: 'deepseek'});
  await h.capture('A', transcript(['[Host] Can you', '[Man]', 'almost', '[applause]', 'finish it',
    '[instrumental music]', 'next scene.', '[Music]'], {
    starts: [0, 1000, 1100, 1600, 1900, 3000, 12000, 13000],
    durations: [1000, 100, 500, 300, 1100, 9000, 1000, 3000],
  }), 'en', asr);
  assert.deepEqual(savedCues(h).map(c => [c.src, c.start, c.end]),
    [['Can you', 0, 1], ['almost finish it', 1.1, 3], ['next scene.', 12, 13]]);
  for (const t of [8, 14, 4, 1.05]) {
    await h.frame(t);
    assert.equal(h.targetText(), '');
    assert.equal(h.sourceText(), '');
    assert.equal(h.nativeHidden(), true);
  }
  await h.frame(12);
  assert.equal(h.sourceText(), 'next scene.');
  await h.navigate(null);
  assert.equal(h.nativeHidden(), false);
});

test('词级标签横跨多段并带标点，句号保留在原句，起止时间仍按词计算', async () => {
  const h = createHarness({engine: 'deepseek'});
  const parts = ['[music]', ' Start', ' [background', ' music]', ' here', ' [laughs]', '.', ' Next!'];
  const body = JSON.stringify({events: [{tStartMs: 1000, dDurationMs: 4000,
    segs: parts.map((utf8, i) => ({utf8, tOffsetMs: i * 500}))}]});
  await h.capture('A', body, 'en', asr);
  assert.deepEqual(savedCues(h).map(c => [c.src, c.start, c.end]), [['Start here.', 1.5, 3.5], ['Next!', 4.5, 5]]);
  await h.frame(1.1);
  assert.equal(h.nativeHidden(), true);
  assert.equal(h.sourceText(), '');
});

test('XML 和 SRV3 清除提示，保留正常语言和说话者分界', async () => {
  for (const timed of [true, false]) {
    const h = createHarness({engine: 'deepseek'});
    const seq = ['Try', ' [applause]', ' this.', ' [Speaker 2] Okay.'];
    const event = {textContent: seq.join(''), getAttribute: key => (timed ? {t:'0', d:'4000'} : {start:'0', dur:'4'})[key] ?? null,
      querySelectorAll: () => seq.map((textContent, i) => ({textContent, getAttribute: () => String(i * 1000)}))};
    h.context.DOMParser = class {
      parseFromString() { return {querySelectorAll: q => q === (timed ? 'p' : 'text') ? [event] : []}; }
    };
    await h.capture('A', '<transcript></transcript>', 'en', {fmt: timed ? 'srv3' : 'srv1'});
    assert.deepEqual(savedCues(h).map(c => c.src), ['Try this.', 'Okay.']);
  }
});

for (const complete of [true, false]) {
  test('去掉音效后复用旧' + (complete ? '完整缓存' : '未完成进度') + '的正常译文，只补译被切开的句子', async () => {
    const body = transcript(['Stay.', 'You can', '[music]', 'do it.', 'Try again.'],
      {starts:[0,1000,2000,2500,3000],durations:[1000,1000,500,500,1000]});
    const seed = createHarness({engine:'deepseek'});
    await seed.capture('A', body);
    const [key, value] = seed.caches()[0];
    const data = JSON.parse(value);
    data.complete = complete;
    data.cues = [
      {start:0,end:1,src:'Stay.',tgt:'留下。[音乐]'},
      {start:1,end:2,src:'You can',tgt:'你能'},
      {start:2,end:2.5,src:'[music]',tgt:'[音乐]'},
      {start:2.5,end:3,src:'do it.',tgt:complete ? '做到。' : ''},
      {start:3,end:4,src:'Try again.',tgt:'再试。'},
    ];
    const storage = [[complete ? key : key.replace('yt-trans-', 'yt-progress-'), JSON.stringify(data)]];
    const h = createHarness({engine:'deepseek', storage, respond: r => answerDeepSeek(r, '[1] 你能【掌声】做到。')});
    await h.capture('A', body);
    assert.equal(input(h.requests[0]), '[1] You can do it.');
    assert.doesNotMatch(h.requests[0].data, /\[music\]/i);
    assert.deepEqual(savedCues(h).map(c => c.tgt), ['留下。', '你能做到。', '再试。']);
    const reload = createHarness({storage:h.storage});
    await reload.capture('A', body);
    assert.equal(reload.requests.length, 0);
  });
}

test('只有音效行被移除，前后完整句可直接复用，不多发请求和进度提示', async () => {
  const body = transcript(['Before.', '[Music]', 'After.']);
  const seed = createHarness({engine:'deepseek'});
  await seed.capture('A', body);
  const [key, value] = seed.caches()[0];
  const data = JSON.parse(value);
  data.cues.splice(1, 0, {start:6, end:11, src:'[Music]', tgt:'[音乐]'});
  const h = createHarness({engine:'deepseek', storage:[[key,JSON.stringify(data)]]});
  await h.capture('A', body);
  assert.equal(h.requests.length, 0);
  assert.equal(h.ids.has('ytdsk-debug'), false);
  assert.deepEqual(savedCues(h).map(c => c.src), ['Before.', 'After.']);
});

test('非英语轨道与 Google 翻译也不会发送提示，实际说出的内容保留', async () => {
  const h = createHarness();
  await h.capture('A', transcript(['[Música]', 'Habla [risas] claro.', '[Aplausos]']), 'es');
  assert.equal(h.requests.length, 1);
  assert.equal(new URL(h.requests[0].url).searchParams.get('q'), 'Habla claro.');
});

test('英文角色前缀、环境音、消音符号和单词说明分别处理', async () => {
  const h = createHarness({engine:'deepseek'});
  const parts = ['Speaker 1: Look here', '[dog barking]', '[glass shatters]', 'NARRATOR: It is about (music theory).',
    '[__]', '[whirring]', '[humming]', 'Music is a word.', '[旁白] Go!'];
  await h.capture('A', transcript(parts), 'en', asr);
  assert.equal(input(h.requests[0]), '[1] Look here\n[2] It is about (music theory).\n[3] Music is a word.\n[4] Go!');
});

test('词级长音乐提示的原生字幕整个区间都隐藏，不能被当作一个短词截断', async () => {
  const h = createHarness({engine:'deepseek'});
  const body = JSON.stringify({events:[{tStartMs:0, dDurationMs:11000,
    segs:[{utf8:'Now.'}, {utf8:' [music]',tOffsetMs:1000}, {utf8:' Next.',tOffsetMs:9500}]}]});
  await h.capture('A',body,'en',asr);
  assert.deepEqual(savedCues(h).map(c=>[c.start, c.end, c.src]), [[0,1,'Now.'],[9.5,11,'Next.']]);
  await h.frame(7);
  assert.equal(h.sourceText(),'');
  assert.equal(h.nativeHidden(),true);
});
