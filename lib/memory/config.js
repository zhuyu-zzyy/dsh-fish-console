import fs from 'node:fs';
import path from 'node:path';
import { sessionKey, workspacePath } from '../paths.js';
import { normalizeSemanticSettings } from './semantic.js';

export const defaultMemoryConfig = () => ({ version: 1, enabled: false, bindings: [] });
function exact(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`${label}格式无效`);
}
function id(value, label) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${label}无效`);
  return value;
}
// A separate, opt-in configuration: loading this module never upgrades the
// existing console settings, old memory plugin, or any conversation records.
export function cleanMemoryConfig(raw) {
  exact(raw, ['version', 'enabled', 'bindings', 'companionEnabled', 'extraction', 'semantic'], '记忆配置');
  if (raw.companionEnabled !== undefined && typeof raw.companionEnabled !== 'boolean') throw new Error('陪伴记忆开关无效');
  if (raw.version !== 1 || typeof raw.enabled !== 'boolean' || !Array.isArray(raw.bindings) || raw.bindings.length > 1000) throw new Error('记忆配置版本或格式无效');
  const bindings = raw.bindings.map(row => {
    exact(row, ['sessionId', 'kind', 'roleId', 'principalId', 'spaceId', 'workspace'], '记忆绑定');
    if (!['companion', 'work'].includes(row.kind)) throw new Error('记忆类型须为 companion 或 work');
    const sessionId = sessionKey(id(row.sessionId, '会话标识'));
    if (!sessionId) throw new Error('会话标识无效');
    const workspace = workspacePath(row.workspace);
    if (!workspace) throw new Error('记忆绑定需要绝对工作区路径');
    return { sessionId, kind: row.kind, roleId: id(row.roleId, '角色标识'), principalId: id(row.principalId, '使用者标识'), spaceId: id(row.spaceId, '记忆空间标识'), workspace };
  });
  if (new Set(bindings.map(row => row.sessionId)).size !== bindings.length) throw new Error('一间会话只能绑定一个记忆空间');
  let extraction;
  if (raw.extraction !== undefined) {
    exact(raw.extraction, ['enabled', 'maxPerTurn', 'maxPerDay', 'strategy', 'reasoning'], '自动提取设置');
    const { enabled, maxPerTurn = 3, maxPerDay = 20 } = raw.extraction;
    if (typeof enabled !== 'boolean' || !Number.isSafeInteger(maxPerTurn) || maxPerTurn < 1 || maxPerTurn > 5
      || !Number.isSafeInteger(maxPerDay) || maxPerDay < 1 || maxPerDay > 100) throw new Error('自动提取开关或额度无效');
    extraction = { enabled, maxPerTurn, maxPerDay };
    // Omission preserves the existing configuration hash and legacy behavior.
    // Structured source buffering always requires an explicit opt-in.
    if (raw.extraction.strategy !== undefined) {
      if (!['legacy', 'events'].includes(raw.extraction.strategy)) throw new Error('自动提取方式无效');
      extraction.strategy = raw.extraction.strategy;
    }
    if (raw.extraction.reasoning !== undefined) {
      if (!['inherit', 'off'].includes(raw.extraction.reasoning)) throw new Error('提取时的思考模式无效');
      extraction.reasoning = raw.extraction.reasoning;
    }
  }
  return { version: 1, enabled: raw.enabled, bindings, ...(raw.companionEnabled === undefined ? {} : { companionEnabled: raw.companionEnabled }), ...(extraction ? { extraction } : {}),
    ...(raw.semantic === undefined ? {} : { semantic: normalizeSemanticSettings(raw.semantic) }) };
}
export function memoryPaths(home, profile) {
  if (typeof profile !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(profile) || ['.', '..'].includes(profile)) throw new Error('DSH profile 标识无效');
  const directory = path.join(home, 'fish-console', 'memory', profile);
  return { directory, configFile: path.join(directory, 'config.json'), databaseFile: path.join(directory, 'memory.sqlite') };
}
export function loadMemoryConfig(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 1048576) throw new Error('记忆配置文件过大或格式无效');
    return { config: cleanMemoryConfig(JSON.parse(fs.readFileSync(file, 'utf8'))), error: null };
  } catch (error) {
    if (error.code === 'ENOENT') return { config: defaultMemoryConfig(), error: null };
    return { config: defaultMemoryConfig(), error: '记忆配置读取失败，已停止新记忆访问' };
  }
}
