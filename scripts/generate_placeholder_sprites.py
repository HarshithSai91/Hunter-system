"""
Generate placeholder PNGs for HAPPY and SLEEPING expressions.

These match the visual style of the chibi-demon PNGs we already copied for
IDLE / FOCUSED / SAD / ANGRY: a centered character silhouette on a soft
background. They are intentionally simple — real Solo Leveling art will
replace them in v4 once Tensor.Art generates proper sprites.
"""

from PIL import Image, ImageDraw, ImageFont
import os

OUT = os.path.join(os.path.dirname(__file__), "..", "assets", "expressions")
SIZE = 320  # same canvas size as the chibi PNGs (we scale on render)

def draw_happy(path):
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # Soft warm background glow
    d.ellipse([40, 40, SIZE - 40, SIZE - 40], fill=(255, 220, 100, 60))
    # Round head
    d.ellipse([100, 80, 220, 200], fill=(255, 200, 80, 255), outline=(120, 80, 30, 255), width=3)
    # Big smile
    d.arc([120, 130, 200, 200], start=20, end=160, fill=(120, 60, 20, 255), width=4)
    # Eyes (closed-happy ^ ^)
    d.arc([125, 115, 145, 135], start=200, end=340, fill=(60, 30, 10, 255), width=3)
    d.arc([175, 115, 195, 135], start=200, end=340, fill=(60, 30, 10, 255), width=3)
    # Cheek blush
    d.ellipse([110, 155, 130, 170], fill=(255, 120, 120, 180))
    d.ellipse([190, 155, 210, 170], fill=(255, 120, 120, 180))
    img.save(path)

def draw_sleeping(path):
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # Dim cool background
    d.ellipse([40, 40, SIZE - 40, SIZE - 40], fill=(80, 80, 160, 50))
    # Round head
    d.ellipse([100, 80, 220, 200], fill=(100, 100, 160, 255), outline=(40, 40, 80, 255), width=3)
    # Closed eyes (lines)
    d.line([120, 130, 140, 130], fill=(20, 20, 40, 255), width=3)
    d.line([180, 130, 200, 130], fill=(20, 20, 40, 255), width=3)
    # Small relaxed mouth
    d.arc([145, 150, 175, 175], start=20, end=160, fill=(20, 20, 40, 255), width=2)
    # "Zzz" marks
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 22)
    except OSError:
        font = ImageFont.load_default()
    d.text((230, 60), "z", fill=(200, 200, 255, 230), font=font)
    d.text((255, 35), "Z", fill=(220, 220, 255, 240), font=font)
    d.text((285, 15), "Z", fill=(240, 240, 255, 250), font=font)
    img.save(path)

if __name__ == "__main__":
    draw_happy(os.path.join(OUT, "happy", "frame_001.png"))
    draw_sleeping(os.path.join(OUT, "sleeping", "frame_001.png"))
    # Generate a 4-frame walking placeholder by hue-shifting the happy sprite.
    # For v1 this proves the frame-cycler works; v4 replaces with real walking art.
    for i in range(2, 5):
        from PIL import ImageEnhance
        happy_path = os.path.join(OUT, "happy", "frame_001.png")
        img = Image.open(happy_path)
        enhancer = ImageEnhance.Brightness(img)
        shifted = enhancer.enhance(0.85 + 0.1 * (i % 3))
        shifted.save(os.path.join(OUT, "walking", f"frame_00{i}.png"))
    print("generated happy + sleeping + 4 walking frames")
