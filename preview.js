// The host's dry-run builder applies its own context budget and activation
// rules. Its mutable working state is restored before returning the preview.
import { sourceCategory } from './sources.js';
import { historyStats } from './history.js';

export function createPreview(host) {
    let running = false;

    return async function preview({ draft = '', type = 'normal', files = [] } = {}) {
        if (running || host.isGenerating()) throw new Error('Дождитесь завершения текущей сборки или ответа.');
        const context = host.getContext();
        if (context.characterId == null && !context.groupId) throw new Error('Откройте чат с персонажем.');
        if (context.groupId) throw new Error('Предпросмотр группового чата требует выбора следующего отвечающего. Сейчас поддерживается отдельный чат с персонажем.');
        if (draft.trimStart().startsWith('/') && type === 'normal') {
            throw new Error('В поле ввода slash-команда. Её результат станет известен после выполнения.');
        }

        const chatId = context.getCurrentChatId();
        const originalMessages = [...context.chat];
        const workingMessages = structuredClone(originalMessages);
        // structuredClone drops symbol properties used by Tavern to exclude
        // messages from prompts. Preserve those flags on the working copies.
        originalMessages.forEach((message, index) => {
            for (const flag of Object.getOwnPropertySymbols(message.extra ?? {})) {
                workingMessages[index].extra[flag] = message.extra[flag];
            }
        });
        const originalsByCopy = new Map(workingMessages.map((copy, index) => [copy, originalMessages[index]]));
        const originalPrompts = { ...context.extensionPrompts };
        const workingPrompts = Object.fromEntries(Object.entries(originalPrompts).map(([id, prompt]) => [id, { ...prompt }]));
        const metadata = structuredClone(context.chatMetadata);
        const hadVariables = Object.hasOwn(context.extensionSettings, 'variables');
        const globalVariables = structuredClone(context.extensionSettings.variables ?? {});
        const events = context.eventTypes;
        const originalEmit = context.eventSource.emit;
        const originalFetch = host.network.fetch;
        const toolManager = context.ToolManager;
        const originalRegisterTools = toolManager?.registerFunctionToolsOpenAI;
        const manager = host.getPromptManager();
        const managerState = manager && {
            messages: manager.messages, error: manager.error, tokenUsage: manager.tokenUsage,
            overriddenPrompts: manager.overriddenPrompts,
            counts: { ...manager.tokenHandler?.counts },
        };
        const result = { sources: [], notes: [], pending: [], leaves: [], payload: null };
        let draftMessage;
        let capturedTools;
        let allowGenerateStart = false;
        let releaseControls;

        const addSource = (text, label, priority = 0, category = sourceCategory(label)) => {
            if (typeof text === 'string' && text.trim()) result.sources.push({ text: text.trim(), label, priority, category });
        };
        const mutedEvents = new Set([
            events.GENERATION_STARTED, events.GENERATION_AFTER_COMMANDS,
            events.GENERATE_BEFORE_COMBINE_PROMPTS, events.GENERATE_AFTER_COMBINE_PROMPTS,
            events.CHAT_COMPLETION_PROMPT_READY, events.GENERATE_AFTER_DATA,
            events.WORLDINFO_ENTRIES_LOADED, events.WORLDINFO_SCAN_DONE, events.WORLD_INFO_ACTIVATED,
        ].filter(Boolean));
        const fieldLabels = {
            description: 'Карточка · описание', personality: 'Карточка · характер',
            scenario: 'Карточка · сценарий', persona: 'Персона пользователя',
            worldInfoBefore: 'Лорбук · до карточки', worldInfoAfter: 'Лорбук · после карточки',
            mesExmString: 'Примеры диалогов', main: 'Системный промпт',
            jailbreak: 'Инструкции после истории',
        };

        // Do not emit action hooks during inspection. The native dry run skips
        // generation interceptors, but still emits these lifecycle events.
        const previewEmit = async function (event, ...args) {
            if (event === events.GENERATION_STARTED) {
                if (!allowGenerateStart || args[2] !== true) {
                    throw new Error('Предпросмотр ещё собирается. Повторите отправку через несколько секунд.');
                }
                allowGenerateStart = false;
            }
            if (event === events.GENERATE_BEFORE_COMBINE_PROMPTS) {
                for (const [field, label] of Object.entries(fieldLabels)) addSource(args[0]?.[field], label);
            }
            if (event === events.WORLDINFO_SCAN_DONE) {
                for (const entry of args[0]?.activated?.entries?.values?.() ?? []) {
                    addSource(entry.content, 'Лорбук · ' + (entry.comment || entry.uid), 3);
                }
            }
            if (event === events.GENERATE_AFTER_DATA && args[1] === true) {
                result.payload = structuredClone(args[0]);
            }
            if (mutedEvents.has(event)) return;
            return originalEmit.call(this, event, ...args);
        };

        // A preview must never reach a generation endpoint or save its
        // temporary history, including through a custom macro/filter.
        const previewFetch = function (input, options) {
            const address = typeof input === 'string' || input instanceof URL ? input : input.url;
            const path = new URL(address, host.origin).pathname;
            if (/\/(?:generate|chat\/completions|completions|responses|messages)$/.test(path)
                || /\/api\/(?:chats|groups|settings|characters|worldinfo)\/(?:save|edit|delete|import|create)/.test(path)) {
                return Promise.reject(new Error('Это действие недоступно во время предпросмотра.'));
            }
            return originalFetch.call(this, input, options);
        };
        const restoreObject = (target, snapshot) => {
            for (const key of Object.keys(target)) delete target[key];
            Object.assign(target, snapshot);
        };

        try {
            running = true;
            releaseControls = host.lockChatControls?.();
            context.eventSource.emit = previewEmit;
            host.network.fetch = previewFetch;
            context.chat.splice(0, context.chat.length, ...workingMessages);
            restoreObject(context.extensionPrompts, workingPrompts);
            // Vector Storage clears these at the start of every real request.
            // Cached hits from the previous turn cannot predict new retrieval.
            const vectors = context.extensionSettings.vectors;
            if (vectors) {
                delete context.extensionPrompts['3_vectors'];
                delete context.extensionPrompts['4_vectors_data_bank'];
                const disabled = context.extensionSettings.disabledExtensions?.includes('vectors');
                if (!disabled && vectors.enabled_chats) result.pending.push('Векторный поиск по истории');
                if (!disabled && vectors.enabled_files) result.pending.push('RAG и векторная обработка файлов');
                if (!disabled && vectors.enabled_world_info) result.pending.push('Векторная активация лорбука');
            }
            if (manager) manager.error = null;
            if (originalRegisterTools) {
                toolManager.registerFunctionToolsOpenAI = async function (data) {
                    if (!capturedTools) {
                        const scratch = {};
                        await originalRegisterTools.call(this, scratch);
                        capturedTools = structuredClone(scratch);
                    }
                    Object.assign(data, structuredClone(capturedTools));
                };
            }

            if (type === 'regenerate' && context.chat.at(-1) && !context.chat.at(-1).is_user) context.chat.pop();
            if (type === 'normal') {
                const fallback = context.mainApi === 'openai' && !files.length
                    ? context.chatCompletionSettings?.send_if_empty : '';
                const text = draft || fallback || '';
                if (text || files.length) {
                    draftMessage = await host.makeDraft(text, files, result.notes);
                    context.chat.push(draftMessage);
                    addSource(draftMessage.mes, 'Набранное сообщение', 1);
                }
            }
            const canUseTools = context.ToolManager?.isToolCallingSupported?.() ?? false;
            const visibleMessages = context.chat.filter(message =>
                !host.isIgnoredMessage?.(message)
                && (!message.is_system || (canUseTools && Array.isArray(message.extra?.tool_invocations))));
            for (const message of visibleMessages) {
                if (message === draftMessage) continue;
                addSource(message.mes, (message.is_user ? 'Ваши сообщения · ' : 'История · ') + message.name, -1);
            }
            // Hydrate attachments on the copies only. Their contents can then
            // be attributed separately when the builder includes them.
            for (const message of visibleMessages) {
                for (const file of message.extra?.files ?? []) {
                    if (!file.text) file.text = await host.readFile(file.url);
                    addSource(file.text, 'Файл · ' + (file.name || 'вложение'), 4);
                }
            }

            allowGenerateStart = true;
            await context.generate(type, {}, true);
            if (!result.payload) throw new Error('Tavern не вернула собранный промпт.');
            if (manager?.error) throw new Error(manager.error);
            for (const [id, prompt] of Object.entries(context.extensionPrompts)) {
                if (prompt.position !== -1) addSource(prompt.value, 'Инжект · ' + id, 2);
            }
            for (const prompt of context.chatCompletionSettings?.prompts ?? []) {
                if (manager?.isPromptDisabledForActiveCharacter(prompt.identifier)) continue;
                if (manager?.shouldTrigger && !manager.shouldTrigger(prompt, type)) continue;
                addSource(prompt.content, 'Пресет · ' + (prompt.name || prompt.identifier), 1);
            }
            if (context.mainApi === 'openai') {
                if (!Array.isArray(result.payload.prompt)) throw new Error('Не удалось прочитать сообщения Chat Completion.');
                result.leaves = host.captureLeaves(manager?.messages);
                for (const leaf of result.leaves) addSource(leaf.text, leaf.label, -2, leaf.category);
                result.payload = await host.makeChatPayload(result.payload.prompt, type, manager);
                result.payload = await host.processCustomPayload(result.payload, result.notes);
            }
            result.chatId = chatId;
            result.history = historyStats(originalMessages, result.payload, {
                canUseTools, isIgnored: host.isIgnoredMessage, type, draftMessage,
            });
            result.model = host.getModel();
            result.notes.push('Обработчики расширений, запускаемые только при отправке, пропущены. Их будущие изменения могут изменить состав.');
            if (context.getCurrentChatId() !== chatId) throw new Error('Чат сменился во время подсчёта. Обновите предпросмотр.');
            return result;
        } finally {
            context.eventSource.emit = originalEmit;
            host.network.fetch = originalFetch;
            if (originalRegisterTools) toolManager.registerFunctionToolsOpenAI = originalRegisterTools;
            // Restore by identity to avoid replacing a newly opened chat.
            for (let i = context.chat.length - 1; i >= 0; i--) {
                if (context.chat[i] === draftMessage) context.chat.splice(i, 1);
                else if (originalsByCopy.has(context.chat[i])) context.chat[i] = originalsByCopy.get(context.chat[i]);
            }
            if (context.getCurrentChatId() === chatId) {
                if (type === 'regenerate' && context.chat.length === originalMessages.length - 1) {
                    context.chat.push(originalMessages.at(-1));
                }
                restoreObject(context.extensionPrompts, originalPrompts);
                restoreObject(context.chatMetadata, metadata);
                if (!hadVariables) delete context.extensionSettings.variables;
                else if (context.extensionSettings.variables) restoreObject(context.extensionSettings.variables, globalVariables);
                if (managerState) {
                    const { counts, ...properties } = managerState;
                    Object.assign(manager, properties);
                    if (manager.tokenHandler?.counts) restoreObject(manager.tokenHandler.counts, counts);
                }
            }
            running = false;
            releaseControls?.();
        }
    };
}
