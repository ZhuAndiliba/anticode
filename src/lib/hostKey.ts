// 主机别名可能与 Solid store 的保留键或原型属性重名，编码后再作为 store 键。
export const hostKey = (alias: string) => JSON.stringify(alias);
