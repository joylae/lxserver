const aliases = new Map(Object.entries({
    jaychou: '周杰伦', jjlin: '林俊杰', vae: '许嵩', mayday: '五月天', gem: '邓紫棋',
    'gem邓紫棋': '邓紫棋', jokexue: '薛之谦', jokerxue: '薛之谦', silencewang: '汪苏泷',
    charlieshen: '周深', janezhang: '张靓颖', nanquanmama: '南拳妈妈'
}));

function artist(name) {
    const key = String(name || '').normalize('NFKC').toLowerCase().replace(/[.\s·]/g, '');
    return aliases.get(key) || key;
}

module.exports = artist;
