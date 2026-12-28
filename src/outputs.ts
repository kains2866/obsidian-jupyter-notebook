import {renderMath,finishRenderMath} from 'obsidian';
import {enlargeOutputImage,saveOutput,wrapOutputTables,outputImageFilename,outputCopyText,type OutputActions} from './output-actions';
import type {Output} from './notebook';
import {hardenOutputDom,inspectOutputHtml,mergeOutputFilterReports,type OutputFilterReport,type OutputFilterCategory} from './output-security';
import {DEFAULT_OUTPUT_OPTIONS,type OutputOptions} from './output-policy';
import {createTranslator,type Translator} from './i18n';
export const outputText=(value:unknown):string=>{if(value==null)return '';if(Array.isArray(value))return value.map((item:unknown)=>outputText(item)).join('');if(typeof value==='object')return JSON.stringify(value)??'';if(typeof value==='string'||typeof value==='number'||typeof value==='boolean'||typeof value==='bigint')return String(value);return ''};
export interface OutputSnapshot {expanded:boolean|undefined}
export interface MarkdownOutput {ready:Promise<void>;finalize?():Promise<void>;filtered?:OutputFilterReport;dispose():void}
export type RenderOutputMarkdown=(source:string,parent:HTMLElement)=>MarkdownOutput;
export class OutputRenderer {
 private markdownDisposers=new Map<HTMLElement,()=>void>();
 private hasImage=false;
 private actionBars=new WeakMap<HTMLElement,HTMLElement>();
 private previews=new Map<HTMLElement,()=>void>();
 private records:{output:Output;block:HTMLElement}[]=[];
 private observer?:IntersectionObserver;
 private sizeObserver?:ResizeObserver;private destroyed=false;
 private expanded:boolean|undefined;
 private content:HTMLElement;
 private toggle:HTMLButtonElement;
 constructor(private parent:HTMLElement,private sanitize:(html:string)=>DocumentFragment,private options:OutputOptions=DEFAULT_OUTPUT_OPTIONS,private t:Translator=createTranslator('zh'),private markdown?:RenderOutputMarkdown,private actions:OutputActions={}){
  parent.replaceChildren();this.content=parent.createDiv();this.content.className='ipynb-output-content';this.toggle=parent.createEl('button');this.toggle.className='ipynb-output-toggle';this.toggle.type='button';this.toggle.addEventListener('click',()=>{this.expanded=!(this.expanded??this.hasImage);this.updateCollapse()});parent.append(this.content,this.toggle);
  if(typeof ResizeObserver!=='undefined'){this.sizeObserver=new ResizeObserver(()=>this.updateCollapse());this.sizeObserver.observe(this.content)}
  if(options.lazyImages&&typeof IntersectionObserver!=='undefined')this.observer=new IntersectionObserver(entries=>{for(const entry of entries){const img=entry.target as HTMLImageElement;if(entry.isIntersecting){if(!img.hasAttribute('src'))img.src=img.dataset.source!;this.observer?.unobserve(img)}}},{rootMargin:'600px'});
 }
 captureState():OutputSnapshot{return {expanded:this.expanded}}
 restoreState(state:OutputSnapshot):void{this.expanded=state.expanded;this.updateCollapse()}
 update(outputs:Output[]):void{
  if(!outputs.length)this.expanded=undefined;
  this.hasImage=outputs.some(output=>{const data=output.data as Record<string,unknown>|undefined;return !!(data?.['image/png']||data?.['image/jpeg'])});
  outputs.forEach((output,index)=>{const old=this.records[index];if(old?.output===output)return;
   if(old&&old.output.output_type==='stream'&&output.output_type==='stream'&&old.output.name===output.name){old.block.querySelector('pre')!.textContent=outputText(output.text);this.records[index]={output,block:old.block};return}
   const block=this.makeBlock(output);if(old){this.disposeBlock(old.block);old.block.replaceWith(block)}else this.content.append(block);this.records[index]={output,block};
  });
  for(const record of this.records.slice(outputs.length)){this.disposeBlock(record.block);record.block.remove()}
  this.records=this.records.slice(0,outputs.length);this.parent.hidden=!outputs.length;this.updateCollapse();
 }
 private updateCollapse():void{if(this.destroyed)return;const expanded=this.expanded??this.hasImage;this.content.style.maxHeight=this.options.collapse&&!expanded?`${this.options.collapseHeight}px`:'';this.content.style.overflow=this.options.collapse&&!expanded?'auto':'';this.toggle.hidden=!this.options.collapse||!this.records.length||this.content.scrollHeight<=this.options.collapseHeight;this.toggle.textContent=this.t(expanded?'收起输出':'展开输出');this.toggle.setAttribute('aria-expanded',String(expanded))}
 private disposeBlock(block:HTMLElement):void{block.querySelectorAll('img').forEach(img=>this.observer?.unobserve(img));this.previews.get(block)?.();this.previews.delete(block);this.markdownDisposers.get(block)?.();this.markdownDisposers.delete(block)}
 private makeBlock(output:Output):HTMLElement{
  const block=this.content.createDiv();block.className='ipynb-output-item';
  if(output.output_type==='error'){
   const clean=(text:string)=>text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`,'g'),'');
   const summary=clean([outputText(output.ename),outputText(output.evalue)].filter(Boolean).join(': '));
   const trace=clean(Array.isArray(output.traceback)?output.traceback.join('\n'):outputText(output.traceback));
   const content=trace||summary||this.t('运行失败');
   let parent:HTMLElement=block;
   if(trace&&trace!==summary&&summary){
    parent=block.createEl('details');parent.className='ipynb-traceback';
    parent.createEl('summary').textContent=summary;
    parent.addEventListener('toggle',()=>this.updateCollapse());
   }
   const pre=parent.createEl('pre');pre.className='ipynb-error';pre.textContent=content;
   this.textActions(block,()=>content);return block;
  }
  if(output.output_type==='stream'){
   const pre=block.createEl('pre');pre.textContent=outputText(output.text);
   if(output.name==='stderr')pre.className='ipynb-error';
   this.textActions(block,()=>pre.textContent??'');return block;
  }
  const data=output.data as Record<string,unknown>|undefined;if(!data)return block;
  const mime=['image/png','image/jpeg'].find(type=>typeof data[type]==='string'||Array.isArray(data[type]));
  if(mime){const img=block.createEl('img');const source=`data:${mime};base64,${outputText(data[mime])}`;img.alt=this.t('Notebook 输出图像');img.loading=this.options.lazyImages?'lazy':'eager';img.addEventListener('load',()=>this.updateCollapse());img.addEventListener('error',()=>this.updateCollapse());const dimensions=outputImageDimensions(output,mime);if(dimensions){img.setAttribute('width',String(dimensions.width));img.setAttribute('height',String(dimensions.height))}if(this.observer){img.dataset.source=source;this.observer.observe(img)}else img.src=source;const enlarge=block.createEl('button');enlarge.type='button';enlarge.className='ipynb-output-image-button';enlarge.setAttribute('aria-label',this.t('放大图像'));enlarge.append(img);enlarge.addEventListener('click',()=>{this.previews.get(block)?.();try{this.previews.set(block,enlargeOutputImage(img,source,this.t))}catch{const error=block.createDiv();error.setAttribute('role','alert');error.textContent=this.t('图像预览失败，请重试')}});this.action(block,'保存图像',()=>this.save(source,mime,outputImageFilename(output,mime,`${this.actions.imageName?.()??'output'}-${this.records.filter(record=>{const data=record.output.data as Record<string,unknown>|undefined;return data?.['image/png']||data?.['image/jpeg']}).findIndex(record=>record.block===block)+1}`),block))}
  else if(data['text/html']){const html=outputText(data['text/html']);const inspected=block.ownerDocument?inspectOutputHtml(html,block.ownerDocument):{};const fragment=this.sanitize(html);const filtered=mergeOutputFilterReports(inspected,hardenOutputDom(fragment));const host=block.createDiv();host.append(fragment);wrapOutputTables(host,this.t);const text=outputText(data['text/plain']??host.textContent);this.textActions(block,()=>outputCopyText(host,text));this.filterHint(block,filtered)}
  else if(typeof data['text/latex']==='string'||Array.isArray(data['text/latex'])){
   const source=outputText(data['text/latex']);const host=block.createDiv();host.className='ipynb-output-math';
   const failure=()=>{host.replaceChildren();host.createEl('pre').textContent=source;host.title=this.t('公式渲染失败，已显示 LaTeX 源码。');this.updateCollapse()};
   try{host.append(renderMath(stripMathDelimiters(source),true));void finishRenderMath().then(()=>{if(!this.destroyed&&this.records.some(record=>record.block===block))this.updateCollapse()}).catch(()=>{if(!this.destroyed&&this.records.some(record=>record.block===block))failure()})}catch{failure()}
   this.textActions(block,()=>source);
  }
  else if(data['text/markdown']){
   const source=outputText(data['text/markdown']);const host=block.createDiv();host.className='ipynb-output-markdown markdown-rendered';
   if(this.markdown){
    const failure=(error:unknown)=>{host.replaceChildren();host.createEl('pre').textContent=this.t('Markdown 输出渲染失败：{error}',{error:String(error)})+'\n\n'+source;this.updateCollapse()};
    try{const rendering=this.markdown(source,host);this.markdownDisposers.set(block,()=>rendering.dispose());void rendering.ready.then(async()=>{if(this.markdownDisposers.has(block)){const filtered=mergeOutputFilterReports(rendering.filtered,hardenOutputDom(host));wrapOutputTables(host,this.t);this.filterHint(block,filtered);await rendering.finalize?.();if(this.markdownDisposers.has(block))this.updateCollapse()}}).catch(error=>{if(this.markdownDisposers.has(block))failure(error)})}catch(error){failure(error)}
   }else host.createEl('pre').textContent=source;this.textActions(block,()=>outputCopyText(host,source));
  }
  else{const pre=block.createEl('pre');pre.textContent=outputText(data['text/plain']??JSON.stringify(data,null,2));block.append(pre);this.textActions(block,()=>pre.textContent??'')}return block;
 }
 private filterHint(block:HTMLElement,report:OutputFilterReport):void{
  const categories=Object.keys(report).filter(key=>(report[key as OutputFilterCategory]??0)>0) as OutputFilterCategory[];if(!categories.length)return;
  const labels:Record<OutputFilterCategory,string>={scripts:'脚本',activeContent:'交互嵌入与活动内容',remoteResources:'自动加载的外部资源',unsafeUrls:'不安全链接',attributes:'不安全属性',styles:'不安全样式',rawHtml:'Markdown 原始 HTML',markdownImages:'Markdown 图片（保留替代文字）'};
  const details=block.createEl('details');details.className='ipynb-output-filter-hint';details.createEl('summary').textContent=this.t('部分输出已过滤');
  details.createEl('p').textContent=this.t('为保持输出静态显示，已过滤：{categories}。',{categories:categories.map(category=>this.t(labels[category])).join(this.t('、'))});
  details.createEl('p').textContent=this.t('这不代表代码运行失败。');
 }
 private save(content:string,mime:string,filename:string,block:HTMLElement):void|Promise<void>{if(this.actions.save)return this.actions.save(content,mime,filename);else saveOutput(content,mime,filename,block.ownerDocument)}
 private action(block:HTMLElement,label:string,run:()=>void|Promise<void>):void{
  let bar=this.actionBars.get(block);if(!bar){bar=block.createDiv();bar.className='ipynb-output-actions';this.actionBars.set(block,bar)}
  const button=bar.createEl('button');button.type='button';button.className='ipynb-output-action';
  const describe=(text:string,state='')=>{button.setAttribute('aria-label',this.t(text));button.setAttribute('title',this.t(text));button.dataset.state=state};describe(label);
  const svg=button.createSvg('svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('width','16');svg.setAttribute('height','16');svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','1.7');svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');svg.setAttribute('aria-hidden','true');
  const path=svg.createSvg('path');path.setAttribute('d',label==='复制输出'?'M9 9h11v11H9z M5 15H3V3h12v2':'M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4');
  button.addEventListener('click',()=>{const failure=()=>describe('操作失败，请重试','error');try{void Promise.resolve(run()).then(()=>describe(label==='复制输出'?'已复制':label,'success')).catch(failure)}catch{failure()}});
 }
 private textActions(block:HTMLElement,text:()=>string):void{this.action(block,'复制输出',()=>this.actions.copyText?this.actions.copyText(text()):navigator.clipboard.writeText(text()))}
 destroy():void{this.destroyed=true;this.sizeObserver?.disconnect();this.observer?.disconnect();for(const record of this.records)this.disposeBlock(record.block);this.records=[];this.parent.replaceChildren()}
}
export function renderOutputs(parent:HTMLElement,outputs:Output[],sanitize:(html:string)=>DocumentFragment):void{new OutputRenderer(parent,sanitize,{...DEFAULT_OUTPUT_OPTIONS,collapse:false,lazyImages:false}).update(outputs)}

export function outputImageDimensions(output:Output,mime:string):{width:number;height:number}|undefined{
 const metadata=output.metadata as Record<string,unknown>|undefined;const declared=metadata?.[mime] as {width?:unknown;height?:unknown}|undefined;
 const valid=(width:unknown,height:unknown):width is number=>typeof width==='number'&&typeof height==='number'&&Number.isFinite(width)&&Number.isFinite(height)&&width>0&&height>0&&width<=100000&&height<=100000;
 if(valid(declared?.width,declared?.height))return {width:declared.width,height:declared.height as number};
 if(mime==='image/png')try{const data=output.data as Record<string,unknown>;const header=atob(outputText(data[mime]).slice(0,48));if(header.length>=24&&header.slice(0,8)==='\x89PNG\r\n\x1a\n'){const integer=(offset:number)=>[0,1,2,3].reduce((value,index)=>value*256+header.charCodeAt(offset+index),0);const width=integer(16),height=integer(20);if(valid(width,height))return {width,height}}}catch{return undefined}
 return undefined;
}

/** MIME LaTeX already represents a formula; remove only one matching outer pair. */
export function stripMathDelimiters(source:string):string{
 const text=source.trim();
 for(const [open,close] of [['$$','$$'],['\\[','\\]'],['\\(','\\)'],['$','$']]){
  if(text.length>=open.length+close.length&&text.startsWith(open)&&text.endsWith(close))return text.slice(open.length,-close.length).trim();
 }
 return text;
}
