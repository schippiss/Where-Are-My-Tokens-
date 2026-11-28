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
        let text;
        if (typeof item.content === 'string') text = item.content;
        else if (Array.isArray(item.content)) {
            text = item.content.filter(part => typeof part?.text === 'string').map(part => part.text).join('\n');
        }
        leaves.push({
            text, label, content: structuredClone(item.content),
            tokens: typeof item.getTokens === 'function' ? item.getTokens() : item.tokens,
        });
    }
    return leaves;
}
