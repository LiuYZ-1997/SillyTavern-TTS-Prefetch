import assert from 'node:assert';
import {
    createController,
    expandTtsJob,
    armAudioQueue,
    shouldKickPlayback,
    captureTtsState,
    stripTtsTags,
    stripSkippedBlocks,
    parseProviderImports,
    dedupeProviderSpecifiers,
    providerSpecifiersForEntry,
} from '../index.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- 文本预测：选项/变量靠现有正则排除，与默认 TTS 一致 ----------
const settings = {
    narrate_by_paragraphs: true,
    skip_codeblocks: true,
    skip_tags: false,
    pass_asterisks: false,
    apply_regex: true,
    regex_pattern: '/<selection>[\\s\\S]*?<\\/selection>|<UpdateVariable>[\\s\\S]*?<\\/UpdateVariable>|(?:^|\\n)0\\.\\s*initialization[\\s\\S]*$/g',
    multi_voice_enabled: false,
};
const lines = [
    '第一段正文。',
    '第二段 *动作* 对话。',
    '<selection>1. 选项一 2. 选项二</selection>',
    '第三段正文。',
    '<UpdateVariable>变量更新内容</UpdateVariable>',
    '第四段正文。',
    '第五段正文。',
];
const expected = ['第一段正文。', '第二段 动作 对话。', '第三段正文。', '第四段正文。', '第五段正文。'];
for (const [i, line] of lines.entries()) {
    const pieces = await expandTtsJob({ mes: line, name: '道渊' }, settings, {});
    console.log('预测', i, pieces.map(p => p.text));
}
assert.deepEqual(
    (await Promise.all(lines.map(line => expandTtsJob({ mes: line, name: '道渊' }, settings, {}))))
        .flat().map(p => p.text),
    expected,
);
console.log('文本预测 OK');

// ---------- 模拟默认 TTS 真实队列 ----------
// worker 每 100ms 一轮（真机 1000ms）：processTtsQueue + processAudioJobQueue 同轮跑，
// 前者异步，后者看不到刚合成完的音频，要等下一轮或被 kick 叫醒。
// 原始行 job 一轮只转成片段，下一轮才合成。音频内容 = 文本本身，抓串段。
function makeWorld({ synthMs = 300, playMs = 120, contentType = 'audio/mpeg', failOnce = null, worldLines = lines, worldExpected = expected } = {}) {
    const started = [];
    const played = [];
    const gaps = [];
    let lastEnd = null;
    let failArmed = failOnce;

    const callOriginal = async (text) => {
        started.push({ text, at: Date.now() });
        await sleep(synthMs);
        if (failArmed === text) {
            failArmed = null;
            throw new Error('HTTP 500');
        }
        return new Response(new TextEncoder().encode(text), {
            status: 200,
            headers: { 'Content-Type': contentType },
        });
    };

    const controller = createController({ concurrency: 4, lookahead: 6 });
    const ttsJobQueue = worldLines.map(mes => ({ mes, name: '道渊', id: 1, manual: true }));
    const audioJobQueue = [];
    let currentTtsJob = null;
    let currentAudioJob = null;
    let processorReady = true;
    const audio = { paused: true, ended: true };

    armAudioQueue(audioJobQueue, () => controller.epoch, () => {
        // kick：音频进队列立刻叫醒 worker，不等下一轮轮询
        setTimeout(() => {
            if (shouldKickPlayback({
                audio,
                queueLength: audioJobQueue.length,
                processorReady,
                userPaused: false,
            })) worker();
        }, 0);
    });

    async function processTtsQueue() {
        if (currentTtsJob || ttsJobQueue.length <= 0) return;
        currentTtsJob = ttsJobQueue.shift();
        if (currentTtsJob.segmentType && currentTtsJob.segmentText) {
            const job = currentTtsJob;
            try {
                const response = await controller.onGenerate({
                    providerId: 1,
                    text: job.segmentText,
                    voiceId: 'rem',
                    voiceMapKey: '道渊',
                    queue: ttsJobQueue,
                    callOriginal,
                    expandJob: j => expandTtsJob(j, settings, {}),
                    resolveVoice: async () => null, // 解析不到，走当前声线兜底
                });
                const blob = await response.blob();
                assert.ok(blob.type.startsWith('audio/'), `blob 类型必须是 audio/*，实际 ${blob.type}`);
                audioJobQueue.push({ audioBlob: blob, char: job.name });
            } finally {
                currentTtsJob = null;
            }
            return;
        }
        // 原始行：一轮只转片段（这正是段间白等一轮的来源）
        const pieces = await expandTtsJob(currentTtsJob, settings, {});
        const job = currentTtsJob;
        currentTtsJob = null;
        for (let i = pieces.length - 1; i >= 0; i--) {
            ttsJobQueue.unshift({
                name: job.name,
                segmentType: pieces[i].segmentType,
                segmentText: pieces[i].text,
                mes: job.mes,
                id: job.id,
                manual: true,
            });
        }
    }

    function processAudioJobQueue() {
        if (audioJobQueue.length === 0 || !processorReady) return;
        processorReady = false;
        currentAudioJob = audioJobQueue.shift();
        audio.paused = false;
        audio.ended = false;
        const now = Date.now();
        if (lastEnd != null) gaps.push(now - lastEnd);
        currentAudioJob.audioBlob.text().then(text => played.push(text));
        setTimeout(() => {
            // ended：叫醒 worker
            audio.paused = true;
            audio.ended = true;
            processorReady = true;
            currentAudioJob = null;
            lastEnd = Date.now();
            worker();
        }, playMs);
    }

    function worker() {
        processTtsQueue();
        processAudioJobQueue();
    }

    return {
        controller, started, played, gaps, worker, ttsJobQueue, audioJobQueue, callOriginal,
        queues: () => ({ tts: ttsJobQueue.length, audio: audioJobQueue.length }),
        async run(maxMs = 8000, targetCount = worldExpected.length) {
            const timer = setInterval(worker, 100);
            worker();
            const t0 = Date.now();
            while (played.length < targetCount && Date.now() - t0 < maxMs) {
                await sleep(20);
            }
            clearInterval(timer);
            return Date.now() - t0;
        },
    };
}

