"""Build QA contact sheets from native snapshots and check the standing-face palette."""
import json
import math
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageStat

OUT=Path(__file__).resolve().parents[2]/"docs/evidence/emotion-stage4"
FONT=ImageFont.truetype("/System/Library/Fonts/STHeiti Light.ttc",18)
NAMES={"happy":"开心","gentle":"温柔","calm":"平静","excited":"兴奋","shy":"害羞","surprised":"惊喜","curious":"好奇","proud":"得意",
       "worried":"关切","sad":"难过","disappointed":"失落","angry":"生气","resigned":"无奈","sleepy":"困倦","lazy":"慵懒","natural":"自然",
       "main":"聊天立姿","swing":"荡秋千","eat_rice":"吃白米饭","sleep":"躺床睡觉"}


def label(sheet,x,y,text):
    ImageDraw.Draw(sheet).text((x,y),text,font=FONT,anchor="mm",fill="#1d3937")


def palettes():
    scenes=[("complexion-before","立姿 · 调整前",(161,267,325,383),[(195,345),(244,343),(295,345)]),
            ("complexion-after","立姿 · 调整后",(161,267,325,383),[(195,345),(244,343),(295,345)]),
            ("scene-swing","秋千 · 原版",(174,279,315,368),[(204,340),(245,340),(283,340)]),
            ("scene-eat_rice","白米饭 · 原版",(164,244,322,357),[(198,300),(242,302),(283,300)])]
    sheet=Image.new("RGB",(848,202),"#f2f4f5")
    samples={}
    for i,(key,title,box,points) in enumerate(scenes):
        im=Image.open(OUT/(key+".png")).convert("RGBA")
        samples[key]=[list(map(round,ImageStat.Stat(im.convert("RGB").crop((x-2,y-2,x+3,y+3))).median)) for x,y in points]
        crop=im.crop(box)
        scale=min(197/crop.width,148/crop.height)
        crop=crop.resize((round(crop.width*scale),round(crop.height*scale)),Image.Resampling.LANCZOS)
        sheet.paste(crop,(i*212+(212-crop.width)//2,(160-crop.height)//2),crop)
        label(sheet,i*212+106,180,title)
    sheet.save(OUT/"complexion-comparison.png")
    images=[Image.open(OUT/("complexion-"+x+".png")).convert("RGBA") for x in ("before","after")]
    layers=[Image.alpha_composite(Image.new("RGBA",im.size,"#f2f4f5"),im).convert("RGB") for im in images]
    rgb=ImageChops.difference(*layers)
    # The Pet HUD above y=95 can independently show or fade a reconnect notice.
    rgb.paste((0,0,0),(0,0,rgb.width,95))
    mask=ImageChops.lighter(ImageChops.lighter(rgb.getchannel("R"),rgb.getchannel("G")),rgb.getchannel("B")).point(lambda n:255 if n>3 else 0)
    bbox=mask.getbbox()
    assert bbox and bbox[0]>=160 and bbox[1]>=245 and bbox[2]<=327 and bbox[3]<=380,bbox
    for target in ("scene-swing","scene-eat_rice"):
        before=sum(math.dist(a,b) for a,b in zip(samples["complexion-before"],samples[target]))
        after=sum(math.dist(a,b) for a,b in zip(samples["complexion-after"],samples[target]))
        assert after<before,(target,before,after)
    (OUT/"complexion-samples.json").write_text(json.dumps({"rgb_5x5_medians":samples,"delta_bbox_at_3":bbox},indent=2)+"\n")


def contact_sheets():
    data=json.loads((OUT/"native.json").read_text())
    for stem,content,width,height in (("face",data["faces"],228,240),("scene",data["scenes"],252,260)):
        sheet=Image.new("RGB",(4*width,math.ceil(len(content)/4)*height),"#f2f4f5")
        for i,name in enumerate(content):
            im=Image.open(OUT/(stem+"-"+name+".png")).convert("RGBA")
            im=im.crop(im.getchannel("A").getbbox())
            im.thumbnail((width-10,height-36))
            x,y=(i%4)*width,(i//4)*height
            sheet.paste(im,(x+(width-im.width)//2,y+4),im)
            label(sheet,x+width//2,y+height-15,NAMES[name])
        sheet.save(OUT/(stem+"-sheet.jpg"),quality=91)


if __name__=="__main__":
    palettes()
    contact_sheets()
