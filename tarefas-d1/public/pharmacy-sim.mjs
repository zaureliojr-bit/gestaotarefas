// Simulação isolada: um turno por dia, 8h efetivas, intervalo de 60 min.
export const stores = ["Prudente","Menezes","Oliveira"];
export const days = ["Seg","Ter","Qua","Qui","Sex","Sáb","Dom"];
export function simulate(volantes=2, rotation=0, flexible=true, permissions=null) {
 if (![1,2,3].includes(volantes)) throw new Error("Quantidade inválida");
 const people = stores.flatMap((store,i)=>[0,1].map(side=>({name:store+" "+(side?"Fechamento":"Abertura"),store:i,side}))).concat(Array.from({length:volantes},(_,i)=>({name:"Folguista "+(i+1),store:-1})));
 const allowed=(p,s)=> (p>=6 || flexible || people[p].store===s) && (permissions===null || permissions[p]?.includes(s));
 const slots=stores.flatMap((_,store)=>[0,1].map(side=>({store,side})));
 let seed=1234567+rotation,best=null;
 const rand=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed/4294967296*n)};
 const pair=()=>{let a=rand(7),b=rand(6);if(b>=a)b++;return [a,b]};
 const min=t=>Number(t.slice(0,2))*60+Number(t.slice(3));
 for(let trial=0;trial<1800;trial++){
  const rests=people.map(()=>pair()),grid=people.map(()=>Array(7).fill(null)),gaps=[];
  let penalty=0,failed=false;
  for(let d=0;d<7;d++){
   const active=people.map((_,i)=>i).filter(i=>!rests[i].includes(d));
   const ok=(i,slot)=>{const prev=d?grid[i][d-1]:null;return allowed(i,slot.store)&&(!prev||1440+min(times(d,slot.side)[0])-min(times(d-1,prev.side)[1])>=660)};
   const cost=(i,slot)=>i>=6?0:people[i].store===slot.store?(people[i].side===slot.side?0:1):5;
   // Dynamic programming over used people: maximize covered slots then prefer home branch.
   let states=new Map([[0,{cost:0,assign:[]}]]);
   for(const slot of slots){
    const next=new Map();
    const add=(mask,v)=>{if(!next.has(mask)||next.get(mask).cost>v.cost)next.set(mask,v)};
    for(const [mask,v] of states){
     add(mask,{cost:v.cost+(d===6?550:850),assign:[...v.assign,-1]});
     for(const i of active)if(!(mask&(1<<i))&&ok(i,slot))add(mask|(1<<i),{cost:v.cost+cost(i,slot),assign:[...v.assign,i]});
    }
    states=next;
   }
   let winner=null;
   for(const [mask,v] of states){
    const extras=active.filter(i=>!(mask&(1<<i))).map(i=>({i,slot:slots.filter(s=>ok(i,s)).sort((a,b)=>cost(i,a)-cost(i,b))[0]}));
    if(extras.some(e=>!e.slot))continue;
    const total=v.cost+extras.reduce((a,e)=>a+cost(e.i,e.slot),0);
    if(!winner||total<winner.total)winner={...v,extras,total};
   }
   if(!winner){failed=true;break;}
   winner.assign.forEach((i,k)=>{if(i<0)gaps.push({day:d,...slots[k]});else grid[i][d]=slots[k]});
   for(const {i,slot} of winner.extras)grid[i][d]={...slot,extra:true};
   penalty+=winner.total;
  }
  if(failed)continue;
  for(let p=0;p<people.length;p++){
   const a=grid[p][6],b=grid[p][0];
   if(a&&b&&1440+min(times(0,b.side)[0])-min(times(6,a.side)[1])<660)penalty+=500;
   if(rests[p].includes(6)!==((p+rotation)%2===0))penalty+=1;
  }
  const score=penalty;
  if(!best||score<best.score)best={people,grid,gaps,score,rotation};
 }
 if(!best)throw new Error("Nenhuma distribuição encontrada para as permissões selecionadas.");
 return best;
}
export function times(day,side){
 return day===6?(side?["11:00","20:00","15:00","16:00"]:["08:00","17:00","12:00","13:00"]):(side?["13:00","22:00","15:00","16:00"]:["07:00","16:00","13:00","14:00"]);
}
export function uncovered(result){
 const gaps=[];
 for(let d=0;d<7;d++)for(let s=0;s<3;s++){
  const start=d===6?480:420,end=d===6?1200:1320;
  const min=t=>Number(t.slice(0,2))*60+Number(t.slice(3));
  const shifts=result.grid.flatMap(row=>row[d]?.store===s?[times(d,row[d].side).map(min)]:[]);
  let gap=null;
  for(let m=start;m<=end;m++){
   const absent=m<end&&!shifts.some(([a,b,c,e])=>m>=a&&m<b&&!(m>=c&&m<e));
   if(absent&&gap===null)gap=m;
   if(!absent&&gap!==null){gaps.push({day:d,store:s,start:gap,end:m});gap=null;}
  }
 }
 return gaps;
}
