import {describe,it,expect,vi} from 'vitest';
import {readNotebookProperties,NotebookDataviewBridge} from '../src/notebook-properties';
const notebook=(source:string)=>({nbformat:4,nbformat_minor:5,metadata:{custom:{keep:true}},cells:[{cell_type:'markdown' as const,metadata:{},source}]});
const parser=(source:string)=>JSON.parse(source);
function setup(){const handlers:Record<string,Function>={};const file:any={path:'demo.ipynb',extension:'ipynb',stat:{ctime:1,mtime:2,size:20}};const index:any={pages:new Map(),tags:{delete:vi.fn()},etags:{delete:vi.fn()},links:{delete:vi.fn()},touch:vi.fn(),trigger:vi.fn(),finish:vi.fn((f:any,p:any)=>index.pages.set(f.path,p))};const api={index,literal:(value:string)=>{const match=/^(!?)\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(value);return match?{type:'file',path:match[2],embed:!!match[1],display:match[3],withPath(){return this}}:value},value:{isLink:(value:unknown)=>!!value&&typeof value==='object'&&'withPath' in value},luxon:{DateTime:{fromMillis:(n:number)=>({millis:n})}}};const app:any={plugins:{plugins:{dataview:{api}}},vault:{getFiles:()=>[file],cachedRead:vi.fn(async()=>JSON.stringify(notebook('---\n{"title":"Demo","state":"learning","tags":["Python"]}\n---\nBody'))),on:(name:string,fn:Function)=>{handlers[name]=fn;return name}},metadataCache:{on:(name:string,fn:Function)=>{handlers[name]=fn;return name}},workspace:{onLayoutReady:(fn:Function)=>fn()}};const owner:any={app,registerEvent:vi.fn(),register:vi.fn()};return {file,index,app,owner,handlers}}
describe('notebook properties',()=>{
 it('does not resurrect queued files deleted before a scan reaches them',async()=>{
  const s=setup(),bridge=new NotebookDataviewBridge(s.owner,vi.fn(),parser);
  const files=Array.from({length:8},(_,i)=>({...s.file,path:`${i}.ipynb`}));
  s.app.vault.getFiles=()=>files.slice();s.app.vault.getFileByPath=(path:string)=>files.find(file=>file.path===path);
  const pending=bridge.scan();files.pop();await pending;
  expect(s.index.pages.size).toBe(7);expect(s.index.pages.has('7.ipynb')).toBe(false);bridge.dispose();
 });
 it('bounds simultaneous reads across large vault scans',async()=>{
  const s=setup(),bridge=new NotebookDataviewBridge(s.owner,vi.fn(),parser);
  s.app.vault.getFiles=()=>Array.from({length:1000},(_,i)=>({...s.file,path:`${i}.ipynb`}));
  let active=0,peak=0;
  s.app.vault.cachedRead=async()=>{peak=Math.max(peak,++active);await Promise.resolve();active--;return JSON.stringify(notebook('---\n{}\n---'))};
  await bridge.scan();expect(peak).toBeLessThanOrEqual(4);expect(s.index.pages.size).toBe(1000);bridge.dispose();
 });
 it('keeps saved properties during an external write and publishes the recovered version once',async()=>{
  vi.useFakeTimers();
  const s=setup(),warn=vi.fn(),bridge=new NotebookDataviewBridge(s.owner,warn,parser);
  try{
   bridge.start();await bridge.scan();s.index.finish.mockClear();
   s.app.vault.cachedRead.mockRejectedValue(new Error('file busy'));
   s.app.vault.read=vi.fn(async()=>JSON.stringify(notebook('---\n{"title":"New"}\n---')));
   s.handlers.modify(s.file);s.handlers.modify(s.file);
   await vi.advanceTimersByTimeAsync(150);
   expect(s.index.pages.get(s.file.path)?.fields.get('title')).toBe('Demo');
   await vi.runAllTimersAsync();
   expect(s.index.pages.get(s.file.path)?.fields.get('title')).toBe('New');
   expect(s.index.finish).toHaveBeenCalledOnce();expect(warn).not.toHaveBeenCalled();
  }finally{bridge.dispose();vi.useRealTimers()}
 });
 it('reads only first markdown frontmatter without mutating notebook',()=>{const n=notebook('---\n{"title":"Demo","tags":["Python"]}\n---\nBody');const before=JSON.stringify(n);expect(readNotebookProperties(n,parser)).toEqual({title:'Demo',tags:['Python']});expect(JSON.stringify(n)).toBe(before)});
 it('ignores missing/unclosed yaml and rejects arrays and unsafe keys',()=>{expect(readNotebookProperties(notebook('Body'),parser)).toBeNull();expect(readNotebookProperties(notebook('---\n{}'),parser)).toBeNull();expect(()=>readNotebookProperties(notebook('---\n[]\n---'),parser)).toThrow();expect(()=>readNotebookProperties(notebook('---\n{"nested":{"__proto__":1}}\n---'),parser)).toThrow()});
 it('indexes tags and fields then removes owned entries on dispose',async()=>{const s=setup();const bridge=new NotebookDataviewBridge(s.owner,vi.fn(),parser);bridge.start();await bridge.scan();const p=s.index.pages.get(s.file.path);expect(p.fields.get('title')).toBe('Demo');expect(p.frontmatter.state).toBe('learning');expect([...p.tags]).toEqual(['#Python']);bridge.dispose();expect(s.index.pages.has(s.file.path)).toBe(false)});
 it('preserves spaces and commas in scalar and list aliases',async()=>{
  for(const aliases of ['My Notebook','Research, notes',['My Notebook','Research, notes']]){
   const s=setup();const b=new NotebookDataviewBridge(s.owner,vi.fn(),()=>({aliases,tags:'Python Data'}));await b.refresh(s.file);
   expect([...s.index.pages.get(s.file.path).aliases]).toEqual(Array.isArray(aliases)?aliases:[aliases]);
   expect([...s.index.pages.get(s.file.path).tags]).toEqual(['#Python','#Data']);
  }
 });
 it('converts nested YAML links and indexes property outlinks without changing source properties',async()=>{
  const s=setup();const properties={related:'[[课程笔记]]',nested:{links:['[[Other|Display name]]','plain text','![[Image.png]]']}};
  const before=JSON.stringify(properties);const b=new NotebookDataviewBridge(s.owner,vi.fn(),()=>properties);await b.refresh(s.file);
  const page=s.index.pages.get(s.file.path);expect(page.fields.get('related')).toMatchObject({path:'课程笔记',type:'file'});
  expect(page.fields.get('nested').links[0]).toMatchObject({path:'Other',display:'Display name'});
  expect(page.fields.get('nested').links[1]).toBe('plain text');
  expect(page.links.map((link:any)=>link.path)).toEqual(['课程笔记','Other','Image.png']);
  expect(JSON.stringify(properties)).toBe(before);
 });
 it('refreshes properties and removes stale yaml after edits',async()=>{const s=setup();const b=new NotebookDataviewBridge(s.owner,vi.fn(),parser);await b.refresh(s.file);s.app.vault.cachedRead.mockResolvedValue(JSON.stringify(notebook('Plain')));await b.refresh(s.file);expect(s.index.pages.has(s.file.path)).toBe(false)});
 it('handles rename delete and only touches owned pages',async()=>{const s=setup();s.index.pages.set('unrelated.md',{});const b=new NotebookDataviewBridge(s.owner,vi.fn(),parser);b.start();await b.scan();const old=s.file.path;s.file.path='renamed.ipynb';await s.handlers.rename(s.file,old);expect(s.index.pages.has(old)).toBe(false);expect(s.index.pages.has(s.file.path)).toBe(true);s.handlers.delete(s.file);expect(s.index.pages.has(s.file.path)).toBe(false);b.dispose();expect(s.index.pages.has('unrelated.md')).toBe(true)});
 it('ignores an older asynchronous read and reads finishing after disposal',async()=>{const s=setup();const b=new NotebookDataviewBridge(s.owner,vi.fn(),parser);let resolve!:(s:string)=>void;s.app.vault.cachedRead.mockImplementationOnce(()=>new Promise(r=>resolve=r));const old=b.refresh(s.file);s.app.vault.cachedRead.mockResolvedValue(JSON.stringify(notebook('Plain')));await b.refresh(s.file);resolve(JSON.stringify(notebook('---\n{"title":"Old"}\n---')));await old;expect(s.index.pages.size).toBe(0);b.dispose();await b.refresh(s.file);expect(s.index.pages.size).toBe(0)});
 it('reports invalid yaml and incompatible dataview only once',async()=>{const s=setup();const warn=vi.fn();s.app.plugins.plugins.dataview.api={index:{}};const b=new NotebookDataviewBridge(s.owner,warn,parser);await b.scan();await b.scan();expect(warn).toHaveBeenCalledTimes(1)});
 it('converts YAML dates to Dataview values without changing parsed frontmatter',async()=>{const s=setup();const props={date:new Date(1000),nested:{dates:[new Date(2000)]}};const b=new NotebookDataviewBridge(s.owner,vi.fn(),()=>props);await b.refresh(s.file);const p=s.index.pages.get(s.file.path);expect(p.fields.get('date')).toEqual({millis:1000});expect(p.fields.get('nested').dates).toEqual([{millis:2000}]);expect(props.date).toBeInstanceOf(Date)});
 it('retains another importer replacement on unload',async()=>{const s=setup();const b=new NotebookDataviewBridge(s.owner,vi.fn(),parser);b.start();await b.scan();const replacement={external:true};s.index.pages.set(s.file.path,replacement);b.dispose();expect(s.index.pages.get(s.file.path)).toBe(replacement)});
 it('reports invalid YAML and clears its old index without modifying file',async()=>{const s=setup();const warn=vi.fn();const log=vi.spyOn(console,'error').mockImplementation(()=>{});const b=new NotebookDataviewBridge(s.owner,warn,parser);await b.refresh(s.file);s.app.vault.cachedRead.mockResolvedValue(JSON.stringify(notebook('---\n[invalid\n---')));await b.refresh(s.file);expect(s.index.pages.size).toBe(0);expect(warn).toHaveBeenCalledTimes(1);expect(log).toHaveBeenCalled();log.mockRestore()});

 it('rescans on Dataview ready and does not index ordinary Markdown files',async()=>{const s=setup();s.app.vault.getFiles=()=>[s.file,{path:'notes.md'}];const b=new NotebookDataviewBridge(s.owner,vi.fn(),parser);b.start();await b.scan();expect(s.app.vault.cachedRead.mock.calls.every((call:any[])=>call[0].path.endsWith('.ipynb'))).toBe(true);s.index.finish.mockClear();await s.handlers['dataview:api-ready']();expect(s.index.finish).toHaveBeenCalledTimes(1)});
 it('invalidates deleted and disposed asynchronous reads',async()=>{const s=setup();const b=new NotebookDataviewBridge(s.owner,vi.fn(),parser);b.start();await b.scan();let resolve!:(s:string)=>void;s.app.vault.cachedRead.mockImplementationOnce(()=>new Promise(r=>resolve=r));const pending=b.refresh(s.file);s.handlers.delete(s.file);resolve(JSON.stringify(notebook('---\n{}\n---')));await pending;expect(s.index.pages.size).toBe(0);s.app.vault.cachedRead.mockImplementationOnce(()=>new Promise(r=>resolve=r));const pendingDispose=b.refresh(s.file);b.dispose();resolve(JSON.stringify(notebook('---\n{}\n---')));await pendingDispose;expect(s.index.pages.size).toBe(0)});

});

