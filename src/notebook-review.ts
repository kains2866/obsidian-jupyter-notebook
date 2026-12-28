import {sourceText,type Cell,type Notebook} from './notebook';
import {validCellName} from './cell-reference';
import type {Translator} from './i18n';

interface Change {current?:number;other?:number;source?:boolean;outputs?:boolean;metadata?:boolean}
function ids(cells:Cell[]){
 const index=new Map<string,number>();
 cells.forEach((cell,i)=>{if(cell.id)index.set(cell.id,index.has(cell.id)?-1:i)});
 return index;
}
export function compareCells(current:Notebook,other:Notebook):Change[]{
 const here=ids(current.cells),there=ids(other.cells),matched=new Set<number>(),changes:Change[]=[];
 current.cells.forEach((cell,i)=>{
  const j=cell.id?(here.get(cell.id)===i?there.get(cell.id):undefined):
   (current.cells.length===other.cells.length&&!other.cells[i]?.id?i:undefined);
  if(j===undefined||j<0){changes.push({current:i});return}
  matched.add(j);const previous=other.cells[j];if(cell===previous&&i===j)return;
  const source=cell.cell_type!==previous.cell_type||sourceText(cell)!==sourceText(previous);
  const outputs=cell.outputs!==previous.outputs&&JSON.stringify(cell.outputs)!==JSON.stringify(previous.outputs);
  const {source:_s,outputs:_o,...rest}=cell,{source:_p,outputs:_q,...old}=previous;
  const metadata=JSON.stringify(rest)!==JSON.stringify(old);
  if(source||outputs||metadata||i!==j)changes.push({current:i,other:j,source,outputs,metadata});
 });
 other.cells.forEach((_,i)=>{if(!matched.has(i))changes.push({other:i})});return changes;
}

function dialog(root:HTMLElement,title:string,t:Translator){
 const modal=root.createEl('dialog',{cls:'ipynb-review'});modal.setAttribute('aria-label',title);
 const header=modal.createDiv({cls:'ipynb-review-header'});header.createEl('strong',{text:title});
 const close=header.createEl('button',{text:t('关闭')});close.type='button';close.onclick=()=>modal.close();
 modal.addEventListener('close',()=>modal.remove(),{once:true});return modal;
}
export function nameCell(root:HTMLElement,t:Translator,cells:Cell[],index:number,save:(name:string)=>void){
 const modal=dialog(root,t('单元格名称'),t),current=cells[index].metadata.name;
 const input=modal.createEl('input');input.setAttribute('aria-label',t('单元格名称'));input.value=typeof current==='string'?current:'';
 modal.createEl('p',{text:t('最多 64 个字母、数字、下划线或连字符。留空移除名称。')});
 const submit=modal.createEl('button',{text:t('应用名称')});submit.type='button';
 submit.onclick=()=>{
  const name=input.value.trim();
  if(name&&(!validCellName.test(name)||cells.some((c,i)=>i!==index&&c.metadata.name===name))){
   input.setCustomValidity(t('名称无效或已被使用。'));input.reportValidity();return;
  }
  modal.close();save(name);
 };
 input.oninput=()=>input.setCustomValidity('');input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)submit.click()};
 modal.showModal();input.select();
}

function preview(parent:HTMLElement,title:string,cell:Cell|undefined,t:Translator){
 const section=parent.createDiv();section.createEl('strong',{text:title});
 if(!cell){section.createEl('p',{text:'—'});return}
 const text=sourceText(cell);
 section.createEl('pre',{text:text.length>20000?text.slice(0,20000)+'…':text});
 for(const output of (cell.outputs??[]).slice(0,10)){
  const data=output.data as Record<string,unknown>|undefined;
  const value=output.text??output.traceback??data?.['text/plain']??Object.keys(data??{}).join(', ');
  const content=Array.isArray(value)?value.join(''):typeof value==='string'?value:'';
  section.createEl('pre',{cls:'ipynb-review-output',text:content.length>1500?content.slice(0,1500)+'…':content||t('输出')});
 }
}

export function reviewNotebook(root:HTMLElement,t:Translator,current:Notebook,disk:Notebook|undefined,
 checkpoints:readonly {notebook:Notebook;time:Date}[],restore:(index:number,cell:Cell)=>void){
 const modal=dialog(root,t('比较版本'),t);
 const select=modal.createEl('select');select.setAttribute('aria-label',t('比较版本'));
 const versions=checkpoints.map(({time,notebook},i)=>({notebook,label:`${t('检查点')} ${checkpoints.length-i} · ${time.toLocaleString()}`}));
 if(disk)versions.unshift({notebook:disk,label:t('磁盘文件')});
 for(const version of versions)select.createEl('option',{text:version.label});
 modal.createEl('p',{text:t('检查点仅在当前会话保留，最多 10 个。预览会截断长内容。')});
 const list=modal.createDiv();
 const render=()=>{
  const version=versions[select.selectedIndex];list.replaceChildren();
  if(!version){list.textContent=t('没有可比较的版本。');return}
  const changes=compareCells(current,version.notebook);
  if(!changes.length)list.textContent=t('单元格内容一致。');
  for(const change of changes){
   const {current:i,other:j}=change;
   const left=i===undefined?undefined:current.cells[i],right=j===undefined?undefined:version.notebook.cells[j];
   const details=list.createEl('details');
   const flags=[change.source?t('源代码或文本'):'',change.outputs?t('输出'):'',change.metadata?t('属性或执行记录'):''].filter(Boolean);
   details.createEl('summary',{text:`${i===undefined?'—':i+1} ↔ ${j===undefined?'—':j+1}   ${flags.join(' · ')}`});
   details.addEventListener('toggle',()=>{
    if(!details.open||details.childElementCount>1)return;
    const pair=details.createDiv({cls:'ipynb-review-pair'});
    preview(pair,t('当前编辑'),left,t);preview(pair,version.label,right,t);
    if(version.notebook!==disk&&i!==undefined&&right&&left?.id&&left.id===right.id){
     const button=details.createEl('button',{text:t('恢复此格到编辑器')});button.type='button';
     const name=right.metadata.name;
     if(typeof name==='string'&&name&&name!==left.metadata.name&&current.cells.some((c,k)=>k!==i&&c.metadata.name===name)){
      button.disabled=true;
      details.createEl('p',{text:t('请先更改占用此名称的单元格，再恢复检查点。')});
      return;
     }
     button.onclick=()=>{modal.close();restore(i,right)};
    }
   });
  }
 };
 select.onchange=render;render();modal.showModal();
}
