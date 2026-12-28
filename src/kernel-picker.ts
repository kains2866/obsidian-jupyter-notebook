import {Modal,Setting,type App} from 'obsidian';
import {execFile} from 'node:child_process';
import type {Translator} from './i18n';

export interface KernelChoice {name:string;label:string;language?:string}
export function kernelLanguage(kernel:KernelChoice):'python'|'julia'|'r'|'plain'{
 const language=(kernel.language||kernel.name).toLowerCase();
 if(/^i?julia(?:-|$)/.test(language))return 'julia';
 if(/^(ir|r)(?:-|$)/.test(language))return 'r';
 if(/^python(?:\d|-|$)/.test(language))return 'python';
 return 'plain';
}

export async function listKernels(python:string):Promise<KernelChoice[]> {
  const script = `import json
from jupyter_client.kernelspec import KernelSpecManager
specs = KernelSpecManager().get_all_specs()
print(json.dumps([dict(name=k,label=v['spec'].get('display_name') or k,language=str(v['spec'].get('language') or '')) for k,v in specs.items()]))`;
  const raw = await new Promise<string>((resolve,reject)=>{
    execFile(python,['-I','-c',script],{timeout:15000,maxBuffer:1024*1024,windowsHide:true},(error,stdout)=>{
      if(error)reject(new Error(error.message));else resolve(stdout);
    });
  });
  const rows:unknown=JSON.parse(raw);
  if(!Array.isArray(rows))throw new Error('Invalid kernelspec catalog');
  return rows.filter((row:unknown):row is KernelChoice=>!!row&&typeof row==='object'&&'name' in row&&'label' in row&&typeof row.name==='string'&&/^[\w.-]+$/.test(row.name)&&typeof row.label==='string');
}

export function pickKernel(app:App,rows:KernelChoice[],t:Translator,select:(choice:KernelChoice)=>void):void{
  class Picker extends Modal{
    onOpen():void{
      this.modalEl.classList.add('ipynb-dialog');
      this.setTitle(t('选择 Jupyter 内核'));
      for(const row of rows){
        new Setting(this.contentEl).setName(row.label).setDesc(row.name).addButton(button=>{
          button.setButtonText(t('选择')).onClick(()=>{this.close();select(row)});
        });
      }
    }
    onClose():void{this.contentEl.empty()}
  }
  new Picker(app).open();
}