// 场景1：正常五段——每段播自己、只合成一次、段间不等、播完结束
{
    const world = makeWorld();
    const total = await world.run();
    console.log('场景1 播放:', world.played, '段间空等(ms):', world.gaps,
        '合成:', world.started.map(s => s.text), '总耗时:', total);
    assert.deepEqual(world.played, expected, '每段播自己，不重复不串段');
    assert.equal(world.started.length, expected.length, '每段只合成一次，不重复扣费');
    assert.ok(world.gaps.every(g => g < 150), `段间空等应远小于合成 300ms+轮询 100ms，实际 ${world.gaps}`);
    assert.ok(world.started[1].at - world.started[0].at < 100, '第二段应与首段近乎同时开始合成');
    assert.ok(world.started[3].at - world.started[0].at < 100, '第四段也应提前并行合成（并发 4）');
    console.log('场景1 正常队列 OK');
}

// 场景2：桥回 octet-stream，纠正成 audio/*，队列不停
{
    const world = makeWorld({ synthMs: 80, playMs: 40, contentType: 'application/octet-stream' });
    await world.run();
    assert.deepEqual(world.played, expected);
    console.log('场景2 content-type 纠正 OK');
}

// 场景3：第二段预合成失败，正式轮到时重试，不停队列不重复其他段
{
    const world = makeWorld({ synthMs: 80, playMs: 40, failOnce: expected[1] });
    await world.run();
    console.log('场景3 播放:', world.played, '合成:', world.started.map(s => s.text));
    assert.deepEqual(world.played, expected, '预合成失败后正式重试，每段播自己');
    console.log('场景3 预合成失败重试 OK');
}

