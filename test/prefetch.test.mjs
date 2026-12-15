import assert from 'node:assert';
import { createPrefetcher, buildParagraphList, cleanParagraph, findParagraphIndex } from '../index.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const URL_TTS = '/api/openai/custom/generate-voice';
const req = (input) => ({
    method: 'POST',
    headers: {},
    body: JSON.stringify({ input, voice: 'rem', model: 'tts-1', speed: 1 }),
});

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
    '第五段正文。',
].join('\n');
const paragraphs = buildParagraphList(mes, settings);
assert.deepEqual(paragraphs, ['第一段正文。', '第二段 动作 对话。', '第三段正文。', '第四段正文。', '第五段正文。']);
assert.equal(cleanParagraph('  a   b  ', {}), 'a b');
console.log('清洗/分段 OK:', paragraphs);

// 定位：精确、游标后重复段、首段被额外处理时的包含兜底
assert.equal(findParagraphIndex(paragraphs, paragraphs[1], -1), 1);
assert.equal(findParagraphIndex(['甲', '乙', '甲'], '甲', 0), 2);
assert.equal(findParagraphIndex(['角色名: 第一段正文内容', '第二段'], '第一段正文内容', -1), 0);
console.log('段落定位 OK');

// --- 模拟默认 TTS：音频内容 = 请求文本本身，专抓“预合成请求体没换文本” ---
// v1.0.0 的 bug：后面 3 段预合成全在合成当前段，缓存音频全是当前段，
// 轮到后面几段就把当前段重复读。旧测试 mock 返回固定字节，没抓到。
function makeMock({ synthMs = 300, contentType = 'audio/mpeg' } = {}) {
    const started = [];
    const fetchImpl = async (url, init) => {
        const body = JSON.parse(init.body);
        started.push({ input: body.input, at: Date.now() });
        await sleep(synthMs);
        if (init.signal?.aborted) throw new Error('aborted');
        return new Response(new TextEncoder().encode(body.input), {
            status: 200,
            headers: { 'Content-Type': contentType },
        });
    };
    return { fetchImpl, started };
}

async function runQueue(prefetcher, inputs, playMs = 100) {
    const played = [];
    const gaps = [];
    for (const input of inputs) {
        const start = Date.now();
        const res = await prefetcher.fetch(URL_TTS, req(input));
        assert.equal(res.status, 200);
        const blob = await res.blob();
        assert.ok(blob.type.startsWith('audio/'), `blob 类型必须是 audio/*，实际 ${blob.type}`);
        played.push(await blob.text());
        gaps.push(Date.now() - start);
        await sleep(playMs); // 播放耗时
    }
    return { played, gaps };
}

// 场景1：正常五段，每段只播自己、只合成一次、段间不等、播完结束
{
    const { fetchImpl, started } = makeMock();
    const prefetcher = createPrefetcher({ fetchImpl, getParagraphs: () => paragraphs, lookahead: 3 });
    const t0 = Date.now();
    const { played, gaps } = await runQueue(prefetcher, paragraphs);
    const total = Date.now() - t0;
    console.log('场景1 播放顺序:', played, '每段等待(ms):', gaps, '合成请求:', started.map(s => s.input));
    assert.deepEqual(played, paragraphs, '每段必须播自己的音频，不许重复上一段');
    assert.equal(started.length, paragraphs.length, '每段只合成一次，不重复扣费');
    assert.deepEqual([...started.map(s => s.input)].sort(), [...paragraphs].sort(), '预合成请求体必须是各自段落的文本');
    assert.ok(gaps[0] >= 290, '首段仍要等合成');
    assert.ok(gaps.slice(1).every(g => g < 50), '后续段应命中预合成秒回');
    assert.ok(total < 1100, `总耗时应远小于串行 ${(300 + 100) * 5}ms，实际 ${total}ms`);
    assert.ok(started[1].at - started[0].at < 50, '第二段应与首段同时开始合成');
    console.log('场景1 正常队列 OK');
}

