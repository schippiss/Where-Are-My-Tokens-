import test from 'node:test';
import assert from 'node:assert/strict';
import { createPreview } from '../preview.js';
import { buildReport, collectParts, prepareSources, splitText } from '../report.js';
import { processCustomPayload } from '../custom-request.js';
import { captureLeaves } from '../sources.js';

function fixture() {
    const calls = { actions: 0, requests: 0, toolChecks: 0 };
    const eventNames = [
        'GENERATION_STARTED', 'GENERATION_AFTER_COMMANDS', 'GENERATE_BEFORE_COMBINE_PROMPTS',
        'GENERATE_AFTER_COMBINE_PROMPTS', 'CHAT_COMPLETION_PROMPT_READY', 'GENERATE_AFTER_DATA',
        'WORLDINFO_ENTRIES_LOADED', 'WORLDINFO_SCAN_DONE', 'WORLD_INFO_ACTIVATED',
    ];
    const context = {
        characterId: 0, groupId: null, name1: 'Player', mainApi: 'openai',
        getCurrentChatId: () => 'chat-1',
        chat: [{ name: 'Character', mes: 'Old reply', is_user: false }],
        chatMetadata: { variables: { count: 1 } },
        extensionSettings: { variables: { global: { count: 1 } } },
        extensionPrompts: { idle: { value: 'Inactive secret', position: -1 } },
        chatCompletionSettings: { prompts: [] },
        eventTypes: Object.fromEntries(eventNames.map(name => [name, name])),
        eventSource: { async emit() { calls.actions++; } },
        ToolManager: {
            async registerFunctionToolsOpenAI(data) {
                calls.toolChecks++;
                data.tools = [{ type: 'function', function: { name: 'active-tool' } }];
            },
        },
        async generate(type, options, dryRun) {
            assert.equal(dryRun, true);
            await this.eventSource.emit('GENERATION_STARTED', type, options, dryRun);
            this.chat[0].mes += ' processed';
            this.chatMetadata.variables.count++;
            this.extensionSettings.variables.global.count++;
            this.extensionPrompts.idle.value = 'Changed on working copy';
            const messages = this.chat.map(message => ({ role: message.is_user ? 'user' : 'assistant', content: message.mes }));
            if (this.chat.at(-1).mes.includes('dragon')) {
                messages.push({ role: 'system', content: 'Activated dragon lore' });
                await this.eventSource.emit('WORLDINFO_SCAN_DONE', {
                    activated: { entries: new Map([[1, { uid: 1, comment: 'Dragon', content: 'Activated dragon lore' }]]) },
                });
            }
            await this.ToolManager.registerFunctionToolsOpenAI({});
            await this.eventSource.emit('GENERATE_AFTER_DATA', { prompt: messages }, true);
        },
    };
    const host = {
        getContext: () => context, isGenerating: () => false,
        getPromptManager: () => null, origin: 'http://localhost:8000',
        network: { async fetch() { calls.requests++; return new Response('{}'); } },
        async makeDraft(text) { return { name: 'Player', mes: text, is_user: true, extra: {} }; },
        async readFile() { return 'File content'; },
        captureLeaves: () => [],
        async makeChatPayload(messages) {
            const payload = { messages };
            await context.ToolManager.registerFunctionToolsOpenAI(payload);
            return payload;
        },
        async processCustomPayload(payload) { return payload; },
        getModel: () => 'model',
    };
    return { context, host, calls };
}

test('preview includes draft and only triggered lore, without action hooks or generation requests', async () => {
    const { context, host, calls } = fixture();
    const originalMessage = context.chat[0];
    const originalPrompt = context.extensionPrompts.idle;
    const emit = context.eventSource.emit;
    const fetch = host.network.fetch;
    const original = structuredClone({
        chat: context.chat, metadata: context.chatMetadata, settings: context.extensionSettings,
    });
    const run = createPreview(host);
    const result = await run({ draft: 'Find a dragon' });
    assert.ok(result.payload.messages.some(message => message.content === 'Find a dragon'));
    assert.ok(result.payload.messages.some(message => message.content === 'Activated dragon lore'));
    assert.ok(!JSON.stringify(result.payload).includes('Inactive secret'));
    assert.deepEqual(calls, { actions: 0, requests: 0, toolChecks: 1 });
    assert.equal(context.chat[0], originalMessage);
    assert.equal(context.extensionPrompts.idle, originalPrompt);
    assert.equal(originalPrompt.value, 'Inactive secret');
    assert.equal(context.eventSource.emit, emit);
    assert.equal(host.network.fetch, fetch);
    assert.deepEqual(context.chat, original.chat);
    assert.deepEqual(context.chatMetadata, original.metadata);
    assert.deepEqual(context.extensionSettings, original.settings);
    const inactive = await run({ draft: 'Hello' });
    assert.ok(!JSON.stringify(inactive.payload).includes('dragon lore'));
});

