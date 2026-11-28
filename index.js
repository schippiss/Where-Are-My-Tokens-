import { yaml } from '../../../../lib.js';
import * as tavern from '../../../../script.js';
import * as openai from '../../../openai.js';
import * as utils from '../../../utils.js';
import * as constants from '../../../constants.js';
import { getFileAttachment } from '../../../chats.js';
import { countTokensOpenAIAsync } from '../../../tokenizers.js';
import { getRegexedString, regex_placement } from '../../regex/engine.js';
import { createPreview } from './preview.js';
import { processCustomPayload } from './custom-request.js';
import { buildReport, groupReport } from './report.js';
import { captureLeaves } from './sources.js';

const getContext = () => SillyTavern.getContext();

async function makeDraft(text, files, notes) {
    const context = getContext();
    const { messageBias } = tavern.getBiasStrings(text, 'normal');
    const message = {
        name: context.name1, is_user: true, is_system: false,
        send_date: new Date().toISOString(),
        mes: context.substituteParams(getRegexedString(text, regex_placement.USER_INPUT)),
        extra: {},
    };
    if (messageBias) {
        message.extra.bias = messageBias;
        message.mes = tavern.removeMacros(message.mes);
        if (!tavern.removeMacros(text)) message.is_system = true;
    }
    const converters = {
        'application/pdf': utils.extractTextFromPDF,
        'text/html': utils.extractTextFromHTML,
        'text/markdown': utils.extractTextFromMarkdown,
        'application/epub+zip': utils.extractTextFromEpub,
    };
    for (const file of files) {
        const kind = file.type.split('/')[0];
        if (['image', 'audio', 'video'].includes(kind)) {
            const url = await utils.getBase64Async(file);
            (message.extra.media ??= []).push({ url, type: kind, title: file.name, source: 'upload' });
            message.extra.media_index = message.extra.media.length - 1;
            message.extra.inline_image = true;
            continue;
        }
        try {
            let converter = converters[file.type];
            if (/^application\/vnd\.(openxmlformats-officedocument|oasis\.opendocument)/.test(file.type)) converter = utils.extractTextFromOffice;
            const content = converter ? await converter(file) : await file.text();
            (message.extra.files ??= []).push({ text: content, name: file.name, size: file.size });
        } catch {
            notes.push('Вложение «' + file.name + '» не удалось преобразовать. Итог пока неполный.');
        }
    }
    return message;
}

const preview = createPreview({
    getContext, isGenerating: tavern.isGenerating, getPromptManager: () => openai.promptManager,
    network: window, origin: location.origin, makeDraft, readFile: getFileAttachment,
    captureLeaves: root => captureLeaves(root, getContext().chatCompletionSettings?.prompts ?? []),
    isIgnoredMessage: message => Boolean(constants.IGNORE_SYMBOL && message.extra?.[constants.IGNORE_SYMBOL]),
    lockChatControls() {
        const elements = [...document.querySelectorAll('#chat, #send_form')];
        const states = elements.map(node => node.inert);
        elements.forEach(node => { node.inert = true; });
        return () => elements.forEach((node, index) => { node.inert = states[index]; });
    },
    getModel: () => getContext().mainApi === 'openai' ? openai.getChatCompletionModel() : getContext().mainApi,
    async makeChatPayload(messages, type, manager) {
        if (getContext().chatCompletionSettings.squash_system_messages && manager?.messages) {
            const completion = new openai.ChatCompletion();
            completion.messages = manager.messages;
            await completion.squashSystemMessages();
            messages = completion.getChat();
        }
        const { generate_data } = await openai.createGenerationParameters(
            getContext().chatCompletionSettings, openai.getChatCompletionModel(), type, messages,
        );
        return generate_data;
    },
    async processCustomPayload(payload, notes) {
        return processCustomPayload(payload, {
            parseYaml: text => yaml.parse(text),
            async processMessages(data) {
                const response = await fetch('/api/backends/chat-completions/process', {
                    method: 'POST', headers: tavern.getRequestHeaders(),
                    body: JSON.stringify({
                        messages: data.messages, type: data.custom_prompt_post_processing,
                        char_name: data.char_name, user_name: data.user_name, group_names: data.group_names,
                    }),
                });
                if (!response.ok) throw new Error('Не удалось применить постобработку кастомного API.');
                const processed = await response.json();
                if (!Array.isArray(processed.messages)) throw new Error('Tavern вернула неизвестный результат постобработки.');
                return processed.messages;
            },
        }, notes);
    },
});