// 场景2：真机复现——第一段定位对不上（默认 TTS 额外处理），
// 第二段起预取启动；断言第二段不被重复读、队列正常播完。
{
    const table = ['角色名: 第一段正文内容啊', '第二段正文。', '第三段正文。', '第四段正文。', '第五段正文。'];
    const inputs = ['第一段正文内容啊', '第二段正文。', '第三段正文。', '第四段正文。', '第五段正文。'];
    const { fetchImpl, started } = makeMock({ synthMs: 120 });
    const prefetcher = createPrefetcher({ fetchImpl, getParagraphs: () => table, lookahead: 3 });
    const { played } = await runQueue(prefetcher, inputs, 40);
    console.log('场景2 播放顺序:', played, '合成请求:', started.map(s => s.input));
    assert.deepEqual(played, inputs, '第二段不许读三遍，每段播自己');
    assert.equal(new Set(played).size, inputs.length, '不许有重复播放');
    console.log('场景2 真机复现 OK');
}

// 场景3：重复段落 + 重播同一条，游标定位不串段
{
    const table = ['甲段。', '乙段。', '甲段。', '丙段。'];
    const { fetchImpl, started } = makeMock({ synthMs: 60 });
    const prefetcher = createPrefetcher({ fetchImpl, getParagraphs: () => table, lookahead: 3 });
    const first = await runQueue(prefetcher, table, 20);
    assert.deepEqual(first.played, table);
    const replay = await runQueue(prefetcher, table, 20);
    assert.deepEqual(replay.played, table, '重播顺序不许串');
    console.log('场景3 重复段/重播 OK，合成次数:', started.length);
}

// 场景4：桥回 octet-stream，命中缓存也要纠正成 audio/*，队列不停
{
    const { fetchImpl } = makeMock({ synthMs: 60, contentType: 'application/octet-stream' });
    const prefetcher = createPrefetcher({ fetchImpl, getParagraphs: () => paragraphs, lookahead: 3 });
    const { played } = await runQueue(prefetcher, paragraphs, 20);
    assert.deepEqual(played, paragraphs);
    console.log('场景4 content-type 纠正 OK');
}

// 场景5：预合成失败落回正常请求，不报错不停
{
    let calls = 0;
    const fetchImpl = async (url, init) => {
        const body = JSON.parse(init.body);
        calls++;
        await sleep(30);
        // 第二段第一次（预合成）失败，正式请求时成功
        if (body.input === paragraphs[1] && calls <= 3) return new Response('err', { status: 500 });
        return new Response(new TextEncoder().encode(body.input), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    };
    const prefetcher = createPrefetcher({ fetchImpl, getParagraphs: () => paragraphs, lookahead: 3 });
    const { played } = await runQueue(prefetcher, paragraphs, 20);
    assert.deepEqual(played, paragraphs);
    console.log('场景5 预合成失败落回 OK');
}

// --- 非 TTS 请求透传 ---
{
    let passthrough = 0;
    const p2 = createPrefetcher({
        fetchImpl: async () => { passthrough++; return new Response('ok'); },
        getParagraphs: () => paragraphs,
    });
    await p2.fetch('/api/characters/all', { method: 'POST', body: '{}' });
    assert.equal(passthrough, 1);
    console.log('透传 OK');
}

// --- 清队列中止预合成 ---
{
    let aborted = 0;
    async function slowFetch(url, init) {
        const body = JSON.parse(init.body);
        await sleep(200);
        if (init.signal?.aborted) { aborted++; throw new Error('aborted'); }
        return new Response(new TextEncoder().encode(body.input), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    }
    const p3 = createPrefetcher({ fetchImpl: slowFetch, getParagraphs: () => paragraphs, lookahead: 3 });
    const first = p3.fetch(URL_TTS, req(paragraphs[0]));
    await sleep(20);
    p3.clear('test');
    const res = await first; // 当前段不受清队列影响
    assert.equal(await res.text(), paragraphs[0]);
    await sleep(250);
    assert.ok(aborted >= 1, '清队列应中止未完成的预合成');
    assert.equal(p3.cacheSize(), 1, '只剩当前段缓存');
    console.log('清队列 OK，中止预合成数:', aborted);
}

console.log('全部测试通过');
