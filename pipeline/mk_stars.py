import numpy as np,csv,json,os
a0,d0,W=[np.radians(v) for v in (269.9949,66.5392,38.3213)]
Rz=lambda t:np.array([[np.cos(t),np.sin(t),0],[-np.sin(t),np.cos(t),0],[0,0,1]])
Rx=lambda t:np.array([[1,0,0],[0,np.cos(t),np.sin(t)],[0,-np.sin(t),np.cos(t)]])
M=Rz(W)@Rx(np.pi/2-d0)@Rz(np.pi/2+a0)
eq=lambda ra,dec:np.array([np.cos(dec)*np.cos(ra),np.cos(dec)*np.sin(ra),np.sin(dec)])
print('pole check',M@eq(a0,d0))
S=[]
for r in csv.DictReader(open('hyg.csv')):
    if r['id']=='0' or r['proper']=='Sol' or float(r['dist'] or 1)==0: continue
    if r['mag']=='' : continue
    m=float(r['mag'])
    if m>7.5: continue
    ci=float(r['ci']) if r['ci'].strip() else 0.6
    v=M@eq(np.radians(float(r['ra'])*15),np.radians(float(r['dec'])))
    S.append((m,v[0],v[1],v[2],ci,r['proper']))
S.sort(key=lambda s:s[0])
arr=np.array([[s[1],s[2],s[3],s[0],s[4]] for s in S],dtype='<f4')
arr.tofile('/home/claude/data/stars.bin')
json.dump({"count":len(S),"stride":5,"fields":["x","y","z","mag","ci"],"maxMag":7.5},open('/home/claude/data/stars_meta.json','w'))
print(len(S),os.path.getsize('/home/claude/data/stars.bin'),'missing ci',sum(1 for s in S if s[4]==0.6))
for n in ['Sirius','Vega','Polaris','Canopus']:
    for s in S:
        if s[5]==n: print(n,np.round(s[1:4],4),'mag',s[0])
