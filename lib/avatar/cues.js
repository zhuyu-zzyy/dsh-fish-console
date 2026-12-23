import { idleScenes, sceneExpressions } from './scenes.js';

export const cueTool = 'fish_avatar_cue';
export const emotionIds = ['neutral', 'happy', 'curious', 'thinking', 'surprised', 'confused', 'sad'];
export const actionIds = ['nod', 'listen', 'ponder', 'blink', 'turn', 'glance'];
export function parseCue(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  if (Object.keys(args).some((k) => !['emotion', 'action', 'progress', 'idleScene', 'idleExpression'].includes(k))) return null;
  const { emotion, action, progress } = args;
  // A stale scene hint must not suppress the rest of a valid tool result.
  const idleScene = typeof args.idleScene === 'string' && Object.hasOwn(idleScenes, args.idleScene)
    ? args.idleScene : undefined;
  const idleExpression = idleScene && args.idleExpression;
  if (emotion !== undefined && !emotionIds.includes(emotion)) return null;
  if (action !== undefined && !actionIds.includes(action)) return null;
  if (progress !== undefined && (typeof progress !== 'string' || progress.length > 100)) return null;
  if (idleExpression !== undefined && (typeof idleExpression !== 'string' ||
      !Object.hasOwn(sceneExpressions, idleExpression) || idleScenes[idleScene].expression !== idleExpression)) return null;
  if (!emotion && !action && !progress?.trim() && !idleScene) return null;
  return { emotion, action, progress: progress?.trim(), idleScene, idleExpression };
}