// 场景4：停止后未播预合成被丢弃，不串段
{
    const world = makeWorld({ synthMs: 100, playMs: 80 });
    const runPromise = world.run(3000);
    await sleep(420);
    // 真机点停止时默认 TTS 会 resetTtsPlayback 清队列，我们再按代次丢未播预合成
    world.ttsJobQueue.splice(0, world.ttsJobQueue.length);
    world.audioJobQueue.splice(0, world.audioJobQueue.length);
    world.controller.cancel('stop');
    const playedAtStop = world.played.length;
    await sleep(600);
    const playedAfterStop = [...world.played];
    console.log('场景4 停止后已播:', playedAfterStop);
    assert.equal(playedAfterStop.length, playedAtStop, '停止后不应继续播预合成段落');
    assert.deepEqual(playedAfterStop, expected.slice(0, playedAfterStop.length));
    await runPromise.catch(() => {});
    console.log('场景4 停止丢弃 OK');
}

// 场景5：队列捕获（debugTtsPlayback 截 JSON.stringify）
{
    const snapshot = {
        ttsJobQueue: [{ mes: 'x' }],
        audioJobQueue: [],
        currentTtsJob: null,
        voiceMap: {},
        ttsConfig: {},
    };
    let stringify = JSON.stringify;
    let log = console.log;
    const captured = captureTtsState({
        debugFn: () => { stringify(snapshot); },
        stringify: JSON.stringify,
        setStringify(fn) { stringify = fn; },
        log: console.log,
        setLog(fn) { log = fn; },
    });
    assert.equal(captured, snapshot, '应捕获到实时队列对象本身');
    console.log('场景5 队列捕获 OK');
}

// 场景6：第二轮首段收集时路数被上一轮预合成占满，段落排队等补填
// v2.0.0 每批只试填一次就整批放弃，第二段等轮到才合成，首段结束停一截。
{
    const started = [];
    const callOriginal = async (text) => {
        started.push(text);
        await sleep(200);
        return new Response(new TextEncoder().encode(text), {
            headers: { 'Content-Type': 'audio/mpeg' },
        });
    };
    const controller = createController({ concurrency: 4, lookahead: 6 });
    const job = (segmentText) => ({ name: '道渊', segmentType: 'other', segmentText, mes: segmentText });
    const expandJob = async (j) => [{ text: j.segmentText, name: j.name, segmentType: 'other' }];
    const request = (text, queue) => ({
        providerId: 1, text, voiceId: 'rem', voiceMapKey: '道渊',
        queue, callOriginal, expandJob, resolveVoice: async () => null,
    });
    // 第一轮：首段 + 预合成后 3 段，4 路占满
    const first = controller.onGenerate(request('轮一首段。', [job('轮一二段。'), job('轮一三段。'), job('轮一四段。')]));
    await sleep(30);
    assert.equal(controller.pendingCount, 4, '第一轮应占满 4 路');
    // 第二轮首段命中/新合成的同时收集后面 3 段，此时路数仍满
    const second = controller.onGenerate(request('轮二首段。', [job('轮二二段。'), job('轮二三段。'), job('轮二四段。')]));
    await sleep(30);
    assert.ok(!started.includes('轮二二段。'), '路数满时第二轮二段先排队');
    await Promise.all([first, second]);
    await sleep(500);
    console.log('场景6 合成顺序:', started);
    assert.ok(started.includes('轮二二段。'), '路数空出来后应自动补填第二轮二段，不等下一次 onGenerate');
    assert.ok(started.includes('轮二三段。') && started.includes('轮二四段。'), '第二轮后面段落都应补填启动');
    assert.equal(new Set(started).size, started.length, '每段只合成一次');
    console.log('场景6 路数占满排队补填 OK');
}

