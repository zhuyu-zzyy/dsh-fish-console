// Two adjacent source clauses: an outstanding purchase and the named person's
// confirmation it awaits. Both extraction and recall use the same captures.
const objectStatus = /^([\p{Script=Han}]{0,8}(?:票|房间|客房|车位|座位|席位))(?:还没(?:有)?|尚未|仍未)(?:买|购买|订|预订|预定|订购|预留)(?:好)?[，,]$/u;
const waitToBook = /^(?:我|我们)?等(?:待)?([\p{Script=Han}]{2,5}?)(?:明确)?确认((?:是否|能否)(?:参加|出席|同行|到场))(?:之|以)?后(?:我|我们)?(?:再|才)(?:预订|预定|购买|买|订购|订)(票)?[。.!！]$/u;
const unnamed = /[他她它谁或与和及们]|对方|大家|有人|有人会|对面|本人|是否|那位|这位|另/u;

export function bookingConfirmation(progress,wait) {
  const object=objectStatus.exec(progress.trim())?.[1];
  const match=waitToBook.exec(wait.trim());
  if (!object || !match || unnamed.test(match[1]) || (match[3] && !object.endsWith('票'))) return null;
  return {object,person:match[1],question:match[2]};
}
