# Spike: binary column + posting-list layout. argv: parquet, gazetteer zip, outdir
import sys,re,os,json,time,zipfile,struct,collections,datetime as dt
import duckdb,numpy as np
T=time.time();pq,gz,out=sys.argv[1:4]
ST={'Alabama':'AL','Alaska':'AK','Arizona':'AZ','Arkansas':'AR','California':'CA','Colorado':'CO','Connecticut':'CT','Delaware':'DE','District of Columbia':'DC','Florida':'FL','Georgia':'GA','Hawaii':'HI','Idaho':'ID','Illinois':'IL','Indiana':'IN','Iowa':'IA','Kansas':'KS','Kentucky':'KY','Louisiana':'LA','Maine':'ME','Maryland':'MD','Massachusetts':'MA','Michigan':'MI','Minnesota':'MN','Mississippi':'MS','Missouri':'MO','Montana':'MT','Nebraska':'NE','Nevada':'NV','New Hampshire':'NH','New Jersey':'NJ','New Mexico':'NM','New York':'NY','North Carolina':'NC','North Dakota':'ND','Ohio':'OH','Oklahoma':'OK','Oregon':'OR','Pennsylvania':'PA','Rhode Island':'RI','South Carolina':'SC','South Dakota':'SD','Tennessee':'TN','Texas':'TX','Utah':'UT','Vermont':'VT','Virginia':'VA','Washington':'WA','West Virginia':'WV','Wisconsin':'WI','Wyoming':'WY','Puerto Rico':'PR'}
codes=set(ST.values());names={k.lower():v for k,v in ST.items()}
gaz=collections.defaultdict(dict)
suf=re.compile(r' (city|town|village|borough|CDP|municipality|urban county|metro(politan)? government.*|consolidated government.*|\(balance\)).*$')
for ln in zipfile.ZipFile(gz).read(zipfile.ZipFile(gz).namelist()[0]).decode('utf-8').splitlines()[1:]:
    f=[x.strip() for x in ln.split('\t')]
    n=suf.sub('',f[3]).lower().split('-')[0].split('/')[0]
    gaz[f[0]].setdefault(n,(float(f[-2]),float(f[-1])))
code_re=re.compile(r'(?:,\s*|-|\bUS-|\(|^|\s)([A-Z]{2})(?=\s*(?:,|$|-|\)|\d{5}|;|\|| US\b| USA\b))')
name_re=re.compile(r'\b('+'|'.join(sorted(map(re.escape,names),key=len,reverse=True))+r')\b',re.I)
c=duckdb.connect();c.execute("set threads=4")
rows=c.execute(f"""select ats_type,url,title,company,coalesce(location,''),coalesce(is_remote,false) or coalesce(workplace_type,'')='remote',workplace_type='hybrid',
 employment_type,coalesce(salary_summary,''),epoch(try_cast(posted_at as timestamptz))::bigint,fetched_at from '{pq}'""").fetchall()
print('loaded',len(rows),round(time.time()-T),flush=True)
cache={};cityvote=collections.defaultdict(collections.Counter)
def parse(loc):
    if loc in cache:return cache[loc]
    s=set();l=loc
    for m in code_re.finditer(l):
        if m[1] in codes:s.add(m[1])
    if not s:
        ms=[names[m[1].lower()] for m in name_re.finditer(l)]
        # "New York, New York": a city that is also a state name still resolves right
        s.update(ms)
    towns=[]
    for part in re.split(r'[;|/]',l):
        parts=[p.strip().lower() for p in re.split(r'[,\-()]',part) if p.strip()]
        for st in (s or ()):
            for p in parts:
                if p in gaz[st] and p not in names or (p in('new york','washington') and p in gaz[st]): towns.append((st,p));break
    cache[loc]=(s,towns);return cache[loc]
for r in rows:
    s,t=parse(r[4])
    if len(s)==1 and t:cityvote[t[0][1]][next(iter(s))]+=1
city={k:v.most_common(1)[0][0] for k,v in cityvote.items() if v.most_common(1)[0][1]>=.9*sum(v.values()) and sum(v.values())>=20}
city['new york city']='NY'
now=max(r[9] for r in rows);base=now-30*86400
W=re.compile(r'[a-z0-9+#]+')
def stem(w):return w[:-1] if len(w)>3 and w.endswith('s') and not w.endswith('ss') else w
def words(t):return {stem(w) for w in W.findall(t.lower().replace("'",''))}
def fnv(s):
    h=2166136261
    for b in s.encode():h=((h^b)*16777619)&0xffffffff
    return h
