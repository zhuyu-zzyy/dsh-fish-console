export const topics = {
  fish: {
    label: '小肥鱼的日常',
    questions: [
      '今天我想给秋千换个名字。你觉得叫「晃悠悠」好，还是叫「海上秋千」好？',
      '如果给我的大白碗画个小图案，你会选一颗星星，还是一条歪歪的小鱼？',
      '给你出个小选择。今天想听我编个两句话的故事，还是一起猜个谜？',
      '我给自己想了个新动作。你觉得小鱼打哈欠的时候，会吐出几个泡泡？',
    ],
  },
  drawing: {
    label: '画画',
    questions: [
      '想玩个一分钟的画画挑战吗？你出一种动物，我给它加一个奇怪的小道具。',
      '假如今天只能用两种颜色画海，你想挑哪两种？',
      '我想画一只坐秋千的企鹅。你觉得该给它画围巾，还是一顶帽子？',
    ],
  },
  music: {
    label: '音乐',
    questions: [
      '如果给今天配一首背景音乐，你会选轻快一点的，还是安静一点的？',
      '有没有一首歌，光听前奏你就会想跟着哼？',
      '如果小鱼荡秋千也有配乐，你觉得该用吉他，还是钢琴？',
    ],
  },
  food: {
    label: '美食',
    questions: [
      '如果给一碗热米饭配一道菜，你今天会选什么？',
      '想玩个点菜小游戏吗？你出一种食材，我来想一道菜。',
      '假如周末的小店只卖一道拿手菜，你想让它卖什么？',
    ],
  },
};

export function chooseQuestion(selected, history) {
  const candidates = selected.flatMap((key) => topics[key].questions);
  // Least recently used first. Rotate even when the user chooses just one topic.
  return candidates.reduce(
    (best, text) => (!best || (history.get(text) || 0) < (history.get(best) || 0) ? text : best),
    null,
  );
}

const clockMinutes = (value) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
export function inWindow(now, start, end) {
  const date = new Date(now),
    current = date.getHours() * 60 + date.getMinutes();
  const lo = clockMinutes(start),
    hi = clockMinutes(end);
  return lo === hi || (lo < hi ? current >= lo && current < hi : current >= lo || current < hi);
}
export function dayKey(now) {
  const d = new Date(now);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
}
