/**
 * 预设配置：只引用角色 id 与数量，不包含任何角色行为。
 * 新增角色后，在这里加一行 {id: 'xxx', n: 1} 即可出现在预设里。
 */
export const PRESETS = {
    '9-standard': {
        id: '9-standard',
        name: '9 人标准局',
        seats: 9,
        drawRule: 'city',
        roles: [
            {id: 'wolf', n: 3},
            {id: 'seer', n: 1},
            {id: 'witch', n: 1},
            {id: 'hunter', n: 1},
            {id: 'villager', n: 3}
        ]
    },

    '12-standard': {
        id: '12-standard',
        name: '12 人标准局',
        seats: 12,
        drawRule: 'edge',
        roles: [
            {id: 'wolf', n: 3},
            {id: 'whiteWolfKing', n: 1},
            {id: 'guard', n: 1},
            {id: 'seer', n: 1},
            {id: 'witch', n: 1},
            {id: 'hunter', n: 1},
            {id: 'villager', n: 4}
        ]
    }
};

export function getPreset(id) {
    return PRESETS[id] || null;
}