function element(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
}

function init() {
    if (document.getElementById('where-are-my-tokens')) return;
    const form = document.getElementById('send_form');
    const settings = document.querySelector('#extensions_settings2') ?? document.querySelector('#extensions_settings');
    if (!form && !settings) return;
    const panel = element('details');
    panel.id = 'where-are-my-tokens';
    const summary = element('summary', 'Where Are My Tokens? · следующий запрос');
    const controls = element('div');
    controls.className = 'wamt-controls';
    const mode = element('select');
    mode.setAttribute('aria-label', 'Режим следующего запроса');
    for (const [value, label] of [['normal', 'Отправить сообщение'], ['continue', 'Продолжить ответ'], ['regenerate', 'Перегенерировать ответ']]) {
        const option = element('option', label);
        option.value = value;
        mode.append(option);
    }
    const refresh = element('button', 'Обновить');
    refresh.type = 'button';
    refresh.className = 'menu_button';
    controls.append(mode, refresh);
    const total = element('p');
    total.className = 'wamt-total';
    const status = element('p', 'Откройте панель для подсчёта.');
    status.setAttribute('role', 'status');
    const groups = element('div');
    const notes = element('details');
    const noteItems = element('ul');
    notes.append(element('summary', 'Границы предпросмотра'), noteItems);
    panel.append(summary, controls, total, status, groups, notes);
    if (form) form.before(panel);
    else settings.append(panel);
    if (form && settings) {
        const shortcut = element('button', 'Where Are My Tokens?');
        shortcut.className = 'menu_button';
        shortcut.type = 'button';
        shortcut.addEventListener('click', () => {
            panel.open = true;
            panel.scrollIntoView({ block: 'nearest' });
        });
        settings.append(shortcut);
    }

    let busy = false;
    let timer;
    let revision = 0;
    const expandedSections = new Set();
    const invalidate = () => {
        revision++;
        summary.textContent = 'Where Are My Tokens? · требуется пересчёт';
        status.textContent = 'Контекст изменился.';
        clearTimeout(timer);
        if (panel.open) timer = setTimeout(update, 1200);
    };
    async function update() {
        if (busy || !panel.open) return;
        if (tavern.isGenerating()) {
            status.textContent = 'Предпросмотр обновится после завершения ответа.';
            return;
        }
        busy = true;
        refresh.disabled = true;
        const version = revision;
        const context = getContext();
        const chatId = context.getCurrentChatId();
        const draft = document.getElementById('send_textarea')?.value ?? '';
        const files = [...(document.getElementById('file_form_input')?.files ?? [])];
        status.textContent = 'Собираю следующий запрос…';
        total.textContent = '';
        groups.replaceChildren();
        try {
            const data = await preview({ draft, files, type: mode.value });
            const report = await buildReport(data, text => context.getTokenCountAsync(text, 0), countTokensOpenAIAsync);
            if (version !== revision || getContext().getCurrentChatId() !== chatId) return;
            const partial = report.uncountedMedia.length || report.pending.length || data.notes.some(note => note.includes('неполный'));
            total.textContent = (partial ? 'Посчитанная часть · ≈ ' : 'Следующий запрос · ≈ ')
                + report.total.toLocaleString() + ' токенов';
            summary.textContent = 'Where Are My Tokens? · ≈ ' + report.total.toLocaleString() + (partial ? ' · неполная сборка' : ' токенов');
            status.textContent = String(report.model || context.mainApi) + ' · '
                + (mode.value === 'normal' ? 'с текущим полем ввода' : mode.options[mode.selectedIndex].textContent);
            groups.replaceChildren(...groupReport(report).map(section => {
                const category = element('details');
                category.className = 'wamt-category';
                let amount = 'объём пока неизвестен';
                if (section.groups.length) amount = '≈ ' + section.tokens.toLocaleString() + ' токенов';
                else if (section.history) amount = 'статистика сообщений';
                category.append(element('summary', section.label + ' · ' + amount
                    + (section.groups.length && section.pending.length ? ' + нерассчитанные вставки' : '')));
                let populated = false;
                category.addEventListener('toggle', () => {
                    if (category.open) expandedSections.add(section.label);
                    else expandedSections.delete(section.label);
                    if (!category.open || populated) return;
                    populated = true;
                    if (section.history) {
                        const history = section.history;
                        const lines = [
                            'Сообщений в чате · ' + history.total,
                            'Скрыты и исключены из истории запроса · ' + history.hidden,
                            'Не скрыты · ' + history.visible,
                            'Найдены в собранном запросе · ' + history.included,
                        ];
                        if (history.hiddenTools) lines.push('Скрытые служебные сообщения, разрешённые Tavern для инструментов · ' + history.hiddenTools);
                        if (history.omittedByMode) lines.push('Исключены выбранным режимом генерации · ' + history.omittedByMode);
                        if (history.unresolved) lines.push('Участие не подтверждено · ' + history.unresolved + ' (лимит контекста или преобразование текста)');
                        const list = element('ul');
                        list.append(...lines.map(line => element('li', line)));
                        category.append(list, element('small', 'Статистика сохранённых сообщений. Черновик учитывается в разделе «Следующее сообщение». Участие проверяется по тексту и связям инструментов.'));
                    }
                    for (const group of section.groups) {
                        const row = element('details');
                        row.className = 'wamt-block';
                        row.append(element('summary', group.label + ' · ≈ ' + group.tokens.toLocaleString()));
                        let textLoaded = false;
                        row.addEventListener('toggle', () => {
                            if (!row.open || textLoaded) return;
                            textLoaded = true;
                            for (const segment of group.segments) {
                                row.append(element('small', segment.location), element('pre', segment.text));
                            }
                        });
                        category.append(row);
                    }
                    for (const item of section.pending) category.append(element('p', item));
                });
                category.open = expandedSections.has(section.label);
                return category;
            }));
            const descriptions = [
                'Оценка токенизатором Tavern. Показаны части, вошедшие в предварительно собранный запрос.',
                ...report.notes,
                'Случайные макросы, вероятностный лорбук и внешние данные могут измениться к моменту отправки.',
            ];
            noteItems.replaceChildren(...[...new Set(descriptions)].map(text => element('li', text)));
        } catch (error) {
            console.error('[Where Are My Tokens?] Preview failed', error);
            summary.textContent = 'Where Are My Tokens? · подсчёт недоступен';
            status.textContent = error.message || String(error);
            noteItems.replaceChildren();
        } finally {
            busy = false;
            refresh.disabled = false;
            if (version !== revision && panel.open) {
                clearTimeout(timer);
                timer = setTimeout(update, 1200);
            }
        }
    }
    panel.addEventListener('toggle', () => {
        if (panel.open) void update();
        else clearTimeout(timer);
    });
    refresh.addEventListener('click', () => {
        clearTimeout(timer);
        void update();
    });
    mode.addEventListener('change', invalidate);
    document.addEventListener('input', event => {
        if (event.target.id === 'send_textarea') invalidate();
    });
    document.addEventListener('change', event => {
        if (!panel.contains(event.target)) invalidate();
    });
    const context = getContext();
    for (const name of ['CHAT_CHANGED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'GENERATION_ENDED', 'GENERATION_STOPPED', 'WORLDINFO_SETTINGS_UPDATED']) {
        if (context.eventTypes[name]) context.eventSource.on(context.eventTypes[name], invalidate);
    }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
