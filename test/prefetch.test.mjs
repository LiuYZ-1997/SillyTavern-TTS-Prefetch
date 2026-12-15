import assert from 'node:assert';
import {
    createController,
    expandTtsJob,
    armAudioQueue,
    shouldKickPlayback,
    captureTtsState,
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

console.log('全部测试通过');
