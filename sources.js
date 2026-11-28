const blockLabels = {
    main: 'Пресет · основной промпт', jailbreak: 'Инструкции после истории',
    charDescription: 'Карточка · описание', charPersonality: 'Карточка · характер',
    scenario: 'Карточка · сценарий', personaDescription: 'Персона пользователя',
    worldInfoBefore: 'Лорбук · до карточки', worldInfoAfter: 'Лорбук · после карточки',
    dialogueExamples: 'Примеры диалогов', authorsNote: 'Author’s Note',
    summary: 'Память · саммари', vectorsMemory: 'Память · векторный поиск',
    vectorsDataBank: 'RAG · база данных', smartContext: 'Smart Context',
    newMainChat: 'Шаблон · начало чата', newChat: 'Шаблон · начало примеров',
    groupNudge: 'Групповой чат · инструкция', continueNudge: 'Продолжение · инструкция',
    continuePrefill: 'Продолжение · начало ответа', bias: 'Префикс ответа',
    emptyUserMessageReplacement: 'Сообщение при пустом вводе',
};

export function sourceCategory(label) {
    if (/^Пресет|^Инструкции после истории|^Системный промпт/.test(label)) return 'Пресет';
    if (/^Лорбук/.test(label)) return 'Лорбук';
    if (/^Инжект|^Память|^RAG|^Smart Context|^Author’s Note/.test(label)) return 'Расширения';
    if (/^История|^Ваши сообщения|^Сообщения пользователя|^Рассуждения из истории/.test(label)) return 'История чата';
    if (/^Набранное сообщение|^Сообщение при пустом вводе/.test(label)) return 'Следующее сообщение';
    if (/^Карточка|^Примеры диалогов/.test(label)) return 'Карточка персонажа';
    if (/^Персона пользователя/.test(label)) return 'Персона пользователя';
    if (/^Файл|^Медиа/.test(label)) return 'Вложения';
    if (/^Инструмент|^Вызов инструмента|^Результаты инструментов|^Связи вызовов инструментов|^Схема ответа/.test(label)) return 'Инструменты и формат ответа';
    if (/^Шаблон|^Имена собеседников|^Упаковка|^Префикс|^Продолжение|^Групповой чат/.test(label)) return 'Оформление запроса';
    return 'Прочее';
}

export function captureLeaves(root, prompts = [], parent = '') {
    const leaves = [];
    for (const item of root?.collection ?? []) {
        // Tavern inserts collections at their preset positions. Disabled
        // entries leave holes, which for...of yields as undefined.
        if (!item) continue;
        if (Array.isArray(item.collection)) {
            leaves.push(...captureLeaves(item, prompts, item.identifier));
            continue;
        }
        const promptName = prompts.find(prompt => prompt?.identifier === item.identifier)?.name;
        const roleName = {
            user: 'Ваши сообщения', assistant: 'История ответов',
            system: 'Системные инструкции и вставки', tool: 'Результаты инструментов',
        }[item.role];
        const label = blockLabels[item.identifier] || blockLabels[parent] || promptName || roleName || 'Прочий текст';
        const category = !blockLabels[item.identifier] && !blockLabels[parent] && promptName
            ? 'Пресет' : sourceCategory(label);
        let text;
        if (typeof item.content === 'string') text = item.content;
        else if (Array.isArray(item.content)) {
            text = item.content.filter(part => typeof part?.text === 'string').map(part => part.text).join('\n');
        }
        leaves.push({
            text, label, category, content: structuredClone(item.content),
            tokens: typeof item.getTokens === 'function' ? item.getTokens() : item.tokens,
        });
    }
    return leaves;
}
