import assert from 'node:assert';
import { createPrefetcher, buildParagraphList, cleanParagraph } from '../index.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- 清洗与分段：选项/变量靠现有设置与正则排除 ---
const settings = {
    narrate_by_paragraphs: true,
    skip_codeblocks: true,
    skip_tags: false,
    pass_asterisks: false,
    apply_regex: true,
    regex_pattern: '/<selection>[\\s\\S]*?<\\/selection>|<UpdateVariable>[\\s\\S]*?<\\/UpdateVariable>/g',
};
const mes = [
    '第一段正文。',
    '',
    '第二段 *动作* 对话。',
    '<selection>1. 选项一 2. 选项二</selection>',
    '第三段正文。',
    '<UpdateVariable>变量更新内容</UpdateVariable>',
    '第四段正文。',
].join('\n');
const paragraphs = buildParagraphList(mes, settings);
assert.deepEqual(paragraphs, ['第一段正文。', '第二段 动作 对话。', '第三段正文。', '第四段正文。']);
assert.equal(cleanParagraph('  a   b  ', {}), 'a b');
console.log('清洗/分段 OK:', paragraphs);

// --- 模拟默认 TTS 串行队列：合成一段(300ms) -> 播放(100ms) -> 下一段 ---
const synthStarted = [];
let synthCount = 0;
async function mockFetch(url, init) {
    const body = JSON.parse(init.body);
    synthStarted.push({ input: body.input, at: Date.now() });
    synthCount++;
    await sleep(300); // 合成耗时
    if (init.signal?.aborted) throw new Error('aborted');
    return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
    });
}

const prefetcher = createPrefetcher({
    fetchImpl: mockFetch,
    getParagraphs: () => paragraphs,
    lookahead: 3,
});

const t0 = Date.now();
const gaps = [];
for (const p of paragraphs) {
    const start = Date.now();
    const res = await prefetcher.fetch('/api/openai/custom/generate-voice', {
        method: 'POST',
        headers: {},
        body: JSON.stringify({ input: p, voice: 'rem', model: 'tts-1' }),
    });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    gaps.push(Date.now() - start); // 段间等待 = 拿到音频耗时
    await sleep(100); // 播放耗时
}
const total = Date.now() - t0;
console.log('每段拿到音频耗时(ms):', gaps, '总耗时:', total, '合成次数:', synthCount);
assert.equal(synthCount, 4, '每段只合成一次，不重复扣费');
assert.ok(gaps[0] >= 290, '首段仍要等合成');
assert.ok(gaps.slice(1).every(g => g < 50), '后续段应命中预合成秒回');
assert.ok(total < 900, `总耗时应远小于串行 ${(300 + 100) * 4}ms，实际 ${total}ms`);
// 预合成与首段并行发出
assert.ok(synthStarted[1].at - synthStarted[0].at < 50, '第二段应与首段同时开始合成');
console.log('预取并行/秒播 OK');

// --- 非 TTS 请求透传 ---
let passthrough = 0;
const p2 = createPrefetcher({
    fetchImpl: async () => { passthrough++; return new Response('ok'); },
    getParagraphs: () => paragraphs,
});
await p2.fetch('/api/characters/all', { method: 'POST', body: '{}' });
assert.equal(passthrough, 1);
console.log('透传 OK');

// --- 清队列中止预合成 ---
let aborted = 0;
async function slowFetch(url, init) {
    await sleep(200);
    if (init.signal?.aborted) { aborted++; throw new Error('aborted'); }
    return new Response(new Uint8Array([9]), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
}
const p3 = createPrefetcher({ fetchImpl: slowFetch, getParagraphs: () => paragraphs, lookahead: 3 });
const first = p3.fetch('/api/openai/custom/generate-voice', {
    method: 'POST', body: JSON.stringify({ input: paragraphs[0], voice: 'rem', model: 'tts-1' }),
});
await sleep(20);
p3.clear('test');
await first; // 当前段不受清队列影响
await sleep(250);
assert.ok(aborted >= 1, '清队列应中止未完成的预合成');
assert.equal(p3.cacheSize(), 1, '只剩当前段缓存');
console.log('清队列 OK，中止预合成数:', aborted);

console.log('全部测试通过');