// 场景7：连续两轮朗读（第二轮在第一轮播完前入队），轮间首段到二段不等
{
    const round1 = ['第一轮一段。', '第一轮二段。', '第一轮三段。'];
    const round2 = ['第二轮一段。', '第二轮二段。', '第二轮三段。', '第二轮四段。'];
    const all = [...round1, ...round2];
    const world = makeWorld({
        synthMs: 250, playMs: 100,
        worldLines: round1, worldExpected: all,
    });
    const runPromise = world.run(8000, all.length);
    await sleep(350); // 第一轮还在播，第二轮入队（新消息自动朗读）
    for (const mes of round2) {
        world.ttsJobQueue.push({ mes, name: '道渊', id: 2, manual: false });
    }
    await runPromise;
    console.log('场景7 播放:', world.played, '段间空等(ms):', world.gaps,
        '合成:', world.started.map(s => s.text));
    assert.deepEqual(world.played, all, '两轮每段播自己，不重复不串段不停止');
    assert.equal(world.started.length, all.length, '两轮每段只合成一次');
    assert.ok(world.gaps.every(g => g < 150), `两轮段间空等应远小于合成 250ms，实际 ${world.gaps}`);
    console.log('场景7 连续两轮 OK');
}

// 场景8：队列一入队就提前预合成含首段，不等首段正式合成才启动管线
{
    const started = [];
    const callOriginal = async (text) => {
        started.push(text);
        await sleep(250);
        return new Response(new TextEncoder().encode(text), {
            headers: { 'Content-Type': 'audio/mpeg' },
        });
    };
    const controller = createController({ concurrency: 4, lookahead: 6 });
    const texts = ['提前一段。', '提前二段。', '提前三段。', '提前四段。', '提前五段。', '提前六段。', '提前七段。'];
    const queue = texts.map(segmentText => ({ name: '道渊', segmentType: 'other', segmentText, mes: segmentText }));
    const request = {
        providerId: 1, voiceId: 'rem', voiceMapKey: '道渊', queue, callOriginal,
        expandJob: async (j) => [{ text: j.segmentText, name: j.name, segmentType: 'other' }],
        resolveVoice: async () => null,
    };
    await controller.prefetchFromQueue(request);
    assert.deepEqual(started, texts.slice(0, 4), '入队即并行预合成首段起 4 段');
    assert.equal(controller.desiredCount, 3, '后面 3 段排队等路数补填');
    const response = await controller.onGenerate({ ...request, text: texts[0], queue: queue.slice(1) });
    assert.equal(await (await response.blob()).text(), texts[0], '首段命中提前预合成');
    await sleep(600);
    assert.deepEqual(started, texts, '七段都已启动预合成，每段一次');
    console.log('场景8 入队提前预合成 OK');
}

// 场景9：慢合成 + 短播放，前三段也不等（提前预合成填满管线）
{
    const texts = ['短一段。', '短二段。', '短三段。', '短四段。', '短五段。', '短六段。', '短七段。'];
    const world = makeWorld({
        synthMs: 400, playMs: 100,
        worldLines: texts, worldExpected: texts,
    });
    // 模拟队列轮询：worker 启动前先提前预合成
    await world.controller.prefetchFromQueue({
        providerId: 1, voiceId: 'rem', voiceMapKey: '道渊',
        queue: world.ttsJobQueue, callOriginal: world.callOriginal,
        expandJob: j => expandTtsJob(j, settings, {}),
        resolveVoice: async () => null,
    });
    await world.run(8000, texts.length);
    console.log('场景9 播放:', world.played, '段间空等(ms):', world.gaps);
    assert.deepEqual(world.played, texts, '每段播自己，不停止');
    assert.equal(world.started.length, texts.length, '每段只合成一次');
    assert.ok(world.gaps.every(g => g < 150), `前三段段间空等应远小于合成 400ms，实际 ${world.gaps}`);
    console.log('场景9 慢合成短播放前三段不等 OK');
}

