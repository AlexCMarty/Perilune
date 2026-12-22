"""Quicklook of each cube face from the level-7 atlases. Writes face0.png to face5.png here."""
import os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'pipeline'))
import numpy as np
from PIL import Image
import kaguya as k
OUT = os.path.join(k.BUILD, 'out', 't')
for face in range(6):
    m = np.zeros((16*96, 16*96), np.uint8)
    for bx in range(16):
        for by in range(16):
            im = Image.open(f'{OUT}/d/{face}_{bx}_{by}.webp').convert('L')
            m[(15-by)*96:(16-by)*96, bx*96:(bx+1)*96] = np.asarray(im.resize((96, 96), Image.BOX))
    Image.fromarray(m).save(os.path.join(HERE, f'face{face}.png'))
