"""A closed vocabulary for optional expression. No event text or role instructions enter here."""
from app.context_engine.tokenizer import upper_estimate
from app.schemas.emotion import Snapshot

LIMIT = 280
MOODS = {"cheerful":"开心","quiet":"安静","lively":"活跃","subdued":"低落","settled":"平稳"}
EXPRESSIONS = dict(zip(("happy gentle calm excited shy surprised curious proud worried sad disappointed angry resigned sleepy lazy natural").split(),
                       "开心 温柔 平静 兴奋 害羞 惊讶 好奇 得意 关切 难过 失落 生气 无奈 困倦 慵懒 自然".split(), strict=True))
STYLE = dict(zip(EXPRESSIONS, "轻快 体贴 从容 明快 含蓄 惊喜 探询 自信 温和 安静 克制 克制 平和 轻缓 悠闲 自然".split(), strict=True))


def message(view: Snapshot | None, *, shared_mood=None):
    if shared_mood is None:
        return local_message(view)
    # A shared topic can carry a coarse mood only. The current room owns all immediate reactions.
    reaction = f'，此刻{EXPRESSIONS[view.immediate]}，措辞{STYLE[view.expression]}' if view else ''
    item = {'role':'system','content':f'选定话题延续的心情：{MOODS[shared_mood]}{reaction}。只调整语气，遵循角色、事实、权限及任务要求。'}
    return item, upper_estimate([item]) - 16


def local_message(view: Snapshot):
    energy = "较低" if view.energy < 35 else "充沛" if view.energy >= 70 else "适中"
    content = (f"小鱼的模拟表达倾向：整体{MOODS[view.mood]}，即时{EXPRESSIONS[view.immediate]}，"
               f"活力{energy}，措辞{STYLE[view.expression]}。仅影响语气。遵循原人设、权限、事实和任务要求；无需说明状态。")
    item = {"role": "system", "content": content}
    cost = upper_estimate([item]) - 16
    if cost > LIMIT:
        raise ValueError("Expression context exceeds allocation")
    return item, cost