// 场景10：v2.1.0 内置挡标签——孤立闭标签、跨段块、logic_check、变量尾巴
{
    assert.equal(stripTtsTags('</selection>').trim(), '', '孤立 </selection> 不念');
    assert.equal(stripTtsTags('正文。</selection>').trim(), '正文。');
    assert.equal(stripTtsTags('<logic_check>审理过程</logic_check>正文。').trim(), '正文。');
    assert.equal(stripTtsTags('<selection><font>1. 选项</font></selection>').trim(), '');
    assert.equal(stripTtsTags('{"op":"replace","path":"/x","value":1}').trim(), '', 'JSONPatch 行不念');
    // 跨段：开标签、内容、闭标签在不同段，带状态一路挡
    let state = {};
    const parts = ['正文一。', '<selection>', '<font>1. 选项一</font>', '</selection>', '正文二。',
        '<UpdateVariable>', '{"op":"delta","path":"/人物/神识","value":-2}', '</UpdateVariable>',
        '<StatusPlaceHolderImpl/>', '正文三。'];
    const kept = [];
    for (const part of parts) {
        const result = stripSkippedBlocks(part, state);
        state = { inside: result.inside };
        if (result.text.trim()) kept.push(result.text.trim());
    }
    assert.deepEqual(kept, ['正文一。', '正文二。', '正文三。'], '跨段标签块全挡');
    console.log('场景10 内置挡标签 OK');
}

// 场景11：道渊式队列（标签拆段）零重复、零标签合成；声线 ID 写法不同也命中
{
    const worldLines = [
        '第一段正文。', '第二段正文。',
        '<selection>', '<font>1. 合理正常</font>', '<font>2. 快速推进</font>', '</selection>',
        '第三段正文。',
        '<UpdateVariable>', '{"op":"replace","path":"/状态","value":"x"}', '</UpdateVariable>',
        '<StatusPlaceHolderImpl/>',
        '第四段正文。',
    ];
    const worldExpected = ['第一段正文。', '第二段正文。', '第三段正文。', '第四段正文。'];
    const world = makeWorld({
        synthMs: 120, playMs: 50, worldLines, worldExpected,
    });
    await world.controller.prefetchFromQueue({
        providerId: 1, voiceId: '中文声线名', voiceMapKey: '道渊',
        queue: world.ttsJobQueue, callOriginal: world.callOriginal,
        expandJob: j => expandTtsJob(j, settings, {}),
        // 预合成解析出的 voiceId 与正式调用不同写法，靠角色名+文本命中
        resolveVoice: async () => ({ voiceId: 'voice-id-123', voiceMapKey: '道渊' }),
    });
    await world.run(8000, worldExpected.length);
    console.log('场景11 播放:', world.played, '合成:', world.started.map(s => s.text));
    assert.deepEqual(world.played, worldExpected, '只播正文，不念标签');
    assert.equal(world.started.length, worldExpected.length, '每段只合成一次，零重复');
    assert.ok(world.started.every(s => !s.text.includes('<')), '合成文本不带标签');
    console.log('场景11 道渊式拆段零重复 OK');
}

// 场景12：纯标签段正式调用不合成（静音回放）
{
    let calls = 0;
    const controller = createController({});
    const response = await controller.onGenerate({
        providerId: 1, text: '</selection>', voiceId: 'rem', voiceMapKey: '道渊',
        queue: [], expandJob: async () => [], resolveVoice: async () => null,
        callOriginal: async () => { calls++; throw new Error('不该合成'); },
    });
    const blob = await response.blob();
    assert.equal(calls, 0, '纯标签段零合成');
    assert.ok(blob.type.startsWith('audio/'), '静音也是 audio/*');
    console.log('场景12 纯标签段零合成 OK');
}

