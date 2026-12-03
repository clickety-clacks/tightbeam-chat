# Writes a phone-camera-like JPEG of about 3 MB: 4032x3024, EXIF orientation 6 and camera make/model.
import io, random, sys
from PIL import Image, ImageFilter
random.seed(7)
width, height = 4032, 3024
small = Image.new('RGB', (126, 95))
small.putdata([(random.randrange(256), random.randrange(256), random.randrange(256)) for _ in range(126 * 95)])
base = small.resize((width, height), Image.BICUBIC)
noise = Image.effect_noise((width, height), 40).convert('RGB')
exif = Image.Exif()
exif[0x0112] = 6
exif[0x010F] = 'Apple'
exif[0x0110] = 'iPhone 15 Pro'
for blend in (0.05, 0.08, 0.12, 0.16, 0.22, 0.3):
    image = Image.blend(base, noise, blend)
    out = io.BytesIO()
    image.save(out, 'JPEG', quality=90, exif=exif.tobytes())
    if out.tell() >= 2_800_000:
        break
open(sys.argv[1], 'wb').write(out.getvalue())
print(sys.argv[1], out.tell(), 'bytes, blend', blend)
