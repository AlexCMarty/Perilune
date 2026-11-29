import os, io, zlib, struct, sys, numpy as np
from PIL import Image
from multiprocessing import Pool
from sample import BUILD
SRC=os.path.join(BUILD, 'tiles'); OUT=os.path.join(BUILD, 'out', 't')
P=384; G=129
def layout(kind):
    # returns (cols, rows, list of (L, dx, dy, cx, cy)) relative coords
    if kind=='base':
        cells=[]
        for f in range(6):
            cells.append((0,f,0,0,f,0))
            for y in range(2):
                for x in range(2): cells.append((1,f,x,y,f,1+x+2*y))
        return 6,5,cells
    if kind=='l2': return 4,4,[(2,None,x,y,x,3-y) for y in range(4) for x in range(4)]
    if kind=='a':
        c=[(4,None,x,y,x,7-y) for y in range(8) for x in range(8)]
        c+=[(3,None,x,y,8+x,3-y) for y in range(4) for x in range(4)]
        return 12,8,c
    return 8,8,[(None,None,x,y,x,7-y) for y in range(8) for x in range(8)]
def png_gray(arr):
    h,w=arr.shape
    raw=b''.join(b'\x00'+arr[r].tobytes() for r in range(h))
    def chunk(t,d): return struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d)&0xffffffff)
    return b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',w,h,8,0,0,0,0))+chunk(b'IDAT',zlib.compress(raw,9))+chunk(b'IEND',b'')
def job(spec):
    kind,f,X,Y,name=spec
    cols,rows,cells=layout(kind)
    img=np.zeros((rows*P,cols*P),np.uint8); dem=np.zeros((rows*2*G,cols*G),np.uint8)
    for (L,ff,dx,dy,cx,cy) in cells:
        if kind=='base': tf,tx,ty,tL=ff,dx,dy,L
        elif kind=='l2': tf,tL,tx,ty=f,2,dx,dy
        elif kind=='a': tf,tL=f,L; s=L-1; tx=(X<<s)+dx; ty=(Y<<s)+dy
        elif kind=='b': tf,tL,tx,ty=f,5,(X<<3)+dx,(Y<<3)+dy
        else: tf,tL,tx,ty=f,6,(X<<3)+dx,(Y<<3)+dy
        p=f'{SRC}/{tL}/{tf}/{tx}_{ty}'
        img[cy*P:(cy+1)*P, cx*P:(cx+1)*P]=np.asarray(Image.open(p+'.webp').convert('L'))
        pl=np.frombuffer(zlib.decompress(open(p+'.dem','rb').read()),np.uint8).reshape(2*G,G)
        dem[cy*2*G:(cy+1)*2*G, cx*G:(cx+1)*G]=pl
    b=io.BytesIO(); Image.fromarray(img,'L').save(b,'WEBP',quality=85,method=5)
    open(f'{OUT}/{name}.webp','wb').write(b.getvalue())
    open(f'{OUT}/{name}.png','wb').write(png_gray(dem))
    return len(b.getvalue())
if __name__=='__main__':
    specs=[('base',0,0,0,'base')]+[('l2',f,0,0,f'l2/{f}') for f in range(6)]
    specs+=[('a',f,x,y,f'a/{f}_{x}_{y}') for f in range(6) for y in range(2) for x in range(2)]
    specs+=[('b',f,x,y,f'b/{f}_{x}_{y}') for f in range(6) for y in range(4) for x in range(4)]
    specs+=[('c',f,x,y,f'c/{f}_{x}_{y}') for f in range(6) for y in range(8) for x in range(8)]
    os.system(f'rm -rf {OUT}; mkdir -p {OUT}/l2 {OUT}/a {OUT}/b {OUT}/c')
    with Pool(2) as pool: r=pool.map(job,specs,chunksize=4)
    print('bundles',len(specs),'webp MB %.1f'%(sum(r)/1e6))