test('failed assembly restores history and hooks and permits a retry', async () => {
    const { context, host } = fixture();
    const originalGenerate = context.generate;
    const message = context.chat[0];
    const emit = context.eventSource.emit;
    const fetch = host.network.fetch;
    context.generate = async function () {
        this.chat[0].mes = 'Temporary mutation';
        throw new Error('assembly failure');
    };
    const run = createPreview(host);
    await assert.rejects(run({ draft: 'Draft' }), /assembly failure/);
    assert.equal(context.chat[0], message);
    assert.equal(message.mes, 'Old reply');
    assert.equal(context.chat.length, 1);
    assert.equal(context.eventSource.emit, emit);
    assert.equal(host.network.fetch, fetch);
    context.generate = originalGenerate;
    await run({ draft: 'Retry' });
});

test('regeneration removes the last assistant only for the preview', async () => {
    const { context, host } = fixture();
    context.chat.unshift({ name: 'Player', mes: 'Question', is_user: true });
    const original = [...context.chat];
    const result = await createPreview(host)({ draft: 'Ignored draft', type: 'regenerate' });
    assert.equal(result.payload.messages.length, 1);
    assert.ok(!JSON.stringify(result.payload).includes('Old reply'));
    assert.deepEqual(context.chat, original);
    assert.equal(context.chat[1], original[1]);
});

test('preview blocks persistence and model calls from a custom callback', async () => {
    const { context, host, calls } = fixture();
    const generate = context.generate;
    context.generate = async function (...args) {
        await assert.rejects(host.network.fetch('/api/chats/save', { method: 'POST' }));
        await assert.rejects(host.network.fetch('/api/backends/chat-completions/generate', { method: 'POST' }));
        return generate.apply(this, args);
    };
    await createPreview(host)({ draft: 'Hello' });
    assert.equal(calls.requests, 0);
});

test('switching chats during preview preserves the new chat', async () => {
    const { context, host } = fixture();
    context.generate = async function () {
        this.chat.splice(0, this.chat.length, { name: 'New', mes: 'New chat' });
        this.getCurrentChatId = () => 'chat-2';
        await this.eventSource.emit('GENERATE_AFTER_DATA', { prompt: [] }, true);
    };
    await assert.rejects(createPreview(host)({ draft: 'Draft' }), /Чат сменился/);
    assert.deepEqual(context.chat, [{ name: 'New', mes: 'New chat' }]);
});

test('custom post-processing, includes, tool precedence and exclusions follow server order', async () => {
    let processed = false;
    const payload = {
        messages: [{ role: 'user', content: 'before' }], model: 'model',
        chat_completion_source: 'custom', custom_prompt_post_processing: 'merge',
        custom_include_body: JSON.stringify([{ messages: [{ role: 'system', content: 'override' }], tools: ['wrong'], instructions: 'extra' }]),
        custom_exclude_body: JSON.stringify(['instructions']),
        tools: [{ type: 'function', function: { name: 'enabled' } }],
    };
    const result = await processCustomPayload(payload, {
        parseYaml: JSON.parse,
        async processMessages() { processed = true; return [{ role: 'user', content: 'processed' }]; },
    }, []);
    assert.equal(processed, true);
    assert.equal(result.messages[0].content, 'override');
    assert.deepEqual(result.tools, payload.tools);
    assert.ok(!Object.hasOwn(result, 'instructions'));
    assert.equal(payload.messages[0].content, 'before');
});

test('attribution preserves all characters and splits embedded injections out of larger sources', () => {
    const text = '  Active injection with a long instruction.\nUser text  ';
    const sources = prepareSources([
        { text: text.trim(), label: 'History', priority: -1 },
        { text: 'Active injection with a long instruction.', label: 'Injection', priority: 2 },
        { text: 'Disabled text', label: 'Disabled', priority: 2 },
    ]);
    const segments = splitText({ text, label: 'History', attributable: true }, sources);
    assert.equal(segments.map(segment => segment.text).join(''), text);
    assert.equal(segments.filter(segment => segment.label === 'Injection').length, 1);
    assert.equal(segments.filter(segment => segment.label === 'Disabled').length, 0);
});

test('report covers tools, files, reasoning, schema and unknown media without treating unknown as zero', async () => {
    const preview = {
        payload: {
            messages: [{ role: 'assistant', content: [{ type: 'text', text: 'File and message' }, { type: 'image_url', image_url: { url: 'image' } }], reasoning_content: 'Thought', tool_calls: [{ function: { name: 'tool', arguments: '{}' } }] }],
            tools: [{ function: { name: 'tool', parameters: {} } }], response_format: { json_schema: { name: 'schema' } },
        },
        sources: [{ text: 'File and message', label: 'File', priority: 2 }],
        notes: [], model: 'model', leaves: [],
    };
    const report = await buildReport(preview, async text => text.length, async () => 100);
    assert.ok(report.groups.some(group => group.label === 'File'));
    assert.ok(report.groups.some(group => group.label === 'Инструмент · tool'));
    assert.ok(report.groups.some(group => group.label === 'Рассуждения из истории'));
    assert.ok(report.groups.some(group => group.label === 'Схема ответа'));
    assert.equal(report.uncountedMedia.length, 1);
    assert.equal(report.total, report.groups.reduce((sum, group) => sum + group.tokens, 0));
    assert.equal(collectParts({ messages: [], temperature: 0.5, max_tokens: 1000 }).parts.length, 0);
    await assert.rejects(buildReport(preview, async () => NaN, async () => 10), /Токенизатор/);
});