// 场景13：v2.1.1 供应商发现——zh2 入口只 import *-zh2.js，去重防双份
{
    const zh2Source = [
        "import { OpenAICompatibleTtsProvider } from './openai-compatible-zh2.js';",
        "import { EdgeTtsProvider } from './edge-zh2.js';",
        "import './novel-zh2.js';",
        "import { x } from '../utils.js';",
    ].join('\n');
    assert.deepEqual(parseProviderImports(zh2Source),
        ['./openai-compatible-zh2.js', './edge-zh2.js', './novel-zh2.js']);
    const zh2Specs = providerSpecifiersForEntry(zh2Source, { zh2Entry: true });
    assert.deepEqual(zh2Specs,
        ['./openai-compatible-zh2.js', './edge-zh2.js', './novel-zh2.js'],
        'zh2 入口只 import 它实际引用的 zh2 供应商，不混非 zh2 名单');
    assert.ok(zh2Specs.every(s => s.endsWith('-zh2.js')));
    // zh2 入口解析为空：已知名单映射成 -zh2.js 兜底，仍不混非 zh2
    const zh2Fallback = providerSpecifiersForEntry('', { zh2Entry: true });
    assert.ok(zh2Fallback.length > 0 && zh2Fallback.every(s => s.endsWith('-zh2.js')));
    // 普通入口：实际引用 + 已知名单，非 zh2 兼容
    const plainSpecs = providerSpecifiersForEntry(
        "import { A } from './openai-compatible.js';", { zh2Entry: false });
    assert.ok(plainSpecs.includes('./openai-compatible.js'));
    assert.ok(plainSpecs.includes('./edge.js'), '普通环境已知名单兜底');
    // 去重：同一供应商 zh2+非 zh2 只留 zh2 一份，顺序稳定
    assert.deepEqual(
        dedupeProviderSpecifiers(['./edge.js', './openai.js', './edge-zh2.js', './openai.js']),
        ['./edge-zh2.js', './openai.js']);
    assert.deepEqual(
        dedupeProviderSpecifiers(['./edge-zh2.js', './edge.js']),
        ['./edge-zh2.js']);
    console.log('场景13 zh2 供应商发现与去重 OK');
}

// ---------- v2.1.2 真机形态回归（2026-12-16 23:34 道渊实测） ----------
// 原文约 4066 字：logic_check 审理 + 正文 5 段 + selection 四选项 +
// UpdateVariable + 尾部占位符。真机合成 85+457+318+21=881 字 ≈ 正文 2.20 倍，
// selection/尾部疑似漏念、后段重复合成。本地旧测试队列是预拆好的逐行 job，
// 没覆盖整条 job 展开、正式逐段消费开标签后选项漏出、供应商实例变化。
const realBody = [
    '第一段正文，山门外的雪落得很静，她站在台阶下等了很久，袖口被风吹得轻轻发抖，却还是没有回头看一眼身后的人。',
    '第二段正文，他把伞往她那边倾了倾，自己半边肩膀都湿透了，嘴上却只说了一句走吧，前面就是客栈，热水已经烧好了。',
    '第三段正文，屋里炭火正旺，她捧着热茶小口喝着，听他讲起山下集市的新鲜事，眼睛一点点亮起来，连疲惫都散了大半。',
    '第四段正文，夜里风声渐紧，他检查了门窗，又把剑放在枕边，低声说今晚好好睡，明天的路再难，也有人陪你一起走。',
    '第五段正文，天亮时雪停了，她推开窗，看见院里梅花开得正好，回头冲他笑，说等回来的时候，要在这里种一棵新的。',
];
const realRaw = [
    '<logic_check>',
    '审理过程：核对人物状态、时间地点、因果链与前后文一致性，逐项检查无误后才输出正文，审查内容绝不能念出来。'.repeat(22),
    '</logic_check>',
    ...realBody,
    '<selection>',
    '<font>1. 合理正常：先在客栈休整一夜，明早再上山查看情况，稳妥行事不冒进。</font>',
    '<font>2. 快速推进：连夜赶往山门，抢在对方之前拿到线索，不给他们反应的机会。</font>',
    '<font>3. 亲密/涩涩：留在屋里陪她说话，气氛渐渐暧昧起来，关系更进一步。</font>',
    '<font>4. 极致涩涩：把这一夜过得再大胆些，两个人都不再克制自己的心意。</font>',
    '</selection>',
    '<UpdateVariable>',
    ...Array.from({ length: 30 }, (_, i) =>
        `{"op":"replace","path":"/人物/状态${i}","value":"数值与描述填充内容第${i}项，用于模拟变量更新块的真实体积"}`),
    '</UpdateVariable>',
    '<StatusPlaceHolderImpl/>',
].join('\n');
const realBodyChars = realBody.join('').length;
assert.ok(realRaw.length > 3500, `模拟原文应为 4066 字级，实际 ${realRaw.length}`);