it('ignores malformed dynamic Dataview API values safely',async()=>{for(const value of [true,42,'api',[],{index:42}]){const s=setup();s.app.plugins.plugins.dataview.api=value;const warn=vi.fn();await new NotebookDataviewBridge(s.owner,warn,parser).scan();expect(warn).toHaveBeenCalledTimes(1);expect(s.index.finish).not.toHaveBeenCalled()}});
it('waits safely for Dataview to become available and indexes when it is ready',async()=>{const s=setup();const api=s.app.plugins.plugins.dataview.api;delete s.app.plugins.plugins.dataview.api;const warn=vi.fn();const bridge=new NotebookDataviewBridge(s.owner,warn,parser);bridge.start();await bridge.scan();expect(s.index.finish).not.toHaveBeenCalled();expect(warn).not.toHaveBeenCalled();s.app.plugins.plugins.dataview.api=api;s.handlers['dataview:api-ready']();await vi.waitFor(()=>expect(s.index.pages.get(s.file.path)?.fields.get('title')).toBe('Demo'));bridge.dispose()});

it('supports Luxon DateTime classes with static fromMillis',async()=>{const s=setup();class DateTime{static fromMillis(value:number){return {millis:value}}}s.app.plugins.plugins.dataview.api.luxon.DateTime=DateTime;const warn=vi.fn();await new NotebookDataviewBridge(s.owner,warn,parser).scan();expect(warn).not.toHaveBeenCalled();expect(s.index.pages.get(s.file.path).ctime).toEqual({millis:1})});
