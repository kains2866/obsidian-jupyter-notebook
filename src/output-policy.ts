import {valueText} from './value-text';
import type {Notebook,Output} from './notebook';
export interface OutputOptions {warnCellMiB:number;warnNotebookMiB:number;hardLimit:boolean;autoDiscardOld:boolean;collapse:boolean;collapseHeight:number;lazyImages:boolean;releaseHistoryOnClear:boolean}
export const DEFAULT_OUTPUT_OPTIONS:OutputOptions={warnCellMiB:50,warnNotebookMiB:200,hardLimit:false,autoDiscardOld:false,collapse:true,collapseHeight:600,lazyImages:true,releaseHistoryOnClear:false};
const sizes=new WeakMap<Output,number>();
export function outputBytes(output:Output):number{let bytes=sizes.get(output);if(bytes===undefined){bytes=new TextEncoder().encode(JSON.stringify(output)).length;sizes.set(output,bytes)}return bytes}
/** Reuse the previous stream size: serialize only the appended chunk, not its growing prefix. */
export function cacheStreamAppend(previous:Output,next:Output,chunk:unknown):void{
 const text=(value:unknown):string=>Array.isArray(value)?value.map(valueText).join(''):valueText(value);
 const old=text(previous.text),added=text(chunk);
 const pair=/[\uD800-\uDBFF]$/.test(old)&&/^[\uDC00-\uDFFF]/.test(added);
 sizes.set(next,outputBytes(previous)+new TextEncoder().encode(JSON.stringify(added)).length-2-(pair?8:0));
}
const MiB=1048576;
const bytes=(outputs:Output[]=[])=>outputs.reduce((sum,o)=>sum+outputBytes(o),0);
interface Usage {index:number;cell:number;notebook:number}
const usageCache=new WeakMap<Notebook,Usage>();
function measure(n:Notebook,index:number):Usage{
 const cached=usageCache.get(n);
 if(cached?.index===index)return cached;
 const usage={index,cell:0,notebook:0};
 n.cells.forEach((cell,i)=>{
  const size=bytes(cell.outputs);usage.notebook+=size;
  if(i===index)usage.cell=size;
 });
 usageCache.set(n,usage);return usage;
}
/** applyOutput appends one record, merges the last stream, or clears this cell.
 * Cross-cell display updates must go through a fresh measurement instead. */
export function cacheLocalOutput(before:Notebook,after:Notebook,index:number):void{
 const old=measure(before,index);
 const previous=before.cells[index].outputs??[],next=after.cells[index].outputs??[];
 const cell=next.length===0?0:old.cell+outputBytes(next.at(-1)!)-(next.length===previous.length?outputBytes(previous.at(-1)!):0);
 usageCache.set(after,{...old,cell,notebook:old.notebook-old.cell+cell});
}
export function outputUsage(n:Notebook,index:number):{cell:number;notebook:number}{
 const {cell,notebook}=measure(n,index);return {cell,notebook};
}
/** A display update can replace several records outside the executing cell. */
interface DisplayChanges {cells:number[];updated:Set<Output>}
export function displayChanges(before:Notebook,after:Notebook):DisplayChanges{
 const updated=new Set<Output>(),cells:number[]=[];
 after.cells.forEach((cell,i)=>{
  const previous=before.cells[i].outputs;
  const count=updated.size;
  cell.outputs?.forEach((output,j)=>{if(output!==previous?.[j])updated.add(output)});
  if(updated.size!==count)cells.push(i);
 });
 return {cells,updated};
}
export function exceedsOutputBudget(n:Notebook,index:number,options:OutputOptions,changes?:DisplayChanges):boolean{
 const usage=measure(n,index),limit=options.warnCellMiB*MiB;
 // A pre-existing large output is not a new per-cell violation elsewhere.
 return usage.notebook>options.warnNotebookMiB*MiB||
  (changes?changes.cells.some(i=>bytes(n.cells[i].outputs)>limit):usage.cell>limit);
}
/** Only a remaining notebook-wide excess can evict unrelated outputs. */
export function discardOldOutputs(n:Notebook,index:number,options:OutputOptions,preserveLatest=false,changes?:DisplayChanges):Notebook{
 const cells=n.cells.slice();let total=measure(n,index).notebook;
 function trim(i:number,excess:number){
  const outputs=cells[i].outputs;
  if(!outputs?.length||excess<=0)return;
  const kept=outputs.filter((output,j)=>{
   if(excess<=0||changes?.updated.has(output)||(!changes&&preserveLatest&&i===index&&j===outputs.length-1))return true;
   const size=outputBytes(output);excess-=size;total-=size;return false;
  });
  if(kept.length!==outputs.length)cells[i]={...cells[i],outputs:kept};
 }
 for(const i of changes?.cells??[index])trim(i,bytes(cells[i].outputs)-options.warnCellMiB*MiB);
 const budget=options.warnNotebookMiB*MiB;
 for(let i=0;i<cells.length&&total>budget;i++)if(i!==index)trim(i,total-budget);
 if(total>budget)trim(index,total-budget);
 return {...n,cells};
}
