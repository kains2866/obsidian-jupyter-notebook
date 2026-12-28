import {autocompletion,closeCompletion,completeFromList,type CompletionSource} from '@codemirror/autocomplete';
import {Prec,StateEffect,StateField,type Extension} from '@codemirror/state';
import {EditorView,keymap,showTooltip,type Tooltip} from '@codemirror/view';
import type {EditorQuery,VariableRow} from './kernel';
import type {Translator} from './i18n';

const keywords=completeFromList('and as assert async await break class continue def del elif else except False finally for from if import in is lambda None not or pass raise return True try while with yield'.split(' ').map(label=>({label,type:'keyword'})));
const signature=StateEffect.define<Tooltip|null>();
const signatureField=StateField.define<Tooltip|null>({
 create:()=>null,
 update(value,tr){
  for(const effect of tr.effects)if(effect.is(signature))return effect.value;
  return tr.docChanged||tr.selection?null:value;
 },
 provide:field=>showTooltip.from(field),
});

/** CodeMirror positions count UTF-16 units, whereas Jupyter counts Unicode code points. */
export function kernelAssistance(query:EditorQuery,python:boolean,t:Translator):Extension{
 const source:CompletionSource=async context=>{
  if(!context.explicit&&!context.matchBefore(/(?:[\p{L}_][\p{L}\p{N}_]+|\.)$/u))return null;
  const doc=context.state.doc;
  if(doc.length>65536)return null;
  const code=doc.toString(),points=Array.from(code),cursor=Array.from(code.slice(0,context.pos)).length;
  const reply=await query('complete',code,cursor).catch(()=>undefined);
  if(context.aborted)return null;
  if(!reply?.matches?.length)return python?keywords(context):null;
  const {start=cursor,end=cursor}=reply;
  if(!Number.isInteger(start)||!Number.isInteger(end)||start<0||start>cursor||end<cursor||end>points.length)return null;
  return {from:points.slice(0,start).join('').length,to:points.slice(0,end).join('').length,
   options:reply.matches.map(label=>({label})),filter:false};
 };
 const clear=(view:EditorView)=>{
  if(!view.state.field(signatureField))return false;
  view.dispatch({effects:signature.of(null)});return true;
 };
 return [signatureField,autocompletion({override:[source],activateOnTypingDelay:300,icons:false,interactionDelay:0}),
  EditorView.domEventHandlers({blur:(_event,view)=>{clear(view)}}),
  Prec.high(keymap.of([{key:'Escape',run:clear},{key:'Shift-Tab',run:view=>{
   const {doc,selection}=view.state,pos=selection.main.head;
   if(!selection.main.empty||doc.length>65536)return false;
   const prefix=doc.sliceString(0,pos);
   const match=/[\p{L}_][\p{L}\p{N}_.]*\s*\(?$/u.exec(prefix);
   if(!match)return false;
   closeCompletion(view);
   const cursor=Array.from(prefix.replace(/\s*\($/,'')).length;
   void query('inspect',doc.toString(),cursor).catch(()=>undefined).then(reply=>{
    if(!view.dom.isConnected||!view.hasFocus||view.state.doc!==doc||view.state.selection.main.head!==pos)return;
    view.dispatch({effects:signature.of({pos,above:true,create:()=>{
     const dom=view.dom.createEl('pre',{cls:'ipynb-signature'});
     dom.textContent=reply?.info||t('暂无函数说明，请先运行代码。');return {dom};
    }})});
   });return true;
  }}]))];
}

export class VariablePanel {
 private rows:VariableRow[]=[];
 private generation=0;
 private search:HTMLInputElement;
 private body:HTMLElement;
 private message:HTMLElement;
 private refresh:HTMLButtonElement;
 constructor(private host:HTMLElement,private query:EditorQuery,private t:Translator){
  host.hidden=true;host.setAttribute('aria-label',t('变量查看器'));
  const header=host.createDiv({cls:'ipynb-variable-header'});
  header.createEl('strong',{text:t('变量查看器')});
  this.refresh=header.createEl('button',{text:t('刷新变量')});this.refresh.type='button';
  this.refresh.addEventListener('click',()=>void this.load());
  const close=header.createEl('button',{text:'×'});close.type='button';close.setAttribute('aria-label',t('关闭变量查看器'));
  close.addEventListener('click',()=>this.hide());
  this.search=host.createEl('input');this.search.type='search';this.search.placeholder=t('搜索变量');this.search.setAttribute('aria-label',this.search.placeholder);
  this.search.addEventListener('input',()=>this.render());
  this.message=host.createDiv();this.message.setAttribute('role','status');
  const table=host.createEl('table');const titles=table.createEl('thead').createEl('tr');
  for(const label of ['名称','类型','值或维度'])titles.createEl('th',{text:t(label)});
  this.body=table.createEl('tbody');
  host.addEventListener('keydown',event=>{if(event.key==='Escape')this.hide()});
 }
 show(){this.host.hidden=false;this.search.focus();void this.load()}
 hide(){this.host.hidden=true;this.invalidate();this.search.value=''}
 invalidate(){this.generation++;this.rows=[];this.body.replaceChildren();this.message.textContent='';this.refresh.disabled=false}
 async load(){
  if(this.host.hidden)return;
  this.invalidate();const generation=this.generation;this.refresh.disabled=true;
  this.message.textContent=this.t('正在读取变量…');
  const reply=await this.query('variables').catch(()=>undefined);
  if(generation!==this.generation||!this.host.isConnected)return;
  this.refresh.disabled=false;
  if(!reply?.variables){this.message.textContent=this.t('请先运行 Python 代码，待内核空闲后刷新。');return}
  this.rows=reply.variables;this.render();
 }
 private render(){
  const q=this.search.value.trim().toLocaleLowerCase();
  const matches=this.rows.filter(row=>[row.name,row.type].some(v=>v.toLocaleLowerCase().includes(q)));
  this.message.textContent=!matches.length?this.t('没有可显示的变量'):this.rows.length===200?this.t('最多显示 200 个变量'):'';
  this.body.replaceChildren();
  for(const row of matches){
   const tr=this.body.createEl('tr');tr.createEl('td',{text:row.name});tr.createEl('td',{text:row.type});
   const cell=tr.createEl('td');cell.textContent=row.value||'—';
   if(row.preview.length){
    const preview=this.body.createEl('tr').createEl('td');preview.colSpan=3;
    const details=preview.createEl('details');details.createEl('summary',{text:this.t('预览数据')});
    const pre=details.createEl('pre');pre.textContent=row.preview.map(r=>r.join('\t')).join('\n');
   }
  }
 }
}