test('disabled vector prompts are absent and active retrieval is marked pending without calling it', async () => {
    const { context, host, calls } = fixture();
    context.extensionSettings.vectors = { enabled_chats: false, enabled_files: false };
    const stale = { value: 'Stale search results', position: 0 };
    context.extensionPrompts['3_vectors'] = stale;
    const generate = context.generate;
    context.generate = async function (...args) {
        assert.ok(!this.extensionPrompts['3_vectors']);
        return generate.apply(this, args);
    };
    const run = createPreview(host);
    const disabled = await run({ draft: 'Hello' });
    assert.deepEqual(disabled.pending, []);
    assert.equal(context.extensionPrompts['3_vectors'], stale);
    context.extensionSettings.vectors.enabled_chats = true;
    const enabled = await run({ draft: 'Hello' });
    assert.deepEqual(enabled.pending, ['Векторный поиск по истории']);
    assert.equal(calls.requests, 0);
});

test('hidden message attachments are never hydrated', async () => {
    const { context, host } = fixture();
    context.chat.unshift({ name: 'Hidden', mes: 'Hidden message', is_system: true, extra: { files: [{ url: '/hidden-file' }] } });
    host.readFile = async () => assert.fail('Hidden attachment was read');
    await createPreview(host)({ draft: 'Hello' });
});

test('empty-input replacement applies only to normal Chat Completion with no attachments', async () => {
    const { context, host } = fixture();
    context.chatCompletionSettings.send_if_empty = 'Fallback';
    const run = createPreview(host);
    const empty = await run();
    assert.equal(empty.payload.messages.at(-1).content, 'Fallback');
    const attachment = await run({ files: [{ name: 'selected.txt' }] });
    assert.equal(attachment.payload.messages.at(-1).content, '');
    context.mainApi = 'textgenerationwebui';
    const textCompletion = await run();
    assert.ok(!JSON.stringify(textCompletion.payload).includes('Fallback'));
});

test('overlapping previews are rejected and controls are released after failure', async () => {
    const { context, host } = fixture();
    let release;
    let locked = false;
    host.lockChatControls = () => {
        locked = true;
        return () => { locked = false; };
    };
    context.generate = async () => {
        await new Promise(resolve => { release = resolve; });
        throw new Error('Expected failure');
    };
    const run = createPreview(host);
    const first = run();
    await assert.rejects(run(), /Дождитесь/);
    assert.equal(locked, true);
    release();
    await assert.rejects(first, /Expected failure/);
    assert.equal(locked, false);
});

test('sparse native prompt positions preserve enabled blocks and skip disabled slots', () => {
    const collection = [];
    collection[2] = {
        identifier: 'charDescription', role: 'system', content: 'Character description',
        getTokens: () => 8,
    };
    collection[5] = {
        identifier: 'dialogueExamples',
        collection: [undefined, null, {
            role: 'system', content: 'Example dialogue', getTokens: () => 6,
        }],
    };
    collection[8] = {
        identifier: 'custom', role: 'system',
        content: [{ type: 'text', text: 'Active instruction' }, null, { type: 'image_url', image_url: { url: 'image' } }],
        getTokens: () => 100,
    };
    const leaves = captureLeaves({ collection }, [{ identifier: 'custom', name: 'Active preset block' }]);
    assert.deepEqual(leaves.map(leaf => leaf.text), ['Character description', 'Example dialogue', 'Active instruction']);
    assert.deepEqual(leaves.map(leaf => leaf.tokens), [8, 6, 100]);
    assert.equal(leaves[0].label, 'Карточка · описание');
    assert.equal(leaves[1].label, 'Примеры диалогов');
    assert.equal(leaves[2].label, 'Active preset block');
    assert.ok(!(0 in collection));
    assert.deepEqual(captureLeaves(undefined), []);
});

test('full preview and report tolerate sparse Prompt Manager collections', async () => {
    const { context, host } = fixture();
    const collection = [];
    collection[4] = { role: 'assistant', content: 'Old reply processed', getTokens: () => 4 };
    const manager = { messages: { collection }, error: null, tokenUsage: 4, tokenHandler: { counts: {} } };
    host.getPromptManager = () => manager;
    host.captureLeaves = root => captureLeaves(root);
    const data = await createPreview(host)({ draft: 'Hello' });
    const report = await buildReport(data, async text => text.length, async messages =>
        messages.reduce((sum, message) => sum + message.content.length + 4, 0));
    assert.ok(report.total > 0);
    assert.ok(report.groups.some(group => group.label === 'Набранное сообщение'));
    assert.equal(context.chat.length, 1);
    assert.equal(manager.messages.collection, collection);
});