// 场景14：整条 job 展开必须按段拆（借鉴 Gemini 版 split('\n') 逐行清洗机制），
// 不能压成一整段 blob，否则与正式逐段调用缓存键对不上、重复合成。
{
    const pieces = await expandTtsJob({ mes: realRaw, name: '道渊' }, settings, {});
    console.log('场景14 整条展开:', pieces.map(p => p.text.length), '原文', realRaw.length);
    assert.deepEqual(pieces.map(p => p.text), realBody,
        '整条展开应恰好是正文 5 段，logic_check/selection/UpdateVariable/占位符零段');
    assert.equal(pieces.reduce((s, p) => s + p.text.length, 0), realBodyChars, '展开总字数 = 正文字数');
    console.log('场景14 整条 job 按段展开 OK');
}

// 场景15：整条队列 + worker 按行拆 + poll 预取与正式调用并发（真机形态）
// 合成总字数 ≈ 正文（倍数 ≈1.0），播放恰好正文 5 段，零选项/变量/占位符合成。
{
    const started = [];
    const played = [];
    const callOriginal = async (text) => {
        started.push(text);
        await sleep(90);
        return new Response(new TextEncoder().encode(text), { headers: { 'Content-Type': 'audio/mpeg' } });
    };
    const controller = createController({ concurrency: 4, lookahead: 6 });
    const queue = [{ mes: realRaw, name: '道渊', id: 1, manual: false }];
    const expandJob = j => expandTtsJob(j, settings, {});
    const req = (extra = {}) => ({
        providerId: 1, voiceId: 'rem', voiceMapKey: '道渊', queue, callOriginal, expandJob,
        resolveVoice: async () => null, ...extra,
    });
    let busy = false;
    async function worker() {
        if (busy || !queue.length) return;
        busy = true;
        const job = queue.shift();
        try {
            if (job.segmentText && job.segmentType) {
                const resp = await controller.onGenerate(req({ text: job.segmentText }));
                const text = await (await resp.blob()).text();
                if (text.trim()) played.push(text);
            } else if (job.mes && job.mes.includes('\n')) {
                const lines = job.mes.split('\n').filter(l => l.length > 0)
                    .map(mes => ({ mes, name: job.name, id: job.id, manual: false }));
                queue.unshift(...lines);
            } else {
                const cleaned = (job.mes || '')
                    .replace(/<selection>[\s\S]*?<\/selection>|<UpdateVariable>[\s\S]*?<\/UpdateVariable>/g, '')
                    .replace(/\s+/g, ' ').trim();
                if (cleaned) queue.unshift({ name: job.name, segmentType: 'other', segmentText: cleaned, mes: job.mes, id: job.id });
            }
        } finally { busy = false; }
    }
    const poll = setInterval(() => { controller.prefetchFromQueue(req()).catch(() => {}); }, 30);
    const work = setInterval(worker, 50);
    const t0 = Date.now();
    while (Date.now() - t0 < 8000 && (queue.length || busy)) await sleep(50);
    await sleep(600);
    clearInterval(poll);
    clearInterval(work);
    const totalChars = started.reduce((s, t) => s + t.length, 0);
    console.log('场景15 合成字数序列:', started.map(t => t.length),
        '总字数', totalChars, '倍数', (totalChars / realBodyChars).toFixed(2),
        '播放字数序列:', played.map(t => t.length));
    assert.deepEqual(played, realBody, '只播正文 5 段，不念选项/变量/占位符，不重复');
    assert.equal(started.length, realBody.length, '每段只合成一次');
    assert.ok(totalChars / realBodyChars < 1.05, `合成倍数应 ≈1.0，实际 ${(totalChars / realBodyChars).toFixed(2)}`);
    assert.ok(started.every(t => !t.includes('合理正常') && !t.includes('"op"')
        && !t.includes('StatusPlaceHolder') && !t.includes('审理过程')), '标签块零合成');
    console.log('场景15 真机形态整条队列零重复 OK');
}

