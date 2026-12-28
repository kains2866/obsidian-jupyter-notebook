import {it,expect} from 'vitest';
import {cellReference,locateCell,parseEmbed} from '../src/cell-reference';
import {newCell} from '../src/notebook';
it('resolves unique cell names and an optional one-based output number',()=>{
 const cell={...newCell('code'),metadata:{name:'回归_1'}};
 expect(locateCell([cell],'#cell-name=回归_1')).toBe(0);
 expect(locateCell([cell,cell],'#cell-name=回归_1')).toBeUndefined();
 expect(parseEmbed('a.ipynb#cell-name=回归_1&output=2')).toEqual({path:'a.ipynb',ref:'#cell-name=回归_1',output:2});
 expect(parseEmbed('a.ipynb#cell=x&output=0')).toBeUndefined();
});

it('resolves a copied cell after reordering, rejects missing and ambiguous ids',()=>{
 const a={...newCell('code'),id:'a-B_1'}, b=newCell('markdown');
 const ref=cellReference([a,b],0);
 expect(ref).toBe('#cell=a-B_1');
 expect(locateCell([b,a],ref)).toBe(1);
 expect(locateCell([b],ref)).toBeUndefined();
 expect(locateCell([a,a],ref)).toBeUndefined();
});
it('accepts vault-relative paths, supports legacy cells and rejects invalid embeds',()=>{
 const a={...newCell('code'),id:undefined};
 expect(cellReference([a,a],1)).toBe('#cell-index=2');
 expect(locateCell([a,a],'#cell-index=2')).toBe(1);
 expect(parseEmbed('课程/Note 1.ipynb#cell=foo')).toEqual({path:'课程/Note 1.ipynb',ref:'#cell=foo'});
 for(const input of ['x.md#cell=x','../x.ipynb#cell=x','x.ipynb#cell-index=0','x.ipynb#cell=a\nb','/x.ipynb#cell=x'])expect(parseEmbed(input)).toBeUndefined();
});
