import { createHash } from 'node:crypto';
import { confirmationAction, personalValue } from './confirmation.js';

// Both directions use the same closed vocabulary. Source strings, names, model
// completions and research records can never become arbitrary answer text.
const groups = {
  communication: ['先看文字', '文字沟通', '语音沟通', '简短回复', '详细说明', '分点说明'],
  food: [
    '清淡口味',
    '辣味',
    '酸味',
    '甜食',
    '面食',
    '米饭',
    '饺子',
    '苹果',
    '香蕉',
    '草莓',
    '豆浆',
    '绿茶',
    '红茶',
    '咖啡',
    '牛奶',
  ],
  hobby: ['阅读', '游泳', '画画', '摄影', '跑步', '徒步', '听音乐', '弹琴', '烘焙', '园艺', '观鸟'],
  habit: ['早睡', '早起', '午休', '散步', '晨跑', '睡前阅读', '饭后散步', '喝温水'],
  preference: ['安静的环境', '暖色', '冷色', '自然光'],
};
const typeOf = new Map(Object.entries(groups).flatMap(([kind, values]) => values.map((v) => [v, kind])));

const digest = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const parseConfirmation = (text) => confirmationAction(text, typeOf);
export const confirmedId = (scopeKey, user, writer, epoch, source, confirmation, item, proof) =>
  digest([
    'companion-confirmed-v1',
    scopeKey,
    user,
    writer,
    epoch,
    source,
    confirmation,
    item.kind,
    item.value,
    item.quote,
    item.offset,
    proof,
  ]);
export function approvedValue(id, key, user, writer, epoch, source, confirmation, kind, value, quote, offset, proof) {
  const item = personalValue(quote, typeOf);
  if (
    !item ||
    item.kind !== kind ||
    item.value !== value ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !source ||
    !confirmation ||
    source === confirmation ||
    !/^[a-f0-9]{64}$/u.test(proof)
  )
    return 0;
  return Number(
    id === confirmedId(key, user, writer, epoch, source, confirmation, { kind, value, quote, offset }, proof)
  );
}
