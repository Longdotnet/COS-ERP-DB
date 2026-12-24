import { expect, it } from 'vitest';
import { compareSsmsTable } from '../src/cos-erp-db/engineering/ssms-comparison.mjs';
const table = {columns:['Scope','Version','Cost','Zero','Large'], rows:[
  {line:3,cells:['A','OLD','100','0','900719925474099300']},
  {line:4,cells:['A','NEW','108.665','2','900719925474099300']},
  {line:5,cells:['B','OLD','100','1','100']},
  {line:6,cells:['B','NEW','91.335','1','101']}
]};
const options = {group:'Scope',variant:'Version',baseline:'OLD',metrics:['Cost','Zero','Large']};
it('computes exact decimal percentages, zero baseline, sign and large integer precision', () => {
  const r=compareSsmsTable(table,options);
  expect(r.comparisons.map(c=>c.percentChange)).toEqual([{Cost:'8.67',Zero:null,Large:'0.00'},{Cost:'-8.67',Zero:'0.00',Large:'1.00'}]);
  expect(r.comparisons[0]).toMatchObject({baselineLine:3,candidateLine:4});
  expect(table.rows[1]!.cells[2]).toBe('108.665');
});
it('rejects duplicate or missing baselines and invalid metric data', () => {
  expect(()=>compareSsmsTable({...table,rows:[...table.rows,table.rows[0]!]},options)).toThrow(/Duplicate/);
  expect(()=>compareSsmsTable({...table,rows:table.rows.slice(1)},options)).toThrow(/Missing baseline/);
  expect(()=>compareSsmsTable({...table,rows:[{line:1,cells:['A','OLD','NaN','0','1']}]},options)).toThrow(/Non-decimal/);
  expect(()=>compareSsmsTable(table,{...options,metrics:['Scope']})).toThrow(/distinct/);
});
