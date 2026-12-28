import {DEFAULT_OUTPUT_OPTIONS,cacheLocalOutput,cacheStreamAppend,displayChanges,exceedsOutputBudget,discardOldOutputs,type OutputOptions} from './output-policy';
import {NotebookHistory,parseNotebook,serializeNotebook,assertUnchanged,editCell,applyOutput,sourceText,type Notebook,type Output} from './notebook';
export interface Storage {read():Promise<string>;write(text:string,expected:string):Promise<void>}
export interface Executor {execute(code:string,emit:(output:Output)=>void):Promise<{execution_count:number|null;status:string}>}
export class NotebookSession {
 readonly history:NotebookHistory;
 private savedCheckpoints:{notebook:Notebook;time:Date}[]=[];
 get checkpoints(){return this.savedCheckpoints as readonly {notebook:Notebook;time:Date}[]}
 checkpoint():void{
  if(this.running||this.busy)throw new Error('内核正在运行。');
  if(this.savedCheckpoints[0]?.notebook===this.notebook)return;
  this.savedCheckpoints.unshift({notebook:this.notebook,time:new Date()});
  this.savedCheckpoints.length=Math.min(10,this.savedCheckpoints.length);
 }
 private baseline:string;
 private savedNotebook:Notebook;
 outputOptions:OutputOptions;
 outputWarning="";
 private renderTimer?:number;
 private executionStartedAt?:number;
 private results=new WeakMap<object,{code:string;state:'success'|'error'}>();
 executionState(index:number):'running'|'success'|'error'|'modified'|undefined{
  if(this.runningIndex===index)return 'running';
  const cell=this.notebook.cells[index];
  if(cell?.cell_type!=='code')return;
  const timing=cell.metadata['obsidian-jupyter-notebook'];
  const result=timing&&typeof timing==='object'?this.results.get(timing):undefined;
  if(result)return result.code===sourceText(cell)?result.state:'modified';
 }
 private scheduleChange():void{if(!this.renderTimer)this.renderTimer=window.setTimeout(()=>{this.renderTimer=undefined;this.onChange()},75)}
 private saving?:Promise<void>;
 private linkRenaming?:Promise<void>;
 running=false;
 runningIndex:number|null=null;
 private transitions=0;
 get linkRenameActive():boolean{return !!this.linkRenaming}
 get busy():boolean{return this.transitions>0}
 lock():()=>void{
  this.transitions++;this.onChange();let released=false;
  return ()=>{if(released)return;released=true;this.transitions--;this.onChange()};
 }
 onChange:()=>void=()=>{};
 onLinkRename:(accept:()=>void)=>void=accept=>accept();
 constructor(text:string,options:Partial<OutputOptions>={},private hooks:{onWarning?:(message:string)=>void;onLimit?:()=>void|Promise<void>}={}){this.history=new NotebookHistory(parseNotebook(text));this.baseline=text;this.savedNotebook=this.notebook;this.outputOptions={...DEFAULT_OUTPUT_OPTIONS,...options}}
 configureOutputOptions(options:Partial<OutputOptions>):void{this.outputOptions={...DEFAULT_OUTPUT_OPTIONS,...options};this.onChange()}
 get savedText():string{return this.baseline}
 get notebook():Notebook{return this.history.current}
 assertLinkRename(expected:string,current:Notebook):void{assertUnchanged(expected,this.baseline);if(this.saving||this.running||this.busy||this.notebook!==current)throw new Error('Notebook 正在修改或保存，链接更新已跳过；当前编辑已保留。')}
 beginLinkRename(expected:string,current:Notebook):()=>void{
  this.assertLinkRename(expected,current);if(this.linkRenaming)throw new Error('Notebook 正在修改或保存，链接更新已跳过；当前编辑已保留。');
  let release!:()=>void;const operation=new Promise<void>(resolve=>release=resolve);this.linkRenaming=operation;
  return ()=>{if(this.linkRenaming===operation)this.linkRenaming=undefined;release()};
 }
 commitLinkRename(expected:string,saved:string,apply:(notebook:Notebook)=>Notebook):boolean{
  assertUnchanged(expected,this.baseline);const current=this.notebook,savedNotebook=parseNotebook(saved),clean=!this.dirty;
  let next=current,conflict=false;try{next=apply(current)}catch{conflict=true}
  let accepted=false;const accept=()=>{accepted=true;this.history.update(next);this.baseline=saved;this.savedNotebook=clean&&!conflict?next:savedNotebook;this.onChange()};
  try{this.onLinkRename(accept)}catch(error){if(!accepted)accept();throw error}
  return conflict;
 }
 get dirty():boolean{return this.notebook!==this.savedNotebook}
 change(n:Notebook):void{this.history.update(n);this.onChange()}
 structure(n:Notebook):void{if(this.running||this.busy)throw new Error('运行时不能调整单元格结构。');this.change(n)}
 undo():void{if(this.running||this.busy)throw new Error('运行时不能撤销。');this.history.undo();this.onChange()}
 redo():void{if(this.running||this.busy)throw new Error('运行时不能重做。');this.history.redo();this.onChange()}
 save(storage:Storage):Promise<void>{
  if(this.linkRenaming)return this.linkRenaming.then(()=>this.save(storage));
  if(this.saving)return this.saving.then(()=>this.save(storage));
  const operation=(async()=>{
   if(!this.dirty)return;
   const savedNotebook=this.notebook;
   const snapshot=serializeNotebook(savedNotebook);
   assertUnchanged(this.baseline,await storage.read());
   await storage.write(snapshot,this.baseline);
   this.baseline=snapshot;this.savedNotebook=savedNotebook;this.onChange();
  })();
  this.saving=operation;
  return operation.finally(()=>{if(this.saving===operation)this.saving=undefined});
 }
 clearOutputs(index?:number,releaseHistory=this.outputOptions.releaseHistoryOnClear):void{
  if(this.running||this.busy)throw new Error("运行时不能清除输出。");
  const next={...this.notebook,cells:this.notebook.cells.map((cell,i)=>cell.cell_type==='code'&&(index===undefined||i===index)?{...cell,metadata:withoutDuration(cell.metadata),outputs:[],execution_count:null}:cell)};
  this.history.update(next);if(releaseHistory)this.history.clear();this.onChange();
 }
 executionSeconds(index:number):number|undefined{
  if(this.running&&this.runningIndex===index&&this.executionStartedAt!==undefined)return Math.max(0,(performance.now()-this.executionStartedAt)/1000);
  const metadata=this.notebook.cells[index]?.metadata['obsidian-jupyter-notebook'] as {duration_seconds?:unknown}|undefined;const duration=metadata?.duration_seconds;
  return typeof duration==='number'&&Number.isFinite(duration)&&duration>=0?duration:undefined;
 }
 async run(index:number,kernel:Executor):Promise<string>{
  if(this.running||this.busy)throw new Error('内核正在运行。');
  const cell=this.notebook.cells[index];
  if(!cell || cell.cell_type!=='code')return 'ok';
  const code=sourceText(cell);
  this.running=true;this.runningIndex=index;this.executionStartedAt=performance.now();
  this.history.replace(editCell(this.notebook,index,{outputs:[],execution_count:null}));this.onChange();
  let state:'success'|'error'='error';
  let pendingClear=false;let limited=false;let warned=false;this.outputWarning="";
  try{
   const result=await kernel.execute(code,output=>{
    if(limited)return;
    if(output.output_type==='clear_output' && output.wait){pendingClear=true;return}
    if(pendingClear){this.history.replace(editCell(this.notebook,index,{outputs:[]}));pendingClear=false}
    const last=this.notebook.cells[index].outputs?.at(-1);
    let candidate=applyOutput(this.notebook,index,output);
    if(output.output_type==='stream'&&last?.output_type==='stream'&&last.name===output.name&&typeof last.text==='string')cacheStreamAppend(last,candidate.cells[index].outputs!.at(-1)!,output.text);
    const changes=output.output_type==='update_display_data'?displayChanges(this.notebook,candidate):undefined;
    if(changes&&!changes.cells.length)return;
    if(!changes)cacheLocalOutput(this.notebook,candidate,index);
    if(output.output_type!=='clear_output'&&exceedsOutputBudget(candidate,index,this.outputOptions,changes)){
     const {autoDiscardOld,hardLimit}=this.outputOptions;
     if(autoDiscardOld)candidate=discardOldOutputs(candidate,index,this.outputOptions,true,changes);
     limited=(hardLimit||autoDiscardOld)&&exceedsOutputBudget(candidate,index,this.outputOptions,changes);
     if(!warned||limited){
      warned=true;
      this.outputWarning=limited?'输出超过配额，已停止保留后续输出并请求中断。':
       autoDiscardOld?'输出超过配额，已按设置移除旧输出。':'输出超过配额，当前输出仍保留。';
      this.hooks.onWarning?.(this.outputWarning);
     }
     if(limited){
      void Promise.resolve().then(()=>this.hooks.onLimit?.()).catch(error=>{this.outputWarning+=` ${String(error)}`;this.onChange()});
      this.scheduleChange();return;
     }
    }
    this.history.replace(candidate);this.scheduleChange();
   });
   this.history.replace(editCell(this.notebook,index,{execution_count:result.execution_count}));
   if(!limited&&result.status==='ok')state='success';
   return limited?'error':result.status;
  }finally{
   const current=this.notebook.cells[index];
   const existing=current.metadata['obsidian-jupyter-notebook'];
   const metadata=existing&&typeof existing==='object'&&!Array.isArray(existing)?existing:{};
   const timing={...metadata,duration_seconds:this.executionSeconds(index)};
   this.results.set(timing,{code,state});
   this.history.replace(editCell(this.notebook,index,{metadata:{...current.metadata,'obsidian-jupyter-notebook':timing}}));
   this.executionStartedAt=undefined;
   if(this.renderTimer){window.clearTimeout(this.renderTimer);this.renderTimer=undefined}
   this.running=false;this.runningIndex=null;this.onChange();
  }
 }
}

function withoutDuration(metadata:Record<string,unknown>):Record<string,unknown>{
 const value=metadata['obsidian-jupyter-notebook'];if(!value||typeof value!=='object'||Array.isArray(value))return metadata;
 const {duration_seconds,...other}=value as Record<string,unknown>;return {...metadata,'obsidian-jupyter-notebook':other};
}
