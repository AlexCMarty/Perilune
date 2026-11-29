import shapefile,collections,json,os
r=shapefile.Reader('/home/claude/src/names/MOON_nomenclature_center_pts',encoding='utf-8')
rs=[x.as_dict() for x in r.records()]
LARGE={'Mare, maria','Oceanus, oceani','Lacus, lacūs','Sinus, sinūs','Palus, paludes','Planitia, planitiae','Albedo Feature'}
exT=collections.Counter(); exN=collections.defaultdict(list); keep=[]
drop_appr=0
for x in rs:
    if x['approval']!='Adopted by IAU': drop_appr+=1; continue
    t=x['type']; o=x['origin'] or ''
    why=None
    if t=='Astronaut-named features': why=t
    elif t=='Statio': why=t
    elif 'landing' in o.lower() and t!='Crater, craters' and t!='Satellite Feature': why=t+' (landing-site origin)'
    if why: exT[why]+=1; exN[why].append(x['name']); continue
    keep.append(x)
types=sorted({x['type'] for x in keep}); ti={t:i for i,t in enumerate(types)}
rows=[]; fixed=[]
for x in keep:
    d=x['diameter'] or 0
    if d<=0:
        d=20 if x['type'] in LARGE else 1; fixed.append(x['name'])
    lon=((x['center_lon']+180)%360)-180
    rows.append([x['name'].strip(),x['clean_name'].strip(),round(x['center_lat'],4),round(lon,4),round(d,2),ti[x['type']]])
rows.sort(key=lambda r:-r[4])
json.dump({"fields":["name","ascii","lat","lon","diam_km","type"],"types":types,"rows":rows},open('/home/claude/data/names.json','w'),ensure_ascii=False,separators=(',',':'))
print('rows',len(rows),'dropped unapproved',drop_appr,'size',os.path.getsize('/home/claude/data/names.json'))
print(collections.Counter(types[r[5]] for r in rows))
print('excluded',dict(exT)); 
for k,v in exN.items(): print(k,v[:15])
print('diam fixed',fixed)
for n in ['Tycho','Copernicus','Mons Huygens','Mare Imbrium','Oceanus Procellarum','Tycho A']:
    print([r for r in rows if r[0]==n])
