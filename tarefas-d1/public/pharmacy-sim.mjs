// Simulação isolada: um turno por dia, 8h efetivas, intervalo de 60 min.
export const stores = ["Prudente","Menezes","Oliveira"];
export const days = ["Seg","Ter","Qua","Qui","Sex","Sáb","Dom"];
export function simulate(volantes=2, rotation=0) {
 if (![1,2,3].includes(volantes)) throw new Error("Quantidade inválida");
 const people = stores.flatMap((store,i)=>[0,1].map(side=>({name:store+" "+(side?"Fechamento":"Abertura"),store:i,side}))).concat(Array.from({length:volantes},(_,i)=>({name:"Folguista "+(i+1),store:-1})));
 // Busca por amostragem determinística de pares de folgas. Nunca atribui dois turnos no mesmo dia.
 let seed=1234567+rotation, best=null;
 const rand=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed/4294967296*n)};
 const pair=()=>{let a=rand(7),b=rand(6);if(b>=a)b++;return [a,b]};
 for(let trial=0;trial<5000;trial++){
  const rests=people.map(()=>pair()), grid=people.map(()=>Array(7).fill(null)), gaps=[];
  let penalty=0;
  for(let d=0;d<7;d++){
   const missing=[];
   for(let p=0;p<6;p++){const person=people[p];if(rests[p].includes(d))missing.push({store:person.store,side:person.side});else grid[p][d]={store:person.store,side:person.side};}
   const free=people.map((_,i)=>i).filter(i=>i>=6&&!rests[i].includes(d));
   // Fechamento -> abertura no próximo dia: mínimo de 11 horas.
   const previousOK=(i,side)=>{const prev=d?grid[i][d-1]:null;return !prev||prev.side!==1||side!==0||d===6;};
   for(const slot of missing){
    const index=free.findIndex(i=>previousOK(i,slot.side));
    if(index<0){gaps.push({day:d,...slot});continue;}
    grid[free.splice(index,1)[0]][d]=slot;
   }
   for(const i of free){const side=previousOK(i,0)?0:1;grid[i][d]={store:(i+d)%3,side,extra:true};}
  }
  for(let p=0;p<people.length;p++){
   if(grid[p][6]?.side===1&&grid[p][0]?.side===0)penalty+=100;
   // Prioriza domingo alternado conforme paridade da semana (indicativo).
   if(rests[p].includes(6)!==((p+rotation)%2===0))penalty+=1;
  }
  const score=gaps.length*1000+penalty;
  if(!best||score<best.score)best={people,grid,gaps,score,rotation};
 }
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