co=collections.defaultdict(collections.Counter)
for r in rows:
    s,_=parse(r[4])
    if len(s)==1:co[r[3]][next(iter(s))]+=1
home={k:v.most_common(1)[0][0] for k,v in co.items() if sum(v.values())>=20 and v.most_common(1)[0][1]>=.95*sum(v.values())}
inf=0;multi=collections.Counter()
P=collections.defaultdict(list);un=0;tcount=0
for i,r in enumerate(rows):
    s,t=parse(r[4])
    if not s:
        k=re.split(r'[,(\-]',r[4])[0].strip().lower()
        if k in city:s={city[k]};t=[(city[k],k)] if k in gaz[city[k]] else []
    multi[min(len(s),12)]+=1
    if not s and r[3] in home and not re.fullmatch(r'(?i)\s*(us|usa|united states.*|remote.*|)\s*',r[4]):s={home[r[3]]};inf+=1
    ps=set(s)
    if r[5] or 'remote' in r[4].lower() or 'remote' in r[2].lower():ps.add('REMOTE')
    if not ps:ps={'XX'};un+=1
    for p in ps:P[p].append((i,next((x[1] for x in t if x[0]==p),'')))
print('partitioned',{k:len(v) for k,v in sorted(P.items(),key=lambda x:-len(x[1]))[:60]},'unplaced',un,'inferred',inf,'states per row',sorted(multi.items()),round(time.time()-T),flush=True)
TY={'FULL_TIME':1,'PART_TIME':2,'CONTRACT':3,'TEMPORARY':4,'INTERN':5};NB=16;CH=200
os.makedirs(out,exist_ok=True);nf=0;tot=0;big=(0,'')
def w(path,b):
    global nf,tot,big
    os.makedirs(os.path.dirname(f'{out}/{path}'),exist_ok=True);open(f'{out}/{path}','wb').write(b);nf+=1;tot+=len(b);big=max(big,(len(b),path))
def key(t):
    h=re.split(r'[,(\-–|/:]',t.lower())[0];ws=[stem(x) for x in W.findall(h)];return (ws[-1] if ws else '',' '.join(ws))
for p,lst in P.items():
    lst.sort(key=lambda x:(key(rows[x[0]][2]),-rows[x[0]][9]))
    n=len(lst);hrs=np.zeros(n,'<u2');pl=np.zeros(n,'<u2');fl=np.zeros(n,'u1');em=np.zeros(n,'<u4')
    places={'':0};emps={};post=collections.defaultdict(list);lines=[]
    for k,(i,t) in enumerate(lst):
        r=rows[i];hrs[k]=max(0,(r[9]-base)//3600);pl[k]=places.setdefault(t,len(places));em[k]=emps.setdefault((r[3] or '').strip(),len(emps))
        fl[k]=TY.get(r[7],0)|(8 if r[5] else 0)|(16 if r[6] else 0)|(32 if r[9]%86400==0 else 0)
        for x in words(r[2]):post[x].append(k)
        lines.append(json.dumps([r[2],r[3],r[4],r[9],r[8],r[0],r[1]],ensure_ascii=False,separators=(',',':')))
    ph=np.array([fnv(q) for q in places],'<u4');co=np.array([gaz[p].get(q,(0,0)) if q else (0,0) for q in places],'<f4')
    w(f'c/{p}.bin',struct.pack('<II',n,len(places))+ph.tobytes()+co.tobytes()+em.tobytes()+hrs.tobytes()+pl.tobytes()+fl.tobytes())
    B=[[] for _ in range(NB)]
    for x,v in post.items():B[fnv(x)%NB].append((x,v))
    for b,vs in enumerate(B):
        ent=sorted((fnv(x),v) for x,v in vs);off=0;H=[];O=[0];ar=[]
        assert len({e[0] for e in ent})==len(ent),'hash collision'
        for h,v in ent:H.append(h);off+=len(v);O.append(off);ar.append(np.array(v,'<u4'))
        w(f'w/{p}/{b}.bin',struct.pack('<I',len(H))+np.array(H,'<u4').tobytes()+np.array(O,'<u4').tobytes()+(np.concatenate(ar).tobytes() if ar else b''))
    for a in range(0,n,CH):
        bl=[x.encode() for x in lines[a:a+CH]];of=np.cumsum([0]+[len(x) for x in bl]).astype('<u4')
        w(f'r/{p}/{a//CH}.bin',struct.pack('<I',len(bl))+of.tobytes()+b''.join(bl))
print('files',nf,'MB',tot//1000000,'biggest',big,'sec',round(time.time()-T))