// 场景16：正式逐段消费——开标签段先被正式调用吃掉后，选项行/变量行不能漏念；
// 裸占位符词 StatusPlaceHolderImpl（21 字，真机尾部合成长度）零合成。
{
    const started = [];
    const controller = createController({});
    const callOriginal = async (text) => {
        started.push(text);
        return new Response(new TextEncoder().encode(text), { headers: { 'Content-Type': 'audio/mpeg' } });
    };
    const formal = text => controller.onGenerate({
        providerId: 1, text, voiceId: 'rem', voiceMapKey: '道渊',
        queue: [], expandJob: async () => [], resolveVoice: async () => null, callOriginal,
    });
    for (const text of [
        '<logic_check>', '审理过程逐项核对中，这段不能念。', '</logic_check>',
        realBody[0],
        '<selection>',
        '<font>1. 合理正常：先休整一夜。</font>',
        '<font>2. 快速推进：连夜赶路。</font>',
        '</selection>',
        realBody[1],
        '<UpdateVariable>', '{"op":"replace","path":"/状态","value":"x"}', '</UpdateVariable>',
        'StatusPlaceHolderImpl',
        realBody[2],
    ]) {
        await formal(text);
    }
    console.log('场景16 正式逐段合成:', started.map(t => t.length));
    assert.deepEqual(started, [realBody[0], realBody[1], realBody[2]],
        '开标签被吃掉后选项/变量仍不念，裸占位符零合成');
    console.log('场景16 跨正式段挡标签 OK');
}

// 场景17：预合成与正式调用供应商实例不同（providerId 不同）也必须命中缓存，
// 同文本同声线只合成一次（真机重复合成的另一条路）。
{
    const started = [];
    const controller = createController({ concurrency: 4, lookahead: 6 });
    const callOriginal = async (text) => {
        started.push(text);
        await sleep(60);
        return new Response(new TextEncoder().encode(text), { headers: { 'Content-Type': 'audio/mpeg' } });
    };
    const queue = realBody.map(segmentText => ({ name: '道渊', segmentType: 'other', segmentText, mes: segmentText }));
    await controller.prefetchFromQueue({
        providerId: 1, voiceId: 'rem', voiceMapKey: '道渊', queue, callOriginal,
        expandJob: j => expandTtsJob(j, settings, {}), resolveVoice: async () => null,
    });
    await sleep(200);
    const resp = await controller.onGenerate({
        providerId: 2, text: realBody[0], voiceId: 'rem', voiceMapKey: '道渊',
        queue: queue.slice(1), callOriginal,
        expandJob: j => expandTtsJob(j, settings, {}), resolveVoice: async () => null,
    });
    assert.equal(await (await resp.blob()).text(), realBody[0]);
    await sleep(300);
    console.log('场景17 合成字数序列:', started.map(t => t.length));
    assert.equal(started.filter(t => t === realBody[0]).length, 1,
        '供应商实例不同也只合成一次');
    console.log('场景17 跨供应商实例缓存命中 OK');
}

// 场景18：并发多次提前预合成整条 job，队列不重复展开、不重复段落。
{
    const started = [];
    const controller = createController({ concurrency: 4, lookahead: 6 });
    const callOriginal = async (text) => {
        started.push(text);
        await sleep(50);
        return new Response(new TextEncoder().encode(text), { headers: { 'Content-Type': 'audio/mpeg' } });
    };
    const queue = [{ mes: realRaw, name: '道渊', id: 1, manual: false }];
    const req = {
        providerId: 1, voiceId: 'rem', voiceMapKey: '道渊', queue, callOriginal,
        expandJob: async (j) => { await sleep(20); return expandTtsJob(j, settings, {}); },
        resolveVoice: async () => null,
    };
    await Promise.all([
        controller.prefetchFromQueue(req),
        controller.prefetchFromQueue(req),
        controller.prefetchFromQueue(req),
    ]);
    await sleep(400);
    console.log('场景18 队列段数:', queue.length, '合成字数序列:', started.map(t => t.length));
    assert.equal(queue.length, realBody.length, '整条 job 只展开一次成正文 5 段，不重复');
    assert.deepEqual(queue.map(j => j.segmentText), realBody);
    assert.equal(started.length, realBody.length, '并发预合成每段只合成一次');
    console.log('场景18 并发预合成不重复展开 OK');
}

console.log('全部测试通过');
